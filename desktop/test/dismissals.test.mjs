// Dismiss, Undo and Restore dismissed for what waits on the person (src/shared/dismissals.ts, src/useDismissals.ts):
// one rule for every list, kept on this device for the day, by the decision's own identity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { attentionOf } from "../src/face/attention.ts";
import { inboxDecisions } from "../src/inboxQueue.ts";
import { projectAttention } from "../src/projectWorkspaceLogic.ts";
import { dismissedRefs, withDismissals } from "../src/shared/dismissals.ts";
import { uncarried } from "../src/shared/faceAttention.ts";
import { currentTaskInbox, decisionRef, taskInboxRef } from "../src/shared/inboxDecisions.ts";

const now = new Date().setHours(12, 0, 0, 0);
const day = new Date().setHours(0, 0, 0, 0);
const hour = 3_600_000;
const owner = { kind: "person", id: "owner" };
const bots = [{ id: "gordie", name: "Gordie" }, { id: "alfie", name: "Alfie" }];
const chats = [{ id: "main-alfie", botId: "alfie", main: true, title: "Main", time: now - hour, messages: [] }, { id: "t1", botId: "alfie", projectId: "p", title: "Thread", time: now - 60_000, messages: [] }];
const ask = (id, extra) => ({ id, kind: "question", botId: "alfie", chatId: "t1", title: "Ask " + id, time: now - 1000, ...extra });
const review = { id: "rev", title: "Review me", status: "review", botId: "alfie", projectId: "p", reviewers: [owner], updatedAt: now - 2000 };
const run = { id: "run", workflowId: "flow", workflowName: "Invoices", status: "waiting_approval", startedAt: now, pendingApproval: { nodeId: "n", label: "Pay it?", requestedAt: now } };
const base = { bots, chats, requests: [], tasks: [], workflowRuns: [], runs: [], board: [], projects: [{ id: "p", name: "Atlas" }], settings: {} };
const refsOf = (state) => [...inboxDecisions({ ...base, ...state }, now).values()].map(decisionRef);
const seen = (state, hidden = new Set(), list = bots) => attentionOf({ ...base, ...state }, list, now, (ref) => hidden.has(ref));

test("dismissals last for the local day, and an unreadable or older record hides nothing", () => {
  const saved = withDismissals(undefined, day, ["a", "b"], true);
  assert.deepEqual(saved, { day, refs: ["a", "b"] });
  assert.deepEqual(withDismissals(saved, day, ["a"], true).refs, ["a", "b"], "once each");
  assert.deepEqual(withDismissals(saved, day, ["a"], false).refs, ["b"], "the others stay");
  assert.deepEqual(withDismissals(saved, day + 24 * hour, ["c"], true), { day: day + 24 * hour, refs: ["c"] });
  for (const bad of [null, undefined, "", 4, [], { day }, { day, refs: "a" }, { day: day - 24 * hour, refs: ["a"] }]) assert.equal(dismissedRefs(bad, day).size, 0);
  assert.deepEqual([...dismissedRefs({ day, refs: ["a", 3, null] }, day)], ["a"]);
});

test("what the old Inbox saved hides the same decisions in Face, on every kind of connection", () => {
  const cards = { ...chats[1], id: "cards", inboxActions: [{ key: "vote", kind: "approval", time: now, at: 4 }] };
  const local = { requests: [ask("q")], tasks: [review], workflowRuns: [run], chats: [...chats, cards] };
  const far = { hostId: "away" };
  const unified = {
    remote: { unified: true, unifiedHosts: [{ id: "away", state: "online" }] }, bots: [...bots, { id: "rh~away~pip", name: "Pip", ...far }],
    requests: [ask("q"), ask("rh~away~q", { ...far, botId: "rh~away~pip", chatId: "rh~away~x" })],
  };
  const remote = { ...local, remote: { using: { id: "away", state: "online", member: false } } };
  for (const [name, state, count] of [["this computer", local, 4], ["another one", remote, 4], ["all of them", unified, 2]]) {
    const refs = refsOf(state);
    assert.equal(refs.length, count, name);
    const { all, dismissed } = seen(state, new Set(refs), state.bots);
    assert.deepEqual([all.length, dismissed.length], [0, count], name);
  }
  // The same request on two computers is two decisions.
  const [, there] = refsOf(unified);
  assert.deepEqual(seen(unified, new Set([there]), unified.bots).all.map((item) => item.requestId), ["q"]);
});

test("a new or changed prompt shows, whatever was dismissed before it", () => {
  const card = (extra) => ({ chats: [...chats, { ...chats[1], id: "cards", inboxActions: [{ key: "vote", kind: "approval", time: now, at: 4, ...extra }] }] });
  const hidden = new Set([...refsOf({ requests: [ask("q")], tasks: [review], workflowRuns: [run] }), ...refsOf(card())]);
  const left = (state) => seen(state, hidden).all.length;
  assert.equal(left({ requests: [ask("q")], tasks: [review], workflowRuns: [run] }), 0);
  assert.equal(left({ requests: [ask("q", { title: "Better words" })] }), 0, "the same round of the same question");
  assert.equal(left({ requests: [ask("q", { time: now })] }), 1, "asked again");
  assert.equal(left({ requests: [ask("next")] }), 1);
  assert.equal(left({ tasks: [{ ...review, updatedAt: now }] }), 1, "a new round of review");
  assert.equal(left({ workflowRuns: [{ ...run, pendingApproval: { ...run.pendingApproval, nodeId: "n2" } }] }), 1, "the flow's next step");
  assert.equal(left(card({ at: 9 })), 0, "a card that only moved");
  assert.equal(left(card({ revision: now + 1 })), 1, "a card that was changed");
});

