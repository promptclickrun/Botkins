// Each image adapter (desktop/images) against recorded answers (test/fixtures/images/responses.json,
// shaped as each provider's documentation shows them): the request it sends, the pictures it reads,
// a provider's error, a content refusal, a deadline, the turn's Stop, and an answer that isn't a
// picture or is too large. No test reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { azure, azureRoute } from "../desktop/images/azure.mjs";
import { chatgpt } from "../desktop/images/chatgpt.mjs";
import { ImageError, checkPicture, cleanDetail, fromBase64, sniff } from "../desktop/images/common.mjs";
import { fal } from "../desktop/images/fal.mjs";
import { gemini } from "../desktop/images/gemini.mjs";
import { a1111, comfyui } from "../desktop/images/local.mjs";
import { compatible, openai } from "../desktop/images/openai.mjs";

/** A PNG's first bytes: the signature and its IHDR chunk, enough for every check here. */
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
const fx = JSON.parse(readFileSync(new URL("./fixtures/images/responses.json", import.meta.url), "utf8").replaceAll('"PICTURE"', JSON.stringify(PICTURE.toString("base64"))));
const KEY = "sk-test-0123456789abcdefghijklmnop";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bytes = (status, body, type = "image/png") => new Response(body, { status, headers: { "content-type": type } });
const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))));

/** A fetch that answers from a list of [test, answer] in order of matching, and keeps every request. */
function fake(routes) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
    for (const [match, answer] of routes) if (match(String(url), init)) return typeof answer === "function" ? answer(String(url), init) : answer.clone();
    throw new Error("No route for " + url);
  };
  return { fetch: fetcher, calls };
}
const req = (over = {}) => ({ prompt: "A red fox in an autumn forest", aspect: "3:2", count: 1, model: "", inputs: [], ...over });
const kindOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ImageError, "an ImageError, not " + error);
    return error;
  }
  assert.fail("it should have failed");
};
const noKeyIn = (error) => {
  assert.ok(!String(error.message).includes(KEY), "the message holds no key");
  assert.ok(!String(error.detail ?? "").includes(KEY), "the detail holds no key");
};

// ── Shared checks ────────────────────────────────────────────────────────────────────────────────

test("a picture is told by its bytes, with its size; anything else, or too much, is refused", () => {
  assert.deepEqual(sniff(PICTURE), { mime: "image/png", ext: "png", width: 1536, height: 1024 });
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])).mime, "image/jpeg");
  assert.equal(sniff(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), null);
  assert.equal(checkPicture(PICTURE).mime, "image/png");
  assert.equal(assert.throws(() => checkPicture(Buffer.from("<html>not a picture</html>")), ImageError) ?? "invalid", "invalid");
  try {
    checkPicture(Buffer.from("<html>not a picture</html>"));
  } catch (error) {
    assert.equal(error.kind, "invalid");
  }
  const big = Buffer.concat([PICTURE, Buffer.alloc(26 * 1024 * 1024)]);
  try {
    checkPicture(big);
    assert.fail("too large");
  } catch (error) {
    assert.equal(error.kind, "invalid");
    assert.match(error.detail, /larger than 25 MB/);
  }
  try {
    fromBase64("A".repeat(40 * 1024 * 1024));
    assert.fail("too large");
  } catch (error) {
    assert.equal(error.kind, "invalid");
  }
});

test("a provider's words lose anything secret before anyone sees them", () => {
  const said = cleanDetail("Incorrect API key provided: " + KEY + ". Bearer abc.def-ghi and https://x.test/a?key=AIzaSyABCDEFGHIJKLMNOP&ok=1\nnext line", [KEY]);
  assert.ok(!said.includes(KEY));
  assert.ok(!said.includes("AIzaSy"));
  assert.ok(!said.includes("abc.def-ghi"));
  assert.ok(!said.includes("\n"));
  assert.ok(cleanDetail("x".repeat(1000)).length <= 300);
});

// ── OpenAI and servers that speak its Images API ─────────────────────────────────────────────────

