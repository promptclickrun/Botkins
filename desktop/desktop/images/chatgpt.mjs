// Pictures on the person's ChatGPT / Codex subscription, with no API key, through the Codex CLI
// Botkins already runs for the Codex provider. Botkins never holds the subscription's tokens: the
// Codex CLI keeps and refreshes its own sign-in, and this asks its app-server for a picture the way
// the Codex app does. There is no second sign-in; signing in stays in Settings › Model providers › Codex.
//
// Read 2026-12-09 (openai/codex at bd7e23d8, 2026-12-10T05:06Z; NousResearch/hermes-agent at f24e662c):
//   https://github.com/openai/codex/blob/main/codex-rs/ext/image-generation/src/tool.rs
//   https://github.com/openai/codex/blob/main/codex-rs/ext/image-generation/src/backend.rs
//   https://github.com/openai/codex/blob/main/codex-rs/ext/image-generation/src/extension.rs
//   https://github.com/openai/codex/blob/main/codex-rs/ext/image-generation/imagegen_description.md
//   https://github.com/openai/codex/blob/main/codex-rs/features/src/lib.rs
//   https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/v2/ThreadItem.ts
//   https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ImageGenerationItem.ts
//   https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ImageGenerationFailure.ts
//   https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/schema/typescript/ClientRequest.ts
//   https://github.com/NousResearch/hermes-agent/blob/main/plugins/image_gen/openai-codex/__init__.py
// What they say (verified in that code):
//   - Codex has an image tool, `image_gen.imagegen` (model gpt-image-2), behind the feature
//     `image_generation` (stable, on by default). It sends the request through Codex's own model
//     provider and AuthManager: on a ChatGPT sign-in, the subscription pays for it.
//   - Its arguments are prompt, transparent_background, gif, referenced_image_paths (at most 5
//     local paths, for edits) and num_last_images_to_include. It makes one picture per call; there
//     is no size argument (the request asks for "auto").
//   - The app-server has no call that makes a picture by itself (ClientRequest has no such method):
//     a picture comes from a turn in which the model calls the tool. The turn's thread item is
//     `{ type: "imageGeneration", id, status ("in_progress" | "completed" | "failed"),
//     revisedPrompt, failure, savedPath?, result | fileId }`; `result` is the picture in base64 and
//     `savedPath` the file Codex wrote. `failure` is `{ type: "usageLimitExceeded", limitId,
//     resetsAt }` when the plan's limit is reached; any other failure goes back to the model as
//     "image generation failed: <message>", which the model then says in its reply.
//   - Hermes Agent instead reads the Codex credential itself and posts to the subscription's images
//     endpoint. Botkins doesn't: that would mean holding the tokens, which this must not do.
// What is inferred, not verified:
//   - That the model calls the tool when told to in its instructions (Hermes notes a host model "was
//     free to answer in text instead of calling the tool"); a turn that ends with no picture is a
//     failure with the model's own words.
//   - That a refusal reads as safety or policy words in that reply (SOUNDS_REFUSED).
//   - The shape asked for is written into the prompt, since the tool has no size argument.
// Codex's own engine runs chats with `features.image_generation: false` (providers/codex), so a bot
// on the Codex engine makes pictures with Botkins' generate_image tool like any other bot.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageError, SOUNDS_REFUSED, WORDS, aspectOr, cleanDetail, fromBase64 } from "./common.mjs";

const SHAPES = { "1:1": "square (1:1)", "3:2": "landscape (3:2)", "2:3": "portrait (2:3)", "16:9": "wide landscape (16:9)", "9:16": "tall portrait (9:16)" };
const RULES =
  "You make pictures. For every message, call the image generation tool (image_gen.imagegen) exactly once, with the person's description as the prompt, word for word, and the shape asked for. When pictures are attached, pass their paths as referenced_image_paths. Never ask a question and never answer in text instead. If the tool fails, say why in one short sentence.";
/** Every Codex feature off but the image tool: the thread only makes pictures. */
const FEATURES = {
  shell_tool: false, unified_exec: false, apply_patch_freeform: false, apps: false, plugins: false, hooks: false, codex_hooks: false,
  multi_agent: false, js_repl: false, browser_use: false, computer_use: false, image_generation: true, memories: false,
  memory_tool: false, view_image: false, code_mode: false, web_search: false, standalone_web_search: false, collab: false,
  multi_agent_v2: false, goals: false, tool_search: false, tool_suggest: false,
};
const START_MS = 30_000;

/** Words for the plan's limit, with when it resets when Codex says. */
function limitWords(failure) {
  const at = Number(failure?.resetsAt);
  const when = Number.isFinite(at) && at > 0 ? " It resets " + new Date(at * (at < 1e12 ? 1000 : 1)).toLocaleString() + "." : "";
  return "You've reached your ChatGPT plan's limit for pictures." + when;
}

/**
 * @param ctx.connect   async () => a JSON-RPC peer to `codex app-server` (StdioRpc), the Codex provider's CLI
 * @param ctx.signedIn  async () => true when Codex is installed and signed in
 */
