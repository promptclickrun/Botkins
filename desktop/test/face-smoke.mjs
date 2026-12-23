// Face (src/face) in the production renderer with an isolated workspace: Home's roster, the
// band-to-header handoff, Escape back to the same band, hold for the profile, the menu, Channels,
// your bubble's accent, the model mark, narrow and dark windows, and Reduce Motion. No live provider is used.
//
//   xvfb-run -a node test/face-smoke.mjs
//   BOTKINS_FACE_SHOTS=/tmp/face xvfb-run -a node test/face-smoke.mjs   also saves screenshots and
//                                                                       slowed handoff frames
import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";
import { contrast, faceColors, hexToRgb, mix } from "../src/shared/face.ts";

const dir = mkdtempSync(join(tmpdir(), "botkins-face-"));
const shots = process.env.BOTKINS_FACE_SHOTS;
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
process.on("exit", () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
seedApp(dir);
const file = join(dir, "data", "workspace.json");
const ws = JSON.parse(readFileSync(file, "utf8"));
const now = Date.now();
// The kit's six: each head in its original colors, so each band is its signed pair.
const team = [
  ["gordie", "Gordie", "mallow", "Chief of staff"],
  ["glory", "Glory", "orbit", "Research"],
  ["alfie", "Alfie", "clover", "Reviewer"],
  ["proof", "Proof", "wisp", "Editor"],
  ["chirp", "Chirp", "ripple", "Social"],
  ["warren", "Warren", "dune", "Finance"],
];
ws.settings.onboarded = true;
ws.settings.aiSharing = "allow";
ws.bots = team.map(([id, name, head, role]) => ({ id, name, role, instructions: "Help " + role.toLowerCase() + ".", face: "idle", look: { head, palette: "original" } }));
ws.chats = [];
ws.runs = [];
const chat = (botId, title, time, messages, extra = {}) => {
  const id = randomUUID();
  const runId = randomUUID();
  ws.chats.push({ id, botId, title, time, established: true, ...extra,
    messages: messages.map(([role, text]) => ({ role, runId, text })) });
  ws.runs.push({ id: runId, chatId: id, title, time, status: "Completed", detail: "" });
  return { id, runId };
};
chat("gordie", "Main", now - 4 * 60_000, [
  ["user", "What’s on for tomorrow?"],
  ["assistant", "Three things. The Fieldnotes issue goes to Proof at 10, Glory’s island research lands by noon, and Warren wants a yes on the studio invoice.\n\nWant me to block an hour after lunch for the issue?"],
  ["user", "Yes, and remind me about the invoice at 4."],
  ["assistant", "Done. Lunch is protected, the issue hour is on your calendar, and I’ll nudge you about Warren’s invoice at 4."],
], { main: true });
const working = chat("glory", "Island sources", now - 60_000, [["user", "Check the ferry times to Kalsoy."]]);
ws.runs.find((r) => r.id === working.runId).status = "Working";
chat("alfie", "Review the draft", now - 20 * 60_000, [["user", "Review the draft."], ["assistant", "Two notes on the opening."]], { unread: true });
chat("proof", "Copy edit", now - 2 * 24 * 60 * 60_000, [["user", "Copy edit the intro."], ["assistant", "Done."]]);
chat("chirp", "Launch post", now - 40 * 60_000, [["user", "Draft the launch post."], ["assistant", "Here it is."]]);
chat("warren", "Invoice", now - 30 * 60_000, [["user", "Is the invoice right?"], ["assistant", "It is."]]);
writeFileSync(file, JSON.stringify(ws));

const mallow = faceColors({ head: "mallow", palette: "original" }, "");
const rgb = (hex) => hexToRgb(hex).map(Math.round);
/** Your bubbles in the open Face chat: their fill and ink as painted, with the contrast between them. */
async function expectBubbles(count, fill, ink) {
  const bubbles = page.locator(".face-chat article.user");
  await expect(bubbles).toHaveCount(count);
  // Chromium reports a color-mix() as color(srgb r g b) in 0 to 1.
  const painted = await bubbles.evaluateAll((all) => all.map((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color].map((color) => {
    const parts = color.match(/[\d.]+/g).map(Number);
    return (color.startsWith("color(") ? parts.map((v) => v * 255) : parts).slice(0, 3);
  })));
  for (const pair of painted) [fill, ink].forEach((want, i) =>
    rgb(want).forEach((v, n) => assert.ok(Math.abs(v - pair[i][n]) <= 1.5, `${i ? "ink" : "fill"} ${pair[i]} is not ${want}`)));
  assert.ok(contrast(fill, ink) >= 4.5, `${fill} on ${ink}`);
}
/** Draws a message as sending: the send is held in the main process until the returned function is called. */
async function holdSend() {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("send");
    ipcMain.handle("send", () => new Promise((_, reject) => { globalThis.__releaseSend = () => reject(new Error("Held by the smoke.")); }));
  });
  return () => app.evaluate(() => globalThis.__releaseSend?.());
}

