// Face › Bots and a bot's own space (src/face/BotsPage.tsx, src/BotProfile.tsx) in the production
// renderer with an isolated workspace: search, the explicit order mode, Manage, the page's groups and
// each part of it, Edit bot, old links, a missing primary, and 0, 1 and 30 bots. No live provider.
//
//   xvfb-run -a node test/face-bots-smoke.mjs
//   BOTKINS_FACE_SHOTS=/tmp/bots xvfb-run -a node test/face-bots-smoke.mjs   also saves screenshots
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { home, openPlace } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const shots = process.env.BOTKINS_FACE_SHOTS;
const now = Date.now();
const HOUR = 3_600_000;
const six = [
  ["gordie", "Gordie", "mallow", "Chief of staff"],
  ["glory", "Glory", "orbit", "Research"],
  ["alfie", "Alfie", "clover", "Reviewer"],
  ["proof", "Proof", "wisp", "Editor"],
  ["chirp", "Chirp", "ripple", "Social"],
  ["warren", "Warren", "dune", "Finance"],
];
const heads = six.map((t) => t[2]);
const makeBot = ([id, name, head, role]) => ({ id, name, role, summary: "", instructions: "Help with " + role.toLowerCase() + ".", face: "idle", look: { head, palette: "original" } });
const errors = [];

/** Runs `body` in a window on a workspace made by `fill`. */
async function run(fill, body) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-bots-"));
  const env = { ...process.env, BOTKINS_DATA_DIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  seedApp(dir);
  const file = join(dir, "data", "workspace.json");
  const ws = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(ws, { chats: [], runs: [], tasks: [] });
  ws.settings.onboarded = true;
  ws.settings.aiSharing = "allow";
  ws.settings.appearance = { ...ws.settings.appearance, homeScreen: "faces" };
  fill(ws);
  writeFileSync(file, JSON.stringify(ws));
  const app = await _electron.launch({ args: ["."], env });
  try {
    const page = await home(app);
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
    await page.reload();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900));
    await body(page, app);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
const theme = async (page, value) => {
  await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), value);
  await expect(page.locator(":root[data-mode='dark']")).toHaveCount(value === "dark" ? 1 : 0);
};
/** A light and a dark picture of the page as it is. */
const shot = async (page, name) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await theme(page, mode);
    await page.waitForTimeout(450);
    await page.screenshot({ path: join(shots, `${name}-${mode}.png`) });
  }
  await theme(page, "light");
};
const openBots = async (page) => {
  await openPlace(page, "Bots");
  const bots = page.getByRole("region", { name: "Bots", exact: true });
  await expect(bots).toBeVisible();
  return bots;
};
const names = (region) => region.locator(".bots-who strong").allTextContents();

