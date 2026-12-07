// Decision models ("decision-routing-v1"): zero-shot classifiers (System One, Jev, Microsoft-Decision and the like)
// that read a `state` object and answer typed questions with calibrated probabilities in one forward pass. They write
// no text, so a routing choice costs a few hundred prompt tokens and well under a second instead of a frontier turn.
//
// Off by default. With no `settings.decisionModel` and no project override, nothing in this file runs and Botkins
// behaves as before. When a person opts in, a project chat uses it in two places (desktop/coordinator.mjs):
//
//   routing   a message sent to no bot in particular: the decision model names the eligible bot (the Coordinator is
//             one of the options) and says whether the message needs the Coordinator's planning. A specialist gets
//             it only when it clears the confidence threshold and the top-2 margin and no planning is needed.
//   wakes     (opt-in, `gateWakes`) before a result card wakes the Coordinator's full model, the decision model says
//             whether the card needs the Coordinator. A confident "no" skips the wake; the card stays in the chat.
//
// Every failure (no key, a timeout, an HTTP or network error, an answer of the wrong shape) fails open: routing goes
// to the Coordinator, and a wake is sent. The key is read from the vault by the provider (providers/keyed) and only
// sent in the request's header. It never goes to a log, an error text, the window, the Link or a harness.
//
// Three wire formats, chosen by the provider of the chosen model:
//   openrouter  POST https://openrouter.ai/api/alpha/decisions  { model, state, questions }  (Bearer key)
//   foundry     POST <origin>/providers/microsoft/v1/systemone   { model, state, questions }  (api-key header)
//   openai-api  POST <baseUrl>/decisions                         { model, state, questions }  (Bearer key)
// Each answers { model, answers: { <key>: { type, choice?, probabilities?, confidence?, noul? } }, usage }.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { OPENROUTER_BASE } from "./providers/keyed/config.mjs";

export const DECISION_ROUTING = "decision-routing-v1";
export const DECISION_PROVIDERS = ["openrouter", "foundry", "openai-api"];
/** The longest a decision may take before Botkins gives up on it and does what it would have done without one. */
export const DECISION_TIMEOUT_MS = 4000;
/** Confidence presets: Conservative is the default. */
export const SENSITIVITY = { conservative: 0.85, balanced: 0.75 };
export const DEFAULT_SENSITIVITY = "conservative";
/** The least the chosen specialist must lead the next option by. */
export const MIN_MARGIN = 0.2;
/** A wake is skipped only when the model is at least this sure that it needs nothing. */
export const WAKE_SKIP = 0.85;
const COORDINATOR_OPTION = "coordinator";
const MAX_BOTS = 24;
const MAX_RECENT = 6;
const MAX_LINE = 600;
const MAX_MESSAGE = 4000;
const MAX_BRIEF = 1200;
const MAX_ROLE = 240;

const clip = (text, max) => {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};

/** OpenRouter's model list entry is a decision model: it outputs `decisions`. */
export const isDecisionModel = (item) => Array.isArray(item?.architecture?.output_modalities) && item.architecture.output_modalities.includes("decisions");

/** A decision-model choice as saved: { provider, model }, or null. Throws a sentence when it can't be one. */
export function decisionModelField(value) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Choose a decision model, or none.");
  const { provider, model } = value;
  if (!DECISION_PROVIDERS.includes(provider)) throw new Error("A decision model comes from OpenRouter, Azure Foundry or an OpenAI endpoint.");
  if (typeof model !== "string" || !/^[\w.:/@+~-]{1,128}$/.test(model)) throw new Error("Name the decision model as its provider does, like microsoft/microsoft-decision-1.1.");
  return { provider, model };
}

/**
 * A project's routing setting as saved, checked: `{ model?: { provider, model } | "off", sensitivity?, gateWakes? }`.
 * A missing `model` inherits the global Decision model; "off" turns routing off for the project.
 */
export function routingField(value) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Choose how this project routes messages.");
  const out = {};
  if (value.model === "off") out.model = "off";
  else if (value.model != null) out.model = decisionModelField(value.model);
  if (value.sensitivity != null) {
    if (!Object.hasOwn(SENSITIVITY, value.sensitivity)) throw new Error("Choose conservative or balanced.");
    out.sensitivity = value.sensitivity;
  }
  if (value.gateWakes != null) {
    if (typeof value.gateWakes !== "boolean") throw new Error("Turn result-card wake gating on or off.");
    if (value.gateWakes) out.gateWakes = true;
  }
  return Object.keys(out).length ? out : null;
}