test("the band, Main, a channel, its tasks and the window's bar leave out the same decision", () => {
  const state = { ...base, requests: [ask("q")], tasks: [review] };
  const [asked] = refsOf({ requests: state.requests });
  const hidden = new Set([asked]);
  const { attentionFor, dismissedFor, all, dismissed } = seen(state, hidden);
  assert.deepEqual(attentionFor("alfie").map((item) => item.task?.id), ["rev"]);
  assert.deepEqual(dismissedFor("alfie").map((item) => item.requestId), ["q"]);
  assert.deepEqual(dismissedFor("gordie"), []);

  const channel = projectAttention(state, "p", inboxDecisions(state, now));
  assert.deepEqual(channel.filter((item) => hidden.has(item.ref)).map((item) => item.chatId), ["t1"]);
  assert.equal(channel.length, 2);

  const decisions = [...inboxDecisions(state, now).values()];
  const rows = currentTaskInbox(state.tasks, "owner", state.requests, new Map(), day).map((row) => taskInboxRef(row, decisions));
  assert.equal(rows.filter((ref) => hidden.has(ref)).length, 1);
  assert.equal(new Set(rows).size, 2);
  assert.equal(taskInboxRef({ task: { id: "not-a-decision" } }, decisions), undefined, "nothing to put aside");

  const known = () => true;
  assert.deepEqual(uncarried(state.requests, all, known, undefined, dismissed), []);
  const none = seen(state, hidden, []);
  assert.deepEqual(uncarried(state.requests, none.all, known, undefined, none.dismissed), [], "with no bot on Home either");
  assert.deepEqual(uncarried(state.requests, seen(state, new Set(), []).all, known), state.requests);
});

test("an unread thread whose question was put aside is quiet until something newer happens in it", () => {
  const unread = { chats: [chats[0], { ...chats[1], unread: true }], requests: [ask("q")] };
  const hidden = new Set(refsOf(unread));
  assert.deepEqual(seen(unread, hidden).all, []);
  assert.deepEqual(seen({ ...unread, runs: [{ id: "r", chatId: "t1", time: now, status: "Completed" }] }, hidden).all.map((item) => item.kind), ["answer"]);
});

test("Dismiss, Undo and Restore dismissed in the window: saved on this device, and the computer is asked for nothing", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { build } = await import("vite");
  const { output } = await build({
    root: fileURLToPath(new URL("..", import.meta.url)), configLoader: "runner", logLevel: "error",
    plugins: [{ name: "browser-kit", enforce: "pre", transform: (code, id) => id.includes("virtual:botkins-kit") ? code.replaceAll("typeof module", "typeof undefined") : undefined }],
    build: { write: false, rollupOptions: { input: fileURLToPath(new URL("fixtures/dismissals-page.tsx", import.meta.url)), output: { inlineDynamicImports: true } } },
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 420, height: 720 } });
  const errors = [];
  const open = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => route.abort());
    await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><html style="--text-scale:1"><body><main id="app"></main></body></html>' }));
    await page.goto("https://localhost/");
    await page.evaluate(() => {
      window.calls = [];
      window.botkins = new Proxy({}, { get: (_, name) => async (...args) => void window.calls.push([name, ...args]) });
    });
    for (const file of output.filter((f) => f.fileName.endsWith(".css"))) await page.addStyleTag({ content: String(file.source) });
    await page.addScriptTag({ type: "module", content: output.find((f) => f.isEntry).code });
    await page.waitForFunction(() => window.show);
    return page;
  };
  const key = "botkins.inbox.dismissed.null";
  // The page looks at the clock itself, so a decision is as recent there as here.
  const state = { ...base, requests: [ask("one", { choices: ["Yes", "No"] }), ask("two", { choices: ["Yes", "No"] })] };
  const page = await open();
  const count = async (at, want) => assert.equal(await at.locator("output").textContent(), String(want));
  const press = (name, at = page) => at.getByRole("button", { name }).click();

  // Put aside before the update: the old Inbox's own record.
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [key, JSON.stringify({ day, refs: refsOf({ requests: [state.requests[0]] }) })]);
  await page.evaluate((state) => window.show(state), state);
  await page.locator("output").waitFor();
  await count(page, 1);
  await page.getByRole("button", { name: "Restore dismissed (1)" }).waitFor();

  // Another window of the app follows.
  const other = await open();
  await other.evaluate((state) => window.show(state), state);
  await other.locator("output").waitFor();
  await count(other, 1);
  await press("Dismiss Ask two for today");
  await count(page, 0);
  await page.getByRole("status").getByText("It still waits for you.").waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "Undo", "the keyboard goes on from Undo");
  await other.waitForFunction(() => document.querySelector("output").textContent === "0");
  await press("Undo");
  await count(page, 1);
  await other.waitForFunction(() => document.querySelector("output").textContent === "1");
  await press("Restore dismissed (1)");
  await count(page, 2);
  assert.deepEqual(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).refs, key), []);

  // With no bot on Home, the window's own bar has the same controls.
  await page.evaluate((state) => window.show(state, []), { ...state, requests: [state.requests[0]] });
  await press("Dismiss this request for today");
  await count(page, 0);
  await press("Undo");
  await count(page, 1);

  // A full store still puts it aside while the window is open.
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new DOMException("full", "QuotaExceededError"); }; });
  await press("Dismiss this request for today");
  await count(page, 0);
  assert.deepEqual(await page.evaluate(() => window.calls.map(([name]) => name).filter((name) => !/^(on|subscribe)/.test(name))), []);
  assert.deepEqual(errors, []);
});
