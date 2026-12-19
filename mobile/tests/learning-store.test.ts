// The phone's learning store (src/state/learning.ts) with its real logic and the dev mock as each computer:
// opt-outs queued while an earlier write is in flight are kept and sent, two computers never share a view, queue or
// answer, a member or a stale reply never lands, an unreadable keychain is never overwritten, and the setup step
// shows the computer's actual decision. Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { MockBackend } from "../link-host/mock-backend.mjs";
import * as shared from "../../desktop/src/shared/learningConsent";

type Host = { backend: MockBackend; link: "online" | "offline"; synced: boolean; member: boolean; caps: string[]; hold: null | { release: () => void; promise: Promise<void> }; calls: unknown[][]; settings?: Record<string, unknown> };
const hold = () => {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { release, promise };
};

function world({ keychainFails = false } = {}) {
  const hosts: Record<string, Host> = {};
  const add = (id: string, over: Partial<Host> = {}) => (hosts[id] = { backend: new MockBackend(), link: "online", synced: true, member: false, caps: [shared.LEARNING_POLICY_CAP], hold: null, calls: [], ...over });
  const keychain = new Map<string, string>();
  const keychainState = { readFails: keychainFails, writes: 0 };
  const resets = new Set<() => void>();
  const app = create(() => ({ tick: 0, pairing: { serverId: "A" }, unified: true, synced: true }));
  class LinkError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  const store = phoneModule("../src/state/learning", {
    "@/link/client": { LinkError },
    "@/state/link": {
      hostView: (id: string) => {
        const h = hosts[id];
        // The settings part as the computer sends it (the dev mock's own state), so its learning marker is real.
        return h ? { link: h.link, parts: { meta: { you: { kind: h.member ? "member" : "owner" }, capabilities: h.caps }, settings: h.settings ?? h.backend.state.settings ?? {} } } : { link: null, parts: {} };
      },
      pooledEntries: () => Object.entries(hosts).map(([id, h]) => ({ pairing: { serverId: id }, link: h.link, synced: h.synced, parts: {} })),
      callHost: async (id: string, method: string, ...args: unknown[]) => {
        const h = hosts[id];
        if (!h || h.link !== "online") throw new LinkError("offline", "That computer is not connected.");
        h.calls.push([method, ...args]);
        const result = await h.backend.call(method, args);
        if (h.hold) await h.hold.promise;
        return JSON.parse(JSON.stringify(result));
      },
    },
    "@/state/keep": {
      readKept: async (key: string) => {
        if (keychainState.readFails) throw new Error("keychain locked");
        return keychain.get(key) ?? null;
      },
      keep: async (key: string, value: string) => void (keychainState.writes++, keychain.set(key, value)),
      forget: async (key: string) => void keychain.delete(key),
    },
    "@/state/store": { onComputerChange: (f: () => void) => void resets.add(f), useApp: app },
    "../../../desktop/src/shared/learningConsent": shared,
  });
  const nudge = () => app.setState((s) => ({ tick: s.tick + 1 }));
  return { store, hosts, add, keychain, keychainState, nudge };
}
const policy = (h: Host) => h.backend.call("learningPolicy", []) as Promise<{ consent: { state: string }; on: boolean; showUpdates: boolean; revision: number }>;
const settleAll = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

test("an opt-out queued while an earlier write is in flight is kept, sent after it, and saved until applied", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  assert.equal((await policy(A)).on, true);
  A.hold = hold();
  const first = w.store.changeLearning("A", "learn", true);
  await settleAll();
  // While learn=true waits for its reply, the person turns learning off and updates on.
  const second = w.store.changeLearning("A", "learn", false);
  const third = w.store.changeLearning("A", "showUpdates", true);
  await settleAll();
  assert.ok([...w.keychain.values()].some((v) => v.includes('"learn":false')), "the opt-out is in the keychain before it is sent");
  A.hold.release();
  A.hold = null;
  await Promise.all([first, second, third]);
  await settleAll();
  const after = await policy(A);
  assert.deepEqual([after.on, after.showUpdates], [false, true], "both later edits applied");
  assert.equal(w.store.hostLearning("A").queue.length, 0);
  assert.equal(w.keychain.size, 0);
});

