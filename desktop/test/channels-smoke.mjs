// Channels (src/face/Channel*.tsx) in the production renderer with an isolated workspace: a project and a topic
// channel in one list, an old project link, the Lead rule in the form, goals with authors and a conflict, the
// repository's pause, growing a topic channel, and dark and narrow windows. No live provider and no network is used.
//
//   xvfb-run -a node test/channels-smoke.mjs
//   BOTKINS_CHANNEL_SHOTS=/some/folder xvfb-run -a node test/channels-smoke.mjs   also saves screenshots
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-channels-"));
const shots = process.env.BOTKINS_CHANNEL_SHOTS;
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
const MIN = 60_000;
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
ws.bots = [["glory", "Glory", "orbit", "Research"], ["alfie", "Alfie", "clover", "Reviewer"], ["proof", "Proof", "wisp", "Editor"], ["chirp", "Chirp", "ripple", "Social"]]
  .map(([id, name, head, role]) => ({ id, name, role, instructions: "Help.", face: "idle", look: { head, palette: "original" } }));
const bot = (id) => ({ kind: "bot", id, name: ws.bots.find((b) => b.id === id).name });
const you = { kind: "person", id: "owner", name: "You" };
const goal = (id, text, author, extra = {}) => ({ id, text, done: false, author, createdAt: now - 90 * MIN, updatedAt: now - 60 * MIN, ...extra });
const root = join(dir, "site");
const thread = (id, title, branch) => ({ id, botId: "alfie", title, time: now - 20 * MIN, projectId: "p-site", established: true, messages: [{ role: "user", text: title }, { role: "assistant", text: "Done." }],
  job: { where: "worktree", path: join(dir, id), root, branch, base: "main", baseSha: "a".repeat(40), state: "open", createdAt: now - 80 * MIN } });
ws.projects = [{
  id: "p-site", name: "Website", description: "The new site, from outline to launch.", folder: root, folders: [root], color: "#6fae93", createdAt: now - 900 * MIN, lastUsed: now - 5 * MIN,
  todos: [{ id: "t1", text: "Pick the photos", done: false, createdAt: now }],
  coordinator: { botId: "glory" }, channel: { botIds: ["glory", "alfie", "proof"] },
  brief: { text: "One page, no pop-ups. Copy lives in `content/`.", updatedAt: now - 200 * MIN, updatedBy: "glory" },
  goals: [goal("g1", "Launch the new home page", you), goal("g2", "Every page loads in under a second", bot("alfie"), { updatedBy: you }), goal("g3", "Agree on the outline", bot("proof"), { done: true })],
  channelHistory: [{ id: "h1", at: now - 60 * MIN, what: "goal", key: "g2", author: you, before: { text: "Make pages fast", done: false }, after: { text: "Every page loads in under a second", done: false } }],
  // Looked at just now, so opening the channel asks nobody.
  repo: { repository: "acme/site", base: "main", root, managed: true, tip: "b".repeat(40), checkedAt: now + 60 * MIN, syncedAt: now - 30 * MIN, attachedAt: now, state: "paused", branches: {
    "c-header": { state: "paused", pause: { reason: "conflict", message: "header and origin/main changed the same lines.", fix: "Ask the Lead to resolve it, or resolve it yourself. Your branch is as it was.", at: now, files: ["src/header.css"] } },
    "c-footer": { state: "synced", tip: "b".repeat(40), at: now, recheck: true },
  } },
}];
ws.chats = [
  { id: "c-site", botId: "glory", botIds: ["glory", "alfie"], members: {}, title: "Website", time: now - 5 * MIN, projectId: "p-site", projectChat: true, messages: [{ role: "user", text: "Where are we?" }, { role: "assistant", text: "The outline is agreed. Alfie has two branches open.", speaker: "glory" }] },
  thread("c-header", "Rework the header", "header"), thread("c-footer", "Shorten the footer", "footer"),
  { id: "c-launch", botId: "chirp", botIds: ["chirp", "proof"], members: {}, title: "Launch week", time: now - 50 * MIN, topicChannel: { purpose: "Posts and timing for launch week" }, messages: [] },
  { id: "c-own", botId: "proof", title: "Main", main: true, time: now - 70 * MIN, established: true, messages: [{ role: "user", text: "Hi" }, { role: "assistant", text: "Hello." }] },
];
ws.runs = [];
writeFileSync(file, JSON.stringify(ws));

