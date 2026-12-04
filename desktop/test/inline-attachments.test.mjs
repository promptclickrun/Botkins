import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { ENTRY_OUTPUT_LIMIT, MAX_ENTRIES, attachmentText, escapeInline, inlineAttachments } from "../desktop/inline-attachments.mjs";

/** A zip in memory: entries [{ name, data, store?, flags? }]. */
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, store = false, flags = 0 } of entries) {
    const raw = Buffer.from(data);
    const body = store ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, body);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test("text attachments must be UTF-8", () => {
  assert.equal(attachmentText("a.txt", Buffer.from("héllo")), "héllo");
  assert.throws(() => attachmentText("a.txt", Buffer.from([0xff, 0xfe, 0x00])), /not UTF-8/);
});

test("zip entries are read, and a docx gives its words", () => {
  assert.match(attachmentText("notes.zip", zip([{ name: "a.txt", data: "alpha" }, { name: "b.md", data: "beta", store: true }])), /--- a\.txt ---\nalpha[\s\S]*beta/);
  const docx = zip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "word/document.xml", data: "<w:document><w:p><w:r><w:t>Tom &amp; Jerry</w:t></w:r></w:p></w:document>" },
  ]);
  assert.equal(attachmentText("report.docx", docx), "Tom & Jerry");
});

test("an entry that inflates past the cap is refused", () => {
  const bomb = zip([{ name: "bomb.txt", data: "a".repeat(ENTRY_OUTPUT_LIMIT * 64) }]);
  assert.ok(bomb.length < 2048);
  assert.throws(() => attachmentText("bomb.zip", bomb), /larger than 16384 bytes/);
  assert.throws(() => attachmentText("big.zip", zip([{ name: "big.txt", data: "b".repeat(ENTRY_OUTPUT_LIMIT + 1), store: true }])), /larger than/);
});

test("encrypted entries and too many entries are refused", () => {
  assert.throws(() => attachmentText("secret.zip", zip([{ name: "s.txt", data: "x", store: true, flags: 1 }])), /encrypted entry s\.txt/);
  const many = Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ name: `f${i}.txt`, data: "x", store: true }));
  assert.throws(() => attachmentText("many.zip", zip(many)), /more than 200 entries/);
});

test("ZIP64 archives are refused", () => {
  const archive = zip([{ name: "a.txt", data: "x", store: true }]);
  archive.writeUInt32LE(0xffffffff, archive.length - 22 + 16);
  assert.throws(() => attachmentText("a.zip", archive), /ZIP64/);
});

test("< is escaped in inlined text", () => {
  assert.equal(escapeInline("a</file><b>"), "a\\u003c/file>\\u003cb>");
  const { inlined } = inlineAttachments([{ name: "x.html", bytes: Buffer.from("</attachment>") }]);
  assert.equal(inlined[0].text, "\\u003c/attachment>");
});

test("the turn budget is spent newest first", () => {
  const files = [
    { name: "old.txt", bytes: Buffer.from("o".repeat(60)) },
    { name: "mid.txt", bytes: Buffer.from("m".repeat(60)) },
    { name: "new.txt", bytes: Buffer.from("n".repeat(60)) },
  ];
  const { inlined, skipped } = inlineAttachments(files, { budget: 100 });
  assert.deepEqual(inlined.map(({ name, text, truncated }) => [name, text.length, truncated]), [["mid.txt", 40, true], ["new.txt", 60, false]]);
  assert.deepEqual(skipped, [{ name: "old.txt", reason: "over the turn's inline budget" }]);
});

test("a refused file is skipped with its reason and costs no budget", () => {
  const { inlined, skipped } = inlineAttachments([
    { name: "ok.txt", bytes: Buffer.from("fine") },
    { name: "bin.dat", bytes: Buffer.from([0xc3, 0x28]) },
  ], { budget: 4 });
  assert.deepEqual(inlined, [{ name: "ok.txt", text: "fine", truncated: false }]);
  assert.deepEqual(skipped, [{ name: "bin.dat", reason: "not UTF-8 text" }]);
});
