import assert from "node:assert/strict";
import test from "node:test";
import { loadPictureUrl, loadThumbnailUrl } from "../src/artifactUrls.ts";

test("desktop inline originals and thumbnails refresh on an equal-size rewrite, locally and remotely", async (t) => {
  let text = "old";
  let reads = 0, thumbs = 0;
  const bytes = () => Buffer.from(text).toString("base64");
  const read = async () => { reads++; return { data: bytes(), nextOffset: null, artifact: { version: text } }; };
  const thumbnail = async () => { thumbs++; return { data: bytes(), mime: "image/jpeg" }; };
  globalThis.window = { botkins: { "artifacts.read": read, previewChatPath: read, "artifacts.thumbnail": thumbnail, thumbnailChatPath: thumbnail } };
  t.after(() => { delete globalThis.window; });
  const item = { id: "id", botId: "pip", path: "/chart.png", kind: "image", mime: "image/png", size: 3, time: 1 };
  for (const local of [true, false]) {
    reads = thumbs = 0;
    text = "old";
    const picture = () => loadPictureUrl({ ...item, version: text }, "host", local);
    const thumb = () => loadThumbnailUrl({ ...item, version: text }, "host", local, 160);
    const url = await picture();
    const poster = await thumb();
    assert.equal(await picture(), url);
    assert.equal(await thumb(), poster);
    const resent = { ...item, version: text, id: "another-message", time: 2 };
    assert.equal(await loadPictureUrl(resent, "host", local), url);
    assert.equal(await loadThumbnailUrl(resent, "host", local, 160), poster);
    assert.deepEqual([reads, thumbs], [1, 1]);
    text = "new";
    const fresh = await picture();
    assert.notEqual(fresh, url);
    await assert.rejects(fetch(url), "the old blob was revoked");
    assert.equal(await (await fetch(fresh)).text(), text);
    assert.notEqual(await thumb(), poster);
    assert.equal(await thumb(), "data:image/jpeg;base64," + bytes());
    assert.deepEqual([reads, thumbs], [2, 2]);
    URL.revokeObjectURL(fresh);
  }
});
