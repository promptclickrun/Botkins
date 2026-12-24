// The phone's learning store (src/state/learning.ts) with its real logic, a keychain that survives a restart, and the
// dev mock as each computer (every write with its revision, P0 contract). Review repros: a cold restart sends an
// offline opt-out with no screen open, an old kept opt-in never beats a newer opt-out after the keychain reads again,
// a storage failure or repeated conflicts hold an opt-out instead of dropping it, a computer switch mid-send never
// strands what waits, and a failed keychain write never loses an edit. Also: two computers never share anything, a
// member computer gets nothing, and the setup step shows the computer's decision. Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import { MockBackend } from "../link-host/mock-backend.mjs";
import * as shared from "../../desktop/src/shared/learningConsent";
import { scopeId } from "../src/state/unified";

type Host = { backend: MockBackend; link: "online" | "offline"; synced: boolean; member: boolean; caps: string[]; hold: null | { release: () => void; fail?: (error: Error) => void; promise: Promise<void> }; calls: unknown[][]; before?: (method: string, args: unknown[]) => Promise<void> | void; after?: (method: string) => void; settings?: Record<string, unknown>; held?: boolean };
const PAUSED = "Learning is paused: this computer's learning record is damaged. Restore learning/policy.json from a backup. Nothing was changed.";
const hold = () => {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<void>((r, j) => ((release = r), (fail = j)));
  promise.catch(() => {});
  return { release, fail, promise };
};

/** One phone. Pass the same keychain and hosts to model the app relaunching. `pooled: false` is primary-only mode. */
function world({ keychain = new Map<string, string>(), hosts = {} as Record<string, Host>, pooled = true, primary = "A" } = {}) {
  const add = (id: string, over: Partial<Host> = {}) => (hosts[id] = { backend: new MockBackend(), link: "online", synced: true, member: false, caps: [shared.LEARNING_POLICY_CAP], hold: null, calls: [], ...over });
  const keychainState = { readFails: false, writeFails: false, writes: 0 };
  const errors: string[] = [];
  const resets = new Set<() => void>();
  const app = create(() => ({ tick: 0, pairing: { serverId: primary }, unified: pooled, synced: true }));
  class LinkError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  const modules = {
    "@/link/client": { LinkError },
    "@/state/link": {
      hostView: (id: string) => {
        const h = hosts[id];
        // The settings part as the computer sends it (the dev mock's own state), so its learning marker is real.
        return h ? { link: h.link, parts: { meta: { you: { kind: h.member ? "member" : "owner" }, capabilities: h.caps }, settings: h.settings ?? h.backend.state.settings ?? {} } } : { link: null, parts: {} };
      },
      pooledEntries: () => (pooled ? Object.entries(hosts).map(([id, h]) => ({ pairing: { serverId: id }, link: h.link, synced: h.synced, parts: {} })) : []),
      callHost: async (id: string, method: string, ...args: unknown[]) => {
        const h = hosts[id];
        if (!h || h.link !== "online") throw new LinkError("offline", "That computer is not connected.");
        if (h.before) await h.before(method, args);
        h.calls.push([method, ...args]);
        // Held for recovery, as desktop/learning-policy.mjs answers: no view, and every write refused.
        if (h.held && method === "learningPolicy") return { v: 1, available: false, recovery: { reason: "malformed", at: "2026-12-19T00:00:00.000Z", message: PAUSED } };
        if (h.held && method === "setLearningPolicy") throw new LinkError("remote", PAUSED);
        const result = await h.backend.call(method, args);
        // The computer committed; its answer can still be lost on the way back.
        if (h.after) h.after(method);
        if (h.hold) await h.hold.promise;
        return JSON.parse(JSON.stringify(result));
      },
    },
    "@/state/keep": {
      readKept: async (key: string) => {
        if (keychainState.readFails) throw new Error("keychain locked");
        return keychain.get(key) ?? null;
      },
      keep: async (key: string, value: string) => {
        if (keychainState.writeFails) throw new Error("keychain full");
        keychainState.writes++;
        keychain.set(key, value);
      },
      forget: async (key: string) => void keychain.delete(key),
    },
    "@/state/store": {
      onComputerChange: (f: () => void) => void resets.add(f), useApp: app,
      showToast: (text: string, tone: string) => { if (tone === "error") errors.push(text); },
    },
    "../../../desktop/src/shared/learningConsent": shared,
  };
  const store = phoneModule("../src/state/learning", modules);
  const nudge = () => app.setState((s) => ({ tick: s.tick + 1 }));
  const switchComputer = () => resets.forEach((f) => f());
  // In primary-only mode the phone's own sync flag is the one that counts.
  const setSynced = (value: boolean) => app.setState({ synced: value });
  return { store, hosts, add, keychain, keychainState, nudge, switchComputer, setSynced, app, modules, errors };
}
const policy = (h: Host) => h.backend.call("learningPolicy", []) as Promise<Extract<shared.PolicyView, { available: true }>>;
const write = async (h: Host, change: Record<string, unknown>) => h.backend.call("setLearningPolicy", [{ requestId: "other-" + Math.random().toString(36).slice(2, 10), expectedRevision: (await policy(h)).revision, ...change }]);
const settleAll = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };
const sends = (h: Host) => h.calls.filter((c) => c[0] === "setLearningPolicy").length;

