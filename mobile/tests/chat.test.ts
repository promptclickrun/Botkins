// The composer's and the context sheet's plain logic: the "/", "@" and "#" trigger, how a record
// reads in the text, a Today card as message text, teammates, dictation, the context window's
// parts, the replies' totals, and a model's facts. Run by `npm test` (tsx).
import assert from "node:assert/strict";
import { createChatViewport, FOLLOW_LATEST_SLOP, latestMessageKeys, restingDockHeight, shouldResumeLatest } from "../src/features/chat/scroll";
import { test } from "node:test";
import type { BoardItem, Bot, ModelInfo, RunSummary } from "../src/link/types";
import { arrived, boardMessage, boardQuote, findSlashParent, findSlashSubcommand, findTrigger, insertSlashTag, joinDictation, matchCommandOptions, mentionKey, queuedActionLabel, resolveCommandOptions, segmentSlashTags, stripSlashRange, stripTrigger, teammates, toInput, waitingCopies, withBoardQuote } from "../src/features/chat/compose";
import { cacheTone, chatRuns, chatTtft, contextBudget, contextParts, contextPercent, contextTone, formatCacheShort, formatCacheStatus, formatContextTokens, formatTtft, tokens, usageSummary } from "../src/features/chat/contextMath";
import { contextFact, effortRows, modelFacts } from "../src/features/models/facts";
import { completeUpTo } from "../link-host/parts.mjs";

test("text in chunks is cut after a complete sentence or line", () => {
  const cut = (text: string, from = 0) => text.slice(0, completeUpTo(text, from, text.length));
  assert.equal(cut("One sentence. And half"), "One sentence. ");
  assert.equal(cut("Use tools, e.g. a hammer"), "");
  assert.equal(cut("He said \"done.\" Then"), "He said \"done.\" ");
  assert.equal(cut("Steps:\n12. Mix it"), "Steps:\n");
  assert.equal(cut("First para.\n\nSecond"), "First para.\n\n");
  assert.equal(cut("```\nx = 1. y = 2\nz"), "```\nx = 1. y = 2\n");
  assert.equal(cut("```js\nlet a = 1. b"), "```js\n");
  assert.equal(cut("no end in sight"), "");
  assert.equal(completeUpTo("Done. more words", 8, 16), 8, "nothing complete after the cursor");
});


test("a trigger is the sigil word that ends at the caret, anywhere in the prompt", () => {
  assert.deepEqual(findTrigger("#", 1), { sigil: "#", query: "", start: 0, end: 1 });
  assert.deepEqual(findTrigger("see #web", 8), { sigil: "#", query: "web", start: 4, end: 8 });
  assert.deepEqual(findTrigger("ask @Ma", 7), { sigil: "@", query: "Ma", start: 4, end: 7 });
  assert.deepEqual(findTrigger("/comp", 5), { sigil: "/", query: "comp", start: 0, end: 5 });
  assert.deepEqual(findTrigger("run /pdf", 8), { sigil: "/", query: "pdf", start: 4, end: 8 });
  assert.deepEqual(findTrigger("cc (@Ma", 7), { sigil: "@", query: "Ma", start: 4, end: 7 });
  // Never inside a word, path, or once a space follows.
  assert.equal(findTrigger("mail@example", 12), null);
  assert.equal(findTrigger("issue#4", 7), null);
  assert.equal(findTrigger("#web ", 5), null);
  assert.equal(findTrigger("/usr/bin", 8), null);
  // Only what is before the caret counts.
  assert.deepEqual(findTrigger("#web and more", 4), { sigil: "#", query: "web", start: 0, end: 4 });
});

