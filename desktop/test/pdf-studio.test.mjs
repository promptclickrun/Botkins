import assert from "node:assert/strict";
import test from "node:test";
import { isPdfFile, openRoute } from "../src/shared/htmlFile.ts";
import { PdfExport, PDF_LIMIT, closePdf, editorMessage, fromFrame, nextOnOpen, openPdf, pdfStore, readPdf, setPdfDirty, answerPdfConfirm, acceptPdfChanged } from "../src/pdfSession.ts";

const item = (path, extra = {}) => ({ id: "id:" + path, botId: "pip", path, name: path.split("/").pop(), kind: "file", mime: "", size: 3, time: 1, source: "tool", version: "v1", ...extra });
const request = (path, extra) => ({ item: item(path, extra), local: false, host: "local" });
const b64 = (text) => Buffer.from(text).toString("base64");

test("isPdfFile: name or type, any case, never a folder or an external link", () => {
  assert.ok(isPdfFile({ name: "Form.PDF" }));
  assert.ok(isPdfFile({ path: "C:\\docs\\a.pdf" }));
  assert.ok(isPdfFile({ mime: "application/pdf; charset=binary", name: "scan" }));
  assert.ok(!isPdfFile({ name: "a.pdf", kind: "folder" }));
  assert.ok(!isPdfFile({ name: "a.pdf", url: "https://claude.ai/a" }));
  assert.ok(!isPdfFile({ name: "a.pdf.html", mime: "text/html" }));
  assert.equal(openRoute({ name: "a.pdf" }, true), "pdf");
  assert.equal(openRoute({ name: "a.html" }, false), "preview");
  assert.equal(openRoute({ name: "a.pdf", url: "https://x" }, false), "link");
  assert.equal(openRoute({ name: "a.txt" }, true), "copy");
});

test("opening another PDF over unsaved edits asks; the same file replaced keeps the edits", () => {
  pdfStore.reset();
  openPdf(request("/a.pdf"));
  assert.equal(pdfStore.get().current.item.path, "/a.pdf");
  setPdfDirty(true);
  openPdf(request("/b.pdf"));
  assert.equal(pdfStore.get().current.item.path, "/a.pdf");
  assert.equal(pdfStore.get().confirm.item.path, "/b.pdf");
  answerPdfConfirm(false);
  assert.equal(pdfStore.get().confirm, null);
  assert.ok(pdfStore.get().dirty);
  openPdf(request("/a.pdf", { id: "id:again", version: "v2" }));
  assert.equal(pdfStore.get().current.item.version, "v1", "edits are not replaced");
  assert.equal(pdfStore.get().changed.item.version, "v2");
  acceptPdfChanged();
  assert.equal(pdfStore.get().current.item.version, "v2");
  assert.ok(!pdfStore.get().dirty);
  openPdf(request("/b.pdf"));
  assert.equal(pdfStore.get().current.item.path, "/b.pdf", "a clean editor is replaced at once");
  const other = nextOnOpen(pdfStore.get(), { ...request("/b.pdf"), host: "rh1" });
  assert.equal(other.current.host, "rh1", "the same path on another computer is another file");
  const legacy = request("/old.pdf", { version: undefined });
  openPdf(legacy);
  setPdfDirty(true);
  openPdf(request("/old.pdf", { version: undefined, time: 2 }));
  assert.equal(pdfStore.get().changed.item.time, 2, "older hosts report a rewrite by time or size");
  assert.equal(pdfStore.get().current.item.time, 1);
  openPdf({ ...legacy, chatId: "another-chat" });
  assert.equal(pdfStore.get().confirm.chatId, "another-chat");
  closePdf();
  assert.equal(pdfStore.get().current, null);
});

test("readPdf reads whole pieces, pinned to one version, bounded", async () => {
  const pieces = [b64("%PDF-"), b64("1.7")];
  let calls = 0;
  const read = async (offset) => ({ offset, artifact: { version: "v1", size: 8 }, data: pieces[calls++], nextOffset: calls < 2 ? offset + 5 : null });
  assert.deepEqual(await readPdf(read, { size: 8 }), { pieces, size: 8 });
  calls = 0;
  await assert.rejects(readPdf(async (offset) => ({ offset, artifact: { version: calls++ ? "v2" : "v1" }, data: b64("x"), nextOffset: offset + 1 }), {}), /changed/);
  await assert.rejects(readPdf(read, { size: PDF_LIMIT + 1 }), /too large/);
  await assert.rejects(readPdf(async () => ({ offset: 0, artifact: {}, data: b64("x"), nextOffset: 0 }), {}), /read/);
  await assert.rejects(readPdf(async () => ({ offset: 1, artifact: {}, data: b64("x"), nextOffset: null })), /order/);
  await assert.rejects(readPdf(async () => ({ offset: 0, artifact: { size: 8 }, data: b64("x"), nextOffset: null })), /incomplete/);
  await assert.rejects(readPdf(read, { valid: () => false }), /computer changed/);
});

test("PdfExport accepts only what it declared", () => {
  const out = new PdfExport("save");
  assert.throws(() => out.chunk(b64("x")), /unexpected/);
  assert.throws(() => new PdfExport("save").start(PDF_LIMIT + 1), /too large/);
  assert.throws(() => new PdfExport("save").start(-1));
  out.start(5);
  out.chunk(b64("%PDF"));
  assert.throws(() => out.end(), /less/);
  assert.throws(() => out.chunk(b64("--")), /more/);
  out.chunk(b64("-"));
  assert.equal(Buffer.from(out.end()).toString(), "%PDF-");
});

test("only the editor's frame, with the sandbox's null origin, is heard", () => {
  const frame = {};
  assert.ok(fromFrame({ source: frame, origin: "null" }, frame));
  assert.ok(!fromFrame({ source: {}, origin: "null" }, frame));
  assert.ok(!fromFrame({ source: frame, origin: "botkins-app://pdf-editor" }, frame));
  assert.ok(!fromFrame({ source: null, origin: "null" }, null));
  assert.equal(editorMessage({ type: "nope" }), null);
  assert.equal(editorMessage({ type: "loaded", readOnly: "yes" }), null);
  assert.equal(editorMessage({ type: "dirty" }), null);
  assert.equal(editorMessage({ type: "start", size: PDF_LIMIT + 1 }), null);
});
