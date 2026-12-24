// Writes tests/golden/*.json from the real JavaScript modules (desktop/desktop/images, avatar-*, link/*)
// so the Rust crate is checked against what the JavaScript host really does. Run it from anywhere with
// Node 24 (`node rust/crates/bk-images/tests/generate.mjs`); the files it writes are committed, and
// no test needs Node to run. Keys are made up and no request leaves this process.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
const mod = (path) => import(pathToFileURL(join(desktop, "desktop", path)).href);
const out = (name, value) => {
  mkdirSync(join(here, "golden"), { recursive: true });
  writeFileSync(join(here, "golden", name + ".json"), JSON.stringify(value));
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function png(width = 1536, height = 1024) {
  const b = Buffer.alloc(45);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
const PICTURE = png();
const PICTURE_B64 = PICTURE.toString("base64");
const fx = JSON.parse(readFileSync(join(desktop, "test/fixtures/images/responses.json"), "utf8").replaceAll('"PICTURE"', JSON.stringify(PICTURE_B64)));
const KEY = "sk-test-0123456789abcdefghijklmnop";

// ── Providers ───────────────────────────────────────────────────────────────────────────────────

const { azure } = await mod("images/azure.mjs");
const { fal } = await mod("images/fal.mjs");
const { gemini } = await mod("images/gemini.mjs");
const { a1111, comfyui } = await mod("images/local.mjs");
const { compatible, openai } = await mod("images/openai.mjs");
const { ImageError } = await mod("images/common.mjs");
const adapters = { openai, compatible, azure, gemini, fal, a1111, comfyui };

const json = (status, body) => ({ status, json: body });
const bytes = (status, data, type = "image/png") => ({ status, bytes: data.toString("base64"), type });
const text = (status, body, type = "text/html") => ({ status, bytes: Buffer.from(body).toString("base64"), type });
const input = (name) => ({ bytes: PICTURE_B64, mime: "image/png", ...(name && { name }) });
const req = (over = {}) => ({ prompt: "A red fox in an autumn forest", aspect: "3:2", count: 1, model: "", inputs: [], ...over });
const AZ = { key: KEY, endpoint: "https://res.services.ai.azure.com/openai/v1" };
const falRoutes = (status = [fx.fal.inQueue, fx.fal.inProgress, fx.fal.completed], result = json(200, fx.fal.result)) => [
  { method: "POST", equals: "https://queue.fal.run/fal-ai/flux/dev", answer: json(200, fx.fal.submitted) },
  { ends: "/status", sequence: status.map((s) => json(200, s)) },
  { method: "PUT", ends: "/cancel", answer: json(202, { status: "CANCELLATION_REQUESTED" }) },
  { equals: fx.fal.submitted.response_url, answer: result },
  { starts: "https://v3.fal.media/", answer: bytes(200, PICTURE) },
];

const cases = [
  { id: "openai ok", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.openai.ok) }] },
  { id: "openai two 16:9", adapter: "openai", req: req({ count: 2, aspect: "16:9", model: "gpt-image-2" }), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.openai.two) }] },
  { id: "openai edit", adapter: "openai", req: req({ inputs: [input("a.png")] }), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.openai.ok) }] },
  { id: "openai refused", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(400, fx.openai.refused) }] },
  { id: "openai bad key", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(401, fx.openai.badKey) }] },
  { id: "openai busy", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(429, fx.openai.busy) }] },
  { id: "openai url answer", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.openai.url) }] },
  { id: "openai html answer", adapter: "openai", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: text(502, "<html>Bad gateway</html>") }] },
  { id: "openai no key", adapter: "openai", req: req(), ctx: { key: null }, routes: [] },
  { id: "compatible local", adapter: "compatible", req: req({ model: "sdxl" }), ctx: { key: null, base: "http://localhost:8080/v1", local: true }, routes: [{ any: true, answer: json(200, fx.openai.ok) }] },
  { id: "compatible edit", adapter: "compatible", req: req({ model: "sdxl", inputs: [input("a.png")] }), ctx: { key: KEY, base: "https://gw.example.test/v1" }, routes: [{ any: true, answer: json(200, fx.openai.ok) }] },
  { id: "compatible no base", adapter: "compatible", req: req(), ctx: { key: null }, routes: [] },
  { id: "azure ok", adapter: "azure", req: req({ model: "gpt-image-1.5" }), ctx: { ...AZ }, routes: [{ any: true, answer: json(200, fx.azure.ok) }] },
  { id: "azure edit", adapter: "azure", req: req({ model: "gpt-image-1.5", inputs: [input("a.png"), input("b.png")] }), ctx: { ...AZ, apiVersion: "2025-04-01-preview" }, routes: [{ any: true, answer: json(200, fx.azure.ok) }] },
  { id: "azure mai", adapter: "azure", req: req({ model: "MAI-Image-2.7", count: 2, aspect: "16:9" }), ctx: { ...AZ }, routes: [{ any: true, answer: json(200, fx.azure.ok) }] },
  { id: "azure mai edit", adapter: "azure", req: req({ model: "MAI-Image-2.7", inputs: [input(), input()] }), ctx: { ...AZ }, routes: [{ any: true, answer: json(200, fx.azure.ok) }] },
  { id: "azure refused", adapter: "azure", req: req({ model: "gpt-image-1.5" }), ctx: { ...AZ }, routes: [{ any: true, answer: json(400, fx.azure.refused) }] },
  { id: "azure filtered", adapter: "azure", req: req({ model: "gpt-image-1.5" }), ctx: { ...AZ }, routes: [{ any: true, answer: json(200, fx.azure.filtered) }] },
  { id: "gemini ok", adapter: "gemini", req: req({ aspect: "9:16" }), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.gemini.ok) }] },
  { id: "gemini edit two", adapter: "gemini", req: req({ count: 2, inputs: [input()] }), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.gemini.ok) }] },
  { id: "gemini text only", adapter: "gemini", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.gemini.textOnly) }] },
  { id: "gemini failed", adapter: "gemini", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(200, fx.gemini.failed) }] },
  { id: "gemini bad key", adapter: "gemini", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(400, fx.gemini.badKey) }] },
  { id: "fal flow", adapter: "fal", req: req(), ctx: { key: KEY }, progress: true, routes: falRoutes() },
  { id: "fal edit", adapter: "fal", req: req({ inputs: [input()] }), ctx: { key: KEY }, routes: falRoutes() },
  { id: "fal flagged", adapter: "fal", req: req(), ctx: { key: KEY }, routes: falRoutes(undefined, json(200, fx.fal.flagged)) },
  { id: "fal completed error", adapter: "fal", req: req(), ctx: { key: KEY }, routes: falRoutes([fx.fal.completedError]) },
  { id: "fal bad key", adapter: "fal", req: req(), ctx: { key: KEY }, routes: [{ any: true, answer: json(401, fx.fal.badKey) }] },
  { id: "a1111 batch", adapter: "a1111", req: req({ count: 2, model: "sdxl.safetensors" }), ctx: { base: "http://127.0.0.1:7860" }, routes: [{ ends: "/sdapi/v1/txt2img", answer: json(200, { images: ["GRID", PICTURE_B64, PICTURE_B64] }) }, { contains: "/sdapi/v1/progress", answer: json(200, fx.a1111.progress) }] },
  { id: "a1111 edit", adapter: "a1111", req: req({ inputs: [input()] }), ctx: { base: "http://127.0.0.1:7860" }, routes: [{ ends: "/img2img", answer: json(200, fx.a1111.ok) }, { any: true, answer: json(200, {}) }] },
  { id: "a1111 no api", adapter: "a1111", req: req(), ctx: { base: "http://127.0.0.1:7860" }, routes: [{ ends: "/txt2img", answer: json(404, { detail: "Not Found" }) }, { any: true, answer: json(200, {}) }] },
  { id: "comfyui flow", adapter: "comfyui", req: req({ model: "v1-5-pruned-emaonly.safetensors" }), ctx: { base: "http://127.0.0.1:8188", seed: 7 }, routes: [{ ends: "/prompt", answer: json(200, fx.comfyui.queued) }, { contains: "/history/", sequence: [json(200, {}), json(200, fx.comfyui.history)] }, { contains: "/view?", answer: bytes(200, PICTURE) }] },
  { id: "comfyui missing checkpoint", adapter: "comfyui", req: req({ model: "missing.safetensors" }), ctx: { base: "http://127.0.0.1:8188", seed: 7 }, routes: [{ any: true, answer: json(400, fx.comfyui.badCheckpoint) }] },
  { id: "comfyui no checkpoint", adapter: "comfyui", req: req(), ctx: { base: "http://127.0.0.1:8188", seed: 7 }, routes: [] },
];

