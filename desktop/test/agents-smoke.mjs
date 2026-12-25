// Non-live smoke for Botkin looks and agent management: bot creation with a look and template, pin,
// sections, hide and show, primary, the bot page, and chat rename, archive and restore.
// Set AGENTS_SHOTS to a folder to save light and dark screenshots there.
import { stubTemplate } from "./template-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, goHome, home, openChat, openPlace } from "./welcome-helper.mjs";
import { openBotPart } from "./spaces-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-agents-"));
const shots = process.env.AGENTS_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
// A new workspace has no bots; this smoke starts with the three test bots (test/starter.mjs).
seedApp(dir);
delete env.ELECTRON_RUN_AS_NODE;
const app = await _electron.launch({
  args: process.env.BOTKINS_BINARY ? [] : ["."],
  executablePath: process.env.BOTKINS_BINARY,
  env,
});
try {
  const page = await home(app);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 880));
  const snapshot = () => page.evaluate(() => window.botkins.snapshot());
  const bot = async (name) => (await snapshot()).bots.find((b) => b.name === name);
  const main = page.locator("main");
  const dialog = page.getByRole("dialog");
  const item = (name) => page.getByRole("menuitem", { name, exact: true });
  const line = (name) => main.locator(".bots-row", { has: page.locator(".bots-who strong", { hasText: new RegExp("^" + name + "$") }) });
  const menuFor = (name) => line(name).click({ button: "right" });
  async function shoot(name) {
    if (!shots) return;
    for (const theme of ["light", "dark"]) {
      await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
      await page.locator(`html[data-mode="${theme}"]`).waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
    await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  }

  await atHome(page);
  await openPlace(page, "Bots");
  // Every bot is a Botkin with a look of its own, drawn as a picture in its row.
  await page.locator(".bots-row .bot-avatar").first().waitFor();
  const pipLook = (await snapshot()).bots[0].look;
  assert.ok(pipLook && typeof pipLook.head === "string" && typeof pipLook.palette === "string", "Pip has a look");

  // Create a bot from a template with a chosen character and palette.
  await page.getByRole("button", { name: "New bot", exact: true }).click();
  await stubTemplate(app);
  await dialog.getByRole("button", { name: /^Start from/ }).click();
  await page.getByRole("button", { name: "Templates", exact: true }).click();
  await dialog.getByRole("group", { name: "Marketplace templates" }).getByRole("button", { name: /Archive Guide/ }).click();
  await expect(dialog.getByLabel("Role", { exact: true })).toHaveValue("Research assistant");
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Archive Guide");
  // The Botkin opens Bot Studio in its own sheet, on the template's character.
  await dialog.getByRole("button", { name: "Open Bot Studio", exact: true }).click();
  const studio = page.getByRole("dialog", { name: "Bot Studio" });
  const preview = studio.locator(".bs-preview .bot-avatar");
  // The motion engine advances the pose on animation frames. Only blinks use Web Animations.
  const moving = () => preview.locator(".botkin-head").evaluate(async head => {
    const before = head.style.transform;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return before !== head.style.transform;
  });
  const trackCount = () => preview.evaluate((avatar) => avatar.getAnimations({ subtree: true }).length);
  const characters = studio.getByRole("radiogroup", { name: "Character" });
  const palettes = studio.getByRole("radiogroup", { name: "Palette" });
  const eyes = studio.getByRole("radiogroup", { name: "Eyes" });
  const parts = studio.getByRole("radiogroup", { name: "Part to color" });
  const tab = (name) => studio.getByRole("tab", { name, exact: true }).click();
  // Character, Eyes and Colors share the panel. It opens on the seven palettes and eight color templates.
  await expect(palettes.getByRole("radio")).toHaveCount(15);
  await tab("Character");
  await expect(characters.getByRole("radio")).toHaveCount(10);
  // The template's own character was retired; Ripple took its place (desktop/link/botkin-heads.mjs).
  await expect(characters.getByRole("radio", { name: "Ripple", exact: true })).toHaveAttribute("aria-checked", "true");
  // Arrow keys move through the characters (they are in the kit's order: …, ripple, wisp).
  await characters.getByRole("radio", { name: "Ripple", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(characters.getByRole("radio", { name: "Wisp", exact: true })).toHaveAttribute("aria-checked", "true");
  await characters.getByRole("radio", { name: "Dune", exact: true }).click();
  await tab("Colors");
  await palettes.getByRole("radio", { name: "Bluebell", exact: true }).click();
  await expect(studio.locator(".look-name")).toHaveText("Dune");
  await tab("Character");
  // At rest the preview takes one breath on a shared 30-second beat (src/shared/avatarRest.ts); its picker
  // thumbnails hold still, and a breath stops when scrolled away. It obeys the system preference and plays a reaction just once.
  const breath = { timeout: 35000, intervals: [100] };
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(moving, breath).toBe(true);
  assert.equal(await characters.evaluate((grid) => grid.getAnimations({ subtree: true }).length), 0);
  await preview.evaluate((avatar) => { avatar.style.translate = "-200vw"; });
  await expect.poll(moving).toBe(false);
  const pose = () => preview.locator(".botkin-head").evaluate(head => head.style.transform);
  const frozen = await pose();
  await page.waitForTimeout(100);
  assert.equal(await pose(), frozen);
  await preview.evaluate((avatar) => { avatar.style.translate = ""; });
  await expect.poll(moving, breath).toBe(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(trackCount).toBe(0);
  await expect.poll(moving).toBe(false);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  // A click beside the bot's parts plays a reaction.
  await studio.getByRole("button", { name: /^Preview:/ }).click({ position: { x: 4, y: 4 } });
  await expect(preview).toHaveAttribute("data-state", "like");
  await expect.poll(moving).toBe(true);
  await expect(preview).toHaveAttribute("data-state", "idle");
  await studio.getByRole("button", { name: "Generate avatar", exact: true }).click();
  const generator = studio.getByRole("form", { name: "Generate avatar" });
  const draw = generator.getByRole("button", { name: "Generate", exact: true });
  assert.ok(await draw.isDisabled());
  await generator.getByRole("button", { name: "Ginger kitten" }).click();
  assert.ok(await draw.isEnabled());
  await page.keyboard.press("Escape");
  await generator.waitFor({ state: "hidden" });
  await expect(characters.getByRole("radio", { checked: true })).toHaveAccessibleName("Dune");
  const look = () => studio.getByRole("button", { name: /^Preview:/ }).getAttribute("aria-label");
  const before = await look();
  await studio.getByRole("button", { name: "Shuffle", exact: true }).click();
  await expect.poll(look).not.toBe(before);
  // Undo takes back the shuffle.
  await studio.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(look).toBe(before);
  await characters.getByRole("radio", { name: "Wisp", exact: true }).click();
  await tab("Colors");
  await palettes.getByRole("radio", { name: "Bluebell", exact: true }).click();
  // Eyes: six, each drawn on the current character.
  await tab("Eyes");
  const shellImage = preview.locator("img");
  await expect(eyes.getByRole("radio")).toHaveCount(6);
  // Shuffle may have picked eyes too, and a character or palette keeps them.
  await eyes.getByRole("radio", { name: "Oval", exact: true }).click();
  await expect(eyes.getByRole("radio", { checked: true })).toHaveAccessibleName("Oval");
  await expect(preview).toHaveAttribute("data-state", "idle");
  const eyeMarks = preview.locator(".botkin-face > g:first-child ellipse");
  await expect(eyeMarks).toHaveCount(2);
  const originalShell = await shellImage.getAttribute("src");
  await eyes.getByRole("radio", { name: "Wink", exact: true }).click();
  await expect(eyes.getByRole("radio", { name: "Wink", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(eyeMarks).toHaveCount(1);
  assert.equal(await shellImage.getAttribute("src"), originalShell, "the new expression uses the same shell");
  // A palette fills the four parts; changing one makes the colors the bot's own.
  await tab("Colors");
  await palettes.getByRole("radio", { name: "Fern", exact: true }).click();
  await expect(parts.getByRole("radio")).toHaveCount(5);
  await expect(parts.getByRole("radio", { name: "Accent color, #dfae52", exact: true })).toBeVisible();
  const fernShell = await shellImage.getAttribute("src");
  // A click on Wisp's faceplate, between its eyes, opens the face color.
  const art = await preview.boundingBox();
  await studio.getByRole("button", { name: /^Preview:/ }).click({ position: { x: art.width * (126 / 256), y: art.height * (176 / 256) } });
  await expect(parts.getByRole("radio", { checked: true })).toHaveAccessibleName(/^Face color/);
  await parts.getByRole("radio", { name: "Body color, #748848", exact: true }).click();
  await expect(studio.getByRole("slider", { name: "Body color", exact: true })).toBeVisible();
  await expect(studio.getByRole("slider", { name: "Body brightness", exact: true })).toBeVisible();
  // The color code takes the short form too.
  const code = studio.getByLabel("Color code", { exact: true });
  await code.fill("#36c");
  await code.press("Enter");
  await expect(parts.getByRole("radio", { name: "Body color, #3366cc", exact: true })).toBeVisible();
  await expect.poll(() => shellImage.getAttribute("src")).not.toBe(fernShell);
  // Arrow keys move a slider, and each press is a step Undo takes back.
  const brightness = studio.getByRole("slider", { name: "Body brightness", exact: true });
  await brightness.press("ArrowLeft");
  await expect(code).not.toHaveValue("#3366CC");
  await studio.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(code).toHaveValue("#3366CC");
  await code.fill("#3e4f86");
  await code.press("Enter");
  await shoot("create-bot-colors");
  await tab("Eyes");
  await expect(eyes.getByRole("radio", { name: "Wink", exact: true })).toHaveAttribute("aria-checked", "true");
  await shoot("create-bot-picker");
  // Cancel offers the look back.
  await studio.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(studio).toHaveCount(0);
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(parts.getByRole("radio", { name: "Body color, #3e4f86", exact: true })).toBeVisible();
  // After Cancel and Shuffle, Customize starts from the look shown, not the one left.
  await studio.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.getByRole("button", { name: "Shuffle look", exact: true }).click();
  await dialog.getByRole("button", { name: "Customize", exact: true }).click();
  await expect(studio.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await studio.getByRole("button", { name: "Cancel", exact: true }).click();
  await dialog.getByRole("button", { name: "Customize", exact: true }).click();
  await tab("Character");
  await characters.getByRole("radio", { name: "Wisp", exact: true }).click();
  await tab("Colors");
  await palettes.getByRole("radio", { name: "Fern", exact: true }).click();
  await tab("Eyes");
  await eyes.getByRole("radio", { name: "Wink", exact: true }).click();
  await tab("Colors");
  await parts.getByRole("radio", { name: /^Body color/ }).click();
  await code.fill("#3e4f86");
  await code.press("Enter");
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  await expect(studio).toHaveCount(0);
  await dialog.getByLabel("Name", { exact: true }).fill("Ranger");
  await shoot("create-bot");
  await dialog.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect.poll(async () => (await bot("Ranger"))?.look).toEqual({ head: "wisp", palette: "custom", eyes: "wink", colors: ["#3e4f86", "#dfae52", "#f4e8c4", "#373722"] });
  const ranger = await bot("Ranger");
  assert.match(ranger.instructions, /Cite your sources/);
  await page.evaluate(() =>
    window.botkins.addBot({
      name: "Quill",
      role: "Writing partner",
      instructions: "Help me write.",
      face: "idle",
      look: { head: "muse", palette: "fern" },
    }),
  );
  // Creation opens the new bot's chat. Return to the Bots page to edit it.
  await page.locator(".face-chat .face-head").waitFor();
  await openPlace(page, "Bots");
  await line("Quill").waitFor();

  // Pin.
  await menuFor("Ranger");
  await item("Pin").click();
  await expect.poll(async () => (await bot("Ranger")).pinned).toBe(true);

  // A new section from the Move to section submenu.
  await menuFor("Quill");
  await item("Move to section").click();
  await item("New section…").click();
  await page.getByRole("dialog", { name: "New section" }).getByLabel("Section name").fill("Writing");
  await page.getByRole("dialog", { name: "New section" }).getByRole("button", { name: "Create section" }).click();
  await expect
    .poll(async () => {
      const s = await snapshot();
      return s.sections.find((x) => x.id === s.bots.find((b) => b.name === "Quill").sectionId)?.name;
    })
    .toBe("Writing");
  await main.getByRole("region", { name: "Writing", exact: true }).locator(".bots-row", { hasText: "Quill" }).waitFor();

  // Hide, find it under Hidden, and show it again.
  await menuFor("Quill");
  await item("Hide").click();
  await expect.poll(async () => (await bot("Quill")).hidden).toBe(true);
  await expect(line("Quill")).toHaveCount(0);
  await goHome(page);
  await expect(page.locator(".face-band", { hasText: "Ranger" })).toHaveCount(1);
  await expect(page.locator(".face-band", { hasText: "Quill" })).toHaveCount(0);
  await openPlace(page, "Bots");
  await main.getByRole("button", { name: "Hidden · 1", exact: true }).click();
  await menuFor("Quill");
  await item("Show").click();
  await expect.poll(async () => (await bot("Quill")).hidden).toBe(false);
  await expect(main.getByRole("button", { name: /^Hidden/ })).toHaveCount(0);

  // Make primary.
  await menuFor("Quill");
  await item("Make primary").click();
  await expect.poll(async () => (await snapshot()).bots[0].name).toBe("Quill");
  await expect(main.locator(".bots-row").first()).toContainText("Quill");
  await menuFor("Quill");
  // The primary has no "Make primary" and can't be hidden.
  await expect(item("Duplicate")).toBeVisible();
  await expect(item("Make primary")).toHaveCount(0);
  await expect(item("Hide")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Chats for the bot page.
  const [c1, c2] = await page.evaluate(async (id) => [
    await window.botkins.createChat(id),
    await window.botkins.createChat(id),
  ], ranger.id);
  await page.evaluate(async (id) => {
    await window.botkins.renameChat(id, "Draft notes");
    await window.botkins.setChatFlags(id, { unread: true });
  }, c2);
  await page.evaluate(id => window.botkins.renameChat(id, "Research outline"), c1);
  await shoot("home");

  // Open the same Studio from Edit bot.
  await menuFor("Ranger");
  await item("Bot page").click();
  const space = page.getByRole("region", { name: "Ranger", exact: true });
  await expect(space.getByRole("heading", { level: 1 })).toHaveText("Ranger");
  await space.locator(".bot-space-hero .bot-avatar").waitFor();
  await shoot("bot-page-top");
  // Bot Studio opens on the saved look and saves a new palette straight to the bot.
  await space.getByRole("button", { name: "Edit bot", exact: true }).click();
  await main.getByRole("button", { name: /^Character and palette/ }).click();
  await main.getByRole("button", { name: "Change character and palette", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Bot Studio" });
  await expect(editor.getByRole("button", { name: "Generate avatar" })).toBeEnabled();
  const editorTab = (name) => editor.getByRole("tab", { name, exact: true }).click();
  await editorTab("Character");
  await expect(editor.getByRole("radiogroup", { name: "Character" }).getByRole("radio", { name: "Wisp", exact: true })).toHaveAttribute("aria-checked", "true");
  await editorTab("Eyes");
  await expect(editor.getByRole("radiogroup", { name: "Eyes" }).getByRole("radio", { name: "Wink", exact: true })).toHaveAttribute("aria-checked", "true");
  await editorTab("Colors");
  await expect(editor.getByRole("radio", { name: "Body color, #3e4f86", exact: true })).toBeVisible();
  await editor.getByRole("radiogroup", { name: "Palette" }).getByRole("radio", { name: "Fig", exact: true }).click();
  await shoot("edit-avatar");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toHaveCount(0);
  // A kit palette drops the custom colors and keeps the eyes.
  await expect.poll(async () => (await bot("Ranger")).look).toEqual({ head: "wisp", palette: "fig", eyes: "wink" });
  await main.getByRole("button", { name: "Back to Edit bot", exact: true }).click();
  await main.getByRole("button", { name: /^Name and role/ }).click();
  const about = main.getByPlaceholder("A line about what this bot is for");
  await expect(about).toHaveValue("Finds primary sources.");
  await about.fill("Digs up sources and sums them up.");
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(async () => (await bot("Ranger")).summary).toBe("Digs up sources and sums them up.");
  const live = (await snapshot()).chats.filter(chat => chat.botId === ranger.id && !chat.archived && !chat.main);
  assert.ok([c1, c2].every(id => live.some(chat => chat.id === id)));
  await main.getByRole("button", { name: "Back to Edit bot", exact: true }).click();
  await main.getByRole("button", { name: "Back to Ranger", exact: true }).click();
  await expect(space).toContainText("Digs up sources and sums them up.");
  await space.getByRole("button", { name: "All threads", exact: true }).click();
  const threads = page.getByRole("region", { name: "Threads", exact: true });
  await expect(threads.locator(".chatrow")).toHaveCount(live.length);
  await shoot("bot-page");

  // The bot's threads: rename, archive, restore, unread.
  await threads.locator(".rowwrap .unread-dot").first().waitFor();
  const row = (title) => threads.locator(".rowwrap", { hasText: title });
  const titleOf = async (id) => (await snapshot()).chats.find((c) => c.id === id).title;
  const first = await titleOf(c1);
  await row(first).getByRole("button", { name: "Chat options" }).click();
  await item("Rename…").click();
  await page.getByRole("dialog", { name: "Rename chat" }).getByLabel("Title").fill("Source review");
  await page.getByRole("dialog", { name: "Rename chat" }).getByRole("button", { name: "Rename" }).click();
  await expect.poll(() => titleOf(c1)).toBe("Source review");
  await row("Source review").click({ button: "right" });
  await item("Archive").click();
  await expect.poll(async () => (await snapshot()).chats.find((c) => c.id === c1).archived).toBe(true);
  await expect(row("Source review")).toHaveCount(0);
  // Archived shows them. An archived chat's own menu restores it.
  const archived = (await snapshot()).chats.filter((c) => c.botId === ranger.id && c.archived).length;
  await threads.getByRole("button", { name: "Archived", exact: true }).click();
  await expect(threads.locator(".chatrow")).toHaveCount(archived);
  await expect(row("Source review")).toHaveCount(1);
  await openChat(app, c1);
  await expect(main.locator(".chathead h2")).toHaveText("Source review");
  await main.locator(".chathead").getByRole("button", { name: "Chat options" }).click();
  await item("Restore").click();
  await expect.poll(async () => (await snapshot()).chats.find((c) => c.id === c1).archived).toBe(false);
  // An empty chat is archived again when it is left, unless it holds a draft.
  await page.getByRole("combobox", { name: "Message", exact: true }).fill("Check the dates");
  await main.getByRole("button", { name: "Back to Ranger", exact: true }).click();
  await main.locator(".face-page").waitFor();
  await openBotPart(page, "Ranger", "Threads");
  await row("Source review").waitFor();
  await shoot("chats");

  // Opening an unread chat marks it read.
  await row(await titleOf(c2)).locator(".row").click();
  await expect.poll(async () => (await snapshot()).chats.find((c) => c.id === c2).unread).toBe(false);
  await main.locator(".emptychat .bot-avatar").waitFor();
  await shoot("chat");

  assert.deepEqual(errors, [], "no page errors");
  console.log(
    "Botkin looks, Bot Studio, template bot creation, pin, sections, hide and show, primary, bot page edit, and chat rename, archive, restore and read passed.",
  );
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
