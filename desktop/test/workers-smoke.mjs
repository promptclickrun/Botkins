// Subagents and teammate workers ("child-work-v1") in the window, against the real main process,
// in an isolated data folder. Seeded runs hold one subagent and one teammate that work, one on
// another computer, and two that ended. Threads shows a chat's workers under it, with the finished
// ones folded; a worker opens as a read-only thread with a way back; Activity's Workers view is a
// table by bot; and the strip above the message box shows who still works for the chat.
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
        { id: "sub-bump", childWork: true, name: "Version bump", status: "Done", started: now - 290_000, finished: now - 270_000, model: "anthropic/claude-haiku-5", result: "Bumped to 0.17.47." },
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

  const listed = await page.evaluate(() => window.botkins.snapshot().then((s) => s.childWork.map((r) => [r.id, r.status, r.kind])));
  assert.deepEqual(new Map(listed.map(([id, status]) => [id, status])).get("sub-changelog"), "running");
  assert.ok(listed.some(([id, , kind]) => id === "ask-scout" && kind === "teammate"));

  // Threads: the release chat's working workers under it, the finished one folded.
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name: "Threads", exact: true }).click();
  await page.locator(".chatrow strong", { hasText: "Release checklist" }).first().click();
  await page.locator(".cw-strip").waitFor();
  // The threads column may start folded: show it.
  const unfold = page.getByRole("button", { name: "Show threads", exact: true }).first();
  if (await unfold.isVisible().catch(() => false)) await unfold.click();
  const kids = page.locator(".cw-thread-kids").first();
  await kids.waitFor();
  await page.locator(".cw-strip").waitFor();
  assert.equal(await page.locator(".cw-kid", { hasText: "Version bump" }).count(), 0, "a finished worker is folded");
  await shot("1-threads-and-strip");

  // A worker opens as a read-only thread, and goes back to its parent.
  await page.locator(".cw-kid", { hasText: "Changelog draft" }).click();
  await page.locator(".cw-thread h2", { hasText: "Changelog draft" }).waitFor();
  await page.locator(".cw-ev", { hasText: "Draft the changelog" }).waitFor();
  await page.locator(".cw-ev", { hasText: "Read CHANGELOG.md" }).waitFor();
  // The breadcrumb, title and line under it sit inside the head at any text size and width.
  const inside = () => page.evaluate(() => {
    const head = document.querySelector(".cw-thread-head").getBoundingClientRect();
    return [".cw-crumb", ".cw-thread-title h2", ".cw-thread-sub"].every((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return r.height > 0 && r.top >= head.top && r.bottom <= head.bottom;
    });
  });
  assert.ok(await inside(), "the worker's head holds its breadcrumb at text scale 1");
  await shot("2-worker-thread");
  await page.evaluate(() => document.documentElement.style.setProperty("--text-scale", "1.3"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 820));
  await page.waitForTimeout(300);
  assert.ok(await inside(), "the worker's head holds its breadcrumb at text scale 1.3 and 900px");
  await shot("2b-worker-thread-text-1.3");
  await page.evaluate(() => document.documentElement.style.removeProperty("--text-scale"));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
  await page.locator(".cw-kid", { hasText: "Ledger" }).click();
  await page.locator(".cw-thread-sub", { hasText: "Runs on Mac Studio" }).waitFor();
  await shot("3-remote-teammate");
  await page.locator(".cw-crumb").click();
  await page.locator(".cw-thread").waitFor({ state: "detached" });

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
  console.log("workers smoke: ok");
} finally {
  await app.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
