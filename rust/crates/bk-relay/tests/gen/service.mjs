// Scenarios for what push.mjs does with the relay's answers: the signed post, the batches, what each status makes of a phone's record, the
// sentences a failure ends in, `test` and `updateAvailable`. The relay's answers are scripted; what the class posted is written down.
import { Push } from "../../../../../mobile/link-host/push.mjs";
import { KEY } from "./relay.mjs";
import { NOW } from "./lib.mjs";
import { DEVICE_KEYS } from "./push.mjs";

const T = (index) => (index.toString(16).padStart(2, "0") + "ab12cd").repeat(11).slice(0, 66);
const prefs = { replies: true, requests: true, routines: true, previews: true, activities: true, updates: true, spaces: true, goalLetters: false, bots: { mode: "all", ids: [] }, mutedBots: [] };

const background = (token, env = "production") => ({ token, env, type: "background", priority: 5, expiration: 60, payload: { aps: { "content-available": 1 }, w: 1 } });
const alert = (token, env = "production", b = "c2VhbGVk") => ({ token, env, type: "alert", priority: 10, expiration: 60, payload: { aps: { alert: { title: "T", body: "B" } }, ...(b && { b }) } });

function setupOf(extra = {}) {
  return {
    relayUrl: "https://relay.example.com",
    relayEnabled: true,
    pushes: {
      a: { token: T(0), env: "production", start: T(6), prefs, activities: { c1: T(7) } },
      b: { token: T(1), env: "sandbox", prefs, activities: {} },
      d: { token: T(3), env: "production", prefs, activities: {} },
    },
    ...extra,
  };
}

const ok = (n) => ({ status: 200, results: Array.from({ length: n }, () => ({ status: 200 })) });

