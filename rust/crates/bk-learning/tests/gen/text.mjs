import { mod, record, save } from "../lib.mjs";

const TEXTS = [
  "", "   ", "No, that's wrong", "No, I told you to use metric units.", "From now on use Celsius", "Always reply in short answers.", "never use bullets", "Stop using bullet points.",
  "actually, prose please", "Use 24-hour time", "I prefer imperial units", "Going forward give me detailed replies", "that is not what I asked for", "You're wrong, again!",
  "Thanks, that worked", "No bullets.", "no", "No, please always keep replies short", "Wrong. Use fahrenheit", "I already told you to use celsius", "Don't ever send that to Sam",
  "ÜBER wrong CAFÉ", "x".repeat(4100), "Please do not use bullet points!", "correction: use 12-hour clock", "use bullets", "your replies short", "Keep it brief instead",
  "I told you to never email my boss", "wrong recipient, sent it to the wrong person", "That cost me $40 and the wrong address", "nope not that one",
];
const ERRORS = [
  "", "ENOENT: no such file or directory, open '/Users/x/a.txt'", "HTTP 429 https://api.example.com/v1/x?key=1", "Error 404 for id 3f2b8c1e-aaaa-bbbb-cccc-123456789abc",
  "failed with \"quoted part\" and 'other' and `code`", "deadbeefdeadbeefdead too long hex", "timeout after 30000 ms", "C:\\Users\\a\\b.txt not found", "Ünïcode ERROR text", null, undefined, 5,
  "a b c d e f g h i j k l", "!!!", "TypeError: Cannot read properties of undefined (reading 'x')",
];
const SECRETS = [
  "", "no secret here", "key sk-abcdefghijklmnop1234 end", "ghp_abcdefghijklmnopqrst and npm_abcdefghijklmnopqrst", "AKIAABCDEFGHIJKLMNOP", "Bearer abcdefghijkl",
  "password: hunter22222", "token=abcdef123456 and secret = 'zzzzzzzz'", "https://user:pass@example.com/x", "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4", "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----\nunterminated", "ya29.abcdefghijklmnop", "xoxb-1234567890-abcdef", "sk_live_abcdefghijklmnop", "api_key abcdefghi", "short token=ab", 5, null, "AIza" + "a".repeat(35),
];
const SIGNALS = [
  { kind: "correction", text: "No, use metric units please" }, { kind: "preference", text: "From now on always use https://x.com bullets" },
  { kind: "tool_failure", tool: "Web Search!", error: "HTTP 429 at /a/b/c" }, { kind: "error", error: "ENOENT /x/y" }, { kind: "tool_failure" }, { kind: "error" },
  { kind: "correction", text: "" }, { kind: "correction", text: "the and of to" }, { kind: "preference", text: "Ünïcode ÇA va très bien merci beaucoup encore plus longue phrase ici" },
  { kind: "tool_failure", tool: "x".repeat(100), error: "boom" },
];
const BOT = {};
const CHATS = [null, {}, { temporary: true }, { helper: true }, { subagent: true }, { hostDispatch: true }, { panelId: "p" }, { channel: "slack" }, { workflowId: "w" }, { createdBy: "member1" }, { createdBy: "owner" }, { routine: true }, { kind: "routine" }];
const RUNS = [null, {}, { hillClimber: true }, { upkeep: true }, { panelId: 0 }, { proactive: true }, { recovery: { proactiveCheck: true } }, { reaction: "x" }, { scheduleId: 0 }, { taskId: "t" }, { taskReviewId: "t" }, { workflowRunId: "w" }];
const MESSAGES = [null, {}, { from: "bot2" }, { author: { memberId: "m1" } }, { author: { memberId: "owner" } }, { author: {} }];
const STATS = [
  [[], {}, 0, 1000], [[{ kind: "correction", t: 86_400_000, text: "x" }, { kind: "correction", t: 86_400_000 + 5, text: "x" }, { kind: "tool_failure", t: 3 * 86_400_000, tool: "a", error: "e" }, { kind: "preference", t: 4 * 86_400_000, text: "p" }], { "1970-01-02": 10, "1970-01-04": 20, "1970-01-05": 5 }, 0, 6 * 86_400_000],
  [[{ kind: "correction", t: 100, text: "metric units", key: "k1" }], { "1970-01-01": 40 }, 0, 86_400_000], [[{ kind: "error", t: 10, error: "boom" }], null, 0, 100],
];
const WATCH = [null, "metric", "boom|units"];
const SCOPES = [["skill:x", undefined], ["skill", "own"], ["wiki page", undefined], ["bot:b", undefined], ["settings", undefined], ["AGENTS.md", "shared"], ["memory", undefined], ["a/skills/b", undefined], [null, null], ["Wiki", "other"], ["skills/x", undefined]];
const TARGETS = ["memory", "AGENTS.md", "USER.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md", "AGENTS.md: line", "skill:good-name", "skill:Bad", "skill:", "skill:" + "a".repeat(65), "wiki", "", null, undefined, 5, "memory x", "USER.md:y z"];
const MODELS = [{ provider: "a", id: "claude-haiku-5" }, { provider: "a", id: "gpt-mini" }, { provider: "a", id: "x-flash-preview" }, { provider: "a", id: "x-flash", disabled: true }, { provider: "b", id: "luna-1" }, { provider: "a", id: "big-nano" }, { provider: "a", id: "model-lite" }];
const CHOICES = [null, {}, { provider: "a", model: "big" }, { provider: "b", model: "z" }, { provider: "c", model: "q" }];
const ROWS = [
  { v: 1, code: "metric", reason: "owner", evidence: ["a".repeat(64)] }, { v: 1, code: "metric", reason: "repeated", evidence: ["a".repeat(64), "b".repeat(64)] }, { v: 1, code: "metric", reason: "repeated", evidence: ["a".repeat(64)] },
  { v: 1, code: "board", reason: "verified", evidence: ["c".repeat(64)] }, { v: 1, code: "board", reason: "owner", evidence: ["c".repeat(64)] }, { v: 1, code: "metric", reason: "verified", evidence: ["c".repeat(64)] },
  { v: 2, code: "metric", reason: "owner", evidence: ["a".repeat(64)] }, { v: 1, code: "metric", reason: "owner", evidence: ["A".repeat(64)] }, { v: 1, code: "metric", reason: "owner", evidence: ["a".repeat(64)], extra: 1 },
  { v: 1, code: "nope", reason: "owner", evidence: ["a".repeat(64)] }, { v: 1, code: "short", reason: "owner", evidence: [5] }, null, {}, { v: 1, code: "task", reason: "verified", evidence: ["d".repeat(64)] }, { v: 1, code: "profile", reason: "verified", evidence: ["d".repeat(64)] },
];
const QUESTIONS = ["how far is the marathon", "what is the weather forecast", "show my calendar schedule", "list board ideas", "any tasks", "check agents.md profile", "hello", "temperature and time", ""];

