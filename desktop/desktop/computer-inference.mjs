// One model request, never a chat session, tool loop or failover. Only the workspace
// supplies connections; a selection names a model in its provider's catalog.
import { randomUUID } from "node:crypto";
import { recordCanvas } from "./canvas.mjs";
import { chatgptTurn } from "./harness/chatgpt.mjs";
import { copilotBody, copilotHeaders, copilotUrl } from "./harness/copilot.mjs";
import { COPILOT_AUTO, PLANS } from "./harness/index.mjs";
import { validateSelection } from "./preferences.mjs";
import { copilotApi } from "./providers/copilot/relay.mjs";
import { KEYED_IDS } from "./providers/keyed/config.mjs";
import { usageData } from "./providers/provider.mjs";

const paths = { completions: "chat/completions", responses: "responses", messages: "v1/messages" };
class ComputerModelError extends Error {}
const unavailable = () => new ComputerModelError("The selected computer-use model is unavailable. Check Model providers in Settings.");

function enabled(ws, choice) {
  // Providers.get/for deliberately substitute the default for unknown providers.
  const owner = ws.providers.byId.get(choice?.provider);
  if (!owner || !ws.providers.isEnabled(owner)) throw unavailable();
  if (ws.holds?.heldFor(choice)) throw new ComputerModelError("The selected computer-use model is temporarily on hold.");
  return owner;
}

// Catalog and sign-in lookups can be shared by other turns. Stop waiting for
// them without cancelling their work, and never send a superseded frame.
async function waitFor(ready, signal) {
  if (!signal) return ready;
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try { return await Promise.race([ready, stopped.promise]); }
  finally { signal.removeEventListener("abort", abort); }
}

async function resolveModel(ws, selection, vision, signal) {
  try {
    if (!selection?.provider || typeof selection.model !== "string" || !selection.model.trim()) throw unavailable();
    const owner = enabled(ws, selection);
    const { id } = owner;
    const gateway = ws.harness?.gateway;
    if (!gateway || !(KEYED_IDS.includes(id) || Object.hasOwn(PLANS, id) || id === "copilot")) throw unavailable();
    const [status, catalog] = await waitFor(Promise.all([ws.providers.status(id), ws.providers.models()]), signal);
    if (!status.connected || status.error || status.installed === false) throw unavailable();
    // Do not resolve a missing pinned ID to a family alias that can change later.
    const entry = catalog.find((m) => m.provider === id && m.id === selection.model && (!selection.source || m.source === selection.source));
    if (!entry || entry.enabled === false || entry.disabled === true) throw unavailable();
    const choice = validateSelection([entry], selection);
    // Local OpenAI-compatible catalogs often don't declare image support.
    if (vision && entry.vision === false) throw new ComputerModelError("The selected computer-use model cannot read images.");
    let api;
    if (id === "copilot") {
      // The relay reaches GitHub, not a private endpoint configured in the SDK.
      if (choice.model === COPILOT_AUTO || (choice.source && choice.source !== "copilot") || !gateway.copilot()) throw unavailable();
      const apis = await waitFor(ws.harness.copilotApis(choice.model), signal);
      api = apis.get(choice.model) ?? copilotApi(choice.model);
    } else if (id === "codex") {
      if (!gateway.chatgpt?.signIn || owner.metered || /api key/i.test(status.plan ?? "")) throw unavailable();
      api = "responses";
    } else if (id === "claude") {
      if (!gateway.claude) throw unavailable();
      api = "messages";
    } else if (id === "opencode") {
      if (!gateway.opencode() || !choice.model.includes("/")) throw unavailable();
      api = "completions";
    } else {
      api = owner.apiFor?.(choice.model) ?? entry.api ?? "completions";
      if (api !== "completions" && api !== "responses") throw unavailable();
    }
    if (!Object.hasOwn(paths, api) || enabled(ws, choice) !== owner) throw unavailable();
    return { choice, entry, api };
  } catch (error) {
    // Provider diagnostics and even catalog names can contain private data.
    throw error instanceof ComputerModelError ? error : unavailable();
  }
}

/** Check a concrete selection without generating a reply. A caller without an override supplies the chat's effective model. */
export async function checkComputerModel(ws, selection, { vision = false, signal } = {}) {
  return (await resolveModel(ws, selection ?? ws.state.settings.computerUseModel, vision, signal)).choice;
}

