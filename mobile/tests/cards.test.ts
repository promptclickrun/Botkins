// One Live Activity per Botkin: the plain rules in link-host/cards.mjs, which the computer and the
// phone both use (docs/live-cards.md).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askDetail, askOf, BOT_NAME_MAX, botCard, CARD_ENVELOPE, CARD_HEARTBEAT_MS, CARD_LINGER_MS, CARD_PAYLOAD_MAX, cardMarks, cardOver, cardRows, clipText, DANGER, defaultLook, graphemes, latestThought, ROW_STATUS_MAX, ROW_TITLE_MAX, rowTitle, SEALED_MAX, sealedLength, stepKind, stepWords } from "../link-host/cards.mjs";
import { buildPushKeyEntries, collectPushPairings } from "../src/state/pushKeys";
import { newKeyPair, b64u } from "../src/link/crypto";
import { pushKeyOf } from "../src/link/client";
import { originalHeadIds } from "../link-host/botkin-heads.mjs";
import { baseParts } from "../link-host/parts.mjs";
import { scopePartsForHost } from "../src/state/unified";
import { looksDangerous } from "../src/features/chat/request/logic";

const NOW = 1_795_200_000_000;
const MIN = 60_000;

test("a dispatch opens the full request from a notification or Live Activity", () => {
  const request = { id: "r", chatId: "c", kind: "permission", title: "Dispatch", dispatch: true, remember: "bot pair" };
  assert.equal(askOf(request), "open");
  assert.equal(askDetail(request).k, "open");
  assert.equal(askDetail(request).rm, undefined);
});

/** A computer's state with one Botkin ("patch") and a few chats in different states. */
function world() {
  return {
    bots: [
      { id: "patch", name: "Patch", model: { provider: "claude", model: "claude-fable-5-2" } },
      { id: "mira", name: "Mira" },
    ],
    chats: [
      { id: "login", botId: "patch", title: "Fix login refresh", messages: [] },
      { id: "pr", botId: "patch", title: "Review PR #212", model: { provider: "copilot", model: "gpt-5.5" }, messages: [] },
      { id: "log", botId: "patch", title: "Update changelog", messages: [{ role: "assistant", runId: "r-log", text: "**Done:** the changelog lists 0.16.\n\nMore below." }] },
      { id: "old", botId: "patch", title: "An old one", messages: [] },
      { id: "group", botId: "patch", botIds: ["patch", "mira"], title: "Group", messages: [] },
      { id: "week", botId: "mira", title: "Plan next week", messages: [] },
    ],
    runs: [
      { id: "r-login", chatId: "login", status: "Working", time: NOW - 2 * MIN, steps: [
        { id: "1", name: "grep", label: "Searched for renew(", status: "Done", started: NOW - 110_000 },
        { id: "2", name: "edit", label: "Edited src/auth/session.ts", status: "Done", started: NOW - 80_000 },
        { id: "3", name: "bash", label: "Running npm test", status: "Running", started: NOW - 12_000 },
      ] },
      { id: "r-pr", chatId: "pr", status: "Working", time: NOW - 31_000, steps: [] },
      { id: "r-log", chatId: "log", status: "Completed", time: NOW - 10 * MIN, finished: NOW - 9 * MIN },
      { id: "r-old", chatId: "old", status: "Completed", time: NOW - 90 * MIN, finished: NOW - 80 * MIN },
      { id: "r-group", chatId: "group", status: "Working", time: NOW - MIN },
      { id: "r-routine", chatId: "login", status: "Working", time: NOW, scheduleId: 3 },
      { id: "r-week", chatId: "week", status: "Working", time: NOW - 3 * MIN },
    ],
    requests: [] as any[],
    // The computer runs these turns now (an empty stream: no reply written yet).
    streams: { login: "", pr: "", week: "", group: "" } as Record<string, string>,
    thinking: { login: "The bug shows after a cold start. If the retry waits for the first renew, the token rotates once. So the fix is" } as Record<string, string>,
    intents: {} as Record<string, string>,
  };
}

test("the phone and the computer call the same commands risky", () => {
  assert.equal(DANGER.source, /\brm\s+(-\w*r\w*f|-\w*f\w*r|--recursive\s+--force|--force\s+--recursive)\b|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bpush\b[^\n]*(\s-f\b|--force)|\bforce[- ]push|\bdelete\b|\bformat\b|\bmkfs\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f/i.source);
  for (const preview of ["git push --force origin main", "rm -rf build", "ls -la", "npm test"]) {
    const request = { id: "q", chatId: "c", botId: "b", kind: "permission" as const, title: "Run a command", preview };
    assert.equal(askOf(request) === "risky", looksDangerous(request), preview);
  }
});

test("a request's buttons away from the app", () => {
  const base = { id: "q", chatId: "c", botId: "b" };
  assert.equal(askOf({ ...base, kind: "permission", title: "Run a command", preview: "pip install qdrant-client" }), "approve");
  assert.equal(askOf({ ...base, kind: "permission", title: "Run a command", preview: "git push --force origin fix" }), "risky");
  assert.equal(askOf({ ...base, kind: "question", title: "Which day?", choices: ["Tue 10:00", "Wed 2:00"] }), "question");
  assert.equal(askOf({ ...base, kind: "question", title: "Anything else?" }), "question", "a free answer only");
  assert.equal(askOf({ ...base, kind: "question", title: "Which?", choices: ["a", "b", "c", "d"] }), "open", "more than three choices");
  assert.equal(askOf({ ...base, kind: "question", title: "Which?", choices: ["Staging — safe to break, and nobody uses it"] }), "open", "a long choice is read in the app");
  assert.equal(askOf({ ...base, kind: "form", title: "Sign in" }), "open");
  assert.equal(askOf({ ...base, kind: "secure", title: "Database password" }), "open");
  assert.equal(askOf(undefined), undefined);

  const approve = askDetail({ ...base, kind: "permission", title: "Run a command", preview: "pip install x", remember: "pip install" });
  assert.deepEqual(approve, { id: "q", k: "permission", t: "Run a command", p: "pip install x", rm: true });
  const risky = askDetail({ ...base, kind: "permission", title: "Run a command", preview: "git push --force", remember: "git push" });
  assert.equal(risky.rm, undefined, "a risky approval is never remembered from the Lock Screen");
  assert.equal(risky.x, true, "and says it is risky, for the notification's buttons");
  assert.deepEqual(askDetail({ ...base, kind: "question", title: "Which day?", choices: [" Tue 10:00 ", "Wed 2:00"], freeform: true }), { id: "q", k: "question", t: "Which day?", ch: ["Tue 10:00", "Wed 2:00"], free: true });
  assert.equal(askDetail({ ...base, kind: "question", title: "Which?", choices: ["a", "b", "c", "d"] }).ch, undefined);
});

test("the latest sentence of thinking, and a step's kind", () => {
  assert.equal(latestThought("First idea. Then the second one!"), "Then the second one!");
  assert.equal(latestThought("A whole sentence here. And then"), "A whole sentence here.", "a short unfinished sentence waits");
  assert.equal(latestThought("**Plan:** check `renew()` first."), "Plan: check renew() first.");
  assert.equal(latestThought(""), "");
  const long = latestThought("x".repeat(500));
  assert.equal(long.length, 140);
  assert.ok(long.startsWith("…"));
  assert.equal(stepKind("bash"), "run");
  assert.equal(stepKind("read_file"), "read");
  assert.equal(stepKind("str_replace_editor"), "edit");
  assert.equal(stepKind("grep"), "search");
  assert.equal(stepKind("web_fetch"), "web");
  assert.equal(stepKind("task"), "helper");
  assert.equal(stepKind("github.create_issue"), "tool");
  assert.equal(stepKind("mcp/server.read_file"), "read");
});

