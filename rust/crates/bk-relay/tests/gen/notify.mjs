// Vectors for desktop/desktop/notify.mjs: quiet hours and first lines on awkward input, `decide` on many seeded events, and the Notifier
// on a fake workspace with a fake Notification class, clicks and button presses included.
import { EventEmitter } from "node:events";
import { Notifier, decide, firstLine, inQuietHours } from "../../../../../desktop/desktop/notify.mjs";
import { answer, random } from "./lib.mjs";

const T0 = Date.UTC(2026, 11, 21, 3, 30, 0);
const ZONES = ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Auckland", "Europe/London"];
const CLOCKS = ["00:00", "07:00", "07:01", "12:00", "21:59", "22:00", "23:59", "03:30", "03:29", "bad", "", "24:00"];
const TEXTS = ["", "Hello there", "# Title\nbody", "> quote\n- list", "  \n\n  second", "`code`", "x".repeat(139), "x".repeat(140), "x".repeat(141), "x" + "😀".repeat(70), "[SILENT]", "  [SILENT] ", "Fix it.\nMore."];

export function generate() {
  const cases = [];
  const add = (fn, args, run) => cases.push({ fn, args, ...answer(run) });
  for (const zone of ZONES) {
    for (const from of CLOCKS) {
      for (const to of CLOCKS) {
        for (const at of [T0, T0 + 3600e3, T0 + 6 * 3600e3, T0 + 18 * 3600e3, T0 + 19.5 * 3600e3]) add("inQuietHours", [{ enabled: true, from, to }, at, zone], () => inQuietHours({ enabled: true, from, to }, new Date(at), zone));
      }
    }
  }
  add("inQuietHours", [{ enabled: false, from: "00:00", to: "23:59" }, T0, "UTC"], () => inQuietHours({ enabled: false, from: "00:00", to: "23:59" }, new Date(T0), "UTC"));
  add("inQuietHours", [null, T0, "UTC"], () => inQuietHours(null, new Date(T0), "UTC"));
  for (const text of TEXTS) for (const max of [140, 10]) add("firstLine", [text, max], () => firstLine(text, max));
  for (const value of [null, undefined, 5, true, ["a"]]) add("firstLine", [value ?? null, 140], () => firstLine(value));
  // `decide` on random events.
  for (let seed = 1; seed <= 1500; seed++) {
    const input = fuzzInput(seed);
    cases.push({ fn: "decide", args: input, ...answer(() => decide(input.event, { ...input.options, now: new Date(input.options.now) })) });
  }
  return { cases, notifier: notifierCases() };
}

