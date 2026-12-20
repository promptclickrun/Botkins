// The clients' consent logic (src/shared/learningConsent.ts, used by desktop and phone) against the real host
// policy (desktop/learning-policy.mjs): phone-only setup, pairing a second device, an interrupted send, offline
// edits racing another device, skip, upgrade without a question, owner-only asking and future defaults.
// Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace, starterBots } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { validateChange } from "../desktop/learning-policy.mjs";
import { afterAnswer, sendIntent } from "../src/shared/learningConsent.ts";
import { checkLearningTarget, routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { asksSetup, historyRows, LEARNING_COPY, newRequestId, queueIntent, settle, setupIntent, switchIntent, targetLabel } from "../src/shared/learningConsent.ts";

function host(t, { existing = false, selfImprovement } = {}) {
  const dir = join(tempDir(t), "data");
  mkdirSync(dir, { recursive: true });
  const chats = existing ? [{ id: "c-old", botId: "pip", title: "t", time: 0, messages: [] }] : [];
  const settings = { autoSummarize: 0, ...(existing && { onboarded: true }), ...(selfImprovement !== undefined && { selfImprovement }) };
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats, runs: [], settings }));
  const ws = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  ws.hillClimber.schedule = () => {};
  t.after(() => ws.close());
  return ws;
}

/** A device: sends its queued intents in order, as the app does when the computer answers. */
function device(ws) {
  let queue = [];
  const messages = [];
  return {
    view: () => ws.learningPolicy.view(),
    add(intent) {
      queue = queueIntent(queue, intent);
    },
    get queue() {
      return queue;
    },
    messages,
    /** Sends what waits; `lose` drops the reply of the first send (the app closed or the link fell). */
    flush({ lose = false } = {}) {
      while (queue.length) {
        queue = queue.map((i, n) => (n === 0 ? { ...i, sent: true } : i));
        const intent = queue[0];
        const result = ws.learningPolicy.set(intent.change);
        if (lose) {
          lose = false;
          continue; // the reply never arrived: the intent stays queued and goes again
        }
        // Every answer finishes the intent: a conflict is never rebased or resent.
        const next = settle(intent, result);
        assert.equal(next.done, true);
        queue = afterAnswer(queue, intent, result);
        if (next.message) messages.push(next.message);
      }
    },
    /** Sends the first waiting intent and keeps its answer back: the computer commits, the reply hasn't arrived. */
    sendHeld() {
      queue = queue.map((i, n) => (n === 0 ? { ...i, sent: true } : i));
      const intent = queue[0];
      const result = ws.learningPolicy.set(intent.change);
      return () => {
        const next = settle(intent, result);
        queue = afterAnswer(queue, intent, result);
        if (next.message) messages.push(next.message);
      };
    },
  };
}

test("phone-only setup asks once; a second device never repeats it; Yes is the default for future owner agents", (t) => {
  const ws = host(t);
  const phone = device(ws);
  assert.equal(asksSetup(phone.view(), true), true);
  assert.equal(asksSetup(phone.view(), false), false, "a member is never asked");
  phone.add(setupIntent("yes", phone.view(), "pip"));
  phone.flush({ lose: true }); // interrupted: the reply was lost, the same request id goes again
  assert.equal(ws.learningPolicy.view().consent.state, "yes");
  assert.equal(ws.learningPolicy.record.receipts.filter((r) => r.kind === "setup").length, 1, "applied once");
  assert.deepEqual(phone.messages, []);

  // The desktop paired later shows no question; an old wizard screen answering anyway changes nothing.
  const desktop = device(ws);
  assert.equal(asksSetup(desktop.view(), true), false);
  desktop.add(setupIntent("no", desktop.view()));
  desktop.flush();
  assert.deepEqual(desktop.messages, [LEARNING_COPY.answeredElsewhere]);
  assert.equal(ws.learningPolicy.view().on, true);

  const wren = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
  assert.equal(ws.learningPolicy.allows(wren), true, "a new owner agent learns by default after Yes");
});

