// Renderer smoke for the ordered turn timeline. It uses only synthetic workspace data: no
// provider call is made. The folded transcript must retain the person's steer, and the side pane's
// Activity tab (Details) must expose work hidden by the Thinking and updates preference.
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
  // Use the same viewer-local preference record and change event as Settings.
  const display = (steps, thinking, foldFinishedSteps) => page.evaluate((choices) => {
    localStorage.setItem("botkins.chatDisplay", JSON.stringify(choices));
    window.dispatchEvent(new Event("botkins.chatDisplay"));
  }, { steps, stepsPicked: true, thinking, thinkingPicked: true, foldFinishedSteps });
  const current = await page.evaluate(() => window.botkins.snapshot());
  // The window keeps the newest whole state it was sent (src/hotState.ts): the test's states stay newer
  // than any the app sends while the test clicks around.
  let seq = 1e9;
  const publish = () => app.evaluate(({ BrowserWindow }, snapshot) => BrowserWindow.getAllWindows()[0].webContents.send("changed", snapshot), { ...current, seq: ++seq });
  await display("folded", "hidden", true);
  // A one-bot turn's work is the activity island: folded, a finished turn is the done chip.
  const doneChip = page.locator(".island-chip[data-state=done]");
  await expect(doneChip).toContainText("Worked");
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
    const label = row.querySelector(".island-chip-txt");
    const main = row.querySelector(".msg-footer-main").getBoundingClientRect();
    return { clipped: label.scrollWidth > label.clientWidth, main: main.width, row: row.getBoundingClientRect().width, height: row.getBoundingClientRect().height };
  });
  assert.equal(rest.clipped, false, "the receipt is not truncated in a 720px window");
  assert.equal(rest.main, rest.row, "the receipt group fills the footer row");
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
  await expect(plainFooter.locator(".island-slot, .timeline-fold-line")).toHaveCount(0);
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
  // The chip opens to the finished card, and its Log opens the side pane's Activity tab.
  await doneChip.click();
  await expect(page.locator(".island-card .island-badge")).toHaveText("Finished");
  await page.locator(".island-card").getByRole("button", { name: /^Log/ }).click();
  // Log is the side pane's Activity tab: the whole story, the thinking and updates the chat hides included.
  const activity = page.locator(".activity-inspector");
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(activity).toContainText("I checked the first file.");
  await expect(activity).toContainText("Read the workspace before writing");
  const inOrder = (text, words) => words.map((word) => text.indexOf(word)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]));
  const seeded = structuredClone(current);
  const chips = await page.locator(".canvas-chips .canvas-chip").allInnerTexts();
  assert.equal(chips.some((c) => /In the background/.test(c)), false, "no background helper bar above the message box");
  const story = await activity.locator(".insp-list").innerText();
  assert.ok(inOrder(story, ["Read the workspace before writing", "I checked the first file.", "Read file", "Inspect result"]), "the story is in the order it happened: " + story);
  assert.doesNotMatch(story, /Build in background/, "a background command belongs to Crew, not Activity");
  // Once finished, the crew summary is folded into the island's receipt rather than a separate crew card.
  await expect(page.getByRole("region", { name: "Crew" })).toHaveCount(0);
  await expect(page.locator(".island-card .island-now")).toContainText(/\d+ (helper|command)s? finished/);
  await page.locator(".island-card").getByRole("button", { name: "Collapse" }).click();
  const taskRail = page.getByRole("button", { name: /^Todos / });
  await expect(taskRail).toHaveCount(1);
  await expect(taskRail).toHaveText("Todos 1/2");
  await taskRail.click();
  await expect(page.locator("#task-drawer")).toContainText("Write the summary");
  await taskRail.click();
  const activeRun = current.runs.find((run) => run.id === runId);
  activeRun.status = "Working";
  await publish();
  // While the turn runs, the crew card sits in the feed and a row opens the Crew tab on that helper.
  const crewCard = page.getByRole("region", { name: "Crew" });
  await expect(crewCard.locator(".crew-card-head")).toHaveAttribute("aria-expanded", "false");
  await expect(crewCard).toContainText(/1 (helper|command)/);
  await crewCard.locator(".crew-card-head").click();
  await crewCard.getByRole("button", { name: /^File reader/ }).click();
  await expect(page.getByRole("tab", { name: "Crew" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".crew-member")).toContainText("Reads the second file");
  await expect(page.getByRole("tabpanel", { name: "Crew" })).toContainText("Build in background");
  await crewCard.locator(".crew-card-head").click();
  // While the live island is in view the quiet status line above the message box hides; the card's Log
  // opens Activity on the turn, and the story follows new steps.
  await expect(page.locator(".island-chip[data-state=run]")).toBeVisible();
  await expect(page.locator(".turn-status-line")).toHaveCount(0);
  await page.locator(".island-chip").click();
  await page.locator(".island-card").getByRole("button", { name: /^Log/ }).click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(activity.locator(".insp-row").last()).toContainText("Inspect result");
  activeRun.steps.push({ id: "live", name: "bash", label: "Check result", status: "Running", started: now + 31 });
  await publish();
  await expect(activity.locator(".insp-row").last()).toContainText("Check result");
  const activeChat = current.chats.find((chat) => chat.id === chatId);
  activeRun.status = "Completed";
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
  next.todos = activeChat.todos = [
    { id: "t1", title: "Done task", status: "done" },
    { id: "t2", title: "Cancelled task", status: "cancelled" },
    { id: "t3", title: "Failed task", status: "failed" },
  ];
  next.status = "Completed";
  await publish();
  await expect(taskRail).toBeVisible();
  const fresh = nextTurn();
  await publish();
  await expect(taskRail).toHaveCount(0);
  fresh.todos = [{ id: "t4", title: "Fresh task", status: "pending" }];
  await publish();
  await expect(taskRail).toHaveText("Todos 0/1");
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
  // A fresh turn: the island keeps the person's chip or card choice per turn, and this one was opened above.
  run.id = randomUUID();
  for (const message of chat.messages) if (message.runId === runId) message.runId = run.id;
  await display("folded", "folded", true);
  await publish();
  const column = page.locator(".chat-column");
  const chip = column.locator(".island-chip");
  // Folded: the island starts as the chip, labeled from the run. Updates are their own switch:
  // they stay in the chat whatever Steps and Thinking are set to.
  await expect(chip).toHaveAttribute("data-state", "run");
  await expect(column).not.toContainText(titles[0]);
  await expect(column).not.toContainText(firstThought);
  await expect(column).toContainText(interim);
  await expect(column.locator(".work-step-label")).toHaveCount(0);
  const closeRail = async () => {
    const close = page.getByRole("button", { name: "Close side pane" });
    if (await close.isVisible()) await close.click();
  };
  // Open starts the island as the card on a new turn: the Now row, a segment per step and the
  // newest three finished steps. A helper's own step ("Helper search") is the crew's: 5 steps.
  const folded = run.id;
  run.id = randomUUID();
  for (const message of chat.messages) if (message.runId === folded) message.runId = run.id;
  await display("open", "open", false);
  await publish();
  const card = column.locator(".island-card");
  await expect(card).toHaveCount(1);
  await expect(card.locator(".island-badge")).toHaveText("Running");
  await expect(card.locator(".island-prog span")).toHaveCount(5);
  await expect(card.locator(".island-step")).toHaveCount(3);
  await expect(card.locator(".island-cnt")).toHaveText("5/5");
  await expect(column).toContainText(interim);
  await expect(column.locator(".work-step-label")).toHaveCount(0);
  // A step opens its inspector over the list.
  await card.locator(".island-step").first().click();
  await expect(card.locator(".island-insp")).toContainText("Share");
  await card.getByRole("button", { name: "Close" }).click();
  await expect(card.locator(".island-insp")).toHaveCount(0);
  // Collapse is the chip, for this turn only: the choice is not saved to settings.
  await card.getByRole("button", { name: "Collapse" }).click();
  await expect(chip).toHaveAttribute("data-state", "run");
  run.status = "Completed";
  run.finished = now + 40;
  chat.messages.push({ ...final, runId: run.id });
  await publish();
  await expect(column).toContainText("All done.");
  // The finished island is the done chip under the answer.
  await expect(column.locator(".island-chip[data-state=done]")).toContainText("5 steps");
  assert.ok(inOrder(await column.innerText(), ["All done.", "Worked"]), "the receipt is under the answer");
  await expect(column.locator(".timeline-fold-line")).toHaveCount(0);
  // Failed only: no step rows in the chat; the island holds the turn.
  await display("failed", "hidden", false);
  await expect(column.locator(".work-step-label")).toHaveCount(0);
  await expect(column.locator(".interim-update")).toHaveCount(0);
  await expect(column).not.toContainText(firstThought);
  await expect(column).toContainText("All done.");
  chat.messages = [];
  run.status = "Working";
  delete run.finished;
  run.id = randomUUID();
  await display("open", "open", false);
  await publish();
  await expect(column.locator(".island-slot")).toHaveCount(1);
  await expect(column.locator(".island-card")).toHaveCount(1);
  // With Steps and Thinking Open, the turn ends and its card folds to the done chip, as on the phone.
  run.status = "Completed";
  run.finished = now + 50;
  chat.messages.push({ ...final, runId: run.id });
  await publish();
  await expect(column.locator(".island-chip[data-state=done]")).toContainText("Worked");
  await expect(column.locator(".island-card")).toHaveCount(0);
  // A click on the receipt opens the finished card, and it stays open as the chat draws again.
  await column.locator(".island-chip[data-state=done]").click();
  await expect(column.locator(".island-card .island-badge")).toHaveText("Finished");
  await publish();
  await expect(column.locator(".island-card .island-badge")).toHaveText("Finished");
  await display("folded", "folded", true);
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
  await page.locator(".timeline-fold-line").click();
  await expect(page.locator(".chapter-summary")).toContainText("Pip is checking");
  const groupRun = current.runs.find((item) => item.id === groupRunId);
  groupRun.status = "Working";
  delete groupRun.finished;
  await publish();
  // A group turn has no island: its quiet status line opens Activity.
  const statusLine = page.locator(".turn-status-line");
  await statusLine.click();
  await expect(page.locator(".activity-inspector")).toContainText("Pip is checking");
  await page.getByRole("button", { name: "Close side pane" }).click();
  groupRun.status = "Completed";
  groupRun.finished = groupNow + 50;
  await publish();
  await expect(page.getByRole("region", { name: "Turn activity" }).locator(".timeline-fold-line")).toHaveAttribute("aria-expanded", "false");
  console.log("Timeline renderer smoke: single and group turns retain order, speaker identity, and folded activity.");
} finally {
  if (app) await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
