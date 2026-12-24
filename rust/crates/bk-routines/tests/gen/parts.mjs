// Golden vectors for the parts that read a state: quiet hours, the Runs list of a routine and what the reminders say is waiting.
import { load, record, ms } from "./lib.mjs";

const notify = await load("notify.mjs");
const routineRuns = await load("link/routine-runs.mjs");
const reminders = await load("reminders.mjs");
const spaces = await load("spaces.mjs");

function quiet() {
  const windows = [
    undefined, null, { enabled: false, from: "22:00", to: "07:00" }, { enabled: true, from: "22:00", to: "07:00" }, { enabled: true, from: "09:00", to: "17:00" }, { enabled: true, from: "09:00", to: "09:00" },
    { enabled: true, from: "00:00", to: "23:59" }, { enabled: true, from: "23:30", to: "00:30" }, { enabled: true, from: "bad", to: "07:00" },
  ];
  const instants = ["2026-03-02T00:00:00Z", "2026-03-02T06:59:00Z", "2026-03-02T07:00:00Z", "2026-03-02T09:00:00Z", "2026-03-02T16:59:00Z", "2026-03-02T17:00:00Z", "2026-03-02T22:00:00Z", "2026-03-02T23:45:00Z", "2026-03-08T07:30:00Z", "2026-11-01T05:30:00Z"];
  const out = [];
  for (const window of windows) for (const at of instants) for (const zone of ["UTC", "America/New_York", "Asia/Kolkata"])
    out.push({ quiet: window ?? null, at: ms(at), zone, out: notify.inQuietHours(window, new Date(ms(at)), zone) });
  return out;
}

function lines() {
  const texts = ["", "hello", "# Title\nbody", "\n\n  > quoted\nx", "**bold** text", "- item one\n- item two", "```js\ncode\n```", "   ", "x".repeat(200), "é".repeat(150), null, undefined, 5, "a\nb"];
  const out = [];
  for (const text of texts) for (const max of [140, 10, 2]) out.push({ text: text ?? null, undef: text === undefined, max, out: notify.firstLine(text, max) });
  return out;
}

const chats = [
  { id: "r1", botId: "b1", title: "Routine · Morning", time: 1, schedules: [{ id: 1, routine: true, name: "Morning", notify: true }], messages: [
    { role: "user", text: "go", runId: "x1", time: 1 }, { role: "assistant", text: "interim", runId: "x2", interim: true, time: 2 }, { role: "assistant", text: "Done: all good", runId: "x2", time: 3 },
    { role: "assistant", text: "Late reply", runId: "x7", time: 9 },
  ] },
  { id: "r2", botId: "b1", title: "Plain", time: 1, schedules: [{ id: 1, cron: "* * * * *" }], messages: [] },
  { id: "r3", botId: "b2", title: "Quiet", time: 1, schedules: [{ id: 4, routine: true, name: "Quiet", notify: false }], messages: [] },
];
const runs = [
  { id: "x1", chatId: "r1", scheduleId: 1, status: "Working", time: 10, trigger: "manual", steps: [{ id: "s1", name: "Script", output: "partial" }] },
  { id: "x2", chatId: "r1", scheduleId: 1, status: "Completed", time: 20, finished: 30, detail: "ok", model: { model: "m-1" }, usage: { input: 5, output: 7, cacheRead: 1, cacheWrite: 2, cost: 0.25 }, delivery: { to: "feed" }, steps: [{ id: "a" }, { id: "b" }] },
  { id: "x3", chatId: "r1", scheduleId: 1, status: "Stopped", time: 40, ending: "stopped" },
  { id: "x4", chatId: "r1", scheduleId: 1, status: "Interrupted", time: 50, ending: "interrupted", detail: "d".repeat(500) },
  { id: "x5", chatId: "r1", scheduleId: 1, status: "Needs you", time: 60, ending: "timed-out", script: { exitCode: null, timedOut: true } },
  { id: "x6", chatId: "r1", scheduleId: 1, status: "Needs you", time: 70, ending: "failed", script: { exitCode: 3 }, steps: [{ id: "s2", name: "Script", more: true, output: "short" }] },
  { id: "x7", chatId: "r1", scheduleId: 1, status: "Completed", time: 80, finished: 85, noOutput: true, usage: { input: 0, output: 0 } },
  { id: "x8", chatId: "r1", scheduleId: 1, status: "Completed", time: 90, silent: true },
  { id: "x9", chatId: "r1", scheduleId: 1, status: "Completed", time: 95, reaction: true },
  { id: "x10", chatId: "r1", scheduleId: 1, status: "Completed", time: 96, reaction: true, revealed: true },
  { id: "x11", chatId: "r1", scheduleId: 2, status: "Completed", time: 97 },
  { id: "x12", chatId: "r2", scheduleId: 1, status: "Completed", time: 98 },
  { id: "x13", chatId: "r1", scheduleId: 1, status: "Completed", time: 99, trigger: "scheduled", script: { exitCode: 0 }, usage: { cost: Number.NaN } },
];