test("inline slash tags insert into the prompt and highlight multiple skills, subcommands, and tools", () => {
  assert.deepEqual(stripTrigger("/sum", 0, 4), { text: "", caret: 0 });
  assert.deepEqual(stripTrigger("please /sum this", 7, 11), { text: "please this", caret: 7 });
  assert.deepEqual(stripSlashRange("/model foo", 0, 6), { text: "foo", caret: 0 });

  assert.deepEqual(insertSlashTag("Run /sum", 4, 8, "summarize"), { text: "Run /summarize ", caret: 15 });
  assert.deepEqual(insertSlashTag("Use /web", 4, 8, "tool:web_search"), { text: "Use /tool:web_search ", caret: 21 });

  const caps = [
    { name: "summarize", command: "summarize", kind: "Skill" as const, source: "Botkins", description: "Summarize" },
    { name: "web_search", command: "tool:web_search", kind: "Tool" as const, source: "Botkins", description: "Search" },
  ];
  const prompt = "First /summarize then /tool:web_search";
  const segs = segmentSlashTags(prompt, caps);
  assert.equal(segs.map((s) => s.text).join(""), prompt);
  assert.deepEqual(
    segs.filter((s) => s.kind !== "text").map((s) => [s.kind, s.text]),
    [
      ["skill", "/summarize"],
      ["tool", "/tool:web_search"],
    ],
  );
});

test("subcommands: typed '/skill sub' works at start and mid-prompt up to three levels and highlights inline", () => {
  const options = [
    { name: "now", description: "Send immediately", hint: "<message>" },
    { name: "at", description: "Schedule for a clock time", hint: "<time> <message>", options: [{ name: "tomorrow", description: "Tomorrow" }] },
    { name: "in", description: "Schedule after a duration", hint: "<duration> <message>" },
    { name: "test", description: "Send a quiet test push" },
  ];
  assert.deepEqual(findSlashSubcommand("/ha-critical-alerts ", 20), { parent: "ha-critical-alerts", path: [], query: "", start: 0, end: 20 });
  assert.deepEqual(findSlashSubcommand("please /alerts at to", 20), { parent: "alerts", path: ["at"], query: "to", start: 7, end: 20 });
  assert.equal(findSlashSubcommand("/alerts at tomorrow 9am x", 25), null);
  assert.equal(findSlashSubcommand("/alerts", 7), null, "a bare command is the '/' list's");
  assert.deepEqual(resolveCommandOptions(options, ["AT"]).map((o) => o.name), ["tomorrow"]);
  assert.deepEqual(resolveCommandOptions(options, ["soon"]), []);
  assert.equal(matchCommandOptions(options, "t")[0].name, "test", "names that start with the word come first");
  assert.deepEqual(matchCommandOptions(options, "duration").map((o) => o.name), ["in"], "a description matches too");
  assert.deepEqual(matchCommandOptions(options, "zz"), []);

  const skill = { name: "alerts", command: "alerts", kind: "Skill" as const, source: "Botkins", description: "Alerts", hint: "<now|at|in|test> [message]", options };
  assert.equal(findSlashParent([skill], "alerts", false)?.command, "alerts");
  const inserted = insertSlashTag("please /alerts a", 7, 16, "alerts at");
  assert.deepEqual(inserted, { text: "please /alerts at ", caret: 18 });
  const nested = insertSlashTag(inserted.text, 7, 18, "alerts at tomorrow");
  assert.deepEqual(nested, { text: "please /alerts at tomorrow ", caret: 27 });
  const segs = segmentSlashTags(nested.text + "check oven", [skill]);
  assert.deepEqual(
    segs.filter((s) => s.kind !== "text").map((s) => [s.kind, s.text]),
    [["skill", "/alerts at tomorrow"]],
  );
});

test("a record is keyed and sent without its label", () => {
  const file = { kind: "file" as const, path: "/work/notes.md", label: "notes.md" };
  const project = { kind: "project" as const, id: "p1", label: "Website" };
  const epic = { kind: "task" as const, id: "e1", label: "Billing Overhaul", taskKind: "epic" as const };
  assert.equal(mentionKey(file), "file:/work/notes.md");
  assert.equal(mentionKey(epic), "task:e1");
  assert.deepEqual(toInput(file), { kind: "file", path: "/work/notes.md" });
  assert.deepEqual(toInput(project), { kind: "project", id: "p1" });
  assert.deepEqual(toInput(epic), { kind: "task", id: "e1" });
});

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id.toUpperCase(), role: "Helper", ...extra }) as Bot;

