import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { neuService, importModel } from "../desktop/shell/neu.mjs";
import { presets, neuLanguages, sample } from "../src/shared/neuVoices.ts";

const hash = data => createHash("sha256").update(data).digest("hex");
async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "neu-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("import pins the manifest and each artifact and ignores extra files", async t => {
  const src = await directory(t), dest = await directory(t);
  const names = ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"];
  await mkdir(join(src, "japanese"));
  const data = [...names, "LICENSE", "THIRD_PARTY_NOTICES.md", "japanese/sys.dic", "japanese/COPY"];
  const manifest = data.map(name => hash(name) + "  " + name).join("\n");
  await writeFile(join(src, "SHA256SUMS"), manifest);
  for (const name of [...data, "extra.so"]) await writeFile(join(src, name), name);
  await assert.rejects(importModel(src, dest, "bad"));
  await assert.rejects(importModel(src, dest, hash(manifest)));
  await importModel(src, dest, hash(manifest), names.map(hash));
  assert.equal((await readdir(join(dest, "model"))).includes("extra.so"), false);
  for (const file of data) assert.equal(await readFile(join(dest, "model", file), "utf8"), file);
  await writeFile(join(src, names[0]), "corrupt");
  await assert.rejects(importModel(src, dest, hash(manifest), names.map(hash)));
  assert.equal(await readFile(join(dest, "model", names[0]), "utf8"), names[0]);
});

test("official relative paths import once, without resolving other path spellings", async t => {
  const src = await directory(t), dest = await directory(t);
  const names = ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"];
  await mkdir(join(src, "japanese"));
  const files = [...names, "japanese/sys.dic", "japanese/COPYING"];
  for (const file of files) await writeFile(join(src, file), file);
  const install = async lines => {
    const manifest = lines.join("\r\n");
    await writeFile(join(src, "SHA256SUMS"), manifest);
    await importModel(src, dest, hash(manifest), names.map(hash));
  };
  const lines = files.map((name, i) => hash(name) + (i % 2 ? " *./" : "  ./") + name);
  await install(lines);
  for (const name of files) {
    await assert.rejects(install([...lines, hash(name) + "  " + name]));
    await assert.rejects(install([hash("wrong") + "  " + name, ...lines]));
  }
  for (const prefix of ["././", "../", "/", "folder/../", "**./"]) {
    await assert.rejects(install([hash(names[0]) + "  " + prefix + names[0], ...lines.slice(1)]));
  }
  for (const file of files) assert.equal(await readFile(join(dest, "model", file), "utf8"), file);
});

test("preset catalog covers all current and legacy IDs", () => {
  assert.equal(neuLanguages.length, 9);
  assert.equal(presets.length, 32);
  assert.equal(presets.filter(v => !v.replacement).length, 20);
  for (const v of presets.filter(v => v.replacement)) assert.ok(presets.some(next => next.id === v.replacement && next.language === v.language));
});

test("native pipe streams before EOF, gates saving and removes previews", { skip: !process.env.NEUTTS_SRC }, async t => {
  const src = process.env.NEUTTS_SRC;
  const root = await directory(t), bin = await directory(t);
  const manifest = JSON.parse(await readFile(join(src, "neutts/voices/voices.json")));
  assert.deepEqual(presets, Object.entries(manifest).map(([id, row]) => ({ id, language: row.language, ...(row.replaced_by && { replacement: row.replaced_by }) })));
  await mkdir(join(bin, "voices"));
  await mkdir(join(root, "model"));
  await writeFile(join(bin, "voices/voices.json"), JSON.stringify({ arthur: { language: "en", transcript: "Hello." } }));
  execFileSync("c++", ["-std=c++20", "-I" + join(src, "runtime/include"), "native/neutts/voice.cpp", "native/neutts/fixture.cpp", "-o", join(bin, "botkins-neutts")]);
  const sender = new EventEmitter();
  const request = neuService({ bin, root, safeStorage: {
    isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString(),
  } });
  const run = (op, data = {}) => request(sender, { op, id: "test", ...data });
  assert.equal((await run("status")).clone, false);
  await run("speak", { voice: "preset:arthur", text: "Example." });
  assert.equal((await run("next")).length, 2400);
  await run("stop");
  const input = { language: "en", transcript: "Test.", pcm: new Uint8Array(96000) };
  await assert.rejects(run("create", input));
  await assert.rejects(run("create", { ...input, consent: true }));
  await writeFile(join(root, "model/neutts-voice-encoder-q8_0.gguf"), "fixture");
  for (const bytes of [63998, 639999, 640002])
    await assert.rejects(run("create", { ...input, consent: true, pcm: new Uint8Array(bytes) }));
  for (const seconds of [2, 12, 16, 20])
    await run("create", { ...input, consent: true, pcm: new Uint8Array(32000 * seconds) });
  const save = () => run("save", { name: "Example", consent: true });
  await assert.rejects(save());
  await run("speak", { voice: "draft", text: "Preview." });
  assert.equal((await run("next")).length, 2400);
  assert.equal((await run("next")).length, 2400);
  assert.equal(await run("next"), null);
  const id = await save();
  await run("rename", { id, name: "Other" });
  assert.deepEqual((await run("status")).voices, [{ id, name: "Other", language: "en" }]);
  await run("delete", { id });
  await assert.rejects(run("speak", { voice: id, text: "Missing." }));
  assert.deepEqual((await run("status")).voices, []);
  assert.deepEqual(await readdir(root), ["model", "voices"]);
});

