// Fresh test workspaces open on the welcome screen. Smokes that start on Home mark the welcome done first.
// A set-up workspace opens on the primary Main chat, or the chosen roster (src/face).
export async function skipWelcome(page) {
  await page.waitForFunction(() => !!window.botkins);
  await page.evaluate(async () => {
    // Seeded workspaces now receive the one-time profile continuity prompt. Smokes that only
    // need Home deliberately choose the documented local-only path before marking welcome done.
    const profile = await window.botkins.profileStatus();
    if (profile.migration?.needed) await window.botkins.profileOptOut();
    await window.botkins.setPreferences({ onboarded: true, aiSharing: "allow" });
  });
  return page;
}

/** The first launch asks about AI sharing before anything else (src/AIConsent.tsx). Asked once: a later start goes straight on. */
export async function allowSharing(page) {
  const allow = page.getByRole("button", { name: "Allow", exact: true });
  await allow.or(page.getByRole("heading", { name: /Connect a model provider/ })).first().waitFor({ timeout: 30000 });
  if (await allow.count()) await allow.click();
}

/** The first run's second step, this computer's access. It is skipped where nothing applies. True when it was shown. */
export async function passAccess(page) {
  // The rows, not the heading: with nothing to list, the heading shows for a moment and the step moves on.
  const access = page.getByRole("list", { name: "Access on this computer" });
  await access.or(page.getByRole("heading", { name: /Create your first bot|Bring in your agents/ })).first().waitFor({ timeout: 30000 });
  const shown = (await access.count()) > 0;
  if (shown) await page.getByRole("button", { name: "Continue", exact: true }).click();
  return shown;
}

/**
 * A first launch opens on the first run's first step, Connect a model provider (src/FirstRun.tsx):
 * setting up on this computer is the way in, and the other ways are links at its foot. Waits for it.
 */
export async function setUpHere(page) {
  await allowSharing(page);
  await page.getByRole("heading", { name: /Connect a model provider/ }).waitFor({ timeout: 30000 });
  return page;
}

/** GitHub Copilot's status as providers() reports it, signed in as a made-up account or signed out. */
export const copilotStatus = (connected, login = "octocat") => ({
  id: "copilot",
  name: "GitHub Copilot",
  description: "",
  enabled: true,
  default: true,
  installed: true,
  connected,
  ...(connected && { account: login }),
  signIn: "browser",
  signOut: connected,
});

/**
 * Replaces providers() in the main process with a made-up list, so a smoke doesn't depend on which
 * providers this computer has signed in. `globalThis.__providers` can be changed later from app.evaluate.
 */
export async function stubProviders(app, list) {
  await app.evaluate(({ ipcMain }, list) => {
    globalThis.__providers = list;
    ipcMain.removeHandler("providers");
    ipcMain.handle("providers", () => globalThis.__providers);
  }, list);
}

/** Copilot signed in as a made-up account: auth() and providers() both say so. */
export async function signedInAs(app, login = "octocat") {
  await app.evaluate(({ ipcMain }, login) => {
    ipcMain.removeHandler("auth");
    ipcMain.handle("auth", () => ({ connected: true, login, type: "user" }));
  }, login);
  await stubProviders(app, [copilotStatus(true, login)]);
}

/** Replaces models() with a made-up list; `globalThis.__models` can be changed later. Sends nothing to a provider. */
export async function stubModels(app, list) {
  await app.evaluate(({ ipcMain }, list) => {
    globalThis.__models = list;
    ipcMain.removeHandler("models");
    ipcMain.handle("models", () => globalThis.__models);
  }, list);
}

/**
 * The app's first window on Home, with GitHub Copilot signed in as a made-up account. A smoke that
 * starts on Home uses this, so it does not depend on what this computer is signed in to: a
 * signed-out window shows the welcome page in place of Home. The window is read again after the
 * stand-in is in, because it asks for the providers as it opens.
 */
export async function home(app, login = "octocat") {
  const page = await app.firstWindow();
  await page.waitForFunction(() => !!window.botkins);
  await signedInAs(app, login);
  await page.reload();
  await skipWelcome(page);
  await atHome(page);
  return page;
}

// The roster in the window itself. While a face flies to its chat, an inert copy of Home lies over the
// window (src/face/faceMotion.ts), with the same classes: it is not Home.
const homeView = (page) => page.locator(".shell").locator(".face-chat[data-home], .face-home, .face-page-empty");

/** Home as this window shows it, including the page that offers a first bot. */
export const atHome = (page) => homeView(page).first().waitFor({ timeout: 30000 });

/** Home, from wherever the window is: the menu has it everywhere else. */
export async function goHome(page) {
  // Home and every page draw the menu with their content, so a window still opening isn't taken for a page.
  await menuButton(page).waitFor({ timeout: 30000 });
  if (!(await homeView(page).count())) {
    await openMenu(page);
    await page.locator(".bot-sidebar").getByRole("button", { name: "Back to Home" }).click();
  }
  await atHome(page);
  return page;
}

const menuButton = (page) => page.locator(".shell").getByRole("button", { name: "Menu", exact: true });
async function openMenu(page) {
  if (!await page.locator(".bot-sidebar").isVisible()) await menuButton(page).click();
  await page.locator(".bot-sidebar").waitFor();
}

/** One of the menu's places: "Bots", "Channels", "Flows", "Marketplace" or "Settings". */
export async function openPlace(page, name) {
  await openMenu(page);
  await page.locator(".bot-sidebar").locator(".face-menu-row", { hasText: name }).click();
}

/** Opens the first result search has under exactly this name: a place ("Tasks", "Wiki"), a chat, a bot or "New chat". */
export async function search(page, name) {
  // In a message box the same keys make a link.
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.locator(".palette");
  await palette.getByRole("combobox").or(palette.locator("input")).first().fill(name);
  await palette.locator("[role=option]", { has: page.getByText(name, { exact: true }) }).first().click();
}

const band = (page, name) => page.locator(".shell .face-band", { has: page.locator(".face-name", { hasText: new RegExp("^" + name + "$") }) });

/** A bot's Main chat, from its band on Home. */
export async function openBot(page, name) {
  await goHome(page);
  if (await page.locator(".face-home").isVisible()) await band(page, name).click();
  else {
    await openMenu(page);
    const bot = page.locator(".bot-sidebar-bot").filter({ hasText: name }).first();
    await bot.click();
    await page.locator(".face-head-avatar").getByText(name).or(page.getByRole("button", { name: name + "’s profile", exact: true })).first().waitFor();
  }
  await page.locator(".face-chat .face-head").waitFor();
}

/** A bot's own page (its character, model, tools, memory and threads), from its profile on Home. */
export async function openBotPage(page, name) {
  await goHome(page);
  if (await page.locator(".face-home").isVisible()) await band(page, name).click({ button: "right" });
  else {
    await openBot(page, name);
    await page.locator(".face-head-avatar").click();
  }
  // In a wide chat the same profile opens in the work pane. Only the
  // standalone sheet has a .face-profile dialog around these actions.
  await page.locator(".face-profile-doors").getByRole("button", { name: "Bot page", exact: true }).click();
  await page.getByRole("region", { name, exact: true }).waitFor();
}

/** The exact chat, as a notification for it opens it. For a thread a smoke knows by its id. */
export async function openChat(app, id) {
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), id);
}