test("OpenAI: makes a picture with the documented request, and reads it from b64_json", async () => {
  const { fetch, calls } = fake([[(url) => url.endsWith("/images/generations"), json(200, fx.openai.ok)]]);
  const pictures = await openai(req(), { fetch, key: KEY });
  assert.equal(pictures.length, 1);
  assert.ok(pictures[0].bytes.equals(PICTURE));
  const [call] = calls;
  assert.equal(call.url, "https://api.openai.com/v1/images/generations");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers.authorization, "Bearer " + KEY);
  assert.equal(call.init.redirect, "error");
  assert.deepEqual(call.body, { model: "gpt-image-2.6-flare", prompt: "A red fox in an autumn forest", n: 1, size: "1536x1024", output_format: "png" });
});

test("OpenAI: several pictures, the 16:9 custom size, and a model the bot named", async () => {
  const { fetch, calls } = fake([[() => true, json(200, fx.openai.two)]]);
  const pictures = await openai(req({ count: 2, aspect: "16:9", model: "gpt-image-2" }), { fetch, key: KEY });
  assert.equal(pictures.length, 2);
  assert.equal(calls[0].body.size, "1536x864");
  assert.equal(calls[0].body.n, 2);
  assert.equal(calls[0].body.model, "gpt-image-2");
});

test("OpenAI: an edit sends the pictures as data: addresses in JSON", async () => {
  const { fetch, calls } = fake([[(url) => url.endsWith("/images/edits"), json(200, fx.openai.ok)]]);
  await openai(req({ inputs: [{ bytes: PICTURE, mime: "image/png", name: "a.png" }] }), { fetch, key: KEY });
  assert.equal(calls[0].url, "https://api.openai.com/v1/images/edits");
  assert.equal(calls[0].body.images.length, 1);
  assert.match(calls[0].body.images[0].image_url, /^data:image\/png;base64,/);
});

test("OpenAI: a moderation block is a refusal, a bad key is set-up, a rate limit is the provider's failure; no key leaks", async () => {
  const refused = await kindOf(openai(req(), { fetch: fake([[() => true, json(400, fx.openai.refused)]]).fetch, key: KEY }));
  assert.equal(refused.kind, "refused");
  assert.match(refused.detail, /safety system/);
  const badKey = await kindOf(openai(req(), { fetch: fake([[() => true, json(401, fx.openai.badKey)]]).fetch, key: KEY }));
  assert.equal(badKey.kind, "setup");
  assert.ok(!badKey.detail.includes("sk-proj-abcdefghijklmnopqrstuvwxyz1234"), "a key the provider echoes is taken out too");
  noKeyIn(badKey);
  const busy = await kindOf(openai(req(), { fetch: fake([[() => true, json(429, fx.openai.busy)]]).fetch, key: KEY }));
  assert.equal(busy.kind, "provider");
  const none = await kindOf(openai(req(), { fetch: fake([]).fetch, key: null }));
  assert.equal(none.kind, "setup");
});