const SCENARIOS = [
  { name: "one background push", steps: [{ op: "send", items: [background(T(0))] }] },
  { name: "trailing slashes and a bad address", setup: { relayUrl: "https://relay.example.com///" }, steps: [{ op: "send", items: [background(T(0))] }] },
  { name: "a bad address", setup: { relayUrl: "not an address" }, steps: [{ op: "send", items: [background(T(0))], loud: true }, { op: "send", items: [background(T(0))] }] },
  { name: "eleven items go in two batches", steps: [{ op: "send", items: Array.from({ length: 11 }, (_, i) => background(T(i % 3))) }] },
  { name: "an alert with nothing sealed is not sent", steps: [{ op: "send", items: [alert(T(0), "production", null), background(T(1))] }] },
  { name: "only unsealed alerts send nothing", steps: [{ op: "send", items: [alert(T(0), "production", null)] }] },
  { name: "the relay forgot a phone (410)", fetch: [{ status: 200, results: [{ status: 410 }, { status: 200 }] }], steps: [{ op: "send", items: [background(T(0)), background(T(1))] }] },
  { name: "a bad token (400)", fetch: [{ status: 200, results: [{ status: 400, reason: "BadDeviceToken" }, { status: 400, reason: "Other" }, { status: 500 }] }], steps: [{ op: "send", items: [background(T(1)), background(T(3)), background(T(0))] }] },
  { name: "an activity token that is gone", fetch: [{ status: 200, results: [{ status: 410 }] }], steps: [{ op: "send", items: [background(T(7))] }] },
  { name: "a start token that is gone", fetch: [{ status: 200, results: [{ status: 410 }] }], steps: [{ op: "send", items: [background(T(6))] }] },
  { name: "the phone named the wrong environment", fetch: [{ status: 200, results: [{ status: 200, env: "sandbox" }, { status: 200, env: "production" }, { status: 200, env: "other" }] }], steps: [{ op: "send", items: [background(T(0), "production"), background(T(1), "production"), background(T(3), "production")] }] },
  { name: "503", fetch: [{ status: 503 }], steps: [{ op: "send", items: [background(T(0))], loud: true }, { op: "send", items: [background(T(0))] }] },
  { name: "429", fetch: [{ status: 429 }], steps: [{ op: "send", items: [background(T(0))], loud: true }] },
  { name: "500", fetch: [{ status: 500 }], steps: [{ op: "send", items: [background(T(0))], loud: true }] },
  { name: "the network fails", fetch: [{ throws: true }], steps: [{ op: "send", items: [background(T(0))], loud: true }, { op: "send", items: [background(T(0))] }] },
  { name: "an answer that is not JSON", fetch: [{ status: 200, text: "<html>" }], steps: [{ op: "send", items: [background(T(0))], loud: true }] },
  { name: "an answer with no results", fetch: [{ status: 200, json: { nope: 1 } }], steps: [{ op: "send", items: [background(T(0))], loud: true }] },
  { name: "the first batch fails and the second goes", fetch: [{ status: 500 }, ok(3)], steps: [{ op: "send", items: Array.from({ length: 11 }, () => background(T(0))) }] },
  { name: "a loud failure stops at the first", fetch: [{ status: 500 }, ok(3)], steps: [{ op: "send", items: Array.from({ length: 11 }, () => background(T(0))), loud: true }] },
  { name: "the generic form on the default relay", setup: { relayUrl: "https://relay.botkins.app", relayEnabled: false }, steps: [{ op: "send", items: [alert(T(0)), background(T(1))] }] },
  { name: "the default relay with the relay on keeps the sealed form", setup: { relayUrl: "https://relay.botkins.app", relayEnabled: true }, steps: [{ op: "send", items: [alert(T(0))] }] },
  { name: "the default relay as a dotted host", setup: { relayUrl: "https://relay.botkins.app./", relayEnabled: false }, steps: [{ op: "send", items: [alert(T(0))] }] },
  { name: "test: works", steps: [{ op: "test", device: "a" }] },
  { name: "test: no record", steps: [{ op: "test", device: "c" }] },
  { name: "test: Apple forgot the phone", fetch: [{ status: 200, results: [{ status: 410 }] }], steps: [{ op: "test", device: "a" }] },
  { name: "test: bad token", fetch: [{ status: 200, results: [{ status: 400, reason: "BadDeviceToken" }] }], steps: [{ op: "test", device: "a" }] },
  ...["TopicDisallowed", "BadEnvironmentKeyInToken", "BadEnvironmentKeyIdInToken", "InvalidProviderToken", "ExpiredProviderToken"].map((reason) => ({ name: "test: " + reason, fetch: [{ status: 200, results: [{ status: 403, reason }] }], steps: [{ op: "test", device: "a" }] })),
  { name: "test: another reason", fetch: [{ status: 200, results: [{ status: 400, reason: "PayloadEmpty" }] }], steps: [{ op: "test", device: "a" }] },
  { name: "test: no reason", fetch: [{ status: 200, results: [{ status: 500 }] }], steps: [{ op: "test", device: "a" }] },
  { name: "test: no results", fetch: [{ status: 200, results: [] }], steps: [{ op: "test", device: "a" }] },
  { name: "test: the relay is not set up", fetch: [{ status: 503 }], steps: [{ op: "test", device: "a" }] },
  { name: "test: no key", setup: { noKeys: true }, steps: [{ op: "test", device: "a" }] },
  { name: "update: tells each phone once", steps: [{ op: "update", version: "1.2.3" }, { op: "update", version: "1.2.3" }, { op: "update", version: "v1.2.4" }, { op: "update", version: "bad" }, { op: "update", version: null }, { op: "update", version: "1.2.4-beta.1" }] },
  { name: "update: a failed send is tried again", fetch: [{ status: 500 }, ok(1), ok(1)], steps: [{ op: "update", version: "2.0.0" }, { op: "update", version: "2.0.0" }, { op: "update", version: "2.0.0" }] },
  { name: "update: the relay does not take it", fetch: [{ status: 200, results: [{ status: 400, reason: "BadDeviceToken" }, { status: 200 }] }], steps: [{ op: "update", version: "2.0.0" }, { op: "update", version: "2.0.0" }] },
  { name: "update: the phone is turned off meanwhile", fetch: [{ status: 200, results: [{ status: 200 }], first: true }], steps: [{ op: "update", version: "2.0.0", unregister: "a" }] },
  { name: "update: phones that do not want it", setup: { pushes: { a: { token: T(0), env: "production", prefs: { ...prefs, updates: false }, activities: {} }, b: { token: T(1), env: "production", prefs, activities: {}, updateSeen: "3.0.0" }, d: { token: T(3), env: "production", prefs, activities: {} } } }, steps: [{ op: "update", version: "3.0.0" }, { op: "update", version: "3.0.1" }] },
];