await run((ws) => {
  ws.bots = six.map(makeBot);
  ws.bots[1].summary = "Finds the sources and checks them twice.";
  const chat = (id, botId, title, ago, extra = {}, status = "Completed") => {
    const runId = randomUUID();
    ws.chats.push({ id, botId, title, time: now - ago, established: true, messages: [{ role: "user", runId, text: title }, { role: "assistant", runId, text: "Done." }], ...extra });
    ws.runs.push({ id: runId, chatId: id, title, time: now - ago, status, detail: "" });
    return runId;
  };
  chat("main-gordie", "gordie", "Main", HOUR, { main: true });
  chat("main-glory", "glory", "Main", 2 * HOUR, { main: true });
  chat("ferry", "glory", "Ferry times to Kalsoy", 3 * HOUR);
  chat("island", "glory", "Island sources", 0.4 * HOUR, { unread: true });
  chat("maps", "glory", "Map licences", 30 * HOUR);
  chat("old", "glory", "Last year’s guide", 90 * HOUR, { archived: true });
  ws.tasks = [
    { id: "t-check", title: "Check the ferry prices", botId: "glory", status: "later", priority: "normal", body: "", createdBy: "you", createdAt: now, updatedAt: now },
    { id: "t-loose", title: "Pick a cover photo", botId: null, status: "later", priority: "low", body: "", createdBy: "you", createdAt: now, updatedAt: now },
  ];
}, async (page, app) => {
  await page.locator(".face-home").waitFor();
  // Cards come from the app itself, so they are in the spaces it makes.
  const bots = await openBots(page);
  assert.deepEqual(await names(bots), six.map((t) => t[1]));
  await expect(bots.getByRole("button", { name: /^Move / })).toHaveCount(0);
  await shot(page, "bots");

  // Search looks at names and roles.
  await bots.getByLabel("Search bots").fill("research");
  await expect(bots.locator(".bots-row")).toHaveCount(1);
  await bots.getByLabel("Search bots").fill("nobody here");
  await expect(bots.getByText("No bots match")).toBeVisible();
  await bots.getByLabel("Search bots").fill("");

  // The order changes only in Edit order. The primary stays first.
  await bots.getByRole("button", { name: "Edit order" }).click();
  await expect(bots.getByRole("button", { name: "Move Gordie down" })).toHaveCount(0);
  await expect(bots.getByRole("button", { name: "Move Glory up" })).toBeDisabled();
  await bots.getByRole("button", { name: "Move Glory down" }).click();
  await expect.poll(() => names(bots)).toEqual(["Gordie", "Alfie", "Glory", "Proof", "Chirp", "Warren"]);
  const more = async (name, action) => {
    await bots.getByRole("button", { name: "More for " + name }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: action, exact: true }).click();
  };
  await more("Warren", "Pin");
  await expect(bots.getByRole("region", { name: "Pinned" })).toContainText("Warren");
  await more("Chirp", "Hide");
  await expect(bots.getByText("Hidden · 1")).toBeVisible();
  await shot(page, "bots-order");
  await bots.getByRole("button", { name: "Done" }).click();
  await expect(bots.locator(".bots-row")).toHaveCount(5);
  // Home reads the same order.
  await bots.getByRole("button", { name: "Back to Home" }).click();
  await expect.poll(() => page.locator(".face-name").allTextContents()).toEqual(["Gordie", "Warren", "Alfie", "Glory", "Proof"]);

  // Manage opens the profile; its space holds the rest. A row opens the Main chat.
  await openBots(page);
  await bots.getByRole("button", { name: "Manage Glory" }).click();
  const profile = page.getByRole("dialog", { name: /Glory/ });
  await expect(profile).toBeVisible();
  await profile.getByRole("button", { name: "Bot page", exact: true }).click();
  const space = page.getByRole("region", { name: "Glory", exact: true });
  await expect(space.getByRole("heading", { name: "Glory", level: 1 })).toBeVisible();
  // Only groups with something in them, and no zero anywhere.
  const groups = await space.locator(".bot-space-group > h2").allInnerTexts();
  assert.deepEqual(groups.map((t) => t.replace(/\s+/g, " ").trim()), ["Updates 1", "Threads 3", "Work 1", "Activity"]);
  await shot(page, "bot");

  await space.getByRole("button", { name: "All threads" }).click();
  const threads = page.getByRole("region", { name: "Threads", exact: true });
  await expect(threads.locator(".chatrow")).toHaveCount(3);
  await threads.getByLabel("Search threads with Glory").fill("ferry");
  await expect(threads.locator(".chatrow")).toHaveCount(1);
  await threads.getByLabel("Search threads with Glory").fill("");
  await shot(page, "bot-threads");
  await threads.getByRole("button", { name: "Archived" }).click();
  await expect(threads.locator(".chatrow")).toHaveText([/Last year’s guide/]);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Escape");
  await expect(space).toBeVisible();

  await space.getByRole("button", { name: "All work" }).click();
  const work = page.getByRole("region", { name: "Work", exact: true });
  await expect(work.getByText("Check the ferry prices").first()).toBeVisible();
  await expect(work.getByText("Pick a cover photo")).toHaveCount(0);
  await shot(page, "bot-work");
  await work.getByRole("button", { name: "Back to Glory" }).click();
  await space.getByRole("button", { name: "All activity" }).click();
  const activity = page.getByRole("region", { name: "Activity", exact: true }).first();
  await expect(activity.locator("[data-run]").first()).toBeVisible();
  await shot(page, "bot-activity");
  await activity.getByRole("button", { name: "Back to Glory" }).click();

  // Edit bot: every part one row deep.
  await space.getByRole("button", { name: "Edit bot" }).click();
  const edit = page.getByRole("region", { name: "Edit bot", exact: true });
  for (const row of ["Character and palette", "Name and role", "Personality", "Voice", "Instructions", "Intelligence", "Memory", "Capabilities", "Channel access"])
    await expect(edit.locator(".face-row", { hasText: row }).first()).toBeVisible();
  await shot(page, "bot-edit");
  await edit.locator(".face-row", { hasText: "Name and role" }).click();
  const identity = page.getByRole("region", { name: "Name and role", exact: true });
  await identity.getByLabel("Role").fill("Island research");
  await shot(page, "bot-edit-name");
  await identity.getByRole("button", { name: "Save" }).click();
  await expect(identity.getByText("Saved")).toBeVisible();
  await identity.getByRole("button", { name: "Back to Edit bot" }).click();
  await edit.locator(".face-row", { hasText: "Character and palette" }).click();
  await shot(page, "bot-edit-look");
  await page.getByRole("region", { name: "Character and palette", exact: true }).getByRole("button", { name: "Back to Edit bot" }).click();
  await edit.getByRole("button", { name: "Back to Glory" }).click();
  await expect(space).toContainText("Island research");

  // A goal made on a bot's page is that bot's, and a group appears once it holds something.
  await space.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("menuitem", { name: "New goal" }).click();
  const goals = page.getByRole("region", { name: "Goals", exact: true }).first();
  await goals.getByPlaceholder("Goal title…").fill("Publish the island guide");
  await goals.getByRole("button", { name: "Add", exact: true }).click();
  await expect.poll(() => page.evaluate(async () => (await window.botkins.snapshot()).board.map((c) => [c.title, c.botId]))).toEqual([["Publish the island guide", "glory"]]);
  await goals.getByRole("button", { name: "Back to Glory" }).click();
  await expect(space.locator(".bot-space-group > h2", { hasText: "Goals" })).toBeVisible();
  await shot(page, "bot-goals");

  // Links from before Face: a bot's settings, and a space by its old name.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: { tab: "Memory", botId: "glory" } })));
  await expect(page.getByRole("region", { name: "Memory", exact: true }).first()).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("botkins-open-bot", { detail: "proof" })));
  await expect(page.getByRole("region", { name: "Proof", exact: true })).toBeVisible();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(760, 640));
  await openBots(page).then((b) => b.getByRole("button", { name: "Manage Glory" }).click());
  await profile.getByRole("button", { name: "Bot page", exact: true }).click();
  await expect(space).toBeVisible();
  await shot(page, "bot-narrow");
  const wide = await page.evaluate(() => { const el = document.querySelector(".face-page-scroll"); return el.scrollWidth - el.clientWidth; });
  assert.equal(wide, 0, "nothing runs past a narrow window");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 900));

  // Deleting the primary asks who takes over, and names them before anything is deleted.
  await openBots(page);
  await bots.locator(".bots-row", { hasText: "Gordie" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  const ask = page.getByRole("dialog", { name: "Delete Gordie?" });
  await ask.getByLabel("Your new primary bot").selectOption("proof");
  await ask.getByRole("button", { name: "Delete bot" }).click();
  await expect.poll(() => page.evaluate(async () => (await window.botkins.snapshot()).bots[0].id)).toBe("proof");
  await expect(page.locator(".primary-notice")).toHaveCount(0);

  // Gone without being asked about (deleted on another device): a replacement is offered, never silent.
  await page.evaluate(() => localStorage.setItem(Object.keys(localStorage).find((k) => k.startsWith("botkins.primary.v1:")), JSON.stringify({ id: "gone", name: "Gordie" })));
  await page.reload();
  const notice = page.locator(".primary-notice");
  await expect(notice).toContainText("Gordie isn’t here any more");
  await shot(page, "primary-missing");
  await notice.getByLabel("Glory").check();
  await notice.getByRole("button", { name: "Make Glory primary" }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => (await window.botkins.snapshot()).bots[0].id)).toBe("glory");
});