test("OpenAI: a deadline is a time-out and the turn's Stop is a stop", async () => {
  const late = await kindOf(openai(req(), { fetch: hang, key: KEY, timeoutMs: 20 }));
  assert.equal(late.kind, "timeout");
  const controller = new AbortController();
  const stopping = openai(req(), { fetch: hang, key: KEY, signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const stopped = await kindOf(stopping);
  assert.equal(stopped.kind, "stopped");
  const already = new AbortController();
  already.abort();
  assert.equal((await kindOf(openai(req(), { fetch: hang, key: KEY, signal: already.signal }))).kind, "stopped");
});

test("OpenAI: an answer with no picture is invalid", async () => {
  const empty = await kindOf(openai(req(), { fetch: fake([[() => true, json(200, { created: 1, data: [] })]]).fetch, key: KEY }));
  assert.equal(empty.kind, "invalid");
});

test("an OpenAI-compatible server: its address, no key on the local network, multipart edits, and a picture left at an address read with no key", async () => {
  const { fetch, calls } = fake([
    [(url) => url.endsWith("/images/generations"), json(200, fx.openai.url)],
    [(url) => url === "https://images.example.test/out.png", bytes(200, PICTURE)],
  ]);
  const pictures = await compatible(req({ model: "sdxl" }), { fetch, key: null, base: "http://localhost:8080/v1", local: true });
  assert.ok(pictures[0].bytes.equals(PICTURE));
  assert.equal(calls[0].url, "http://localhost:8080/v1/images/generations");
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.deepEqual(calls[0].body, { model: "sdxl", prompt: "A red fox in an autumn forest", n: 1, size: "1536x1024" });
  assert.equal(calls[1].init.headers, undefined, "the download carries no key");
  const edit = fake([[(url) => url.endsWith("/images/edits"), json(200, fx.openai.ok)]]);
  await compatible(req({ model: "sdxl", inputs: [{ bytes: PICTURE, mime: "image/png", name: "a.png" }] }), { fetch: edit.fetch, key: KEY, base: "https://gw.example.test/v1" });
  assert.ok(edit.calls[0].init.body instanceof FormData);
  assert.equal(edit.calls[0].init.body.get("prompt"), "A red fox in an autumn forest");
  assert.ok(edit.calls[0].init.body.get("image") instanceof Blob);
  assert.equal(edit.calls[0].init.headers.authorization, "Bearer " + KEY);
  assert.equal((await kindOf(compatible(req(), { fetch, key: null, base: "http://localhost:8080/v1" }))).kind, "setup");
});

// ── Azure Foundry ────────────────────────────────────────────────────────────────────────────────

const AZ = { key: KEY, endpoint: "https://res.services.ai.azure.com/openai/v1" };

test("Azure: a GPT Image or FLUX deployment through the v1 Image API with api-key", async () => {
  const { fetch, calls } = fake([[() => true, json(200, fx.azure.ok)]]);
  const pictures = await azure(req({ model: "gpt-image-1.5" }), { fetch, ...AZ });
  assert.ok(pictures[0].bytes.equals(PICTURE));
  assert.equal(calls[0].url, "https://res.services.ai.azure.com/openai/v1/images/generations?api-version=preview");
  assert.equal(calls[0].init.headers["api-key"], KEY);
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.deepEqual(calls[0].body, { model: "gpt-image-1.5", prompt: "A red fox in an autumn forest", n: 1, size: "1536x1024", output_format: "png" });
});

test("Azure: an edit goes to the deployment's path as multipart, with the provider's api version", async () => {
  const { fetch, calls } = fake([[() => true, json(200, fx.azure.ok)]]);
  await azure(req({ model: "gpt-image-1.5", inputs: [{ bytes: PICTURE, mime: "image/png", name: "a.png" }, { bytes: PICTURE, mime: "image/png", name: "b.png" }] }), { fetch, ...AZ, apiVersion: "2025-04-01-preview" });
  assert.equal(calls[0].url, "https://res.services.ai.azure.com/openai/deployments/gpt-image-1.5/images/edits?api-version=2025-04-01-preview");
  assert.equal(calls[0].init.body.getAll("image[]").length, 2);
});

test("Azure: a content filter is a refusal, for the prompt and for the picture", async () => {
  for (const body of [fx.azure.refused, fx.azure.filtered]) {
    const error = await kindOf(azure(req({ model: "gpt-image-1.5" }), { fetch: fake([[() => true, json(400, body)]]).fetch, ...AZ }));
    assert.equal(error.kind, "refused");
  }
});

test("Azure: MAI image models take their own route, with a width and a height, one picture a request", async () => {
  assert.equal(azureRoute("MAI-Image-2.7"), "mai");
  assert.equal(azureRoute("my-mai-image-deploy"), "mai");
  assert.equal(azureRoute("gpt-image-2"), "images");
  assert.equal(azureRoute("anything", "mai"), "mai");
  const { fetch, calls } = fake([[() => true, json(200, fx.azure.ok)]]);
  const pictures = await azure(req({ model: "MAI-Image-2.7", count: 2, aspect: "16:9" }), { fetch, ...AZ });
  assert.equal(pictures.length, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://res.services.ai.azure.com/mai/v1/images/generations");
  assert.deepEqual(calls[0].body, { model: "MAI-Image-2.7", prompt: "A red fox in an autumn forest", width: 1344, height: 768 });
  const edit = fake([[() => true, json(200, fx.azure.ok)]]);
  await azure(req({ model: "MAI-Image-2.7", inputs: [{ bytes: PICTURE, mime: "image/png" }, { bytes: PICTURE, mime: "image/png" }] }), { fetch: edit.fetch, ...AZ });
  assert.equal(edit.calls[0].url, "https://res.services.ai.azure.com/mai/v1/images/edits");
  assert.equal(edit.calls[0].init.body.getAll("image").length, 2);
});

test("Azure: without the Foundry provider's endpoint and key, or a deployment, it says what to set up", async () => {
  assert.equal((await kindOf(azure(req({ model: "x" }), { fetch: hang, key: null, endpoint: AZ.endpoint }))).kind, "setup");
  assert.equal((await kindOf(azure(req({ model: "x" }), { fetch: hang, key: KEY, endpoint: "" }))).kind, "setup");
  assert.equal((await kindOf(azure(req(), { fetch: hang, ...AZ }))).kind, "setup");
});

// ── Gemini ───────────────────────────────────────────────────────────────────────────────────────

test("Gemini: the Interactions API with the key header, the revision, and the shape asked for", async () => {
  const { fetch, calls } = fake([[() => true, json(200, fx.gemini.ok)]]);
  const pictures = await gemini(req({ aspect: "9:16" }), { fetch, key: KEY });
  assert.ok(pictures[0].bytes.equals(PICTURE));
  assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(calls[0].init.headers["x-goog-api-key"], KEY);
  assert.equal(calls[0].init.headers["api-revision"], "2026-05-20");
  assert.deepEqual(calls[0].body, {
    model: "gemini-nano-banana-3",
    input: [{ type: "text", text: "A red fox in an autumn forest" }],
    response_format: { type: "image", aspect_ratio: "9:16", image_size: "1K", mime_type: "image/png" },
    store: false,
  });
});

test("Gemini: an edit sends the pictures as image blocks; several pictures are several requests", async () => {
  const { fetch, calls } = fake([[() => true, json(200, fx.gemini.ok)]]);
  const progress = [];
  const pictures = await gemini(req({ count: 2, inputs: [{ bytes: PICTURE, mime: "image/png" }] }), { fetch, key: KEY, onProgress: (text) => progress.push(text) });
  assert.equal(pictures.length, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.input[1], { type: "image", mime_type: "image/png", data: PICTURE.toString("base64") });
  assert.deepEqual(progress, ["Making image 1 of 2", "Making image 2 of 2"]);
});

test("Gemini: words of refusal with no picture are a refusal; a failed interaction is the provider's; a bad key is set-up", async () => {
  assert.equal((await kindOf(gemini(req(), { fetch: fake([[() => true, json(200, fx.gemini.textOnly)]]).fetch, key: KEY }))).kind, "refused");
  const failed = await kindOf(gemini(req(), { fetch: fake([[() => true, json(200, fx.gemini.failed)]]).fetch, key: KEY }));
  assert.equal(failed.kind, "provider");
  assert.match(failed.detail, /overloaded/);
  assert.equal((await kindOf(gemini(req(), { fetch: fake([[() => true, json(400, fx.gemini.badKey)]]).fetch, key: KEY }))).kind, "setup");
  assert.equal((await kindOf(gemini(req(), { fetch: hang, key: KEY, timeoutMs: 20 }))).kind, "timeout");
});

// ── fal ─────────────────────────────────────────────────────────────────────────────────────────

const falRoutes = (status = [fx.fal.inQueue, fx.fal.inProgress, fx.fal.completed], result = json(200, fx.fal.result)) => {
  let polled = 0;
  return [
    [(url, init) => url === "https://queue.fal.run/fal-ai/flux/dev" && init.method === "POST", json(200, fx.fal.submitted)],
    [(url) => url.endsWith("/status"), () => json(200, status[Math.min(polled++, status.length - 1)])],
    [(url, init) => url.endsWith("/cancel") && init.method === "PUT", json(202, { status: "CANCELLATION_REQUESTED" })],
    [(url) => url === fx.fal.submitted.response_url, () => result.clone()],
    [(url) => url.startsWith("https://v3.fal.media/"), bytes(200, PICTURE)],
  ];
};
const quick = { sleep: async () => {}, pollMs: 1 };
/** A real, short wait: a loop that polls must still let timers (a Stop) run. */
const brief = { sleep: () => new Promise((resolve) => setTimeout(resolve, 1)), pollMs: 1 };

test("fal: submit, follow the queue with its position as progress, read the result, download with no key", async () => {
  const { fetch, calls } = fake(falRoutes());
  const progress = [];
  const pictures = await fal(req(), { fetch, key: KEY, onProgress: (text) => progress.push(text), ...quick });
  assert.ok(pictures[0].bytes.equals(PICTURE));
  assert.equal(calls[0].init.headers.authorization, "Key " + KEY);
  assert.deepEqual(calls[0].body, { prompt: "A red fox in an autumn forest", image_size: { width: 1216, height: 832 }, num_images: 1 });
  assert.deepEqual(progress, ["In queue · 2 ahead", "Making the image"]);
  const download = calls.find((call) => call.url.startsWith("https://v3.fal.media/"));
  assert.equal(download.init.headers, undefined, "the key goes only to fal's queue");
  for (const call of calls.filter((c) => c.init.headers?.authorization)) assert.equal(new URL(call.url).host, "queue.fal.run");
});

test("fal: an edit sends image_urls", async () => {
  const { fetch, calls } = fake(falRoutes());
  await fal(req({ inputs: [{ bytes: PICTURE, mime: "image/png" }] }), { fetch, key: KEY, ...quick });
  assert.match(calls[0].body.image_urls[0], /^data:image\/png;base64,/);
});

test("fal: a content policy violation and an all-flagged result are refusals; a queue time-out is a time-out", async () => {
  const refused = fake([[() => true, json(422, fx.fal.refused)]]);
  assert.equal((await kindOf(fal(req(), { fetch: refused.fetch, key: KEY, ...quick }))).kind, "refused");
  assert.equal((await kindOf(fal(req(), { fetch: fake(falRoutes(undefined, json(200, fx.fal.flagged))).fetch, key: KEY, ...quick }))).kind, "refused");
  assert.equal((await kindOf(fal(req(), { fetch: fake(falRoutes([fx.fal.completedError])).fetch, key: KEY, ...quick }))).kind, "timeout");
  assert.equal((await kindOf(fal(req(), { fetch: fake([[() => true, json(401, fx.fal.badKey)]]).fetch, key: KEY, ...quick }))).kind, "setup");
});

test("fal: the turn's Stop cancels the request at fal; a status address off the queue is refused", async () => {
  const controller = new AbortController();
  const { fetch, calls } = fake(falRoutes([fx.fal.inQueue]));
  const waiting = fal(req(), { fetch, key: KEY, signal: controller.signal, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)), pollMs: 1 });
  setTimeout(() => controller.abort(), 30);
  assert.equal((await kindOf(waiting)).kind, "stopped");
  assert.ok(calls.some((call) => call.url.endsWith("/cancel") && call.init.method === "PUT"));
  const off = fake([[() => true, json(200, { ...fx.fal.submitted, status_url: "https://evil.example.test/status" })]]);
  assert.equal((await kindOf(fal(req(), { fetch: off.fetch, key: KEY, ...quick }))).kind, "provider");
  assert.equal(off.calls.length, 1, "nothing is sent to the other address");
  assert.equal((await kindOf(fal(req({ model: "not a model" }), { fetch: hang, key: KEY }))).kind, "setup");
});

// ── Local servers ────────────────────────────────────────────────────────────────────────────────

test("AUTOMATIC1111 / Forge: txt2img with the checkpoint, its progress, and the last pictures of a batch", async () => {
  const { fetch, calls } = fake([
    [(url) => url.endsWith("/sdapi/v1/txt2img"), () => new Promise((resolve) => setTimeout(() => resolve(json(200, { images: ["GRID", PICTURE.toString("base64"), PICTURE.toString("base64")] })), 30))],
    [(url) => url.includes("/sdapi/v1/progress"), json(200, fx.a1111.progress)],
  ]);
  const progress = [];
  const pictures = await a1111(req({ count: 2, model: "sdxl.safetensors" }), { fetch, base: "http://127.0.0.1:7860", onProgress: (text, share) => progress.push([text, share]), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), pollMs: 5 });
  assert.equal(pictures.length, 2);
  assert.ok(pictures.every((p) => p.bytes.equals(PICTURE)));
  const sent = calls.find((call) => call.url.endsWith("/txt2img")).body;
  assert.deepEqual(sent, { prompt: "A red fox in an autumn forest", width: 1216, height: 832, batch_size: 2, override_settings: { sd_model_checkpoint: "sdxl.safetensors" } });
  assert.deepEqual(progress[0], ["Making the image · 45%", 0.45]);
});

