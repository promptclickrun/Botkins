// A project's workspace and its own chat ("project-chat-v1"), in an isolated data folder. No model turns.
// Opens a project in Studio, checks the
// agent chip in the composer and the agent each seeded message went to, opens a thread and the project's
// details. Set BOTKINS_PC_SHOTS to a folder to save light and dark screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-pc-ui-"));
const env = { ...process.env, BOTKINS_DATA_DIR: join(dir, "app") };
seedApp(join(dir, "app"));
{
  const file = join(dir, "app", "data", "workspace.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  const time = Date.now() - 60_000;
  data.projects = [{ id: "p-site", name: "Website relaunch", description: "Ship the new marketing site before the spring launch.", color: "teal", folders: [], todos: [], lastUsed: time, createdAt: time }];
  data.projects.push({ ...data.projects[0], id: "p-app", name: "App launch", description: "Publish the app." });
  data.chats.push(
    {
      id: "p-site-chat", projectChat: true, projectId: "p-site", botId: "pip", botIds: ["pip", "scout"], lastAgent: "scout",
      members: { pip: { seen: 2, established: false }, scout: { seen: 4, established: false } },
      title: "Website relaunch", time, established: false, mode: "default",
      messages: [
        { role: "user", text: "Plan the relaunch in three steps.", time, agent: { botId: "pip" } },
        { role: "assistant", text: "1. Content audit\n2. New templates\n3. Launch checklist", time, botId: "pip" },
        { role: "user", text: "What should we check before step 3?", time, agent: { botId: "scout" } },
        { role: "assistant", text: "Broken links, page speed and analytics tags.", time, botId: "scout" },
      ],
    },
    { id: "p-site-thread", botId: "patch", projectId: "p-site", title: "Template components", time: time - 5_000, established: false, messages: [
      { role: "user", text: "Build the hero component.", time },
      { role: "assistant", text: "Started on the hero.", time, botId: "patch" },
    ] },
  );
  data.tasks = [
    { id: "t1", title: "Audit content", body: "", botId: "pip", priority: "normal", status: "done", createdBy: "person", projectId: "p-site", createdAt: time, updatedAt: time },
    { id: "t2", title: "Build templates", body: "", botId: "patch", priority: "high", status: "review", createdBy: "person", projectId: "p-site", createdAt: time, updatedAt: time },
    { id: "t3", title: "Launch checklist", body: "", botId: "scout", priority: "normal", status: "later", createdBy: "person", projectId: "p-site", createdAt: time, updatedAt: time },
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

  // 1. A project opens in its workspace, on its own chat.
  await sidebar("Projects").click();
  await page.getByRole("button", { name: /Website relaunch/ }).first().click();
  const studio = page.locator(".project-workspace");
  const threads = studio.getByRole("tabpanel", { name: "Threads" });
  const context = studio.getByRole("tabpanel", { name: "Plan" });
  await expect(context).toContainText("Ship the new marketing site");
  await expect(context.getByRole("button", { name: /Build templates.*review/i })).toBeVisible();
  // The messages say which agent each went to; the next one goes to the last agent, Scout.
  await expect(page.locator(".message-agent")).toHaveText(["To Pip", "To Scout"]);
  const chip = page.getByRole("button", { name: "Agent for this message: Scout" });
  await expect(chip).toBeVisible();
  await expect(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  await shot("project-chat");
  const divider = studio.getByRole("separator", { name: "Resize project chat" });
  const dockWidth = () => studio.locator(".studio-chat-dock").evaluate(el => el.offsetWidth);
  const initial = await dockWidth();
  await divider.press("Shift+ArrowLeft");
  await expect.poll(dockWidth).toBe(initial + 48);
  await divider.press("Home");
  await expect.poll(dockWidth).toBe(initial);
  await page.getByRole("button", { name: "Open Studio" }).click();
  await expect(studio.getByRole("separator", { name: "Resize Studio" })).toBeVisible();
  await expect(divider).toBeHidden();
  await page.getByRole("button", { name: "Close Studio" }).click();
  await expect(divider).toBeVisible();

  // 2. The agent chip lists the bots that may use the project; a pick sticks to the next message.
  await chip.click();
  const menu = page.getByRole("menu", { name: "Agents" });
  await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
  await shot("project-chat-agents");
  await menu.getByRole("menuitemradio", { name: /Patch/ }).click();
  await expect(page.getByRole("button", { name: "Agent for this message: Patch" })).toBeVisible();

  // 3. A thread opens in the same workspace; the project chat is one click back.
  await studio.getByRole("tab", { name: "Threads" }).click();
  await expect(threads.getByRole("button", { name: /Project chat/ })).toHaveAttribute("aria-current", "page");
  await threads.getByRole("button", { name: /Template components/ }).click();
  await expect(threads.getByRole("button", { name: /Template components/ })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: /Agent for this message/ })).toHaveCount(0);
  await threads.getByRole("button", { name: /Project chat/ }).click();
  await expect(threads.getByRole("button", { name: /Project chat/ })).toHaveAttribute("aria-current", "page");

  // 4. The project's details are one step further, and lead back to its chat.
  await studio.locator(".studio-project-btn").click();
  await studio.getByRole("menuitem", { name: "Project settings & details" }).click();
  await expect(page.getByRole("heading", { name: "Website relaunch", level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Project sections" }).getByRole("button", { name: /^Jobs/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Project chat" }).click();
  await expect(context).toBeVisible();

  // Narrow windows open a thread in a drawer without resetting the workspace.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 800));
  await expect(studio.locator(".studio-chat-dock")).toBeHidden();
  await studio.getByRole("tab", { name: "Threads" }).click();
  await threads.getByRole("button", { name: /Template components/ }).click();
  const drawer = studio.locator(".studio-chat-dock.is-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("Started on the hero.");
  await shot("project-narrow");
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(threads).toBeVisible();
  await studio.locator(".studio-project-btn").click();
  await studio.getByRole("menuitemradio", { name: "App launch" }).click();
  await expect(context).toContainText("Publish the app.");
  await studio.getByRole("tab", { name: "Tasks" }).click();
  await studio.getByRole("button", { name: "Open Board" }).click();
  await expect(page.getByLabel("Project switcher")).toHaveValue("p-app");

  assert.deepEqual(errors, []);
  console.log("project chat smoke passed");
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