/** What a project routes with: { model, threshold, sensitivity, gateWakes }, or null when routing is off. */
export function routingOf(project, settings) {
  const own = project?.coordinator?.routing;
  if (own?.model === "off") return null;
  const model = own?.model ?? settings?.decisionModel;
  if (!model?.model || !DECISION_PROVIDERS.includes(model.provider)) return null;
  const sensitivity = own?.sensitivity ?? settings?.decisionSensitivity ?? DEFAULT_SENSITIVITY;
  return { model, sensitivity, threshold: SENSITIVITY[sensitivity] ?? SENSITIVITY[DEFAULT_SENSITIVITY], gateWakes: own?.gateWakes === true };
}

/** Strict IPv4 literal check for 127.0.0.0/8 (excludes hostnames like `127.foo.local`). */
function isLoopbackIpv4(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  if (parts[0] !== "127") return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** Whether a URL points at this computer alone (loopback HTTP is fine for local gateways; any other host must use HTTPS). */
function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || isLoopbackIpv4(host);
}

/** The address and headers a decision request goes to, from a keyed provider's connection. Null when it has none or is not HTTPS off-loopback. */
export function decisionEndpoint(providerId, connection) {
  if (!connection?.baseUrl) return null;
  let url;
  if (providerId === "openrouter") url = OPENROUTER_BASE.replace(/\/api\/v1$/, "") + "/api/alpha/decisions";
  else if (providerId === "foundry") {
    const origin = new URL(connection.baseUrl).origin;
    const query = connection.query ? "?" + new URLSearchParams(connection.query) : "";
    url = origin + "/providers/microsoft/v1/systemone" + query;
  } else if (providerId === "openai-api") {
    url = connection.baseUrl.replace(/\/+$/, "") + "/decisions";
  } else return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) return null;
  return { url, headers: connection.headers, secrets: connection.secrets };
}

/** Keeps the secrets out of a text that may be shown or logged. */
const scrub = (text, secrets = []) => secrets.filter((s) => typeof s === "string" && s.length >= 4).reduce((out, s) => out.split(s).join("[hidden]"), String(text ?? ""));

/** A decision answer checked: the right type and probabilities between 0 and 1, or a thrown "malformed" error. */
function checkAnswer(key, question, answer) {
  const bad = () => {
    throw Object.assign(new Error("The decision model answered “" + key + "” in an unexpected shape."), { code: "DECISION_MALFORMED" });
  };
  if (!answer || typeof answer !== "object") bad();
  const unit = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (question.type === "noul" || question.type === "boolean") {
    const p = answer.noul ?? answer.boolean ?? answer.probability;
    if (!unit(p)) bad();
    return { type: "noul", p };
  }
  if (question.type === "choice") {
    const options = Object.keys(question.criteria ?? {});
    const probabilities = {};
    for (const option of options) {
      const p = answer.probabilities?.[option];
      probabilities[option] = unit(p) ? p : 0;
    }
    const ranked = Object.entries(probabilities).sort((a, b) => b[1] - a[1]);
    const choice = options.includes(answer.choice) ? answer.choice : ranked[0]?.[0];
    if (!choice || !ranked.length || ranked[0][1] === 0) bad();
    const top = probabilities[choice];
    const second = ranked.find(([option]) => option !== choice)?.[1] ?? 0;
    return { type: "choice", choice, probabilities, confidence: unit(answer.confidence) ? answer.confidence : top, margin: Math.max(0, top - second) };
  }
  bad();
}

/**
 * Asks a decision model typed questions about `state`, in one request. Returns
 * `{ answers, usage: { input, output, cost? }, latencyMs, model }`. Throws on any failure, with the key scrubbed.
 *
 * @param endpoint   { url, headers, secrets } from decisionEndpoint.
 * @param questions  { <key>: { type: "choice", instructions, criteria: { option: description } } | { type: "noul", instructions } }
 */
