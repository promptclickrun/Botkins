// Scenarios for push.mjs: the real `Push` class is run against a made-up store and a clock that only moves when told to. Each scenario is
// a list of steps (a new state of the app, a call from a phone, time passing); what the class would send after each step is written down
// with every sealed part opened, so the answer does not depend on the random nonces.
import { createDecipheriv } from "node:crypto";
import { hkdf } from "../../../../../mobile/link-host/crypto.mjs";
import { Push, PUSH_AAD } from "../../../../../mobile/link-host/push.mjs";
import { CARD_AAD } from "../../../../../mobile/link-host/cards.mjs";
import { newRelayKey } from "../../../../../mobile/link-host/relay.mjs";
import { MIN, NOW, random } from "./lib.mjs";

const TOKENS = Array.from({ length: 12 }, (_, index) => (index.toString(16).padStart(2, "0") + "ab12cd").repeat(11).slice(0, 66));
const key = (name) => Buffer.from(name.padEnd(32, "k").slice(0, 32), "utf8");

export const DEVICE_KEYS = { a: key("device-a"), b: key("device-b"), c: key("device-c"), d: key("device-d"), e: key("device-e"), f: key("device-f") };

function unseal(text, aad, keys) {
  for (const id of Object.keys(keys)) {
    try {
      const bytes = Buffer.from(text, "base64");
      const sealedKey = hkdf(keys[id], Buffer.from(id, "utf8"), "botkins/push/v1");
      const decipher = createDecipheriv("chacha20-poly1305", sealedKey, bytes.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(bytes.subarray(bytes.length - 16));
      return { for: id, content: JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8")) };
    } catch {}
  }
  return "unopened";
}

function opened(item, keys) {
  const copy = JSON.parse(JSON.stringify(item));
  if (typeof copy.payload?.b === "string") copy.payload.b = unseal(copy.payload.b, PUSH_AAD, keys);
  const state = copy.payload?.aps?.["content-state"];
  if (typeof state?.sealed === "string") state.sealed = unseal(state.sealed, CARD_AAD, keys);
  return copy;
}

/** Runs one scenario with the JavaScript class and answers what each step sent. */
export async function play(scenario) {
  const { setup, steps } = scenario;
  // Node's own mock clock sets the time to the end of a tick before any timer runs: a timer would see a later time than the one it was set for.
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
  let clock = NOW;
  let counter = 0;
  const timers = [];
  globalThis.setTimeout = (run, ms) => {
    const timer = { at: clock + Math.max(1, ms), order: counter++, run, unref() {} };
    timers.push(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    const at = timers.indexOf(timer);
    if (at >= 0) timers.splice(at, 1);
  };
  Date.now = () => clock;
  const tick = (ms) => {
    const target = clock + ms;
    for (;;) {
      const next = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      timers.splice(timers.indexOf(next), 1);
      clock = Math.max(clock, next.at);
      next.run();
    }
    clock = target;
  };
  try {
    const devices = setup.devices;
    const records = new Map(Object.entries(setup.pushes).map(([id, record]) => [id, JSON.parse(JSON.stringify(record))]));
    const store = {
      data: { devices, team: setup.team, looks: setup.looks, relay: { enabled: setup.relayEnabled } },
      name: setup.name,
      push: (id) => records.get(id) ?? null,
      setPush(id, record) {
        if (!devices.some((device) => device.id === id)) return false;
        const next = record ? JSON.parse(JSON.stringify(record)) : null;
        if (JSON.stringify(records.get(id) ?? null) === JSON.stringify(next)) return false;
        if (next) records.set(id, next);
        else records.delete(id);
        return true;
      },
      relayKey: () => relayKey,
    };
    const relayKey = newRelayKey();
    let snapshot = {};
    let attention = setup.attention;
    let changed = 0;
    const posts = [];
    const push = new Push({
      store,
      deviceKey: (id) => (setup.keys[id] ? DEVICE_KEYS[id] : null),
      relayUrl: () => setup.relayUrl,
      relayEnabled: () => setup.relayEnabled,
      snapshot: () => snapshot,
      attention: setup.hasAttention ? () => attention : undefined,
      people: setup.people ? (chat, person) => (chat.people ?? [chat.createdBy ?? "owner"]).includes(person) : undefined,
      changed: () => changed++,
      fetch: async (url, init) => {
        posts.push(JSON.parse(JSON.parse(init.body).sends));
        return { ok: true, status: 200, json: async () => ({ results: JSON.parse(JSON.parse(init.body).sends).map(() => ({ status: 200 })) }) };
      },
      log: () => {},
      now: () => Date.now(),
    });
    const sends = [];
    const send = push.send.bind(push);
    push.send = (items, loud) => {
      sends.push(items.map((item) => opened(item, DEVICE_KEYS)));
      return send(items, loud);
    };
    const out = [];
    for (const step of steps) {
      sends.length = 0;
      let ret = null;
      let err = null;
      try {
        if (step.op === "state") snapshot = step.state;
        else if (step.op === "attention") attention = step.value;
        else if (step.op === "start") push.start();
        else if (step.op === "soon") push.soon();
        else if (step.op === "advance") tick(step.ms);
        else ret = push[step.fn](...step.args);
      } catch (error) {
        err = String(error?.message ?? error);
      }
      await new Promise((resolve) => setImmediate(resolve));
      const entry = { sends: JSON.parse(JSON.stringify(sends)), pushes: Object.fromEntries(records) };
      if (step.fn) entry.ret = ret === undefined ? null : JSON.parse(JSON.stringify(ret));
      if (step.fn === "sealTest" && entry.ret) entry.ret.sealed = unseal(entry.ret.sealed, CARD_AAD, DEVICE_KEYS);
      if (err) entry.err = err;
      entry.changed = changed;
      out.push(entry);
    }
    push.dispose();
    return out;
  } finally {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
    Date.now = real.now;
  }
}

const BOTS = [
  { id: "mira", name: "Mira" },
  { id: "patch", name: "Patch" },
  { id: "ember", name: "Ember", look: { head: "round", palette: "sunset", eyes: "wide", colors: ["#fff"] } },
  { id: "nameless" },
];

function devicesAndRecords(rng) {
  const prefs = (extra = {}) => ({ replies: true, requests: true, routines: true, previews: true, activities: true, updates: true, spaces: true, goalLetters: false, bots: { mode: "all", ids: [] }, mutedBots: [], ...extra });
  const devices = [
    { id: "a", name: "Maya's iPhone", kind: "phone" },
    { id: "b", name: "iPad", kind: "phone" },
    { id: "c", name: "Second phone", kind: "phone" },
    { id: "d", name: "Ana's phone", kind: "phone", memberId: "ana" },
    { id: "e", name: "Gadget", kind: "gadget" },
    { id: "f", name: "No push", kind: "phone" },
  ];
  const pushes = {
    a: { token: TOKENS[0], env: "production", start: TOKENS[6], prefs: prefs({ previews: rng.chance(0.7), replies: rng.chance(0.9) }), activities: rng.chance(0.5) ? { c1: TOKENS[7] } : {} },
    b: { token: TOKENS[1], env: "sandbox", start: TOKENS[8], cards: "bots", prefs: prefs({ previews: rng.chance(0.5) }), activities: rng.chance(0.5) ? { "bot:mira": TOKENS[9] } : {} },
    c: { token: TOKENS[2], env: "production", cards: "all", prefs: prefs({ previews: rng.chance(0.5), bots: rng.chance(0.2) ? { mode: "only", ids: ["mira"] } : { mode: "all", ids: [] }, mutedBots: rng.chance(0.2) ? ["patch"] : [] }), activities: rng.chance(0.7) ? { "all-botkins": TOKENS[10] } : {} },
    d: { token: TOKENS[3], env: "production", start: TOKENS[11], prefs: prefs({ requests: rng.chance(0.8) }), activities: {}, customWidget: rng.chance(0.5) },
    e: { token: TOKENS[4], env: "production", prefs: prefs(), activities: {} },
  };
  if (rng.chance(0.4)) delete pushes.e;
  return { devices, pushes };
}

const WORDS = ["Fix the login refresh", "Plan the trip", "Reply to the landlord", "# Weekly review\nNotes", "**Ship** the _beta_", "[docs](https://x.test/a)", "x".repeat(200), "Résumé 😀 draft", "[SILENT]", "  ", "Done.\nMore text"];

function randomState(rng, step) {
  const chatIds = ["c1", "c2", "c3", "c4", "c5"].slice(0, rng.between(2, 5));
  const bots = BOTS.slice(0, rng.between(2, 4));
  const chats = chatIds.map((id) => ({
    id,
    botId: rng.pick(bots).id,
    title: rng.pick(["New chat", "Budget", "Trip", "", undefined, "NEW CHAT", "Weekly"]),
    ...(rng.chance(0.2) ? { createdBy: "ana" } : {}),
    ...(rng.chance(0.1) ? { temporary: true } : {}),
    ...(rng.chance(0.1) ? { hostDispatch: true } : {}),
    ...(rng.chance(0.15) ? { people: ["ana", "owner"] } : {}),
    ...(rng.chance(0.15) ? { channel: { connectionId: "k1", ...(rng.chance(0.3) ? { remoteHostId: "h1", notifyPhone: rng.chance(0.5) } : {}) } } : {}),
    ...(rng.chance(0.3) ? { schedules: [{ id: "s1", ...(rng.chance(0.3) ? { notify: false } : {}), ...(rng.chance(0.2) ? { deliver: { to: rng.pick(["none", "chat"]) } } : {}) }] } : {}),
    messages: [],
  }));
  const runs = [];
  const count = rng.between(0, 5);
  for (let i = 0; i < count; i++) {
    const chat = rng.pick(chats);
    const status = rng.pick(["Working", "Working", "Completed", "Completed", "Failed", "Stopped", "Error"]);
    const id = "r" + i;
    const run = {
      id,
      chatId: chat.id,
      status,
      time: NOW - rng.between(0, 20) * MIN,
      ...(status === "Working" ? {} : { finished: NOW - rng.between(0, 12) * MIN }),
      ...(rng.chance(0.2) ? { scheduleId: "s1", ...(rng.chance(0.3) ? { notifyTargets: rng.pick([{ mode: "none" }, { mode: "only", devices: ["a"], host: false }]) } : {}) } : {}),
      ...(rng.chance(0.08) ? { trigger: "scheduled" } : {}),
      ...(rng.chance(0.06) ? { panelId: "p1" } : {}),
      ...(rng.chance(0.08) ? { proactive: true, ...(rng.chance(0.7) ? { delivery: { chatId: rng.pick(chats).id } } : { delivery: { itemId: "i1" } }) } : {}),
      ...(rng.chance(0.08) ? { notify: false } : {}),
      ...(rng.chance(0.08) ? { noOutput: true } : {}),
      ...(rng.chance(0.15) && !("delivery" in {}) ? { delivery: { chatId: rng.pick(chats).id } } : {}),
      ...(status === "Failed" && rng.chance(0.6) ? { detail: rng.pick(WORDS) } : {}),
      ...(rng.chance(0.2) ? { title: rng.pick(["Morning brief", "Weekly", ""]) } : {}),
      steps: rng.chance(0.6) ? [{ name: rng.pick(["bash", "read_file", "tool_search", "grep"]), label: rng.pick(["Running tests", "Look at src", "", undefined]), status: rng.pick(["Running", "Done"]) }] : [],
    };
    runs.push(run);
    if (status !== "Working" && rng.chance(0.85)) chat.messages.push({ role: "assistant", runId: id, text: rng.pick(WORDS), ...(rng.chance(0.2) ? { botId: rng.pick(bots).id } : {}), ...(rng.chance(0.1) ? { interim: true } : {}) });
    if (rng.chance(0.1)) chat.messages.push({ role: "user", runId: id, text: "hello" });
    if (run.proactive && run.delivery?.chatId) chats.find((one) => one.id === run.delivery.chatId)?.messages.push({ proactiveRunId: id, role: "assistant", text: "Offer", alert: { offer: rng.chance(0.7) } });
  }
  const requests = [];
  for (let i = 0; i < rng.between(0, 3); i++) {
    const kind = rng.pick(["permission", "question", "secure", "question"]);
    requests.push({
      id: "q" + i,
      chatId: rng.pick(chatIds),
      ...(rng.chance(0.8) ? { botId: rng.pick(bots).id } : {}),
      kind,
      title: rng.pick(["Run a command", "Which day?", "", "Database password", "x".repeat(300)]),
      ...(kind === "question" && rng.chance(0.6) ? { choices: ["Tue", "Wed"] } : {}),
      ...(rng.chance(0.2) ? { ownerOnly: true } : {}),
      ...(rng.chance(0.1) ? { nodeJob: true, sourceBotName: rng.pick(["Patch", undefined]), sourceHostName: rng.pick(["Studio", undefined]) } : {}),
      ...(rng.chance(0.1) ? { dispatch: true } : {}),
      ...(rng.chance(0.1) ? { review: true } : {}),
      ...(rng.chance(0.3) ? { preview: "git push --force" } : {}),
    });
  }
  const reminders = rng.chance(0.4) ? [{ key: "k" + step, person: rng.pick(["owner", "ana", "bob"]), chatId: rng.pick(chatIds), title: rng.pick(["Patch is waiting", undefined, ""]), body: rng.pick(WORDS), ...(rng.chance(0.3) ? { ownerOnly: true } : {}) }] : [];
  const mentions = rng.chance(0.4) ? [{ id: "m" + step, person: rng.pick(["owner", "ana"]), chatId: rng.pick(chatIds), by: rng.pick(["Ana", " Bob ", "", 5, undefined]), preview: rng.pick(WORDS), ...(rng.chance(0.4) ? { runId: "r0" } : {}) }] : [];
  const tasks = [];
  if (rng.chance(0.6)) {
    tasks.push({ id: "t1", kind: "epic", title: "Launch" });
    tasks.push({ id: "t2", parentId: "t1", title: rng.pick(["Draft the post", undefined, "x".repeat(100)]), status: rng.pick(["review", "blocked", "todo", "in-progress"]), assignee: rng.pick([{ kind: "human", id: "owner" }, { kind: "human", id: "ana" }, { kind: "bot", id: "mira" }]), result: rng.pick(WORDS), problem: rng.pick(WORDS), ...(rng.chance(0.5) ? { chatId: rng.pick(chatIds) } : {}) });
  }
  const widgets = rng.chance(0.4) ? [{ id: "w1", revision: rng.pick([1, 2]), updatedAt: NOW + step * MIN, stale: rng.chance(0.2), items: rng.pick([[1], [2]]), everyMinutes: rng.pick([0, 1, 5]) }] : [];
  return {
    chats,
    bots,
    runs,
    requests,
    reminders,
    mentions,
    tasks,
    projects: [{ id: "pr1", name: "Launch" }],
    homeWidgets: widgets,
    channels: rng.chance(0.7) ? [{ id: "k1", policy: { notifyPhone: rng.chance(0.5) } }] : undefined,
    streams: rng.chance(0.3) ? { c1: true } : {},
    board: [{ id: "i1", alert: { offer: true } }],
  };
}

function scenario(seed) {
  const rng = random(seed);
  const { devices, pushes } = devicesAndRecords(rng);
  const setup = {
    devices,
    pushes,
    team: { members: [{ id: "ana", name: "Ana" }] },
    looks: rng.chance(0.5) ? { patch: { head: "square", palette: "mint", eyes: "dot", colors: [] } } : {},
    name: rng.pick(["Maya's Mac", "", "Studio"]),
    relayUrl: rng.pick(["https://relay.botkins.app", "https://relay.example.com/"]),
    relayEnabled: rng.chance(0.5),
    keys: { a: true, b: true, c: true, d: true, e: true, f: rng.chance(0.5) },
    hasAttention: rng.chance(0.5),
    attention: rng.pick([undefined, { focused: false }, { focused: true }, { focused: true, chatId: "c1" }]),
    people: rng.chance(0.4),
  };
  const steps = [];
  let state = randomState(rng, 0);
  steps.push({ op: "state", state }, { op: "start" });
  for (let step = 1; step <= 6; step++) {
    const roll = rng.next();
    if (roll < 0.15) steps.push({ op: "attention", value: rng.pick([undefined, { focused: true }, { focused: true, chatId: rng.pick(["c1", "c2"]) }, { focused: false }]) });
    if (roll > 0.85) steps.push({ op: "call", fn: "setPresence", args: ["a", rng.chance(0.6), rng.pick(["c1", "c2", null])] });
    else if (roll > 0.7) steps.push({ op: "call", fn: "setActivity", args: [rng.pick(["a", "b", "c"]), rng.pick(["c1", "c2", "bot:mira", "all-botkins"]), rng.chance(0.8) ? rng.pick(TOKENS.slice(5)) : null] });
    else if (roll > 0.6) steps.push({ op: "call", fn: "heard", args: [rng.pick(["a", "b", "c"])] });
    state = randomState(rng, step);
    steps.push({ op: "state", state }, { op: "soon" }, { op: "advance", ms: rng.pick([300, 2_000, 20_000, 61_000, 31 * MIN]) });
  }
  return { name: "random " + seed, setup, steps };
}

/** Calls a phone makes, and what comes of them. */
function calls() {
  const prefs = { replies: true, requests: true, routines: true, previews: true, activities: true, updates: true, spaces: true, goalLetters: false, bots: { mode: "all", ids: [] }, mutedBots: [] };
  const base = () => {
    const rng = random(5);
    const { devices, pushes } = devicesAndRecords(rng);
    return { devices, pushes: { a: pushes.a, d: pushes.d }, team: {}, looks: {}, name: "Maya's Mac", relayUrl: "https://relay.example.com", relayEnabled: true, keys: { a: true, b: true, c: true, d: true, e: true }, hasAttention: false, people: false };
  };
  const out = [];
  const make = (name, steps, patch = {}) => out.push({ name, setup: { ...base(), ...patch }, steps: steps.map((step) => (step.op ? step : { op: "call", ...step })) });
  const t = (n) => TOKENS[n];
  make("register", [
    { fn: "register", args: ["b", { token: t(1).toUpperCase(), env: "sandbox", cards: "bots", customWidget: false }, { replies: false, bots: { mode: "only", ids: [" mira ", "mira", 5, "x".repeat(200)] } }] },
    { fn: "register", args: ["b", { token: t(1), env: "sandbox", cards: "bots", customWidget: false }, { replies: false, bots: { mode: "only", ids: [" mira ", "mira", 5, "x".repeat(200)] } }] },
    { fn: "register", args: ["c", { token: t(0), env: "nonsense" }, {}] },
    { fn: "register", args: ["c", { token: "zz" }, {}] },
    { fn: "register", args: ["c", { token: t(2), start: "no" }, {}] },
    { fn: "register", args: ["c", { token: t(2), start: t(6) }, null] },
    { fn: "register", args: ["c", { token: t(2), cards: "other" }, { mutedBots: ["x", "x"] }] },
    { fn: "setPrefs", args: ["c", { previews: false, mutedBots: null, bots: { mode: "weird" } }] },
    { fn: "setPrefs", args: ["f", { previews: false }] },
    { fn: "unregister", args: ["c"] },
    { fn: "setActivity", args: ["a", "c9", t(5)] },
    { fn: "setActivity", args: ["a", "c9", "bad"] },
    { fn: "setActivity", args: ["a", "", t(5)] },
    { fn: "setActivity", args: ["a", 5, t(5)] },
    { fn: "setActivity", args: ["a", "c9", null] },
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ fn: "setActivity", args: ["a", "k" + n, t(n + 4)] })),
    { fn: "setActivity", args: ["zz", "k1", t(5)] },
  ]);
  const state = { chats: [{ id: "c1", botId: "mira", title: "Trip", messages: [{ role: "assistant", runId: "r1", text: "All booked" }] }], bots: [BOTS[0]], runs: [{ id: "r1", chatId: "c1", status: "Completed", time: NOW - MIN, finished: NOW - 5_000 }], requests: [] };
  make("catch up", [{ op: "state", state }, { fn: "setActivity", args: ["a", "c1", t(5)] }, { op: "advance", ms: 31 * MIN }], { pushes: { a: { ...base().pushes.a, activities: {} } } });
  make("catch up working", [{ op: "state", state: { ...state, runs: [{ ...state.runs[0], status: "Working", finished: undefined }] } }, { op: "start" }, { fn: "setActivity", args: ["a", "c1", t(5)] }, { op: "advance", ms: 1_000 }], { pushes: { a: { ...base().pushes.a, activities: {} } } });
  make("extras", [
    { fn: "wake", args: ["a", false] },
    { fn: "wake", args: ["a", true] },
    { fn: "wake", args: ["zz", true] },
    { fn: "notify", args: ["a", { t: "Hello", m: "There", k: "test" }, { urgent: true, expiration: 60 }] },
    { fn: "notify", args: ["a", { t: "Hello", m: "There", k: "reply", c: "c1", s: "x", p: "y" }, { collapse: "thing" }] },
    { fn: "notify", args: ["zz", { t: "x" }, {}] },
    { fn: "teamJoin", args: [{ id: "j1", person: "Sam" }] },
    { fn: "teamJoin", args: [{ id: "j2", name: "Pat" }] },
    { fn: "teamJoin", args: [{ id: "j3" }] },
    { fn: "goalLetter", args: [{ goalId: "g1", date: "2026-05-01", goalTitle: "Run", nextStep: "Lace up" }] },
    { fn: "goalLetter", args: [{ goalId: "g1", date: "2026-05-01", title: "**Run**", preview: "" }] },
    { fn: "goalLetter", args: [{ goalId: "g1" }] },
    { fn: "goalLetter", args: [null] },
    { fn: "sealTest", args: ["a"] },
    { fn: "sealTest", args: ["zz"] },
    { fn: "view", args: ["a"] },
    { fn: "view", args: ["zz"] },
    { fn: "status", args: [] },
    { fn: "forget", args: ["a"] },
  ], { pushes: { a: { ...base().pushes.a, prefs: { ...prefs, goalLetters: true } }, d: base().pushes.d } });
  return out;
}

export async function generate() {
  const scenarios = [...calls()];
  for (let seed = 1; seed <= 90; seed++) scenarios.push(scenario(seed));
  const cases = [];
  for (const one of scenarios) cases.push({ name: one.name, setup: one.setup, steps: one.steps, out: await play(one) });
  return cases;
}