export async function chatgpt(req, { connect, signedIn, signal, timeoutMs = 6 * 60_000, onProgress = () => {}, folder = () => mkdtemp(join(tmpdir(), "botkins-image-")) }) {
  if (!(await signedIn().catch(() => false))) throw new ImageError("setup", "Sign in to ChatGPT in Settings › Model providers › Codex to make pictures on your subscription.");
  if (signal?.aborted) throw new ImageError("stopped");
  const dir = await folder();
  let rpc;
  const turn = { id: null, item: null, said: [], done: null, error: null };
  let settle;
  try {
    rpc = await connect();
    rpc.onNotification?.((method, params) => {
      if (params?.threadId && turn.thread && params.threadId !== turn.thread) return;
      if ((method === "item/started" || method === "item/completed") && params?.item?.type === "imageGeneration") {
        if (method === "item/started") onProgress("Making the image");
        else turn.item = params.item;
      } else if (method === "item/completed" && params?.item?.type === "agentMessage" && typeof params.item.text === "string") turn.said.push(params.item.text);
      else if (method === "error" && params?.error) turn.error = params.error;
      else if (method === "turn/completed" && (!turn.id || params?.turn?.id === turn.id)) {
        turn.done = params.turn ?? {};
        settle?.();
      }
    });
    await rpc.request("initialize", { clientInfo: { name: "botkins-images", title: "Botkins images", version: "1" }, capabilities: { experimentalApi: true } }, START_MS);
    rpc.notify("initialized");
    const config = await rpc.request("config/read", { includeLayers: false }, 15_000).catch(() => null);
    const servers = Object.keys(config?.config?.mcp_servers ?? {});
    const started = await rpc.request(
      "thread/start",
      {
        cwd: dir,
        ephemeral: true,
        persistSession: false,
        sandbox: "read-only",
        approvalPolicy: "never",
        baseInstructions: RULES,
        config: { web_search: "disabled", mcp_servers: Object.fromEntries(servers.map((s) => [s, { enabled: false }])), features: FEATURES, agents: { enabled: false } },
      },
      START_MS,
    );
    turn.thread = started?.thread?.id;
    if (!turn.thread) throw new ImageError("provider", "Codex didn't start.");
    const inputs = [];
    for (const [index, image] of (req.inputs ?? []).slice(0, 5).entries()) {
      const path = join(dir, "input-" + (index + 1) + "." + (image.mime.split("/")[1] || "png"));
      await writeFile(path, image.bytes, { mode: 0o600 });
      inputs.push({ type: "localImage", path });
    }
    const out = [];
    for (let n = 0; n < req.count; n++) {
      if (req.count > 1) onProgress("Making image " + (n + 1) + " of " + req.count, n / req.count);
      Object.assign(turn, { id: null, item: null, said: [], done: null, error: null });
      const finished = new Promise((resolve) => (settle = resolve));
      const text = "Make this picture, " + SHAPES[aspectOr(req.aspect)] + ":\n\n" + req.prompt;
      const begun = await rpc.request("turn/start", { threadId: turn.thread, input: [{ type: "text", text, text_elements: [] }, ...inputs] }, START_MS);
      turn.id = begun?.turn?.id ?? null;
      let timer;
      const stopped = new Promise((resolve) => {
        if (signal) signal.addEventListener("abort", () => resolve("stopped"), { once: true });
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      const how = await Promise.race([finished.then(() => "done"), stopped]);
      clearTimeout(timer);
      if (how !== "done") {
        await rpc.request("turn/interrupt", { threadId: turn.thread, turnId: turn.id }, 10_000).catch(() => {});
        throw new ImageError(how);
      }
      out.push(await pictureOf(turn));
    }
    return out;
  } catch (error) {
    if (error instanceof ImageError) throw error;
    if (signal?.aborted) throw new ImageError("stopped");
    throw new ImageError("provider", "Codex couldn't make the picture.", cleanDetail(error?.message ?? error));
  } finally {
    await rpc?.close?.().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** The picture a finished turn made, or the error it ended with. */
export async function pictureOf(turn) {
  const item = turn.item;
  const said = cleanDetail(turn.said.join(" "));
  if (item?.status === "completed") {
    if (typeof item.result === "string" && item.result) return { bytes: fromBase64(item.result) };
    if (typeof item.savedPath === "string" && item.savedPath) return { bytes: await readFile(item.savedPath).catch(() => Buffer.alloc(0)) };
    throw new ImageError("invalid", WORDS.invalid, "Codex finished with no picture.");
  }
  if (item?.failure?.type === "usageLimitExceeded") throw new ImageError("provider", limitWords(item.failure), "usageLimitExceeded");
  const error = turn.error;
  const info = JSON.stringify(error?.codexErrorInfo ?? "");
  if (/usage|limit|rate/i.test(info)) throw new ImageError("provider", "Your ChatGPT plan's limit was reached. Try again later.", cleanDetail(error?.message));
  if (error?.message && !said) throw new ImageError(SOUNDS_REFUSED.test(error.message) ? "refused" : "provider", SOUNDS_REFUSED.test(error.message) ? WORDS.refused : WORDS.provider, cleanDetail(error.message));
  if (SOUNDS_REFUSED.test(said)) throw new ImageError("refused", WORDS.refused, said);
  if (item?.status === "failed") throw new ImageError("provider", WORDS.provider, said || undefined);
  if (turn.done?.status === "failed") throw new ImageError("provider", WORDS.provider, cleanDetail(turn.done?.error?.message) || said || undefined);
  throw new ImageError("provider", "ChatGPT answered without making a picture.", said || undefined);
}
