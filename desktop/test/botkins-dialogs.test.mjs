// The Pi dialog fixtures (pi-dialogs.test.mjs) through the real spawned harness host. The
// fixture extension loads in the host as a package, its dialogs reach the main process as
// `dialog` requests, and the shared dialog core answers them.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { answerDialog, dialogRequest } from "../desktop/providers/botkins/capabilities/dialogs.capability.mjs";

const fixturePath = name => fileURLToPath(new URL("./fixtures/" + name, import.meta.url));

function fixture(t, handlers, extra = {}, extension = fixturePath("native-dialog-extension.mjs")) {
  const folder = mkdtempSync(join(tmpdir(), "bk-dialogs-"));
  const provider = new BotkinsHarnessProvider({ dataDir: folder, testFaux: true,
    packages: { active: () => [{ name: "native-dialog-fixture", version: "1.0.0", path: extension }] } });
  t.after(async () => { await provider.stop(); rmSync(folder, { recursive: true, force: true }); });
  const spec = { folder, sessionId: "dialogs", model: { source: "alpha", model: "one" }, nativeDialogs: true, handlers,
    inference: { providers: [{ name: "alpha", config: { baseUrl: "https://invalid.invalid", apiKey: "test" } }] }, ...extra };
  return { provider, spec };
}
const answers = reply => {
  const { system, prompt } = JSON.parse(reply.text);
  assert.doesNotMatch(system, /FOREIGN-DIALOG-PROMPT/);
  return JSON.parse(prompt.match(/^\{.*\}$/m)?.[0] ?? "{}");
};

test("select, form and the plan-exit confirm reach the chat and return to the extension", async t => {
  const seen = [];
  const { provider, spec } = fixture(t, {
    question: req => (seen.push(["question", req.question, req.choices]), { answer: "Team" }),
    form: req => (seen.push(["form", req.message]), { action: "accept", content: { message: "From chat", extra: "dropped" } }),
    planExit: req => (seen.push(["planExit", req.summary, req.planContent]), { approved: true, selectedAction: req.actions[0] }),
  });
  const session = await provider.openSession(spec);
  await session.setMode("plan");
  const reply = await session.send({ prompt: "Check native dialogs" });
  assert.deepEqual(seen, [["question", "Fixture question", ["Team", "Public"]], ["form", "Answer this form"], ["planExit", "Execute the fixture plan?", "Fixture preview"]]);
  assert.deepEqual(answers(reply), { question: "Team", message: "From chat", plan: true });
});

test("outside plan mode a confirm is a Yes or No question", async t => {
  const seen = [];
  const { provider, spec } = fixture(t, { question: req => (seen.push(req.choices), { answer: req.choices[0] === "Yes" ? "No" : "Public" }) });
  const reply = await (await provider.openSession(spec)).send({ prompt: "hi" });
  assert.deepEqual(seen, [["Team", "Public"], ["Yes", "No"]]);
  assert.deepEqual(answers(reply), { question: "Public", plan: false });
});

test("helper, routine and restricted turns refuse: no question is asked", async t => {
  for (const extra of [{ nativeDialogs: false }, { sourcesOnly: true }]) {
    const { provider, spec } = fixture(t, { question: () => assert.fail("must not ask"), form: () => assert.fail("must not ask"), planExit: () => assert.fail("must not ask") }, extra);
    const reply = await (await provider.openSession(spec)).send({ prompt: "hi" });
    // A restricted turn loads no package, so the extension never runs; a helper's dialogs are cancelled.
    assert.deepEqual(answers(reply), extra.sourcesOnly ? {} : { plan: false });
  }
});

test("Stop cancels the waiting question, and its late answer never reaches the next turn", async t => {
  const first = Promise.withResolvers(), asked = Promise.withResolvers();
  let count = 0, aborted = false;
  const { provider, spec } = fixture(t, { question: req => {
    if (++count === 1) { req.signal.addEventListener("abort", () => { aborted = true; }); asked.resolve(); return first.promise; }
    return { answer: req.choices.length ? (req.choices[0] === "Yes" ? "Yes" : "Public") : "" };
  } });
  const session = await provider.openSession(spec);
  const stopped = session.send({ prompt: "first" });
  await asked.promise;
  await session.abort();
  first.resolve({ answer: "Team" });
  await stopped.catch(() => {});
  assert.equal(aborted, true);
  await session.close();
  const next = await provider.openSession(spec);
  assert.deepEqual(answers(await next.send({ prompt: "second" })), { question: "Public", plan: true });
});

test("a steering burst leaves the current tool's question open across host IPC", async t => {
  let aborted = false, deliver;
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const { provider, spec } = fixture(t, {
    question: req => { req.signal.addEventListener("abort", () => { aborted = true; }); asked.resolve(); return answer.promise; },
    cancelForSteer: () => assert.fail("Steering cancelled the card"),
    permission: () => ({ allow: true }),
  }, {}, fixturePath("dialog-tool-extension.mjs"));
  const session = await provider.openSession(spec);
  const running = session.send({ prompt: "faux-call ask_fixture" }, 0, fn => { deliver = fn; });
  await asked.promise;
  const accepted = await Promise.all(["first", "second", "third"].map(prompt => deliver({ prompt })));
  assert.equal(aborted, false);
  answer.resolve({ answer: "Team" });
  const reply = JSON.parse((await running).text);
  assert.deepEqual(accepted, [true, true, true]);
  assert.equal(reply.prompt, "third");
  assert.equal(await deliver({ prompt: "late" }), false);
});

test("host loss cancels a waiting question and ends the turn as recoverable", async t => {
  let aborted = false;
  const asked = Promise.withResolvers();
  const { provider, spec } = fixture(t, { question: req => {
    req.signal.addEventListener("abort", () => { aborted = true; });
    asked.resolve();
    return new Promise(() => {});
  } });
  const session = await provider.openSession(spec);
  const running = session.send({ prompt: "first" });
  await asked.promise;
  provider.child.kill("SIGKILL");
  await assert.rejects(running, { code: "BOTKINS_SESSION_LOST" });
  assert.equal(aborted, true);
});

test("main reads only Pi's dialog fields and answers only the asking turn", async () => {
  assert.equal(dialogRequest({ method: "custom" }), null);
  assert.deepEqual(dialogRequest({ method: "input", title: "T", secret: true, handlers: {}, id: "forged" }), { method: "input", title: "T", secret: true });
  const turn = { lease: "a" };
  const session = { turn, mode: "interactive", spec: { nativeDialogs: true, handlers: { question: async () => {
    session.turn = { lease: "b" };
    return { answer: "late" };
  } } } };
  assert.deepEqual(await answerDialog({ method: "input", title: "Ask" }, session), { cancelled: true });
  session.turn = turn;
  assert.deepEqual(await answerDialog({ method: "input", title: "Ask", secret: true }, session), { cancelled: true });
});
