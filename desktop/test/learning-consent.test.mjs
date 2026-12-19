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
        const intent = queue[0];
        const result = ws.learningPolicy.set(intent.change);
        if (lose) {
          lose = false;
          continue; // the reply never arrived: the intent stays queued and goes again
        }
        const next = settle(intent, result);
        if (next.done) {
          queue = queue.slice(1);
          if (next.message) messages.push(next.message);
        } else queue = [next.resend, ...queue.slice(1)];
      }
    },
  };
}

test("phone-only setup asks once; a second device never repeats it; Yes is the default for future owner agents", (t) => {
  const ws = host(t);
  const phone = device(ws);
  assert.equal(asksSetup(phone.view(), true), true);
  assert.equal(asksSetup(phone.view(), false), false, "a member is never asked");
  phone.add(setupIntent("yes", "pip"));
  phone.flush({ lose: true }); // interrupted: the reply was lost, the same request id goes again
  assert.equal(ws.learningPolicy.view().consent.state, "yes");
  assert.equal(ws.learningPolicy.record.receipts.filter((r) => r.kind === "setup").length, 1, "applied once");
  assert.deepEqual(phone.messages, []);

  // The desktop paired later shows no question; an old wizard screen answering anyway changes nothing.
  const desktop = device(ws);
  assert.equal(asksSetup(desktop.view(), true), false);
  desktop.add(setupIntent("no"));
  desktop.flush();
  assert.deepEqual(desktop.messages, [LEARNING_COPY.answeredElsewhere]);
  assert.equal(ws.learningPolicy.view().on, true);

  const wren = ws.addBot({ name: "Wren", role: "Helper", instructions: "Help." });
  assert.equal(ws.learningPolicy.allows(wren), true, "a new owner agent learns by default after Yes");
});

test("leaving setup without an answer records skip: off until chosen, and no device asks again", (t) => {
  const ws = host(t);
  const phone = device(ws);
  phone.add(setupIntent("skip"));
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
  ws.learningPolicy.set({ requestId: newRequestId("setup"), setup: "yes" });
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
  const change = { requestId: "pin-test-0001", learn: true };
  for (const name of ["learningPolicy", "setLearningPolicy"]) {
    const args = name === "setLearningPolicy" ? [change] : [];
    assert.deepEqual(routeUnifiedCall(name, args, { settingsHost: "B", availableHostIds: ["B"] }), { kind: "remote", hostId: "B", name, args });
    assert.equal(routeUnifiedCall(name, args, { settingsHost: "B", availableHostIds: [] }).kind, "unavailable", "an offline B is never answered by this computer");
    assert.deepEqual(routeUnifiedCall(name, args, { settingsHost: "local" }), { kind: "local", args });
  }
  // setPreferences already went to B; learning now goes with it.
  assert.equal(routeUnifiedCall("setPreferences", [{ selfImprovement: true }], { settingsHost: "B", availableHostIds: ["B"] }).hostId, "B");
});