const imageUrl = ({ data, mimeType }) => `data:${mimeType};base64,${data}`;

function requestBody({ choice, api, entry }, system, prompt, images) {
  const { provider, model, reasoningEffort: effort } = choice;
  if (api === "responses") {
    const content = [{ type: "input_text", text: prompt }, ...images.map((image) => ({ type: "input_image", image_url: imageUrl(image) }))];
    return { model, stream: true, store: false, instructions: system, input: [{ role: "user", content }], ...(effort && { reasoning: { effort } }) };
  }
  if (api === "messages") {
    const content = [{ type: "text", text: prompt }, ...images.map(({ data, mimeType }) => ({ type: "image", source: { type: "base64", media_type: mimeType, data } }))];
    return {
      model, stream: true, system, messages: [{ role: "user", content }], max_tokens: entry.maxOutput ?? 16384,
      ...(entry.adaptiveThinking && { thinking: { type: "adaptive" } }),
      ...(effort && { output_config: { effort } }),
    };
  }
  const content = images.length ? [{ type: "text", text: prompt }, ...images.map((image) => ({ type: "image_url", image_url: { url: imageUrl(image) } }))] : prompt;
  return {
    model, stream: true, stream_options: { include_usage: true },
    messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content }],
    ...(effort && (provider === "openrouter" ? { reasoning: { effort } } : { reasoning_effort: effort })),
  };
}

async function requireSuccess(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new ComputerModelError(`The computer-use model request failed (HTTP ${response.status}).`);
  }
  return response;
}

async function send(ws, { choice, api }, body, signal) {
  const { gateway } = ws.harness;
  const { provider, model } = choice;
  const headers = { "content-type": "application/json", accept: "text/event-stream" };
  const options = { method: "POST", signal, redirect: "error" };
  // The ordinary plan routes replay an auth rejection. Use their adapters directly
  // for one attempt, rejecting a 401 before chatgptTurn can renew and resubmit it.
  if (provider === "codex") {
    return chatgptTurn(body, {
      ...gateway.chatgpt, version: gateway.version, signal,
      fetch: async (url, init) => {
        signal?.throwIfAborted();
        enabled(ws, choice);
        return requireSuccess(await gateway.fetch(url, { ...init, redirect: "error" }));
      },
    });
  }
  if (provider === "copilot") {
    const relay = gateway.copilot();
    const lent = await relay.credentials(model);
    signal?.throwIfAborted();
    enabled(ws, choice);
    const response = await gateway.fetch(copilotUrl(lent, paths[api]), {
      ...options, headers: copilotHeaders(lent, api, body, headers), body: copilotBody(api, body),
    });
    if (response.status === 401 || response.status === 403) relay.forget();
    return response;
  }
  const base = await gateway.start();
  signal?.throwIfAborted();
  const route = KEYED_IDS.includes(provider) ? "/key/" + provider : PLANS[provider].path;
  enabled(ws, choice);
  return fetch(`${base}${route}/${paths[api]}`, {
    ...options, headers: { ...headers, authorization: "Bearer " + gateway.secret },
    body: JSON.stringify(body),
  });
}

// SSE frames and UTF-8 characters can both span reads. Returning from the generator
// cancels the body, which also stops the work behind the gateway.
async function* events(response, signal, provider) {
  await requireSuccess(response);
  // The ChatGPT plan streams Responses events without a Content-Type header
  // (see harness/chatgpt.mjs). Still require well-formed, completed events.
  const type = response.headers.get("content-type");
  const planStream = provider === "codex" && type === null && response.status === 200;
  if (!response.body || (!planStream && !/^text\/event-stream\b/i.test(type))) {
    await response.body?.cancel();
    throw new ComputerModelError(`The computer-use model did not return a stream (HTTP ${response.status}).`);
  }
  let pending = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }), { signal })) {
    pending += chunk;
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop();
    if (pending.length > 16 * 1024 * 1024) throw new ComputerModelError("The computer-use model sent an oversized event.");
    for (const frame of frames) {
      const data = frame.split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield data === "[DONE]" ? data : JSON.parse(data);
    }
  }
}

