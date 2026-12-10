// The image generation item in a chat (src/shared/imageGen.ts), shared with the phone: which state
// shows what, the item's aspect ratio and grid, several images, reduced motion and a generation that
// was cut off. The phone runs these same cases (mobile/tests/image-gen-view.test.ts imports this file).
import test from "node:test";
import assert from "node:assert/strict";
import { IMAGE_ASPECTS, IMAGE_GEN_CAPABILITY, MAX_IMAGES, aspectOf, imageGenLayout, imageGenView, shortPrompt } from "../src/shared/imageGen.ts";

const job = (over = {}) => ({ id: "g1", at: 1, prompt: "A red fox in an autumn forest", status: "working", width: 3, height: 2, count: 1, ...over });
const live = { runWorking: true, reducedMotion: false };
const over = { runWorking: false, reducedMotion: false };

test("the capability and the fixed choices", () => {
  assert.equal(IMAGE_GEN_CAPABILITY, "image-gen-v1");
  assert.deepEqual(IMAGE_ASPECTS, ["1:1", "3:2", "2:3", "16:9", "9:16"]);
  assert.equal(MAX_IMAGES, 4);
});

test("working: the grid animates where the image will be, at its own aspect ratio, with the prompt and progress", () => {
  const view = imageGenView(job({ progress: "In queue · 2 ahead", percent: 0.25 }), live);
  assert.equal(view.state, "working");
  assert.equal(view.animate, true);
  assert.equal(view.aspect, 1.5);
  assert.equal(view.tiles, 1);
  assert.equal(view.caption, "A red fox in an autumn forest");
  assert.equal(view.progress, "In queue · 2 ahead");
  assert.equal(view.percent, 0.25);
  assert.equal(view.retry, false);
  assert.equal(view.label, "Making an image: A red fox in an autumn forest");
});

test("reduced motion: the still placeholder, never an animation", () => {
  const view = imageGenView(job(), { runWorking: true, reducedMotion: true });
  assert.equal(view.state, "working");
  assert.equal(view.animate, false);
});

test("done: the images take the grid's place, the prompt is their description", () => {
  const images = [{ path: "/a/1.png", width: 1536, height: 1024 }];
  const view = imageGenView(job({ status: "done", images }), over);
  assert.equal(view.state, "done");
  assert.equal(view.animate, false);
  assert.deepEqual(view.images, images);
  assert.equal(view.tiles, 1);
  assert.equal(view.label, "A red fox in an autumn forest");
});

test("done keeps the asked aspect ratio, so nothing jumps when the picture arrives", () => {
  const view = imageGenView(job({ status: "done", images: [{ path: "/a/1.png", width: 1500, height: 1000 }] }), over);
  assert.equal(view.aspect, 1.5);
});

test("several images sit in a tidy grid: one row up to three, two by two for four", () => {
  assert.equal(imageGenView(job({ count: 2 }), live).columns, 2);
  assert.equal(imageGenView(job({ count: 3 }), live).columns, 3);
  assert.equal(imageGenView(job({ count: 4 }), live).columns, 2);
  assert.equal(imageGenView(job({ count: 9 }), live).tiles, MAX_IMAGES);
  const done = imageGenView(job({ count: 4, status: "done", images: [1, 2, 3, 4].map((n) => ({ path: "/a/" + n + ".png" })) }), over);
  assert.equal(done.tiles, 4);
  assert.equal(done.columns, 2);
});

test("failed: plain words in the grid's place, and Try again only where trying again makes sense", () => {
  const cases = [
    ["refused", "Refused for its content", false],
    ["setup", "Image making isn't set up", false],
    ["provider", "The image service failed", true],
    ["timeout", "Timed out", true],
    ["stopped", "Stopped", true],
    ["interrupted", "Interrupted", true],
    ["invalid", "The service sent something that isn't a picture", true],
  ];
  for (const [kind, title, retry] of cases) {
    const view = imageGenView(job({ status: "failed", failure: { kind, detail: "Their words" } }), over);
    assert.equal(view.state, "failed", kind);
    assert.equal(view.title, title, kind);
    assert.equal(view.retry, retry, kind);
    assert.equal(view.detail, "Their words");
    assert.equal(view.animate, false);
  }
  const setup = imageGenView(job({ status: "failed", failure: { kind: "setup" } }), over);
  assert.equal(setup.settings, true);
});

