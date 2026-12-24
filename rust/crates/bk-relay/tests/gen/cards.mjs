// Vectors for cards.mjs: every exported function on ordinary and awkward input.
import { askDetail, askOf, botCard, cardMarks, cardOver, cardRows, clipText, defaultLook, endedWord, firstLine, graphemes, lastBeat, latestThought, nextExpiry, rowTitle, stepKind, stepWords, taskTitleOf, looksDangerous, sealedLength } from "../../../../../mobile/link-host/cards.mjs";
import { answer, MIN, NOW, random } from "./lib.mjs";

const TEXTS = [
  "", " ", "Fix login refresh", "  padded  ", "# Heading\nbody", "###### six\nx", "####### seven", "#nospace", "**bold** and `code` and ~~gone~~ _it_", "[a link](https://x.test/a_b) after",
  "\n\n  second line\nthird", "x".repeat(179), "x".repeat(180), "x".repeat(181), "é".repeat(200), "😀".repeat(100), "👨‍👩‍👧‍👦 family " + "x".repeat(170), "🇨🇦🇺🇸🇫🇷 flags", "e\u0301".repeat(100), "a\u200db", "\u00a0nbsp\u00a0", "\ufeffbom", "tab\tinside", "Mixed: line one.\nline two.",
  "MEDIA:/tmp/a.png", "[SILENT]", "  [SILENT]  ", "New chat", "chat", "Chat", "NEW CHAT", "1. ```code``` after", "```\nunclosed fence", "a.b.c", "It works! Now what? Maybe", "Done.", "Wait... what", "Quoted \"text.\" more", "x".repeat(600),
];
const STEP_NAMES = ["bash", "Bash", "powershell", "read_file", "view", "cat", "str_replace_editor", "write_file", "edit", "grep", "glob", "web_fetch", "browser_navigate", "task", "subagent", "github.create_issue", "mcp/server.read_file", "mcp__server__do_thing", "some-tool_name", "x.y/z", "", "tool_search", "tool_get", "TOOLSEARCH", "tool_call", "a__b__c", "__", "weird name", "name:with:colons"];
const LABELS = ["Searched for renew(", "Running npm test", "Check the logs", "Check src/a.ts", "Make a list.", "Édit things", "https://x.test", "run --force now", "ok", "Fix", "", "A sentence that is rather long and goes on and on for a while without any marks at all", "Install deps (npm)"];