test("AUTOMATIC1111 / Forge: img2img for an edit, Stop interrupts it, and a web UI without --api says so", async () => {
  const edit = fake([[(url) => url.endsWith("/img2img"), json(200, fx.a1111.ok)], [() => true, json(200, {})]]);
  await a1111(req({ inputs: [{ bytes: PICTURE, mime: "image/png" }] }), { fetch: edit.fetch, base: "http://127.0.0.1:7860", ...brief });
  const body = edit.calls.find((call) => call.url.endsWith("/img2img")).body;
  assert.deepEqual(body.init_images, [PICTURE.toString("base64")]);
  const controller = new AbortController();
  const stop = fake([[(url) => url.endsWith("/txt2img"), hang], [(url) => url.endsWith("/interrupt"), json(200, {})], [() => true, json(200, {})]]);
  const waiting = a1111(req(), { fetch: stop.fetch, base: "http://127.0.0.1:7860", signal: controller.signal, ...brief });
  setTimeout(() => controller.abort(), 10);
  assert.equal((await kindOf(waiting)).kind, "stopped");
  assert.ok(stop.calls.some((call) => call.url.endsWith("/sdapi/v1/interrupt")));
  assert.equal((await kindOf(a1111(req(), { fetch: fake([[(url) => url.endsWith("/txt2img"), json(404, { detail: "Not Found" })], [() => true, json(200, {})]]).fetch, base: "http://127.0.0.1:7860", ...brief }))).kind, "setup");
});