// One bot: no search and nothing to order.
await run((ws) => { ws.bots = [makeBot(six[0])]; }, async (page) => {
  await page.locator(".face-home").waitFor();
  const bots = await openBots(page);
  assert.deepEqual(await names(bots), ["Gordie"]);
  await expect(bots.getByLabel("Search bots")).toHaveCount(0);
  await expect(bots.getByRole("button", { name: "Edit order" })).toHaveCount(0);
  await shot(page, "bots-one");
  await bots.getByRole("button", { name: "Manage Gordie" }).click();
  await page.getByRole("dialog", { name: /Gordie/ }).getByRole("button", { name: "Bot page", exact: true }).click();
  await expect(page.getByText("Nothing here yet.")).toBeVisible();
});

// Thirty: every bot is there, and the last can be reached and moved from the keyboard.
await run((ws) => {
  ws.bots = Array.from({ length: 30 }, (_, i) => makeBot(["b" + i, "Bot " + (i + 1), heads[i % heads.length], i % 2 ? "Research" : "Writing"]));
}, async (page) => {
  await page.locator(".face-home").waitFor();
  const bots = await openBots(page);
  await expect(bots.locator(".bots-row")).toHaveCount(30);
  await shot(page, "bots-thirty");
  await bots.getByRole("button", { name: "Edit order" }).click();
  await bots.getByRole("button", { name: "Move Bot 30 up" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await names(bots)).slice(-2)).toEqual(["Bot 30", "Bot 29"]);
  await expect(bots.getByRole("button", { name: "Move Bot 30 up" })).toBeFocused();
});