test("Learn from chats targets the bot's computer, follows desktop edits and shows refusals without a legacy write", async (t) => {
  const w = world();
  const A = w.add("A");
  const B = w.add("B", { caps: [shared.LEARNING_POLICY_CAP, "self-improvement-v1"] });
  const [bot, other] = B.backend.state.bots;
  await write(B, { setup: "yes" });
  await w.store.loadLearning("B");
  const selected = { ...bot, id: scopeId("B", bot.id) };
  const screen = phoneModule("../src/features/bots/BotLearning", {
    "@/features/chat/navigate": {}, "@/features/settings/Chat": { ChoiceMenu: "ChoiceMenu" },
    ...w.modules, "@/state/learning": w.store,
    "@/state/link": { ...w.modules["@/state/link"], attempt: (work: Promise<unknown>) => work },
    "@/state/hooks": { useBot: () => selected, useHostCapability: (cap: string, id: string) => id === "B" && B.caps.includes(cap), useHostMember: () => false, usePart: () => [] },
    "expo-router": { useLocalSearchParams: () => ({ id: selected.id }) },
    "react-native": { View: "View" },
    "@/ui": { Page: "Page", Loading: "Loading", More: "More", Group: "Group", Row: "Row", T: "T", space: {} },
  });
  const page = await mount(el(screen.default));
  t.after(page.unmount);
  const row = () => page.root.root.findByProps({ title: "Learn from chats" });
  const flip = (on: boolean) => act(async () => { row().props.onToggle(on); await settleAll(); });
  assert.equal(row().props.toggled, true);
  await flip(false);
  const changes = () => B.calls.filter(([method]) => method === "setLearningPolicy").map(([, change]) => change as shared.PolicyChange);
  assert.equal(B.calls.some(([method]) => method === "setBotLearning"), false);
  assert.ok(changes()[0]?.requestId);
  assert.deepEqual(changes()[0], { requestId: changes()[0].requestId, expectedRevision: 1, agent: { botId: bot.id, on: false } });
  assert.equal(row().props.toggled, false);
  assert.equal((await B.backend.call("learningPolicy", [])).agents.find((a: { id: string }) => a.id === other.id).on, true);
  await flip(true);
  assert.equal(row().props.toggled, true);
  assert.notEqual(changes()[0].requestId, changes()[1].requestId);
  await act(async () => { await write(B, { agent: { botId: bot.id, on: false } }); w.nudge(); await settleAll(); });
  assert.equal(row().props.toggled, false, "the open screen follows the desktop");
  B.before = (method) => { if (method === "setLearningPolicy") throw new Error("Could not save the policy"); };
  await flip(true);
  assert.match(JSON.stringify(page.root.toJSON()), /Could not save the policy/);
  const pending = w.store.hostLearning("B").queue[0];
  B.before = undefined;
  await act(async () => { page.root.root.findByProps({ title: "Try again" }).props.onPress(); await settleAll(); });
  assert.deepEqual(changes().at(-1), pending.change, "retry preserves the original intent and revision");
  assert.equal((await policy(B)).agents.find((a: { id: string }) => a.id === bot.id).on, true);
  assert.equal(sends(A), 0);
});