test("leaving setup without an answer records skip: off until chosen, and no device asks again", (t) => {
  const ws = host(t);
  const phone = device(ws);
  phone.add(setupIntent("skip", phone.view()));
  phone.flush();
  const view = ws.learningPolicy.view();
  assert.deepEqual([view.consent.state, view.on, view.needsAnswer], ["skipped", false, false]);
  assert.equal(asksSetup(view, true), false);
  // Settings turns it on later.
  phone.add(switchIntent("learn", true, view));
  phone.flush();
  assert.equal(ws.learningPolicy.view().consent.state, "yes");
});

test("an upgrade keeps its switch and never asks", (t) => {
  const ws = host(t, { existing: true, selfImprovement: false });
  const view = ws.learningPolicy.view();
  assert.deepEqual([view.consent.state, view.on, asksSetup(view, true)], ["legacy", false, false]);
});

test("offline edits: a newer edit replaces an unsent one, and a switch another device changed meanwhile keeps the newer choice", (t) => {
  const ws = host(t);
  ws.learningPolicy.set({ requestId: newRequestId("setup"), expectedRevision: 0, setup: "yes" });
  const phone = device(ws);
  const desktop = device(ws);

  // Phone offline: Show updates on, then off again, then Learn off. Two intents wait, not three.
  const seen = phone.view();
  phone.add(switchIntent("showUpdates", true, seen));
  phone.add(switchIntent("showUpdates", false, seen));
  phone.add(switchIntent("learn", false, seen));
  assert.deepEqual(phone.queue.map((i) => i.key), ["showUpdates", "learn"]);

  // Meanwhile the desktop turns Show updates on. The phone's showUpdates edit was made against the old value: theirs stands.
  desktop.add(switchIntent("showUpdates", true, desktop.view()));
  desktop.flush();
  phone.flush();
  const view = ws.learningPolicy.view();
  assert.equal(view.showUpdates, true, "the other device's change to the same switch stays");
  // Learn off still applies after the revision moved on: nobody else touched that switch.
  assert.equal(view.on, false);
  assert.deepEqual(phone.messages, [LEARNING_COPY.changedElsewhere]);
});

test("request ids fit the host's rule and the history reads in plain words, newest first, with Undo only where safe", () => {
  for (const kind of ["setup-yes", "learn", "showUpdates"]) assert.match(newRequestId(kind), /^[\w.:-]{8,128}$/);
  for (const kind of ["setup-yes", "learn"]) assert.doesNotThrow(() => validateChange({ requestId: newRequestId(kind), expectedRevision: 0, learn: true }));
  const rows = historyRows([
    {
      id: "pip",
      name: "Pip",
      history: [
        { id: "c2", at: "2026-12-19T10:00:00.000Z", target: "USER.md", change: "- Use metric units.", why: "You corrected units twice", status: "watching", evidence: "2 corrections", before: { turns: 30, friction: 4, rate: 13.3 }, after: { turns: 31, friction: 0, rate: 0 }, reason: "the watched problem has not come back", usage: { input: 3400, output: 210, cost: 0.004 }, canUndo: true },
        { id: "c1", at: "2026-12-18T10:00:00.000Z", target: "memory", change: "Prefers Celsius", status: "reverted", byYou: true, canUndo: false },
      ],
      proposals: [{ id: "p1", at: "2026-12-19T11:00:00.000Z", title: "Share a units skill", body: "Other bots convert units too." }],
    },
  ]);
  assert.deepEqual(rows.map((r) => [r.title, r.status, r.undo ?? null]), [
    ["Share a units skill", "Suggestion kept quiet", null],
    ["Use metric units.", "Being checked", "c2"],
    ["Prefers Celsius", "Undone by you", null],
  ]);
  const details = Object.fromEntries(rows[1].details.map((d) => [d.label, d.value]));
  assert.equal(details.Changed, "What it knows about you");
  assert.equal(details.Usage, "3,610 tokens · $0.0040");
  assert.match(details.After, /0 problems in 31 turns/);
  assert.equal(targetLabel("skill:unit-check"), "Skill: unit-check");
});

