// Smoke for factory polish ("task-factory-v1") in the window: the Filter button (a built-in preset, the
// conditions, Save filter, Delete with its confirmation, Group by on the Board), and the project Board card's throughput and
// stuck tasks. Set FACTORY_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { home, openPlace, search } from "./welcome-helper.mjs";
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

  await search(page, "Tasks");
  await page.getByLabel("Project switcher").selectOption("p_factory");
  const controls = page.getByRole("region", { name: "Task controls" });
  await controls.getByRole("button", { name: "Filter", exact: true }).click();
  const pop = page.getByRole("dialog", { name: "Filter tasks" });
  const bar = pop.getByRole("group", { name: "Saved filters" });
  await bar.waitFor();
  // A built-in preset: Stuck. The button then says so, with a way to clear it beside it.
  await bar.getByRole("button", { name: "Stuck", exact: true }).click();
  const board = page.getByRole("list", { name: /Tasks by Software stage/ });
  await expect(board.locator(".task-tile", { hasText: "Rate limit the API" })).toBeVisible();
  await expect(board.locator(".task-tile", { hasText: "Write the docs" })).toBeVisible();
  await expect(board.locator(".task-tile", { hasText: "Add a footer" })).toHaveCount(0);
  await expect(controls.getByRole("button", { name: "Filter: Stuck" })).toHaveText("Stuck");
  await expect(controls.getByRole("button", { name: "Clear filter" })).toBeVisible();
  await shoot("tasks-stuck-preset");
  // Add Urgent on top, then save both under a name.
  await pop.getByRole("button", { name: "Urgent", exact: true }).click();
  await shoot("tasks-filter-popover");
  await expect(controls.getByRole("button", { name: "Filter · 2" })).toBeVisible();
  await pop.getByRole("button", { name: "Save filter" }).click();
  await pop.getByLabel("Filter name").fill("Urgent and stuck");
  await pop.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await page.evaluate(() => window.botkins.snapshot())).settings.taskFilters?.map((f) => f.name)).toEqual(["Urgent and stuck"]);
  await expect(bar.getByRole("button", { name: "Urgent and stuck", exact: true })).toHaveAttribute("aria-pressed", "true");
  await shoot("tasks-saved-filter");
  // Delete asks first.
  await bar.getByRole("button", { name: "Delete Urgent and stuck" }).click();
  await bar.getByRole("button", { name: /Delete “Urgent and stuck”/ }).click();
  await expect.poll(async () => (await page.evaluate(() => window.botkins.snapshot())).settings.taskFilters).toEqual([]);

  // The Board grouped by epic.
  await bar.getByRole("button", { name: "All", exact: true }).click();
  await pop.getByLabel("Group by").selectOption("epic");
  await page.keyboard.press("Escape");
  await expect(pop).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Launch" })).toBeVisible();
  await expect(page.getByRole("region", { name: "No epic" })).toBeVisible();
  await shoot("tasks-swimlanes-epic");
  await page.getByRole("region", { name: "No epic" }).getByRole("button", { name: /No epic/ }).click();
  await expect(page.getByRole("region", { name: "No epic" }).locator(".task-tile", { hasText: "Rate limit the API" })).toHaveCount(0);
  // Nothing matches: the Board says so and offers the way back.
  await controls.getByRole("searchbox", { name: "Search tasks" }).fill("no such task");
  await expect(page.getByText("No tasks match.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(controls.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("");
  await controls.getByRole("button", { name: "Filter", exact: true }).click();
  await pop.getByLabel("Group by").selectOption("none");
  await page.keyboard.press("Escape");
  // A new task asks for four things; the rest waits under More options.
  await controls.getByRole("button", { name: "New task" }).click();
  const drawer = page.getByRole("dialog", { name: "New task" });
  await expect(drawer.getByRole("combobox", { name: "Start" })).toBeVisible();
  await expect(drawer.getByRole("combobox", { name: "Priority" })).toBeHidden();
  await shoot("tasks-new");
  await drawer.getByText("More options", { exact: true }).click();
  await expect(drawer.getByRole("combobox", { name: "Priority" })).toBeVisible();
  await drawer.getByRole("button", { name: "Close drawer" }).click();

  // The project Board card: throughput, cycle time and stuck.
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  await openPlace(page, "Channels");
  await page.locator(".channel-row", { hasText: "Factory" }).click();
  await page.getByRole("tab", { name: "Work", exact: true }).click();
  const card = page.getByRole("tabpanel", { name: "Work" });
  await expect(card.getByText(/done this week/)).toBeVisible();
  await expect(card.getByRole("button", { name: /stuck/ })).toBeVisible();
  await shoot("project-board-card");
  assert.deepEqual(errors, []);
  console.log("Factory polish: presets, conditions, Save and Delete a filter, Group by, a new task, and the Board card passed.");
} catch (error) {
  if (shots) await (await app.firstWindow()).screenshot({ path: join(shots, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
