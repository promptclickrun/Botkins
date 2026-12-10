// Image generation's tool, settings and items (desktop/images/index.mjs, settings.mjs): the tool's
// limits, what it tells a bot when nothing is set up, the item going from working to done or failed
// in place, Stop, which pictures may be sent to a provider, keys kept in the vault and never shown,
// an address change dropping its key, "Try again", the test picture, and a generation the app was
// closed on. Adapters are stand-ins here; test/image-adapters.test.mjs covers each one.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageError } from "../desktop/images/common.mjs";
import { IMAGE_METHODS, ImageMaker, MAX_IMAGES, aspectName } from "../desktop/images/index.mjs";
import { IMAGE_PROVIDER_IDS, KEY_IDS, NOT_SET_UP, applyImageSettings, modelFor, needsFor, normaliseImageSettings, serverAddress } from "../desktop/images/settings.mjs";

function png(width = 64, height = 64) {
  const b = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
const SECRET = "sk-image-test-0123456789abcdef";

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "botkins-images-"));
  const entries = new Map();
  const bot = { id: "b1", name: "Patch" };
  const chat = { id: "c1", botId: "b1" };
  const run = { id: "r1", chatId: "c1", status: "Working" };
  const task = {};
  const botFolder = join(dir, "files", "b1");
  mkdirSync(botFolder, { recursive: true });
  const ws = {
    dir,
    notified: 0,
    notify() {
      this.notified++;
    },
    vault: { get: (id) => entries.get(id) ?? null, has: (id) => entries.has(id), put: (secret, _meta, id) => entries.set(id, secret), remove: (id) => entries.delete(id) },
    entries,
    providers: { get: () => undefined },
    state: { runs: [run], chats: [chat] },
    active: new Map([[chat.id, task]]),
    artifacts: { rows: [], record(path, info) { this.rows.push({ path, ...info }); return { id: "a" + this.rows.length }; } },
    artifactEvents: { roots: () => [botFolder] },
  };
  return { ws, bot, chat, run, task, botFolder };
}

/** An adapter that answers `count` pictures, or fails as it is told. */
const stand = (answer) => async (req, ctx) => {
  if (typeof answer === "function") return answer(req, ctx);
  return Array.from({ length: req.count }, () => ({ bytes: png() }));
};

test("the calls and the cap", () => {
  assert.deepEqual(IMAGE_METHODS, ["images.settings", "images.set", "images.setKey", "images.test", "images.retry"]);
  assert.equal(MAX_IMAGES, 4);
  assert.equal(aspectName({ width: 16, height: 9 }), "16:9");
  assert.equal(aspectName({ width: 5, height: 7 }), "1:1");
});

// ── Settings rules ──────────────────────────────────────────────────────────────────────────────

test("settings: a damaged file is no settings, and unknown fields and bad values are dropped", () => {
  assert.deepEqual(normaliseImageSettings(null), { provider: null, aspect: "1:1", models: {}, servers: {}, foundryRoute: "auto" });
  const kept = normaliseImageSettings({ provider: "fal", aspect: "16:9", models: { fal: "fal-ai/flux/dev", openai: "bad model!" , chatgpt: "x" }, servers: { a1111: "http://127.0.0.1:7860/", compatible: "ftp://x" }, extra: 1 });
  assert.deepEqual(kept, { provider: "fal", aspect: "16:9", models: { fal: "fal-ai/flux/dev" }, servers: { a1111: "http://127.0.0.1:7860" }, foundryRoute: "auto" });
});

