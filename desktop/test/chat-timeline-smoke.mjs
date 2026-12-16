// Renderer smoke for the ordered turn timeline (direction C of the work display, 2026-12-09). It uses
// only synthetic workspace data: no provider call is made. A finished turn is one quiet line under
// its reply that opens to story lines; the transcript keeps the person's steer; the turn under way is
// the rail's live segment; and the side pane's Activity tab (Log) has all of the work.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-timeline-ui-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
const workspaceFile = join(dir, "data", "workspace.json");
const workspace = JSON.parse(readFileSync(workspaceFile, "utf8"));
const bot = workspace.bots[0];
const chatId = randomUUID();
const runId = randomUUID();
const now = Date.now();
workspace.settings = { steps: "folded", thinking: "hidden" };
workspace.settings.onboarded = true;
workspace.chats.unshift({ id: chatId, botId: bot.id, title: "Ordered turn", time: now, established: true, messages: [
  { role: "user", text: "Start the work", runId, time: now },
  { role: "assistant", text: "I checked the first file.", interim: true, runId, time: now + 10 },
  { role: "user", text: "Continue with the second file", steeredRunId: runId, time: now + 20 },
  { role: "assistant", text: "All done.", runId, time: now + 30 },
] });
workspace.runs.unshift({
  id: runId,
  chatId,
  title: "Start the work",
  time: now,
  finished: now + 40,
  status: "Completed",
  detail: "",
  reasoning: [{ id: randomUUID(), text: "Read the workspace before writing.", started: now + 5 }],
  steps: [{ id: randomUUID(), name: "read_file", label: "Read file", status: "Done", started: now + 15, finished: now + 25 },
    { id: "bg", name: "Bash", label: "Build in background", input: JSON.stringify({ run_in_background: true }), status: "Done", started: now + 16 },
    { id: "latest", name: "view", label: "Inspect result", status: "Done", started: now + 21 }],
  // The activity feed groups these records independently of their storage order.
  todos: [{ id: "t1", title: "Check both files", status: "done" }, { id: "t2", title: "Write the summary", status: "pending" }],
  agents: [{ id: "h1", name: "File reader", description: "Reads the second file", status: "Done", started: now + 12, finished: now + 22 }],
});
// A reply with no turn behind it has no receipt: its actions still float in at the footer's right edge.
const plainChatId = randomUUID();
workspace.chats.unshift({ id: plainChatId, botId: bot.id, title: "Plain reply", time: now - 1000, established: true, messages: [
  { role: "user", text: "Say hello", time: now - 1000 },
  { role: "assistant", text: "Hello there.", time: now - 990 },
] });
const groupChatId = randomUUID();
const groupRunId = randomUUID();
const groupNow = Date.now();
workspace.chats.unshift({
  id: groupChatId,
  botId: workspace.bots[0].id,
  botIds: [workspace.bots[0].id, workspace.bots[1].id],
  title: "Pip, Scout",
  time: groupNow,
  established: true,
  messages: [
    { role: "user", text: "Ask both", runId: groupRunId, time: groupNow },
    { role: "assistant", text: "Pip is checking", interim: true, runId: groupRunId, botId: "pip", time: groupNow + 10 },
    { role: "assistant", text: "Pip found an answer", runId: groupRunId, botId: "pip", time: groupNow + 20 },
    { role: "command", text: "scout-search", runId: groupRunId, time: groupNow + 25 },
    { role: "assistant", text: "Scout is checking", interim: true, runId: groupRunId, botId: "scout", time: groupNow + 30 },
    { role: "assistant", text: "Scout found an answer", runId: groupRunId, botId: "scout", time: groupNow + 40 },
  ],
});
workspace.runs.unshift({
  id: groupRunId,
  chatId: groupChatId,
  title: "Ask both",
  time: groupNow,
  finished: groupNow + 50,
  status: "Completed",
  detail: "",
  speakers: ["pip", "scout"],
  reasoning: [],
  steps: [],
});
writeFileSync(workspaceFile, JSON.stringify(workspace));