test("two computers: each keeps its own view, queue and answer; a member computer gets nothing", async () => {
  const w = world();
  const A = w.add("A");
  const B = w.add("B");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "no");
  // B showed the question, then went offline: the answer waits for B, made against what B showed, and is never sent to A.
  await w.store.loadLearning("B");
  B.link = "offline";
  await w.store.answerSetup("B", "yes");
  assert.equal(w.store.hostLearning("B").queue[0].change.expectedRevision, 0);
  assert.equal(A.calls.filter((c) => c[0] === "setLearningPolicy").length, 1);
  assert.equal((await policy(A)).consent.state, "no");
  assert.equal(w.store.hostLearning("B").queue.length, 1);
  B.link = "online";
  w.nudge();
  await settleAll();
  assert.equal((await policy(B)).consent.state, "yes");
  assert.equal(w.store.hostLearning("A").view.consent.state, "no", "A's view never shows B's answer");
  assert.equal(w.store.hostLearning("B").view.consent.state, "yes");
  // A computer where this person is a member: never read, never sent, and what showed is cleared.
  const C = w.add("C", { member: true });
  await w.store.loadLearning("C");
  assert.equal(C.calls.length, 0);
  // B turns into a member computer: its learning state is dropped.
  B.member = true;
  w.nudge();
  assert.equal(w.store.hostLearning("B").view, null);
});

test("a reply that lands after the computer was forgotten never updates it", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  A.hold = hold();
  const pending = w.store.answerSetup("A", "yes");
  await settleAll();
  A.member = true; // role change while the write is in flight
  w.nudge();
  A.member = false;
  A.hold.release();
  A.hold = null;
  await pending;
  await settleAll();
  assert.equal(w.store.hostLearning("A").setup, undefined, "the old reply did not land on the fresh state");
});

test("an unreadable keychain is never taken as empty, and edits are not called saved", async () => {
  const w = world({ keychainFails: true });
  w.keychain.set("botkins.learning.intents.v2.B", JSON.stringify([{ key: "learn", requestId: "kept-b-1", change: { requestId: "kept-b-1", learn: false } }]));
  w.add("A", { link: "offline" });
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  assert.equal(w.store.hostLearning("A").durable, false);
  assert.equal(w.keychainState.writes, 0, "nothing written over what couldn't be read");
  assert.ok(w.keychain.has("botkins.learning.intents.v2.B"), "another computer's saved edit stays");
});

test("the setup step shows the computer's decision, not the tap, and only it can skip that computer", async () => {
  const w = world();
  const A = w.add("A");
  // Another device answered No already.
  await A.backend.call("setLearningPolicy", [{ requestId: "other-device-0001", expectedRevision: 0, setup: "no" }]);
  const ui = {
    Button: (p: Record<string, unknown>) => el("Button", p),
    Group: (p: { children?: unknown }) => el("Group", null, p.children as never),
    T: (p: { children?: unknown }) => el("T", null, p.children as never),
    space: { sm: 8, md: 12 },
  };
  const q = phoneModule("../src/features/firstRun/LearningQuestion", {
    "react-native": { View: (p: { children?: unknown }) => el("View", null, p.children as never) },
    "@/state/learning": w.store,
    "@/state/store": { useApp: (pick: (s: unknown) => unknown) => pick({}) },
    "@/ui": ui,
    "../../../../desktop/src/shared/learningConsent": shared,
  });
  // The phone read before the other answer: it still asks.
  w.store.useLearning.setState({ hosts: { A: { ...w.store.hostLearning("A"), view: { v: 1, available: true, revision: 1, consent: { state: "unset" }, needsAnswer: true, on: false, showUpdates: false } } } });
  const v = await mount(el(q.LearningQuestion, { host: "A" }));
  await act(async () => settleAll());
  // Owes nothing to B, which this step never asked.
  assert.equal(q.owesAnswer("B"), false);
  w.store.useLearning.setState((s: { hosts: Record<string, unknown> }) => ({ hosts: { ...s.hosts, A: { ...w.store.hostLearning("A"), view: { v: 1, available: true, revision: 1, consent: { state: "unset" }, needsAnswer: true, on: false, showUpdates: false } } } }));
  await act(async () => settleAll());
  const yes = v.root.root.findAll((n) => (n.type as unknown) === "Button")[0];
  await act(async () => { await yes.props.onPress(); await settleAll(); });
  const texts = v.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => String(n.props.children));
  assert.ok(texts.some((t) => t.includes(shared.LEARNING_COPY.answeredElsewhere) && t.includes(shared.LEARNING_COPY.answeredNo)), texts.join(" | "));
  assert.ok(!texts.includes(shared.LEARNING_COPY.answeredYes));
  assert.equal((await policy(A)).consent.state, "no", "no override");
  await v.unmount();
});

