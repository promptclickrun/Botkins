// desktop/desktop/link copies the files listed in scripts/link-host-mirror.json from
// mobile/link-host byte for byte. Editing only one side fails here with the file's name.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANIFEST, SOURCE, TARGET, check, readManifest, sync } from "../scripts/link-host-mirror.mjs";

test("every listed desktop/desktop/link file matches mobile/link-host", () => {
  assert.deepEqual(check(), []);
});

test("screen.mjs and the desktop's own docs stay out of the manifest", () => {
  const { files, excluded } = readManifest();
  for (const file of ["screen.mjs", "CONTRACT.md", "SPACES.md", "TEAMS.md"]) assert.ok(!files.includes(file), file);
  assert.ok(excluded.includes("screen.mjs"));
});

/** A copy of both trees and the manifest in a temp folder, so the cases can change them. */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "link-mirror-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = { source: join(dir, "source"), target: join(dir, "target"), manifest: join(dir, "manifest.json") };
  cpSync(SOURCE, paths.source, { recursive: true });
  cpSync(TARGET, paths.target, { recursive: true });
  cpSync(MANIFEST, paths.manifest);
  return paths;
}

test("a second sync writes nothing", (t) => {
  const paths = fixture(t);
  writeFileSync(join(paths.target, "team.mjs"), "stale");
  unlinkSync(join(paths.target, "vendor", "qrcode.mjs"));
  assert.deepEqual(sync(paths).sort(), ["team.mjs", "vendor/qrcode.mjs"]);
  assert.deepEqual(sync(paths), []);
  assert.deepEqual(check(paths), []);
});

test("a changed or missing desktop copy fails the check with its name", (t) => {
  const paths = fixture(t);
  writeFileSync(join(paths.target, "server.mjs"), readFileSync(join(paths.target, "server.mjs"), "utf8") + "\n// edited here only\n");
  unlinkSync(join(paths.target, "crypto.mjs"));
  assert.deepEqual(check(paths), [
    { file: "crypto.mjs", problem: "missing from desktop/desktop/link" },
    { file: "server.mjs", problem: "differs from mobile/link-host" },
  ]);
});

test("sync leaves unlisted files alone and a new source file must be listed or excluded", (t) => {
  const paths = fixture(t);
  const screen = readFileSync(join(paths.target, "screen.mjs"));
  writeFileSync(join(paths.target, "desktop-only.mjs"), "keep");
  writeFileSync(join(paths.source, "phone-new.mjs"), "new");
  mkdirSync(join(paths.target, "extra"), { recursive: true });
  sync(paths);
  assert.ok(readFileSync(join(paths.target, "screen.mjs")).equals(screen));
  assert.equal(readFileSync(join(paths.target, "desktop-only.mjs"), "utf8"), "keep");
  assert.throws(() => readFileSync(join(paths.target, "phone-new.mjs")), { code: "ENOENT" });
  assert.deepEqual(check(paths), [{ file: "phone-new.mjs", problem: "in mobile/link-host but neither listed nor excluded in scripts/link-host-mirror.json" }]);
});

test("the manifest refuses paths outside the folder", (t) => {
  const paths = fixture(t);
  writeFileSync(paths.manifest, JSON.stringify({ files: ["../package.json"], excluded: {} }));
  assert.throws(() => sync(paths), /not a plain relative path/);
});