// Switch between Main, the list and Faces as Home (Settings › Appearance).
await run((ws) => {
  delete ws.settings.appearance.homeScreen;
  ws.bots = Array.from({ length: 30 }, (_, i) => makeBot(["b" + i, "Bot " + (i + 1), heads[i % heads.length], i % 2 ? "Research" : "Writing"]));
  ws.chats.push({ id: "main-b28", botId: "b28", title: "Main", time: now, established: true, main: true, messages: [] });
}, async (page) => {
  const faces = page.locator(".face-home");
  const bots = page.getByRole("region", { name: "Bots", exact: true });
  const menu = page.getByRole("dialog", { name: "Botkins" });
  const rows = async () => {
    await page.getByRole("button", { name: "Menu", exact: true }).first().click();
    const found = await menu.locator(".face-menu-row span").allTextContents();
    return [...found, ...(await menu.getByRole("button", { name: "Back to Home" }).count() ? ["Back to Home"] : [])];
  };
  const PLACES = ["Bots", "Channels", "Flows", "Marketplace", "Settings"];
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const choose = async (name) => {
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: { tab: "Appearance" } })));
    await settings.getByRole("radiogroup", { name: "Home screen" }).getByRole("radio", { name }).click();
    await expect(settings.getByRole("radiogroup", { name: "Home screen" }).getByRole("radio", { name })).toBeChecked();
  };
  const saved = () => page.evaluate(async () => (await window.botkins.snapshot()).settings.appearance.homeScreen);
  await page.locator(".face-chat[data-home]").waitFor();
  assert.equal(await saved(), undefined, "nothing is kept until somebody chooses");
  // Chosen while the Bots page is open over Main: that page becomes Home, with nothing behind it.
  await openBots(page);
  await choose("Bots list");
  await expect.poll(saved).toBe("bots");
  await settings.getByRole("radiogroup", { name: "Home screen" }).scrollIntoViewIfNeeded();
  await shot(page, "home-setting");
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(bots).toBeVisible();
  await expect(bots.getByRole("button", { name: "Back to Home" })).toHaveCount(0);
  await expect(faces).toHaveCount(0);
  await shot(page, "home-list");
  // The menu has Bots once, as the way back, and no second row to the same page.
  assert.deepEqual(await rows(), PLACES);
  await menu.getByRole("button", { name: "Bots", exact: true }).click();
  await expect(bots.getByRole("button", { name: "Back to Home" })).toHaveCount(0);
  await page.getByRole("button", { name: "Menu", exact: true }).first().click();
  await menu.getByRole("button", { name: "Channels" }).click();
  const channels = page.getByRole("region", { name: "Channels", exact: true });
  await expect(channels).toBeVisible();
  assert.deepEqual(await rows(), PLACES);
  await shot(page, "home-list-menu");
  await menu.getByRole("button", { name: "Bots", exact: true }).click();
  await expect(bots).toBeVisible();
  await page.getByRole("button", { name: "Menu", exact: true }).first().click();
  await menu.getByRole("button", { name: "Channels" }).click();
  await channels.getByRole("button", { name: "Back to Home" }).click();
  await expect(bots).toBeVisible();
  // A chat leads back to the row it was opened from, far down the list.
  const row = bots.getByRole("button", { name: /^Bot 29,/ });
  await row.click();
  await expect(page.locator(".face-chat")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport();
  // It is Home after a restart of the window, and the faces come back at once.
  await page.reload();
  await expect(bots).toBeVisible();
  await expect(faces).toHaveCount(0);
  await choose("Faces");
  await page.keyboard.press("Escape");
  await expect(faces).toBeVisible();
  await expect(bots).toHaveCount(0);
  assert.deepEqual(await rows(), PLACES);
});

assert.deepEqual(errors, []);
console.log("face bots smoke: ok");