test("two open phones: Skip on one clears the other's question through the marker, without losing its queued edit", async () => {
  const shared1 = new MockBackend();
  const one = world();
  const two = world();
  const A1 = one.add("A", { backend: shared1 });
  const A2 = two.add("A", { backend: shared1 });
  await one.store.loadLearning("A");
  await two.store.loadLearning("A");
  assert.equal(shared.asksSetup(one.store.hostLearning("A").view, true), true);
  // Phone one has an unsent edit waiting for a computer B that showed the question and then went offline.
  const B1 = one.add("B");
  await one.store.loadLearning("B");
  B1.link = "offline";
  await one.store.answerSetup("B", "yes");
  // Phone two skips on A. The computer's settings part carries the new marker to phone one.
  await two.store.answerSetup("A", "skip");
  // No marker is set by hand: phone one reads the computer's own settings part, which the Skip moved.
  assert.equal(A1.backend.state.settings.learningRevision, (await policy(A2)).revision);
  one.nudge();
  await settleAll();
  const view = one.store.hostLearning("A").view;
  assert.deepEqual([view.consent.state, shared.asksSetup(view, true)], ["skipped", false], "the prompt is gone");
  assert.equal(A1.calls.filter((c) => c[0] === "setLearningPolicy").length, 0, "no repeat, no override");
  assert.equal(one.store.hostLearning("B").queue.length, 1, "the other computer's waiting edit stays");
  // A marker that doesn't move reads nothing again.
  const reads = A1.calls.length;
  one.nudge();
  await settleAll();
  assert.equal(A1.calls.length, reads);
});

test("the question uses the approved words, only for the owner, only while unanswered", async () => {
  const ui = {
    Button: (p: Record<string, unknown>) => el("Button", p),
    Group: (p: { children?: unknown }) => el("Group", null, p.children as never),
    T: (p: { children?: unknown }) => el("T", null, p.children as never),
    space: { sm: 8, md: 12 },
  };
  const render = async (w: ReturnType<typeof world>, host: string) => {
    const q = phoneModule("../src/features/firstRun/LearningQuestion", {
      "react-native": { View: (p: { children?: unknown }) => el("View", null, p.children as never) },
      "@/state/learning": w.store,
      "@/state/store": { useApp: (pick: (s: unknown) => unknown) => pick({}) },
      "@/ui": ui,
      "../../../../desktop/src/shared/learningConsent": shared,
    });
    const v = await mount(el(q.LearningQuestion, { host }));
    await act(async () => settleAll());
    return { v, q };
  };
  const w = world();
  w.add("A");
  w.add("M", { member: true });
  w.add("O", { caps: [] });
  const { v, q } = await render(w, "A");
  const texts = v.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => n.props.children);
  assert.ok(texts.includes(shared.LEARNING_COPY.question) && texts.includes(shared.LEARNING_COPY.body));
  const buttons = v.root.root.findAll((n) => (n.type as unknown) === "Button");
  assert.deepEqual(buttons.map((b) => b.props.title), ["Yes, learn as we go", "Not now"]);
  assert.equal(buttons[1].props.accessibilityLabel, shared.LEARNING_COPY.noLabel);
  assert.equal(q.owesAnswer("A"), true, "shown here, so leaving may skip it");
  await v.unmount();
  for (const host of ["M", "O"]) {
    const other = await render(w, host);
    assert.equal(other.v.root.toJSON(), null, host);
    assert.equal(other.q.owesAnswer(host), false);
    await other.v.unmount();
  }
});

test("the phone's real store never turns an old Yes into a newer decision: a conflict is final, nothing is resent", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "skip");
  // The phone goes offline and queues Learn on; meanwhile another device says No.
  A.link = "offline";
  await w.store.changeLearning("A", "learn", true);
  await A.backend.call("setLearningPolicy", [{ requestId: "desk-no-0001", expectedRevision: (await policy(A)).revision, learn: false }]);
  A.link = "online";
  w.nudge();
  await w.store.flushLearning("A");
  await settleAll();
  assert.equal((await policy(A)).consent.state, "no", "the newer No stands");
  assert.equal(A.calls.filter((c) => c[0] === "setLearningPolicy").length, 2, "skip and one refused Yes, no resend");
  assert.equal(w.store.hostLearning("A").queue.length, 0);
});