export async function generate() {
  const cases = [];
  for (const scenario of SCENARIOS) cases.push({ name: scenario.name, setup: setupOf(scenario.setup), fetch: scenario.fetch ?? [], steps: scenario.steps, out: await play({ ...scenario, setup: setupOf(scenario.setup) }) });
  return cases;
}

async function play(scenario) {
  const { setup, steps } = scenario;
  const script = [...(scenario.fetch ?? [])];
  const devices = [
    { id: "a", name: "Maya's iPhone", kind: "phone" },
    { id: "b", name: "iPad", kind: "phone" },
    { id: "c", name: "Second phone", kind: "phone" },
    { id: "d", name: "Ana's phone", kind: "phone", memberId: "ana" },
  ];
  const records = new Map(Object.entries(setup.pushes).map(([id, record]) => [id, JSON.parse(JSON.stringify(record))]));
  const store = {
    data: { devices, team: {}, looks: {}, relay: { enabled: setup.relayEnabled } },
    name: "Maya's Mac",
    push: (id) => records.get(id) ?? null,
    setPush(id, record) {
      if (!devices.some((device) => device.id === id)) return false;
      const next = record ? JSON.parse(JSON.stringify(record)) : null;
      if (JSON.stringify(records.get(id) ?? null) === JSON.stringify(next)) return false;
      if (next) records.set(id, next);
      else records.delete(id);
      return true;
    },
    relayKey: () => KEY,
  };
  let changed = 0;
  const logs = [];
  const posts = [];
  const push = new Push({
    store,
    deviceKey: (id) => (setup.noKeys ? null : DEVICE_KEYS[id] ?? null),
    relayUrl: () => setup.relayUrl,
    relayEnabled: () => setup.relayEnabled,
    snapshot: () => ({}),
    changed: () => changed++,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const sends = JSON.parse(body.sends);
      const call = { url, method: init.method, headers: init.headers, key: body.key, time: body.time, sig: sends.some((item) => item.payload?.b && item.payload.b !== "c2VhbGVk") ? "SIG" : body.sig, sends: sends.map((item) => (item.payload?.b && item.payload.b !== "c2VhbGVk" ? { ...item, payload: { ...item.payload, b: "SEALED" } } : item)) };
      posts.push(call);
      const next = script.shift() ?? ok(sends.length);
      if (next.throws) throw new Error("offline");
      return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => (next.text ? JSON.parse(next.text) : next.json ?? { results: next.results ?? sends.map(() => ({ status: 200 })) }) };
    },
    log: (line) => logs.push(line),
    now: () => NOW,
  });
  const out = [];
  for (const step of steps) {
    posts.length = 0;
    logs.length = 0;
    let ret = null;
    let err = null;
    try {
      if (step.op === "send") ret = await push.send(step.items, step.loud === true);
      else if (step.op === "test") ret = await push.test(step.device);
      else if (step.op === "update") {
        ret = push.updateAvailable(step.version);
        if (step.unregister) store.setPush(step.unregister, null);
      }
    } catch (error) {
      err = String(error?.message ?? error);
    }
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    const entry = { posts: JSON.parse(JSON.stringify(posts)), logs: [...logs], pushes: Object.fromEntries(records), changed };
    entry.ret = ret === undefined ? null : JSON.parse(JSON.stringify(ret));
    if (err) entry.err = err;
    out.push(entry);
  }
  push.dispose();
  return out;
}