export default async function () {
  const hill = await mod("hill-climber.mjs");
  const lessons = await mod("hill-lessons.mjs");
  const list = [];
  for (const text of TEXTS) {
    record(list, "fold", [text], () => hill.fold(text));
    record(list, "classify", [text], () => hill.classify(text));
    record(list, "preference", [text], () => lessons.preference(text));
    record(list, "preference", [text.toLowerCase()], () => lessons.preference(text.toLowerCase()));
    record(list, "repairLabel", [hill.fold(text)], () => hill.repairLabel(hill.fold(text)));
    record(list, "proactiveRule", [text], () => hill.proactiveRule(text));
    record(list, "matchingSlots", [hill.fold(text)], () => lessons.matchingSlots(hill.fold(text)));
  }
  for (const q of QUESTIONS) record(list, "matchingSlots", [q], () => lessons.matchingSlots(q));
  for (const error of ERRORS) record(list, "errorClass", [error], () => hill.errorClass(error));
  for (const text of SECRETS) record(list, "scrub", [text], () => hill.scrub(text));
  for (const signal of SIGNALS) record(list, "patternKey", [signal], () => hill.patternKey(signal));
  for (const code of ["metric", "imperial", "celsius", "24-hour", "bullets", "board", "task", "profile", "nope", ""]) {
    record(list, "slotFor", [code], () => lessons.slotFor(code));
    record(list, "guidance", [code], () => lessons.guidance(code));
  }
  for (const row of ROWS) for (const slot of ["units", "board", "task", "profile", "format", "length", null]) record(list, "validLesson", [row, slot], () => lessons.validLesson(row, slot));
  for (const value of [[], { a: 1 }, "x", null, 5, ["é", "😀"]]) record(list, "fingerprint", [value], () => lessons.fingerprint(value));
  for (const chat of CHATS) for (const run of RUNS) for (const message of MESSAGES) {
    record(list, "botWritten", [chat, run, message, false], () => hill.botWritten(chat, run, message, false));
  }
  for (const chat of CHATS.slice(0, 3)) for (const message of MESSAGES.slice(0, 2)) record(list, "botWritten", [chat, {}, message, true], () => hill.botWritten(chat, {}, message, true));
  for (const [signals, turns, from, to] of STATS) {
    for (const watch of WATCH) record(list, "windowStats", [signals, turns, from, to, watch], () => hill.windowStats(signals, turns, from, to, watch ? new RegExp(watch, "") : undefined));
  }
  const win = (turns, friction, rate, watched) => ({ turns, friction, rate, ...(watched === undefined ? {} : { watched, watchedRate: watched === null ? null : watched }) });
  const windows = [win(0, 0, null), win(10, 2, 20), win(40, 0, 0), win(40, 4, 10), win(40, 8, 20), win(35, 3, 8.6), win(100, 1, 1), win(50, 5, 10, 3), win(50, 5, 10, 0), win(50, 5, 10, 5), win(50, 0, 0, 0), win(60, 6, 10, 2)];
  for (const before of windows) for (const after of windows) for (const watch of [false, true]) record(list, "judge", [before, after, watch, 30], () => hill.judge(before, after, watch ? /x/ : undefined, 30));
  for (const [target, explicit] of SCOPES) record(list, "scopeOf", [target ?? null, explicit ?? null], () => hill.scopeOf(target ?? null, explicit ?? null));
  for (const target of TARGETS) {
    record(list, "ownTarget", [target ?? null], () => hill.ownTarget(target));
  }
  for (const choice of CHOICES) record(list, "cheapModel", [choice, MODELS], () => hill.cheapModel(choice, MODELS));
  record(list, "cheapModel", [{ provider: "a", model: "z" }, null], () => hill.cheapModel({ provider: "a", model: "z" }, null));
  for (const value of [undefined, null, 0, 1, 3, 10, 11, 2.5, "4", "x", -1, true]) {
    record(list, "maxChangesField", [value === undefined ? "__undefined" : value], () => hill.maxChangesField(value === "__undefined" ? undefined : value));
  }
  save("text", list);
}