function matches(route, url, init) {
  if (route.method && (init.method ?? "GET") !== route.method) return false;
  if (route.any) return true;
  if (route.equals) return url === route.equals;
  if (route.ends) return url.endsWith(route.ends) || (route.ends === "/status" && url.endsWith("/status"));
  if (route.contains) return url.includes(route.contains);
  if (route.starts) return url.startsWith(route.starts);
  return false;
}
function respond(answer) {
  if (answer.json !== undefined) return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { "content-type": "application/json" } });
  return new Response(Buffer.from(answer.bytes, "base64"), { status: answer.status, headers: { "content-type": answer.type } });
}
function describeBody(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return { json: JSON.parse(body) };
  if (body instanceof FormData) {
    const parts = [];
    for (const [name, value] of body.entries()) parts.push(typeof value === "string" ? { name, value } : { name, file: value.name, type: value.type, size: value.size });
    return { form: parts };
  }
  return { other: true };
}

const adapterResults = [];
for (const c of cases) {
  const calls = [];
  const used = new Map();
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ? Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])) : null, body: describeBody(init.body) });
    for (const route of c.routes) {
      if (!matches(route, String(url), init)) continue;
      if (route.sequence) {
        const n = used.get(route) ?? 0;
        used.set(route, n + 1);
        return respond(route.sequence[Math.min(n, route.sequence.length - 1)]);
      }
      return respond(route.answer);
    }
    throw new Error("No route for " + url);
  };
  const progress = [];
  const ctx = { fetch: fetcher, ...c.ctx, sleep: async () => {}, pollMs: 1, onProgress: (words, share) => progress.push([words, share ?? null]) };
  if (c.ctx.seed === undefined) delete ctx.seed;
  const request = { ...c.req, inputs: c.req.inputs.map((i) => ({ ...i, bytes: Buffer.from(i.bytes, "base64") })) };
  let result;
  try {
    const pictures = await adapters[c.adapter](request, ctx);
    result = { pictures: pictures.map((p) => sha(p.bytes)) };
  } catch (error) {
    if (!(error instanceof ImageError)) throw error;
    result = { error: { kind: error.kind, message: error.message, detail: error.detail ?? null } };
  }
  adapterResults.push({ id: c.id, adapter: c.adapter, req: c.req, ctx: c.ctx, routes: c.routes, calls, progress: c.progress ? progress : null, result });
}
out("adapters", adapterResults);

