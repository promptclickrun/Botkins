// The side menu smoke, in an isolated data folder with the three test bots. No Copilot turns.
// Check the new expanded sidebar and an existing compact menu with saved pins. Settings › Side menu: a switch
// puts a place on the menu or keeps it on the All page; the places on the menu are reordered by
// keyboard (Move up / Move down) and by dragging, and the navigation follows; Reset to the usual
// menu. Beside the menu is the side column, which lists what the place holds (your bots on Main);
// it folds away and comes back with its button and with ⌘B / Ctrl+B, and folded, Main shows the
// bots as a row across the top. The places, their order and the column the person opened survive a
// relaunch, and a workspace that is set up then opens on Main, its primary bot's chat. (Arranging
// the menu by dragging on it and on the All page is test/all-smoke.mjs.) Set SIDEBAR_SHOTS to
// a folder to save light and dark screenshots at 1190×830 and at the smallest window, 760×560.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, signedInAs, skipWelcome } from "./welcome-helper.mjs";
import { showsSpaces } from "./spaces-helper.mjs";
import { seedApp } from "./starter.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-sidebar-"));
const dataDir = join(dir, "app");
seedApp(dataDir);
// Only GitHub Copilot, so the menu does not depend on which other providers this computer has.
const env = { ...process.env, BOTKINS_DATA_DIR: dataDir, BOTKINS_PROVIDERS: "copilot" };
delete env.ELECTRON_RUN_AS_NODE;
const shots = process.env.SIDEBAR_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
// The places every workspace saves, in the usual order, and the ones a new menu keeps off it, as
// tiles on the All page.
const SAVED = ["Home", "Today", "Chats", "Work", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
const OFF = ["Today", "Projects", "Tasks", "Routines", "Spaces", "Wiki", "Market", "Activity", "Usage"];
// Exercise a saved three-place menu as well as the expanded default. On a computer
// with Spaces, Today is a space, not a place: it is in what is saved, and not in Settings › Side menu.
const USUAL = ["Home", "Chats", "Work"];
/** A place as the window names it. */
const named = (place) => ({ Home: "Main", Chats: "Threads" })[place] ?? place;
let spaces = false;
/** An order of places as the side menu shows it. */
const shown = (order) => (spaces ? order.filter((place) => place !== "Today") : order);
const MOD = process.platform === "darwin" ? "Meta" : "Control";
const errors = [];
let app, page;

const snap = () => page.evaluate(() => window.botkins.snapshot());
const size = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
const theme = (mode) => page.evaluate((mode) => window.botkins.setPreferences({ appearance: { theme: mode } }), mode);
const nav = () => page.getByRole("navigation", { name: "Workspace" });
/** The menu's places in order, as they are saved. All is always its last row, and is not one of them. */
const navOrder = async () => {
  const names = await nav().getByRole("button").evaluateAll((els) => els.map((el) => el.dataset.place));
  assert.equal(names.at(-1), "All", "the menu does not end with All: " + names);
  return names.slice(0, -1);
};
const place = (name) => nav().locator('button[data-place="' + name + '"]');
/** The saved menu, as the side menu shows it: the places that are not kept off it, in order. */
const savedOrder = async () => {
  const { order, hidden } = (await snap()).settings.sidebar;
  return shown(order.filter((place) => place !== "Spaces" && !hidden.includes(place)));
};
/** What is saved about the menu, with its places as the side menu shows them. */
const savedMenu = async () => {
  const { collapsed, picked } = (await snap()).settings.sidebar;
  return { order: await savedOrder(), collapsed, picked };
};
/** Whether the side column is folded away. */
const folded = () => page.locator(".shell").evaluate((el) => !el.classList.contains("with-side"));
const railWidth = () => page.locator(".shell > aside").evaluate((el) => Math.round(el.getBoundingClientRect().width));
const columnWidth = railWidth;
async function shot(name) {
  if (!shots) return;
  for (const mode of ["light", "dark"]) {
    await theme(mode);
    await page.locator(`html[data-mode="${mode}"]`).waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, name + "-" + mode + ".png") });
  }
  await theme("light");
}
async function launch({ again = false } = {}) {
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  // Signed in as a made-up account, so the app opens on Home whatever this computer's sign-in is.
  await signedInAs(app);
  await page.reload();
  if (again) {
    // The default launch screen is Briefing. Open Main from the saved menu.
    await page.getByRole("button", { name: "Briefing", exact: true }).waitFor();
    await page.locator(".shell > aside > nav").getByRole("button", { name: "Main", exact: true }).click();
    await page.getByRole("combobox", { name: "Message", exact: true }).waitFor();
    await expect(page.locator(".chathead")).toContainText("Pip");
  } else {
    page = await skipWelcome(page);
    await atHome(page);
  }
  await size(1190, 830);
}
/** Nothing in the side menu is cut off or scrolls sideways, and New chat and the foot stay in the window. */
async function fits(label) {
  await page.waitForTimeout(300);
  const over = await page.locator(".shell > aside").evaluate((aside) => {
    const box = aside.getBoundingClientRect();
    const out = [...aside.querySelectorAll("button")]
      .filter((b) => b.offsetParent && getComputedStyle(b).opacity !== "0")
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5);
      })
      .map((b) => b.getAttribute("aria-label") || b.textContent);
    // The places scroll by themselves when there are many; what is outside them may not fall off the window.
    const low = [...aside.querySelectorAll(".team-head button, .sidebar-foot button")]
      .filter((b) => b.getBoundingClientRect().bottom > box.bottom + 0.5 || b.getBoundingClientRect().top < box.top - 0.5)
      .map((b) => b.getAttribute("aria-label") || b.textContent);
    return { out: [...out, ...low], sideways: aside.scrollWidth > aside.clientWidth + 1 };
  });
  assert.deepEqual(over.out, [], label + ": side menu buttons are cut off");
  assert.equal(over.sideways, false, label + ": the side menu scrolls sideways");
}
/** The menu: every place is its pack icon over its name in a 56px-wide button, with no second tooltip. */
async function rail(places, height) {
  for (const name of places) {
    const button = place(name);
    await expect(button).toBeVisible();
    await expect(button).not.toHaveAttribute("title", /./);
    await expect(button.locator(".nav-label")).toHaveText(named(name));
    const drawn = await button.evaluate((el) => {
      const svg = el.querySelector("svg");
      const label = el.querySelector(".nav-label");
      const [b, i, l] = [el.getBoundingClientRect(), svg.getBoundingClientRect(), label.getBoundingClientRect()];
      return {
        button: [b.width, b.height],
        icon: [i.width, i.height],
        centered: Math.abs(b.left + b.width / 2 - (i.left + i.width / 2)) < 0.6,
        // The name is under the icon, inside the button, and shown.
        named: l.top >= i.bottom - 0.5 && l.bottom <= b.bottom + 0.5 && l.left >= b.left - 0.5 && l.right <= b.right + 0.5 && l.height > 8 && getComputedStyle(label).opacity === "1",
        art: svg.innerHTML,
        hidden: svg.getAttribute("aria-hidden"),
      };
    });
    assert.deepEqual(drawn.button, [56, height], name + ": the button's size");
    assert.deepEqual(drawn.icon, [20, 20], name + ": the icon's size");
    assert.ok(drawn.centered, name + ": the icon sits in the middle");
    assert.ok(drawn.named, name + ": its name is not under its icon");
    assert.equal(drawn.hidden, "true", name + ": the icon is decoration");
    // The shapes are the pack's own, without its <title>.
    const file = readFileSync(new URL("../assets/brand/nav-icons/" + name.toLowerCase() + ".svg", import.meta.url), "utf8");
    const paths = [...file.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(paths.length > 0, name + ": the pack's file has shapes");
    for (const d of paths) assert.ok(drawn.art.includes('d="' + d + '"'), name + ": the icon is not the pack's");
    assert.ok(!drawn.art.includes("<title"), name + ": the icon carries a second tooltip");
  }
  // The place you are in keeps a background.
  const current = nav().locator("button[aria-current=page]");
  await expect(current).toHaveCount(1);
  assert.notEqual(await current.evaluate((el) => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", "the current place has no background");
  // Keyboard focus shows a ring.
  const first = nav().getByRole("button").first();
  await page.getByRole("button", { name: "New chat", exact: true }).focus();
  for (let i = 0; i < 4 && !(await first.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  assert.notEqual(await first.evaluate((el) => getComputedStyle(el).outlineStyle), "none", "the focused place has no focus ring");
  await first.evaluate((el) => el.blur());
}

try {
  await launch();
  spaces = await showsSpaces(page);
  assert.deepEqual(await navOrder(), [...USUAL, "Projects", "Tasks", ...(spaces ? ["Spaces"] : [])]);
  assert.equal(await folded(), false);
  await expect(page.locator(".team-inbox")).toBeVisible();
  const hostLabel = page.locator(".sidebar-foot .host-name");
  await expect(hostLabel).toBeVisible();
  assert.ok((await hostLabel.boundingBox()).width > 40, "computer name is readable in the expanded sidebar");
  await page.locator(".team-inbox").click();
  await expect(page.locator("main .inbox")).toBeVisible();
  await page.locator(".inbox-activity").click();
  await expect(page.getByRole("heading", { name: "Activity", exact: true, level: 1 })).toBeVisible();
  await place("Home").click();
  await expect(page.locator(".sidecol .bots-col")).toBeVisible();
  await shot("team");
  await fits("default team sidebar");
  await page.evaluate((hidden) => window.botkins.setPreferences({ sidebar: { collapsed: true, hidden } }), OFF);
  await expect.poll(navOrder).toEqual(USUAL);
  // A previous workspace's compact menu keeps all saved places and their order.
  assert.equal(await folded(), true);
  assert.equal(await railWidth(), 72);
  assert.deepEqual((await snap()).settings.sidebar, { order: SAVED, hidden: OFF, collapsed: true, picked: true });
  // A place has to be open for one to be the current place: All is.
  await place("All").click();
  await rail(USUAL, 54);
  // All is the menu's last row, the same size as a place.
  assert.deepEqual(await place("All").evaluate((el) => [el.getBoundingClientRect().width, el.getBoundingClientRect().height, el.querySelector("svg").getBoundingClientRect().width]), [56, 54, 20]);
  await fits("the menu 1190×830");
  await shot("sidebar");
  console.log("The previous compact menu keeps Main, Threads, Work and All.");

  // ---- Settings › Side menu: Move up / Move down by keyboard; the navigation follows at once.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tablist", { name: "Settings" }).getByRole("tab", { name: "Appearance", exact: true }).click();
  await settings.getByRole("button", { name: "Side menu", exact: true }).click();
  await settings.getByRole("switch", { name: "Hide the side column" }).waitFor();
  await expect(settings.getByRole("switch", { name: "Hide the side column" })).toBeChecked();
  const places = settings.getByRole("list", { name: "Places" });
  await expect(places.getByRole("listitem")).toHaveCount(shown(SAVED.filter((place) => place !== "Spaces")).length);
  await expect(settings.getByRole("button", { name: "Reset to the usual menu" })).toBeEnabled();
  await expect(settings.getByRole("button", { name: "Move Main up" })).toBeDisabled();
  // The menu's places come first, in its order, then the ones kept off it.
  const listed = () => places.getByRole("listitem").evaluateAll((els) => els.map((el) => el.dataset.place));
  assert.deepEqual((await listed()).slice(0, shown(USUAL).length), shown(USUAL));
  // A place kept off the menu has a switch, and no order to change. Switched on, it joins the menu's end.
  const onMenu = (name) => settings.getByRole("switch", { name: "Show " + name + " on the side menu" });
  await expect(onMenu("Main")).toBeChecked();
  await expect(onMenu("Threads")).toBeChecked();
  await expect(onMenu("Wiki")).not.toBeChecked();
  await expect(settings.getByRole("button", { name: "Move Wiki up" })).toBeDisabled();
  await expect(settings.getByRole("button", { name: "Move Wiki down" })).toBeDisabled();
  await onMenu("Wiki").click();
  await expect.poll(navOrder).toEqual(shown([...USUAL, "Wiki"]));
  await onMenu("Market").click();
  await expect.poll(navOrder).toEqual(shown([...USUAL, "Wiki", "Market"]));
  await expect.poll(savedOrder).toEqual(shown([...USUAL, "Wiki", "Market"]));
  assert.deepEqual((await listed()).slice(0, shown(USUAL).length + 2), shown([...USUAL, "Wiki", "Market"]));
  await expect(settings.getByRole("button", { name: "Reset to the usual menu" })).toBeEnabled();
  // Switched off, a place leaves the menu and is on the All page.
  await onMenu("Market").click();
  await expect.poll(navOrder).toEqual(shown([...USUAL, "Wiki"]));
  await expect(settings.getByRole("status").filter({ hasText: "Market is off the side menu, on the All page." })).toBeVisible();
  await onMenu("Market").click();
  await expect.poll(navOrder).toEqual(shown([...USUAL, "Wiki", "Market"]));
  console.log("A switch in Settings puts a place on the side menu, at its end, and takes it off.");
  await settings.getByRole("button", { name: "Move Wiki up" }).focus();
  await page.keyboard.press("Enter");
  await expect(settings.getByRole("button", { name: "Move Wiki up" })).toBeFocused();
  // Two moves (Enter, then Space) take Wiki from fourth to second of five.
  // The positions are the menu's: the places kept off it are not counted.
  await page.keyboard.press("Space");
  const moved = ["Home", "Wiki", "Chats", "Work", "Market"];
  await expect.poll(navOrder).toEqual(shown(moved));
  await expect.poll(savedOrder).toEqual(shown(moved));
  await expect(settings.getByRole("status").filter({ hasText: "Wiki moved to position " + (shown(moved).indexOf("Wiki") + 1) + " of " + shown(moved).length + "." })).toBeVisible();
  // Tab reaches Move down on the same place; it moves back one.
  await page.keyboard.press("Tab");
  await expect(settings.getByRole("button", { name: "Move Wiki down" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(navOrder).toEqual(shown(["Home", "Chats", "Wiki", "Work", "Market"]));
  console.log("Move up and Move down by keyboard reorder the side menu at once; focus stays on the place that moved.");

  // ---- Dragging a place moves it too.
  const row = (name) => places.locator('[data-place="' + name + '"]');
  await row("Work").dragTo(row("Home"), { targetPosition: { x: 40, y: 4 } });
  await expect.poll(navOrder).toEqual(shown(["Work", "Home", "Chats", "Wiki", "Market"]));
  console.log("Dragging Work above Home moves it to the top.");
  await shot("sidebar-settings");

  // ---- Reset.
  await settings.getByRole("button", { name: "Reset to the usual menu" }).click();
  await expect.poll(navOrder).toEqual([...USUAL, "Projects", "Tasks", ...(spaces ? ["Spaces"] : [])]);
  await expect.poll(savedOrder).toEqual([...USUAL, "Projects", "Tasks"]);
  assert.deepEqual((await snap()).settings.sidebar.hidden, ["Today", "Routines", "Wiki", "Market", "Activity", "Usage"]);
  await expect(settings.getByRole("button", { name: "Reset to the usual menu" })).toBeDisabled();
  console.log("Reset to the usual menu puts the places back, and the ones it keeps on the All page.");

  // Spaces is a switch of its own here: on, it is a place on the menu; off, a tile on the All page.
  if (spaces) {
    const section = settings.getByRole("switch", { name: "Show your spaces" });
    await expect(section).toBeChecked();
    await expect.poll(async () => (await snap()).settings.sidebar.hidden.includes("Spaces")).toBe(false);
    await expect(place("Spaces")).toHaveCount(1);
    await section.click();
    await expect(place("Spaces")).toHaveCount(0);
    await expect.poll(async () => (await snap()).settings.sidebar.hidden.includes("Spaces")).toBe(true);
    console.log("A switch in Settings puts Spaces on the side menu and takes it off.");
  }

  // A menu to keep across the relaunch: Wiki on it, and Main down two places.
  await onMenu("Projects").click();
  await onMenu("Tasks").click();
  await onMenu("Wiki").click();
  await expect.poll(navOrder).toEqual(shown([...USUAL, "Wiki"]));
  await settings.getByRole("button", { name: "Move Main down" }).click();
  await settings.getByRole("button", { name: "Move Main down" }).click();
  const kept = ["Chats", "Work", "Home", "Wiki"];
  await expect.poll(navOrder).toEqual(kept);
  await settings.getByRole("button", { name: "Close dialog" }).click();
  await expect(settings).toHaveCount(0);

  // ---- The side column on Main. Folded, the bots are a row across the top of the chat.
  await place("Home").click();
  await page.getByRole("combobox", { name: "Message", exact: true }).waitFor();
  const botrow = page.getByRole("group", { name: "Your bots" });
  await expect(botrow.locator(".botrow-tag")).toContainText("Pip");
  assert.equal(await folded(), true);
  await shot("main-row");
  // Opening the column is the person's choice, and is saved as one.
  await page.getByRole("button", { name: "Show side column", exact: true }).click();
  await expect.poll(folded).toBe(false);
  await expect.poll(railWidth).toBe(284);
  await expect.poll(columnWidth).toBe(284);
  await expect.poll(savedMenu).toEqual({ order: kept, collapsed: false, picked: true });
  const bots = page.getByRole("complementary", { name: "Your bots" });
  await expect(bots.getByRole("heading", { name: "Your bots" })).toBeVisible();
  await expect(bots.locator(".botcard-wrap.selected")).toContainText("Pip");
  await expect(botrow).toHaveCount(0);
  await expect(page.locator(".chathead").getByRole("heading", { name: "Pip" })).toBeVisible();
  // The pinned header never overlaps the scrollable bot list.
  const headBox = await bots.locator(".bots-head").boundingBox();
  const scrollBox = await bots.locator(".bots-scroll").boundingBox();
  assert.ok(headBox && scrollBox && headBox.y + headBox.height <= scrollBox.y + 1, "bots-head overlaps bots-scroll");
  // Dragging the side-column separator widens the column; double-clicking resets to default.
  const resizer = bots.getByRole("separator", { name: "Resize side menu" });
  const rBox = await resizer.boundingBox();
  assert.ok(rBox, "expected side-column resize handle");
  await page.mouse.move(rBox.x + rBox.width / 2, rBox.y + rBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(rBox.x + rBox.width / 2 + 76, rBox.y + rBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(columnWidth).toBe(360);
  await resizer.dblclick();
  await expect.poll(columnWidth).toBe(284);
  await page.mouse.move(600, 420);
  await fits("the column open 1190×830");
  await shot("main-bots");
  // A bot in the list opens its chat, and is the one marked.
  const otherCard = bots.locator(".botcard-wrap:not(.selected) .botcard").first();
  const otherName = (await otherCard.locator(".botcard-top strong").first().textContent()).trim();
  await otherCard.click();
  await expect(bots.locator(".botcard-wrap.selected")).toContainText(otherName);
  await expect(page.locator(".chathead").getByRole("heading", { name: otherName })).toBeVisible();
  // The column's own button folds it away again.
  await page.getByRole("button", { name: "Hide side column" }).click();
  await expect.poll(folded).toBe(true);
  await expect.poll(async () => (await snap()).settings.sidebar.collapsed).toBe(true);
  await expect(botrow.locator(".botrow-tag")).toContainText(otherName);
  // The menu is as it was; the current place is still marked.
  await rail(kept, 54);
  await expect(place("Home")).toHaveAttribute("aria-current", "page");
  await expect(place("Home")).toHaveClass(/selected/);
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toHaveAttribute("title", /Settings/);
  // The model providers are on the computer row's menu.
  await page.getByRole("button", { name: /^Computer: / }).click();
  await expect(page.getByRole("menuitem", { name: "Models · GitHub Copilot" })).toBeVisible();
  await expect(page.locator(".host-menu .provider-icon[data-provider=copilot]")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Computers" })).toBeHidden();
  await fits("folded 1190×830");
  // Places open from the menu, and a bot from the row.
  await place("Wiki").click();
  await expect(place("Wiki")).toHaveAttribute("aria-current", "page");
  // The menu's sizes stay in the menu: the Wiki's own menu keeps its full-width rows.
  const wikiRow = await page.locator(".wiki-nav .wiki-nav-item").first().boundingBox();
  assert.ok(wikiRow.width > 150, "the Wiki's menu rows took the side menu's width: " + wikiRow.width);
  await place("Home").click();
  await botrow.getByRole("button", { name: /^Pip/ }).first().click();
  await expect(botrow.locator(".botrow-tag")).toContainText("Pip");
  console.log("The side column lists the bots beside the chat and folds away to a row of them; places and bots open either way.");

  // ---- ⌘B / Ctrl+B, from anywhere outside a text editor.
  // Somewhere that is not a control: the conversation.
  await page.locator(".conversation").click({ position: { x: 30, y: 300 } });
  await page.keyboard.press(MOD + "+b");
  await expect.poll(folded).toBe(false);
  await page.keyboard.press(MOD + "+b");
  await expect.poll(folded).toBe(true);
  // The message box keeps working while the shortcut is used.
  await page.getByRole("combobox", { name: "Message", exact: true }).fill("hello");
  await page.getByRole("combobox", { name: "Message", exact: true }).press(MOD + "+b");
  await expect.poll(folded).toBe(false);
  await expect(page.getByRole("combobox", { name: "Message", exact: true })).toHaveValue("hello");
  await expect.poll(async () => (await snap()).settings.sidebar.collapsed).toBe(false);
  await page.getByRole("combobox", { name: "Message", exact: true }).press(MOD + "+b");
  await expect.poll(folded).toBe(true);
  console.log("⌘B folds the side column away and brings it back.");

  // ---- The smallest window, folded and open.
  await size(760, 560);
  await page.waitForTimeout(250);
  await fits("folded 760×560");
  // A short window trims the places' height, so more of them show.
  await rail(kept, 48);
  await shot("sidebar-min");
  await page.keyboard.press(MOD + "+b");
  await expect.poll(folded).toBe(false);
  await expect.poll(columnWidth).toBe(256);
  await fits("open 760×560");
  assert.ok((await page.locator(".conversation").boundingBox()).width > 300, "the chat has no room beside the column");
  await shot("sidebar-open-min");
  await page.keyboard.press(MOD + "+b");
  await expect.poll(folded).toBe(true);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("dialog", { name: "Settings" }).getByRole("tablist", { name: "Settings" }).getByRole("tab", { name: "Appearance", exact: true }).click();
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Side menu", exact: true }).click();
  // Settings' list of sections scrolls on its own at the smallest size, so its last section is still reachable.
  const lastSection = page.getByRole("dialog", { name: "Settings" }).getByRole("tab", { name: "Advanced", exact: true });
  await lastSection.scrollIntoViewIfNeeded();
  await expect(lastSection).toBeInViewport();
  await expect(page.getByRole("dialog", { name: "Settings" }).getByRole("switch", { name: "Hide the side column" })).toBeChecked();
  await shot("sidebar-settings-min");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close dialog" }).click();
  await size(1190, 830);

  // ---- The order and the column the person opened survive a relaunch.
  await page.keyboard.press(MOD + "+b");
  await expect.poll(savedMenu).toEqual({ order: kept, collapsed: false, picked: true });
  // Carousel deliberately folds the sidebar on launch. Briefing honors the saved fold state.
  await page.evaluate(() => localStorage.setItem("botkins.startScreen.v1", "inbox"));
  await app.close();
  await launch({ again: true });
  assert.deepEqual(await navOrder(), kept);
  assert.equal(await folded(), false);
  await expect(page.getByRole("complementary", { name: "Your bots" }).locator(".botcard-wrap.selected")).toContainText("Pip");
  await page.getByRole("button", { name: "Hide side column" }).click();
  await expect.poll(folded).toBe(true);
  console.log("The places, their order and the open column survive a relaunch, and Main reopens the bot it last showed.");

  assert.deepEqual(errors, [], "no page errors");
  console.log("sidebar smoke: ok" + (shots ? ". Screenshots in " + shots : ""));
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
