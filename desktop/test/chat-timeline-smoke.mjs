// Synthetic workspace only. The disclosure precedes the final answer; live work sits by Ripple.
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
  // A finished turn is one quiet line above its reply: no chip, no card.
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
  await expect(footer.locator('.work-story-line')).toHaveCount(0);
  await expect(page.locator('.work-story + article.assistant')).toContainText('All done.');
  const rest = await footer.evaluate((row) => {
    const label = document.querySelector(".work-story-words");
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
  // Completed jobs stay in the open history without adding permanent counts to the summary.
  await expect(page.getByRole("region", { name: "Crew" })).toHaveCount(0);
  await expect(doneLine).toHaveText(/^Worked for \d+s$/);
  await expect(page.locator('.work-jobs button').filter({ hasText: 'Build in background' })).toContainText(/Done|Finished/i);
  await expect(page.locator('.work-jobs button').filter({ hasText: 'File reader' })).toContainText(/Done|Finished/i);
  await doneLine.click();
  await expect(page.locator(".work-story-list")).toHaveCount(0);
  const taskRail = page.locator('.chathead-tools').getByRole("button", { name: /^Todos, / });
  await expect(taskRail).toHaveCount(1);
  await expect(taskRail).toHaveAccessibleName("Todos, 1 of 2 completed");
  await expect(taskRail.locator('bdi')).toHaveText("1/2");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toContainText("Write the summary");
  await page.getByRole('button', {name:'Close Todos'}).click();
  await expect(taskRail).toBeFocused();
  const activeRun = current.runs.find((run) => run.id === runId);
  activeRun.status = "Working";
  delete activeRun.finished;
  // A turn under way has its stream open, as the computer sends it.
  current.streams = { ...current.streams, [chatId]: "" };
  await publish();
  // The toggle reveals foreground groups and the two inspector routes above Ripple.
  await expect(page.getByRole("region", { name: "Crew" })).toHaveCount(0);
  await expect(page.locator(".turn-status-line, .island-chip")).toHaveCount(0);
  const liveSegment = page.locator(".live-work .work-story-line");
  await expect(liveSegment).toBeVisible();
  await expect(page.locator('.cw-rail-seg.live, .cw-rail-seg[data-key="agents"]')).toHaveCount(0);
  await expect(page.locator('.live-work .ripple')).toBeVisible();
  await liveSegment.click();
  await page.locator('.live-work .work-jobs button').filter({hasText:'Build in background'}).click();
  await expect(page.getByRole("tabpanel", { name: "Crew" })).toContainText("Build in background");
  await page.locator('.live-work .work-jobs button').filter({hasText:'File reader'}).click();
  await expect(page.locator(".side-pane")).toContainText("File reader");
  await page.locator('.live-work .work-story-log').click();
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
  await expect(taskRail).toHaveAccessibleName("Todos, 1 of 2 completed");
  await taskRail.click();
  const checklist = page.getByRole('dialog', {name: 'Todos', exact: true});
  await expect(checklist.locator('header bdi')).toHaveText('1/2');
  const opened = await checklist.elementHandle();
  next.todos = activeChat.todos = activeChat.todos.map(todo => ({ ...todo, status: "done" }));
  await publish();
  await expect(taskRail.locator('bdi')).toHaveText("2/2");
  await expect(checklist.locator('header bdi')).toHaveText('2/2');
  next.status = "Completed";
  await publish();
  await expect(taskRail).toHaveCount(0);
  await expect(checklist).toBeVisible();
  assert.ok(await opened.evaluate(el => el.isConnected && el.open), 'completion preserves the open checklist and its scroll position');
  await page.keyboard.press('Escape');
  await expect(checklist).toHaveCount(0);
  const options = page.locator('.chathead-tools').getByRole('button', {name: 'Chat options'});
  await expect(options).toBeFocused();
  await options.click();
  await page.getByRole('menuitem', {name:'Todos', exact:true}).click();
  await expect(checklist.locator('header bdi')).toHaveText('2/2');
  await checklist.getByRole('button', {name:'Close Todos'}).click();
  await expect(checklist).toHaveCount(0);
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
  await expect(taskRail).toHaveAccessibleName("Todos, 1 of 3 completed, 1 failed, 1 cancelled");
  const fresh = nextTurn();
  await publish();
  await expect(taskRail).toHaveCount(0);
  fresh.todos = [{ id: "t4", title: "Fresh task", status: "pending" }];
  await publish();
  await expect(taskRail.locator('bdi')).toHaveText("0/1");
  await expect(taskRail).toHaveAttribute("aria-expanded", "false");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toContainText("Fresh task");
  // Back to the seeded turn, with its one step, for the display choices.
  for (const key of Object.keys(current)) delete current[key];
  Object.assign(current, structuredClone(seeded));
  current.runs.find((item) => item.id === runId).steps.splice(1);
  await publish();
  if (await page.locator("#task-drawer").isVisible()) await page.getByRole('button', {name:'Close Todos'}).click();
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
  // One headline of the newest thought: its sentence, without the full stop. Activity has the thought.
  await expect(liveSegment.locator(".work-story-words")).toHaveText(secondThought.replace(/\.$/, ""));
  await expect(column).not.toContainText(titles[0]);
  await expect(column).not.toContainText(firstThought);
  await expect(column).toContainText(interim);
  await expect(column.locator(".work-step-label, .island-card, .island-chip")).toHaveCount(0);
  // Off: nothing of the work in the chat while it runs; Ripple remains.
  await display("off");
  await expect(liveSegment.locator(".work-story-words")).toHaveCount(0);
  await expect(liveSegment).toHaveCount(0);
  await expect(page.locator('.ripple')).toBeVisible();
  // Full opens while working and collapses on completion. Check the thoughts, a line for each stretch of work, and
  // the failed step as a line of its own. A helper's own step ("Helper search") is the crew's: 5 steps.
  await display("full");
  await expect(liveSegment).toHaveAttribute("aria-expanded", "true");
  run.status = "Completed";
  run.finished = now + 40;
  chat.messages.push({ ...final, runId: run.id });
  await publish();
  await expect(column).toContainText("All done.");
  await expect(page.locator(".live-work")).toHaveCount(0);
  const line = column.locator(".work-story-line").last();
  await expect(line).toHaveAccessibleName(/5 steps/);
  await expect(line.locator(".work-story-failed")).toHaveText(/1 failed/);
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await line.click();
  assert.ok(inOrder(await column.innerText(), ["Worked for", "All done."]), "the line is above the answer");
  const fullList = column.locator(".work-story-list").last();
  await expect(fullList.locator(".work-story-row.thought")).toHaveCount(2);
  await expect(fullList.locator(".work-story-row.failed")).toContainText("Failed check");
  assert.ok((await fullList.locator(".work-story-row").count()) <= 6, "the list follows the thoughts, not the steps");
  // A stretch reveals individual tools, each with details and an Activity target.
  await fullList.locator(".work-story-row.work:not(.failed) .work-story-work").first().click();
  await fullList.locator('.work-call .work-story-work').first().click();
  await fullList.getByRole('button', {name:/Open in Activity/}).click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await closeRail();
  await line.click();
  await display("off");
  await expect(line).toHaveAttribute("aria-expanded", "false");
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
  // This group turn has updates but no tools. Activity remains available in the menu.
  await page.locator('.chathead-tools').getByRole('button', {name:'Chat options'}).click();
  await page.getByRole('menuitem', {name:'Activity', exact:true}).click();
  await expect(page.locator(".activity-inspector")).toContainText("Pip is checking");
  await page.getByRole("button", { name: "Close Studio" }).click();
  groupRun.status = "Completed";
  groupRun.finished = groupNow + 50;
  await publish();
  // The line keeps the person's own choice for the turn while the window is open: it was opened above.
  await expect(page.getByRole("region", { name: "Turn activity" }).locator(".work-story-line")).toHaveAttribute("aria-expanded", "true");
  console.log("Timeline renderer smoke: work precedes the last reply, live steps sit by Ripple, and speaker order is preserved.");
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