test("settings: a change is checked, and a server's new address drops the key saved for it", () => {
  const { settings, keyDropped } = applyImageSettings({}, { provider: "compatible", servers: { compatible: "https://gw.example.test/v1/" }, models: { compatible: "flux" } });
  assert.equal(settings.servers.compatible, "https://gw.example.test/v1");
  assert.deepEqual(keyDropped, ["compatible"]);
  assert.deepEqual(applyImageSettings(settings, { servers: { compatible: "https://gw.example.test/v1" } }).keyDropped, [], "the same address keeps its key");
  assert.deepEqual(applyImageSettings(settings, { servers: { compatible: null } }).keyDropped, ["compatible"]);
  assert.deepEqual(applyImageSettings({}, { servers: { a1111: "http://192.168.1.9:7860" } }).keyDropped, [], "a server with no key drops nothing");
  for (const [patch, words] of [
    [{ provider: "midjourney" }, /one of/],
    [{ aspect: "4:3" }, /shape/],
    [{ servers: { openai: "https://x.test" } }, /no address/],
    [{ servers: { compatible: "http://203.0.113.5/v1" } }, /https/],
    [{ servers: { compatible: "https://user:pw@x.test/v1" } }, /user name/],
    [{ models: { chatgpt: "gpt-image-1" } }, /one model/],
    [{ models: { fal: "flux" } }, /fal-ai\/flux\/dev/],
    [{ key: "x" }, /don't take "key"/],
  ])
    assert.throws(() => applyImageSettings({}, patch), words);
  assert.equal(serverAddress("http://localhost:8188/"), "http://localhost:8188");
});

test("settings: what each provider still needs, in one sentence", () => {
  const s = normaliseImageSettings({});
  assert.match(needsFor(s, "openai", {}), /Paste your OpenAI key/);
  assert.equal(needsFor(s, "openai", { hasKey: true }), null);
  assert.match(needsFor(s, "chatgpt", { signedIn: false }), /Settings › Model providers › Codex/);
  assert.equal(needsFor(s, "chatgpt", { signedIn: true }), null);
  assert.match(needsFor(s, "foundry", { foundry: { hasKey: false } }), /Set up Azure Foundry/);
  assert.match(needsFor(s, "foundry", { foundry: { hasKey: true, endpoint: "https://r.services.ai.azure.com/openai/v1" } }), /deployment/);
  assert.match(needsFor(s, "compatible", {}), /address/);
  const local = normaliseImageSettings({ servers: { compatible: "http://localhost:8080/v1" }, models: { compatible: "sdxl" } });
  assert.equal(needsFor(local, "compatible", {}), null, "a server on this computer needs no key");
  const away = normaliseImageSettings({ servers: { compatible: "https://gw.example.test/v1" }, models: { compatible: "sdxl" } });
  assert.match(needsFor(away, "compatible", {}), /key/);
  assert.equal(needsFor(s, "a1111", {}), null, "the web UI starts at its usual address");
  assert.match(needsFor(s, "comfyui", {}), /checkpoint/);
  assert.equal(modelFor(s, "openai"), "gpt-image-2.6-flare");
  assert.equal(modelFor(s, "chatgpt"), "gpt-image-2");
  assert.equal(modelFor(s, "comfyui"), "");
  assert.deepEqual(IMAGE_PROVIDER_IDS, ["openai", "chatgpt", "foundry", "gemini", "fal", "compatible", "a1111", "comfyui"]);
});

test("keys: kept in the vault under images-<provider>, never in the settings file or the status", async () => {
  const { ws } = workspace();
  const maker = new ImageMaker(ws, { codex: { signedIn: async () => false } });
  await maker.setKey("openai", "  " + SECRET + "  ");
  assert.equal(ws.entries.get(KEY_IDS.openai), SECRET);
  const status = await maker.set({ provider: "openai" });
  assert.ok(!JSON.stringify(status).includes(SECRET));
  assert.equal(status.providers.find((p) => p.id === "openai").hasKey, true);
  assert.equal(status.ready, true);
  assert.ok(!readFileSync(join(ws.dir, "images.json"), "utf8").includes(SECRET));
  assert.equal((statSync(join(ws.dir, "images.json")).mode & 0o777).toString(8), "600");
  await assert.rejects(maker.setKey("chatgpt", SECRET), /takes no key/);
  await assert.rejects(maker.setKey("openai", "two words"), /one word/);
  await maker.setKey("compatible", SECRET);
  await maker.set({ servers: { compatible: "https://gw.example.test/v1" } });
  assert.equal(ws.entries.has(KEY_IDS.compatible), false, "a new address drops the key saved for the old one");
  await maker.setKey("openai", null);
  assert.equal(ws.entries.has(KEY_IDS.openai), false);
});

test("status: with nothing chosen it says what to set up, and lists every provider with what it needs", async () => {
  const { ws } = workspace();
  const status = await new ImageMaker(ws, { codex: { signedIn: async () => true } }).status();
  assert.equal(status.provider, null);
  assert.equal(status.ready, false);
  assert.match(status.needs, /Choose/);
  assert.equal(status.providers.length, 8);
  assert.equal(status.providers.find((p) => p.id === "chatgpt").ready, true);
  assert.equal(status.providers.find((p) => p.id === "a1111").serverDefault, "http://127.0.0.1:7860");
});

// ── The tool ────────────────────────────────────────────────────────────────────────────────────

const ready = async (maker, ws, provider = "openai") => {
  ws.entries.set(KEY_IDS.openai, SECRET);
  await maker.set({ provider });
};

test("tool: offered in a turn the person sees, never in a helper or a panel refresh", () => {
  const { ws, bot, chat, run, task } = workspace();
  const maker = new ImageMaker(ws);
  const [tool] = maker.tools(bot, chat, run, task);
  assert.equal(tool.name, "generate_image");
  assert.equal(tool.family, "images");
  assert.deepEqual(tool.parameters.required, ["prompt"]);
  assert.equal(tool.parameters.properties.count.maximum, 4);
  assert.equal(maker.tools(bot, { ...chat, helper: true }, run, task).length, 0);
  assert.equal(maker.tools(bot, chat, { ...run, panelId: "p" }, task).length, 0);
});

test("tool: its limits are checked before anything is sent", async () => {
  const { ws, bot, chat, run, task } = workspace();
  let asked = 0;
  const maker = new ImageMaker(ws, { adapters: { openai: stand(() => (asked++, [{ bytes: png() }])) } });
  await ready(maker, ws);
  const [tool] = maker.tools(bot, chat, run, task);
  for (const [args, words] of [
    [{}, /Give a prompt/],
    [{ prompt: "x".repeat(4001) }, /at most 4000/],
    [{ prompt: "a fox", count: 5 }, /1 to 4/],
    [{ prompt: "a fox", count: 1.5 }, /1 to 4/],
    [{ prompt: "a fox", aspect_ratio: "4:3" }, /aspect_ratio/],
    [{ prompt: "a fox", images: ["a", "b", "c", "d", "e"] }, /at most 4/],
    [{ prompt: "a fox", images: ["relative.png"] }, /absolute/],
  ])
    await assert.rejects(tool.handler(args, {}), words);
  assert.equal(asked, 0);
  assert.equal(run.images, undefined, "no item for a call that was refused");
});

test("tool: with nothing set up it tells the bot in words it can pass on, and the item says so", async () => {
  const { ws, bot, chat, run, task } = workspace();
  const maker = new ImageMaker(ws);
  const [tool] = maker.tools(bot, chat, run, task);
  await assert.rejects(tool.handler({ prompt: "a fox" }, {}), (error) => error.message.startsWith(NOT_SET_UP));
  assert.equal(run.images[0].status, "failed");
  assert.equal(run.images[0].failure.kind, "setup");
});

test("tool: the item is working with progress, then done in place with the saved pictures as the chat's artifacts", async () => {
  const { ws, bot, chat, run, task } = workspace();
  let seen;
  const maker = new ImageMaker(ws, {
    adapters: {
      openai: stand(async (req, ctx) => {
        seen = { ...run.images[0] };
        ctx.onProgress("In queue · 1 ahead");
        return [{ bytes: png(1536, 1024) }, { bytes: png(1536, 1024) }];
      }),
    },
  });
  await ready(maker, ws);
  const [tool] = maker.tools(bot, chat, run, task);
  const said = await tool.handler({ prompt: "A red fox", aspect_ratio: "3:2", count: 2 }, {});
  assert.equal(seen.status, "working");
  assert.equal(seen.width, 3);
  assert.equal(seen.height, 2);
  assert.equal(seen.count, 2);
  const [job] = run.images;
  assert.equal(job.status, "done");
  assert.equal(job.provider, "OpenAI");
  assert.equal(job.images.length, 2);
  assert.equal(job.progress, undefined, "progress goes once it is done");
  for (const image of job.images) {
    assert.ok(image.path.startsWith(join(ws.dir, "files", "b1", "images")));
    assert.equal((statSync(image.path).mode & 0o777).toString(8), "600");
    assert.equal(image.width, 1536);
    assert.equal(image.mime, "image/png");
  }
  assert.deepEqual(ws.artifacts.rows.map((row) => [row.chatId, row.botId, row.source]), [["c1", "b1", "media"], ["c1", "b1", "media"]]);
  assert.match(said, /Made 2 pictures with OpenAI/);
  assert.match(said, /don't send them again with MEDIA:/);
  assert.ok(ws.notified >= 3);
});

test("tool: a refusal, a provider failure and an answer that isn't a picture fail in place with plain words", async () => {
  for (const [answer, kind] of [
    [() => { throw new ImageError("refused", "The provider refused this image for its content. Try a different prompt.", "Blocked: safety"); }, "refused"],
    [() => { throw new ImageError("provider", "The image provider failed.", "HTTP 500"); }, "provider"],
    [() => [{ bytes: Buffer.from("<html>no</html>") }], "invalid"],
    [() => { throw new Error("socket hang up " + SECRET); }, "provider"],
  ]) {
    const { ws, bot, chat, run, task } = workspace();
    const maker = new ImageMaker(ws, { adapters: { openai: stand(answer) } });
    await ready(maker, ws);
    const [tool] = maker.tools(bot, chat, run, task);
    await assert.rejects(tool.handler({ prompt: "a fox" }, {}), (error) => !error.message.includes(SECRET));
    assert.equal(run.images[0].status, "failed", kind);
    assert.equal(run.images[0].failure.kind, kind);
    assert.ok(!JSON.stringify(run.images).includes(SECRET));
  }
});

test("tool: the turn's Stop stops the provider and the item says Stopped", async () => {
  const { ws, bot, chat, run, task } = workspace();
  const maker = new ImageMaker(ws, {
    adapters: { openai: stand((req, ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new ImageError("stopped"))))) },
  });
  await ready(maker, ws);
  const [tool] = maker.tools(bot, chat, run, task);
  const harness = new AbortController();
  const waiting = tool.handler({ prompt: "a fox" }, { signal: harness.signal });
  setTimeout(() => harness.abort(), 10);
  await assert.rejects(waiting, /Stopped/);
  assert.equal(run.images[0].failure.kind, "stopped");
  // A turn that ends with no signal from its harness stops it too.
  const second = workspace();
  const maker2 = new ImageMaker(second.ws, { adapters: { openai: stand((req, ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(new ImageError("stopped"))))) } });
  await ready(maker2, second.ws);
  const [tool2] = maker2.tools(second.bot, second.chat, second.run, second.task);
  const waiting2 = tool2.handler({ prompt: "a fox" }, {});
  setTimeout(() => (second.task.stopped = true), 10);
  await assert.rejects(waiting2, /Stopped/);
});