test("a deleted bot's undelivered edit cannot block another bot and the computer opting out after restart", async () => {
  const w = world();
  const A = w.add("A");
  await write(A, { setup: "yes" });
  await w.store.loadLearning("A");
  const { revision, agents: [removed, other] } = await policy(A);
  A.before = (method) => { if (method === "setLearningPolicy") throw new Error("Lost connection"); };
  await w.store.changeAgentLearning("A", removed.id, false, revision);
  const first = w.store.hostLearning("A").queue[0];
  assert.equal(w.store.hostLearning("A").held, "Lost connection");
  assert.deepEqual(w.errors, []);

  A.link = "offline";
  await A.backend.call("deleteBot", [removed.id]);
  await w.store.changeAgentLearning("A", removed.id, true, revision);
  await w.store.changeAgentLearning("A", other.id, false, revision);
  await w.store.changeLearning("A", "learn", false);
  const later = w.store.hostLearning("A").queue.slice(2).map((i: shared.Intent) => i.change);
  assert.equal(later.length, 2);
  await write(A, { showUpdates: true }); // another field moved; the two original revisions still apply
  A.calls.length = 0;
  A.link = "online";
  A.before = undefined;
  const restarted = world({ keychain: w.keychain, hosts: w.hosts });
  await settleAll();
  const saved = await policy(A);
  assert.deepEqual([saved.agents.find(a => a.id === other.id)?.on, saved.on, saved.showUpdates], [false, false, true]);
  assert.deepEqual(flips(A), [first.change, ...later], "retire the deleted bot's follower, preserve unrelated requests exactly");
  assert.equal(restarted.errors.length, 1);
  assert.match(restarted.errors[0], /bot.*learning|learning.*bot/i);
  assert.equal(restarted.store.hostLearning("A").held, null);
  assert.deepEqual(restarted.store.hostLearning("A").queue, []);
  assert.equal(w.keychain.size, 0);
  A.calls.length = 0;
  world({ keychain: w.keychain, hosts: w.hosts });
  await settleAll();
  assert.equal(sends(A), 0, "the rejected edits stay gone");
});

test("an ineligible bot requires a fresh owner answer, not the cached roster or a failed verification read", async () => {
  const w = world();
  const A = w.add("A");
  await write(A, { setup: "yes" });
  await w.store.loadLearning("A");
  const bot = A.backend.state.bots[0];
  const { revision } = await policy(A);
  bot.createdBy = "member";
  let attempted = false;
  A.before = (method) => {
    if (method === "setLearningPolicy") attempted = true;
    if (method === "learningPolicy" && attempted) throw new Error("Cannot verify the change");
  };
  await w.store.loadLearning("A"); // even a cached view with no such bot is not proof after a refused write
  await w.store.changeAgentLearning("A", bot.id, false, revision);
  const pending = w.store.hostLearning("A").queue[0];
  assert.ok(pending?.sent);
  assert.ok(w.store.hostLearning("A").held);
  assert.deepEqual(w.errors, []);
  A.before = undefined;
  A.held = true;
  await w.store.retryLearning("A");
  assert.equal(w.store.hostLearning("A").held, PAUSED);
  assert.deepEqual(w.store.hostLearning("A").queue, [pending]);
  A.held = false;
  await w.store.retryLearning("A");
  assert.deepEqual(flips(A), [pending.change, pending.change]);
  assert.equal(w.errors.length, 1);
  assert.deepEqual(w.store.hostLearning("A").queue, []);
  assert.equal(w.keychain.size, 0);
});