// ── Shared checks, settings ─────────────────────────────────────────────────────────────────────

const common = await mod("images/common.mjs");
const detailTexts = [
  "Incorrect API key provided: " + KEY + ". You can find your API key at https://platform.openai.com.",
  "x".repeat(1000),
  "  lots   of\n\nspace\t here  ",
  "Authorization: Bearer abcdefghijklmnop and api-key=secretsecret123 plus key=AIzaSyA-1234567890abcdef",
  "https://example.test/path?key=abc123def456&other=1 and sk-proj-AbCdEf0123456789",
  "",
  "ünïcödé ✓ text with a very long tail " + "é".repeat(400),
  "short",
];
out("clean_detail", detailTexts.map((t) => ({ text: t, secrets: [KEY, "hunter2", "ab"], clean: common.cleanDetail(t, [KEY, "hunter2", "ab"]) })));
const sniffs = [PICTURE, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(30)]), Buffer.from("GIF89a\x05\x00\x07\x00xxxxxxx"), Buffer.from("short"), Buffer.from([0xc9, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 0])];
out("sniff", sniffs.map((b) => ({ bytes: b.toString("base64"), kind: common.sniff(b) })));
const b64s = ["aGVsbG8=", "aGVs bG8", "aGVsbG8", "a-_b", "====", "", "YQ==YQ==", "!!!aGk"];
out("base64", b64s.map((t) => {
  try {
    return { text: t, bytes: common.fromBase64(t, 1000).toString("base64") };
  } catch (error) {
    return { text: t, error: { kind: error.kind, message: error.message, detail: error.detail ?? null } };
  }
}));