function answerPart(api, event) {
  const failed = () => new ComputerModelError("The computer-use model stopped before finishing its reply.");
  if (event.error || event.type === "error") throw failed();
  if (api === "messages") {
    const stop = event.delta?.stop_reason;
    if (stop && stop !== "end_turn" && stop !== "stop_sequence") throw failed();
    if (event.type === "content_block_delta" && event.delta?.type === "text_delta") return { text: event.delta.text };
    return { done: event.type === "message_stop" };
  }
  if (api === "responses") {
    if (event.response?.error || event.type === "response.failed" || event.type === "response.incomplete") throw failed();
    if (event.type === "response.output_text.delta") return { text: event.delta };
    return { done: event.type === "response.completed" };
  }
  if (event === "[DONE]") return { done: true };
  const part = event.choices?.[0];
  if (part?.finish_reason && part.finish_reason !== "stop") throw failed();
  // Completions can send a usage-only chunk after the last token.
  return { text: part?.delta?.content, finished: part?.finish_reason === "stop" };
}

export function recordComputerUsage(ws, parent, { choice, entry, api }, usage, { botId, chatId, time, status, asReply = false }) {
  const data = usageData({
    model: choice.model, resolvedModel: entry.resolvedModel,
    input: usage.input_tokens ?? usage.prompt_tokens, output: usage.output_tokens ?? usage.completion_tokens,
    cacheRead: usage.cache_read_input_tokens ?? usage.input_tokens_details?.cached_tokens ?? usage.input_token_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens,
    cacheWrite: usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_write_tokens,
    cacheWrite1h: usage.cache_creation?.ephemeral_1h_input_tokens, includesCache: api !== "messages",
    ...(Number.isFinite(usage.cost) && usage.cost >= 0 && { cost: usage.cost }),
    duration: Date.now() - time,
  });
  if (parent) {
    if (!asReply && parent.model?.provider !== choice.provider) data.workerProvider = choice.provider;
    recordCanvas(parent, null, null, { type: "assistant.usage", ...(!asReply && { agentId: "computer-use" }), data });
    ws.saveSoon(parent);
  } else {
    const run = { id: randomUUID(), botId, chatId, time, finished: Date.now(), status, title: "Computer use", trigger: "computer-use", model: choice };
    recordCanvas(run, null, null, { type: "assistant.usage", data });
    ws.state.runs.unshift(run);
    ws.saveSoon();
  }
}

/** Yields only newly generated answer text. `asReply`: the request is the turn's own answer (desktop/guests.mjs), not a worker's.  Omit selection to use the computer-use default, then the current chat. */
export async function* streamComputerModel(ws, selection, { system, prompt, images = [], signal, botId, chatId, asReply = false }) {
  const parent = ws.active?.get(chatId)?.run;
  const time = Date.now();
  let target, usage;
  let status = "Stopped";
  try {
    signal?.throwIfAborted();
    if (typeof prompt !== "string" || (system != null && typeof system !== "string")) throw new ComputerModelError("Computer-use input must be text.");
    if (!Array.isArray(images) || images.some((image) => !["image/jpeg", "image/png", "image/webp"].includes(image?.mimeType) || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)))
      throw new ComputerModelError("Computer use needs an inline image.");
    const selected = selection ?? ws.state.settings.computerUseModel ?? ws.effectiveModel(ws.chat(chatId));
    target = await resolveModel(ws, selected, images.length > 0, signal);
    signal?.throwIfAborted();
    const response = await waitFor(send(ws, target, requestBody(target, system, prompt, images), signal), signal);
    let wrote = false, complete = false;
    for await (const event of events(response, signal, target.choice.provider)) {
      signal?.throwIfAborted();
      const counts = event.message?.usage ?? event.response?.usage ?? event.usage;
      if (counts) usage = { ...usage, ...counts };
      const { text, done, finished } = answerPart(target.api, event);
      complete ||= done || finished;
      if (done) break;
      if (typeof text === "string" && text) {
        wrote = true;
        yield text;
      }
    }
    signal?.throwIfAborted();
    if (!complete || !wrote) throw new ComputerModelError("The computer-use model did not finish a text reply.");
    status = "Done";
  } catch (error) {
    if (signal?.aborted) throw new DOMException("Computer use was stopped.", "AbortError");
    status = "Failed";
    throw error instanceof ComputerModelError ? error : new ComputerModelError("The computer-use model stream failed.");
  } finally {
    if (usage) recordComputerUsage(ws, parent, target, usage, { botId, chatId, time, status, asReply });
  }
}