test("a Botkin's chats in order: needs you, working by start, ended by end; ended ones drop off after a while", () => {
  const state = world();
  const order = (now = NOW) => cardRows(state, "patch", { now }).map((row) => row.chat.id);
  // The group chat and the routine's turn never count; the old chat ended too long ago.
  assert.deepEqual(order(), ["pr", "login", "log"]);
  state.requests.push({ id: "ask", chatId: "log", botId: "patch", kind: "question", title: "Ship it?" });
  assert.deepEqual(order(), ["log", "pr", "login"], "a chat that needs the person comes first");
  state.requests.length = 0;
  assert.deepEqual(order(NOW - 9 * MIN + CARD_LINGER_MS + 1), ["pr", "login"], "an ended chat drops off 30 minutes after it ended");
  assert.equal(cardRows(state, "nobody", { now: NOW }).length, 0);
  assert.deepEqual(cardRows(state, "patch", { now: NOW, visible: (chat: any) => chat.id !== "pr" }).map((row) => row.chat.id), ["login", "log"], "chats a device may not see are left out");
});

test("a card with one chat carries its steps and thinking, sealed; Apple sees no words of the bot's", () => {
  const state = world();
  state.chats = state.chats.filter((chat) => chat.id === "login");
  const card = botCard(state, "patch", { now: NOW })!;
  assert.deepEqual(card.state, { v: 1, phase: "working", label: "Working", steps: 3, startedAt: (NOW - 2 * MIN) / 1000, chats: [{ id: "login", phase: "working", steps: 3, startedAt: (NOW - 2 * MIN) / 1000, provider: "claude" }], more: 0, working: 1, asking: 0, botkins: 1 });
  assert.equal(card.relevance, 50);
  assert.deepEqual(card.detail, {
    c: [
      {
        id: "login",
        t: "Fix login refresh",
        l: "Running npm test",
        m: "claude-fable-5-2",
        s: [
          { k: "search", l: "Searched for renew(", d: 1, at: (NOW - 110_000) / 1000 },
          { k: "edit", l: "Edited src/auth/session.ts", d: 1, at: (NOW - 80_000) / 1000 },
          { k: "run", l: "Running npm test", d: 0, at: (NOW - 12_000) / 1000 },
        ],
        th: "If the retry waits for the first renew, the token rotates once.",
      },
    ],
  });
  const plain = JSON.stringify(card.state);
  for (const words of ["Fix login", "npm", "renew", "fable"]) assert.ok(!plain.includes(words), "nothing the bot wrote is in the clear: " + words);
  // Previews off: nothing is sealed at all.
  assert.equal(botCard(state, "patch", { now: NOW, previews: false })!.detail, null);
});

test("a card with several chats has one row each and no steps; one that needs the person leads it", () => {
  const state = world();
  state.requests.push({ id: "ask", chatId: "login", botId: "patch", kind: "permission", title: "Run a command", preview: "git push --force origin fix/login-refresh", remember: "git push" });
  const card = botCard(state, "patch", { now: NOW })!;
  assert.equal(card.state.phase, "needs-you");
  assert.equal(card.state.label, "Needs you");
  assert.equal(card.relevance, 100);
  assert.deepEqual(
    card.state.chats.map((chat: any) => [chat.id, chat.phase, chat.provider, chat.ask]),
    [
      ["login", "needs-you", "claude", "risky"],
      ["pr", "thinking", "copilot", undefined],
      ["log", "done", "claude", undefined],
    ],
  );
  assert.equal(card.state.chats[2].finishedAt, (NOW - 9 * MIN) / 1000);
  for (const row of card.detail!.c) assert.equal(row.s, undefined, "no steps with several chats");
  assert.deepEqual(card.detail!.c[0].q, { id: "ask", k: "permission", t: "Run a command", p: "git push --force origin fix/login-refresh", x: true });
  assert.equal(card.detail!.c[2].l, "Done");
  assert.ok(card.expires === NOW - 9 * MIN + CARD_LINGER_MS);
  assert.equal(cardOver(card.state), false);
});

test("between two steps a row says the turn's real state, never only that it is working", () => {
  // A step takes moments; the thinking between two takes most of a turn.
  const state = world();
  for (const step of state.runs[0].steps!) step.status = "Done";
  const row = (id: string) => botCard(state, "patch", { now: NOW })!.detail!.c.find((item) => item.id === id)!;
  assert.equal(row("login").l, "Thinking…", "the computer runs the turn and no reply is written yet");
  assert.equal(row("pr").l, "Thinking…", "nothing done yet");
  state.intents.login = "Checking the token's renewal";
  assert.equal(row("login").l, "Checking the token's renewal", "what the bot says it is doing comes first");
  state.runs[0].steps![2].status = "Running";
  assert.equal(row("login").l, "Running npm test", "and a step that runs before that");
});

test("a card whose chats all ended says done, with the reply's first line", () => {
  const state = world();
  state.chats = state.chats.filter((chat) => chat.id === "log");
  const card = botCard(state, "patch", { now: NOW })!;
  assert.equal(card.state.phase, "done");
  assert.equal(card.state.finishedAt, (NOW - 9 * MIN) / 1000);
  assert.equal(card.detail!.c[0].r, "Done: the changelog lists 0.16.");
  assert.equal(card.relevance, 10);
  assert.ok(cardOver(card.state));
  // A turn that timed out says so in the app's words.
  state.runs.find((run) => run.id === "r-log")!.status = "Needs you";
  (state.runs.find((run) => run.id === "r-log") as any).detail = "Copilot session stalled without an event for 600 seconds.";
  const failed = botCard(state, "patch", { now: NOW })!;
  assert.equal(failed.state.phase, "failed");
  assert.equal(failed.state.label, "Stopped");
  assert.equal(failed.detail!.c[0].l, "Timed out");
  assert.equal(botCard(state, "patch", { now: NOW + CARD_LINGER_MS }), null, "a card with nothing left to show ends");
});

test("the sealed part stays small however long the words are", () => {
  const state = world();
  const long = "word ".repeat(400);
  state.chats = state.chats.filter((chat) => chat.id === "login").map((chat) => ({ ...chat, title: long }));
  state.thinking.login = long + ".";
  for (const step of state.runs[0].steps!) step.label = long;
  state.requests.push({ id: "ask", chatId: "login", botId: "patch", kind: "question", title: long, choices: ["a", "b"], freeform: true });
  const card = botCard(state, "patch", { now: NOW })!;
  assert.ok(Buffer.byteLength(JSON.stringify(card.detail)) <= SEALED_MAX);
  assert.equal(card.detail!.c[0].t.length, 60);
});

// ── One card for all Botkins ("activity-all-v1") ───────────────────────────────────────────────

const looks = (botId: string) => (botId === "patch" ? { head: "tinker", palette: "fig", eyes: "oval", colors: [] } : { head: "luna", palette: "custom", eyes: "wink", colors: ["#111111", "#222222", "#333333", "#444444"] });