test("ComfyUI: queues the default graph with the checkpoint, reads the history, and views the picture", async () => {
  let asked = 0;
  const { fetch, calls } = fake([
    [(url) => url.endsWith("/prompt"), json(200, fx.comfyui.queued)],
    [(url) => url.includes("/history/"), () => json(200, asked++ ? fx.comfyui.history : {})],
    [(url) => url.includes("/view?"), bytes(200, PICTURE)],
  ]);
  const pictures = await comfyui(req({ model: "v1-5-pruned-emaonly.safetensors" }), { fetch, base: "http://127.0.0.1:8188", seed: 7, ...quick });
  assert.ok(pictures[0].bytes.equals(PICTURE));
  const graph = calls[0].body.prompt;
  assert.equal(graph[4].inputs.ckpt_name, "v1-5-pruned-emaonly.safetensors");
  assert.equal(graph[6].inputs.text, "A red fox in an autumn forest");
  assert.deepEqual([graph[5].inputs.width, graph[5].inputs.height], [1216, 832]);
  const view = calls.find((call) => call.url.includes("/view?"));
  assert.equal(new URL(view.url).searchParams.get("filename"), "Botkins_00001_.png");
  assert.equal(new URL(view.url).searchParams.get("type"), "output");
});

test("ComfyUI: a checkpoint it doesn't have, no checkpoint, and an edit say what to set up", async () => {
  const missing = await kindOf(comfyui(req({ model: "missing.safetensors" }), { fetch: fake([[() => true, json(400, fx.comfyui.badCheckpoint)]]).fetch, base: "http://127.0.0.1:8188", ...quick }));
  assert.equal(missing.kind, "setup");
  assert.match(missing.detail, /missing\.safetensors/);
  assert.equal((await kindOf(comfyui(req(), { fetch: hang, base: "http://127.0.0.1:8188" }))).kind, "setup");
  assert.equal((await kindOf(comfyui(req({ model: "m", inputs: [{ bytes: PICTURE, mime: "image/png" }] }), { fetch: hang, base: "http://127.0.0.1:8188" }))).kind, "setup");
});

