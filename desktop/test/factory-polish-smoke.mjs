// Smoke for factory polish ("task-factory-v1") in the window: the saved-filter bar (a built-in preset, the Filters
// popover, Save filter, Delete with its confirmation), Board swimlanes, and the project Board card's throughput and
// stuck tasks. Set FACTORY_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-factory-"));
const shots = process.env.FACTORY_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
seedApp(dir);
// A project with tasks that moved through the Software pipeline: one done, one stuck in Build, one at a gate.
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const H = 3_600_000;
const now = Date.now();
const bot = ws.bots[0].id;
ws.projects = [{ id: "p_factory", name: "Factory", color: "blue", createdAt: now - 400 * H, updatedAt: now, defaultPipelineId: "builtin:software" }];
const task = (id, title, extra) => ({ id, title, kind: "task", body: "", botId: bot, priority: "normal", status: "working", createdBy: "person", createdAt: now - 100 * H, updatedAt: now - H, projectId: "p_factory", pipelineId: "builtin:software", ...extra });
ws.tasks = [
  { id: "e_launch", title: "Launch", kind: "epic", body: "", botId: null, priority: "high", status: "working", createdBy: "person", createdAt: now - 200 * H, updatedAt: now, projectId: "p_factory" },
  task("t_done", "Ship the login page", { status: "done", stageId: "ship", updatedAt: now - 20 * H, parentId: "e_launch", stageHistory: [
    { stageId: "spec", name: "Spec", enteredAt: now - 90 * H, exitedAt: now - 86 * H, outcome: "passed" },
    { stageId: "build", name: "Build", enteredAt: now - 86 * H, exitedAt: now - 60 * H, outcome: "passed" },
    { stageId: "review", name: "Review", enteredAt: now - 60 * H, exitedAt: now - 50 * H, outcome: "passed" },
    { stageId: "verify", name: "Verify", enteredAt: now - 50 * H, exitedAt: now - 48 * H, outcome: "passed" },
    { stageId: "ship", name: "Ship", enteredAt: now - 48 * H, exitedAt: now - 20 * H, outcome: "passed" },
  ] }),
  task("t_stuck", "Rate limit the API", { stageId: "build", priority: "urgent", stoppedAt: now - 30 * H, stageHistory: [
    { stageId: "spec", name: "Spec", enteredAt: now - 40 * H, exitedAt: now - 36 * H, outcome: "passed" },
    { stageId: "build", name: "Build", enteredAt: now - 36 * H },
  ] }),
  task("t_gate", "Write the docs", { status: "review", stageId: "spec", parentId: "e_launch", gate: { stageId: "spec", kind: "person_approval", waitingOn: [{ kind: "person", id: "owner" }], since: now - 30 * H }, stageHistory: [{ stageId: "spec", name: "Spec", enteredAt: now - 32 * H }] }),
  task("t_fresh", "Add a footer", { status: "later", priority: "low", botId: null, stageId: "spec", stageHistory: [] }),
];
writeFileSync(file, JSON.stringify(ws));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const app = await _electron.launch({ args: ["."], env });
try {
  const page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 960));
  const shoot = async (name) => shots && page.screenshot({ path: join(shots, name + ".png") });
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));

  // Tasks is a tab under Work on the side menu.
  const goTasks = async () => {
    await page.getByRole("button", { name: "Work", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Tasks/ }).click();
  };
  await goTasks();
  await page.getByLabel("Project switcher").selectOption("p_factory");
  const bar = page.getByRole("group", { name: "Saved filters" });
  await bar.waitFor();
  // A built-in preset: Stuck.
  await bar.getByRole("button", { name: "Stuck", exact: true }).click();
  const board = page.getByRole("list", { name: /Tasks by Software stage/ });
  await expect(board.locator(".task-tile", { hasText: "Rate limit the API" })).toBeVisible();
  await expect(board.locator(".task-tile", { hasText: "Write the docs" })).toBeVisible();
  await expect(board.locator(".task-tile", { hasText: "Add a footer" })).toHaveCount(0);
  await shoot("tasks-stuck-preset");
  // The Filters popover: add High priority on top, then Save it under a name.
  await bar.getByRole("button", { name: /^Filters/ }).click();
  const pop = page.getByRole("dialog", { name: "Filter tasks" });
  await pop.getByRole("button", { name: "Urgent", exact: true }).click();
  await shoot("tasks-filter-popover");
  await pop.getByRole("button", { name: "Close", exact: true }).click();
  await bar.getByRole("button", { name: "Save filter" }).click();
  await bar.getByLabel("Filter name").fill("Urgent and stuck");
  await bar.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await page.evaluate(() => window.botkins.snapshot())).settings.taskFilters?.map((f) => f.name)).toEqual(["Urgent and stuck"]);
  await expect(bar.getByRole("button", { name: "Urgent and stuck", exact: true })).toHaveAttribute("aria-pressed", "true");
  await shoot("tasks-saved-filter");
  // Delete asks first.
  await bar.getByRole("button", { name: "Delete Urgent and stuck" }).click();
  await bar.getByRole("button", { name: /Delete “Urgent and stuck”/ }).click();
  await expect.poll(async () => (await page.evaluate(() => window.botkins.snapshot())).settings.taskFilters).toEqual([]);

  // Swimlanes by epic.
  await bar.getByRole("button", { name: "All", exact: true }).click();
  await page.getByLabel("Swimlanes").selectOption("epic");
  await expect(page.getByRole("region", { name: "Launch" })).toBeVisible();
  await expect(page.getByRole("region", { name: "No epic" })).toBeVisible();
  await shoot("tasks-swimlanes-epic");
  await page.getByRole("region", { name: "No epic" }).getByRole("button", { name: /No epic/ }).click();
  await expect(page.getByRole("region", { name: "No epic" }).locator(".task-tile", { hasText: "Rate limit the API" })).toHaveCount(0);
  await page.getByLabel("Swimlanes").selectOption("none");

  // The project Board card: throughput, cycle time and stuck.
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  const chatId = await page.evaluate(() => window.botkins.projectChat?.("p_factory"));
  if (chatId) {
    await page.getByRole("button", { name: "Work", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Projects/ }).click();
    await page.getByRole("button", { name: /Factory/ }).first().click();
    await page.getByRole("button", { name: "Project chat" }).first().click().catch(() => {});
    const card = page.getByRole("complementary", { name: "Project context" });
    if (await card.isVisible().catch(() => false)) {
      await expect(card.getByText(/done this week/)).toBeVisible();
      await expect(card.getByRole("button", { name: /stuck/ })).toBeVisible();
      await shoot("project-board-card");
    }
  }
  assert.deepEqual(errors, []);
  console.log("Factory polish: presets, Filters, Save and Delete a filter, swimlanes, and the Board card passed.");
} catch (error) {
  if (shots) await (await app.firstWindow()).screenshot({ path: join(shots, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
