import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zip } from "../desktop/zip.mjs";
import { Workspace } from "./starter.mjs";
import { uploadSkill, MAX_ENTRIES, MAX_SKILLS, MAX_UPLOAD, MAX_UNPACKED } from "../desktop/link/skill-import.mjs";
import { tempDir, fakeClient } from "./fake-copilot.mjs";

function setup(t) {
  return new Workspace(tempDir(t), fakeClient().client, () => {}).integrations;
}
const file = (filename, bytes) => ({ filename, data: Buffer.from(bytes).toString("base64") });
const archive = (paths) => zip(paths.map((path) => ({ path, data: "Instructions" })));

test("Markdown keeps its metadata, falls back to a safe filename, and enables a confirmed replacement", async (t) => {
  const skills = setup(t);
  assert.deepEqual((await uploadSkill(skills, file("My Notes.md", "Keep notes"))).added, ["my-notes"]);
  skills.setSkillEnabled("my-notes", false);
  const next = file("updated.md", "---\nname: my-notes\ndescription: Review notes\n---\nNew text");
  assert.deepEqual(await uploadSkill(skills, next), { added: [], conflicts: ["my-notes"] });
  assert.equal(skills.readSkill("my-notes").instructions, "Keep notes");
  assert.deepEqual((await uploadSkill(skills, { ...next, replace: ["my-notes"] })).added, ["my-notes"]);
  assert.equal(skills.readSkill("my-notes").description, "Review notes");
  assert.equal(skills.skills().find((s) => s.name === "my-notes").enabled, true);
});

test("root and nested archive skills carry companion files; a conflict holds the whole batch", async (t) => {
  const skills = setup(t);
  assert.deepEqual((await uploadSkill(skills, file("root.zip", archive(["SKILL.md", "references/example/SKILL.md", "scripts/check.sh"])))).added, [
    "root",
  ]);
  assert.equal(readFileSync(join(skills.ownSkillDir("root"), "scripts/check.sh"), "utf8"), "Instructions");
  assert.ok(!skills.skills().some((s) => s.name === "example"));
  const two = file("two.zip", archive(["bundle/root/SKILL.md", "bundle/other/SKILL.md", "bundle/other/refs/info"]));
  assert.deepEqual(await uploadSkill(skills, two), { added: [], conflicts: ["root"] });
  assert.throws(() => skills.ownSkillDir("other"));
  assert.deepEqual((await uploadSkill(skills, { ...two, replace: ["root"] })).added, ["root", "other"]);
  assert.equal(readFileSync(join(skills.ownSkillDir("other"), "refs/info"), "utf8"), "Instructions");
});

test("confirmation replaces a legacy nested skill at its stored path", async (t) => {
  const skills = setup(t);
  const old = join(skills.skillsDir, "collection", "legacy");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "SKILL.md"), "---\nname: notes\n---\nOld text");
  const next = file("notes.md", "New text");
  assert.deepEqual((await uploadSkill(skills, next)).conflicts, ["notes"]);
  await uploadSkill(skills, { ...next, replace: ["notes"] });
  assert.equal(existsSync(old), false);
  assert.equal(skills.readSkill("notes").instructions, "New text");
});

test("a replacement keeps the old assignments while new files in the batch use the selected bots", async t => {
  const skills = setup(t);
  const [a, b, c] = skills.ws.state.bots;
  await uploadSkill(skills, { ...file("old.md", "Original instructions"), bots: [a.id] });
  const update = { ...file("both.zip", archive(["old/SKILL.md", "extra/SKILL.md"])), bots: [b.id, c.id] };
  assert.deepEqual(await uploadSkill(skills, update), { added: [], conflicts: ["old"] });
  assert.deepEqual((await uploadSkill(skills, { ...update, replace: ["old"] })).added.sort(), ["extra", "old"]);
  for (const bot of [a, b, c]) {
    const off = skills.skillsFor(bot).disabled;
    assert.equal(off.includes("old"), bot !== a);
    assert.equal(off.includes("extra"), bot === a);
  }
});

test("the computer refuses unsafe paths, special entries, empty catalogs and oversized archives", async (t) => {
  const skills = setup(t);
  for (const path of ["../x", "/bad", "C:/x"]) {
    const bytes = archive(["axxx", "SKILL.md"]);
    for (let at = bytes.indexOf("axxx"); at >= 0; at = bytes.indexOf("axxx", at + 4)) bytes.write(path, at);
    await assert.rejects(uploadSkill(skills, file("bad.zip", bytes)), /path|relative/i);
  }
  for (const mode of [0o120777, 0o010644]) {
    const bytes = archive(["SKILL.md"]);
    bytes.writeUInt32LE((mode * 65536) >>> 0, bytes.indexOf(Buffer.from("504b0102", "hex")) + 38);
    await assert.rejects(uploadSkill(skills, file("bad.zip", bytes)), /regular files/);
  }
  await assert.rejects(uploadSkill(skills, file("bad.zip", archive(["README.md"]))), /No SKILL.md/);
  await assert.rejects(uploadSkill(skills, file("bad.zip", archive(Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => "f" + i)))), /Too many files/);
  await assert.rejects(uploadSkill(skills, file("bad.zip", archive(Array.from({ length: MAX_SKILLS + 1 }, (_, i) => i + "/SKILL.md")))), /24 skills/);
  await assert.rejects(uploadSkill(skills, file("large.md", Buffer.alloc(MAX_UPLOAD + 1))), /3 MiB/);
  await assert.rejects(uploadSkill(skills, file("bad.zip", zip([{ path: "SKILL.md", data: Buffer.alloc(MAX_UNPACKED + 1) }]))), /12 MiB/);
});