test("learning calls go to the selected Settings computer and never fall back to this one", async () => {
  const { routeUnifiedCall } = await import("../desktop/unified-hosts.mjs");
  const change = { requestId: "pin-test-0001", expectedRevision: 0, learn: true };
  for (const name of ["learningPolicy", "setLearningPolicy"]) {
    const args = name === "setLearningPolicy" ? [change] : [];
    assert.deepEqual(routeUnifiedCall(name, args, { settingsHost: "B", availableHostIds: ["B"] }), { kind: "remote", hostId: "B", name, args });
    assert.equal(routeUnifiedCall(name, args, { settingsHost: "B", availableHostIds: [] }).kind, "unavailable", "an offline B is never answered by this computer");
    assert.deepEqual(routeUnifiedCall(name, args, { settingsHost: "local" }), { kind: "local", args });
  }
  // setPreferences already went to B; learning now goes with it.
  assert.equal(routeUnifiedCall("setPreferences", [{ selfImprovement: true }], { settingsHost: "B", availableHostIds: ["B"] }).hostId, "B");
});

test("a Unified bot's policy read and guarded write follow the bot, not the Settings computer", () => {
  for (const [id, host] of [["rh~B~pip", "B"], ["pip", "local"]]) {
    const change = { requestId: "one-tap", expectedRevision: 7, agent: { botId: id, on: false } };
    const args = [change, host];
    const options = { settingsHost: "C", availableHostIds: ["B", "C"] };
    checkLearningTarget(args, "C", true);
    const read = routeUnifiedCall("learningPolicy", [id], options);
    const save = routeUnifiedCall("setLearningPolicy", args, options);
    for (const route of [read, save]) assert.equal(route.hostId ?? route.kind, host);
    assert.deepEqual(read.args, []);
    assert.deepEqual(save.args, [{ ...change, agent: { botId: "pip", on: false } }]);
    assert.throws(() => checkLearningTarget([change, "C"], "C", true), /computer changed/);
    assert.throws(() => checkLearningTarget([{ ...change, learn: true }, host], "C", true), /separately/);
    if (host === "B") assert.equal(routeUnifiedCall("setLearningPolicy", args, { ...options, availableHostIds: ["C"] }).kind, "unavailable");
  }
});

test("each setup choice, made against the revision shown (also offline), applies on the current host; a competing answer is 'answered'", (t) => {
  for (const [answer, state, on] of [["yes", "yes", true], ["no", "no", false], ["skip", "skipped", false]]) {
    const ws = host(t);
    const phone = device(ws);
    const desktop = device(ws);
    // Both show the question at revision 0; another change moves the revision before either sends (offline).
    const shownPhone = phone.view();
    const shownDesk = desktop.view();
    ws.learningPolicy.set({ requestId: newRequestId("show"), expectedRevision: 0, showUpdates: true });
    phone.add(setupIntent(answer, shownPhone, "pip"));
    phone.flush();
    const view = ws.learningPolicy.view();
    assert.deepEqual([view.consent.state, view.on, view.needsAnswer], [state, on, false], answer);
    assert.deepEqual(phone.messages, [], answer + " applies from an older revision: consent did not move");
    desktop.add(setupIntent(answer === "yes" ? "no" : "yes", shownDesk));
    desktop.flush();
    assert.deepEqual(desktop.messages, [LEARNING_COPY.answeredElsewhere]);
    assert.equal(ws.learningPolicy.view().consent.state, state, "the first answer stands");
  }
});

test("a stale Yes never overrides a newer No: queued offline, or retried after its reply was lost and long forgotten", (t) => {
  // 1. Skip at r1; the phone queues Learn on offline; another device says No at r2. The phone's Yes stays refused.
  const ws = host(t);
  const phone = device(ws);
  const desktop = device(ws);
  phone.add(setupIntent("skip", phone.view()));
  phone.flush();
  const offline = phone.view();
  phone.add(switchIntent("learn", true, offline));
  desktop.add(switchIntent("learn", false, desktop.view()));
  desktop.flush();
  assert.equal(ws.learningPolicy.view().consent.state, "no");
  phone.flush();
  assert.equal(ws.learningPolicy.view().consent.state, "no", "the newer No stands");
  assert.deepEqual(phone.messages, [LEARNING_COPY.changedElsewhere]);
  assert.equal(phone.queue.length, 0, "never resent");

  // 2. Yes applied but its reply was lost; No later; 205 changes and a restart; the old Yes is sent again as is.
  const dir = join(tempDir(t), "data2");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: starterBots, chats: [], runs: [], settings: { autoSummarize: 0 } }));
  let ws2 = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  const yes = switchIntent("learn", true, ws2.learningPolicy.view());
  ws2.learningPolicy.set(yes.change); // applied; the device never heard back
  ws2.learningPolicy.set({ requestId: newRequestId("learn"), expectedRevision: ws2.learningPolicy.view().revision, learn: false });
  for (let i = 0; i < 205; i++) ws2.learningPolicy.set({ requestId: "t" + i, expectedRevision: ws2.learningPolicy.view().revision, showUpdates: i % 2 === 0 });
  ws2.close();
  ws2 = new Workspace(dir, fakeClient().client, () => {}, { learningPolicy: { enabled: true } });
  t.after(() => ws2.close());
  const again = device(ws2);
  again.add(yes);
  again.flush();
  assert.equal(ws2.learningPolicy.view().consent.state, "no", "the old Yes is refused, not rebased");
  assert.deepEqual(again.messages, [LEARNING_COPY.changedElsewhere]);
});