const settings = await mod("images/settings.mjs");
const base = settings.normaliseImageSettings({});
const patches = [
  { provider: "openai" },
  { provider: "nope" },
  { aspect: "16:9" },
  { aspect: "7:5" },
  { models: { openai: "gpt-image-2" } },
  { models: { fal: "fal-ai/flux/dev", compatible: "sdxl" } },
  { models: { fal: "not a model id" } },
  { servers: { compatible: "http://localhost:8080/v1/" } },
  { servers: { a1111: "http://user:pw@127.0.0.1:7860" } },
  { servers: { a1111: "http://127.0.0.1:7860?x=1" } },
  { servers: { comfyui: "ftp://127.0.0.1" } },
  { servers: { compatible: "https://gw.example.test/v1" } },
  { foundryRoute: "mai" },
  { foundryRoute: "other" },
  { provider: null, aspect: "3:2", models: { openai: "" } },
  {},
  "not an object",
  { extra: 1 },
];
const settingsCases = [];
for (const patch of patches) {
  try {
    const applied = settings.applyImageSettings(base, patch);
    settingsCases.push({ patch, ok: { settings: applied.settings, keyDropped: applied.keyDropped } });
  } catch (error) {
    settingsCases.push({ patch, error: { message: error.message, code: error.code ?? null } });
  }
}
// A moved server drops its key.
const withServer = settings.applyImageSettings(base, { servers: { compatible: "http://localhost:8080/v1" } }).settings;
const moved = settings.applyImageSettings(withServer, { servers: { compatible: "http://localhost:9999/v1" } });
settingsCases.push({ start: withServer, patch: { servers: { compatible: "http://localhost:9999/v1" } }, ok: { settings: moved.settings, keyDropped: moved.keyDropped } });
out("settings", { base, cases: settingsCases });
const needs = [];
for (const id of settings.IMAGE_PROVIDER_IDS) for (const hasKey of [false, true]) for (const signedIn of [false, true]) for (const endpoint of ["", "https://x.test/openai/v1"]) {
  const s = settings.applyImageSettings(base, { provider: id }).settings;
  needs.push({ id, hasKey, signedIn, endpoint, foundryKey: hasKey, needs: settings.needsFor(s, id, { hasKey, foundry: { endpoint, hasKey }, signedIn }) ?? null, model: settings.modelFor(s, id), server: settings.serverFor(s, id) });
}
out("needs", needs);

// ── Avatars ─────────────────────────────────────────────────────────────────────────────────────

const drawing = await mod("avatar-drawing.mjs");
const { avatarExamples } = await mod("avatar-examples.mjs");
const model = await mod("avatar-model.mjs");
const mk = (e) => ({ name: e.name, parts: e.parts, eyes: e.eyes });
const good = mk(avatarExamples[0]);
const clone = (v) => JSON.parse(JSON.stringify(v));
const edit = (f) => { const v = clone(good); f(v); return v; };
const shell = (d) => ({ role: "shell", fill: "#aabbcc", d });
const base2 = (d) => edit((v) => { v.parts = [shell(d), v.parts.find((p) => p.role === "paper")]; });
const drawings = [
  good, mk(avatarExamples[1]), mk(avatarExamples[2]),
  [], null, "text", { name: "A" }, { name: "A", parts: [], eyes: {}, extra: 1 }, { 2: 1, name: "A", parts: [], eyes: {} },
  edit((v) => { v.name = 5; }), edit((v) => { v.name = "   "; }), edit((v) => { v.name = "x".repeat(40); }), edit((v) => { v.name = "<b>"; }), edit((v) => { v.name = "  Nim \t bus  "; }), edit((v) => { v.name = "Café Noir"; }), edit((v) => { v.name = "e\u0301clair"; }),
  edit((v) => { v.parts = "no"; }), edit((v) => { v.parts = [v.parts[0]]; }), edit((v) => { v.parts = Array(25).fill(v.parts[0]); }),
  edit((v) => { v.parts[0].role = "hat"; }), edit((v) => { v.parts[0].fill = "red"; }), edit((v) => { v.parts[0].fill = "#ABCDEF"; }), edit((v) => { v.parts[0].extra = 1; }), edit((v) => { delete v.parts[0].d; }), edit((v) => { v.parts[0].d = 5; }),
  edit((v) => { v.parts = v.parts.filter((p) => p.role !== "paper"); v.parts.push(v.parts[0]); }),
  edit((v) => { v.parts = v.parts.filter((p) => p.role !== "shell"); v.parts.push(v.parts[0]); v.parts[v.parts.length - 1] = { ...v.parts[0], role: "paper" }; }),
  edit((v) => { v.eyes = { left: 1, right: 2 }; }), edit((v) => { v.eyes.left = "9"; }), edit((v) => { v.eyes.left = 5; }), edit((v) => { v.eyes.y = 300; }), edit((v) => { v.eyes.right = v.eyes.left + 10; }), edit((v) => { v.eyes.right = v.eyes.left + 130; }), edit((v) => { v.eyes.left = 94.123456; }), edit((v) => { v.eyes.left = Infinity; }),
  base2("M 10 10 L 20 10 L 20 20 Z"), base2("M 10 10 L 20.50, 10 L 20 20 Z"), base2("M10 10L20 10L20 20Z"), base2("M 10 10 L 20 10 L 20 20"), base2("M 10 10 L 20 10 L 20 300 Z"), base2("M 10 10 l 20 10 Z"), base2("M 10 10 L 20 10 Z"), base2("L 10 10"), base2("M 1234 10"), base2("M 10 L 20 10"), base2(""), base2("M 10 10 L 20 10 L 20 20 Z M 1 1 L 2 2 M 3 3"), base2("M 10 10 Q 20 20 30 10 Z"), base2("M 10 10 C 1 2 3 4 5 6 Z"), base2("M 1.23456 2 L 5 5 L 1 9 Z"), base2("M 10,10 L 20,10 L 20,20 Z"), base2("M 10 10 L 20 10 L 20 20 Z Z"), base2("M 10 10 L 20 10 L 20 20 Z \n"), base2("M 10 10 L 20 10 L 20 20 Z 5"), base2("M 12. 3 L 4 5 L 6 7 Z"), base2("M 1 2 3 L 4 5 L 6 7 Z"), base2("M 10 10 L 20 10 , L 20 20 Z"), base2("M 10 10 L 20 10 L 20 20 Z" + " L 1 1".repeat(200)), base2("M 10 10 L 20 10 L 20 20 Z\u{1F600}"), base2("M 10 10 L 20 10 L 20 20 Z" + "x".repeat(10)),
];
const validated = [];
for (const d of drawings) {
  try {
    validated.push({ drawing: d, ok: drawing.validateAvatarDrawing(d) });
  } catch (error) {
    validated.push({ drawing: d, error: error.message });
  }
}
out("avatar_validate", validated);