export async function decide({ endpoint, model, state, questions, fetch: fetcher = globalThis.fetch, timeoutMs = DECISION_TIMEOUT_MS, now = Date.now }) {
  if (!endpoint?.url) throw Object.assign(new Error("The decision model's provider isn't set up."), { code: "DECISION_UNAVAILABLE" });
  // Botkins speaks "noul" on the wire; "boolean" is accepted as its other name.
  const wire = Object.fromEntries(
    Object.entries(questions).map(([key, q]) => {
      const { optional: _opt, ...rest } = q;
      return [key, { ...rest, type: q.type === "boolean" ? "noul" : q.type }];
    }),
  );
  const started = now();
  let response;
  try {
    response = await fetcher(endpoint.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...endpoint.headers },
      body: JSON.stringify({ model, state, questions: wire }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    throw Object.assign(new Error(timedOut ? "The decision model took longer than " + timeoutMs + " ms." : "Couldn't reach the decision model: " + scrub(error?.cause?.code ?? error?.message ?? error, endpoint.secrets)), {
      code: timedOut ? "DECISION_TIMEOUT" : "DECISION_NETWORK",
    });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = clip(scrub(body?.error?.message ?? "", endpoint.secrets), 200);
    throw Object.assign(new Error("The decision model answered " + response.status + (detail ? ": " + detail : ".")), { code: response.status === 401 || response.status === 403 ? "DECISION_AUTH" : "DECISION_HTTP", status: response.status });
  }
  if (!body || typeof body !== "object" || !body.answers || typeof body.answers !== "object")
    throw Object.assign(new Error("The decision model's answer had no answers."), { code: "DECISION_MALFORMED" });
  const answers = {};
  for (const [key, question] of Object.entries(wire)) {
    if (body.answers[key] === undefined && questions[key]?.optional) continue;
    answers[key] = checkAnswer(key, question, body.answers[key]);
  }
  const u = body.usage ?? {};
  const usage = {
    input: Number.isFinite(u.input_tokens) ? u.input_tokens : Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : 0,
    // A decision model writes no text: what it reports as output is its answer tokens, never billed as generation.
    output: Number.isFinite(u.output_tokens) ? u.output_tokens : 0,
    ...(Number.isFinite(u.cost) && { cost: u.cost }),
  };
  // Always return the locally requested model ID, never arbitrary upstream free text that could echo a header or secret.
  return { answers, usage, latencyMs: Math.max(0, Math.round(now() - started)), model };
}

/** The bounded state a routing decision reads: the project, its bots, the last few messages and the new one. */
export function routingState({ project, bots, coordinator, recent = [], message }) {
  return {
    project: { name: clip(project?.name, 120), ...(project?.brief?.text && { brief: clip(project.brief.text, MAX_BRIEF) }) },
    agents: [
      ...(coordinator ? [{ id: COORDINATOR_OPTION, name: coordinator.name, role: "Project Coordinator: plans, splits and dispatches multi-step work, and answers general or unclear messages." }] : []),
      ...bots.slice(0, MAX_BOTS).map((b) => ({ id: b.id, name: b.name, role: clip(b.role || b.description || "", MAX_ROLE) })),
    ],
    recent: recent.slice(-MAX_RECENT).map((m) => ({ from: clip(m.from, 60), text: clip(m.text, MAX_LINE) })),
    message: clip(message, MAX_MESSAGE),
  };
}

/** The two routing questions, asked together: which agent, and whether the Coordinator must plan it. */
export function routingQuestions({ bots, coordinator }) {
  const criteria = {};
  if (coordinator) criteria[COORDINATOR_OPTION] = coordinator.name + ", the Project Coordinator: multi-step or cross-cutting work, planning, splitting work between bots, status questions, and anything unclear.";
  for (const b of bots.slice(0, MAX_BOTS)) criteria[b.id] = b.name + ": " + (clip(b.role || b.description || "", MAX_ROLE) || "a bot in this project.");
  return {
    agent: { type: "choice", instructions: "Which agent in `agents` should handle `message`, given the project and the recent conversation?", criteria },
    needs_planning: {
      type: "noul",
      instructions: "Does `message` need the Project Coordinator to plan, split or coordinate work across several bots or steps, rather than one specialist answering or doing it directly?",
    },
  };
}

/**
 * The routing verdict from a decision: `{ botId, specialist, reason }`. A specialist is chosen only when it is not the
 * Coordinator, clears `threshold` and `MIN_MARGIN`, and planning is unlikely (below 0.5).
 */
export function routingVerdict(answers, { coordinatorId, threshold }) {
  const agent = answers.agent;
  const planning = answers.needs_planning?.p ?? 1;
  const toCoordinator = (reason) => ({ botId: coordinatorId, specialist: false, reason });
  if (!agent || agent.choice === COORDINATOR_OPTION) return toCoordinator("coordinator");
  const p = agent.probabilities[agent.choice] ?? 0;
  if (p < threshold) return toCoordinator("low-confidence");
  if (agent.margin < MIN_MARGIN) return toCoordinator("close-call");
  if (planning >= 0.5) return toCoordinator("needs-planning");
  return { botId: agent.choice, specialist: true, reason: "confident" };
}

/** The bounded state a wake decision reads: the project and the result cards the Coordinator has not seen. */
export function wakeState({ project, cards }) {
  return {
    project: { name: clip(project?.name, 120), ...(project?.brief?.text && { brief: clip(project.brief.text, MAX_BRIEF) }) },
    cards: cards.slice(-8).map((c) => ({ kind: c.kind, state: c.state, title: clip(c.title, 160), ...(c.stage && { stage: c.stage }), ...(c.needsYou && { needsYou: true }), summary: clip(c.summary, MAX_LINE) })),
  };
}

export const WAKE_QUESTIONS = {
  needs_coordinator: {
    type: "noul",
    instructions:
      "Do the result `cards` need the Project Coordinator to act now: a failure or blocker to handle, work to review, accept or send back, follow-up work to start, a decision or a question for the person, or a milestone worth reporting? Answer no only when the cards are routine progress that needs nothing.",
  },
};

/**
 * Appends one decision call to <dir>/decisions-YYYY-MM-DD.jsonl (UTC day): provider, model, kind (route, wake or
 * test), prompt tokens, 0 output tokens, cost and latency. Never the state, the questions or a key. Best effort.
 */
export function writeDecisionLog(dir, entry) {
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const at = Date.now();
    const line = { at, provider: entry.provider, model: entry.model, kind: entry.kind, input: entry.input ?? 0, output: 0, ...(Number.isFinite(entry.cost) && { cost: entry.cost }), latencyMs: entry.latencyMs, ...(entry.projectId && { projectId: entry.projectId }) };
    appendFileSync(join(dir, "decisions-" + new Date(at).toISOString().slice(0, 10) + ".jsonl"), JSON.stringify(line) + "\n", { mode: 0o600 });
  } catch {
    // A full disk must not fail a turn.
  }
}

