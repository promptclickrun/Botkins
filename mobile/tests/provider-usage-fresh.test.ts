// The limits stay current while a screen shows them (src/state/providerUsage.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { cleanUsage, cleanUsageEntry } from "../src/features/models/limits";
import * as resetCredits from "../src/features/models/resetCredits";
import { mount, phoneModule } from "./render-phone";

type Read = { hostId: string | null; refresh: boolean };

async function setup(t: import("node:test").TestContext, { member = false } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000_000_000 });
  const reads: Read[] = [];
  const at = { updatedAt: new Map<string | null, number>([[null, Date.now()], ["b", Date.now()]]), fail: false };
  const app = { currentState: "active", listeners: [] as ((state: string) => void)[] };
  const screen = { onShow: true, covered: false };
  const answer = (hostId: string | null) => {
    reads.push({ hostId, refresh: false });
    if (at.fail) return Promise.reject(new Error("offline"));
    return Promise.resolve([{ provider: "claude", name: "Claude", limits: [], updatedAt: at.updatedAt.get(hostId) }]);
  };
  const meta = { capabilities: ["provider-usage-v1"], you: { kind: member ? "member" : "owner" } };
  const view = { parts: { meta }, pairing: { member } };
  const mod = phoneModule("../src/state/providerUsage", {
    "react-native": { AppState: {
      get currentState() { return app.currentState; },
      addEventListener: (_: string, listener: (state: string) => void) => (app.listeners.push(listener), { remove: () => void app.listeners.splice(app.listeners.indexOf(listener), 1) }),
    } },
    "@/ui/cover": { useModalCovered: () => screen.covered },
    "@/ui/useOnShow": { useOnShow: (enabled: boolean) => enabled && screen.onShow },
    "@/features/models/limits": { cleanUsage, cleanUsageEntry },
    "@/features/models/resetCredits": resetCredits,
    "./store": { onComputerChange: () => {}, useApp: (select: (s: object) => unknown) => select({ pairing: view.pairing }) },
    "./hooks": { usePart: () => meta },
    "./prefs": { usePrefs: Object.assign((select: (s: object) => unknown) => select({ settingsHost: null }), { getState: () => ({ settingsHost: null }) }) },
    "./link": { hostView: () => view, api: { providerUsage: () => answer(null) }, callHost: (hostId: string) => answer(hostId) },
  }) as typeof import("../src/state/providerUsage");
  let seen: ReturnType<typeof mod.useProviderUsage> | undefined;
  const Probe = ({ host }: { host: string | null }) => { seen = mod.useProviderUsage(host); return null; };
  const settle = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  /** Time passes: each timer that comes due runs and its answer lands. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 1_000) {
      await act(async () => t.mock.timers.tick(Math.min(left, 1_000)));
      await settle();
    }
  };
  const mounted: { unmount(): unknown }[] = [];
  const open = async (host: string | null = null) => {
    const root = await mount(el(Probe, { host }));
    mounted.push(root);
    await settle();
    return { redraw: async () => { await act(async () => root.root.update(el(Probe, { host }))); await settle(); }, close: async () => { mounted.splice(mounted.indexOf(root), 1); await root.unmount(); } };
  };
  t.after(async () => { for (const root of mounted) await root.unmount(); });
  const toApp = async (state: string) => { app.currentState = state; await act(async () => app.listeners.forEach((listener) => listener(state))); await settle(); };
  return { mod, reads, at, app, screen, open, pass, toApp, seen: () => seen! };
}

test("an hours-old answer is shown, then replaced without opening the screen again", async (t) => {
  const s = await setup(t);
  const old = Date.now() - 3 * 3_600_000;
  s.at.updatedAt.set(null, old);
  await s.open();
  assert.equal(s.seen().items?.[0]?.updatedAt, old, "what there is shows at once");
  assert.equal(s.reads.length, 1);
  // The computer's read comes in behind the first answer.
  s.at.updatedAt.set(null, Date.now());
  await s.pass(3_000);
  assert.equal(s.reads.length, 2);
  assert.equal(s.seen().items?.[0]?.updatedAt, s.at.updatedAt.get(null));
  assert.equal(s.seen().loading, false, "a background ask shows no spinner");
  await s.pass(110_000);
  assert.equal(s.reads.length, 2, "current numbers are left alone");
  s.at.updatedAt.set(null, Date.now() + 10_000);
  await s.pass(10_000);
  assert.equal(s.reads.length, 3, "asked again after two minutes on screen");
});

test("numbers the computer can't renew are asked for a few times, not in a loop", async (t) => {
  const s = await setup(t);
  s.at.updatedAt.set(null, Date.now() - 3_600_000);
  await s.open();
  await s.pass(60_000);
  assert.equal(s.reads.length, 4, "the first ask and three more");
  await s.pass(80_000);
  assert.equal(s.reads.length, 5, "then one two minutes later");
});

test("a hidden or covered screen and an app in the background stop asking, and coming back asks at once", async (t) => {
  const s = await setup(t);
  const open = await s.open();
  assert.equal(s.reads.length, 1);
  for (const [key, away] of [["onShow", false], ["covered", true]] as const) {
    s.screen[key] = away as never;
    await open.redraw();
    const before = s.reads.length;
    await s.pass(600_000);
    assert.equal(s.reads.length, before, key);
    s.screen[key] = !away as never;
    await open.redraw();
    assert.equal(s.reads.length, before + 1, key + " back: its numbers are old");
    s.at.updatedAt.set(null, Date.now());
  }
  await s.toApp("background");
  const before = s.reads.length;
  await s.pass(600_000);
  assert.equal(s.reads.length, before);
  s.at.updatedAt.set(null, Date.now());
  await s.toApp("active");
  assert.equal(s.reads.length, before + 1);
  await open.close();
  assert.equal(s.app.listeners.length, 0, "nothing listens once no screen shows limits");
});

test("a failed background read keeps the last numbers without a new error line, and tries later", async (t) => {
  const s = await setup(t);
  await s.open();
  const [first] = s.seen().items!;
  s.at.fail = true;
  await s.pass(130_000);
  assert.deepEqual([s.reads.length, s.seen().items?.[0], s.seen().error], [2, first, undefined]);
  await s.pass(120_000);
  assert.equal(s.reads.length, 3);
});

test("each computer is asked for its own", async (t) => {
  const s = await setup(t);
  const first = await s.open();
  await first.close();
  await s.open("b");
  await s.pass(121_000);
  assert.deepEqual(s.reads.map((read) => read.hostId), [null, "b", "b"]);
});

test("a member, who can't see the limits, asks for nothing", async (t) => {
  const s = await setup(t, { member: true });
  await s.open();
  await s.pass(600_000);
  assert.deepEqual([s.reads.length, s.seen().items], [0, undefined]);
});