test("tool: only pictures from this chat or the bot's own folders go to a provider", async () => {
  const { ws, bot, chat, run, task, botFolder } = workspace();
  let inputs;
  const maker = new ImageMaker(ws, { adapters: { openai: stand((req) => ((inputs = req.inputs), [{ bytes: png() }])) } });
  await ready(maker, ws);
  const mine = join(botFolder, "fox.png");
  writeFileSync(mine, png());
  const elsewhere = join(ws.dir, "secret.png");
  writeFileSync(elsewhere, png());
  const notPicture = join(botFolder, "notes.png");
  writeFileSync(notPicture, "not a picture");
  const [tool] = maker.tools(bot, chat, run, task);
  await assert.rejects(tool.handler({ prompt: "a fox", images: [elsewhere] }, {}), /Only pictures from this chat/);
  await assert.rejects(tool.handler({ prompt: "a fox", images: [notPicture] }, {}), /isn't a PNG/);
  ws.artifacts.rows.push({ path: elsewhere, chatId: "c1", botId: "b1" });
  await tool.handler({ prompt: "make it blue", images: [mine, elsewhere] }, {});
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].mime, "image/png");
  assert.equal(run.images.at(-1).edit, true);
});

test("Try again: makes the same pictures again in the same item; refused for a refusal and for one still being made", async () => {
  const { ws, bot, chat, run, task } = workspace();
  let fail = true;
  const maker = new ImageMaker(ws, { adapters: { openai: stand(() => { if (fail) throw new ImageError("timeout"); return [{ bytes: png() }]; }) } });
  await ready(maker, ws);
  const [tool] = maker.tools(bot, chat, run, task);
  await assert.rejects(tool.handler({ prompt: "a fox" }, {}));
  const job = run.images[0];
  assert.equal(job.failure.kind, "timeout");
  run.status = "Done";
  fail = false;
  await maker.retry("c1", "r1", job.id);
  assert.equal(job.again, true, "while it is made again after its turn, it isn't read as cut off");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(job.status, "done");
  assert.equal(job.again, undefined);
  assert.equal(run.images.length, 1, "the same item");
  await assert.rejects(maker.retry("c1", "r1", job.id), /was made/);
  await assert.rejects(maker.retry("c1", "r1", "nope"), /isn't in this chat/);
  job.status = "failed";
  job.failure = { kind: "refused" };
  await assert.rejects(maker.retry("c1", "r1", job.id), /refused/);
  job.status = "working";
  run.status = "Working";
  await assert.rejects(maker.retry("c1", "r1", job.id), /still being made/);
});

test("a generation under way when the app closed is interrupted when it opens again", () => {
  const { ws, run } = workspace();
  run.images = [{ id: "g", status: "working", progress: "In queue", again: true }];
  new ImageMaker(ws);
  assert.deepEqual(run.images[0], { id: "g", status: "failed", failure: { kind: "interrupted" } });
});

test("Make a test image: the picture to show, or the failure in plain words; nothing is saved", async () => {
  const { ws } = workspace();
  const maker = new ImageMaker(ws, { adapters: { openai: stand(() => [{ bytes: png(1024, 1024) }]) } });
  assert.deepEqual((await maker.test()).failure.kind, "setup");
  await ready(maker, ws);
  const good = await maker.test();
  assert.equal(good.ok, true);
  assert.equal(good.provider, "OpenAI");
  assert.equal(good.image.mime, "image/png");
  assert.equal(good.image.width, 1024);
  assert.equal(Buffer.from(good.image.base64, "base64").length, 45);
  const failing = new ImageMaker(ws, { adapters: { openai: stand(() => { throw new ImageError("refused", "refused words", "their words"); }) } });
  const bad = await failing.test();
  assert.deepEqual(bad, { ok: false, failure: { kind: "refused", message: "refused words", detail: "their words" } });
});
