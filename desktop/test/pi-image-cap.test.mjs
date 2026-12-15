// Model requests from Pi carry only the newest images (desktop/providers/pi/extension-shared.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBotkinsExtension } from "../desktop/providers/pi/extension-shared.mjs";
import { capImages, createImageCapState, IMAGE_LEFT_OUT, KEEP_IMAGES, MAX_IMAGES } from "../desktop/providers/shared/images.mjs";

const image = (n) => ({ type: "image", data: "img" + n, mimeType: "image/png" });
const read = (n) => ({ role: "toolResult", toolCallId: "call-" + n, toolName: "read", content: [{ type: "text", text: "Read image file" }, image(n)] });
const images = (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === "image").map((p) => p.data);

test("a conversation under the limit is sent as it is", () => {
  const messages = [{ role: "user", content: "look" }, ...Array.from({ length: MAX_IMAGES }, (_, i) => read(i))];
  assert.equal(capImages(messages), null);
});

test("only the newest images are sent, the older ones say they were left out, and nothing is changed in place", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "check these" }, image("u1"), image("u2")] }, ...Array.from({ length: 12 }, (_, i) => read(i))];
  const before = structuredClone(messages);
  const out = capImages(messages, 10);
  assert.deepEqual(images(out), ["img2", "img3", "img4", "img5", "img6", "img7", "img8", "img9", "img10", "img11"]);
  assert.equal(out.length, messages.length);
  assert.equal(out.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.text === IMAGE_LEFT_OUT).length, 4);
  assert.deepEqual(out[0].content[0], { type: "text", text: "check these" });
  assert.deepEqual(messages, before);
});

test("stateful batch eviction keeps prefix byte-identical across subsequent image reads until hitting max again", () => {
  const state = createImageCapState();
  // Images 0..7 fit under MAX_IMAGES (8): no eviction yet.
  const msgs = Array.from({ length: MAX_IMAGES }, (_, i) => read(i));
  assert.equal(capImages(msgs, MAX_IMAGES, { state }), null);

  // Adding image #9 (index 8) triggers one batch eviction down to KEEP_IMAGES (4): keeps 5, 6, 7, 8.
  msgs.push(read(8));
  const after9 = capImages(msgs, MAX_IMAGES, { state });
  assert.deepEqual(images(after9), ["img5", "img6", "img7", "img8"]);

  // Adding images #10, #11, #12, #13 (indices 9..12) brings active count from 4 -> 5, 6, 7, 8 (still <= MAX_IMAGES)
  // while keeping the EXACT same prefix (0..4 evicted, 5..8 intact), so prompt caches are NOT busted!
  for (const nextIdx of [9, 10, 11, 12]) {
    msgs.push(read(nextIdx));
    const out = capImages(msgs, MAX_IMAGES, { state });
    assert.deepEqual(out.slice(0, 9), after9, `prefix stays identical when reading image ${nextIdx}`);
  }
  assert.deepEqual(images(capImages(msgs, MAX_IMAGES, { state })), ["img5", "img6", "img7", "img8", "img9", "img10", "img11", "img12"]);

  // Adding image #14 (index 13) crosses MAX_IMAGES again (active would be 9): batch-evicts down to 4 (10..13).
  msgs.push(read(13));
  const after14 = capImages(msgs, MAX_IMAGES, { state });
  assert.deepEqual(images(after14), ["img10", "img11", "img12", "img13"]);
});

test("the extension trims every request it is asked about using batch eviction", () => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pi-images-"));
  try {
    const file = join(dir, "session.json");
    writeFileSync(file, JSON.stringify({ prompt: "" }));
    const handlers = new Map();
    const pi = { on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]), registerMcpServer: () => {}, registerProvider: () => {} };
    makeBotkinsExtension(file)(pi);
    const [context] = handlers.get("context") ?? [];
    assert.ok(context, "a context handler is registered");
    const many = Array.from({ length: 14 }, (_, i) => read(i));
    assert.equal(images(context({ messages: many }).messages).length, KEEP_IMAGES);
    // Fresh session under limit returns undefined (no trim needed).
    const handlers2 = new Map();
    const pi2 = { on: (name, fn) => handlers2.set(name, [...(handlers2.get(name) ?? []), fn]), registerMcpServer: () => {}, registerProvider: () => {} };
    makeBotkinsExtension(file)(pi2);
    const [context2] = handlers2.get("context") ?? [];
    assert.equal(context2({ messages: many.slice(0, 3) }), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
