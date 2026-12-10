// The demo computer's image generation ("image-gen-v1"; docs/link-contract.md, "Image generation"):
// made-up settings kept in memory, and a demo bot that makes a picture when a message says `image`
// (a slow success, about eight seconds of queue and progress) or `image fail` (it fails like a
// provider that is down, so Try again can be tried; Try again then succeeds). It never calls a
// provider: the picture is one of the demo's own Botkin pictures, saved as a new artifact.
import { randomUUID } from "node:crypto";
import { posix } from "node:path";

export const IMAGE_TURN = /\bimage\b/i;
const IMAGE_FAIL = /\bimage fail/i;
const PROMPT = "A watercolor fox reading a paper map in an autumn forest, soft morning light";
const PROGRESS = [["In queue · 2 ahead"], ["In queue · 1 ahead"], ["Making the image · 30%", 0.3], ["Making the image · 70%", 0.7]];

const PROVIDERS = [
  { id: "openai", name: "OpenAI", key: "own", model: "gpt-image-2.6-flare", models: ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst"], keyUrl: "https://platform.openai.com/api-keys" },
  { id: "chatgpt", name: "ChatGPT subscription", key: "reuse", reuses: "codex", model: "gpt-image-2", models: ["gpt-image-2"], fixedModel: true },
  { id: "foundry", name: "Azure Foundry", key: "reuse", reuses: "foundry", model: "", models: [], modelRequired: true },
  { id: "gemini", name: "Gemini", key: "own", model: "gemini-nano-banana-3", models: ["gemini-nano-banana-3", "gemini-3.1-flash-lite-image"], keyUrl: "https://aistudio.google.com/apikey" },
  { id: "fal", name: "fal", key: "own", model: "fal-ai/flux/dev", models: ["fal-ai/flux/dev", "fal-ai/flux/schnell"], keyUrl: "https://fal.ai/dashboard/keys" },
  { id: "compatible", name: "OpenAI-compatible server", key: "optional", server: "", serverDefault: "", model: "", models: [], modelRequired: true },
  { id: "a1111", name: "AUTOMATIC1111 / Forge", key: false, server: "", serverDefault: "http://127.0.0.1:7860", model: "", models: [] },
  { id: "comfyui", name: "ComfyUI", key: false, server: "", serverDefault: "http://127.0.0.1:8188", model: "", models: [], modelRequired: true, edits: false },
];

export class DemoImages {
  constructor(backend) {
    this.backend = backend;
    this.settings = { provider: "openai", aspect: "1:1", foundryRoute: "auto", models: {}, servers: {} };
    this.keys = new Set(["openai"]);
  }
  status() {
    const providers = PROVIDERS.map((p) => {
      const model = p.fixedModel ? p.model : this.settings.models[p.id] ?? p.model;
      const server = "server" in p ? this.settings.servers[p.id] ?? "" : undefined;
      const needs =
        p.id === "chatgpt" ? "Sign in to ChatGPT in Settings › Model providers › Codex." :
        p.id === "foundry" ? "Set up Azure Foundry in Settings › Model providers (its endpoint and key)." :
        p.key === "own" && !this.keys.has(p.id) ? "Paste your " + p.name + " key." :
        p.id === "compatible" && !server ? "Add the server's address, like http://localhost:8080/v1." :
        p.modelRequired && !model ? (p.id === "comfyui" ? "Name the checkpoint ComfyUI should use." : "Name the model the server should use.") : null;
      return {
        id: p.id, name: p.name, key: p.key, ...(p.reuses && { reuses: p.reuses }), ...(["openai", "gemini", "fal", "compatible"].includes(p.id) && { hasKey: this.keys.has(p.id) }),
        ...(server !== undefined && { server, serverDefault: p.serverDefault }), model, models: p.models, fixedModel: !!p.fixedModel, modelRequired: !!p.modelRequired, edits: p.edits !== false,
        ...(p.keyUrl && { keyUrl: p.keyUrl }), ready: !needs, ...(needs && { needs }),
      };
    });
    const chosen = providers.find((p) => p.id === this.settings.provider);
    return { provider: this.settings.provider, aspect: this.settings.aspect, foundryRoute: this.settings.foundryRoute, aspects: ["1:1", "3:2", "2:3", "16:9", "9:16"], ready: !!chosen?.ready, ...(!chosen ? { needs: "Choose which provider makes pictures." } : chosen.needs ? { needs: chosen.needs } : {}), providers };
  }
  set(patch) {
    if ("provider" in patch) this.settings.provider = patch.provider;
    if ("aspect" in patch) this.settings.aspect = patch.aspect;
    if ("foundryRoute" in patch) this.settings.foundryRoute = patch.foundryRoute;
    for (const [id, model] of Object.entries(patch.models ?? {})) if (model) this.settings.models[id] = model; else delete this.settings.models[id];
    for (const [id, server] of Object.entries(patch.servers ?? {})) {
      if (server && !/^https?:\/\//.test(server)) throw new Error("The server's address has to start with https:// (http:// works only for this computer or your own network).");
      if (server) this.settings.servers[id] = server.replace(/\/+$/, "");
      else delete this.settings.servers[id];
      this.keys.delete(id);
    }
    this.backend.changed();
    return this.status();
  }
  setKey(id, key) {
    if (key) this.keys.add(id);
    else this.keys.delete(id);
    this.backend.changed();
    return this.status();
  }
  async test() {
    await this.backend.sleep(1500);
    const status = this.status();
    if (!status.ready) return { ok: false, failure: { kind: "setup", message: status.needs } };
    const picture = this.picture();
    return { ok: true, provider: "OpenAI", model: "gpt-image-2.6-flare", ms: 1500, image: { mime: picture?.item.mime ?? "image/webp", size: picture?.data?.length ?? 0, ...(picture?.data && picture.data.length <= 3 * 1024 * 1024 && { base64: picture.data.toString("base64") }) } };
  }
  /** One of the demo's own pictures for this bot. */
  picture(botId) {
    return this.backend.artifacts.find((entry) => entry.item.kind === "image" && !entry.parent && (!botId || entry.item.botId === botId) && entry.data);
  }
  /** The picture made: a new artifact of the chat with the demo picture's bytes. */
  keep(job, chat) {
    const from = this.picture(chat.botId) ?? this.picture();
    if (!from) return null;
    const ext = posix.extname(from.item.path) || ".webp";
    const path = "/Users/demo/Library/Botkins/files/" + chat.botId + "/images/" + job.id.slice(0, 8) + ext;
    const item = { ...from.item, id: "art-" + job.id.slice(0, 12), botId: chat.botId, chatId: chat.id, chatTitle: chat.title, path, name: posix.basename(path), source: "media", time: Date.now() };
    delete item.messageIndex;
    this.backend.artifacts.unshift({ item, data: from.data });
    if (this.backend.state.artifacts) this.backend.state.artifacts.revision++;
    return { path, mime: item.mime, size: from.data.length };
  }
  /** Runs one demo generation in its item, from working to done (or failed with `fail`). */
  async make(job, chat, { live = () => true, fail = false, slow = true } = {}) {
    for (const [text, percent] of slow ? PROGRESS : PROGRESS.slice(2)) {
      await this.backend.sleep(slow ? 1800 : 900);
      if (!live()) break;
      job.progress = text;
      if (percent === undefined) delete job.percent;
      else job.percent = percent;
      this.backend.changed();
    }
    delete job.progress;
    delete job.percent;
    delete job.again;
    job.finished = Date.now();
    if (!live()) Object.assign(job, { status: "failed", failure: { kind: "stopped" } });
    else if (fail) Object.assign(job, { status: "failed", failure: { kind: "provider", detail: "The demo provider is down (HTTP 503)." } });
    else {
      const image = this.keep(job, chat);
      if (image) Object.assign(job, { status: "done", images: [image], provider: "OpenAI", model: "gpt-image-2.6-flare" });
      else Object.assign(job, { status: "failed", failure: { kind: "invalid" } });
    }
    this.backend.changed();
    return job;
  }
  /** The demo bot's turn for `image` and `image fail`: a step, the item, then a short reply. */
  async turn(chat, run, prompt, live) {
    const fail = IMAGE_FAIL.test(prompt);
    const job = { id: randomUUID(), at: Date.now(), prompt: PROMPT, status: "working", width: 3, height: 2, count: 1, provider: "OpenAI", model: "gpt-image-2.6-flare", botId: chat.botId };
    const step = { id: randomUUID(), name: "generate_image", label: "Making an image", status: "Running", started: Date.now(), input: JSON.stringify({ prompt: PROMPT, aspect_ratio: "3:2" }) };
    run.steps = [...(run.steps ?? []), step];
    (run.images ??= []).push(job);
    this.backend.state.intents[chat.id] = "Making an image";
    this.backend.changed();
    await this.make(job, chat, { live, fail });
    Object.assign(step, { status: job.status === "done" ? "Done" : "Failed", finished: Date.now(), label: job.status === "done" ? "Made an image" : "Couldn't make the image", output: job.status === "done" ? "Made 1 picture." : "The image provider failed." });
    this.backend.changed();
    return job.status === "done" ? "Here is the fox with its map." : "The image provider failed, so I couldn't make it. Try again in a moment.";
  }
  /** "Try again" on a demo item: it is made again in place, and this time it works. */
  retry(chatId, runId, id) {
    const run = this.backend.state.runs.find((r) => r.id === runId && r.chatId === chatId);
    const job = run?.images?.find((j) => j.id === id);
    const chat = this.backend.state.chats.find((c) => c.id === chatId);
    if (!job || !chat) throw new Error("That picture isn't in this chat any more.");
    if (job.status === "done") throw new Error("That picture was made.");
    if (job.status === "working" && (run.status === "Working" || job.again)) throw new Error("That picture is still being made.");
    if (job.failure?.kind === "refused") throw new Error("The provider refused that prompt. Ask the bot for a different picture.");
    Object.assign(job, { status: "working", again: true });
    delete job.failure;
    delete job.finished;
    this.backend.changed();
    void this.make(job, chat, { slow: false });
    return { ok: true };
  }
}