export function generate() {
  const cases = [];
  const add = (name, args, run) => cases.push({ fn: name, args, ...answer(run) });
  for (const text of TEXTS) {
    add("graphemes", [text], () => graphemes(text));
    for (const max of [1, 2, 5, 40, 60, 140, 180]) add("clipText", [text, max], () => clipText(text, max));
    add("firstLine", [text], () => firstLine(text));
    add("latestThought", [text], () => latestThought(text));
    add("latestThought", [text, 20], () => latestThought(text, 20));
  }
  for (const value of [null, 5, true, [1], { a: 1 }]) {
    add("clipText", [value, 10], () => clipText(value, 10));
    add("firstLine", [value], () => firstLine(value));
  }
  for (const name of STEP_NAMES) add("stepKind", [name], () => stepKind(name));
  add("stepKind", [null], () => stepKind(null));
  for (const name of STEP_NAMES) for (const label of LABELS) add("stepWords", [{ name, label }], () => stepWords({ name, label }));
  add("stepWords", [{}], () => stepWords({}));
  add("stepWords", [{ name: "bash", label: undefined }], () => stepWords({ name: "bash" }));
  for (const id of ["", "a", "patch", "mira", "😀bot", "x".repeat(40), null, 7]) add("defaultLook", [id], () => defaultLook(id));
  const base = { id: "q", chatId: "c", botId: "b" };
  const requests = [
    undefined, null, { ...base, kind: "permission", title: "Run a command", preview: "pip install x", remember: "pip" }, { ...base, kind: "permission", title: "Run", preview: "git push --force origin main" },
    { ...base, kind: "permission", title: "Delete the file" }, { ...base, kind: "permission", label: "format disk" }, { ...base, kind: "permission", preview: "rm -rf build" }, { ...base, kind: "permission", preview: "rm -fr x" }, { ...base, kind: "permission", preview: "DROP TABLE users" },
    { ...base, kind: "permission", preview: "git reset --hard" }, { ...base, kind: "permission", preview: "git clean -fd" }, { ...base, kind: "permission", preview: "dd if=/dev/zero" }, { ...base, kind: "permission", preview: "push -f" }, { ...base, kind: "permission", preview: "formatted text" }, { ...base, kind: "permission", preview: "deleted" },
    { ...base, kind: "permission", title: "Dispatch", dispatch: true, remember: "x" }, { ...base, kind: "permission", review: true }, { ...base, kind: "question", group: true },
    { ...base, kind: "question", title: "Which day?", choices: ["Tue 10:00", "Wed 2:00"] }, { ...base, kind: "question", title: "Which day?", choices: [" Tue 10:00 ", "Wed 2:00"], freeform: true }, { ...base, kind: "question", title: "Anything else?" },
    { ...base, kind: "question", title: "Which?", choices: ["a", "b", "c", "d"] }, { ...base, kind: "question", title: "Which?", choices: ["Staging — safe to break, and nobody uses it and it goes on"] }, { ...base, kind: "question", title: "Which?", choices: ["a\nb"] }, { ...base, kind: "question", title: "Which?", choices: ["a", 5] },
    { ...base, kind: "question", title: "Which?", choices: [" "] }, { ...base, kind: "question", title: "Which?", choices: ["x".repeat(40)] }, { ...base, kind: "question", title: "Which?", choices: ["x".repeat(41)] }, { ...base, kind: "question", questions: [{}, {}], title: "Several" }, { ...base, kind: "question", questions: [{}], title: "One", choices: ["a"] },
    { ...base, kind: "form", title: "Sign in" }, { ...base, kind: "secure", title: "Database password" }, { ...base, kind: "permission", title: "# Heading\n**bold**", preview: "x".repeat(300) }, { ...base, kind: "question", title: "", choices: [] },
    { ...base, kind: "permission", title: "T", remember: "r", preview: "ls" }, { ...base, kind: "question", title: "Q", choices: ["one"], freeform: true }, { ...base, kind: "permission", title: "😀".repeat(80) },
  ];
  for (const request of requests) {
    add("askOf", [request ?? null], () => askOf(request));
    if (request) add("askDetail", [request], () => askDetail(request));
    if (request) add("looksDangerous", [request], () => looksDangerous(request));
  }
  const runs = [
    { status: "Completed" }, { status: "Stopped" }, { status: "Interrupted" }, { status: "Failed", detail: "stalled out" }, { status: "Failed", detail: "Timed out after a while" }, { status: "Failed", detail: "It did not finish in time" }, { status: "Failed", detail: "took too long" }, { status: "Failed", detail: "no answer for 5 min" },
    { status: "Failed", detail: "boom" }, { status: "Failed" }, { status: "Failed", ending: "timed-out" }, { status: "Completed", ending: "stopped" }, { status: "Failed", ending: "interrupted" }, { status: "Failed", ending: "stopped" }, { status: "Failed", ending: "weird" }, { status: "Needs you" }, { status: "Failed", detail: "no event for 10" },
    { time: 5, steps: [{ started: 9 }, { finished: 12 }, { started: "7" }] }, { time: "x" }, { time: 4, steps: [{ started: 10, finished: 3 }] }, {},
  ];
  for (const run of runs) {
    add("endedWord", [run], () => endedWord(run));
    add("lastBeat", [run], () => lastBeat(run));
  }
  for (const [chat, bot, task] of [[{ title: "Fix it" }, "Patch", "Task"], [{ title: "New chat" }, "Patch", "Task"], [{ title: "Chat" }, "Patch", ""], [{}, "", ""], [{ title: "" }, "Chat", "New chat"], [null, "B", ""], [{ title: "x".repeat(300) }, "y", "z"], [{ title: "  " }, undefined, "A task"]]) add("rowTitle", [chat, bot, task], () => rowTitle(chat, bot, task));
  for (const detail of [{ c: [] }, { c: [{ id: "a", t: "x", l: "y" }] }, { c: [{ id: "a", t: "é".repeat(100), l: "y" }] }]) add("sealedLength", [detail], () => sealedLength(detail));

  // Whole states: a seeded draw of Botkins, chats, turns, requests and words.
  for (let seed = 1; seed <= 420; seed++) {
    const r = random(seed);
    const state = draw(r, seed);
    const { pick, chance } = r;
    const hidden = state.chats.filter(() => chance(0.15)).map((chat) => chat.id);
    const looks = Object.fromEntries(state.bots.filter(() => chance(0.4)).map((bot) => [bot.id, pick([{ head: "luna", palette: "sun", eyes: "round" }, { head: "pip", colors: ["#111111", "#222222", "#333333", "#444444"] }, { head: "toast", colors: ["#111111"] }, { palette: "x" }, {}])]));
    const now = NOW + pick([0, 0, 0, 20 * MIN, 45 * MIN, 3 * 60 * MIN]);
    const visible = (chat) => !hidden.includes(chat.id);
    const look = (id) => looks[id];
    const botId = chance(0.5) ? null : pick(state.bots).id;
    const previews = !chance(0.2);
    cases.push({ fn: "botCard", args: [state, botId, { previews, now, hidden, looks }], ...answer(() => {
      const card = botCard(state, botId, { previews, now, visible, look });
      return card && { ...card, marks: cardMarks(card.state, card.detail), over: cardOver(card.state) };
    }) });
    cases.push({ fn: "cardRows", args: [state, botId, { now, hidden }], ...answer(() => {
      const rows = cardRows(state, botId, { now, visible });
      return { rows: rows.map((row) => ({ chat: row.chat.id, run: row.run?.id, request: row.request?.id, asked: row.asked, working: row.working, ended: row.ended, staleAt: row.staleAt })), next: nextExpiry(rows) };
    }) });
    if (seed <= 60) {
      const chat = pick(state.chats);
      const run = pick(state.runs);
      add("taskTitleOf", [state, chat, run], () => taskTitleOf(state, chat, run));
    }
  }
  return cases;
}

