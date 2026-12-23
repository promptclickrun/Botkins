// Image generation: the `generate_image` tool a bot calls, the settings that say which provider
// makes pictures, and the item each call leaves in its chat (`run.images`, "image-gen-v1"; the apps
// draw it from src/shared/imageGen.ts).
//
// One call is one item, made where the bot called the tool: "working" with the provider's progress,
// then "done" with the saved pictures, or "failed" with the kind of failure in plain words. The
// pictures are saved in the bot's files folder (`files/<bot>/images`, 0600) and recorded as the
// chat's artifacts, so both apps open, save and share them the way they do any picture a bot sent.
//
// Keys stay in this process. The provider's own key is read from the vault only to be sent to that
// provider; Azure Foundry's endpoint and key are the Azure Foundry model provider's; the ChatGPT
// subscription is Codex's own sign-in, which only the Codex CLI reads (chatgpt.mjs). No key is logged
// or put in a failure: every provider message passes cleanDetail first.
//
// A turn's Stop stops the request (and, where the provider has a way, the work there: fal's cancel,
// the web UI's interrupt, ComfyUI's queue). Each request has a deadline (REQUEST_MS) because the
// person can't see a request hang; the turn itself has none.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { StdioRpc, cliEnv } from "../providers/cli.mjs";
import { isLocalHost } from "../providers/keyed/config.mjs";
import { keyVaultId } from "../providers/keyed/index.mjs";
import { turnLive } from "../child-work.mjs";
import { defineTool } from "../providers/index.mjs";
import { azure } from "./azure.mjs";
import { chatgpt } from "./chatgpt.mjs";
import { ASPECT_PARTS, ImageError, MAX_IMAGE_BYTES, WORDS, checkPicture, cleanDetail, sniff } from "./common.mjs";
import { fal } from "./fal.mjs";
import { gemini } from "./gemini.mjs";
import { a1111, comfyui } from "./local.mjs";
import { compatible, openai } from "./openai.mjs";
import { IMAGE_ASPECTS, IMAGE_PROVIDERS, IMAGE_PROVIDER_IDS, KEY_IDS, NOT_SET_UP, applyImageSettings, modelFor, needsFor, normaliseImageSettings, serverFor } from "./settings.mjs";

export const IMAGE_GEN_CAPABILITY = "image-gen-v1";
export const IMAGE_METHODS = ["images.settings", "images.set", "images.setKey", "images.test", "images.retry"];
export const MAX_IMAGES = 4;
export const MAX_PROMPT = 4000;
export const MAX_INPUTS = 4;
/** At most this many generations run at once on this computer. */
export const MAX_RUNNING = 4;
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const TEST_PROMPT = "A small friendly robot waving hello, simple flat illustration on a plain background";
/** A test picture larger than this is said to be made, but not sent back to be shown. */
const TEST_SHOWN_BYTES = 3 * 1024 * 1024;
const SIGNED_IN_FRESH_MS = 30_000;
const PROGRESS_MS = 400;

const ADAPTERS = { openai, chatgpt, foundry: azure, gemini, fal, compatible, a1111, comfyui };

export class ImageMaker {
  /**
   * @param ws              the workspace (dir, vault, providers, state, artifacts, artifactEvents, notify)
   * @param options.fetch   for tests
   * @param options.codex   for tests: { connect, signedIn } in place of the Codex CLI
   * @param options.adapters for tests: replaces adapters by id
   */
  constructor(ws, { fetch: fetcher = globalThis.fetch, codex, adapters = {}, now = () => Date.now() } = {}) {
    this.ws = ws;
    this.fetch = fetcher;
    this.codex = codex;
    this.adapters = { ...ADAPTERS, ...adapters };
    this.now = now;
    this.file = join(ws.dir, "images.json");
    this.saved = undefined;
    this.running = new Map();
    this.signed = null;
    this.settleLeftovers();
  }

  /**
   * A generation that was under way when the app last stopped can't finish now: it is marked
   * interrupted, so no chat shows a grid that never ends (the apps also read a "working" item in a
   * turn that is over as interrupted; `again` marks one that "Try again" is making outside its turn).
   */
  settleLeftovers() {
    let changed = false;
    for (const run of this.ws.state?.runs ?? [])
      for (const job of run.images ?? [])
        if (job.status === "working") {
          Object.assign(job, { status: "failed", failure: { kind: "interrupted" } });
          delete job.again;
          delete job.progress;
          delete job.percent;
          changed = true;
        }
    if (changed) this.ws.notify?.();
  }

  // ── Settings and keys ────────────────────────────────────────────────────────────────────────