test("a later local reversal of this device's own in-flight write lands, tied to that write; another device's change still wins", (t) => {
  const consent = (ws) => ws.learningPolicy.view().consent.state;
  const run = ({ start, foreign }) => {
    const ws = host(t);
    const phone = device(ws);
    phone.add(setupIntent(start, phone.view()));
    phone.flush();
    const shown = phone.view();
    // On at r1; the computer commits it, its answer is held back; the person turns it off on the same phone.
    phone.add(switchIntent("learn", true, shown));
    const release = phone.sendHeld();
    phone.add(switchIntent("learn", false, shown));
    assert.equal(phone.queue.at(-1).after, phone.queue[0].requestId, "the Off waits for the On's answer");
    assert.equal(phone.queue.at(-1).change.expectedRevision, shown.revision);
    foreign?.(ws);
    release();
    phone.flush();
    return { ws, phone };
  };
  // A changing predecessor (No, then On applied at r2), and a no-op one (Yes, On already so): the Off applies.
  for (const start of ["no", "yes"]) {
    const { ws, phone } = run({ start });
    assert.equal(consent(ws), "no", start);
    assert.deepEqual(phone.messages, [], start + ": nothing changed elsewhere");
  }
  // Another device's unrelated change meanwhile: still applies.
  for (const start of ["no", "yes"]) {
    const { ws } = run({ start, foreign: (w) => w.learningPolicy.set({ requestId: newRequestId("desk"), expectedRevision: w.learningPolicy.view().revision, showUpdates: true }) });
    assert.equal(consent(ws), "no", start + " with an unrelated change");
  }
  // Another device changed Learn as you go after this phone's write: its newer choice stands.
  for (const start of ["no", "yes"]) {
    const { ws, phone } = run({
      start,
      foreign: (w) => {
        w.learningPolicy.set({ requestId: newRequestId("desk"), expectedRevision: w.learningPolicy.view().revision, learn: false });
        w.learningPolicy.set({ requestId: newRequestId("desk"), expectedRevision: w.learningPolicy.view().revision, learn: true });
      },
    });
    assert.equal(consent(ws), "yes", start + ": the other device's later On stands");
    assert.deepEqual(phone.messages, [LEARNING_COPY.changedElsewhere]);
  }
});

test("a follower is never released by a refused predecessor, and the offline Yes and lost-reply cases stay refused", (t) => {
  const ws = host(t);
  const phone = device(ws);
  const desk = device(ws);
  phone.add(setupIntent("skip", phone.view()));
  phone.flush();
  const shown = phone.view();
  // The phone's On (sent) and its later Off both wait; meanwhile the desktop says No.
  phone.add(switchIntent("learn", true, shown));
  const release = phone.sendHeld();
  desk.add(switchIntent("learn", false, desk.view()));
  desk.flush();
  phone.add(switchIntent("learn", false, shown));
  release();
  phone.flush();
  assert.equal(ws.learningPolicy.view().consent.state, "no");
  // A predecessor that conflicted releases nothing to a newer revision.
  const kept = afterAnswer([{ key: "learn", requestId: "a", change: { requestId: "a", expectedRevision: 1, learn: true }, at: 0, sent: true }, { key: "learn", requestId: "b", after: "a", change: { requestId: "b", expectedRevision: 1, learn: false }, at: 0 }], { requestId: "a" }, { applied: false, reason: "conflict", revision: 4, view: { v: 1, available: false } });
  assert.deepEqual(kept.map((i) => [i.requestId, i.change.expectedRevision, i.after]), [["b", 1, undefined]]);
});