test("one card for all Botkins: every Botkin's chats in one order, each row with its Botkin's look and plain name, chat titles only sealed", () => {
  const state = world();
  const card = botCard(state, null, { now: NOW, look: looks })!;
  // Working chats by newest start across Botkins, then the ended one; the group chat and the routine never count.
  assert.deepEqual(
    card.state.chats.map((chat) => [chat.id, chat.bot, chat.name, chat.head, chat.palette]),
    [
      ["pr", "patch", "Patch", "tinker", "fig"],
      ["login", "patch", "Patch", "tinker", "fig"],
      ["week", "mira", "Mira", "luna", "custom"],
    ],
  );
  assert.equal(card.state.more, 1, "the ended changelog chat is counted, not shown");
  assert.deepEqual(card.state.chats[2].colors, ["#111111", "#222222", "#333333", "#444444"]);
  assert.equal(card.state.chats[2].eyes, "wink");
  assert.equal(card.state.chats[0].colors, undefined, "no colors for a kit palette");
  // Each row's model is its own Botkin's: Mira has none, so the computer's default.
  assert.equal(card.state.chats[2].provider, undefined);
  assert.deepEqual(
    card.detail!.c.map((row) => row.b),
    ["Patch", "Patch", "Mira"],
  );
  const plain = JSON.stringify(card.state);
  for (const title of ["Fix login", "Review PR", "Plan week"]) assert.ok(!plain.includes(title), "chat titles stay sealed: " + title);
  // Even with previews off (no sealed part), rows carry their Botkin's clipped name and never chat titles.
  const longBot = "👨‍👩‍👧‍👦".repeat(BOT_NAME_MAX + 5);
  state.bots[0] = { ...state.bots[0]!, name: longBot };
  const unsealed = botCard(state, null, { now: NOW, previews: false, look: looks })!;
  assert.equal(unsealed.detail, null);
  assert.equal(unsealed.state.chats[0].name, "👨‍👩‍👧‍👦".repeat(BOT_NAME_MAX - 1) + "…");
  assert.equal(unsealed.state.chats[2].name, "Mira");
  for (const title of ["Fix login", "Review PR", "Plan week"]) assert.ok(!JSON.stringify(unsealed.state).includes(title));
  state.bots[0] = { ...state.bots[0]!, name: "Patch" };
  // A request anywhere leads the card.
  state.requests.push({ id: "ask", chatId: "week", botId: "mira", kind: "question", title: "Which day?", choices: ["Tue", "Wed"] });
  const asking = botCard(state, null, { now: NOW, look: looks })!;
  assert.equal(asking.state.chats[0].id, "week");
  assert.equal(asking.state.phase, "needs-you");
  assert.equal(asking.relevance, 100);
  // Without a saved look, a row has its Botkin's id and the character the apps give that Botkin, never the default Bloub.
  assert.equal(botCard(state, null, { now: NOW })!.state.chats[0].bot, "mira");
  assert.deepEqual(
    (({ head, palette }) => ({ head, palette }))(botCard(state, null, { now: NOW })!.state.chats[0]),
    defaultLook("mira"),
  );
});

test("one card for all Botkins stays under Apple's 4 KB however long the words are", () => {
  const state = world();
  const long = "word ".repeat(400);
  state.chats = state.chats.map((chat) => ({ ...chat, id: chat.id + "-".repeat(30), title: long }));
  state.runs = state.runs.map((run) => ({ ...run, chatId: run.chatId + "-".repeat(30) }));
  state.requests.push({ id: "ask", chatId: "week" + "-".repeat(30), botId: "mira", kind: "question", title: long, choices: ["a", "b"], freeform: true });
  const card = botCard(state, null, { now: NOW, look: looks })!;
  const sealedLength = Math.ceil((Buffer.byteLength(JSON.stringify(card.detail)) + 28) / 3) * 4;
  // What a push adds around the content: the event, the dates, the relevance and an alert.
  const around = 400;
  assert.ok(Buffer.byteLength(JSON.stringify(card.state)) + sealedLength + around < 4096);
});

// ── The header's count, ended and lost turns, and names (the lock screen of 2026-12-10) ────────

/** `count` chats at work, spread over `bots`, each started `ago` before NOW with no step since. */
function busyWorld(count: number, bots: string[], ago = MIN) {
  return {
    bots: bots.map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) })),
    chats: Array.from({ length: count }, (_, i) => ({ id: "c" + i, botId: bots[i % bots.length]!, title: "Chat number " + i, messages: [] as any[] })),
    runs: Array.from({ length: count }, (_, i) => ({ id: "r" + i, chatId: "c" + i, status: "Working", time: NOW - ago - i * 1000 })) as any[],
    requests: [] as any[],
    streams: Object.fromEntries(Array.from({ length: count }, (_, i) => ["c" + i, ""])) as Record<string, string>,
    thinking: {} as Record<string, string>,
    intents: {} as Record<string, string>,
  };
}

test("one active chat keeps its update alongside four ended chats, even on a phone following none", () => {
  const state = busyWorld(5, ["patch", "mira"]);
  for (const run of state.runs.slice(1)) Object.assign(run, { status: "Completed", finished: NOW });
  state.runs[4].status = "Interrupted";
  state.runs[0].steps = [{ name: "shell", status: "Done", label: "Ran tests" }];
  state.runs[0].todos = [{ title: "Check reconnects", status: "in_progress" }];
  const update = "I found a second send on reconnect. I’m testing the fix on slow Wi-Fi.";
  state.chats[0]!.messages.push({ role: "assistant", runId: "r0", interim: true, text: `**${update}**\nNext line` });
  const parts = baseParts(state, {});
  const scoped = scopePartsForHost(parts, "second", "Second", "first");
  for (const card of [botCard(state, null, { now: NOW }), ...[parts, scoped].map((parts) => phoneCard({ parts, running: {}, texts: {} }, null, true, NOW))]) {
    assert.ok(card);
    assert.equal(card.state.working, 1);
    assert.equal(card.state.chats.length + card.state.more, 5);
    assert.equal(card.state.stopped, 1, "the interrupted chat is outside the three rows");
    assert.equal(card.state.steps, 1);
    assert.equal(card.detail!.c[0]!.l, update);
    assert.ok(!JSON.stringify(card.state).includes("reconnect"));
  }
  const hidden = botCard(state, null, { now: NOW, previews: false })!;
  assert.equal(hidden.state.previewsOff, true);
  assert.equal(hidden.detail, null);
  assert.ok(!JSON.stringify(hidden).includes("reconnect"));
});

test("the card only uses this run's assistant update, yielding to requests and final replies", () => {
  const state = busyWorld(2, ["patch"]);
  const messages = state.chats[0]!.messages;
  const row = () => botCard(state, null, { now: NOW })!.detail!.c.find((item) => item.id === "c0")!;
  state.intents.c0 = "Checking the fix";
  messages.push({ role: "assistant", runId: "previous", interim: true, text: "Previous run" });
  assert.equal(row().l, "Checking the fix");
  messages.push({ role: "user", runId: "r0", interim: true, text: "User input" });
  assert.equal(row().l, "Checking the fix");
  messages.push({ role: "assistant", runId: "r0", interim: true, text: "MEDIA: /private/draft.png" });
  assert.equal(row().l, "Checking the fix");
  messages.push({ role: "assistant", runId: "r0", interim: true, text: "The phone reconnects twice." });
  assert.equal(row().l, "The phone reconnects twice.");
  state.runs[0].todos = [{ title: "Test reconnects", status: "in_progress" }];
  assert.equal(row().l, "Test reconnects", "a list uses the short plan step");
  state.requests.push({ id: "q", chatId: "c0", kind: "question", title: "Which network?" });
  assert.equal(row().l, "Waiting for your answer");
  state.requests.length = 0;
  Object.assign(state.runs[0], { status: "Completed", finished: NOW });
  assert.equal(row().r, undefined);
  const parts = baseParts(state, {});
  assert.equal(phoneCard({ parts, running: {}, texts: {} }, null, true, NOW)!.detail!.c.find((item) => item.id === "c0")!.r, undefined);
  messages.push({ role: "assistant", runId: "r0", text: "Fixed the duplicate." });
  assert.equal(row().r, "Fixed the duplicate.");
});