let app;
try {
  app = await _electron.launch({ args: ["."], env });
  const page = await home(app);
  await atHome(page);
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  // A thread is headed by its own name, with its bot's under it.
  await expect(page.locator(".chathead-title")).toContainText(bot.name);
  // Use the same viewer-local preference record and change event as Settings (Work in chat).
  const display = (work) => page.evaluate((choices) => {
    localStorage.setItem("botkins.chatDisplay", JSON.stringify(choices));
    window.dispatchEvent(new Event("botkins.chatDisplay"));
  }, { work });
  const current = await page.evaluate(() => window.botkins.snapshot());
  // The window keeps the newest whole state it was sent (src/hotState.ts): the test's states stay newer
  // than any the app sends while the test clicks around.
  let seq = 1e9;
  const publish = () => app.evaluate(({ BrowserWindow }, snapshot) => BrowserWindow.getAllWindows()[0].webContents.send("changed", snapshot), { ...current, seq: ++seq });
  await display("lines");
  // A finished turn is one quiet line under its reply: no chip, no card.
  const doneLine = page.locator(".work-story-line").first();
  await expect(doneLine).toContainText("Worked");
  await expect(doneLine).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".island-chip, .island-card, .timeline-fold-line")).toHaveCount(0);
  await expect(page.locator("article.user").filter({ hasText: "Continue with the second file" })).toBeVisible();
  await expect(page.locator("article.assistant")).toContainText("All done.");
  const order = await page.locator(".chat-column > *").evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""));
  assert.ok(order.findIndex((text) => text.includes("Continue with the second file")) < order.findIndex((text) => text.includes("All done.")), "the steer stays above the reply");
  // The reply footer in a 720px window (below the app's 760 least width, so the smoke lowers it): the
  // receipt has the whole row, and the actions take no room until the message is hovered or focused,
  // then sit at the row's right edge.
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(600, 560); win.setSize(720, 800); });
  await page.waitForFunction(() => window.innerWidth <= 720);
  const reply = page.locator("article.assistant").filter({ hasText: "All done." });
  const footer = reply.locator(".msg-footer");
  const footerActions = footer.locator("> .msg-actions");
  await page.mouse.move(0, 0);
  await expect(footerActions).toHaveCSS("opacity", "0");
  const rest = await footer.evaluate((row) => {
    const label = row.querySelector(".work-story-words");
    const main = row.querySelector(".msg-footer-main").getBoundingClientRect();
    return { clipped: label.scrollWidth > label.clientWidth, main: main.width, row: row.getBoundingClientRect().width, height: row.getBoundingClientRect().height };
  });
  assert.equal(rest.clipped, false, "the turn's line is not truncated in a 720px window");
  assert.equal(rest.main, rest.row, "the line's group fills the footer row");
  assert.ok(rest.height <= 32, "the footer stays one row: " + rest.height);
  const rightEdge = () => footer.evaluate((row) => Math.abs(row.getBoundingClientRect().right - row.querySelector(":scope > .msg-actions").getBoundingClientRect().right));
  await reply.hover({ position: { x: 10, y: 6 } });
  await expect(footerActions).toHaveCSS("opacity", "1");
  assert.ok((await rightEdge()) < 1, "the actions sit at the footer's right edge");
  await page.mouse.move(0, 0);
  await expect(footerActions).toHaveCSS("opacity", "0");
  await footerActions.getByRole("button", { name: "Copy message" }).focus();
  await expect(footerActions).toHaveCSS("opacity", "1");
  await footerActions.getByRole("button", { name: "Copy message" }).blur();
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), plainChatId);
  const plain = page.locator("article.assistant").filter({ hasText: "Hello there." });
  const plainFooter = plain.locator(".msg-footer");
  await expect(plainFooter.locator(".work-story-line")).toHaveCount(0);
  const plainActions = plainFooter.locator("> .msg-actions");
  await page.mouse.move(0, 0);
  await expect(plainActions).toHaveCSS("opacity", "0");
  await plain.hover({ position: { x: 10, y: 6 } });
  await expect(plainActions).toHaveCSS("opacity", "1");
  assert.ok((await plainFooter.evaluate((row) => Math.abs(row.getBoundingClientRect().right - row.querySelector(":scope > .msg-actions").getBoundingClientRect().right))) < 1, "a reply with no receipt shows its actions at the right edge");
  await page.mouse.move(0, 0);
  await expect(plainActions).toHaveCSS("opacity", "0");
  await plainActions.getByRole("button", { name: "Copy message" }).focus();
  await expect(plainActions).toHaveCSS("opacity", "1");
  await plainActions.getByRole("button", { name: "Copy message" }).blur();
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  await expect(page.locator("article.assistant").filter({ hasText: "All done." })).toBeVisible();
  const shots = process.env.TIMELINE_SHOTS;
  if (shots) {
    for (const [name, appearance] of [["ink-light", { theme: "light", backdrop: "clean" }], ["ink-dark", { theme: "dark", backdrop: "clean" }], ["mesh-dark", { theme: "dark", backdrop: "mesh" }], ["botkins-light", { theme: "light", backdrop: "botkins" }]]) {
      await page.evaluate((appearance) => window.botkins.setPreferences({ appearance }), appearance);
      await page.locator(`html[data-mode="${appearance.theme}"][data-backdrop="${appearance.backdrop}"]`).waitFor();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(300);
      // Whole-window shots: a shot of the element alone scrolls it into view and loses the hover.
      await page.screenshot({ path: join(shots, `footer-${name}-rest.png`) });
      await reply.hover({ position: { x: 10, y: 6 } });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(shots, `footer-${name}-hover.png`) });
    }
    await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light", backdrop: "clean" } }));
  }
  await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(1200, 800); win.setMinimumSize(760, 560); });
  // The line opens in place to its story: the thought, then one line for the stretch of work, on a hairline.
  await doneLine.click();
  await expect(doneLine).toHaveAttribute("aria-expanded", "true");
  const list = page.locator(".work-story-list").first();
  await expect(list).toContainText("Read the workspace before writing.");
  await expect(list.locator(".work-story-row.work")).not.toHaveCount(0);
  // Log opens the side pane's Activity tab: the whole story, the thinking and updates included.
  await page.locator(".work-story-log").first().click();
  const activity = page.locator(".activity-inspector");
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(activity).toContainText("I checked the first file.");
  await expect(activity).toContainText("Read the workspace before writing");
  const inOrder = (text, words) => words.map((word) => text.indexOf(word)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]));
  const seeded = structuredClone(current);
  const chips = await page.locator(".canvas-chips .canvas-chip").allInnerTexts();
  assert.equal(chips.some((c) => /In the background/.test(c)), false, "no background helper bar above the message box");
  const story = await activity.locator(".insp-list").innerText();
  assert.ok(inOrder(story, ["Read the workspace before writing", "Inspect result", "Read file", "I checked the first file."]), "newest work first under its thought: " + story);
  await expect(activity.locator(".insp-now")).toHaveCount(0);
  assert.doesNotMatch(story, /Build in background/, "a background command belongs to Crew, not Activity");
  // Once finished, the crew is said in the turn's line: no crew card.
  await expect(page.getByRole("region", { name: "Crew" })).toHaveCount(0);
  await expect(doneLine).toContainText(/\d+ (helper|command)s? finished/);
  await doneLine.click();
  await expect(page.locator(".work-story-list")).toHaveCount(0);
  const taskRail = page.getByRole("button", { name: /^Todos / });
  await expect(taskRail).toHaveCount(1);
  await expect(taskRail).toHaveText("Todos 1/2");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toContainText("Write the summary");
  await taskRail.click();
  const activeRun = current.runs.find((run) => run.id === runId);
  activeRun.status = "Working";
  delete activeRun.finished;
  // A turn under way has its stream open, as the computer sends it (the rail's Agents follows the turn's workers then).
  current.streams = { ...current.streams, [chatId]: "" };
  await publish();
  // While the turn runs there is no crew card and no line in the chat: its step and clock are the
  // rail's live segment, first in the rail, and a click opens Activity on the turn.
  await expect(page.getByRole("region", { name: "Crew" })).toHaveCount(0);
  await expect(page.locator(".turn-status-line, .island-chip")).toHaveCount(0);
  const liveSegment = page.locator(".cw-rail-seg.live");
  await expect(liveSegment).toBeVisible();
  await expect(liveSegment.locator(".cw-rail-clock")).toHaveText(/^\d+:\d\d/);
  assert.equal(await page.locator(".cw-rail-seg").first().getAttribute("data-key"), "live", "the live segment leads the rail");
  assert.match(await liveSegment.getAttribute("aria-label") ?? "", /\d+ (second|minute|hour)s?/, "it says how long, for a screen reader");
  await liveSegment.click();
  // Helpers stay reachable through the rail's Agents segment, background commands through the side pane's Crew tab.
  await page.getByRole("tab", { name: "Crew" }).click();
  await expect(page.getByRole("tabpanel", { name: "Crew" })).toContainText("Build in background");
  await page.locator('.cw-rail-seg[data-key="agents"]').click();
  await expect(page.locator(".side-pane")).toContainText("File reader");
  await liveSegment.click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(activity.locator(".insp-row").first()).toContainText("Inspect result");
  for (let i = 0; i < 50; i++) activeRun.steps.push({ id: `read-${i}`, name: "view", label: `File ${i}`, status: "Done", started: now + 30 });
  activeRun.steps.push({ id: "live", name: "bash", label: "Check result", status: "Running", started: now + 31 });
  await publish();
  await expect(activity.locator(".insp-row").first()).toContainText("Check result");
  const pin = activity.getByRole("region", { name: "Working now" });
  await expect(pin).toContainText("Check result");
  const history = activity.locator(".insp-list");
  assert.ok(await history.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0; }));
  activeRun.steps.at(-1).status = "Done";
  activeRun.steps.push({ id: "again", name: "view", label: "Verify output", status: "Running", started: now + 32 });
  await publish();
  await expect(pin).toContainText("Verify output");
  await expect(pin).not.toContainText("Check result");
  await expect(pin).toBeInViewport();
  assert.ok(await history.evaluate(el => el.scrollTop > 0));
  const activeChat = current.chats.find((chat) => chat.id === chatId);
  activeRun.status = "Completed";
  delete current.streams[chatId];
  activeChat.todos = activeRun.todos;
  const nextTurn = () => {
    const id = randomUUID();
    const run = { id, chatId, time: Date.now(), status: "Working", title: "Next turn" };
    current.runs.unshift(run);
    activeChat.messages.push({ role: "user", text: run.title, runId: id, time: run.time });
    return run;
  };
  const next = nextTurn();
  await publish();
  await expect(page.getByRole("button", { name: "Todos 1/2" })).toBeVisible();
  next.todos = activeChat.todos = activeChat.todos.map(todo => ({ ...todo, status: "done" }));
  await publish();
  await expect(taskRail).toHaveText("Todos 2/2");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toBeVisible();
  next.status = "Completed";
  await publish();
  await expect(taskRail).toHaveCount(0);
  await expect(page.locator("#task-drawer")).toHaveCount(0);
  const followUp = nextTurn();
  await publish();
  await expect(taskRail).toHaveCount(0);
  followUp.todos = activeChat.todos = [
    { id: "t1", title: "Done task", status: "done" },
    { id: "t2", title: "Cancelled task", status: "cancelled" },
    { id: "t3", title: "Failed task", status: "failed" },
  ];
  followUp.status = "Completed";
  await publish();
  await expect(taskRail).toBeVisible();
  const fresh = nextTurn();
  await publish();
  await expect(taskRail).toHaveCount(0);
  fresh.todos = [{ id: "t4", title: "Fresh task", status: "pending" }];
  await publish();
  await expect(taskRail).toHaveText("Todos 0/1");
  await expect(taskRail).toHaveAttribute("aria-expanded", "false");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toContainText("Fresh task");
  // Back to the seeded turn, with its one step, for the display choices.
  for (const key of Object.keys(current)) delete current[key];
  Object.assign(current, structuredClone(seeded));
  current.runs.find((item) => item.id === runId).steps.splice(1);
  await publish();
  if (await page.locator("#task-drawer").isVisible()) await page.getByRole("button", { name: /^Todos / }).click();
  const run = current.runs.find((item) => item.id === runId);
  const chat = current.chats.find((item) => item.id === chatId);
  const final = chat.messages.pop();
  const firstThought = run.reasoning[0].text;
  const secondThought = "Now check the second file.";
  const interim = "I checked the first file.";
  const titles = ["Read file", "Helper search", "Failed check", "Build index", "Verify index", "Load metadata"];
  run.reasoning.push({ id: "thought-two", text: secondThought, started: now + 17 });
  for (const [index, label] of titles.slice(1).entries()) {
    run.steps.push({ id: "extra-" + index, name: "read", label, status: index === 1 ? "Failed" : "Done", started: now + 21 + index, ...(index === 0 && { agentId: "h1" }) });
  }
  run.status = "Working";
  delete run.finished;
  // A fresh turn under way, with Work in chat Lines: no step rows and no thought rows in the chat,
  // only the newest thought as it streams, and the bot's updates where they came.
  run.id = randomUUID();
  for (const message of chat.messages) if (message.runId === runId) message.runId = run.id;
  await display("lines");
  await publish();
  const column = page.locator(".chat-column");
  const closeRail = async () => {
    const close = page.getByRole("button", { name: "Close Studio" });
    if (await close.isVisible()) await close.click();
  };
  await expect(column.locator(".live-thought")).toContainText(secondThought);
  await expect(column).not.toContainText(titles[0]);
  await expect(column).not.toContainText(firstThought);
  await expect(column).toContainText(interim);
  await expect(column.locator(".work-step-label, .island-card, .island-chip")).toHaveCount(0);
  // Off: nothing of the work in the chat while it runs; the rail still says what is happening.
  await display("off");
  await expect(column.locator(".live-thought")).toHaveCount(0);
  await expect(page.locator(".cw-rail-seg.live")).toBeVisible();
  // Full: the turn ends and its line starts open: the thoughts, a line for each stretch of work, and
  // the failed step as a line of its own. A helper's own step ("Helper search") is the crew's: 5 steps.
  await display("full");
  run.status = "Completed";
  run.finished = now + 40;
  chat.messages.push({ ...final, runId: run.id });
  await publish();
  await expect(column).toContainText("All done.");
  await expect(page.locator(".cw-rail-seg.live")).toHaveCount(0);
  const line = column.locator(".work-story-line").last();
  await expect(line).toContainText("5 steps");
  await expect(line.locator(".work-story-failed")).toHaveText(/1 failed/);
  await expect(line).toHaveAttribute("aria-expanded", "true");
  assert.ok(inOrder(await column.innerText(), ["All done.", "Worked"]), "the line is under the answer");
  const fullList = column.locator(".work-story-list").last();
  await expect(fullList.locator(".work-story-row.thought")).toHaveCount(2);
  await expect(fullList.locator(".work-story-row.failed")).toContainText("Failed check");
  assert.ok((await fullList.locator(".work-story-row").count()) <= 6, "the list follows the thoughts, not the steps");
  // A stretch's line opens the side pane's Activity at its steps.
  await fullList.locator(".work-story-row.work:not(.failed) .work-story-work").first().click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await closeRail();
  // Off: no line under the reply; the message's menu still opens the turn's activity.
  await display("off");
  await expect(column.locator(".work-story")).toHaveCount(0);
  await expect(column).toContainText("All done.");
  await display("lines");
  // A group turn has one run but several speakers. Each final reply must stay in the message
  // order around the shared activity, and the run's current speaker owns the live/status avatar.
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), groupChatId);
  await expect(page.locator(".chathead-title h2")).toContainText("Pip, Scout");
  await expect(page.locator(".chat-column")).toContainText("Pip found an answer");
  await expect(page.locator(".chat-column")).toContainText("Scout found an answer");
  assert.equal(await page.locator("article.assistant").filter({ hasText: "Pip found an answer" }).count(), 1, "Pip's reply is rendered once");
  assert.equal(await page.locator("article.assistant").filter({ hasText: "Scout found an answer" }).count(), 1, "Scout's reply is rendered once");
  const speakers = await page.locator(".chat-column .speaker-name").allTextContents();
  assert.ok(speakers.includes("Pip") && speakers.includes("Scout"), "group replies retain speaker identity");
  const groupOrder = await page.locator(".chat-column > *").evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""));
  assert.ok(groupOrder.findIndex((text) => text.includes("Pip found an answer")) < groupOrder.findIndex((text) => text.includes("Scout found an answer")), "group replies retain order");
  await page.locator(".work-story-line").click();
  await expect(page.locator(".work-story-list")).toContainText("Pip is checking");
  const groupRun = current.runs.find((item) => item.id === groupRunId);
  groupRun.status = "Working";
  delete groupRun.finished;
  await publish();
  // A group turn under way is the rail's live segment too, and it opens Activity.
  await page.locator(".cw-rail-seg.live").click();
  await expect(page.locator(".activity-inspector")).toContainText("Pip is checking");
  await page.getByRole("button", { name: "Close Studio" }).click();
  groupRun.status = "Completed";
  groupRun.finished = groupNow + 50;
  await publish();
  // The line keeps the person's own choice for the turn while the window is open: it was opened above.
  await expect(page.getByRole("region", { name: "Turn activity" }).locator(".work-story-line")).toHaveAttribute("aria-expanded", "true");
  console.log("Timeline renderer smoke: single and group turns retain order, speaker identity, and a quiet line for their work; the turn under way is the rail's.");
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