function fuzzInput(seed) {
  const r = random(seed * 7919);
  const maybe = (p, make) => (r.chance(p) ? make() : undefined);
  const text = () => r.pick(TEXTS);
  const bot = () => r.pick(["b1", "b2", "b3"]);
  const clean = (value) => JSON.parse(JSON.stringify(value ?? null));
  const prefs = {};
  for (const key of ["replies", "routines", "requests", "reminders", "goalLetters"]) if (r.chance(0.25)) prefs[key] = r.pick([true, false, null, 0, 1]);
  if (r.chance(0.3)) prefs.quietHours = { enabled: r.chance(0.7), from: r.pick(CLOCKS), to: r.pick(CLOCKS) };
  if (r.chance(0.25)) prefs.bots = { mode: r.pick(["all", "only"]), ids: r.pick([[], ["b1"], ["b2", "b3"]]) };
  if (r.chance(0.2)) prefs.mutedBots = r.pick([["b1"], ["b2"], []]);
  const settings = maybe(0.8, () => ({ notifications: prefs }));
  const type = r.pick(["turn", "turn", "turn", "turn", "request", "request", "reminder", "mention", "joinRequest", "workflow.approval", "workflow.notify", "goal.letter", "other"]);
  const event = { type };
  if (r.chance(0.2)) event.hostName = r.pick(["Mac", "Studio", ""]);
  if (r.chance(0.8)) event.bot = { id: bot(), ...maybe(0.9, () => ({ name: r.pick(["Ada", "Botkins", "Cy"]) })) };
  if (r.chance(0.15)) {
    event.remoteNotifications = { ...maybe(0.5, () => ({ requests: r.pick([true, false]) })), ...maybe(0.4, () => ({ replies: r.pick([true, false]) })), ...maybe(0.4, () => ({ routines: r.pick([true, false]) })), ...maybe(0.4, () => ({ quietHours: { enabled: true, from: r.pick(CLOCKS), to: r.pick(CLOCKS) } })), ...maybe(0.3, () => ({ mutedBots: ["b1"] })), ...maybe(0.3, () => ({ bots: { mode: "only", ids: ["b2"] } })) };
    event.remoteBotId = maybe(0.8, () => bot());
  }
  if (type === "turn") {
    const runId = "r" + r.between(1, 3);
    const run = { id: runId, status: r.pick(["Completed", "Completed", "Completed", "Failed", "Needs you", "Stopped", "Working", "Error"]), title: maybe(0.8, () => r.pick(["Daily digest", "Nightly", ""])), detail: maybe(0.5, text), chatId: maybe(0.6, () => "c9") };
    if (r.chance(0.15)) run.notify = r.pick([false, true]);
    if (r.chance(0.2)) run.scheduleId = r.pick(["s1", "s2", 3, null]);
    if (r.chance(0.15)) run.trigger = "scheduled";
    if (r.chance(0.1)) run.silent = true;
    if (r.chance(0.1)) run.noOutput = r.pick([true, false]);
    if (r.chance(0.12)) run.panelId = "p1";
    if (r.chance(0.2)) run.proactive = true;
    if (r.chance(0.3)) run.delivery = { ...maybe(0.7, () => ({ chatId: "c-del" })), ...maybe(0.2, () => ({ itemId: "i1" })) };
    const messages = [];
    for (let i = 0, n = r.between(0, 4); i < n; i++) messages.push({ role: r.pick(["assistant", "assistant", "user"]), text: text(), runId: r.pick([runId, runId, "r9", undefined]), ...maybe(0.2, () => ({ interim: true })), ...maybe(0.5, () => ({ botId: bot() })) });
    const schedules = r.chance(0.6) ? [{ id: "s1", ...maybe(0.4, () => ({ notify: r.pick([true, false]) })), ...maybe(0.3, () => ({ deliver: { to: r.pick(["none", "chat", "host"]) } })) }, { id: 3 }] : undefined;
    event.chat = { id: maybe(0.9, () => "c1"), title: maybe(0.7, () => r.pick(["Planning", "", "Ideas"])), botId: maybe(0.8, () => bot()), messages, ...(schedules && { schedules }), ...maybe(0.1, () => ({ temporary: true })) };
    if (r.chance(0.05)) event.chat = null;
    event.run = r.chance(0.97) ? run : null;
    if (event.run?.proactive && r.chance(0.7)) event.alert = { runId, ...maybe(0.5, () => ({ offer: "take" })) };
  } else if (type === "request") {
    event.request = { id: maybe(0.7, () => "q1"), title: maybe(0.8, text), chatId: maybe(0.8, () => "c1"), kind: maybe(0.7, () => r.pick(["permission", "secure", "question"])), ...maybe(0.2, () => ({ group: true })), ...maybe(0.2, () => ({ ownerOnly: true })), ...maybe(0.2, () => ({ askedBy: "m1" })) };
  } else if (type === "reminder") {
    event.reminder = { title: maybe(0.9, () => "Waiting on you"), body: maybe(0.9, text), chatId: maybe(0.6, () => "c2") };
  } else if (type === "mention") {
    event.mention = r.chance(0.9) ? { by: maybe(0.8, () => r.pick(["Sam", "  Pat ", "", 5])), preview: maybe(0.8, text), chatId: maybe(0.8, () => "c3") } : undefined;
  } else if (type === "joinRequest") {
    event.request = { person: maybe(0.6, () => "Alex"), name: maybe(0.8, () => "Alexandra") };
  } else if (type === "workflow.approval") {
    event.workflow = maybe(0.7, () => ({ name: maybe(0.8, () => "Deploy") }));
    event.message = maybe(0.8, text);
  } else if (type === "workflow.notify") {
    event.title = maybe(0.5, () => "Done");
    event.workflow = maybe(0.6, () => ({ name: "Flow" }));
    event.body = maybe(0.8, text);
  } else if (type === "goal.letter") {
    event.title = maybe(0.5, () => "Goal letter");
    event.date = maybe(0.6, () => "Dec 21");
    event.preview = maybe(0.5, text);
    event.headline = maybe(0.6, text);
    event.botId = maybe(0.5, () => bot());
  }
  const resolved = maybe(0.25, () => ({ explicit: r.chance(0.6), silent: r.chance(0.3), host: maybe(0.8, () => r.chance(0.6)), message: maybe(0.5, () => r.pick(["Custom note", ""])) }));
  const state = maybe(0.2, () => ({ bots: [{ id: "b1" }, { id: "b2" }], tasks: [{ id: "t1", chatId: "c1", review: r.pick(["creator", "person", "auto"]), createdBy: "b1", reviewerBotId: maybe(0.5, () => "b2") }] }));
  const options = { settings, focused: r.chance(0.4), now: T0 + r.between(0, 23) * 3600e3, timeZone: r.pick(ZONES), mine: r.chance(0.8), resolved, state };
  return clean({ event, options });
}