const setNow = (ws, change) => ws.learningPolicy.set({ expectedRevision: ws.learningPolicy.view().revision, ...change });

test("an offline opt-in made while learning was off never lands after another device turned it on and off again", (t) => {
  // Review 2 repro: setup No at r1; the phone, offline, queues Learn on while it shows off; elsewhere On (r2), Off (r3).
  const ws = host(t);
  const phone = device(ws);
  setNow(ws, { requestId: newRequestId("setup"), setup: "no" });
  const shown = phone.view();
  assert.deepEqual([shown.revision, shown.on], [1, false], "the phone shows learning off");
  phone.add(switchIntent("learn", true, shown));
  setNow(ws, { requestId: newRequestId("on"), learn: true });
  setNow(ws, { requestId: newRequestId("off"), learn: false });
  const sent = [];
  const real = ws.learningPolicy.set.bind(ws.learningPolicy);
  ws.learningPolicy.set = (change) => {
    const result = real(change);
    sent.push([change.learn, change.expectedRevision, result.applied || result.reason]);
    return result;
  };
  phone.flush();
  assert.deepEqual(sent, [[true, 1, "conflict"]], "sent once as made, never re-minted on a newer revision");
  assert.equal(ws.learningPolicy.view().on, false, "learning stays off");
  assert.deepEqual(phone.messages, [LEARNING_COPY.changedElsewhere]);
  assert.equal(phone.queue.length, 0);
});

test("a conflict reply never follows Settings to another computer", async (t) => {
  const A = host(t);
  const B = host(t);
  for (const ws of [A, B]) {
    setNow(ws, { requestId: newRequestId("setup"), setup: "no" });
    setNow(ws, { requestId: newRequestId("upd"), showUpdates: true });
    assert.equal(ws.learningPolicy.view().revision, 2);
  }
  const calls = { A: [], B: [] };
  let settingsHost = "local"; // A is this computer
  let hold;
  // desktop/main.mjs: the host guard, then routeUnifiedCall to A (local) or B (remote).
  const ipc = async (change, expected) => {
    const args = [change, expected];
    checkLearningTarget(args, settingsHost);
    const route = routeUnifiedCall("setLearningPolicy", args, { settingsHost, availableHostIds: ["B"] });
    const [name, ws] = route.kind === "local" ? ["A", A] : ["B", B];
    const result = ws.learningPolicy.set(route.args[0]);
    calls[name].push(result.applied ? "applied" : result.reason);
    if (name === "A" && hold) await hold;
    return result;
  };
  // Made on A at revision 1, learning seen off; another device said No at r1 too, so it conflicts.
  setNow(A, { requestId: newRequestId("on"), learn: true });
  setNow(A, { requestId: newRequestId("off"), learn: false });
  const intent = switchIntent("learn", true, { v: 1, available: true, revision: 1, consent: { state: "no" }, needsAnswer: false, on: false, showUpdates: false });
  let release;
  hold = new Promise((r) => (release = r));
  let mounted = true;
  const sending = sendIntent(intent, (change) => ipc(change, "local"), () => mounted);
  await new Promise((r) => setImmediate(r));
  settingsHost = "B";
  mounted = false;
  release();
  assert.deepEqual(await sending, { status: "cancelled" });
  // The intent itself, sent again by a sender that missed the move, is refused by the host guard.
  await assert.rejects(sendIntent(intent, (change) => ipc(change, "local"), () => true), /selected computer changed/);
  assert.deepEqual(calls, { A: ["conflict"], B: [] });
  assert.deepEqual([A.learningPolicy.view().on, B.learningPolicy.view().on], [false, false]);
});

test("showUpdates changed on another device never blocks or reverses this device's Learn change", (t) => {
  const ws = host(t);
  setNow(ws, { requestId: newRequestId("setup"), setup: "no" });
  const phone = device(ws);
  phone.add(switchIntent("learn", true, phone.view()));
  for (let i = 0; i < 3; i++) setNow(ws, { requestId: newRequestId("upd"), showUpdates: i % 2 === 0 });
  phone.flush();
  const view = ws.learningPolicy.view();
  assert.deepEqual([view.on, view.showUpdates], [true, true]);
  assert.equal(phone.queue.length, 0);
});
