// A project's Coordinator ("project-coordinator-v1"), in an isolated data folder. No model turns.
// Opens a project with a coordinator and a Brief: the composer defaults to the coordinator, result cards show in the
// project chat and open their thread, the Threads filters narrow the list, the Brief is edited in place, and the
// Coordinator section in the project's details picks the bot. Set BOTKINS_PC_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-coord-ui-"));
const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app") };
seedApp(join(dir, "app"));
{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const time = Date.now() - 60_000;
  data.projects = [
    {
      id: "p-site", name: "Website relaunch", description: "Ship the new marketing site before the spring launch.", color: "teal", folders: [], todos: [], lastUsed: time, createdAt: time,
      coordinator: { botId: "pip" },
      brief: { text: "# Goals\nShip the new site before spring.\n\n# Decisions\nUse the existing CMS.", updatedAt: time, updatedBy: "pip" },
    },
  ];
  data.chats.push(
    {
      id: "p-site-chat", projectChat: true, projectId: "p-site", botId: "pip", botIds: ["pip", "scout"], lastAgent: "scout",
      members: { pip: { seen: 2, established: false }, scout: { seen: 2, established: false } },
      title: "Website relaunch", time, established: false, mode: "default",
      messages: [
        { role: "user", text: "Research what competitors launched this year.", time, agent: { botId: "pip" } },
        { role: "assistant", text: "Starting a research thread for Scout.", time, botId: "pip" },
        { role: "assistant", text: "Thread started: Competitor research (Scout)", time, projectCard: { kind: "thread", state: "started", chatId: "p-site-research", title: "Competitor research", botId: "scout", where: "chat", by: "coordinator", at: time } },
        { role: "assistant", text: "Thread finished: Competitor research (Scout)\nThree launched redesigns; all moved pricing up the page.", time, projectCard: { kind: "thread", state: "finished", chatId: "p-site-research", title: "Competitor research", botId: "scout", where: "chat", by: "coordinator", summary: "Three launched redesigns; all moved pricing up the page.", at: time } },
        { role: "assistant", text: "Task ready for review: Build templates (Patch)", time, projectCard: { kind: "task", state: "review", taskId: "t2", chatId: "p-site-task", title: "Build templates", botId: "patch", summary: "Hero, pricing and footer components are in.", at: time } },
      ],
    },
    { id: "p-site-research", botId: "scout", projectId: "p-site", title: "Competitor research", thread: { by: "coordinator" }, time: time - 1_000, established: false, messages: [
      { role: "user", text: "Research competitors.", time },
      { role: "assistant", text: "Three launched redesigns.", time, botId: "scout" },
    ] },
    { id: "p-site-mine", botId: "patch", projectId: "p-site", title: "Template components", time: time - 5_000, established: false, messages: [
      { role: "user", text: "Build the hero component.", time },
      { role: "assistant", text: "Started on the hero.", time, botId: "patch" },
    ] },
    { id: "p-site-task", botId: "patch", projectId: "p-site", title: "Task · Build templates", time: time - 8_000, established: false, messages: [] },
  );
  data.tasks = [
    { id: "t2", title: "Build templates", body: "", botId: "patch", priority: "high", status: "review", createdBy: "person", projectId: "p-site", chatId: "p-site-task", createdAt: time, updatedAt: time },
  ];
  writeFileSync(file, JSON.stringify(data));
}
delete env.ELECTRON_RUN_AS_NODE;
const shots = process.env.BOTKINS_PC_SHOTS;
let app, page;
const errors = [];
const sidebar = (name) => page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name, exact: true });
const theme = (mode) => page.evaluate((mode) => window.botkins.setPreferences({ appearance: { theme: mode } }), mode);
async function shot(name) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, name + "-" + mode + ".png") });
  }
  await theme("light");
}

