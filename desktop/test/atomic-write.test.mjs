import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeAtomic, writeFileAtomicIfChanged } from "../desktop/atomic-write.mjs";

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const busy = (code) => Object.assign(new Error(code), { code });

test("writeAtomic writes the file and leaves no temp file", (t) => {
  const dir = scratch(t);
  const file = join(dir, "state.json");
  writeAtomic(file, "one");
  writeAtomic(file, Buffer.from("two"));
  assert.equal(readFileSync(file, "utf8"), "two");
  assert.deepEqual(readdirSync(dir), ["state.json"]);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("writeAtomic retries a rename refused for a moment", (t) => {
  const dir = scratch(t);
  const file = join(dir, "state.json");
  const slept = [];
  let calls = 0;
  const rename = (from, to) => {
    if (++calls < 3) throw busy(calls === 1 ? "EPERM" : "EBUSY");
    renameSync(from, to);
  };
  writeAtomic(file, "saved", { rename, sleep: (ms) => slept.push(ms) });
  assert.equal(readFileSync(file, "utf8"), "saved");
  assert.deepEqual(slept, [5, 10]);
  assert.deepEqual(readdirSync(dir), ["state.json"]);
});

test("writeAtomic gives up after the last retry and removes its temp file", (t) => {
  const dir = scratch(t);
  const file = join(dir, "state.json");
  const slept = [];
  assert.throws(
    () => writeAtomic(file, "lost", { rename: () => { throw busy("EACCES"); }, sleep: (ms) => slept.push(ms) }),
    { code: "EACCES" },
  );
  assert.deepEqual(slept, [5, 10, 20, 40, 80]);
  assert.deepEqual(readdirSync(dir), []);
});

test("writeAtomic does not retry other errors", (t) => {
  const dir = scratch(t);
  let calls = 0;
  assert.throws(() => writeAtomic(join(dir, "x"), "x", { rename: () => { calls++; throw busy("ENOENT"); }, sleep: () => {} }), { code: "ENOENT" });
  assert.equal(calls, 1);
  assert.deepEqual(readdirSync(dir), []);
});

test("writeFileAtomicIfChanged skips equal content and keeps the same file", (t) => {
  const dir = scratch(t);
  const file = join(dir, "settings.json");
  assert.equal(writeFileAtomicIfChanged(file, "{\"a\":1}"), true);
  const before = statSync(file).ino;
  assert.equal(writeFileAtomicIfChanged(file, Buffer.from("{\"a\":1}")), false);
  assert.equal(statSync(file).ino, before);
  assert.equal(writeFileAtomicIfChanged(file, "{\"a\":2}"), true);
  assert.equal(readFileSync(file, "utf8"), "{\"a\":2}");
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
});

test("writeFileAtomicIfChanged replaces a symbolic link instead of reading through it", { skip: process.platform === "win32" }, (t) => {
  const dir = scratch(t);
  const target = join(dir, "elsewhere");
  writeFileSync(target, "same");
  const file = join(dir, "link");
  symlinkSync(target, file);
  assert.equal(writeFileAtomicIfChanged(file, "same"), true);
  assert.equal(statSync(file).isFile(), true);
  assert.equal(readFileSync(target, "utf8"), "same");
});