test("a failure keeps the box of the grid it replaces", () => {
  const working = imageGenView(job({ count: 4 }), live);
  const failed = imageGenView(job({ count: 4, status: "failed", failure: { kind: "provider" } }), over);
  assert.equal(failed.tiles, working.tiles);
  assert.equal(failed.columns, working.columns);
  assert.equal(failed.aspect, working.aspect);
});

test("a chat reopened later never shows a stuck animation: a generation its turn outlived reads as interrupted", () => {
  const view = imageGenView(job(), over);
  assert.equal(view.state, "failed");
  assert.equal(view.title, "Interrupted");
  assert.equal(view.animate, false);
  assert.equal(view.retry, true);
  const stopped = imageGenView(job(), { ...over, runEnding: "stopped" });
  assert.equal(stopped.title, "Stopped");
});

test("Try again makes it again in place after its turn ended: working, not interrupted", () => {
  const view = imageGenView(job({ again: true }), over);
  assert.equal(view.state, "working");
  assert.equal(view.animate, true);
});

test("an unknown failure kind and a missing aspect are safe", () => {
  const view = imageGenView(job({ status: "failed", failure: { kind: "weird" }, width: 0, height: undefined }), over);
  assert.equal(view.title, "The image service failed");
  assert.equal(view.aspect, 1);
});

test("aspectOf clamps to the shapes a chat can draw (1:3 to 3:1)", () => {
  assert.equal(aspectOf(16, 9), 16 / 9);
  assert.equal(aspectOf(1, 10), 1 / 3);
  assert.equal(aspectOf(10, 1), 3);
  assert.equal(aspectOf(NaN, 2), 1);
});

test("the prompt is shortened at a word, with an ellipsis", () => {
  assert.equal(shortPrompt("  a   cat  "), "a cat");
  const long = "word ".repeat(80).trim();
  const short = shortPrompt(long, 40);
  assert.ok(short.length <= 41);
  assert.ok(short.endsWith("…"));
  assert.ok(!short.includes("wor…") || short === "wor…");
});

test("layout: tiles share the width, keep the aspect, and a tall grid is narrowed rather than cut", () => {
  const one = imageGenLayout({ tiles: 1, columns: 1, aspect: 1.5 }, 300, { gap: 6, maxHeight: 400 });
  assert.equal(one.tileWidth, 300);
  assert.equal(one.tileHeight, 200);
  assert.equal(one.height, 200);
  assert.equal(one.width, 300);
  const four = imageGenLayout({ tiles: 4, columns: 2, aspect: 1 }, 306, { gap: 6, maxHeight: 1000 });
  assert.equal(four.tileWidth, 150);
  assert.equal(four.height, 306);
  const tall = imageGenLayout({ tiles: 1, columns: 1, aspect: 9 / 16 }, 360, { gap: 6, maxHeight: 320 });
  assert.equal(tall.height, 320);
  assert.equal(tall.tileWidth, 180);
  assert.equal(tall.width, 180);
  const none = imageGenLayout({ tiles: 1, columns: 1, aspect: 1 }, 0, { gap: 6, maxHeight: 300 });
  assert.equal(none.height, 0);
});

test("settings words, the same on both apps", async () => {
  const { imageProviderLine, imageTestLine, IMAGE_ASPECT_NAMES } = await import("../src/shared/imageGen.ts");
  const base = { id: "openai", name: "OpenAI", key: "own", model: "gpt-image-2.6-flare", models: [], fixedModel: false, modelRequired: false, edits: true };
  assert.equal(imageProviderLine({ ...base, ready: false, needs: "Paste your OpenAI key." }), "Paste your OpenAI key.");
  assert.equal(imageProviderLine({ ...base, ready: true }), "Ready · gpt-image-2.6-flare");
  assert.equal(imageProviderLine({ ...base, id: "chatgpt", reuses: "codex", ready: true }), "Uses your ChatGPT sign-in");
  assert.equal(imageProviderLine({ ...base, id: "a1111", server: "", serverDefault: "http://127.0.0.1:7860", ready: true }), "http://127.0.0.1:7860");
  assert.equal(imageTestLine({ ok: true, provider: "fal", model: "fal-ai/flux/dev", ms: 4321, image: { mime: "image/png", size: 1 } }), "Made with fal (fal-ai/flux/dev) in 4.3 s");
  assert.equal(imageTestLine({ ok: false, failure: { kind: "setup", message: "Paste your fal key.", detail: "" } }), "Paste your fal key.");
  assert.equal(IMAGE_ASPECT_NAMES["16:9"], "Wide");
});