  settings() {
    if (this.saved === undefined) {
      try {
        this.saved = normaliseImageSettings(JSON.parse(readFileSync(this.file, "utf8")));
      } catch {
        this.saved = normaliseImageSettings({});
      }
    }
    return this.saved;
  }
  write(settings) {
    writeFileSync(this.file, JSON.stringify(settings, null, 2), { mode: 0o600 });
    this.saved = settings;
  }
  vault() {
    return typeof this.ws.vault === "function" ? this.ws.vault() : this.ws.vault;
  }
  key(id) {
    try {
      if (KEY_IDS[id]) return this.vault()?.get(KEY_IDS[id]) || null;
    } catch {}
    return null;
  }
  hasKey(id) {
    try {
      return !!KEY_IDS[id] && !!this.vault()?.has(KEY_IDS[id]);
    } catch {
      return false;
    }
  }
  /** The Azure Foundry model provider: its endpoint and whether it has a key (never the key). */
  foundry() {
    const provider = this.ws.providers?.get?.("foundry");
    let endpoint = "";
    try {
      endpoint = provider?.config?.().endpoint ?? "";
    } catch {}
    let hasKey = false;
    try {
      hasKey = typeof provider?.hasKey === "function" ? provider.hasKey() : !!this.vault()?.has(keyVaultId("foundry"));
    } catch {}
    return { provider, endpoint, hasKey, apiVersion: (() => { try { return provider?.config?.().apiVersion ?? ""; } catch { return ""; } })() };
  }
  /** Whether Codex is signed in to a ChatGPT plan (an API key there isn't a subscription). Kept for 30 s. */
  async signedIn(refresh = false) {
    if (this.codex?.signedIn) return this.codex.signedIn();
    if (!refresh && this.signed && this.now() - this.signed.time < SIGNED_IN_FRESH_MS) return this.signed.value;
    let value = false;
    try {
      const provider = this.ws.providers?.get?.("codex");
      const status = provider ? await provider.status() : null;
      value = !!(status?.installed && status?.connected && provider.metered !== true && !/api key/i.test(status?.plan ?? ""));
    } catch {}
    this.signed = { time: this.now(), value };
    return value;
  }
  async codexConnect() {
    if (this.codex?.connect) return this.codex.connect();
    const provider = this.ws.providers?.get?.("codex");
    const file = await provider?.locate?.();
    if (!file) throw new ImageError("setup", "Install the Codex CLI and sign in to ChatGPT in Settings › Model providers › Codex.");
    return new StdioRpc(file, ["app-server"], { env: await cliEnv({ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Botkins" }) });
  }

  /** What settings shows: the choice, the shape, and each provider with what it still needs. Never a key. */
  async status({ refresh = false } = {}) {
    const settings = this.settings();
    const foundry = this.foundry();
    const signedIn = await this.signedIn(refresh);
    const providers = IMAGE_PROVIDER_IDS.map((id) => {
      const spec = IMAGE_PROVIDERS[id];
      const needs = needsFor(settings, id, { hasKey: this.hasKey(id), foundry, signedIn });
      return {
        id,
        name: spec.name,
        key: spec.key,
        ...(spec.reuses && { reuses: spec.reuses }),
        ...(KEY_IDS[id] && { hasKey: this.hasKey(id) }),
        ...("server" in spec && { server: settings.servers[id] ?? "", serverDefault: spec.server }),
        model: modelFor(settings, id),
        models: spec.models,
        fixedModel: !!spec.fixedModel,
        modelRequired: spec.model === "required",
        edits: spec.edits,
        ...(spec.keyUrl && { keyUrl: spec.keyUrl }),
        ready: !needs,
        ...(needs && { needs }),
      };
    });
    const chosen = providers.find((p) => p.id === settings.provider);
    return {
      provider: settings.provider,
      aspect: settings.aspect,
      foundryRoute: settings.foundryRoute,
      aspects: IMAGE_ASPECTS,
      ready: !!chosen?.ready,
      ...(!chosen ? { needs: "Choose which provider makes pictures." } : chosen.needs ? { needs: chosen.needs } : {}),
      providers,
    };
  }

  /** Changes the choices (applyImageSettings). A server whose address changed loses the key saved for it. */
  async set(patch) {
    const { settings, keyDropped } = applyImageSettings(this.settings(), patch);
    for (const id of keyDropped) {
      try {
        this.vault()?.remove(KEY_IDS[id]);
      } catch {}
    }
    this.write(settings);
    this.ws.notify?.();
    return this.status();
  }

  /** Saves (or with null, removes) a provider's own key. The key is never returned. */
  async setKey(id, key) {
    if (!KEY_IDS[id]) throw new Error((IMAGE_PROVIDERS[id]?.name ?? "That provider") + " takes no key here.");
    if (key === null || key === undefined || key === "") {
      this.vault()?.remove(KEY_IDS[id]);
    } else {
      const secret = String(key).trim();
      if (!secret || secret.length > 8000 || /\s/.test(secret)) throw new Error("That isn't a key: it is one word with no spaces.");
      this.vault().put(secret, { label: IMAGE_PROVIDERS[id].name + " (image generation)", kind: "api-key", owner: "images:" + id }, KEY_IDS[id]);
    }
    this.ws.notify?.();
    return this.status();
  }

  // ── Making pictures ──────────────────────────────────────────────────────────────────────────

  /**
   * Runs the chosen provider: [{ bytes, kind }], each checked to be a picture under the cap. Throws
   * an ImageError with plain words.
   */
  async produce({ prompt, aspect, count, model, inputs = [], signal, onProgress = () => {} }) {
    this.ws.requireAISharing?.();
    const settings = this.settings();
    const id = settings.provider;
    if (!id) throw new ImageError("setup", NOT_SET_UP);
    const foundry = this.foundry();
    const needs = needsFor(settings, id, { hasKey: this.hasKey(id), foundry, signedIn: id === "chatgpt" ? await this.signedIn() : false });
    if (needs) throw new ImageError("setup", "Image making isn't ready: " + needs + " (Settings › Advanced › Image generation)");
    if (inputs.length && !IMAGE_PROVIDERS[id].edits) throw new ImageError("setup", IMAGE_PROVIDERS[id].name + " can't change pictures here. Choose another image provider to change a picture.");
    const base = serverFor(settings, id);
    let local = false;
    try {
      local = !!base && isLocalHost(new URL(base).hostname);
    } catch {}
    const req = { prompt, aspect, count, model: IMAGE_PROVIDERS[id].fixedModel ? "" : model || modelFor(settings, id), inputs };
    const ctx = {
      fetch: this.fetch,
      key: id === "foundry" ? foundry.provider?.key?.() ?? null : this.key(id),
      base,
      local,
      endpoint: foundry.endpoint,
      apiVersion: foundry.apiVersion,
      route: settings.foundryRoute,
      signal,
      onProgress,
      connect: () => this.codexConnect(),
      signedIn: () => this.signedIn(),
    };
    const pictures = await this.adapters[id](req, ctx);
    const out = [];
    for (const picture of pictures.slice(0, count)) out.push({ bytes: picture.bytes, kind: checkPicture(picture.bytes) });
    if (!out.length) throw new ImageError("invalid");
    return { pictures: out, provider: IMAGE_PROVIDERS[id].name, model: req.model };
  }

  /** "Make a test image": the result or the failure, shown in settings. Nothing is saved. */
  async test() {
    const started = this.now();
    try {
      const made = await this.produce({ prompt: TEST_PROMPT, aspect: "1:1", count: 1 });
      const [picture] = made.pictures;
      return {
        ok: true,
        provider: made.provider,
        ...(made.model && { model: made.model }),
        ms: this.now() - started,
        image: { mime: picture.kind.mime, ...(picture.kind.width && { width: picture.kind.width, height: picture.kind.height }), size: picture.bytes.length, ...(picture.bytes.length <= TEST_SHOWN_BYTES && { base64: picture.bytes.toString("base64") }) },
      };
    } catch (error) {
      const failure = asFailure(error);
      return { ok: false, failure: { kind: failure.kind, message: failure.message, ...(failure.detail && { detail: failure.detail }) } };
    }
  }

  /** Where a bot's pictures are saved. */
  folder(botId) {
    const dir = join(this.ws.dir, "files", botId, "images");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Saves the pictures and records them as the chat's artifacts: [{ path, width, height, mime, size }]. */
  keep(job, pictures, { botId, chatId }) {
    const dir = this.folder(botId);
    const stamp = new Date(this.now()).toISOString().slice(0, 19).replace(/[-:T]/g, "");
    return pictures.map((picture, index) => {
      const path = join(dir, stamp + "-" + job.id.slice(0, 8) + (pictures.length > 1 ? "-" + (index + 1) : "") + "." + picture.kind.ext);
      writeFileSync(path, picture.bytes, { mode: 0o600 });
      try {
        this.ws.artifacts?.record(path, { botId, chatId, source: "media" });
      } catch {}
      return { path, ...(picture.kind.width && { width: picture.kind.width, height: picture.kind.height }), mime: picture.kind.mime, size: picture.bytes.length };
    });
  }

  /**
   * Runs one generation for its item: the item goes from "working" to "done" or "failed" in place.
   * Resolves with the saved pictures, or throws an ImageError.
   */
  async run(job, { botId, chatId, inputs, signal }) {
    const busy = this.running.size >= MAX_RUNNING;
    if (!busy) this.running.set(job.id, job);
    let last = 0;
    const onProgress = (text, percent) => {
      const words = cleanDetail(text).slice(0, 80);
      const share = Number.isFinite(percent) ? Math.min(1, Math.max(0, percent)) : undefined;
      if (job.progress === words && job.percent === share) return;
      job.progress = words || undefined;
      if (share === undefined) delete job.percent;
      else job.percent = share;
      if (this.now() - last >= PROGRESS_MS) {
        last = this.now();
        this.ws.notify?.();
      }
    };
    try {
      if (busy) throw new ImageError("provider", "Too many pictures are being made at once on this computer. Try again in a moment.");
      const made = await this.produce({ prompt: job.prompt, aspect: aspectName(job), count: job.count, model: job.model, inputs, signal, onProgress });
      const images = this.keep(job, made.pictures, { botId, chatId });
      Object.assign(job, { status: "done", images, provider: made.provider, ...(made.model && { model: made.model }), finished: this.now() });
      delete job.progress;
      delete job.percent;
      delete job.failure;
      delete job.again;
      return images;
    } catch (error) {
      const failure = asFailure(signal?.aborted ? new ImageError("stopped") : error);
      Object.assign(job, { status: "failed", failure: { kind: failure.kind, ...(failure.detail && { detail: failure.detail }) }, finished: this.now() });
      delete job.again;
      delete job.progress;
      delete job.percent;
      throw failure;
    } finally {
      if (!busy) this.running.delete(job.id);
      this.ws.notify?.();
    }
  }

  /** The `generate_image` tool for a turn, or none in a turn that can't show it. */
  tools(bot, chat, run, task) {
    if (!run || !chat || chat.helper || run.panelId) return [];
    return [
      defineTool("generate_image", {
        family: "images",
        description:
          "Make pictures from a description, or change pictures you have (their absolute paths in `images`). The pictures appear in the chat where you call this, so never send them again with MEDIA: lines. It can take a minute; call it once per picture request, with a full, specific description.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "What the picture shows, in detail: subject, setting, style, light, and any text in it." },
            aspect_ratio: { type: "string", enum: IMAGE_ASPECTS, description: "The shape. Leave it out for the person's default." },
            count: { type: "integer", minimum: 1, maximum: MAX_IMAGES, description: "How many pictures (1 to 4). Default 1." },
            images: { type: "array", items: { type: "string" }, maxItems: MAX_INPUTS, description: "Absolute paths of pictures to change or use as references (from this chat or your folders)." },
            model: { type: "string", description: "A model of the chosen image provider. Leave it out for the person's choice." },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        skipPermission: true,
        defer: "auto",
        handler: async (args, extra = {}) => this.handle(args, extra, { bot, chat, run, task }),
      }),
    ];
  }

  async handle(args, extra, { bot, chat, run, task }) {
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("Give a prompt: what the picture shows.");
    if (prompt.length > MAX_PROMPT) throw new Error("The prompt is at most " + MAX_PROMPT + " characters.");
    const count = args.count === undefined ? 1 : Number(args.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) throw new Error("count is a whole number from 1 to " + MAX_IMAGES + ".");
    const aspect = args.aspect_ratio === undefined ? this.settings().aspect : args.aspect_ratio;
    if (!IMAGE_ASPECTS.includes(aspect)) throw new Error("aspect_ratio is one of " + IMAGE_ASPECTS.join(", ") + ".");
    const paths = args.images === undefined ? [] : args.images;
    if (!Array.isArray(paths) || paths.length > MAX_INPUTS || paths.some((p) => typeof p !== "string")) throw new Error("images is a list of at most " + MAX_INPUTS + " absolute paths.");
    const model = typeof args.model === "string" ? args.model.trim().slice(0, 160) : "";
    if (task && (task.stopped || task.ended || !turnLive(this.ws, chat, task))) throw new Error("This turn is no longer active.");
    const inputs = this.inputs(paths, chat, bot.id);
    const [w, h] = ASPECT_PARTS[aspect];
    const job = { id: randomUUID(), at: this.now(), prompt, status: "working", width: w, height: h, count, botId: bot.id, ...(model && { model }), ...(paths.length && { edit: true, inputs: paths }) };
    (run.images ??= []).push(job);
    this.ws.notify?.();
    // Stop: the harness's signal where it gives one, and the turn's own end in every harness.
    const controller = new AbortController();
    const stop = () => controller.abort();
    extra?.signal?.addEventListener?.("abort", stop, { once: true });
    const watch = task ? setInterval(() => { if (task.stopped || task.ended || !turnLive(this.ws, chat, task)) stop(); }, 500) : null;
    watch?.unref?.();
    try {
      const images = await this.run(job, { botId: bot.id, chatId: chat.id, inputs, signal: controller.signal });
      return (
        "Made " + images.length + (images.length === 1 ? " picture" : " pictures") + " with " + job.provider + (job.model ? " (" + job.model + ")" : "") +
        ". They are already shown in the chat where you called this tool, so don't send them again with MEDIA: lines. Saved as:\n" + images.map((image) => image.path).join("\n")
      );
    } catch (error) {
      throw new Error(error.message + (error.detail ? " The provider said: " + error.detail : ""));
    } finally {
      if (watch) clearInterval(watch);
      extra?.signal?.removeEventListener?.("abort", stop);
    }
  }

  /**
   * The pictures a bot gave to change, read and checked: each an absolute path in one of the bot's
   * own folders for this chat, or a file recorded for this chat (an upload, a picture sent before).
   * A path anywhere else is refused, so a bot can't send the computer's other files to a provider.
   */
  inputs(paths, chat, botId) {
    const real = (path) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const roots = (() => {
      try {
        return (this.ws.artifactEvents?.roots?.(chat, botId) ?? []).map(real);
      } catch {
        return [];
      }
    })();
    const recorded = new Set((this.ws.artifacts?.rows ?? []).filter((row) => row.chatId === chat.id).map((row) => real(row.path)));
    return paths.map((given, index) => {
      if (!isAbsolute(given)) throw new Error("Give each picture's absolute path.");
      let path;
      try {
        path = realpathSync(given);
      } catch {
        throw new Error("There is no picture at " + given + ".");
      }
      const inside = roots.some((root) => {
        const rel = relative(root, path);
        return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(".." + sep));
      });
      if (!inside && !recorded.has(path) && !recorded.has(given)) throw new Error("Only pictures from this chat or your own folders can be sent to the image provider: " + given);
      const info = statSync(path);
      if (!info.isFile() || info.size > MAX_INPUT_BYTES) throw new Error("A picture to change is a file of at most 20 MB: " + given);
      const bytes = readFileSync(path);
      const kind = sniff(bytes);
      if (!kind) throw new Error("That isn't a PNG, JPEG, WebP or GIF picture: " + given);
      return { bytes, mime: kind.mime, name: "input-" + (index + 1) + "." + kind.ext };
    });
  }

  /**
   * "Try again" on an item: makes the same pictures again in place. Refused for a refusal (it
   * needs another prompt), for one still being made, and for one this person can't reach.
   */
  async retry(chatId, runId, id, memberId) {
    const run = (this.ws.state?.runs ?? []).find((r) => r.id === runId && r.chatId === chatId);
    const job = run?.images?.find((j) => j.id === id);
    if (!run || !job) throw new Error("That picture isn't in this chat any more.");
    if (memberId && !this.ws.inChat?.(chatId, memberId)) throw new Error("That picture isn't in this chat any more.");
    const cutOff = job.status === "working" && run.status !== "Working";
    if (job.status === "working" && !cutOff) throw new Error("That picture is still being made.");
    if (this.running.has(job.id)) throw new Error("That picture is being made again already.");
    if (job.status === "done") throw new Error("That picture was made.");
    if (job.failure?.kind === "refused") throw new Error("The provider refused that prompt. Ask the bot for a different picture.");
    const chat = this.ws.state?.chats?.find((c) => c.id === chatId);
    const botId = job.botId ?? run.botId ?? chat?.botId;
    if (!chat || !botId) throw new Error("That picture isn't in this chat any more.");
    const inputs = job.inputs?.length ? this.inputs(job.inputs, chat, botId) : [];
    Object.assign(job, { status: "working", again: true });
    delete job.failure;
    delete job.finished;
    this.ws.notify?.();
    // The person doesn't wait on the call: the item says how it went.
    void this.run(job, { botId, chatId, inputs }).catch(() => {});
    return { ok: true };
  }
}

/** The kind of failure and its words for any error. */
export function asFailure(error) {
  if (error instanceof ImageError) return error;
  return new ImageError("provider", WORDS.provider, cleanDetail(error?.message ?? error));
}

/** The aspect name of a job's two numbers. */
export function aspectName(job) {
  for (const [name, [w, h]] of Object.entries(ASPECT_PARTS)) if (w === job.width && h === job.height) return name;
  return "1:1";
}

export { MAX_IMAGE_BYTES };
