import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadBatch, withUploadSlot } from "../src/features/chat/uploadQueue";
import { nextTransferChunkBytes } from "../src/link/relay";
import { streamUpload } from "../src/link/upload";
import { phoneModule } from "./render-phone";

test("a queued removal opens nothing, another computer runs, and failure releases one slot in order", async () => {
  const link = {};
  const gate = Promise.withResolvers<void>();
  const first = withUploadSlot(link, undefined, () => gate.promise);
  const second = withUploadSlot(link, undefined, () => gate.promise);
  const controller = new AbortController();
  const removed = withUploadSlot(link, controller.signal, () => assert.fail("removed file opened"));
  const starts: number[] = [];
  const rest = [1, 2, 3].map(i => withUploadSlot(link, undefined, async () => { starts.push(i); }));
  controller.abort();
  await assert.rejects(removed, { name: "AbortError" });
  assert.equal(await withUploadSlot({}, undefined, async () => "independent"), "independent");
  assert.deepEqual(starts, []);
  gate.reject(Error("offline"));
  await Promise.all([assert.rejects(first, /offline/), assert.rejects(second, /offline/), ...rest]);
  assert.deepEqual(starts, [1, 2, 3]);
});

test("a batch stops its sibling on failure and starts no more files", async () => {
  const events: number[] = [];
  await assert.rejects(uploadBatch([1, 2, 3], new AbortController().signal, async (i, signal) => {
    events.push(i);
    if (i === 2) throw Error("out of space");
    await new Promise<void>(resolve => signal.addEventListener("abort", () => { events.push(-i); resolve(); }));
  }), /out of space/);
  assert.deepEqual(events, [1, 2, -1]);
});

test("cancelling a paused upload releases its hold once, and queued work never follows a changed host", async () => {
  let holds = 0, handles = 0;
  const resume = Promise.withResolvers<void>();
  const controller = new AbortController();
  let link = { async uploadFile({ signal, onPaused, name }) {
    if (name === "pause") {
      onPaused(true);
      await new Promise<void>(resolve => signal.addEventListener("abort", resolve));
      signal.throwIfAborted();
    }
    await resume.promise;
  } };
  const { upload } = phoneModule("../src/features/chat/uploads", {
    "expo-crypto": { randomUUID: crypto.randomUUID.bind(crypto) },
    "expo-file-system": { FileMode: {}, File: class {
      open() { handles++; return { size: 1, close() { handles--; } }; }
    } },
    "@/state/link": { attachmentLink: () => link, holdBackgroundLink: () => { holds++; return () => holds--; } },
  });
  const paused = upload("a", "pause", { signal: controller.signal });
  const active = upload("b", "active");
  const queued = upload("c", "queued");
  assert.equal(holds, 1);
  assert.equal(handles, 2);
  link = { ...link };
  controller.abort();
  await assert.rejects(paused, { name: "AbortError" });
  await assert.rejects(queued, /computer changed/);
  assert.equal(holds, 1);
  resume.resolve();
  await active;
  assert.deepEqual([handles, holds], [0, 0]);
});

test("larger healthy chunks are specific to attachments and still respect pressure and caps", () => {
  const options = { current: 768 * 1024, route: "relay", direction: "upload", rttMs: 100 } as const;
  assert.equal(nextTransferChunkBytes(options), 384 * 1024);
  assert.equal(nextTransferChunkBytes({ ...options, attachment: true }), 768 * 1024);
  assert.equal(nextTransferChunkBytes({ ...options, attachment: true, pressure: 1 }), 384 * 1024);
  assert.equal(nextTransferChunkBytes({ ...options, attachment: true, cap: 128 * 1024 }), 128 * 1024);
});

test("a healthy relay ramps up within the cap and a wrong acknowledgement never advances progress", async () => {
  const sizes: number[] = [];
  const progress: number[] = [];
  let size = 0;
  await assert.rejects(streamUpload({
    name: "sample", uploadId: "fixture", size: 20 * 1024 ** 2,
    async read(_, n) { sizes.push(n); return new Uint8Array(n); },
    encode: () => "", onProgress: p => progress.push(p),
  }, () => "relay", async () => {
    size += sizes.at(-1)!;
    return { id: "file", acceptsOffset: true, size: sizes.length === 12 ? size - 1 : size };
  }), /didn't confirm/);
  assert.equal(Math.max(...sizes), 768 * 1024);
  assert.equal(progress.length, 11);
});