test("the header counts every chat at work, the ones in `more` too: 12 chats of 3 Botkins", () => {
  const card = botCard(busyWorld(12, ["patch", "mira", "gus"]), null, { now: NOW })!;
  assert.equal(card.state.chats.length, 3);
  assert.equal(card.state.more, 9);
  assert.equal(card.state.working, 12);
  assert.equal(card.state.botkins, 3, "three Botkins at work, not the one of the rows on show");
  assert.equal(card.state.asking, 0);
  // Three rows of one Botkin, nine more of others: the header still says three.
  const one = busyWorld(12, ["patch", "mira", "gus"]);
  one.runs.forEach((run, i) => (run.time = NOW - (["patch"].includes(one.chats[i]!.botId) ? 1000 : 60 * 1000) - i));
  const led = botCard(one, null, { now: NOW })!;
  assert.ok(led.state.chats.every((chat) => chat.bot === "patch"));
  assert.equal(led.state.botkins, 3);
  assert.equal(led.state.working, led.state.chats.length + led.state.more);
});

test("a turn that ended, failed, was stopped or was interrupted stops counting, then leaves the card", () => {
  for (const status of ["Completed", "Needs you", "Stopped", "Interrupted"]) {
    const state = busyWorld(2, ["patch"]);
    const before = botCard(state, null, { now: NOW })!;
    assert.equal(before.state.working, 2);
    Object.assign(state.runs[0], { status, finished: NOW });
    delete state.streams.c0;
    const after = botCard(state, null, { now: NOW })!;
    assert.equal(after.state.working, 1, status + ": the count went down");
    assert.ok(["done", "failed"].includes(after.state.chats.find((chat) => chat.id === "c0")!.phase), status + ": the row says it ended");
    const later = botCard(state, null, { now: NOW + CARD_LINGER_MS })!;
    assert.deepEqual(later.state.chats.map((chat) => chat.id), ["c1"], status + ": and drops off after the linger");
  }
});

test("a session opened ahead of a turn (a prewarm) never makes a row", () => {
  const state = busyWorld(1, ["patch"]);
  state.chats.push({ id: "warm", botId: "patch", title: "Warmed", messages: [] });
  const card = botCard(state, null, { now: NOW })!;
  assert.deepEqual(card.state.chats.map((chat) => chat.id), ["c0"]);
  assert.equal(card.state.working, 1);
  state.runs.length = 0;
  state.streams = {};
  assert.equal(botCard(state, null, { now: NOW }), null, "no turn at all: no card, and the push layer ends it");
});

test("a turn still marked Working that the computer no longer runs leaves after the heartbeat", () => {
  const state = busyWorld(2, ["patch"]);
  delete state.streams.c0;
  const quiet = botCard(state, null, { now: NOW })!;
  assert.equal(quiet.state.working, 2, "a few minutes quiet still counts");
  assert.equal(quiet.expires, NOW - MIN + CARD_HEARTBEAT_MS, "and the computer looks again when it would expire");
  const gone = botCard(state, null, { now: NOW - MIN + CARD_HEARTBEAT_MS })!;
  assert.deepEqual(gone.state.chats.map((chat) => chat.id), ["c1"]);
  assert.equal(gone.state.working, 1, "the count went down");
  // A step is a sign of life.
  state.runs[0].steps = [{ id: "s", name: "bash", status: "Done", started: NOW - 30_000, finished: NOW - 20_000 }];
  assert.equal(botCard(state, null, { now: NOW - MIN + CARD_HEARTBEAT_MS })!.state.working, 2);
  // A turn the computer runs stays however quiet it is.
  const live = busyWorld(1, ["patch"], 3 * 60 * MIN);
  assert.equal(botCard(live, null, { now: NOW })!.state.working, 1);
  // So does one waiting on the person.
  delete live.streams.c0;
  live.requests.push({ id: "q", chatId: "c0", kind: "question", title: "Which?" });
  assert.equal(botCard(live, null, { now: NOW })!.state.asking, 1);
  // The phone knows live turns by `active`.
  live.requests.length = 0;
  assert.equal(cardRows({ ...live, active: ["c0"] } as any, null, { now: NOW }).length, 1);
  assert.equal(cardRows(live, null, { now: NOW }).length, 0);
});

test("the screenshot: three rows 'Working' from 90 minutes ago with no activity are not on the card", () => {
  const state = busyWorld(12, ["patch"], 90 * MIN);
  state.streams = {};
  assert.equal(botCard(state, null, { now: NOW }), null);
  assert.equal(botCard(state, "patch", { now: NOW }), null);
});

test("every row has a real title: the chat's, else its Botkin's name, never 'Chat' or 'New chat'", () => {
  const state = busyWorld(3, ["patch", "mira"]);
  state.chats[0]!.title = "New chat";
  state.chats[1]!.title = "";
  state.bots.push({ id: "nameless", name: "" });
  state.chats[2]!.botId = "nameless";
  state.chats[2]!.title = "Chat";
  const card = botCard(state, null, { now: NOW })!;
  assert.deepEqual(
    card.detail!.c.map((row) => [row.id, row.t, row.b]),
    [
      ["c0", "Patch", "Patch"],
      ["c1", "Mira", "Mira"],
      ["c2", "Botkins", undefined],
    ],
  );
  assert.equal(botCard(state, "patch", { now: NOW })!.detail!.c[0]!.t, "Patch");
  // The Botkin's id is in the clear too, so the phone finds its name in its snapshot without the sealed part.
  assert.deepEqual(card.state.chats.map((chat) => chat.bot), ["patch", "mira", "nameless"]);
});

test("trimming the sealed part to fit keeps every row's title and Botkin", () => {
  const state = busyWorld(3, ["patch", "mira", "gus"]);
  const long = "word ".repeat(400);
  state.bots = state.bots.map((bot) => ({ ...bot, name: bot.name + " " + long }));
  // Long ids and a request on each row: more than ALL_SEALED_MAX before the trim.
  const id = (chatId: string) => chatId + "-".repeat(300);
  state.chats = state.chats.map((chat) => ({ ...chat, id: id(chat.id), title: long }));
  state.runs = state.runs.map((run) => ({ ...run, chatId: id(run.chatId) }));
  state.requests = state.chats.map((chat, i) => ({ id: "q" + i, chatId: chat.id, kind: "permission", title: long, preview: long }));
  const card = botCard(state, null, { now: NOW })!;
  assert.ok(Buffer.byteLength(JSON.stringify(card.detail)) <= 2000);
  assert.ok(card.detail!.c.every((row) => row.l.length <= 30), "the trim ran");
  for (const row of card.detail!.c) {
    assert.ok(row.t.startsWith("word") && row.t.length <= 60, "a title stays");
    assert.ok(row.b && row.b.length <= 40, "and so does the Botkin's name");
  }
  // Ids this long leave room for fewer rows: the rest are counted, not lost.
  assert.equal(card.state.chats.length + card.state.more, 3);
  assert.equal(card.detail!.c.length, card.state.chats.length);
});

// ── Each row's title, Botkin and real status (the lock screen of 2026-12-10, part two) ─────────