// Compiled faces: the SVG text, the colors and every refusal of the checks, without the encoded images.
const compiled = [];
const compileCases = [
  ...avatarExamples.map((e) => [mk(e), true]),
  [edit((v) => { v.eyes.left = 30; v.eyes.right = 60; }), false],
  [edit((v) => { v.eyes.y = 60; }), false],
  [edit((v) => { v.parts.find((p) => p.role === "paper").fill = "#202020"; }), false],
  [edit((v) => { v.parts = v.parts.map((p) => ({ ...p, d: "M 100 100 L 110 100 L 110 110 Z" })); v.parts[v.parts.length - 1].role = "paper"; }), true],
  [edit((v) => { v.parts = v.parts.map((p) => (p.role === "shell" ? { ...p, fill: "#75879e" } : p)); }), true],
];
await drawing.rasterReady?.();
const raster = await import(pathToFileURL(join(desktop, "desktop/avatar-raster.mjs")).href);
await raster.rasterReady();
for (const [d, quality] of compileCases) {
  try {
    const face = await drawing.compileAvatarDrawing(d, { checkQuality: quality });
    compiled.push({ drawing: d, quality, ok: { drawing: face.drawing, source: face.source, geometry: face.geometry, colors: face.colors, layerNames: Object.keys(face.layers), preview: face.preview } });
  } catch (error) {
    compiled.push({ drawing: d, quality, error: error.message });
  }
}
out("avatar_compile", compiled);

const shapes = [
  { name: "  --sunny   <cloud>!  ", parts: [{ role: " SHELL ", fill: "#ABCDEF", d: "M10 10 h20 v20 z" }], eyes: { left: "90", right: 140, y: " 150 " } },
  { drawing: good },
  [1], { parts: [], eyes: {} }, { parts: [1], eyes: {} }, { parts: [{ role: "shell", fill: "#000000", d: "M1 1 L5 5 L1 5 Z" }], eyes: {} },
  { parts: [{ role: "shell", fill: "#000000", d: "M1 1 L5 5 L1 5 Z" }], eyes: { left: 1, right: "x", y: 3 } },
  { name: "!!!", parts: [{ role: "shell", fill: "#000000", d: "M1 1 L5 5 L1 5 Z" }], eyes: { left: 1, right: 2, y: 3 } },
  { name: "O'Brien-Smith the Third and many more words", parts: [{ role: "shell", fill: "#000000", d: "M 1 1 Q 5 5 9 1 T 20 20 A 5 5 0 0 1 30 30 H 40 V 50 S 1 2 3 4 z" }], eyes: { left: 1, right: 2, y: 3 } },
  { name: "x", parts: [{ role: "shell", fill: "#000000", d: "bogus" }], eyes: { left: 1, right: 2, y: 3 } },
  { name: "x", parts: [{ role: "shell", fill: "#000000", d: "m 5 5 l 10 0 l 0 10 z" }], eyes: { left: " ", right: 2, y: 3 } },
];
const normalised = [];
for (const s of shapes) {
  try {
    normalised.push({ raw: s, ok: model.normalizeDrawing(s) });
  } catch (error) {
    normalised.push({ raw: s, error: error.message });
  }
}
out("avatar_normalize", normalised);