try {
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await atHome(page);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 900));

  // 1. The project opens on its chat; the composer goes to the coordinator, not the last agent.
  await sidebar("Projects").click();
  await page.getByRole("button", { name: /Website relaunch/ }).first().click();
  const studio = page.locator(".project-workspace");
  const studioTab = (name) => studio.getByRole("tab", { name, exact: true });
  const threads = studio.getByRole("tabpanel", { name: "Threads" });
  await expect(studioTab("Plan")).toHaveAttribute("aria-selected", "true");
  await expect(studio.getByRole("button", { name: /Pip coordinates/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Agent for this message: Pip" })).toBeVisible();

  // 2. Result cards: a thread's and a task's, with their state.
  const cards = page.locator(".project-result-card");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(1)).toContainText("Finished");
  await expect(cards.nth(1)).toContainText("started by the coordinator");
  await expect(cards.nth(2)).toContainText("Ready for review");

  // 3. The Brief is edited in place on the Plan tab.
  const context = studio.getByRole("tabpanel", { name: "Plan" });
  await expect(context.getByRole("heading", { name: "Brief" })).toBeVisible();
  await expect(context).toContainText("Use the existing CMS.");
  await expect(context).toContainText("by Pip");
  await shot("coordinator-chat");
  await context.getByRole("button", { name: "Edit the brief" }).click();
  await context.getByRole("textbox", { name: "Brief" }).fill("# Goals\nShip before spring.\n\n# Decisions\nUse the existing CMS.\nPricing goes above the fold.");
  await studioTab("Files").click();
  await studioTab("Plan").click();
  await expect(context.getByRole("textbox", { name: "Brief" })).toHaveValue(/Pricing goes above the fold\./);
  await context.getByRole("button", { name: "Save" }).click();
  await expect(context).toContainText("Pricing goes above the fold.");
  await expect(context).toContainText("by you");

  // 4. Keep the draft across the five sections and the chat toggle.
  const draft = studio.locator(".composer-editor textarea");
  await draft.fill("Keep this draft while I check the project.");
  await studio.getByRole("button", { name: "Hide project chat" }).click();
  await studio.getByRole("button", { name: "Show project chat" }).click();
  for (const label of ["Tasks", "Files", "Activity", "Threads"]) {
    await studioTab(label).click();
    await expect(studioTab(label)).toHaveAttribute("aria-selected", "true");
    await expect(draft).toHaveValue("Keep this draft while I check the project.");
  }
  await draft.fill("");
  const filters = threads.getByRole("radiogroup", { name: "Show threads" });
  await filters.getByRole("radio", { name: /Coordinator/ }).click();
  await expect(threads.getByRole("button", { name: /Competitor research/ })).toBeVisible();
  await expect(threads.getByRole("button", { name: /Template components/ })).toHaveCount(0);
  await filters.getByRole("radio", { name: /Mine/ }).click();
  await expect(threads.getByRole("button", { name: /Template components/ })).toBeVisible();
  await expect(threads.getByRole("button", { name: /Competitor research/ })).toHaveCount(0);
  await filters.getByRole("radio", { name: /Tasks/ }).click();
  await expect(threads.getByRole("button", { name: /Build templates/ })).toBeVisible();
  await filters.getByRole("radio", { name: /^All/ }).click();
  await shot("coordinator-threads");

  // 5. A thread's card opens the thread.
  await cards.nth(1).getByRole("button").click();
  await expect(studio.locator(".studio-chat-dock")).toContainText("Three launched redesigns.");
  await shot("coordinator-research");
  await expect(threads.getByRole("button", { name: /Competitor research/ })).toHaveAttribute("aria-current", "page");
  await threads.getByRole("button", { name: /Project chat/ }).click();

  // 6. The Coordinator section in the project's details picks the bot; the composer follows.
  await studioTab("Plan").click();
  await studio.getByRole("button", { name: /Pip coordinates/ }).click();
  await expect(page.getByRole("heading", { name: "Website relaunch", level: 1 })).toBeVisible();
  const picker = page.getByRole("radiogroup", { name: "Coordinator" });
  await expect(picker.getByRole("radio", { name: /Pip/ })).toHaveAttribute("aria-checked", "true");
  await shot("coordinator-settings");
  await picker.getByRole("radio", { name: /Scout/ }).click();
  await expect(picker.getByRole("radio", { name: /Scout/ })).toHaveAttribute("aria-checked", "true");
  // The New jobs composer is gone: work starts from the project chat.
  await page.getByRole("navigation", { name: "Project sections" }).getByRole("button", { name: /Worktree threads/ }).click();
  await expect(page.getByRole("button", { name: /Start job/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Project chat" }).click();
  await expect(page.getByRole("button", { name: "Agent for this message: Scout" })).toBeVisible();

  assert.deepEqual(errors, []);
  console.log("project coordinator smoke passed");
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