// ── ChatGPT subscription (through the Codex CLI's own sign-in) ───────────────────────────────────

/** A stand-in for `codex app-server`: answers requests and sends the notifications a turn would. */
function codexPeer({ item, said = [], error, hold = false } = {}) {
  const requests = [];
  let notify = () => {};
  const peer = {
    closed: false,
    onNotification: (handler) => (notify = handler),
    notify: () => {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/start") return { thread: { id: "t1" } };
      if (method === "turn/start") {
        if (!hold)
          setTimeout(() => {
            notify("item/started", { threadId: "t1", item: { type: "imageGeneration", id: "call_1", status: "in_progress" } });
            if (item) notify("item/completed", { threadId: "t1", item });
            for (const text of said) notify("item/completed", { threadId: "t1", item: { type: "agentMessage", id: "m", text } });
            if (error) notify("error", { threadId: "t1", error });
            notify("turn/completed", { threadId: "t1", turn: { id: "turn1", status: "completed" } });
          }, 1);
        return { turn: { id: "turn1" } };
      }
      return {};
    },
    async close() {
      peer.closed = true;
    },
  };
  return { peer, requests };
}
const codexCtx = (peer, over = {}) => ({ connect: async () => peer, signedIn: async () => true, folder: async () => "/nonexistent-botkins-test", ...over });