// ── The kit's renderer and the market, the heads ────────────────────────────────────────────────

const { botkinRenderer, POSES } = await mod("link/botkin-svg.mjs");
const kitDir = join(desktop, "design/botkins-kit");
const renderer = botkinRenderer(kitDir, () => null);
const looks = [
  {}, { head: "luna" }, { head: "luna", palette: "honey", eyes: "wink" }, { head: "pip", palette: "tidepool", eyes: "sleepy" }, { head: "wisp", palette: "FERN", eyes: "button" },
  { head: "ripple", palette: "custom", colors: ["#112233", "#445566", "#778899", "#aabbcc"], eyes: "curious" }, { head: "nope", palette: "nonsense", eyes: "square" },
  { head: "goggle", palette: "fig", eyes: "smile" }, { head: "../x" }, { head: "beacon", palette: "custom", colors: ["#112233"] },
];
const kit = [];
for (const look of looks) {
  const svgs = {};
  // The text is as long as the heads are detailed, so the file keeps its digest.
  for (const pose of [...Object.keys(POSES), "dancing"]) {
    const svg = renderer.svg(look, pose);
    svgs[pose] = svg === null ? null : sha(svg);
  }
  kit.push({ look, lookId: renderer.lookId(look), svgs });
}
out("kit", kit);

const heads = await mod("link/botkin-heads.mjs");
const retired = Object.keys(heads.RETIRED_HEADS);
const kept = [
  ...retired.map((head) => ({ head, palette: "original" })), ...heads.headIds.map((head) => ({ head, palette: "original" })), { head: "pip" }, { head: "pip", palette: "" }, { palette: "fig", head: "luna", eyes: "wink" },
  { head: "luna", palette: "custom", colors: ["#112233", "#445566", "#778899", "#aabbcc"] }, { eyes: "oval", head: "wick" }, { head: "nope" }, {}, null,
];
out("heads", {
  ids: heads.headIds, caps: heads.headCapabilities,
  kept: kept.map((look) => ({ look, kept: heads.keptLook(look), retired: heads.isRetiredHead(look?.head) })),
  defaults: ["", "a", "bot-1", "9f1c3c9e-1111-4222-8333-444455556666", "ünï", "😀", "a😀b", null, 5, ...Array.from({ length: 30 }, (_, at) => "bot-" + at)].map((id) => ({ id, look: heads.defaultLook(id) })),
});

const library = await mod("avatar-studio.mjs");
const methods = await import(pathToFileURL(join(desktop, "desktop/link/methods.mjs")).href);
const argCases = [
  ["avatars.list", [{}]], ["avatars.list", []], ["avatars.list", [1]], ["avatars.generate", [{ description: " a cat " }]], ["avatars.generate", [{ description: "" }]], ["avatars.generate", [{ description: "x".repeat(201) }]], ["avatars.generate", [{ description: "a\0b" }]],
  ["avatars.generate", [{ refine: "a".repeat(48) }]], ["avatars.generate", [{ refine: "A".repeat(48) }]], ["avatars.generate", [{ refine: "a".repeat(48), description: "x" }]],
  ["avatars.read", [{ id: "face-" + "a".repeat(64), format: "drawing" }]], ["avatars.read", [{ id: "face-x", format: "drawing" }]], ["avatars.read", [{ id: "face-" + "a".repeat(64), format: "other" }]],
  ["avatars.result", [{ token: "a".repeat(48), stage: 1 }]], ["avatars.result", [{ token: "a".repeat(48), stage: 2 }]], ["avatars.result", [{ token: "a".repeat(48) }]], ["avatars.result", [{ token: "short" }]], ["avatars.save", [{ token: "0".repeat(48) }]], ["avatars.cancel", [{ token: "0".repeat(48), extra: 1 }]], ["avatars.cancel", [{ token: 5 }, 2]],
];
out("avatar_args", argCases.map(([method, args]) => {
  try {
    return { method, args, ok: methods.remoteArgs(method, args) };
  } catch (error) {
    return { method, args, error: error.message };
  }
}));
void library;
console.log("golden written");