const app = await _electron.launch({ args: ["."], env, timeout: 60_000 });
let page;
const errors = [];
const resize = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
const theme = (value) => page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), value);
const shot = async (name) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(shots, name + "-" + mode + ".png") });
  }
  await theme("light");
};
const saved = () => page.evaluate(() => window.botkins.snapshot());
const site = async () => (await saved()).projects.find((p) => p.id === "p-site");
const row = (name) => page.locator(".channel-row", { hasText: name });
const tab = (name) => page.getByRole("tab", { name });
const channels = async () => {
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.activeElement?.blur?.());
  for (let i = 0; i < 4 && !(await page.locator(".channel-rows").count()); i++) {
    const back = page.getByRole("button", { name: /^(Channels|Back)/ }).first();
    if (await back.count()) await back.click();
    await page.waitForTimeout(250);
  }
  await page.locator(".channel-rows").waitFor();
};

try {
  page = await home(app);
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (e) => errors.push(e.message));
  await resize(1320, 900);
  await theme("light");
  await page.reload();
  await page.locator(".face-home").waitFor();

  // One list: the project and the topic channel, latest first, each once.
  await page.getByRole("button", { name: /menu/i }).first().click();
  await page.getByRole("button", { name: "Channels", exact: true }).or(page.getByRole("menuitem", { name: "Channels" })).first().click();
  await page.locator(".channel-rows").waitFor();
  assert.deepEqual(await page.locator(".channel-row strong").allTextContents(), ["Website", "Launch week"]);
  await expect(row("Website")).toContainText("Glory and 2 more");
  await shot("1-channels");

  // The form: the Lead can't be taken out without a successor, and nothing is chosen for the person.
  await page.getByRole("button", { name: "New channel" }).click();
  const form = page.getByRole("dialog", { name: "New channel" });
  await expect(form.getByRole("checkbox", { checked: true })).toHaveCount(1);
  await form.getByLabel("Topic").fill("Reader letters");
  await form.getByLabel("Description").fill("Sort and answer what readers send.");
  for (const name of ["Alfie", "Chirp"]) await form.locator(".channel-pick", { hasText: name }).getByRole("checkbox").check();
  const create = form.getByRole("button", { name: "Create channel" });
  await expect(create).toBeEnabled();
  await expect(form.locator(".channel-pick", { has: page.locator(".channel-lead") })).toContainText("Glory");
  await form.locator(".channel-pick", { hasText: "Glory" }).getByRole("checkbox").uncheck();
  await expect(create).toBeDisabled();
  await expect(form.getByRole("status")).toContainText("Choose who leads it now");
  await shot("2-new-channel-needs-lead");
  await form.getByRole("combobox", { name: /^Lead/ }).selectOption({ label: "Chirp" });
  await form.getByRole("button", { name: "Connect a GitHub repository" }).click();
  await expect(form.getByLabel("GitHub repository")).toBeVisible();
  await expect(create).toBeEnabled();
  await create.click();
  await expect(form).toHaveCount(0);
  const made = (await saved()).chats.find((c) => c.title === "Reader letters");
  assert.equal(made.botIds[0], "chirp", "the chosen Lead");

  // An old project link opens the channel's page.
  await channels();
  await row("Website").click();
  await page.locator(".face-chat").waitFor();
  await shot("3-channel-chat");
  await page.getByRole("button", { name: "Website channel" }).click();
  await page.locator(".channel-tabs").waitFor();
  await expect(page.getByRole("heading", { name: "Website", level: 1 })).toBeVisible();
  await expect(page.locator(".channel-members li")).toHaveCount(3);
  await expect(page.locator(".channel-members li[data-lead]")).toContainText("Glory");
  await expect(page.locator(".channel-block", { hasText: "Goals" })).toContainText("Alfie · changed by You");
  await shot("4-channel-about");

  // Two people at once: the second save shows both texts, and nothing typed is lost.
  await page.getByRole("button", { name: "Edit Launch the new home page" }).click();
  await page.getByLabel("Goal", { exact: true }).fill("Launch on Friday");
  const g1 = (await site()).goals.find((g) => g.id === "g1");
  await page.evaluate((base) => window.botkins["channelWork.saveGoal"]("p-site", { id: "g1", text: "Launch on Monday", base }), g1.updatedAt);
  await page.getByRole("button", { name: "Save goal" }).click();
  const clash = page.locator(".channel-clash");
  await expect(clash).toContainText("Launch on Monday");
  await expect(clash).toContainText("Launch on Friday");
  await shot("5-goal-conflict");
  await clash.getByRole("button", { name: "Use mine" }).click();
  await expect(clash).toHaveCount(0);
  assert.equal((await site()).goals.find((g) => g.id === "g1").text, "Launch on Friday");

  // Removing a goal asks first, and Cancel keeps it.
  const remove = page.getByRole("button", { name: "Remove Launch on Friday" });
  const sure = page.getByRole("dialog", { name: "Remove this goal?" });
  await remove.click();
  await expect(sure).toContainText("Launch on Friday");
  await sure.getByRole("button", { name: "Cancel" }).click();
  await expect(sure).toHaveCount(0);
  assert.ok((await site()).goals.some((g) => g.id === "g1"));
  await remove.click();
  await sure.getByRole("button", { name: "Remove goal" }).click();
  await expect(remove).toHaveCount(0);
  assert.ok(!(await site()).goals.some((g) => g.id === "g1"));

  for (const [name, text, file] of [["Chats", "Rework the header", "6-chats"], ["Work", "Pick the photos", "7-work"], ["Files", "Folders", "8-files"]]) {
    await tab(name).click();
    await expect(page.locator(".channel-panel")).toContainText(text);
    await shot(file);
  }
  await tab("Notes and wiki").click();
  await shot("9-notes");

  // The repository says what paused and what to do. Synced is only said of the branch that is.
  await tab(/Settings/).click();
  const repo = page.locator(".channel-block", { hasText: "Repository" });
  await expect(repo.locator(".channel-state")).toHaveText("Paused");
  await expect(repo.locator(".channel-branch", { hasText: "Rework the header" })).toContainText("changed the same lines");
  await expect(repo.locator(".channel-branch", { hasText: "Rework the header" })).toContainText("src/header.css");
  await expect(repo.getByRole("button", { name: "Ask Glory to resolve it" })).toBeVisible();
  await expect(repo.locator(".channel-branch", { hasText: "Shorten the footer" })).toContainText("Synced");
  await repo.scrollIntoViewIfNeeded();
  await shot("10-repository");
  await expect(page.locator(".channel-block", { hasText: "History" })).toContainText("Make pages fast");

  // A topic channel gets a place for shared work and stays one channel.
  await channels();
  await row("Launch week").click();
  await page.getByRole("button", { name: "Launch week channel" }).click();
  // Until then its page is About alone, with no tabs to empty places.
  await expect(page.getByRole("button", { name: "Add shared work" })).toHaveCount(1);
  await expect(page.locator(".channel-tabs")).toHaveCount(0);
  await shot("11-topic-empty");
  await page.getByRole("button", { name: "Add shared work" }).click();
  await tab("Work").click();
  await expect(page.locator(".channel-panel")).toContainText("No tasks yet");
  const after = await saved();
  const grown = after.projects.find((p) => p.channel?.chatId === "c-launch");
  assert.ok(grown);
  assert.equal(after.chats.find((c) => c.id === "c-launch").title, "Launch week");
  await channels();
  await expect(row("Launch week")).toHaveCount(1);

  // Narrow: nothing overflows.
  await row("Website").click();
  await page.getByRole("button", { name: "Website channel" }).click();
  await resize(520, 820);
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await shot("12-narrow");
  assert.deepEqual(errors, []);
  console.log("channels smoke passed");
} catch (error) {
  if (page && shots) await page.screenshot({ path: join(shots, "failed.png") }).catch(() => {});
  throw error;
} finally {
  await app.close();
}