test("a row's title falls back from the chat's title to the task's, to the Botkin's name, to 'Botkins', never 'Chat'", () => {
  const untitled = ["", "   ", "Chat", "chat", "New chat", "\n\n"];
  // Every step of the fallback, each with every kind of untitled value before it.
  for (const blank of untitled) {
    assert.equal(rowTitle({ title: "Fix login refresh" }, "Patch", "Ship 0.18"), "Fix login refresh");
    assert.equal(rowTitle({ title: blank }, "Patch", "Ship 0.18"), "Ship 0.18", JSON.stringify(blank) + ": the task's title");
    assert.equal(rowTitle({ title: blank }, "Patch", blank), "Patch", JSON.stringify(blank) + ": the Botkin's name");
    assert.equal(rowTitle({ title: blank }, blank, blank), "Botkins", JSON.stringify(blank) + ": the last word");
    for (const title of [rowTitle({ title: blank }, "Patch", blank), rowTitle({ title: blank }, blank, blank), rowTitle(undefined, undefined)]) assert.notEqual(title.toLowerCase(), "chat");
  }
  // The title as the chat list shows it: its first line, without Markdown.
  assert.equal(rowTitle({ title: "**Plan** the trip\nmore" }, "Patch"), "Plan the trip");

  // On a card: a task run's chat with no title yet is named by its task, by `taskId` or by the task's chat.
  const state: any = busyWorld(3, ["patch"]);
  for (const chat of state.chats) chat.title = "New chat";
  state.runs[0].taskId = "t1";
  state.tasks = [{ id: "t1", title: "iOS Live Activity titles" }, { id: "t2", title: "Fix the relay", chatId: "c1" }, { id: "t3", title: "Ship 0.18", threadChatId: "c2" }];
  const card = botCard(state, null, { now: NOW })!;
  assert.deepEqual(card.detail!.c.map((row) => row.t), ["iOS Live Activity titles", "Fix the relay", "Ship 0.18"], "by taskId, by the task's chat, by its pipeline thread");
  assert.ok(!card.detail!.c.some((row) => /^chat$/i.test(row.t)));
});

test("a rename or an automatic title reaches the card's next update, and it skips the status throttle", () => {
  const state = busyWorld(2, ["patch", "mira"]);
  state.chats[0]!.title = "New chat";
  const before = botCard(state, null, { now: NOW })!;
  assert.equal(before.detail!.c.find((row) => row.id === "c0")!.t, "Patch");
  // The chat is auto-titled mid-run: the same card, the next update, the new title.
  state.chats[0]!.title = "Fix the token refresh";
  const after = botCard(state, null, { now: NOW + 1000 })!;
  assert.equal(after.detail!.c.find((row) => row.id === "c0")!.t, "Fix the token refresh");
  assert.deepEqual(after.state, before.state, "the plain state Apple sees is the same: nothing restarts");
  assert.notEqual(cardMarks(after.state, after.detail), cardMarks(before.state, before.detail), "a rename is a milestone, sent at once");
  // A status line alone is not.
  state.intents.c1 = "Reading the logs";
  const status = botCard(state, null, { now: NOW + 2000 })!;
  assert.equal(cardMarks(status.state, status.detail), cardMarks(after.state, after.detail));
});

test("a row's status is the run's real state, in order, and says 'Working…' only when nothing is known", () => {
  const state: any = busyWorld(1, ["patch"]);
  const label = () => botCard(state, null, { now: NOW })!.detail!.c[0]!.l;
  // The computer runs the turn and nothing is written yet.
  assert.equal(label(), "Thinking…");
  // The reply streams.
  state.streams.c0 = "Here is";
  assert.equal(label(), "Writing…");
  // What the computer says the turn does comes before both.
  state.intents.c0 = "Waiting on teammate";
  assert.equal(label(), "Waiting on teammate");
  // A step that runs, in plain words: never its tool's id, arguments or path.
  state.runs[0].steps = [{ id: "s", name: "str_replace_editor", label: "/Users/colt/src/auth/session.ts", status: "Running", started: NOW }];
  assert.equal(label(), "Editing files");
  // The plan step under way comes before the step.
  state.runs[0].todos = [{ title: "Write the tests", status: "done" }, { title: "Wire the rename", status: "in_progress" }];
  assert.equal(label(), "Wire the rename");
  // A request comes before everything.
  state.requests.push({ id: "q", chatId: "c0", kind: "permission", title: "Run a command", preview: "npm test" });
  assert.equal(label(), "Waiting for approval");
  state.requests[0] = { id: "q", chatId: "c0", kind: "question", title: "Which day?" };
  assert.equal(label(), "Waiting for your answer");
  // A turn the computer says nothing more about (marked Working, not live, before the heartbeat).
  const quiet: any = busyWorld(1, ["patch"]);
  quiet.streams = {};
  assert.equal(botCard(quiet, null, { now: NOW })!.detail!.c[0]!.l, "Working…");
});

test("a new turn never shows the plan step the last turn left in progress", () => {
  const state: any = busyWorld(1, ["patch"]);
  // The last turn ended with a step still in progress: the chat keeps its to-dos.
  state.chats[0].todos = [{ title: "Old step from the last turn", status: "in_progress" }];
  const label = () => botCard(state, null, { now: NOW })!.detail!.c[0]!.l;
  assert.equal(label(), "Thinking…", "the new turn has planned nothing");
  state.runs[0].todos = [{ title: "Old step from the last turn", status: "done" }, { title: "This turn's step", status: "in_progress" }];
  assert.equal(label(), "This turn's step");
});

test("a question's choices reach the card word for word, or not at all", () => {
  // Choices short enough for buttons (CHOICE_MAX), in a script of three bytes a character.
  const choices = ["本番に出す今夜👨‍👩‍👧‍👦", "月曜まで待つ", "Ship it to production t"];
  const look = () => ({ head: "face-" + "f".repeat(64), palette: "custom", eyes: "wink", colors: ["#111111", "#222222", "#333333", "#444444"] });
  let exact = 0;
  let dropped = 0;
  for (const count of [1, 3, 12]) {
    for (const width of [1, 40]) {
      const state: any = busyWorld(count, ["patch", "mira", "gus"]);
      const wide = "日本語のタイトル👨‍👩‍👧‍👦".repeat(width);
      state.bots = state.bots.map((bot: any) => ({ ...bot, name: wide }));
      for (const chat of state.chats) chat.title = wide;
      state.requests = state.chats.map((chat: any, i: number) => ({ id: "q" + i + "x".repeat(40), chatId: chat.id, kind: "question", title: wide, preview: wide, choices, freeform: true }));
      const card = botCard(state, null, { now: NOW, look })!;
      for (const row of card.detail!.c) {
        if (row.q?.ch) {
          assert.deepEqual(row.q.ch, choices, "every choice exact");
          exact++;
        } else {
          assert.equal(row.q?.k, "open", "without its choices, the request opens the app");
          assert.equal(row.q?.free, undefined, "and offers no Reply… that would send nothing");
          dropped++;
        }
      }
    }
  }
  assert.ok(exact > 0 && dropped > 0, "both cases ran");
  // Room enough: the choices go as they are.
  const roomy: any = busyWorld(1, ["patch"]);
  roomy.requests = [{ id: "q", chatId: "c0", kind: "question", title: "Which?", choices: ["Yes", "No"] }];
  assert.deepEqual(botCard(roomy, null, { now: NOW })!.detail!.c[0]!.q!.ch, ["Yes", "No"]);
});