test("an opt-out queued while an earlier write is in flight is kept, sent after it, and saved until applied", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  assert.equal((await policy(A)).on, true);
  A.hold = hold();
  const first = w.store.changeLearning("A", "learn", true);
  await settleAll();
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

for (const pooled of [true, false]) {
  test(`cold restart (${pooled ? "pooled" : "primary only"}): an offline opt-out is sent once after sync, with no screen open`, async () => {
    const hosts = {} as Record<string, Host>;
    const keychain = new Map<string, string>();
    const before = world({ keychain, hosts, pooled });
    const A = before.add("A");
    await before.store.loadLearning("A");
    await before.store.answerSetup("A", "yes");
    A.link = "offline";
    before.nudge();
    await before.store.changeLearning("A", "learn", false);
    assert.ok([...keychain.values()].some((v) => v.includes('"learn":false')), "kept");
    assert.equal((await policy(A)).on, true);

    // Relaunch: a fresh store, the same keychain. A is back online but not synced yet: no owner call.
    A.calls.length = 0;
    A.link = "online";
    A.synced = false;
    const after = world({ keychain, hosts, pooled });
    after.setSynced(false);
    await settleAll();
    after.nudge();
    await settleAll();
    assert.equal(A.calls.length, 0, "nothing before a verified sync");
    A.synced = true;
    after.setSynced(true);
    await settleAll();
    assert.equal((await policy(A)).on, false, "sent without opening Settings");
    assert.equal(sends(A), 1);
    assert.equal(keychain.size, 0);
    for (let i = 0; i < 6; i++) after.nudge();
    await settleAll();
    assert.equal(sends(A), 1, "once");
  });
}

test("an old kept opt-in never wins over a newer opt-out after the keychain reads again (same computer)", async () => {
  const hosts = {} as Record<string, Host>;
  const keychain = new Map<string, string>();
  const first = world({ keychain, hosts });
  const A = first.add("A");
  await first.store.loadLearning("A");
  await first.store.answerSetup("A", "no");
  A.link = "offline";
  first.nudge();
  await first.store.changeLearning("A", "learn", true);
  assert.ok([...keychain.values()].some((v) => v.includes('"learn":true')));

  // Relaunch with the keychain locked, online.
  A.calls.length = 0;
  A.link = "online";
  const second = world({ keychain, hosts });
  second.keychainState.readFails = true;
  await settleAll();
  await second.store.loadLearning("A");
  assert.equal(sends(A), 0, "nothing sent from a queue that couldn't be read");
  await second.store.changeLearning("A", "learn", true);
  await second.store.changeLearning("A", "learn", false);
  await settleAll();
  assert.equal((await policy(A)).on, false);
  assert.equal(second.store.hostLearning("A").durable, false, "not called saved while the keychain is unreadable");
  assert.ok([...keychain.values()].some((v) => v.includes('"learn":true')), "what couldn't be read was not written over");

  // The keychain reads again: the older opt-in is dropped, never sent.
  second.keychainState.readFails = false;
  const before = sends(A);
  await second.store.loadLearning("A");
  await settleAll();
  assert.equal((await policy(A)).on, false, "the newer opt-out stands");
  assert.equal(sends(A), before);
  assert.equal(second.store.hostLearning("A").queue.length, 0);
  assert.equal(keychain.size, 0, "the stale edit is cleared once merged");
  assert.equal(second.store.hostLearning("A").durable, true);
});

test("a storage failure holds an opt-out with the same request id; showUpdates changes elsewhere never block it", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  // 1. The computer refuses once (storage). The opt-out is kept as made, said, and saved.
  let fail = true;
  A.before = (method) => {
    if (method === "setLearningPolicy" && fail) {
      fail = false;
      throw Object.assign(new Error("Botkins couldn't save the learning settings."), { code: "remote" });
    }
  };
  await w.store.changeLearning("A", "learn", false);
  const made = w.store.hostLearning("A").queue[0];
  assert.equal((await policy(A)).on, true);
  assert.match(w.store.hostLearning("A").held, /couldn't save/);
  assert.ok([...w.keychain.values()].some((v) => v.includes(made.requestId)), "kept in the keychain as made");
  // No hot loop: nothing more is sent until a trigger.
  const n = sends(A);
  w.nudge();
  await settleAll();
  assert.equal(sends(A), n);
  await w.store.retryLearning("A");
  assert.equal((await policy(A)).on, false, "Try again sends it");
  const sent = A.calls.filter((c) => c[0] === "setLearningPolicy").map((c) => (c[1] as { requestId: string }).requestId);
  assert.equal(sent.at(-1), made.requestId, "the same request id, never re-minted");

  // 2. Another device flips only showUpdates three times while the phone is offline: the opt-in still lands
  //    (the computer checks each field), and an opt-out after it too.
  A.before = undefined;
  A.link = "offline";
  w.nudge();
  await w.store.changeLearning("A", "learn", true);
  for (let i = 0; i < 3; i++) await write(A, { showUpdates: i % 2 === 0 });
  A.link = "online";
  w.nudge();
  await settleAll();
  assert.equal((await policy(A)).on, true);
  assert.equal(w.store.hostLearning("A").queue.length, 0);
});

test("review 2 repro on the real store: an offline opt-in made while off never lands after On then Off elsewhere", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "no");
  assert.equal(w.store.hostLearning("A").view.revision, 1);
  A.link = "offline";
  w.nudge();
  await w.store.changeLearning("A", "learn", true);
  await write(A, { learn: true });
  await write(A, { learn: false });
  A.calls.length = 0;
  A.link = "online";
  w.nudge();
  await settleAll();
  const sent = A.calls.filter((c) => c[0] === "setLearningPolicy").map((c) => [(c[1] as { learn: boolean }).learn, (c[1] as { expectedRevision: number }).expectedRevision]);
  assert.deepEqual(sent, [[true, 1]], "sent once as made");
  assert.equal((await policy(A)).on, false, "the computer stays off");
  assert.equal(w.store.shownValue(w.store.hostLearning("A"), "learn"), false, "and the phone shows off");
  assert.equal(w.store.hostLearning("A").queue.length, 0);
  assert.equal(w.store.hostLearning("A").message, shared.LEARNING_COPY.changedElsewhere);
});