test("a one-bot chat's @ offers the teammates Teamwork lets the bot ask", () => {
  const bots = [bot("max"), bot("ada"), bot("off", { teamwork: false }), bot("gone", { hidden: true })];
  assert.deepEqual(teammates(bots, "max", true).map((b) => b.id), ["ada"]);
  assert.deepEqual(teammates(bots, "max", undefined).map((b) => b.id), ["ada"]);
  assert.deepEqual(teammates(bots, "max", false), []);
  assert.deepEqual(teammates(bots, "off", true), []);
  assert.deepEqual(teammates(bots, "nobody", true), []);
});

const item = (extra: Partial<BoardItem> = {}): BoardItem => ({
  id: "b1",
  botId: "max",
  kind: "idea",
  title: "Launch a newsletter",
  body: "Weekly.\nShort.",
  status: "open",
  read: true,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

test("a Today card is quoted at the top of a message: kind and title, body, links", () => {
  assert.equal(boardQuote(item({ links: [{ url: "https://example.com", title: "Example [site]" }] })), "> Idea · **Launch a newsletter**\n>\n> Weekly.\n> Short.\n>\n> [Example site](https://example.com)");
  assert.equal(boardQuote(item({ kind: "feed", body: "" })), "> Feed · **Launch a newsletter**");
  assert.equal(withBoardQuote(item({ kind: "goal", body: "" }), "  What first? "), "> Goal · **Launch a newsletter**\n\nWhat first?");
  assert.equal(withBoardQuote(item({ body: "" }), ""), "> Idea · **Launch a newsletter**\n\nLet's talk about this.");
});

test("Let's do it sends the desktop's own message", () => {
  assert.equal(boardMessage(item(), "Let's do it!"), "Let's do it! **Launch a newsletter**\n\nWeekly.\nShort.");
  assert.equal(boardMessage(item({ body: "" }), "Let's do it!"), "Let's do it! **Launch a newsletter**");
});

test("dictated words join the text with one space where needed", () => {
  assert.equal(joinDictation("", "hello there"), "hello there");
  assert.equal(joinDictation("Hi", "there"), "Hi there");
  assert.equal(joinDictation("Hi ", "there"), "Hi there");
  assert.equal(joinDictation("Hi\n", " there "), "Hi\nthere");
  assert.equal(joinDictation("Hi", "   "), "Hi");
});

test("the context window's parts, Other and Free", () => {
  const context = { current: 84_000, limit: 200_000, system: 12_000, tools: 30_000, conversation: 40_000 };
  assert.equal(contextPercent(context), 42);
  assert.deepEqual(contextParts(context), {
    parts: [
      { key: "system", label: "Instructions and system", value: 12_000 },
      { key: "tools", label: "Tool definitions", value: 30_000 },
      { key: "conversation", label: "Conversation", value: 40_000 },
      { key: "other", label: "Other", value: 2_000 },
    ],
    free: 116_000,
    known: true,
  });
  // Without a breakdown there are no parts and no "Other".
  assert.deepEqual(contextParts({ current: 10, limit: 100 }), { parts: [], free: 90, known: false });
  // Over the limit: 100% and nothing free.
  assert.equal(contextPercent({ current: 250, limit: 200 }), 100);
  assert.equal(contextParts({ current: 250, limit: 200 }).free, 0);
  assert.equal(contextPercent({ current: 5, limit: 0 }), 0);
  assert.deepEqual([contextTone(10), contextTone(70), contextTone(89), contextTone(90)], ["success", "warning", "warning", "danger"]);
});

test("token counts read like the app's compact numbers, without a trailing .0", () => {
  assert.deepEqual([tokens(950), tokens(1_000), tokens(84_200), tokens(128_000), tokens(1_000_000), tokens(1_048_576), tokens(1_500_000), tokens(-3)], ["950", "1K", "84K", "128K", "1M", "1M", "1.5M", "0"]);
  assert.equal(tokens(8_400), "8.4K");
});

test("a chat's replies: the latest one's tokens and the totals, each run once", () => {
  const run = (id: string, time: number, usage?: RunSummary["usage"], chatId = "c1") => ({ id, chatId, title: "", time, status: "Completed", usage }) as RunSummary;
  const recent = [run("r1", 1, { input: 100, output: 10, cacheRead: 50 }), run("r2", 3, { input: 300, output: 30, cost: 1 }), run("x", 9, { input: 5, output: 5 }, "other")];
  const loaded = { r2: run("r2", 3), r3: run("r3", 2, { input: 200, output: 20 }) };
  const runs = chatRuns("c1", recent, loaded);
  assert.deepEqual(runs.map((r) => r.id), ["r2", "r3", "r1"]);
  const active = { id: "r4", chatId: "c1", title: "", time: 4, status: "Working", usage: { input: 50, output: 5 } } as RunSummary;
  const withActive = chatRuns("c1", recent, loaded, active);
  assert.deepEqual(withActive.map((r) => r.id), ["r4", "r2", "r3", "r1"]);
  const summary = usageSummary(runs);
  assert.deepEqual(summary, { latest: { input: 300, output: 30, cost: 1 }, replies: 3, input: 600, output: 60, cacheRead: 50, cost: 1, priced: 1, aiCredits: 0 });
  assert.deepEqual(usageSummary([]), { latest: undefined, replies: 0, input: 0, output: 0, cacheRead: 0, cost: 0, priced: 0, aiCredits: 0 });
  // Legacy Copilot runs without aiCredits drop their multiplier cost; runs with aiCredits count both USD and credits.
  const mixed = usageSummary([
    { ...run("legacy", 1, { input: 100, output: 10, cost: 3 }), model: { provider: "copilot" } },
    { ...run("modern", 2, { input: 100, output: 10, cost: 0.025, aiCredits: 2.5 }), model: { provider: "copilot" } },
  ]);
  assert.equal(mixed.cost, 0.025);
  assert.equal(mixed.priced, 1);
  assert.equal(mixed.aiCredits, 2.5);
});

test("a model shows only the facts its provider gave", () => {
  const bare: ModelInfo = { id: "m", name: "M", efforts: [], available: true };
  assert.equal(contextFact(bare), undefined);
  assert.equal(contextFact({ contextWindow: 0 }), undefined);
  assert.equal(contextFact({ contextWindow: 1_000_000 }), "1M context");
  assert.deepEqual(modelFacts(bare), []);
  const full: ModelInfo = { ...bare, contextWindow: 200_000, maxOutput: 64_000, maxPrompt: 168_000, vision: false, tools: true, knowledge: " Early 2026 ", vendor: "Anthropic", tier: "" };
  assert.deepEqual(
    modelFacts(full).map((fact) => [fact.label, fact.value]),
    [
      ["Context window", "200K tokens"],
      ["Max output", "64K tokens"],
      ["Max prompt", "168K tokens"],
      ["Reads pictures", "No"],
      ["Uses tools", "Yes"],
      ["Knowledge", "Early 2026"],
      ["Made by", "Anthropic"],
    ],
  );
  const levels = effortRows({ ...bare, efforts: ["low", "high"], defaultEffort: "high", effortNotes: { low: "Quick" } }, (e) => e.toUpperCase());
  assert.deepEqual(levels, [
    { level: "low", label: "LOW", note: "Quick" },
    { level: "high", label: "HIGH · Default", note: undefined },
  ]);
});

test("a Today card sent with a message is read back out of it, and other messages are left whole", async () => {
  const { boardQuote, splitBoardQuote, withBoardQuote } = await import("../src/features/chat/compose");
  const item = { id: "b2", botId: "bot-mira", kind: "idea", title: "Batch the launch emails", body: "Send the three launch emails\nas one sequence.", links: [{ url: "https://example.com/a", title: "Notes" }], status: "open", read: true, createdAt: 1, updatedAt: 1 } as any;
  const sent = withBoardQuote(item, "What do you think?");
  assert.deepEqual(splitBoardQuote(sent), { card: { kind: "Idea", title: "Batch the launch emails", body: "Send the three launch emails\nas one sequence.\n\nNotes" }, rest: "What do you think?" });
  assert.deepEqual(splitBoardQuote(boardQuote({ ...item, body: "", links: [] })), { card: { kind: "Idea", title: "Batch the launch emails", body: "" }, rest: "" });
  // A quote a person typed themselves is theirs.
  for (const text of ["> just a quote\n\nhello", "hello", "", "> Idea · not bold"]) assert.deepEqual(splitBoardQuote(text), { card: null, rest: text });
});

test("switching agents and settling long chats never hides the carousel or shows the arrow", () => {
  const first = createChatViewport().latest;
  first.track(["reply"], 28);
  first.measure("reply", 80);
  first.beginDrag(0);
  first.scrolled(200);
  assert.deepEqual(first.controls.getState(), { away: true, tucked: true });

  const next = createChatViewport().latest;
  next.track(["reply"], 28);
  for (const y of [1800, 1300, 860, 320, 0]) {
    next.scrolled(y);
    next.measure("reply", 70);
    assert.deepEqual(next.controls.getState(), { away: false, tucked: false });
  }
});

test("both controls wait for the last pixel of a tall reply to pass the composer", () => {
  const latest = createChatViewport().latest;
  latest.track(["status", "reply"], 28 + 24); // dock clearance and one row separator
  latest.measure("status", 50);
  latest.measure("reply", 1400);
  latest.beginDrag(0);
  latest.scrolled(1501);
  assert.deepEqual(latest.controls.getState(), { away: false, tucked: false });
  latest.endDrag(1501, true);
  latest.scrolled(1502); // the same swipe is coasting
  latest.endMomentum();
  assert.deepEqual(latest.controls.getState(), { away: true, tucked: true });
  latest.openCarousel();
  latest.beginDrag(1502);
  latest.scrolled(1502);
  assert.deepEqual(latest.controls.getState(), { away: true, tucked: false });
  latest.scrolled(1550);
  assert.equal(latest.controls.getState().tucked, true);
  latest.scrolled(1501);
  assert.deepEqual(latest.controls.getState(), { away: false, tucked: false });
  latest.endDrag(1501, false);
  latest.measure("reply", 900); // a layout change without scrolling back cannot tuck the carousel or pop the arrow
  assert.deepEqual(latest.controls.getState(), { away: true, tucked: false });
  latest.jumpToMessage(); // programmatic jumps into history tuck and show the arrow once scrolled past the latest message
  latest.scrolled(1200);
  assert.deepEqual(latest.controls.getState(), { away: true, tucked: true });
  latest.followLatest();
  latest.scrolled(1400);
  assert.deepEqual(latest.controls.getState(), { away: false, tucked: false });
});

test("an optimistic send or streaming reply takes precedence over the last saved message", () => {
  // The list runs oldest to newest (ChatFeed.tsx); the keys come back newest first, as they are measured from the end.
  const data = [{ key: "m12", kind: "message" }, { key: "live", kind: "live" }, { key: "status", kind: "fold" }];
  assert.deepEqual(latestMessageKeys(data, "send1"), ["pending:send1"]);
  assert.deepEqual(latestMessageKeys(data), ["status", "live"]);
  assert.deepEqual(latestMessageKeys(data.slice(0, 1)), ["m12"]);
  assert.deepEqual(latestMessageKeys([]), []);
  assert.deepEqual(latestMessageKeys([{ key: "status", kind: "fold" }]), [], "no message to measure from: nothing is tracked");
});

test("a send that seemed to fail is not put back as a draft when the message did arrive", () => {
  const view = { from: 40, messages: [{ role: "user", text: "yes" }, { role: "assistant", text: "Done." }, { role: "user", text: "ship it" }] };
  // In the chat, at or after where the chat ended when it was sent.
  assert.equal(arrived("ship it", { length: 42, waiting: 0 }, view, undefined), true);
  // The same words from before the send don't count, nor a bot's message with them.
  assert.equal(arrived("yes", { length: 42, waiting: 0 }, view, undefined), false);
  assert.equal(arrived("Done.", { length: 40, waiting: 0 }, view, undefined), false);
  // Waiting its turn while the bot works: one more copy than before.
  assert.equal(arrived("and tests", { length: 43, waiting: 0 }, view, [{ text: "and tests" }]), true);
  assert.equal(arrived("yes", { length: 43, waiting: 1 }, view, [{ text: "yes" }]), false);
  assert.equal(arrived("yes", { length: 43, waiting: 1 }, view, [{ text: "yes" }, { text: "yes" }]), true);
  assert.equal(waitingCopies("yes", [{ text: "yes" }, { text: "no" }, { text: "yes" }]), 2);
  // Nothing loaded, or nothing sent: not arrived.
  assert.equal(arrived("ship it", { length: 0, waiting: 0 }, undefined, undefined), false);
  assert.equal(arrived("", { length: 0, waiting: 0 }, view, undefined), false);
  // A page that starts after the send's place is read from its start.
  assert.equal(arrived("ship it", { length: 10, waiting: 0 }, view, undefined), true);
});

test("queuedActionLabel matches live steer, interrupt-and-send, and idle states", () => {
  assert.equal(queuedActionLabel(false, false, { text: "Next" }), "Send now");
  assert.equal(queuedActionLabel(false, true, { text: "Next" }), "Send now");
  assert.equal(queuedActionLabel(true, true, { text: "Steer this" }), "Steer now");
  assert.equal(queuedActionLabel(true, true, { text: "Steer this", steerFailed: true }), "Interrupt & send");
  assert.equal(queuedActionLabel(true, true, { text: "/compact" }), "Interrupt & send");
  assert.equal(queuedActionLabel(true, false, { text: "Startup msg" }), "Interrupt & send");
});

test("activity and screen rows are visible only while this chat's list shows them", () => {
  const chat = createChatViewport();
  const beside = createChatViewport();
  assert.equal(chat.rows.getState().has("status"), false);
  chat.onViewableItemsChanged({ viewableItems: [{ key: "status" }, { key: "screen" }] });
  const visible = chat.rows.getState();
  assert.equal(visible.has("status"), true);
  assert.equal(visible.has("screen"), true);
  assert.equal(beside.rows.getState().has("status"), false);
  // Replacing visible rows with the same keys (e.g. new streamed text) does not publish again.
  chat.onViewableItemsChanged({ viewableItems: [{ key: "screen" }, { key: "status" }] });
  assert.equal(chat.rows.getState(), visible);
  chat.onViewableItemsChanged({ viewableItems: [{ key: "older" }] });
  assert.equal(chat.rows.getState().has("status"), false);
  assert.equal(chat.rows.getState().has("screen"), false);
});

test("scrolling back toward the bottom waits for momentum to settle before resuming latest", () => {
  // Mid-coast with momentum toward 0 must wait for onMomentumScrollEnd instead of snapping early.
  assert.equal(shouldResumeLatest({ position: "history", offset: 164, coasting: true }), false);
  assert.equal(shouldResumeLatest({ position: "history", offset: 30, coasting: true }), false);
  // Once overscrolled past 0 or settled within slop, resume following latest without a jump.
  assert.equal(shouldResumeLatest({ position: "history", offset: 0, coasting: true }), true);
  assert.equal(shouldResumeLatest({ position: "history", offset: -12, coasting: true }), true);
  assert.equal(shouldResumeLatest({ position: "history", offset: 0, coasting: false }), true);
  assert.equal(shouldResumeLatest({ position: "history", offset: FOLLOW_LATEST_SLOP, coasting: false }), true);
  assert.equal(shouldResumeLatest({ position: "history", offset: FOLLOW_LATEST_SLOP + 1, coasting: false }), false);
  assert.equal(shouldResumeLatest({ position: "latest", offset: 0, coasting: false }), false);
  assert.equal(shouldResumeLatest({ position: "completion", offset: 0, coasting: false }), false);
});

test("restingDockHeight keeps the list inset stable without the scroll-up status line", () => {
  assert.equal(restingDockHeight({ composerDock: 0, slotDock: 0, hasSlot: false, pad: 4 }), 0);
  // Normal composer without slot: paddingTop + composerDock (independent of StatusCapsule above it).
  assert.equal(restingDockHeight({ composerDock: 52, slotDock: 0, hasSlot: false, pad: 4 }), 56);
  // Stale slotDock is ignored once the slot is closed.
  assert.equal(restingDockHeight({ composerDock: 52, slotDock: 100, hasSlot: false, pad: 4 }), 56);
  // Active request/queue slot adds its measured height plus inter-item gap.
  assert.equal(restingDockHeight({ composerDock: 52, slotDock: 100, hasSlot: true, pad: 4 }), 160);
});

test("mobile contextMath re-exports Option B 4-way budget and TTFT stats, and chatRuns keeps firstTokenMs", () => {
  const b = contextBudget({
    current: 84_000,
    limit: 200_000,
    system: 12_000,
    tools: 30_000,
    subagents: 2_000,
    conversation: 40_000,
    messages: 1,
    toolCount: 1,
    subagentCount: 1,
  });
  assert.equal(b.hasBreakdown, true);
  assert.equal(b.rows[0].subcount, "1 msg");
  assert.equal(b.rows[2].subcount, "1 tool");
  assert.equal(b.rows[3].subcount, "1 agent");
  assert.equal(formatContextTokens(b.free), "116k");

  const recent: RunSummary[] = [
    { id: "r1", chatId: "c1", title: "First", time: 100, status: "Completed", firstTokenMs: 1800 },
    { id: "r2", chatId: "c1", title: "Second", time: 200, status: "Completed", firstTokenMs: 1200 },
  ];
  const loaded: Record<string, RunSummary> = {
    r2: { id: "r2", chatId: "c1", title: "Second", time: 200, status: "Completed" },
  };
  const merged = chatRuns("c1", recent, loaded);
  const ttft = chatTtft(merged);
  assert.equal(ttft.count, 2);
  assert.equal(formatTtft(ttft.avgMs), "1.5s");
  assert.equal(formatTtft(ttft.p50Ms), "1.5s");
  assert.equal(formatTtft(ttft.latestMs), "1.2s");

  const now = 1_700_000_000_000;
  assert.equal(formatCacheStatus({ status: "warm", ttlObserved: "1h", expiresAt: now + 52 * 60_000 }, now), "cache: 52m left");
  assert.equal(formatCacheShort({ status: "estimated", ttlObserved: "auto", estimated: true, expiresAt: now + 4 * 60_000 }, now), "est.");
  assert.equal(formatCacheStatus({ status: "broken", ttlObserved: "unknown", brokenReason: "compaction" }, now), "cache: broken");
  assert.equal(formatCacheShort({ status: "unknown", ttlObserved: "unknown" }, now), "n/a");
  assert.equal(cacheTone({ status: "warm", ttlObserved: "1h", expiresAt: now + 10 * 60_000 }, now), "success");
  assert.equal(cacheTone({ status: "warm", ttlObserved: "5m", expiresAt: now + 3 * 60_000, ttlMismatch: true }, now), "warning");
});