test("a cut to fit is no rename: cardMarks reads each row's whole title", () => {
  const state: any = busyWorld(3, ["patch", "mira", "gus"]);
  state.chats[0].title = "A title long enough that a crowded card cuts it shorter to fit the push";
  const roomy = botCard(state, null, { now: NOW })!;
  // A long request on another row crowds the sealed part: every title is cut shorter, none renamed.
  const wide = "日本語のタイトル👨‍👩‍👧‍👦".repeat(60);
  state.bots = state.bots.map((bot: any) => ({ ...bot, name: wide }));
  state.requests = [{ id: "q" + "x".repeat(40), chatId: "c1", kind: "question", title: wide, preview: wide, choices: ["Yes", "No"] }];
  const look = () => ({ head: "face-" + "f".repeat(64), palette: "custom", eyes: "wink", colors: ["#111111", "#222222", "#333333", "#444444"] });
  const crowded = botCard(state, null, { now: NOW, look })!;
  const row = (card: typeof roomy) => card.detail!.c.find((item) => item.id === "c0")!.t;
  assert.ok(row(crowded).length < row(roomy).length, "the crowded card cut the title");
  const mark = (card: typeof roomy) => cardMarks(card.state, card.detail).split(",").find((part) => part.startsWith("c0:"));
  assert.equal(mark(crowded), mark(roomy), "the same whole title marks the same");
  // A real rename still marks.
  state.chats[0].title = "Renamed";
  assert.notEqual(mark(botCard(state, null, { now: NOW, look })!), mark(crowded));
});

test("a step's status line is plain words, never a tool id, an argument or a path", () => {
  const cases: [string, string, string][] = [
    ["bash", "Running the test suite", "Running the test suite"],
    ["bash", "npm test -- --watch", "Running a command"],
    ["bash", "Run ./scripts/build.sh", "Running a command"],
    ["read_file", "Reading the notes", "Reading files"],
    ["grep", "renew(", "Searching files"],
    ["web_fetch", "https://example.com/a?b=c", "Searching the web"],
    ["mcp__github__create_issue", "{\"title\":\"x\"}", "Using create issue"],
    ["github.create_issue", "Filing the bug", "Filing the bug"],
    ["delegate", "subagent_7f3a", "Working with a helper"],
  ];
  for (const [name, label, words] of cases) assert.equal(stepWords({ name, label }), words, name + " " + label);
});

test("titles and status lines are cut to their maximum with '…', never inside an emoji", () => {
  assert.equal(clipText("short", 10), "short");
  const long = "a".repeat(ROW_TITLE_MAX + 20);
  assert.equal(graphemes(clipText(long, ROW_TITLE_MAX)).length, ROW_TITLE_MAX);
  assert.ok(clipText(long, ROW_TITLE_MAX).endsWith("…"));
  // A family (joined by zero-width joiners), a flag, a skin tone and an accent each stay whole.
  for (const emoji of ["👨‍👩‍👧‍👦", "🇺🇸", "👋🏽", "é", "🏳️‍🌈"]) {
    const text = emoji.repeat(ROW_TITLE_MAX + 5);
    const cut = clipText(text, ROW_TITLE_MAX);
    assert.ok(cut.endsWith("…"));
    assert.equal(cut.slice(0, -1), emoji.repeat(ROW_TITLE_MAX - 1), emoji + ": cut between two, never inside one");
  }
  // On a card.
  const state = busyWorld(1, ["patch"]);
  state.chats[0]!.title = "🚀".repeat(200);
  state.intents.c0 = "Reticulating " + "🦄".repeat(200);
  const row = botCard(state, null, { now: NOW })!.detail!.c[0]!;
  assert.equal(row.t, "🚀".repeat(ROW_TITLE_MAX - 1) + "…");
  assert.ok(graphemes(row.l).length <= ROW_STATUS_MAX && row.l.endsWith("…"));
});

test("the worst card stays under Apple's 4 KB: words get shorter before rows go, and '+N more' stays right", () => {
  // Chat ids are UUIDs (36 characters); `idLength` makes them longer than any real one.
  const worst = (count: number, idLength = 36) => {
    const state: any = busyWorld(count, ["patch", "mira", "gus"]);
    const wide = "日本語のタイトル👨‍👩‍👧‍👦".repeat(40);
    state.bots = state.bots.map((bot: any) => ({ ...bot, name: wide, model: { provider: "p".repeat(80), model: "m".repeat(200) } }));
    const id = (chatId: string) => chatId.padEnd(idLength, "-");
    state.chats = state.chats.map((chat: any) => ({ ...chat, id: id(chat.id), title: wide }));
    state.runs = state.runs.map((run: any) => ({ ...run, chatId: id(run.chatId), todos: [{ title: wide, status: "in_progress" }] }));
    state.streams = Object.fromEntries(state.chats.map((chat: any) => [chat.id, ""]));
    state.requests = state.chats.slice(0, 2).map((chat: any, i: number) => ({ id: "q" + i + "x".repeat(60), chatId: chat.id, kind: "question", title: wide, preview: wide, choices: ["c".repeat(40), "d".repeat(40), "e".repeat(40)], freeform: true }));
    return state;
  };
  const looks = (botId: string) => ({ head: "face-" + "f".repeat(64), palette: "custom", eyes: "wink", colors: ["#111111", "#222222", "#333333", "#444444"], botId });
  for (const count of [1, 3, 12]) {
    const card = botCard(worst(count), null, { now: NOW, look: looks })!;
    const payload = Buffer.byteLength(JSON.stringify(card.state)) + sealedLength(card.detail) + CARD_ENVELOPE;
    assert.ok(payload <= CARD_PAYLOAD_MAX, count + " chats: " + payload + " bytes");
    assert.equal(card.state.chats.length + card.state.more, count, count + " chats: every chat is shown or counted in more");
    assert.equal(card.state.chats.length, Math.min(3, count), "the words got shorter; no row was dropped");
    for (const row of card.detail!.c) assert.ok(row.t.length > 0 && !/^chat$/i.test(row.t), "every row keeps a title");
  }
  // Ids too long for three rows even with the shortest words: a row goes into "+N more", and the payload still fits.
  const crowded = botCard(worst(12, 160), null, { now: NOW, look: looks })!;
  assert.ok(Buffer.byteLength(JSON.stringify(crowded.state)) + sealedLength(crowded.detail) + CARD_ENVELOPE <= CARD_PAYLOAD_MAX);
  assert.ok(crowded.state.chats.length < 3);
  assert.equal(crowded.state.chats.length + crowded.state.more, 12);
  assert.equal(crowded.detail!.c.length, crowded.state.chats.length);
});

test("a member's phone never gets the owner's private chats: not as a row, a title or a count", () => {
  const state: any = busyWorld(3, ["patch"]);
  state.chats[0].title = "Owner's secret plan";
  state.chats[1].createdBy = "m1";
  state.chats[2].invited = ["m1"];
  const member = (chat: any) => (chat.createdBy || "owner") === "m1" || (chat.invited ?? []).includes("m1");
  const card = botCard(state, null, { now: NOW, visible: member })!;
  assert.deepEqual(card.state.chats.map((chat) => chat.id).sort(), ["c1", "c2"]);
  assert.equal(card.state.more, 0);
  assert.equal(card.state.working, 2);
  assert.ok(!JSON.stringify(card).includes("secret"));
});

test("the cards' default look is the apps' own (src/data/botLook.ts, defaultLook)", () => {
  // The apps' rule, written out: src/data/botLook.ts loads pictures, so a Node test can't import it.
  const hash = (text: string) => [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) >>> 0, 7);
  for (const id of ["patch", "mira", "b-1", ""]) assert.deepEqual(defaultLook(id), { head: originalHeadIds[hash(id) % originalHeadIds.length], palette: "original" });
  const source = readFileSync(new URL("../src/data/botLook.ts", import.meta.url), "utf8");
  assert.ok(source.includes("(sum * 31 + char.charCodeAt(0)) >>> 0, 7)") && source.includes("originalHeadIds[hash(botId) % originalHeadIds.length]"), "the apps' rule is still this one");
});

// ── What the widget extension decodes (targets/widgets) ────────────────────────────────────────

