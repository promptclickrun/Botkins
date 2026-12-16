// Copying an artifact from another computer to this one, and keeping unified artifact IDs scoped.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyArtifact, safeFileName } from "../desktop/artifact-download.mjs";
import { exportPdf } from "../desktop/pdf-export.mjs";
import { parseScopedId, rescopeResult, routeUnifiedCall, scopeId } from "../desktop/unified-hosts.mjs";

const remoteFile = (bytes, part, change) => async (offset, length) => {
  const take = Math.min(length, part, bytes.length - offset);
  const data = bytes.subarray(offset, offset + take);
  const end = offset + take;
  return {
    artifact: { id: "a1", name: "report.pdf", kind: "file", size: change && offset > 0 ? bytes.length + 1 : bytes.length },
    data: data.toString("base64"), encoding: "base64", offset, nextOffset: take && end < bytes.length ? end : null,
  };
};

test("an artifact on another computer is copied here whole, in parts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-copy-"));
  try {
    const bytes = Buffer.from(Array.from({ length: 2500 }, (_, i) => i % 251));
    const target = join(dir, "copy.pdf");
    const artifact = await copyArtifact(remoteFile(bytes, 1000), target);
    assert.equal(artifact.name, "report.pdf");
    assert.deepEqual(readFileSync(target), bytes);
    await assert.rejects(copyArtifact(remoteFile(bytes, 1000, true), join(dir, "changed.pdf")), /changed/);
    const read = remoteFile(bytes, 1000);
    await assert.rejects(copyArtifact(async (offset, length) => {
      const reply = await read(offset, length);
      reply.artifact.version = offset ? "after" : "before";
      return reply;
    }, join(dir, "rewritten.pdf")), /changed/);
    await assert.rejects(copyArtifact(async () => ({ artifact: { kind: "folder" }, data: "", offset: 0, nextOffset: null }), join(dir, "f")), /folder/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a file name from another computer can't leave the folder it is copied to", () => {
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Users\\a\\x:y.txt"), "x_y.txt");
  assert.equal(safeFileName(".."), "artifact");
  assert.equal(safeFileName(""), "artifact");
});

test("save and share use the edited bytes without replacing the source or claiming a cancelled save", async t => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pdf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "release.pdf");
  writeFileSync(source, "original");
  const bytes = Buffer.from("%PDF-1.7\n% edited\n%%EOF\n");
  let shared;
  const local = { downloads: dir, dataDir: dir, save: async ({ defaultPath }) => defaultPath, shareMenu: path => { shared = path; } };
  const run = (action, options) => exportPdf("../../release.PDF", bytes, action, { ...local, ...options });
  assert.deepEqual(await run("save", { save: () => null }), { method: "cancelled" });
  await assert.rejects(run("save", { save: () => source }), /already exists/);
  const saved = await run("save");
  assert.equal(saved.path, join(dir, "release-signed.pdf"));
  assert.equal((await run("share")).method, "share-menu");
  assert.notEqual(saved.path, shared);
  for (const path of [saved.path, shared]) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(readFileSync(source, "utf8"), "original");
  await assert.rejects(exportPdf("bad.pdf", bytes.subarray(0, 12), "share", local), /incomplete/);
});

test("unified artifacts keep their host, so a read goes back to it", () => {
  const listed = rescopeResult("artifacts.list", "srv-a", { items: [{ id: "a1", botId: "b1", chatId: "c1", path: "/x" }], nextCursor: null });
  const id = listed.items[0].id;
  assert.equal(id, scopeId("srv-a", "a1"));
  assert.equal(listed.items[0].chatId, scopeId("srv-a", "c1"));
  assert.equal(parseScopedId(id).hostId, "srv-a");
  const resolved = rescopeResult("artifacts.resolve", "srv-a", { items: [null, { id: "a2", botId: "b1" }] });
  assert.equal(resolved.items[0], null);
  assert.equal(resolved.items[1].id, scopeId("srv-a", "a2"));
  const route = routeUnifiedCall("artifacts.read", [id, { offset: 0, length: 10 }]);
  assert.deepEqual(route, { kind: "remote", hostId: "srv-a", name: "artifacts.read", args: ["a1", { offset: 0, length: 10 }] });
});