function routineRunCases() {
  const state = { chats, runs };
  const list = [];
  for (const id of ["r1", "r2", "r3", "nope"]) for (const limit of [undefined, null, 0, 1, 2, "3", 1.5, -1, 600, "x"])
    list.push({ chat: id, limit: limit ?? null, ...record(() => routineRuns.routineRuns(state, id, limit)) });
  const detail = [];
  for (const run of [...runs.map((r) => r.id), "nope"]) for (const withReader of [false, true])
    detail.push({ chat: "r1", run, withReader, ...record(() => routineRuns.routineRunDetail(state, "r1", run, withReader ? (runId, stepId) => ({ output: `full:${runId}:${stepId}` }) : undefined)) });
  detail.push({ chat: "nope", run: "x1", withReader: false, ...record(() => routineRuns.routineRunDetail(state, "nope", "x1")) });
  return { chats, runs, list, detail };
}

function waitingCases() {
  const now = ms("2026-03-02T12:00:00Z");
  const min = 60_000;
  const state = {
    bots: [{ id: "b1", name: "Pip" }, { id: "b2", name: "" }],
    chats: [
      { id: "c1", botId: "b1", title: "Plan the trip", time: 1, schedules: [{ id: 1, routine: true, name: "Trip", notify: true }] },
      { id: "c2", botId: "b1", title: "Quiet one", time: 1, schedules: [{ id: 2, routine: true, notify: false }] },
      { id: "c3", botId: "b2", title: "# Big\nline", time: 1 },
      { id: "c4", botId: "b1", title: "Work", time: 1 },
    ],
    runs: [
      { id: "u1", chatId: "c1", status: "Needs you", ending: "failed", scheduleId: 1, time: now - 40 * min, finished: now - 30 * min, detail: "The script failed.\nMore." },
      { id: "u2", chatId: "c2", status: "Needs you", ending: "failed", scheduleId: 2, time: now - 40 * min, finished: now - 30 * min },
      { id: "u3", chatId: "c3", status: "Interrupted", time: now - 3 * 60 * min, steps: [{ status: "Running" }, { status: "Running" }, { status: "Done" }] },
      { id: "u4", chatId: "c4", status: "Interrupted", time: now - 3 * 60 * min, steps: [{ status: "Running" }] },
      { id: "u5", chatId: "c4", status: "Completed", time: now - 2 * 60 * min },
      { id: "u6", chatId: "c1", status: "Needs you", taskId: "t1", time: now - 10 * min, finished: now - 5 * min },
      { id: "u7", chatId: "c1", status: "Needs you", ending: "failed", scheduleId: 1, time: now - 30 * 60 * min, finished: now - 30 * 60 * min },
      { id: "u8", chatId: "c3", status: "Needs you", ending: "failed", taskId: "t2", time: now - 90 * min, finished: now - 80 * min, title: "Report" },
    ],
  };
  const requests = [
    { id: "q1", chatId: "c1", kind: "ask", title: "Which hotel?", time: now - 20 * min },
    { id: "q2", chatId: "c3", kind: "permission", title: "", time: now - 20 * min },
    { id: "q3", chatId: "c4", botId: "b1", kind: "secure", title: "Key\nplease", createdAt: now - 20 * min },
    { id: "q4", chatId: "c1", kind: "ask", title: "Too fresh", time: now - 5 * min },
    { id: "q5", chatId: "c1", kind: "ask", title: "No time" },
    { id: "q6", chatId: "nope", kind: "ask", title: "", time: now - 60 * min },
  ];
  const scopes = { all: { request: () => true, run: () => true }, narrow: { request: (r) => r.kind !== "secure", run: (r) => !r.taskId } };
  const out = [];
  for (const [name, scope] of Object.entries(scopes)) for (const list of [requests, undefined])
    out.push({ scope: name, withRequests: list !== undefined, now, ...record(() => reminders.waiting(state, list, now, scope)) });
  return { state, requests, out };
}

function panelCases() {
  const asks = [
    ["one", "two", "three", "four"], [], ["", "  ", "x"], ["a\nb\tc", "  spaced   out  "], ["x".repeat(100)], ["\u0000hidden\u202etext"], ["é".repeat(70)], "text", null, [1], ["ok", null], undefined, {},
    ["a\u2028b", "\u0085lead"], [" ", "\n"], ["😀".repeat(40)],
  ].map((value) => ({ value: value ?? null, undef: value === undefined, ...record(() => spaces.cleanAsks(value)) }));
  const big = Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["k" + i, i]));
  const states = [{}, { a: 1 }, [], null, "x", 5, big, { a: "x".repeat(70000) }, { a: "x".repeat(60000) }, { nested: { list: [1, 2, 3] } }, undefined]
    .map((value) => ({ value: value ?? null, undef: value === undefined, ...record(() => spaces.checkedState(value)) }))
    // A long text is kept as its length: `fill` is `{ a: "x".repeat(fill) }`, and an answer that is the same state says so.
    .map((state) => (typeof state.value?.a === "string" && state.value.a.length > 1000 ? { fill: state.value.a.length, ...(state.err ? { err: state.err } : { same: true }) } : state));
  return { asks, states };
}

export async function generate() {
  return { quiet: quiet(), lines: lines(), runs: routineRunCases(), waiting: waitingCases(), panels: panelCases() };
}