test("switching computers mid-send keeps what waits, and the new send finishes it", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  A.hold = hold();
  const pending = w.store.changeLearning("A", "showUpdates", true);
  await settleAll();
  const optOut = w.store.changeLearning("A", "learn", false);
  await settleAll();
  w.switchComputer();
  // The new generation reads A again while the old reply is still out.
  const reload = w.store.loadLearning("A");
  A.hold.release();
  A.hold = null;
  await Promise.all([pending, optOut, reload]);
  await settleAll();
  const after = await policy(A);
  assert.deepEqual([after.on, after.showUpdates], [false, true]);
  assert.equal(w.store.hostLearning("A").queue.length, 0);
});

test("a failed keychain write keeps the edit in memory across a switch, and it still lands", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  A.link = "offline";
  w.nudge();
  w.keychainState.writeFails = true;
  await w.store.changeLearning("A", "learn", false);
  assert.equal(w.store.hostLearning("A").durable, false);
  w.switchComputer();
  await settleAll();
  assert.equal(w.store.hostLearning("A").queue.length, 1, "not lost");
  w.keychainState.writeFails = false;
  A.link = "online";
  w.nudge();
  await settleAll();
  assert.equal((await policy(A)).on, false);
});

test("two computers: each keeps its own view, queue and answer; a member computer gets nothing", async () => {
  const w = world();
  const A = w.add("A");
  const B = w.add("B", { link: "offline" });
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "no");
  await w.store.loadLearning("B");
  assert.equal(B.calls.length, 0, "offline B is not read");
  B.link = "online";
  w.nudge();
  await settleAll();
  await w.store.answerSetup("B", "yes");
  assert.equal(sends(A), 1);
  assert.equal((await policy(A)).consent.state, "no");
  assert.equal((await policy(B)).consent.state, "yes");
  assert.equal(w.store.hostLearning("A").view.consent.state, "no", "A's view never shows B's answer");
  const C = w.add("C", { member: true });
  w.nudge();
  await w.store.loadLearning("C");
  await settleAll();
  assert.equal(C.calls.length, 0);
  B.member = true;
  w.nudge();
  assert.equal(w.store.hostLearning("B").view, null);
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
  w.store.useLearning.setState({ hosts: { A: { ...w.store.hostLearning("A"), view: { v: 1, available: true, revision: 0, consent: { state: "unset" }, needsAnswer: true, on: false, showUpdates: false } } } });
  const v = await mount(el(q.LearningQuestion, { host: "A" }));
  await act(async () => settleAll());
  // Owes nothing to B, which this step never asked.
  assert.equal(q.owesAnswer("B"), false);
  w.store.useLearning.setState((s: { hosts: Record<string, unknown> }) => ({ hosts: { ...s.hosts, A: { ...w.store.hostLearning("A"), view: { v: 1, available: true, revision: 0, consent: { state: "unset" }, needsAnswer: true, on: false, showUpdates: false } } } }));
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
  const two = world({ keychain: new Map() });
  const A1 = one.add("A", { backend: shared1 });
  const A2 = two.add("A", { backend: shared1 });
  await one.store.loadLearning("A");
  await two.store.loadLearning("A");
  assert.equal(shared.asksSetup(one.store.hostLearning("A").view, true), true);
  // Phone one has an unsent edit waiting for a computer B that is offline.
  const B = one.add("B");
  await one.store.loadLearning("B");
  B.link = "offline";
  one.nudge();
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

// ── P0's predecessor contract (c9684039) on this store ──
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

const flips = (h: Host) => h.calls.filter((c) => c[0] === "setLearningPolicy").map((c) => (c[1] as { learn?: boolean; expectedRevision: number }));

for (const [start, label] of [["no", "a changing write"], ["yes", "a no-op write"]] as const) {
  test("the person's Off made while " + label + " to On is unanswered is kept and lands after it (one phone)", async () => {
    const w = world();
    const A = w.add("A");
    await w.store.loadLearning("A");
    await w.store.answerSetup("A", start);
    const r1 = (await policy(A)).revision;
    A.hold = hold();
    const on = w.store.changeLearning("A", "learn", true);
    await settleAll();
    // The computer committed the On; its answer is held. The switch shows On and can be turned off again.
    assert.equal(w.store.shownValue(w.store.hostLearning("A"), "learn"), true);
    const off = w.store.changeLearning("A", "learn", false);
    await settleAll();
    const kept = [...w.keychain.values()].join("");
    assert.ok(kept.includes('"learn":false') && kept.includes('"after"') && kept.includes('"sent":true'), "the Off and what it waits for are in the keychain before release");
    A.hold.release();
    A.hold = null;
    await Promise.all([on, off]);
    await settleAll();
    const [first, second] = flips(A).slice(-2);
    assert.deepEqual([first.learn, first.expectedRevision, second.learn], [true, r1, false]);
    assert.equal(second.expectedRevision, start === "no" ? r1 + 1 : r1, "made against the revision the computer reported for this phone's own On");
    assert.equal((await policy(A)).on, false, "the person's later Off stands on the computer");
    assert.equal(w.store.shownValue(w.store.hostLearning("A"), "learn"), false);
    assert.equal(w.store.hostLearning("A").message, "", "nothing changed on another device");
    assert.equal(w.store.hostLearning("A").queue.length, 0);
    assert.equal(w.keychain.size, 0);
  });

  test("with " + label + " unanswered, another device's later change to Learn as you go still wins over this phone's Off", async () => {
    const w = world();
    const A = w.add("A");
    await w.store.loadLearning("A");
    await w.store.answerSetup("A", start);
    A.hold = hold();
    const on = w.store.changeLearning("A", "learn", true);
    await settleAll();
    const off = w.store.changeLearning("A", "learn", false);
    await settleAll();
    // Meanwhile the desktop turns it off and on again.
    for (const learn of [false, true]) await A.backend.call("setLearningPolicy", [{ requestId: "desk-" + learn + "-0001", expectedRevision: (await policy(A)).revision, learn }]);
    A.hold.release();
    A.hold = null;
    await Promise.all([on, off]);
    await settleAll();
    assert.equal((await policy(A)).on, true, "the desktop's newer On stands");
    assert.equal(w.store.hostLearning("A").message, shared.LEARNING_COPY.changedElsewhere);
    assert.equal(w.store.hostLearning("A").queue.length, 0);
  });

  test("with " + label + " unanswered, an unrelated change on another device doesn't block this phone's Off", async () => {
    const w = world();
    const A = w.add("A");
    await w.store.loadLearning("A");
    await w.store.answerSetup("A", start);
    A.hold = hold();
    const on = w.store.changeLearning("A", "learn", true);
    await settleAll();
    const off = w.store.changeLearning("A", "learn", false);
    await settleAll();
    await A.backend.call("setLearningPolicy", [{ requestId: "desk-updates-0001", expectedRevision: (await policy(A)).revision, showUpdates: true }]);
    A.hold.release();
    A.hold = null;
    await Promise.all([on, off]);
    await settleAll();
    const after = await policy(A);
    assert.deepEqual([after.on, after.showUpdates], [false, true]);
  });
}

test("recovery: -1 reads the view again, nothing is sent while held, what waits is kept, and leaving recovery sends it", async () => {
  const w = world();
  const A = w.add("A");
  await w.store.loadLearning("A");
  await w.store.answerSetup("A", "yes");
  w.nudge(); // the store has seen this computer's marker
  await settleAll();
  // The phone loses its link and turns learning off; it waits in the keychain.
  A.link = "offline";
  w.nudge();
  await w.store.changeLearning("A", "learn", false);
  // The computer comes back holding its record (marker -1).
  A.held = true;
  A.settings = { learningRevision: -1 };
  const reads = A.calls.filter((c) => c[0] === "learningPolicy").length;
  A.link = "online";
  w.nudge();
  await settleAll();
  assert.ok(A.calls.filter((c) => c[0] === "learningPolicy").length > reads, "the marker -1 read the view again");
  const held = w.store.hostLearning("A").view as { available: boolean; recovery?: { message: string } };
  assert.deepEqual([held.available, held.recovery?.message], [false, PAUSED], "no switches, the recovery shows");
  assert.equal(A.calls.filter((c) => c[0] === "setLearningPolicy").length, 1, "only the setup answer was ever sent");
  assert.equal(w.store.hostLearning("A").queue.length, 1, "the Off still waits");
  assert.ok([...w.keychain.values()].join("").includes('"learn":false'));
  // A marker that stays -1 reads nothing more; a refused write while held is kept, not dropped.
  await w.store.flushLearning("A");
  assert.equal(w.store.hostLearning("A").queue.length, 1);
  // The record is restored: the marker moves off -1, the view is read again and the Off goes through.
  A.held = false;
  A.settings = undefined;
  w.nudge();
  await settleAll();
  assert.equal((await policy(A)).on, false);
  assert.equal(w.store.hostLearning("A").queue.length, 0);
  assert.equal((w.store.hostLearning("A").view as { available: boolean }).available, true);
});

// ── Review 3: the On's answer is lost after the computer committed it; the person's later Off must still land ──
for (const how of ["Try again after a lost answer", "a disconnect before the answer, then reconnect", "a phone relaunch with the same keychain"] as const) {
  test("start off, tap On, then Off before its answer; " + how + ": the computer and phone end off, nothing waits", async () => {
    const hosts = {} as Record<string, Host>;
    const keychain = new Map<string, string>();
    let w = world({ keychain, hosts });
    const A = w.add("A");
    await w.store.loadLearning("A");
    await w.store.answerSetup("A", "no");
    const r1 = (await policy(A)).revision;
    w.nudge();
    await settleAll();
    // The computer commits the On; its answer is withheld.
    A.hold = hold();
    const on = w.store.changeLearning("A", "learn", true);
    await settleAll();
    assert.equal((await policy(A)).on, true, "committed on the computer");
    assert.equal(w.store.shownValue(w.store.hostLearning("A"), "learn"), true, "the phone shows the pending On");
    const off = w.store.changeLearning("A", "learn", false);
    await settleAll();
    const saved = [...keychain.values()].join("");
    assert.ok(saved.includes('"learn":false') && saved.includes('"after"') && saved.includes('"sent":true'), "the Off and its predecessor are saved");

    if (how === "Try again after a lost answer") {
      // The answer never arrives: the link throws after the commit.
      A.hold.fail!(Object.assign(new Error("The connection dropped."), { code: "offline" }));
      await Promise.allSettled([on, off]);
      await settleAll();
      A.hold = null;
      assert.match(w.store.hostLearning("A").held ?? "", /dropped/);
      await w.store.retryLearning("A");
    } else if (how === "a disconnect before the answer, then reconnect") {
      A.link = "offline";
      w.nudge();
      A.hold.fail!(Object.assign(new Error("That computer is not connected."), { code: "offline" }));
      await Promise.allSettled([on, off]);
      await settleAll();
      A.hold = null;
      A.link = "online";
      w.nudge();
    } else {
      // The app is closed with the answer still out; it never lands in this process.
      w.switchComputer();
      A.link = "offline";
      w.nudge();
      A.hold.release();
      A.hold = null;
      await Promise.allSettled([on, off]);
      A.link = "online";
      w = world({ keychain, hosts });
      w.nudge();
    }
    await settleAll();
    await settleAll();
    const sent = flips(A).slice(-3).map((c) => [c.learn, c.expectedRevision]);
    assert.deepEqual(sent, [[true, r1], [true, r1], [false, r1 + 1]], "On, the same On again (its answer), then Off on the On's revision");
    const after = await policy(A);
    assert.equal(after.on, false, "the computer ends off");
    assert.equal(w.store.shownValue(w.store.hostLearning("A"), "learn"), false, "the phone shows off");
    assert.equal(w.store.hostLearning("A").queue.length, 0, "nothing waits");
    assert.equal(keychain.size, 0, "nothing saved");
    assert.notEqual(w.store.hostLearning("A").message, shared.LEARNING_COPY.changedElsewhere, "no false 'Changed on another device'");
    const ids = flips(A).slice(-3).map((c) => (c as { requestId?: string }).requestId);
    assert.equal(ids[0], ids[1], "the On is resent with its own request id");
  });
}