const BOT_NAMES = ["Patch", "Mira", "New chat", "A very long Botkin name that goes past the limit by a lot", "😀 Emoji", "", undefined, "Sol"];
const TITLES = ["Fix login refresh", "Review PR #212", "New chat", "", undefined, "Plan next week", "A much longer title for a chat that needs cutting down for the card to fit", "😀".repeat(40), "Chat"];
const REPLIES = ["**Done:** the changelog lists 0.16.\n\nMore below.", "[SILENT]", "Finished.", "x".repeat(400), "# Title\nbody", "", "Wrote it to a file."];
const THOUGHTS = ["", "The bug shows after a cold start. If the retry waits", "Short. So", "x".repeat(300), "Plan: check `renew()` first.", "```code\nmore```\nThen the fix."];

function draw(r, seed) {
  const { pick, chance, between } = r;
  const bots = Array.from({ length: between(1, 3) }, (_, at) => {
    const bot = { id: ["patch", "mira", "sol"][at], name: pick(BOT_NAMES) };
    if (chance(0.3)) bot.model = { provider: pick(["claude", "copilot", "chatgpt"]), model: pick(["claude-fable-5-2", "gpt-5.5", "x".repeat(70)]) };
    if (chance(0.3)) bot.look = { head: "muse", palette: "dusk" };
    return bot;
  });
  const chats = [];
  const runs = [];
  const requests = [];
  const streams = {};
  const intents = {};
  const thinking = {};
  const active = [];
  for (let at = 0, n = between(1, 6); at < n; at++) {
    const id = "c" + at;
    const chat = { id, botId: pick(bots).id, title: pick(TITLES), messages: [] };
    if (chance(0.1)) chat.botIds = ["patch", "mira"];
    if (chance(0.05)) chat.temporary = true;
    if (chance(0.05)) chat.panelId = "p";
    if (chance(0.15)) chat.model = { provider: "copilot", model: "gpt-5.5" };
    chats.push(chat);
    const kind = pick(["working", "working", "done", "failed", "stopped", "none", "old", "stale", "interim"]);
    const run = { id: "r" + at, chatId: id, time: NOW - between(1, 40) * MIN };
    if (kind !== "none") runs.push(run);
    if (kind === "working" || kind === "stale" || kind === "interim") {
      run.status = "Working";
      if (chance(0.7)) run.steps = Array.from({ length: between(0, 5) }, (_, n) => ({ id: "s" + n, name: pick(STEP_NAMES), label: pick(LABELS), status: pick(["Done", "Running", "Failed", "Error"]), started: run.time + n * 1000, ...(chance(0.5) && { finished: run.time + n * 2000 }) }));
      if (chance(0.2)) run.todos = [{ title: "Plan one", status: "pending" }, { title: pick(LABELS), status: "in_progress" }];
      if (kind !== "stale") {
        if (chance(0.5)) streams[id] = "";
        if (chance(0.2)) intents[id] = pick(["Reading the logs", "", "x".repeat(100)]);
        if (chance(0.4)) thinking[id] = pick(THOUGHTS);
        if (chance(0.2)) active.push(id);
      } else run.time = NOW - 20 * MIN;
      if (kind === "interim") chat.messages.push({ role: "assistant", interim: true, runId: run.id, text: pick(["Looking into it.", "MEDIA:/x.png", "[SILENT]", "x".repeat(200), ""]) });
    } else if (kind !== "none") {
      run.status = kind === "done" || kind === "old" ? "Completed" : kind === "stopped" ? "Stopped" : "Failed";
      run.finished = run.time + between(1, 8) * MIN;
      if (kind === "old") { run.time -= 90 * MIN; run.finished -= 90 * MIN; }
      if (chance(0.4)) run.stepCount = 4;
      if (chance(0.6)) chat.messages.push({ role: "assistant", runId: run.id, text: pick(REPLIES) });
    }
    if (chance(0.05)) run.scheduleId = 3;
    if (chance(0.03)) run.trigger = "scheduled";
    if (chance(0.15)) requests.push(pick([{ id: "q" + at, chatId: id, kind: "permission", title: "Run a command", preview: "npm test", remember: "npm" }, { id: "q" + at, chatId: id, kind: "question", title: "Which day?", choices: ["Tue", "Wed"] }, { id: "q" + at, chatId: id, kind: "question", title: "More?", freeform: true }, { id: "q" + at, chatId: id, kind: "permission", title: "Push", preview: "git push --force" }]));
  }
  const state = { bots, chats, runs, requests, streams, intents, thinking, settings: { model: { provider: "claude", model: "claude-fable-5-2" } } };
  if (active.length) state.active = active;
  if (chance(0.3)) state.tasks = [{ id: "t1", title: "A task title", chatId: chats[0]?.id }, { id: "t2", title: "Thread task", threadChatId: chats[1]?.id }];
  if (chance(0.1)) state.runs.push(null);
  if (chance(0.1)) state.runs.push({ id: "rx", chatId: "c0", time: NOW - MIN, status: "Working", panelId: "x" });
  return state;
}