/** The routing trace kept on the person's message: who answers, by which decision model, how sure, and why. */
export function routedTrace(routing) {
  if (!routing) return undefined;
  return {
    botId: routing.botId,
    model: routing.model,
    ...(Number.isFinite(routing.confidence) && { confidence: routing.confidence }),
    specialist: routing.specialist === true,
    reason: routing.reason,
    ...(Number.isFinite(routing.latencyMs) && { latencyMs: routing.latencyMs }),
  };
}

/** The rounded percent a routing trace shows. */
export const percent = (p) => Math.round(Math.max(0, Math.min(1, p)) * 100);

// ── Workflow Agent step gate ("decision-savings-v1") ─────────────────────────────────────────────────────────────────
// Opt-in per Agent step (`node.config.gate = { question? }`): before the step's agent turn, the Decision model reads
// the step and the run's inputs and says whether the step needs to run. A confident "no" skips the step (and the
// steps only it leads to), so no frontier turn is spent. Off without a Decision model; every failure runs the step.
const MAX_GATE_QUESTION = 500;
const MAX_GATE_PROMPT = 2000;
const MAX_GATE_INPUTS = 2000;

/** A step's gate as saved: { question? }, or null for none. Throws a sentence when it can't be one. */
export function gateField(value) {
  if (value == null || value === false) return null;
  if (value === true) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Turn the decision gate on or off.");
  if (value.enabled === false) return null;
  const out = {};
  if (value.question != null && value.question !== "") {
    if (typeof value.question !== "string" || value.question.length > MAX_GATE_QUESTION) throw new Error("Write the gate's question in up to 500 characters.");
    out.question = value.question.trim();
  }
  return out;
}

/** The bounded state a step gate reads: the workflow, the step and its prompt, and the run's inputs as text. */
export function gateState({ workflow, step, prompt, inputs }) {
  let text = "";
  try {
    text = typeof inputs === "string" ? inputs : JSON.stringify(inputs ?? {});
  } catch {}
  return {
    workflow: clip(workflow, 120),
    step: { name: clip(step, 120), task: clip(prompt, MAX_GATE_PROMPT) },
    inputs: clip(text, MAX_GATE_INPUTS),
  };
}

/** The gate's one question: does the step need to run. The step's own `question` narrows it. */
export function gateQuestions(question) {
  return {
    needs_step: {
      type: "noul",
      instructions:
        (question ? clip(question, MAX_GATE_QUESTION) + " " : "") +
        "Does the workflow `step` need an AI agent to act on these `inputs` now? Answer no only when the inputs clearly need nothing from this step (nothing new, nothing relevant, or a duplicate).",
    },
  };
}