// ── The Notifier ───────────────────────────────────────────────────────────────────────────────────

function notifierCases() {
  const realDate = Date;
  const out = [];
  for (let seed = 1; seed <= 500; seed++) {
    const r = random(seed * 104729);
    const input = fuzzInput(seed + 5000);
    const shown = [];
    const calls = [];
    const state = {
      settings: input.options.settings ?? {},
      bots: [{ id: "b1", name: "Ada" }, { id: "b2", name: "Cy" }, { id: "b3" }],
      chats: [{ id: "c-del", messages: [{ proactiveRunId: "r1", alert: { runId: "r1", offer: "take" } }] }],
      board: [{ id: "i1", alert: { runId: "r2", offer: "take" } }],
      tasks: input.options.state?.tasks ?? [],
    };
    const ws = Object.assign(new EventEmitter(), {});
    const workspace = {
      events: { on: (name, fn) => ws.on(name, fn) },
      state,
      proactive: { eligible: (person, botId) => botId !== "b3" },
      notifiesOwner: (chatId) => chatId !== "c-other",
      ...(input.options.resolved && { resolveRoutineTargets: () => input.options.resolved }),
    };
    class Notification {
      static isSupported() {
        return seed % 11 !== 0;
      }
      constructor(options) {
        this.options = options;
        this.handlers = {};
      }
      on(name, fn) {
        this.handlers[name] = fn;
      }
      show() {
        shown.push(this);
      }
    }
    // The clock the notifier reads is fixed: `new Date()` is the moment of the case.
    const moment = input.options.now;
    globalThis.Date = class extends realDate {
      constructor(...args) {
        super(...(args.length ? args : [moment]));
      }
      static now() {
        return moment;
      }
    };
    process.env.TZ = "UTC";
    try {
      const notifier = new Notifier(workspace, {
        Notification,
        focused: () => input.options.focused,
        open: (chatId, requestId) => calls.push({ open: chatId, requestId: requestId ?? null }),
        openSettings: (tab) => calls.push({ settings: tab }),
        act: (alert, chosen) => (calls.push({ act: chosen, alert }), { chatId: "c-act" }),
      });
      const event = input.event;
      const steps = [];
      const send = (name, payload) => steps.push({ name, payload });
      if (event.type === "turn") {
        if (event.chat && event.run) workspace.state.chats.push(event.chat);
        send("turn", { chat: event.chat, run: event.run });
        if (r.chance(0.3)) send("turn", { chat: event.chat, run: event.run });
      } else if (event.type === "request") send("request", { ...event.request, botId: event.bot?.id });
      else if (event.type === "reminder") send("reminder", { ...event.reminder, person: r.pick(["owner", "owner", "m1"]), botId: event.bot?.id });
      else if (event.type === "mention") {
        send("mention", { ...event.mention, person: r.pick(["owner", "owner", "m1"]), runId: r.pick([undefined, "r1", "r2"]) });
        if (r.chance(0.5)) send("turn", { chat: { id: "c1", botId: "b1", messages: [] }, run: { id: "r1", status: "Completed" } });
      } else if (event.type === "workflow.approval" || event.type === "workflow.notify") send(event.type, { workflow: event.workflow, message: event.message, title: event.title, body: event.body });
      else if (event.type === "goal.letter") send("goal.letter", { title: event.title, date: event.date, preview: event.preview, headline: event.headline, botId: event.botId });
      const record = [];
      for (const step of steps) {
        shown.length = 0;
        calls.length = 0;
        ws.emit(step.name, step.payload);
        const notes = shown.map((one) => {
          one.handlers.click?.();
          const clicked = calls.splice(0);
          const buttons = [];
          for (const index of [0, 1]) {
            one.handlers.action?.({}, index);
            buttons.push(calls.splice(0));
          }
          return { options: JSON.parse(JSON.stringify(one.options)), clicked, buttons };
        });
        record.push({ name: step.name, notes });
      }
      out.push({ seed, input: { name: steps[0]?.name, steps, supported: Notification.isSupported(), focused: input.options.focused, now: moment, state, resolved: input.options.resolved ?? null }, out: record });
    } catch (error) {
      out.push({ seed, error: String(error?.message ?? error) });
    } finally {
      globalThis.Date = realDate;
    }
  }
  return out;
}
