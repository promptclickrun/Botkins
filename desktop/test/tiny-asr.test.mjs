import test from "node:test";
import assert from "node:assert/strict";
import { Capture } from "../src/shared/tinyAsr.ts";
import { ChatSpeech, TurnSpeech, prose } from "../src/shared/turnSpeech.ts";

test("only final native text can become a turn, including delayed pushes", async () => {
  const previews = [], calls = [];
  const mic = new Capture(async req => {
    calls.push(req.op);
    return { text: req.op === "finish" ? "The final text." : "A guess" };
  }, text => previews.push(text), assert.fail);
  await mic.open("en");
  mic.push("AA==");
  await new Promise(resolve => setImmediate(resolve));
  mic.push("AA==");
  assert.equal(await mic.finish(), "The final text.");
  assert.deepEqual(previews, ["A guess"]);
  assert.deepEqual(calls, ["open", "push", "push", "finish"]);
});

test("a cancelled capture drops late results, a missing pack never falls back", async () => {
  const mic = new Capture(async req => ({ text: req.op }), assert.fail, assert.fail);
  await mic.open("en");
  mic.push("audio");
  await mic.cancel();
  assert.equal(await mic.finish(), "");
  const missing = new Capture(async () => ({ error: true }), assert.fail, assert.fail);
  await assert.rejects(missing.open("en"), /pack/);
});

test("visible prose only, with a bounded sentence queue", () => {
  const message = { role: "assistant", text: "Hello." };
  for (const field of ["voiceId", "voiceCaption", "answer", "receipt", "actionCard", "textFromCards", "fromRoutine"])
    assert.equal(prose({ ...message, [field]: true }), false);
  for (const role of ["user", "reasoning", "tool", "command"]) assert.equal(prose({ ...message, role }), false);
  const turn = new TurnSpeech();
  assert.deepEqual(turn.take("Wait until", false), []);
  assert.deepEqual(turn.take("I can check. ```secret", false), ["I can check."]);
  assert.deepEqual(turn.take('{"tool":"pay"}', true), []);
  assert.ok(turn.take("words ".repeat(400), true).every(s => s.length <= 320));
});

test("history, reconnect, repeated interim and final synthesis stay silent, new runs are independent", () => {
  const feed = new ChatSpeech();
  const lines = [{ role: "assistant", runId: "old", text: "Old." }];
  const read = (stream, run = "a", enabled = true) => feed.advance(lines, 5, run, stream, "bot", enabled).map(l => l.text);
  assert.deepEqual(read(""), []);
  assert.deepEqual(read("Checking. More"), ["Checking."]);
  lines.push({ role: "assistant", runId: "a", interim: true, text: "Checking." });
  assert.deepEqual(read(""), []);
  assert.deepEqual(read("Checking."), []);
  lines.push({ role: "assistant", runId: "a", text: "Checking. All done." });
  assert.deepEqual(read(""), ["All done."]);
  assert.deepEqual(read("Checking.", "b"), ["Checking."]);
  assert.deepEqual(read("Reading.", "b", false), []);
  assert.deepEqual(read("Reading.", "b"), []);
});

test("every picker entry resolves to a verified native pack, including script and dialect variants", async () => {
  const { readFile } = await import("node:fs/promises");
  const { languages, languageName } = await import("../src/shared/tinyAsr.ts");
  const manifest = async name => JSON.parse(await readFile(new URL("../../rust/crates/bk-tinyasr/src/" + name + ".json", import.meta.url), "utf8"));
  const catalog = await manifest("languages"), packs = await manifest("packs");
  assert.deepEqual(languages, Object.keys(catalog));
  assert.equal(languages.length, 94);
  for (const id of languages) {
    assert.ok(languageName(id));
    assert.ok(packs[catalog[id]]);
  }
});
