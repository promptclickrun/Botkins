// Subagents and teammate workers ("child-work-v1") in the window, against the real main process,
// in an isolated data folder. Seeded runs hold one subagent and one teammate that work, one on
// another computer, and two that ended. Threads shows a chat's workers under it, with the finished
// ones folded; a worker opens as a chat of its own with a way back; Activity's Workers view is a
// table by bot; and the rail over the message box (ContextRail.tsx, drawn by WorkerLedger) shows
// "running/total" while a chat has working agents, stays clear of the message box in light and
// dark, and its Agents segment opens the side pane's Agents tab: the rows (one nested under its
// parent), a hover card, a row's history (task first, answer last) and Stop, which asks first.
// Set WORKERS_SHOTS to a folder for pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-workers-"));
const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app") };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(join(dir, "app"));
{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const now = Date.now();
  const talk = (id, botId, title, time, question, answer) => ({
    id, botId, title, time, established: false,
    messages: [{ role: "user", text: question, time }, { role: "assistant", text: answer, time, botId, runId: "run-" + id }],
  });
  data.chats.push(
    talk("release", "pip", "Release checklist", now - 3 * 60_000, "Get the release ready. Draft the changelog and have Scout review the diff.", "On it. A subagent is drafting the changelog, and I asked Scout to review. Their results will come back here."),
    talk("relay", "patch", "Fix flaky relay test", now - 60_000, "Why does the relay test fail?", "Looking into it with a subagent."),
    talk("groceries", "pip", "Grocery list", now - 3_600_000, "Milk, eggs, coffee?", "They're on the list."),
  );
  // Done runs: the list reads them as running workers, as after a turn that ended while they work.
  data.runs = [
    {
      id: "run-release", chatId: "release", title: "Release checklist", time: now - 5 * 60_000, finished: now - 3 * 60_000, status: "Completed",
      agents: [
        { id: "sub-changelog", childWork: true, name: "Changelog draft", status: "Running", stoppable: true, started: now - 252_000, model: "anthropic/claude-sonnet-5", prompt: "Draft the changelog from git log since the last tag." },
        { id: "ask-scout", childWork: true, name: "Scout", status: "Running", stoppable: true, started: now - 160_000, model: "openai/gpt-5.2", prompt: "Review the release diff for missing tests." },
        { id: "ask-remote", childWork: true, name: "Ledger", status: "Running", stoppable: true, started: now - 70_000, prompt: "Check the billing totals on the Mac." },
        { id: "sub-bump", childWork: true, name: "Version bump", status: "Done", started: now - 290_000, finished: now - 270_000, model: "anthropic/claude-haiku-5", prompt: "Bump the version to 0.17.47 in package.json.", result: "Bumped to 0.17.47." },
      ],
      steps: [
        { id: "s1", agentId: "sub-changelog", name: "bash", label: "git log v0.17.46..HEAD --oneline", status: "Done", started: now - 240_000, finished: now - 238_000 },
        { id: "s2", agentId: "sub-changelog", name: "view", label: "Read CHANGELOG.md", status: "Done", started: now - 200_000, finished: now - 199_000 },
        { id: "s3", agentId: "sub-changelog", name: "edit", label: "Draft notes for 0.17.47", status: "Running", started: now - 30_000 },
        { id: "s4", agentId: "sub-bump", name: "edit", label: "Edit package.json", status: "Done", started: now - 280_000, finished: now - 279_000 },
      ],
      teamwork: [
        { id: "ask-scout", botId: "scout", fromBotId: "pip", message: "Review the release diff for missing tests.", status: "working", started: now - 160_000,
          steps: [
            { id: "t1", name: "bash", label: "git diff --stat", status: "Done", started: now - 150_000 },
            { id: "t2", name: "view", label: "Read child-work.mjs", status: "Done", started: now - 120_000 },
            { id: "t3", name: "view", label: "Read subagents.test.mjs", status: "Running", started: now - 20_000 },
          ] },
        { id: "ask-remote", botId: "ledger-remote", fromBotId: "pip", remote: { hostId: "mac", hostName: "Mac Studio", botName: "Ledger" }, message: "Check the billing totals on the Mac.", status: "working", started: now - 70_000, steps: [] },
      ],
    },
    {
      id: "run-relay", chatId: "relay", title: "Fix flaky relay test", time: now - 2 * 60_000, finished: now - 60_000, status: "Completed",
      agents: [
        { id: "sub-bisect", childWork: true, name: "Bisect relay-phone", status: "Running", stoppable: true, started: now - 58_000, model: "anthropic/claude-sonnet-5", prompt: "Bisect the failing relay-phone test." },
        { id: "sub-ci", childWork: true, name: "Read CI logs", status: "Failed", started: now - 700_000, finished: now - 640_000, detail: "The CI log page refused the request (403)." },
      ],
      steps: [{ id: "b1", agentId: "sub-bisect", name: "bash", label: "node --test relay-phone", status: "Running", started: now - 10_000 }],
    },
    // An agent that a worker of the earlier turn started: a row whose parent is in another run is
    // drawn under it in the Agents tab (a parent in its own run rolls the child into its row).
    {
      id: "run-release-2", chatId: "release", title: "Release checklist", time: now - 100_000, finished: now - 60_000, status: "Completed",
      agents: [{ id: "sub-proof", childWork: true, name: "Changelog proofread", status: "Running", stoppable: true, started: now - 40_000, parentAgentId: "sub-changelog", model: "anthropic/claude-haiku-5", prompt: "Proofread the changelog draft." }],
      steps: [],
    },
    ...(data.runs ?? []),
  ];
  writeFileSync(file, JSON.stringify(data));
}
const shots = process.env.WORKERS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const errors = [];
const app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
try {
  const page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await atHome(page);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
  const shot = (name) => shots && page.screenshot({ path: join(shots, name + ".png") });
  const setTheme = async (mode) => {
    await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), mode);
    await page.locator(`html[data-mode="${mode}"]`).waitFor();
    await page.waitForTimeout(150);
  };

  const listed = await page.evaluate(() => window.botkins.snapshot().then((s) => s.childWork.map((r) => [r.id, r.status, r.kind])));
  assert.deepEqual(new Map(listed.map(([id, status]) => [id, status])).get("sub-changelog"), "running");
  assert.ok(listed.some(([id, , kind]) => id === "ask-scout" && kind === "teammate"));

  // Threads: the release chat's working workers under it, the finished one folded.
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Threads", exact: true }).click();
  await page.locator(".chatrow strong", { hasText: "Release checklist" }).first().click();

  const fold = page.locator('.work-story-line').filter({hasText: '3 still running'});
  await fold.waitFor();
  assert.equal(await page.locator('.cw-rail-seg[data-key="agents"], .live-work').count(), 0, 'the main turn ended');
  assert.equal(await page.locator(".cw-dock, .cw-dock-trigger, .cw-strip, .cw-ledger").count(), 0, "the Workers notch and the old ledger bars are gone");
  // Stays clear of the message box and inside the chat column, wherever the window is.
  const railFits = () => page.evaluate(() => {
    const capsule = document.querySelector(".work-story-line")?.getBoundingClientRect();
    const composer = document.querySelector(".composer-glass")?.getBoundingClientRect();
    const column = document.querySelector(".chat-main")?.getBoundingClientRect();
    const messages = document.querySelector(".messages-wrap")?.getBoundingClientRect();
    if (!capsule || !composer || !column || !messages) return { ok: false, why: "something is missing", capsule, composer, column };
    const ok = capsule.height > 0 && capsule.width > 0 && capsule.bottom <= composer.top + 1 && capsule.top >= messages.top &&
      capsule.left >= column.left - 1 && capsule.right <= column.right + 1 && capsule.right <= innerWidth && capsule.left >= 0;
    return { ok, capsule: [capsule.left, capsule.top, capsule.right, capsule.bottom], composer: [composer.left, composer.top, composer.right, composer.bottom], column: [column.left, column.right] };
  });
  const fits = async (what) => {
    const found = await railFits();
    assert.ok(found.ok, "the rail stays clear of the message box and inside the chat column " + what + ": " + JSON.stringify(found));
  };
  await fits("in light");
  await shot("1-rail-light");
  await setTheme("dark");
  await fits("in dark");
  await shot("1b-rail-dark");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 760));
  await page.waitForTimeout(250);
  await fits("in dark at 760px");
  await setTheme("light");
  await fits("in light at 760px");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
  await page.waitForTimeout(250);

  // The threads column may start folded: show it.
  const unfold = page.getByRole("button", { name: "Show side column", exact: true }).first();
  if (await unfold.isVisible().catch(() => false)) await unfold.click();
  const kids = page.locator(".cw-thread-kids").first();
  await kids.waitFor();
  assert.equal(await page.locator(".cw-kid", { hasText: "Version bump" }).count(), 0, "a finished worker is folded");

  // The menu still opens all agents, including the fourth worker from a different run.
  await page.locator('.chathead-tools').getByRole('button', {name: 'Chat options'}).click();
  await page.getByRole('menuitem', {name: 'Agents', exact:true}).click();
  const pane = page.getByRole("complementary", { name: "Studio" });
  await pane.getByRole("tab", { name: "Agents", exact: true }).waitFor();
  assert.equal(await pane.getByRole("tab", { name: "Agents", exact: true }).getAttribute("aria-selected"), "true", "the Agents tab is in front");
  const list = pane.getByRole("region", { name: "Agents" });
  await list.waitFor();
  const agentRow = (name) => list.getByRole("button", { name: new RegExp("^" + name + ",") });
  for (const name of ["Changelog draft", "Scout", "Ledger", "Version bump", "Changelog proofread"]) await agentRow(name).waitFor();
  assert.equal(await list.getByRole("button", { name: /^[^,]+, (Running|Working|Done|Failed|Stopped)/ }).count() >= 5, true, "each worker is a row with its status in its name");
  const nesting = await page.evaluate(() => {
    const items = [...document.querySelectorAll(".cw-agents-list li.cw-agent")];
    const at = (label) => items.findIndex((li) => li.querySelector(".cw-agent-title")?.textContent === label);
    const parent = items[at("Changelog draft")];
    const child = items[at("Changelog proofread")];
    const left = (li) => li?.querySelector(".cw-agent-open")?.getBoundingClientRect().left ?? 0;
    return { parentAt: at("Changelog draft"), childAt: at("Changelog proofread"), childNested: !!child?.classList.contains("nested"), parentNested: !!parent?.classList.contains("nested"), parentStartedOne: !!parent?.querySelector('[title="Started 1 worker"]'), parentLeft: left(parent), childLeft: left(child) };
  });
  assert.equal(nesting.childAt, nesting.parentAt + 1, "the nested row follows its parent: " + JSON.stringify(nesting));
  assert.ok(nesting.childNested && !nesting.parentNested && nesting.parentStartedOne, "the child is nested under a parent that says it started 1 worker: " + JSON.stringify(nesting));
  assert.ok(nesting.childLeft > nesting.parentLeft, "the nested row is indented: " + JSON.stringify(nesting));
  await fits("with the Agents tab open");
  await shot("1c-agents-tab");

  // A row's hover card: kind, model, where it runs and the start of its task.
  await agentRow("Changelog draft").hover();
  const card = page.getByRole("tooltip");
  await card.waitFor();
  await card.getByText("Draft the changelog from git log since the last tag.").waitFor();
  await card.getByText("claude-sonnet-5").waitFor();
  await page.mouse.move(5, 5);
  await card.waitFor({ state: "detached" });
  await agentRow("Ledger").hover();
  await card.locator("dd", { hasText: /^Mac Studio$/ }).waitFor();
  await page.mouse.move(5, 5);
  await card.waitFor({ state: "detached" });

  // A finished row opens that agent's history: its task first, its answer last. Tools is the other tab.
  await agentRow("Version bump").click();
  const history = pane.getByRole("region", { name: "Version bump" });
  await history.waitFor();
  assert.equal(await history.getByRole("tab", { name: "History" }).getAttribute("aria-selected"), "true", "History is the tab in front");
  const entries = history.locator("ol.cw-history > li");
  await entries.first().getByText("Bump the version to 0.17.47 in package.json.").waitFor();
  assert.match(await entries.first().textContent(), /asked/, "the task comes first");
  assert.match(await entries.last().textContent(), /Version bump answered.*Bumped to 0\.17\.47\./, "the answer comes last");
  await shot("1d-agent-history");
  await history.getByRole("tab", { name: /^Tools/ }).click();
  await history.getByText("Edit package.json").waitFor();
  await history.getByRole("tab", { name: "History" }).click();
  await history.getByRole("button", { name: "All agents" }).click();
  await list.waitFor();

  // Stop asks before it stops: Cancel leaves the agent running; the yes sends the call. The seeded agent
  // is not a live one, so the computer answers that it can't stop it, which shows as an alert.
  const dialog = page.getByRole("dialog", { name: "Stop Changelog draft?" });
  const stopRow = async () => {
    await agentRow("Changelog draft").hover();
    await list.getByRole("button", { name: "Stop Changelog draft", exact: true }).click();
    await dialog.waitFor();
  };
  await stopRow();
  await dialog.getByText("It stops where it is").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.equal(await list.getByRole("alert").count(), 0, "Cancel stops nothing");
  assert.match(await agentRow("Changelog draft").getAttribute("aria-label"), /Running|Working/, "the agent still runs after Cancel");
  await stopRow();
  await dialog.getByRole("button", { name: "Stop worker" }).click();
  await dialog.waitFor({ state: "detached" });
  await list.getByRole("alert").filter({ hasText: "Couldn't stop it" }).waitFor();
  // The same question from inside the agent's own view.
  await agentRow("Scout").click();
  const scout = pane.getByRole("region", { name: "Scout" });
  await scout.getByRole("button", { name: "Stop worker" }).click();
  await page.getByRole("dialog", { name: "Stop Scout?" }).getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("dialog", { name: "Stop Scout?" }).waitFor({ state: "detached" });
  await scout.getByRole("button", { name: "All agents" }).click();

  // Back to the Threads rows: re-open the column if opening the side pane folded it.
  if (await unfold.isVisible().catch(() => false)) await unfold.click();
  await kids.waitFor();

  // A worker opens as a chat of its own in the chat pane, and its header leads back to its parent.
  await page.locator(".cw-kid", { hasText: "Changelog draft" }).click();
  const workerChat = page.locator(".worker-chat");
  await workerChat.locator(".chathead h2", { hasText: "Changelog draft" }).waitFor();
  await workerChat.locator("article.worker-task", { hasText: "Draft the changelog" }).waitFor();
  // Its work is the chat's own live row, and its tool calls are a click away.
  await workerChat.locator('.live-bubble > button[aria-label*="Draft notes for 0.17.47"]').waitFor();
  await workerChat.getByRole("button", { name: /^Tool calls/ }).click();
  await workerChat.getByRole("region", { name: "Tool calls" }).getByText("Read CHANGELOG.md").waitFor();
  await workerChat.getByRole("button", { name: "Conversation" }).click();
  // The way back, the title and the specs sit inside the head at any text size and width.
  const inside = () => page.evaluate(() => {
    const root = document.querySelector(".worker-chat");
    const head = root?.querySelector(".chathead")?.getBoundingClientRect();
    if (!root || !head) return false;
    return [".chathead-back", ".chathead-title h2", ".chathead-title .cw-crumb", ".cw-specs"].every((sel) => {
      const r = root.querySelector(sel)?.getBoundingClientRect();
      return !!r && r.height > 0 && r.top >= head.top - 1 && r.bottom <= head.bottom + 1 && r.left >= head.left - 1 && r.right <= head.right + 1;
    });
  });
  assert.ok(await inside(), "the worker's head holds its way back at text scale 1");
  await shot("2-worker-chat");
  await page.evaluate(() => document.documentElement.style.setProperty("--text-scale", "1.3"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 820));
  await page.waitForTimeout(300);
  assert.ok(await inside(), "the worker's head holds its way back at text scale 1.3 and 900px");
  await shot("2b-worker-chat-text-1.3");
  await page.evaluate(() => document.documentElement.style.removeProperty("--text-scale"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
  // A teammate on another computer takes no messages here: its chat says so.
  await page.locator(".cw-kid", { hasText: "Ledger" }).click();
  await workerChat.locator(".cw-model-chip", { hasText: "Runs on Mac Studio" }).waitFor();
  await workerChat.getByRole("status").filter({ hasText: "read-only" }).waitFor();
  await shot("3-remote-teammate");
  await workerChat.locator(".chathead-back").click();
  await workerChat.waitFor({ state: "detached" });

  // A chat without active workers has no composer dock.
  if (await unfold.isVisible().catch(() => false)) await unfold.click();
  await page.locator(".chatrow strong", { hasText: "Grocery list" }).first().click();
  await page.locator(".composer-glass").waitFor();
  assert.equal(await page.getByRole("toolbar", { name: "Attached to this chat" }).count(), 0, "no rail on a chat with nothing attached");
  assert.equal(await page.getByRole("button", { name: /^Agents,/ }).count(), 0, "no Agents segment on a chat with no active workers");

  // Activity: the Workers view is a table by bot.
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Work", exact: true }).click().catch(() => {});
  await page.evaluate(() => document.querySelector('[aria-label="Activity"]') || null);
  const activity = page.getByRole("button", { name: /^Activity/ }).first();
  await activity.click();
  await page.getByRole("tab", { name: /^Workers/ }).click();
  await page.locator(".cw-table").waitFor();
  assert.ok(await page.locator(".cw-model.none", { hasText: "Runs on Mac Studio" }).count());
  assert.ok(await page.locator(".cw-row.running .danger", { hasText: "Stop" }).count(), "a working row has Stop");
  await shot("4-activity-workers");
  await page.getByRole("button", { name: /^Last day/ }).click();
  await page.locator(".cw-row.failed").waitFor();
  await shot("5-activity-last-day");
  assert.deepEqual(errors, []);
  console.log("Workers: the rail over the message box reads 4/5 and stays clear of it in light, dark and at 760px; its Agents segment opens the Agents tab with a nested row, a hover card, a row's history (task first, answer last) and Stop that asks first; Threads rows, the worker thread and Activity's table hold; no rail on a chat with nothing attached.");
} finally {
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
