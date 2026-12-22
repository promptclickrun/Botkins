// A guest link opened for real: Chromium loads the relay's page, and what it shows comes sealed through the relay from a
// computer's link and workspace. GUEST_SHOTS=<folder> also saves a picture of each screen, light and dark.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { Workspace } from "./starter.mjs";
import { DAY, Guests } from "../desktop/guests.mjs";
import { LinkHost } from "../desktop/link/index.mjs";

const executablePath = [process.env.CHROMIUM_PATH, chromium.executablePath(), "/usr/bin/chromium", "/usr/bin/google-chrome"].find((path) => path && existsSync(path));
const relayReady = existsSync(new URL("../../mobile/relay/node_modules/ws", import.meta.url));
const skip = !executablePath ? "needs Chromium" : !relayReady ? "needs npm ci in mobile/relay" : false;
const SHOTS = process.env.GUEST_SHOTS;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 820 };

async function world(t) {
  const { createRelay } = await import("../../mobile/relay/node/server.mjs");
  const dir = mkdtempSync(join(tmpdir(), "botkins-guest-page-"));
  const relay = createRelay({ limits: false, pushUpstream: "off" });
  await new Promise((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + relay.address().port;
  const ws = new Workspace(join(dir, "data"), async () => { throw new Error("A guest never opens a session."); }, () => {});
  const clock = { ahead: 0 };
  const asked = [];
  ws.guests = new Guests(ws, { now: () => Date.now() + clock.ahead, reply: async (_ws, _choice, input) => (asked.push(input), "We open on **Monday** at 9. The plan is in the wiki.") });
  // Only what the link needs to run. The phone's mock backend needs the phone's packages, which this suite's CI job doesn't install.
  const backend = {
    info: () => ({ app: "botkins", version: "0.0.0", platform: process.platform }),
    snapshot: () => ({ bots: [], chats: [], runs: [], settings: {} }),
    call: () => null,
    subscribe: () => () => {},
    guests: (...args) => ws.guests.door(...args),
  };
  const logs = [];
  const host = new LinkHost({ dir: join(dir, "link"), backend, port: 0, relay: { url: base }, log: (...line) => logs.push(line.join(" ")) });
  const go = async () => {
    await host.start();
    if (!host.enabled) await host.setEnabled(true);
    for (let i = 0; i < 200 && !(host.status().relay.connected && ws.guests.address); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(host.status().relay.connected, "the computer reached the relay");
  };
  await go();
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(async () => {
    await browser.close();
    await host.stop();
    relay.closeAllConnections?.();
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const id = ws.projects.create({ name: "Bike shop", description: "Everything for opening day." });
  const root = join(ws.dir, "wiki", "projects");
  mkdirSync(join(root, "bike-shop"), { recursive: true });
  writeFileSync(join(root, "bike-shop.md"), "---\ntitle: Bike shop\nsummary: What this is about\n---\n\n# Bike shop\n\nWe sell bikes.\n");
  writeFileSync(join(root, "bike-shop", "opening-plan.md"), "---\ntitle: Opening plan\nsummary: Who does what before Monday\n---\n\n# Opening plan\n\n1. Hang the sign\n2. Set out 12 bikes\n\nSee [the map](https://example.com/map).\n");
  ws.notes.saveForOwner(id, { kind: "decision", text: "Open on Monday at 9" });
  const chat = ws.chat(ws.projects.projectChat(id));
  const plan = join(dir, "floor-plan.txt");
  writeFileSync(plan, "Counter by the door");
  ws.artifacts.record(plan, { botId: chat.botId, chatId: chat.id, source: "upload" });
  const at = Date.now() - 3600_000;
  chat.messages.push(
    { role: "user", text: "Can you put the opening plan together?", time: at },
    { role: "assistant", botId: chat.botId, runId: "r0", time: at + 60_000, text: "Done. It is in the wiki, with the floor plan here.\n\n- Sign goes up **Sunday**\n- Doors open Monday at 9" },
    { role: "user", text: "Here is the floor plan.", time: at + 120_000, attachments: [{ path: plan, name: "floor-plan.txt" }] },
    { role: "user", text: "<img src=x onerror=\"window.hacked=1\"> [click](javascript:window.hacked=1)", time: at + 180_000 },
  );

  /** A new browser, with nothing kept. Anything it asks of another site fails the test. */
  const visit = async (url, { viewport = PHONE, dark = false } = {}) => {
    const context = await browser.newContext({ viewport, colorScheme: dark ? "dark" : "light", hasTouch: viewport === PHONE, reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.problems = [];
    page.asked = [];
    page.on("pageerror", (error) => page.problems.push(error.message));
    page.on("console", (message) => message.type() === "error" && /Content Security Policy|Refused/.test(message.text()) && page.problems.push(message.text()));
    page.on("request", (request) => page.asked.push(request.url()));
    await page.goto(url);
    return page;
  };
  const shot = async (page, name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.screenshot({ path: join(SHOTS, name + "-" + colorScheme + ".png") });
    }
  };
  return { ws, id, chat, host, go, base, clock, asked, logs, visit, shot };
}
const join_ = async (page, name = "Maya") => {
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the channel" }).click();
  await page.getByRole("heading", { level: 1, name: "Bike shop" }).waitFor();
  await page.getByRole("tablist").waitFor();
};
/** Nothing is cut off sideways, and everything to press is big enough for a thumb. */
const fits = async (page) => {
  const { wide, small } = await page.evaluate(() => ({
    wide: document.documentElement.scrollWidth - innerWidth,
    small: [...document.querySelectorAll("button, input:not([hidden])")].filter((b) => b.offsetParent && (b.getBoundingClientRect().height < 32 || b.getBoundingClientRect().width < 32)).map((b) => b.outerHTML.slice(0, 80)),
  }));
  assert.ok(wide <= 0, "scrolls sideways by " + wide);
  assert.deepEqual(small, []);
};

test("a guest opens the link on a phone and on a desktop, reads, asks and attaches", { skip, timeout: 120_000 }, async (t) => {
  const { ws, id, chat, base, asked, logs, visit, shot } = await world(t);
  const { url } = ws.guests.create(id, { name: "Maya" });
  assert.ok(url.startsWith(base + "/g#"));
  const secret = url.split("#")[1].split(".")[1];

  const phone = await visit(url);
  await phone.getByRole("heading", { name: "Bike shop" }).waitFor();
  assert.equal(await phone.getByLabel("Your name").inputValue(), "Maya");
  await fits(phone);
  await shot(phone, "phone-name");
  await join_(phone);
  await phone.getByText("Here is the floor plan.").waitFor();
  await fits(phone);
  await shot(phone, "phone-chat");

  // What people wrote is only ever text.
  assert.equal(await phone.evaluate(() => window.hacked), undefined);
  assert.equal(await phone.locator(".log img[src=x], a[href^=javascript]").count(), 0);

  // A message, with a file, and the bot's answer.
  await phone.locator("input[type=file]").setInputFiles({ name: "sign.txt", mimeType: "text/plain", buffer: Buffer.from("Open!") });
  await phone.getByLabel("Message", { exact: true }).fill("When do you open?");
  await phone.getByRole("button", { name: "Send" }).click();
  await phone.getByText("We open on").waitFor();
  assert.equal(asked.length, 1);
  const mine = chat.messages.find((m) => m.from?.kind === "guest");
  assert.deepEqual([mine.text, mine.from.name, mine.attachments.length], ["When do you open?", "Maya", 1]);
  await phone.locator(".message.mine .tag", { hasText: "Guest" }).waitFor();
  await shot(phone, "phone-answer");

  for (const [tab, text] of [["Wiki", "Opening plan"], ["Notes", "Open on Monday at 9"], ["Files", "floor-plan.txt"]]) {
    await phone.getByRole("tab", { name: tab }).click();
    await phone.locator("#side").getByText(text).first().waitFor();
    await fits(phone);
    await shot(phone, "phone-" + tab.toLowerCase());
  }
  const [download] = await Promise.all([phone.waitForEvent("download"), phone.locator("#side").getByRole("button", { name: /floor-plan/ }).click()]);
  assert.equal(download.suggestedFilename(), "floor-plan.txt");

  // The same browser comes back without being asked for a name.
  await phone.reload();
  await phone.getByRole("tablist").waitFor();
  assert.equal(ws.guests.list(id).links[0].guests.length, 1);

  // Beside each other on a desktop, and from the keyboard.
  const desktop = await visit(url, { viewport: DESKTOP });
  await join_(desktop, "Sam");
  await desktop.getByRole("tab", { name: "Chat" }).focus();
  await desktop.keyboard.press("ArrowRight");
  await desktop.locator("#side").getByRole("button", { name: /Opening plan/ }).click();
  await desktop.getByText("Set out 12 bikes").waitFor();
  assert.ok(await desktop.getByText("Here is the floor plan.").isVisible(), "the chat stays beside the page");
  await fits(desktop);
  await shot(desktop, "desktop-wiki");
  // One guest sees another's messages as they come, marked as a guest's.
  await desktop.getByLabel("Message", { exact: true }).fill("@");
  await desktop.getByRole("listbox", { name: "Bots here" }).waitFor();
  await desktop.getByLabel("Message", { exact: true }).fill("I'll bring coffee");
  await desktop.keyboard.press("Enter");
  await phone.getByText("I'll bring coffee").waitFor();
  assert.equal(await phone.locator(".message.guest .tag").first().textContent(), "Guest");

  for (const page of [phone, desktop]) {
    assert.deepEqual(page.problems, []);
    assert.deepEqual([...new Set(page.asked.filter((u) => !u.startsWith("blob:")).map((u) => new URL(u).origin))], [base], "no other site is asked for anything");
    assert.ok(!page.asked.some((u) => u.split("#")[0].includes(secret)));
  }
  assert.ok(!logs.join("\n").includes(secret));
});

test("read only, and every way a link ends while its page is open", { skip, timeout: 120_000 }, async (t) => {
  const { ws, id, chat, host, go, base, clock, visit, shot } = await world(t);
  const { url, link } = ws.guests.create(id, { access: "read" });
  const page = await visit(url);
  await join_(page);
  assert.equal(await page.getByRole("button", { name: "Send" }).isVisible(), false);
  await page.getByText("You can read here.").waitFor();
  await shot(page, "phone-read-only");
  // Changed by the owner: the page follows.
  ws.guests.update(id, link.id, { access: "write" });
  ws.guests.wake();
  await page.getByRole("button", { name: "Send" }).waitFor();

  // The computer goes away. What was read stays, what is written is kept, and it is sent when the computer is back.
  await host.stop();
  await page.getByText("The channel's computer is offline.").waitFor({ timeout: 30_000 });
  await page.getByLabel("Message", { exact: true }).fill("Still here");
  await page.getByRole("button", { name: "Send" }).click();
  await shot(page, "phone-offline-open");
  const late = await visit(url);
  await late.getByRole("heading", { name: "The channel is offline" }).waitFor({ timeout: 30_000 });
  await shot(late, "phone-offline");
  await go();
  await page.locator(".message.mine:not(.draft)", { hasText: "Still here" }).waitFor({ timeout: 45_000 });

  // Turned off while it is open: at once, and for good.
  const start = Date.now();
  ws.guests.turnOff(id, link.id);
  await page.getByRole("heading", { name: "This link was turned off" }).waitFor();
  assert.ok(Date.now() - start < 5000, "ended in " + (Date.now() - start) + " ms");
  assert.equal(await page.getByText("Here is the floor plan.").count(), 0, "nothing of the channel is left on the page");
  await shot(page, "phone-off");
  await page.reload();
  await page.getByRole("heading", { name: "This link was turned off" }).waitFor();

  const put = ws.guests.create(id);
  const archived = await visit(put.url);
  await join_(archived, "Ari");
  ws.chat(chat.id).archived = true;
  ws.guests.wake();
  await archived.getByRole("heading", { name: "This channel is archived" }).waitFor();
  await shot(archived, "phone-archived");
  delete ws.chat(chat.id).archived;

  const short = ws.guests.create(id, { expiresAt: Date.now() + DAY });
  clock.ahead = 2 * DAY;
  const expired = await visit(short.url, { viewport: DESKTOP });
  await expired.getByRole("heading", { name: "This link has expired" }).waitFor();
  await shot(expired, "desktop-expired");
  for (const broken of [base + "/g", base + "/g#nonsense", url.replace(/#(.)/, (_all, c) => "#" + (c === "A" ? "B" : "A"))]) {
    const lost = await visit(broken);
    await lost.getByRole("heading", { name: "This link doesn't work" }).waitFor();
  }
});