test("refuse a reporting URL even with runtime telemetry disabled", { skip: !process.env.NEUTTS_SRC }, async t => {
  const exe = join(await directory(t), "reporting");
  execFileSync("c++", ["-std=c++20", "-DTEST_REPORTING_ENDPOINT", "-I" + join(process.env.NEUTTS_SRC, "runtime/include"),
    "native/neutts/voice.cpp", "native/neutts/fixture.cpp", "-o", exe]);
  assert.throws(() => execFileSync(exe, ["voice.mtv", "."], { input: "speak\nen\nReference.\nTest.\n" }),
    error => error.status === 4 && error.stdout.length === 0);
});

test("all native importers pin both files in the shared CPU release", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../rust/crates/bk-tinyasr/src/neu-assets.json", import.meta.url)));
  const keys = ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"];
  for (const file of ["desktop/desktop/shell/neu.mjs", "mobile/modules/botkins-audio/ios/NeuModule.swift",
    "mobile/modules/botkins-audio/android/src/main/java/app/botkins/audio/NeuModule.kt"]) {
    const text = await readFile(new URL("../../" + file, import.meta.url), "utf8");
    for (const key of keys) assert.ok(text.includes(manifest[key][1]), file + " " + key);
  }
});

test("a word forced into the last frame of a clone cannot change preview or chat audio", {
  skip: !process.env.NEUTTS_MODEL || !process.env.NEUTTS_BIN,
}, async t => {
  const tmp = await directory(t);
  const bin = process.env.NEUTTS_BIN;
  const transcript = "In the early morning the little birds are singing in the garden. That is a fact.";
  const pcm = execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i",
    "flite=text='" + transcript + "':voice=awb", "-filter:a", "atempo=1", "-ar", "16000", "-f", "s16le", "-"]);
  let end = pcm.length - 2;
  while (end > 0 && Math.abs(pcm.readInt16LE(end)) <= 500) end -= 2;
  // Re-encoding even the same PCM can shift earlier word timings. Keep the
  // encoded voice fixed and vary only the unmatched final transcript word.
  const path = join(tmp, "reference.mtv");
  const call = (op, words, data) => execFileSync(join(bin, "botkins-neutts"), [path, join(bin, "neutts-data")], {
    cwd: process.env.NEUTTS_MODEL, input: Buffer.concat([Buffer.from(op + "\nen\n" + words + "\n"), data]),
  });
  const duplicate = transcript + " Fact.";
  call("create", duplicate, pcm.subarray(0, end));
  const saved = await readFile(path);
  const render = async words => {
    const clips = [sample.en, "Fact number one. Please open the door."].map(text => {
      const audio = call("speak", words, Buffer.from(text + "\n"));
      assert.ok(audio.length > 24000 && audio.some(v => v !== 0));
      return hash(audio);
    });
    assert.deepEqual(await readFile(path), saved);
    assert.notEqual(clips[0], clips[1]);
    return clips;
  };
  assert.deepEqual(await render(duplicate), await render(transcript + " Packed."));
});