test("ChatGPT subscription: an ephemeral Codex thread with only the image tool on, one turn a picture, read from the item", async () => {
  const { peer, requests } = codexPeer({ item: fx.codex.completed });
  const progress = [];
  const pictures = await chatgpt(req(), codexCtx(peer, { onProgress: (text) => progress.push(text) }));
  assert.ok(pictures[0].bytes.equals(PICTURE));
  const start = requests.find((r) => r.method === "thread/start").params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.persistSession, false);
  assert.equal(start.sandbox, "read-only");
  assert.equal(start.config.features.image_generation, true);
  assert.ok(Object.entries(start.config.features).every(([name, on]) => name === "image_generation" || on === false), "every other Codex feature is off");
  const turn = requests.find((r) => r.method === "turn/start").params;
  assert.match(turn.input[0].text, /wide|landscape \(3:2\)/);
  assert.match(turn.input[0].text, /A red fox in an autumn forest/);
  assert.deepEqual(progress, ["Making the image"]);
  assert.equal(peer.closed, true);
  assert.ok(!JSON.stringify(requests).match(/token|auth/i), "no sign-in is read or sent: Codex keeps its own");
});

test("ChatGPT subscription: the plan's limit, a refusal in the reply, and no picture at all are plain failures", async () => {
  const limit = await kindOf(chatgpt(req(), codexCtx(codexPeer({ item: fx.codex.limit }).peer)));
  assert.equal(limit.kind, "provider");
  assert.match(limit.message, /ChatGPT plan's limit/);
  const refused = await kindOf(chatgpt(req(), codexCtx(codexPeer({ item: { ...fx.codex.limit, failure: null }, said: [fx.codex.refusedSaid] }).peer)));
  assert.equal(refused.kind, "refused");
  const nothing = await kindOf(chatgpt(req(), codexCtx(codexPeer({ said: ["Here is a description instead."] }).peer)));
  assert.equal(nothing.kind, "provider");
  assert.match(nothing.message, /without making a picture/);
});

test("ChatGPT subscription: not signed in says where to sign in; Stop interrupts Codex's turn", async () => {
  const out = await kindOf(chatgpt(req(), codexCtx(codexPeer().peer, { signedIn: async () => false })));
  assert.equal(out.kind, "setup");
  assert.match(out.message, /Settings › Model providers › Codex/);
  const { peer, requests } = codexPeer({ hold: true });
  const controller = new AbortController();
  const waiting = chatgpt(req(), codexCtx(peer, { signal: controller.signal }));
  setTimeout(() => controller.abort(), 20);
  assert.equal((await kindOf(waiting)).kind, "stopped");
  assert.ok(requests.some((r) => r.method === "turn/interrupt"));
  assert.equal(peer.closed, true);
});