const app = await _electron.launch({ args: ["."], env });
let page;
const errors = [];
const resize = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
const shot = async (name, settle = 420) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(settle);
  await page.screenshot({ path: join(shots, name + ".png") });
};
const bands = () => page.locator("[data-face-band]");
const band = (name) => page.locator(".face-band", { has: page.locator(".face-name", { hasText: new RegExp("^" + name + "$") }) });
const flights = () => page.locator(".face-flight");

/** Plays the next handoff at a tenth of its speed and saves frames of it, for the motion capture. */
async function film(name, act, frames = 34) {
  if (!shots) return act();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0.1 });
  const out = join(shots, name);
  mkdirSync(out, { recursive: true });
  await page.screenshot({ path: join(out, "000.png") });
  await act();
  for (let i = 1; i <= frames; i++) await page.screenshot({ path: join(out, String(i).padStart(3, "0") + ".png") });
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await cdp.detach();
}

try {
  page = await home(app);
  page.setDefaultTimeout(10000);
  page.on("pageerror", (e) => errors.push(e.message));
  await resize(1440, 900);
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  await page.reload();

  // Home: one band per bot, in the person's order, primary first, each with its state.
  await page.locator(".face-home").waitFor();
  await expect(bands()).toHaveCount(6);
  assert.deepEqual(await page.locator(".face-name").allTextContents(), team.map((t) => t[1]));
  await expect(page.locator(".shell > aside")).toHaveCount(0);
  await expect(band("Gordie")).toHaveAttribute("aria-label", /^Gordie, /);
  await expect(band("Alfie")).toHaveAttribute("aria-label", "Alfie, Reviewer, Has an answer");
  await expect(band("Proof")).toHaveAttribute("aria-label", "Proof, Editor, Asleep");
  await expect(band("Gordie")).toHaveClass(/hero/);
  // Each band is its kit pair.
  await page.mouse.move(1000, 300);
  await shot("01-home-wide");
  const fill = await band("Gordie").evaluate((el) => [getComputedStyle(el).backgroundColor, el.style.getPropertyValue("--band"), getComputedStyle(el).getPropertyValue("--band")].join(" | "));
  assert.equal(fill.split(" | ")[0], "rgb(255, 157, 189)", fill);

  // Keyboard: arrows walk the one list.
  await band("Gordie").focus();
  await page.keyboard.press("ArrowDown");
  await expect(band("Glory")).toBeFocused();
  await page.keyboard.press("End");
  await expect(band("Warren")).toBeFocused();

  // Tap: the band hands its face to the chat header, then the overlay is gone.
  await film("handoff-in", () => band("Gordie").click({ position: { x: 120, y: 120 } }));
  const chatPane = page.locator(".chat-with-list.face-chat");
  await chatPane.waitFor();
  await expect(page.locator(".face-head-avatar")).toBeVisible();
  await expect(page.locator(".face-head-avatar")).toHaveAccessibleName("Gordie’s profile");
  await expect(page.locator(".chathead.face-head [aria-label='Menu']")).toBeVisible();
  await expect(page.locator(".chathead.face-head .face-model")).toHaveAccessibleName(/^Model: /);
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  await expect(page.locator(".face-chat .bot-avatar").first()).toBeVisible();
  const wash = await chatPane.evaluate((el) => getComputedStyle(el).getPropertyValue("--band-wash").trim());
  assert.match(wash, /^#[0-9a-f]{6}$/);
  await expect(page.locator(".face-chat textarea").first()).toBeVisible();
  await shot("02-chat");
  // Your bubbles take the bot's accent.
  await expectBubbles(1, mallow.soft, mallow.ink);

  // Escape from the composer stays with the composer; from the chat it goes Home, focus on the band.
  await page.locator(".face-chat textarea").first().focus();
  await page.keyboard.press("Escape");
  await expect(chatPane).toBeVisible();
  await page.evaluate(() => document.activeElement?.blur());
  await film("handoff-home", () => page.keyboard.press("Escape"), 26);
  await page.locator(".face-home").waitFor();
  await expect(band("Gordie")).toBeFocused();
  await expect(flights()).toHaveCount(0, { timeout: 4000 });

  // Interrupted: going back while the face is still on its way turns it round where it is.
  const proxyBox = () => page.evaluate(() => { const r = document.querySelector(".face-proxy")?.getBoundingClientRect(); return r && { x: r.x, y: r.y, w: r.width }; });
  const slow = await page.context().newCDPSession(page);
  await slow.send("Animation.enable");
  await slow.send("Animation.setPlaybackRate", { playbackRate: 0.05 });
  await band("Gordie").click({ position: { x: 120, y: 120 } });
  await chatPane.waitFor();
  await expect(page.locator("[data-motion-held]")).not.toHaveCount(0);
  await page.evaluate(() => document.activeElement?.blur());
  const before = await proxyBox();
  await page.keyboard.press("Escape");
  const after = await proxyBox();
  assert.ok(before && after && Math.hypot(after.x - before.x, after.y - before.y) < 60 && Math.abs(after.w - before.w) < 60, JSON.stringify([before, after]));
  await expect(flights()).toHaveCount(1);
  await slow.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await slow.detach();
  await page.locator(".face-home").waitFor();
  await expect(flights()).toHaveCount(0, { timeout: 12000 });
  await expect(page.locator("[data-motion-held]")).toHaveCount(0);
  await expect(band("Gordie")).toBeFocused();

  // Hold: the profile, not the chat. Moving off the band cancels a hold.
  const glory = await band("Glory").boundingBox();
  await page.mouse.move(glory.x + 60, glory.y + 60);
  await page.mouse.down();
  await page.mouse.move(glory.x + 90, glory.y + 60);
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect(page.locator(".face-profile")).toHaveCount(0);
  await page.mouse.move(glory.x + 60, glory.y + 60);
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  const profile = page.getByRole("dialog", { name: /Glory/ });
  await expect(profile).toBeVisible();
  await expect(page.locator(".face-chat")).toHaveCount(0);
  await expect(profile).toContainText("Glory");
  await shot("03-profile", 520);
  await page.keyboard.press("Escape");
  await expect(profile).toHaveCount(0);
  await expect(band("Glory")).toBeFocused();
  // The release landed on the profile, so no click ended that press: the next Enter still opens the chat.
  await page.keyboard.press("Enter");
  await page.locator(".face-chat").waitFor();
  await expect(page.locator(".face-head-avatar")).toHaveAccessibleName("Glory’s profile");
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Escape");
  await expect(band("Glory")).toBeFocused();
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  // The same after a drag released on another band.
  const next = await band("Alfie").boundingBox();
  await page.mouse.move(glory.x + 60, glory.y + 60);
  await page.mouse.down();
  await page.mouse.move(glory.x + 90, glory.y + 60);
  await page.mouse.move(next.x + 60, next.y + 60);
  await page.mouse.up();
  await expect(page.locator(".face-home")).toBeVisible();
  await band("Glory").focus();
  await page.keyboard.press("Enter");
  await page.locator(".face-chat").waitFor();
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Escape");
  await expect(band("Glory")).toBeFocused();
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  // Shift+Enter opens it from the keyboard too.
  await page.keyboard.press("Shift+Enter");
  await expect(page.getByRole("dialog", { name: /Glory/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // The menu: five places here, and Home first anywhere else. Bots goes to the bots page, which leads back Home.
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Botkins" });
  await expect(menu).toBeVisible();
  assert.deepEqual(await menu.locator(".face-menu-row span").allTextContents(), ["Bots", "Channels", "Flows", "Marketplace", "Settings"]);
  await expect(menu.getByRole("button", { name: "Home", exact: true })).toHaveCount(0);
  await shot("04-menu", 520);
  await menu.getByRole("button", { name: "Bots" }).click();
  // Bots wears the page frame: the window to itself, the menu, a way back, and Escape.
  const bots = page.getByRole("region", { name: "Bots", exact: true });
  await expect(bots.getByRole("heading", { name: "Bots", level: 1 })).toBeVisible();
  await expect(page.locator(".shell > aside")).toHaveCount(0);
  await shot("08-page");
  await bots.getByRole("button", { name: "Menu", exact: true }).click();
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(bots).toBeVisible();
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "dark" } }));
  await expect(page.locator(":root[data-mode='dark']")).toHaveCount(1);
  await shot("09-page-dark");
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  await bots.getByRole("button", { name: "Back to Home" }).click();
  await page.locator(".face-home").waitFor();
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await menu.getByRole("button", { name: "Bots" }).click();
  await expect(bots).toBeVisible();
  await page.keyboard.press("Escape");
  await page.locator(".face-home").waitFor();

  // Channels: topic channels only. None yet, so the page says so and offers to make one.
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await menu.getByRole("button", { name: "Channels" }).click();
  const channels = page.getByRole("region", { name: "Channels" });
  await expect(channels.getByText("No channels yet")).toBeVisible();
  await expect(channels.locator(".channel-row")).toHaveCount(0);
  await shot("08-channels-empty");
  await channels.getByRole("button", { name: "New channel" }).click();
  const form = page.getByRole("dialog", { name: "New channel" });
  const create = form.getByRole("button", { name: "Create channel" });
  await expect(create).toBeDisabled();
  await form.getByLabel("Topic").fill("Launch hub");
  await form.getByLabel("Description").fill("Everything for the launch");
  await form.getByLabel("Chirp").check();
  await form.getByLabel("Proof").check();
  // It starts with the bot the person was with.
  const lead = form.getByRole("combobox", { name: "Lead" });
  await expect(lead).toHaveValue("glory");
  await lead.selectOption("proof");
  await shot("09-channels-new");
  await create.click();
  // It opens the channel, whose back button returns to Channels, not Threads.
  await expect(page.locator(".chathead h2")).toContainText("Launch hub");
  await page.getByRole("button", { name: "Back to Channels" }).click();
  await expect(channels.locator(".channel-row")).toHaveCount(1);
  await expect(channels.locator(".channel-row")).toContainText("Launch hub");
  await shot("10-channels");
  const made = await page.evaluate(async () => (await window.botkins.snapshot()).chats.filter((c) => c.topicChannel).map((c) => [c.botIds, c.topicChannel.purpose]));
  assert.deepEqual(made, [[["proof", "glory", "chirp"], "Everything for the launch"]]);
  await channels.locator(".channel-row").click();
  await expect(page.getByRole("button", { name: "Back to Channels" })).toBeVisible();
  await page.getByRole("button", { name: "Back to Channels" }).click();
  await channels.getByRole("button", { name: "Back to Home" }).click();
  await page.locator(".face-home").waitFor();

  // The chat's avatar opens the profile; the menu there starts with Home.
  await band("Gordie").click();
  await page.locator(".face-head-avatar").click();
  // In a wide window it is beside the chat, not over it.
  const beside = page.locator(".work-pane");
  await expect(beside.getByRole("heading", { name: "Gordie" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(beside).toHaveCount(0);
  await expect(page.locator(".face-head-avatar")).toBeFocused();
  await page.locator(".chathead.face-head [aria-label='Menu']").click();
  await expect(page.getByRole("dialog", { name: "Botkins" }).locator(".face-menu-row span").first()).toHaveText("Home");
  await page.getByRole("dialog", { name: "Botkins" }).getByRole("button", { name: "Home", exact: true }).click();
  await page.locator(".face-home").waitFor();

  // Narrow and short windows keep the order; dark mode uses the dark wash.
  await resize(760, 600);
  await page.waitForFunction(() => document.querySelector(".face-group")?.getBoundingClientRect().width < innerWidth / 2);
  await expect(bands()).toHaveCount(6);
  assert.deepEqual(await page.locator(".face-name").allTextContents(), team.map((t) => t[1]));
  await shot("05-home-compact");
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "dark" } }));
  await expect(page.locator(":root[data-mode='dark']")).toHaveCount(1);
  await resize(1440, 900);
  await shot("06-home-dark");
  await band("Gordie").click();
  await page.locator(".face-chat").waitFor();
  await expect(flights()).toHaveCount(0, { timeout: 4000 });
  await shot("07-chat-dark");
  const darkFill = mix(mallow.washDark, mallow.fill, 0.3);
  await expectBubbles(1, darkFill, "#ffffff");
  // A message still sending has the same accent as the sent ones, in dark and in light.
  const release = await holdSend();
  await page.locator(".face-chat textarea").first().fill("One more thing.");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("article", { name: "Sending message" })).toBeVisible();
  await expectBubbles(2, darkFill, "#ffffff");
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
  await expect(page.locator(":root[data-mode='dark']")).toHaveCount(0);
  await expectBubbles(2, mallow.soft, mallow.ink);
  await release();
  await expect(page.getByRole("article", { name: "Sending message" })).toHaveCount(0);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Escape");
  await page.locator(".face-home").waitFor();
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));

  // Reduce Motion: no flight at all, the screens simply swap.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await band("Chirp").click();
  await page.locator(".face-chat").waitFor();
  assert.equal(await flights().count(), 0);
  await page.emulateMedia({ reducedMotion: "no-preference" });

  assert.deepEqual(errors, []);
  console.log("face smoke: ok");
} finally {
  await app.close();
}