test("the widget opens working and finished rows and identifies the computer of a second pairing", { skip: process.platform !== "darwin" }, () => {
  const folder = mkdtempSync(join(tmpdir(), "botkins-card-"));
  try {
    const binary = join(folder, "cards");
    const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    execFileSync("swiftc", [
      source("../modules/botkins-activity/ios/WidgetKeys.swift"),
      source("../targets/widgets/Sealed.swift"),
      source("./fixtures/live-card/main.swift"),
      "-o", binary,
    ]);
    const state = busyWorld(2, ["patch", "mira"]);
    state.chats[0]!.title = "Review travel options";
    state.chats[1]!.title = "Book hotel";
    const working = botCard(state, null, { now: NOW })!;
    state.chats[0]!.title = "Compare trains";
    for (const run of state.runs) Object.assign(run, { status: "Completed", finished: NOW });
    const finished = botCard(state, null, { now: NOW })!;
    const input = [working, finished].map((card) => JSON.stringify(card.detail)).join("\n");
    const rows = execFileSync(binary, { input, encoding: "utf8", cwd: folder });
    assert.deepEqual(rows.trim().split("\n"), [
      "Patch | Review travel options | Thinking…", "Mira | Book hotel | Thinking…",
      "Patch | Compare trains | Done", "Mira | Book hotel | Done",
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

type SwiftField = { type: string; optional: boolean };
/** The stored properties of the Swift struct `name` in `source`: each one's type, and whether it may be missing. */
function swiftFields(source: string, name: string): Record<string, SwiftField> {
  const open = source.indexOf("{", source.indexOf("struct " + name));
  assert.ok(open > 0, "the Swift struct " + name);
  const fields: Record<string, SwiftField> = {};
  let depth = 0;
  for (const line of source.slice(open + 1).split("\n")) {
    // Only the struct's own lines: not a nested struct's, an initializer's or a function's.
    const field = depth === 0 ? /^\s*(?:public )?(?:var|let) (\w+): ([^={]+?)\s*$/.exec(line) : null;
    if (field) fields[field[1]!] = { type: field[2]!.replace(/\?$/, ""), optional: field[2]!.endsWith("?") };
    depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    if (depth < 0) break;
  }
  return fields;
}

/**
 * What stops Swift's JSONDecoder from decoding `value` as `struct`, as it comes out of JSON. iOS drops
 * a push whose content-state doesn't decode, and a sealed part that doesn't is shown as no words at all.
 * A key Swift doesn't declare counts too (the card would never show it), unless it is in `extra`.
 */
function decodeProblems(value: unknown, struct: string, structs: Record<string, Record<string, SwiftField>>, extra: string[] = [], path = struct): string[] {
  const fields = structs[struct]!;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [path + " is not an object"];
  const problems: string[] = [];
  const fitsType = (item: unknown, type: string, at: string): boolean => {
    if (type === "String") return typeof item === "string";
    if (type === "Int") return Number.isInteger(item);
    if (type === "Double") return typeof item === "number";
    if (type === "Bool") return typeof item === "boolean";
    const list = /^\[(\w+)\]$/.exec(type);
    if (list) return Array.isArray(item) && item.every((entry, index) => fitsType(entry, list[1]!, at + "[" + index + "]"));
    if (!structs[type]) return false;
    const inner = decodeProblems(item, type, structs, extra, at);
    problems.push(...inner);
    return true;
  };
  for (const [key, field] of Object.entries(fields)) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined || item === null) {
      if (!field.optional) problems.push(path + "." + key + " is missing");
    } else if (!fitsType(item, field.type, path + "." + key)) problems.push(path + "." + key + " is not " + field.type);
  }
  for (const key of Object.keys(value)) if (!fields[key] && !extra.includes(key)) problems.push(path + "." + key + " is not in the Swift type");
  return problems;
}

test("what the computer sends decodes as the widget extension's Swift types", async () => {
  const { readFileSync } = await import("node:fs");
  const { activityState } = await import("../link-host/push.mjs");
  const attributes = readFileSync(new URL("../targets/widgets/BotkinActivityAttributes.swift", import.meta.url), "utf8");
  const moduleAttributes = readFileSync(new URL("../modules/botkins-activity/ios/BotkinActivityAttributes.swift", import.meta.url), "utf8");
  assert.equal(attributes, moduleAttributes, "both copies of BotkinActivityAttributes.swift match byte for byte");
  const sealed = readFileSync(new URL("../targets/widgets/Sealed.swift", import.meta.url), "utf8");
  const plain = { ContentState: swiftFields(attributes, "ContentState"), Chat: swiftFields(attributes, "Chat") };
  const words = { CardDetail: swiftFields(sealed, "CardDetail"), Chat: swiftFields(sealed, "Chat"), Step: swiftFields(sealed, "Step"), Ask: swiftFields(sealed, "Ask") };
  // The parser reads the files as they are: these are the properties every card needs.
  assert.deepEqual(Object.keys(plain.ContentState).filter((key) => !plain.ContentState[key]!.optional), ["phase", "label", "steps", "startedAt"]);
  assert.deepEqual(Object.keys(words.Chat).filter((key) => !words.Chat[key]!.optional), ["id", "t", "l"]);

  const worlds: [string, ReturnType<typeof world>][] = [["as it is", world()]];
  const asking = world();
  asking.requests.push({ id: "ask", chatId: "login", botId: "patch", kind: "permission", title: "Run a command", preview: "git push --force", remember: "git push" });
  asking.requests.push({ id: "ask2", chatId: "week", botId: "mira", kind: "question", title: "Which day?", choices: ["Tue 10:00", "Wed 2:00"], freeform: true });
  worlds.push(["with requests", asking]);
  const single = world();
  single.chats = single.chats.filter((chat) => chat.id === "login");
  worlds.push(["one chat at work", single]);
  const ended = world();
  ended.chats = ended.chats.filter((chat) => chat.id === "log");
  worlds.push(["all ended", ended]);
  // A step with no time and a run with none of its own: neither may put a null where Swift wants a number.
  const bare = world();
  bare.chats = bare.chats.filter((chat) => chat.id === "login");
  for (const step of bare.runs[0].steps!) delete (step as { started?: number }).started;
  worlds.push(["steps without a time", bare]);

  for (const [name, state] of worlds) {
    for (const botId of ["patch", null]) {
      const card = botCard(state, botId, { now: NOW, look: looks });
      if (!card) continue;
      const wire = JSON.parse(JSON.stringify({ ...card.state, sealed: "…" }));
      assert.deepEqual(decodeProblems(wire, "ContentState", plain), [], name + ": the card's state");
      // `x` (the approval looks destructive) is read by the notification extension only.
      assert.deepEqual(decodeProblems(JSON.parse(JSON.stringify(card.detail)), "CardDetail", words, ["x"]), [], name + ": the sealed words");
    }
  }
  // A chat's own card (an older phone's): the same Swift type, the first five properties.
  for (const run of [world().runs[0], { ...world().runs[2] }, null]) {
    assert.deepEqual(decodeProblems(JSON.parse(JSON.stringify(activityState(world(), "login", run, true))), "ContentState", plain), []);
  }
});

// ── The phone's side (src/state/cards.ts) ──────────────────────────────────────────────────────

import { botsWithWork, cardWorld, hasWork, MAX_CARDS, phoneCard } from "../src/state/cards";

/** What a phone knows of world(): summaries for every run, the detail and text only for the chat it follows ("login"). */
function phoneKnows() {
  const state = world();
  const runs = state.runs.map(({ steps, ...summary }) => summary);
  return {
    parts: {
      bots: state.bots as any,
      chats: state.chats.map(({ messages, ...chat }) => ({ ...chat, time: NOW, count: 1 })) as any,
      runs: runs as any,
      live: { streams: { login: false, pr: false }, thinking: { login: true }, intents: {}, speakers: {}, queued: {}, requests: [], active: ["login", "pr"] } as any,
    },
    running: { login: state.runs[0] as any },
    texts: { login: { stream: "", thinking: state.thinking.login } },
  };
}

test("phone Live Activity keeps generated summaries but never displays a vacated shell", () => {
  const known = phoneKnows();
  known.running = {} as any;
  known.parts.live.active = [];
  known.parts.live.streams = {};
  known.parts.chats = known.parts.chats.filter((chat: any) => chat.id === "login");
  known.parts.runs = [{ id:"r-login",chatId:"login",time:NOW-3000,finished:NOW-1000,status:"Completed" }];
  const preview = (text:string) => {
    known.parts.chats[0].last={role:"assistant",text,time:NOW-1500,runId:"r-login"};
    return phoneCard(known,"patch",true,NOW)?.detail?.c[0].r;
  };
  assert.equal(preview("Weekly total\nScore: 42"), "Weekly total");
  assert.equal(preview("[SILENT]"), undefined);
});

test("the phone draws the same card as the computer for the chat it follows", () => {
  const state = world();
  state.chats = state.chats.filter((chat) => chat.id === "login");
  const known = phoneKnows();
  known.parts.chats = known.parts.chats.filter((chat: any) => chat.id === "login");
  const fromComputer = botCard(state, "patch", { now: NOW })!;
  const fromPhone = phoneCard(known, "patch", true, NOW)!;
  assert.deepEqual(fromPhone.state, fromComputer.state);
  assert.deepEqual(fromPhone.detail, fromComputer.detail);
  // The run detail the phone follows takes the place of its summary.
  assert.equal(cardWorld(known).runs!.find((run) => run.id === "r-login")!.steps!.length, 3);
});

test("a chat the phone doesn't follow shows its title and what it is doing, without steps", () => {
  const known = phoneKnows();
  known.running = {} as any;
  known.texts = {} as any;
  known.parts.live.intents = { login: "Running the tests" };
  const card = phoneCard(known, "patch", true, NOW)!;
  const login = card.detail!.c.find((row) => row.id === "login")!;
  assert.equal(login.l, "Running the tests");
  assert.equal(login.s, undefined);
  assert.equal(card.state.chats.find((chat) => chat.id === "login")!.phase, "working");
});

test("cards start for Botkins at work, at most four, not for chats that only ended", () => {
  const known = phoneKnows();
  assert.deepEqual(botsWithWork(known, NOW), ["patch", "mira"]);
  known.parts.runs = known.parts.runs.map((run: any) => ({ ...run, status: "Completed", finished: NOW - MIN }));
  known.running = {} as any;
  assert.deepEqual(botsWithWork(known, NOW), [], "only ended chats: no new card");
  known.parts.bots = Array.from({ length: 6 }, (_, i) => ({ id: "b" + i, name: "B" + i }));
  known.parts.chats = known.parts.bots.map((bot: any) => ({ id: "c-" + bot.id, botId: bot.id, title: "x", time: NOW, count: 1 }));
  known.parts.runs = known.parts.bots.map((bot: any) => ({ id: "r-" + bot.id, chatId: "c-" + bot.id, status: "Working", time: NOW }));
  assert.equal(botsWithWork(known, NOW).length, MAX_CARDS);
});

test("the phone draws the same card for all Botkins as the computer, and starts it only for work", () => {
  const state = world();
  state.chats = state.chats.filter((chat) => chat.id === "login");
  const known = phoneKnows();
  known.parts.chats = known.parts.chats.filter((chat: any) => chat.id === "login");
  const fromComputer = botCard(state, null, { now: NOW, look: looks })!;
  const fromPhone = phoneCard(known, null, true, NOW, looks)!;
  assert.deepEqual(fromPhone.state, fromComputer.state);
  assert.deepEqual(fromPhone.detail, fromComputer.detail);

  const all = phoneKnows();
  assert.ok(hasWork(all, NOW));
  all.parts.runs = all.parts.runs.map((run: any) => ({ ...run, status: "Completed", finished: NOW - MIN }));
  all.running = {} as any;
  assert.equal(hasWork(all, NOW), false, "only ended chats: no new card");
});

// ── Answers given away from the app (src/state/answerCall.ts) ──────────────────────────────────

import { answerCall } from "../src/state/answerCall";

test("an answer from a card or a notification is one call to the computer", () => {
  const base = { id: "a", at: 1, chat: "login", request: "ask" };
  assert.deepEqual(answerCall({ ...base, action: "approve" }), { method: "respond", requestId: "ask", answer: { action: "approve" } });
  assert.deepEqual(answerCall({ ...base, action: "remember" }), { method: "respond", requestId: "ask", answer: { action: "remember" } });
  assert.deepEqual(answerCall({ ...base, action: "deny" }), { method: "respond", requestId: "ask", answer: { action: "deny" } });
  assert.deepEqual(answerCall({ ...base, action: "answer", value: "  Tue 10:00 " }), { method: "respond", requestId: "ask", answer: { action: "answer", value: "Tue 10:00" } });
  assert.equal(answerCall({ ...base, action: "answer", value: "   " }), undefined, "an empty reply isn't sent");
  assert.equal(answerCall({ id: "a", at: 1, action: "approve" }), undefined, "nothing to answer without a request");
  assert.deepEqual(answerCall({ ...base, action: "stop" }), { method: "stop", chatId: "login" });
  assert.deepEqual(answerCall({ ...base, action: "retry" }, (chat) => (chat === "login" ? "r-9" : undefined)), { method: "retry", runId: "r-9" });
  assert.equal(answerCall({ ...base, action: "retry" }), undefined);
  assert.equal(answerCall({ ...base, action: "launch" as any }), undefined, "a kind this build doesn't know");
});

test("push key collection merges local, pooled, and profile pairings, keeping active first and preserving distinct deviceIds per host", () => {
  const mkPairing = (serverId: string, deviceId: string) => {
    const server = newKeyPair();
    const phone = newKeyPair();
    return {
      serverId,
      serverKey: b64u(server.publicKey),
      deviceId,
      secretKey: b64u(phone.secretKey),
      hosts: ["http://127.0.0.1:47610"],
      name: serverId,
    };
  };
  const localA = mkPairing("host-a", "dev-local-a");
  const profileA = mkPairing("host-a", "dev-profile-a");
  const localB = mkPairing("host-b", "dev-local-b");
  const profileC = mkPairing("host-c", "dev-profile-c");
  const collected = collectPushPairings({
    active: profileA,
    pooled: [localB],
    local: [localA, localB],
    profile: [profileA, profileC],
  });
  assert.deepEqual(
    collected.map((item) => [item.serverId, item.deviceId]),
    [
      ["host-a", "dev-profile-a"],
      ["host-b", "dev-local-b"],
      ["host-a", "dev-local-a"],
      ["host-c", "dev-profile-c"],
    ],
  );
  const entries = buildPushKeyEntries(collected);
  assert.equal(entries.length, 4);
  const expectedProfileA = Buffer.from(pushKeyOf(profileA)).toString("base64");
  const expectedLocalA = Buffer.from(pushKeyOf(localA)).toString("base64");
  const expectedB = Buffer.from(pushKeyOf(localB)).toString("base64");
  const expectedC = Buffer.from(pushKeyOf(profileC)).toString("base64");
  assert.equal(entries.find((e) => e.host === "host-a")?.key, expectedProfileA);
  assert.equal(entries.find((e) => e.host === "host-a:dev-local-a")?.key, expectedLocalA);
  assert.equal(entries.find((e) => e.host === "host-b")?.key, expectedB);
  assert.equal(entries.find((e) => e.host === "host-c")?.key, expectedC);
});
