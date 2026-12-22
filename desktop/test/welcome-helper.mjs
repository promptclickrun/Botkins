// Fresh test workspaces open on the welcome screen. Smokes that start on Home mark the welcome done first.
// Tests using the old bot workspace request it explicitly. Default launches now open Face (src/face).
export async function skipWelcome(page) {
  await page.waitForFunction(() => !!window.botkins);
  await page.evaluate(async () => {
    // Seeded workspaces now receive the one-time profile continuity prompt. Smokes that only
    // need Home deliberately choose the documented local-only path before marking welcome done.
    const profile = await window.botkins.profileStatus();
    if (profile.migration?.needed) await window.botkins.profileOptOut();
    localStorage.setItem("botkins.startScreen.v1", "carousel");
    // Face is the default start screen; the app takes this choice at once (src/startScreen.ts).
    window.dispatchEvent(new Event("botkins-start-screen"));
    await window.botkins.setPreferences({ onboarded: true });
  });
  return page;
}

/**
 * A first launch opens on the first run's first step, Connect a model provider (src/FirstRun.tsx):
 * setting up on this computer is the way in, and the other ways are links at its foot. Waits for it.
 */
export async function setUpHere(page) {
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
  const opens = await opensOnBot(page);
  await page.evaluate(() => localStorage.setItem("botkins.startScreen.v1", "carousel"));
  await page.reload();
  await skipWelcome(page);
  return opens ? goHome(page) : page;
}

/**
 * Whether this workspace's window opens on its primary bot's Main chat: one that is set up and has
 * a bot does (src/app.tsx). A new test workspace is not set up yet, so it opens on Home. Ask before
 * skipWelcome, which marks the workspace set up for the launches after this one.
 */
export const opensOnBot = (page) =>
  page.evaluate(async () => {
    const state = await window.botkins.snapshot();
    return !!state.settings.onboarded && state.bots.length > 0;
  });

/**
 * A set-up workspace opens on Main: its primary bot's chat. This waits for that chat and shows the
 * side column beside it, where the bots are listed ("Your bots"), so a smoke that works from the
 * list of bots finds it. A workspace that is not set up yet opens on the bots page, and is left there.
 */
export async function goHome(page) {
  await page.locator(".chathead").waitFor({ timeout: 15000 }).catch(() => {});
  if (!(await page.locator(".chathead").count())) return page;
  const show = page.getByRole("button", { name: "Show side column", exact: true });
  if (await show.count()) await show.click();
  await page.getByRole("complementary", { name: "Your bots" }).waitFor();
  return page;
}

/**
 * Puts places on the side menu. A new menu keeps most places as tiles on the All page; a smoke
 * that opens one of them from the menu pins it first.
 */
export const pinPlaces = (page, ...places) =>
  page.evaluate(async (places) => {
    const { hidden = [] } = (await window.botkins.snapshot()).settings.sidebar;
    await window.botkins.setPreferences({ sidebar: { hidden: hidden.filter((place) => !places.includes(place)) } });
  }, places);

/**
 * The place a smoke starts from: the bots page ("Home") of a workspace that is not set up yet, or
 * Main of one that is, which is its bot's chat with the bots in the side column or in the row across
 * the top. Waits for whichever this window shows.
 */
export const atHome = (page) =>
  page
    .getByRole("heading", { name: "Home", exact: true })
    .or(page.getByRole("complementary", { name: "Your bots" }))
    .or(page.locator(".botrow"))
    .first()
    .waitFor({ timeout: 30000 });
