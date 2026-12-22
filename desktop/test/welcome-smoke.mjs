// Smoke for first launch: the welcome screen with its three main choices (ChatGPT, Claude, GitHub Copilot)
// as equals: none connected, a failed sign-in for each, a sign-in in progress and cancelled, a tool that
// isn't installed, one that was switched off, one connected, More providers, all connected, Continue; a second
// launch that skips the welcome, every Settings section through the side menu, Settings › Model providers
// (sign-out question, remove and add back, the last provider kept), and Create a bot with Bot Studio.
// Uses an isolated data folder. Set WELCOME_SHOTS to a folder to save light and dark screenshots.
import { stubTemplate } from "./template-fixture.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, goHome, setUpHere } from "./welcome-helper.mjs";
import { freePort } from "./free-port.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-welcome-"));
const shots = process.env.WELCOME_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
// GitHub Copilot and Claude only, whatever else this computer has; the provider list itself is stubbed below.
// The phone link gets a port of this smoke's own, never the installed app's.
const env = { ...process.env, HOME: dir, BOTKINS_DATA_DIR: dir, BOTKINS_PROVIDERS: "copilot,claude", BOTKINS_LINK_PORT: String(await freePort()) };
// Start with no bots. A bot plus a connected model means another device already finished setup.
delete env.ELECTRON_RUN_AS_NODE;
const launch = () =>
  _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
const errors = [];
let app, page;
async function start() {
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
}
async function shoot(name) {
  if (!shots) return;
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), theme);
    await page.locator(`html[data-mode="${theme}"]`).waitFor();
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => window.botkins.setPreferences({ appearance: { theme: "light" } }));
}
const size = (w, h) => app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), [w, h]);
/**
 * Replaces the auth, provider list, sign-in, sign-out and switch-on IPC handlers in the main process, so
 * no test touches a real account. GitHub Copilot follows `auth`; Claude starts switched off.
 * `mode` decides what Sign in does: "fail", "hang" (until cancelled) or "ok".
 */
const stubAuth = (auth, mode = "ok") =>
  app.evaluate(
    ({ ipcMain }, [auth, mode]) => {
      const t = (globalThis.__welcome ??= { signIns: 0, cancels: 0, signOuts: 0, claude: false });
      t.auth = auth;
      ipcMain.removeHandler("models");
      ipcMain.handle("models", () => t.auth.connected ? [{ id: "copilot-fixture", name: "Fixture chat", provider: "copilot", providerName: "GitHub Copilot", available: true, efforts: [] }] : []);
      for (const name of ["auth", "signIn", "cancelSignIn", "signOut", "providers", "setProviderEnabled"]) ipcMain.removeHandler(name);
      ipcMain.handle("auth", () => t.auth);
      ipcMain.handle("providers", () => [
        {
          id: "copilot",
          name: "GitHub Copilot",
          description: "",
          enabled: true,
          default: true,
          installed: true,
          connected: !!t.auth.connected,
          ...(t.auth.login && { account: t.auth.login }),
          signIn: "browser",
          signOut: !!t.auth.connected,
        },
        {
          id: "claude",
          name: "Claude",
          description: "Your Claude plan, through Claude Code.",
          enabled: t.claude,
          default: false,
          installed: true,
          connected: false,
          signIn: t.claude ? "browser" : null,
          signOut: false,
        },
      ]);
      ipcMain.handle("setProviderEnabled", (_e, id, on) => {
        if (id !== "claude" && !on) throw new Error("Keep at least one model provider on.");
        if (id === "claude") t.claude = on;
      });
      ipcMain.handle("signIn", async () => {
        t.signIns++;
        await new Promise((r) => setTimeout(r, 500));
        if (mode === "fail") throw new Error("This account does not have access to GitHub Copilot.");
        if (mode === "hang")
          return new Promise((_, reject) => {
            t.reject = () => reject(new Error("Sign-in cancelled."));
          });
        t.auth = { connected: true, login: "octocat", type: "user" };
      });
      ipcMain.handle("cancelSignIn", () => {
        t.cancels++;
        t.reject?.();
      });
      ipcMain.handle("signOut", () => {
        t.signOuts++;
      });
    },
    [auth, mode],
  );
/**
 * The welcome's own stand-in: ChatGPT, Claude, GitHub Copilot and OpenCode, each as `states` says
 * ({ enabled, installed, connected, account, install, message }; switched on, installed and signed
 * out unless said otherwise). The list comes in the registry's order, GitHub Copilot first, so the
 * screen's own order is what is tested. `mode` decides what Sign in does: "fail", "hang" or "ok".
 */
const stubSetup = (states, mode = "ok") =>
  app.evaluate(
    ({ ipcMain }, [states, mode]) => {
      const t = (globalThis.__welcome ??= { signIns: 0, cancels: 0, signOuts: 0, claude: false });
      Object.assign(t, { setup: states, calls: [], cancels: 0 });
      const names = { copilot: "GitHub Copilot", codex: "ChatGPT", claude: "Claude", opencode: "OpenCode" };
      const accounts = { copilot: "octocat", codex: "sam@example.com", claude: "claude@example.com" };
      ipcMain.removeHandler("models");
      ipcMain.handle("models", () => Object.entries(t.setup).filter(([, state]) => state.connected).map(([provider]) => ({
        id: provider + "-fixture", name: "Fixture chat", provider, providerName: names[provider], available: true, efforts: [],
      })));
      const failures = { copilot: "This account does not have access to GitHub Copilot.", codex: "403 Forbidden: this subscription can't be used.", claude: "Your plan does not include this." };
      ipcMain.removeHandler("providerCliSetup");
      ipcMain.handle("providerCliSetup", (_e, id) => {
        const selected = t.setup[id]?.installed === false ? null : { path: "/tools/" + id, version: "1.2.3", source: "npm", state: "ready" };
        return { command: id, state: selected ? "ready" : "missing", candidates: selected ? [selected] : [], selected, explicit: false, access: [] };
      });
      for (const name of ["auth", "signIn", "cancelSignIn", "signOut", "providers", "setProviderEnabled"]) ipcMain.removeHandler(name);
      ipcMain.handle("auth", () => ({ connected: !!t.setup.copilot?.connected, login: t.setup.copilot?.account, type: "user" }));
      ipcMain.handle("providers", () =>
        Object.keys(names).map((id) => {
          const state = t.setup[id] ?? {};
          const enabled = state.enabled !== false;
          const installed = state.installed !== false;
          return {
            id,
            name: names[id],
            description: "",
            enabled,
            default: id === "copilot",
            installed,
            connected: enabled && installed && !!state.connected,
            ...(enabled && state.connected && state.account && { account: state.account }),
            ...(state.install && { install: state.install }),
            ...(state.message && { message: state.message }),
            signIn: enabled && installed ? "browser" : null,
            signOut: enabled && !!state.connected,
          };
        }),
      );
      ipcMain.handle("setProviderEnabled", (_e, id, on) => {
        t.calls.push(["enable", id, on]);
        (t.setup[id] ??= {}).enabled = on;
      });
      ipcMain.handle("signIn", async (_e, id) => {
        t.signIns++;
        t.calls.push(["signIn", id]);
        await new Promise((r) => setTimeout(r, 400));
        if (mode === "fail") throw new Error(failures[id]);
        if (mode === "hang")
          return new Promise((_, reject) => {
            t.reject = () => reject(new Error("Sign-in cancelled."));
          });
        Object.assign((t.setup[id] ??= {}), { connected: true, account: accounts[id] });
      });
      ipcMain.handle("cancelSignIn", () => {
        t.cancels++;
        t.reject?.();
      });
      ipcMain.handle("signOut", () => {
        t.signOuts++;
      });
    },
    [states, mode],
  );
const stubbed = () => app.evaluate(() => globalThis.__welcome);
const button = (name) => page.getByRole("button", { name, exact: true });
const welcome = () => page.getByRole("heading", { name: /^Welcome/ });

try {
  // 1. A fresh host offers sign-in without depending on any real model accounts.
  await start();
  await stubSetup({});
  await page.reload();
  await welcome().waitFor();
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toHaveCount(0);
  // The first run opens on its first step, Connect a model provider.
  await setUpHere(page);
  await expect(button("Sign in to ChatGPT")).toBeEnabled();

  // 2. The three main choices: ChatGPT, Claude and GitHub Copilot, in that order and as equals,
  // whatever order the app's own list has them in. Every state below is made up, so no real account shows.
  const rows = () => page.getByRole("list", { name: "Model providers", exact: true }).getByRole("listitem");
  const row = (id) => page.locator(`[data-provider-row="${id}"]`);
  const shootBoth = async (name) => {
    await shoot(name);
    await size(760, 560);
    await shoot(name + "-min");
    await size(1190, 830);
  };
  const off = { opencode: { enabled: false } };

  // Nothing connected, as on a new computer.
  await stubSetup({ ...off }, "fail");
  await page.reload();
  await row("copilot").waitFor();
  assert.deepEqual(await rows().evaluateAll((items) => items.map((item) => item.getAttribute("aria-label"))), ["ChatGPT", "Claude", "GitHub Copilot"]);
  const signIns = ["Sign in to ChatGPT", "Sign in to Claude", "Sign in with GitHub"];
  for (const [index, name] of signIns.entries()) await expect(rows().nth(index).getByRole("button", { name, exact: true })).toBeEnabled();
  // Equals: the same button in the same size, and each row the same height.
  const boxes = await Promise.all(signIns.map((name) => button(name).boundingBox()));
  assert.deepEqual(boxes.map((box) => [Math.round(box.width), Math.round(box.height)]), Array(3).fill([Math.round(boxes[0].width), Math.round(boxes[0].height)]), "the three sign-in buttons are one size");
  assert.equal(new Set(await Promise.all(signIns.map((name) => button(name).getAttribute("class")))).size, 1, "and one style");
  assert.equal(new Set((await rows().evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().height))))).size, 1, "the three rows are one height");
  // None is chosen ahead: no button has the focus, nothing says recommended, and there is no Continue yet.
  await expect(welcome()).toBeFocused();
  for (const name of signIns) await expect(button(name)).not.toBeFocused();
  await expect(page.getByText(/recommended/i)).toHaveCount(0);
  await expect(button("Continue")).toHaveCount(0);
  // Free and local models have their own plain choice; every other provider waits under More providers.
  await expect(page.getByRole("heading", { name: "Use my AI subscription" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Start with free or local models" })).toBeVisible();
  await expect(page.getByRole("list", { name: "Free or local providers", exact: true }).getByRole("listitem", { name: "OpenCode" })).toBeVisible();
  await shootBoth("welcome-none-connected");

  // A failed sign-in says why under its own row, for each of the three. Only GitHub Copilot's offers the Copilot plans.
  for (const [id, name, message] of [
    ["codex", "Sign in to ChatGPT", /This account's ChatGPT plan can't be used here/],
    ["claude", "Sign in to Claude", /This account's Claude plan can't be used here/],
    ["copilot", "Sign in with GitHub", /doesn't have GitHub Copilot/],
  ]) {
    await button(name).click();
    await row(id).getByText("Waiting…").waitFor();
    await row(id).getByRole("alert").getByText(message).waitFor();
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "See Copilot plans" })).toHaveCount(id === "copilot" ? 1 : 0);
    await shootBoth("welcome-failed-" + id);
  }
  assert.deepEqual((await stubbed()).calls, [["signIn", "codex"], ["signIn", "claude"], ["signIn", "copilot"]]);

  // A sign-in in progress: its row waits and can be cancelled, and the other two wait their turn.
  await stubSetup({ ...off }, "hang");
  await page.reload();
  await button("Sign in to Claude").click();
  await row("claude").getByText(/Your browser opened a sign-in page for Claude/).waitFor();
  await row("claude").getByText("Waiting…").waitFor();
  await expect(button("Sign in to ChatGPT")).toBeDisabled();
  await expect(button("Sign in with GitHub")).toBeDisabled();
  await shootBoth("welcome-waiting");
  await row("claude").getByRole("button", { name: "Cancel", exact: true }).click();
  await row("claude").getByRole("alert").getByText("Sign-in was cancelled.", { exact: false }).waitFor();
  await expect.poll(async () => (await stubbed()).cancels).toBe(1);
  await button("Sign in with GitHub").click();
  await row("copilot").getByText(/Your browser opened github.com/).waitFor();
  await row("copilot").getByRole("button", { name: "Cancel", exact: true }).click();

  // A tool that isn't on this computer: its row offers to get it, in the same place and size as a sign-in.
  await stubSetup({ ...off, codex: { installed: false, install: { url: "https://example.com/codex" }, message: "The Codex CLI isn't on this computer." } });
  await page.reload();
  await row("codex").getByRole("button", { name: "Get the Codex CLI", exact: true }).waitFor();
  await row("codex").getByText("The Codex CLI isn't on this computer.").waitFor();
  const options = row("codex").getByRole("button", { name: "ChatGPT command options" });
  await options.click();
  await expect(row("codex").getByLabel("Use another path")).toBeVisible();
  await options.click();
  await button("Get the Codex CLI").click();
  await expect(row("codex").getByRole("button", { name: "Install guide" })).toBeVisible();
  await button("Get the Codex CLI").click();
  await expect(row("codex").getByRole("button", { name: /Sign in/ })).toHaveCount(0);
  await expect(button("Sign in to Claude")).toBeEnabled();
  await shootBoth("welcome-not-installed");

  // One that was switched off before is still one of the three. One click turns it on and signs in.
  await stubSetup({ ...off, claude: { enabled: false } }, "ok");
  await page.reload();
  assert.deepEqual(await rows().evaluateAll((items) => items.map((item) => item.getAttribute("aria-label"))), ["ChatGPT", "Claude", "GitHub Copilot"]);
  await button("Sign in to Claude").click();
  await row("claude").getByText("Connected", { exact: true }).waitFor();
  await row("claude").getByText("claude@example.com").waitFor();
  assert.deepEqual((await stubbed()).calls, [["enable", "claude", true], ["signIn", "claude"]]);
  // A connected provider with a listed chat model is enough to go on.
  await expect(button("Continue")).toBeFocused();
  // On the first run the step keeps its own title; the welcome back names the list "Your model providers".
  await expect(page.getByRole("heading", { name: "Connect a model provider" })).toBeVisible();
  await expect(button("Sign in to ChatGPT")).toBeEnabled();
  await expect(button("Sign in with GitHub")).toBeEnabled();
  await shootBoth("welcome-one-connected");

  // Free or local: Add switches one on. It stays there, in the open, with its own action and the focus.
  await button("Add OpenCode").click();
  await expect(row("opencode")).toBeFocused();
  await expect(button("Add OpenCode")).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Free or local providers", exact: true }).getByRole("listitem", { name: "OpenCode" })).toBeVisible();
  assert.equal((await rows().count()), 3, "the three main choices stay three");
  await shoot("welcome-more-providers");

  // All three connected.
  await stubSetup({ ...off, codex: { connected: true, account: "sam@example.com" }, claude: { connected: true, account: "claude@example.com" }, copilot: { connected: true, account: "octocat" } });
  await page.reload();
  await button("Continue").waitFor();
  await row("copilot").getByText("octocat").waitFor();
  await expect(page.getByText("Connected", { exact: true })).toHaveCount(3);
  await expect(button("Continue")).toBeFocused();
  await shootBoth("welcome-signed-in");
  // With Face, the last step is Home itself (Face spec: onboarding creates one primary, then reveals Home).
  await expect(page.locator(".firstrun-step-name")).toContainText(["Provider", "First bot", "Home"]);
  await button("Continue").click();
  await page.getByRole("heading", { name: "Create your first bot" }).waitFor();
  // A starter that needs nothing set up (Chief of Staff asks who to look out for first, then its page).
  await page.getByRole("group", { name: "Starters" }).getByRole("button", { name: /Writing Partner/ }).click();
  await button("Create bot").click();
  // Home with the new bot on the full stage: one band, which opens its Main.
  await page.locator(".face-home").waitFor();
  await expect(page.locator(".face-home .face-band")).toHaveCount(1);
  await expect(page.locator(".chathead")).toHaveCount(0);
  await shootBoth("welcome-face-home");
  assert.equal((await page.evaluate(() => window.botkins.snapshot())).settings.onboarded, true);
  // This seeded fixture stays local. Leave the saved onboarding flag untouched for relaunch.
  await page.evaluate(async () => {
    if ((await window.botkins.profileStatus()).migration?.needed) await window.botkins.profileOptOut();
  });
  await app.close();

  // 3. The second launch skips the welcome: the workspace is onboarded and a provider is connected.
  // The sign-in is a stand-in here too, put in before the window is read again, so this step does
  // not depend on what this computer is signed in to. (A signed-out window shows "Welcome back".)
  await start();
  await page.waitForFunction(() => !!window.botkins);
  await stubAuth({ connected: true, login: "octocat", type: "user" });
  // Claude stays switched on from the welcome, as the saved setting would keep it.
  await app.evaluate(() => void (globalThis.__welcome.claude = true));
  await page.reload();
  await goHome(page);
  await atHome(page);
  await expect(welcome()).toHaveCount(0);

  // 4. Settings: the side menu reaches every section, by click and by arrow keys. A launch nobody
  // chose a start screen for opens on Face (src/startScreen.ts), where Settings is the last place on its menu.
  await page.locator(".face-home").waitFor();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  // No phone is paired yet, so the menu offers Pair a phone: two clicks from Home to a code.
  await button("Menu").click();
  await page.getByRole("dialog", { name: "Botkins" }).getByRole("button", { name: "Pair a phone" }).click();
  await dialog.getByRole("img", { name: "Pairing QR code" }).waitFor();
  await dialog.getByRole("switch", { name: "Let a phone connect" }).click();
  await expect(dialog.getByRole("img", { name: "Pairing QR code" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.locator(".face-home").waitFor();
  await button("Menu").click();
  await page.getByRole("dialog", { name: "Botkins" }).getByRole("button", { name: "Settings" }).click();
  const sections = [
    "Overview",
    "Models & thinking",
    "Model providers",
    "Botkins Router",
    "Usage",
    "Appearance",
    "Chat",
    "Personalities",
    "Voice",
    "Notifications",
    "Team & people",
    "Apps & skills",
    "Permissions",
    "Devices",
    "Advanced",
  ];
  const tabs = dialog.getByRole("tablist", { name: "Settings" });
  await expect(tabs.getByRole("tab")).toHaveCount(sections.length);
  await expect(tabs.getByRole("tab", { name: "Overview" })).toBeFocused();
  for (const name of sections) {
    await tabs.getByRole("tab", { name, exact: true }).click();
    await expect(tabs.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
    await dialog.getByRole("heading", { name: name === "Overview" ? "Team settings" : name, exact: true, level: 2 }).first().waitFor();
    if (name === "Model providers") await dialog.getByRole("button", { name: /^GitHub Copilot/ }).waitFor();
  }
  await dialog.getByRole("button", { name: /^About/ }).click();
  const { version } = await page.evaluate(() => window.botkins.appInfo());
  await dialog.getByText("Version " + version, { exact: true }).waitFor();
  // A check for updates that GitHub refuses says why in the app's own words, without the words the
  // window's bridge puts in front of an error ("Error invoking remote method …").
  await app.evaluate(() => {
    const real = globalThis.fetch;
    globalThis.__realFetch = real;
    globalThis.fetch = async (url, options) => (/^https:\/\/(api\.)?github\.com\//.test(String(url?.url ?? url)) ? new Response("{}", { status: 503 }) : real(url, options));
  });
  await dialog.locator("button", { hasText: "Check for updates" }).click();
  const refused = dialog.locator(".set-row", { hasText: "Updates" }).locator("small");
  // The row says "Botkins checks GitHub Releases automatically." until the check has an answer.
  await expect(refused).not.toHaveText(/automatically|Checking/, { timeout: 30000 });
  await expect(refused).toContainText("GitHub");
  assert.ok(!/Error invoking|^Error:/.test(await refused.textContent()), "the reason is said plainly: " + (await refused.textContent()));
  await app.evaluate(() => void (globalThis.fetch = globalThis.__realFetch));
  // Arrow keys move through the menu and wrap.
  await tabs.getByRole("tab", { name: "Usage", exact: true }).click();
  await page.keyboard.press("ArrowDown");
  await expect(tabs.getByRole("tab", { name: "Appearance", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(tabs.getByRole("tab", { name: "Appearance", exact: true })).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await expect(tabs.getByRole("tab", { name: "Advanced", exact: true })).toHaveAttribute("aria-selected", "true");
  // A switch row works and persists.
  await tabs.getByRole("tab", { name: "Voice", exact: true }).click();
  await dialog.getByRole("switch", { name: "Read replies aloud" }).check();
  await expect.poll(async () => (await page.evaluate(() => window.botkins.snapshot())).settings.readAloud).toBe(true);
  await dialog.getByRole("switch", { name: "Read replies aloud" }).uncheck();
  if (shots)
    for (const [w, h, suffix] of [
      [1190, 830, ""],
      [760, 560, "-min"],
    ]) {
      await size(w, h);
      for (const name of sections) {
        await tabs.getByRole("tab", { name, exact: true }).click();
        await shoot("settings-" + name.toLowerCase().replace(/[^a-z]+/g, "-") + suffix);
      }
    }
  await size(1190, 830);
  // Pairing a phone is one button, with phone access still off: it comes on and the code shows.
  await dialog.getByRole("tab", { name: "Devices", exact: true }).click();
  await dialog.getByRole("button", { name: /^Phone\b/ }).click();
  await expect(dialog.getByRole("switch", { name: "Let a phone connect" })).not.toBeChecked();
  await dialog.getByRole("button", { name: "Pair a phone", exact: true }).click();
  await dialog.getByRole("img", { name: "Pairing QR code" }).waitFor();
  await expect(dialog.getByRole("switch", { name: "Let a phone connect" })).toBeChecked();
  await shoot("welcome-pair-phone");
  await dialog.getByRole("switch", { name: "Let a phone connect" }).click();
  await expect(dialog.getByRole("img", { name: "Pairing QR code" })).toHaveCount(0);
  // Old tab names still land in the right place: Bot settings now opens the bot's own page.
  await button("Close dialog").click();
  await expect(dialog).toHaveCount(0);
  // The rest works from Main and the side column: the window opens there once the person picks
  // the Inbox start screen.
  await page.evaluate(() => localStorage.setItem("botkins.startScreen.v1", "inbox"));
  await page.reload();
  await goHome(page);
  // The computer menu opens the selected computer's Model providers.
  await page.getByRole("button", { name: /^Computer: / }).click();
  await page.getByRole("menuitem", { name: /^Models/ }).click();
  await expect(tabs.getByRole("tab", { name: "Model providers", exact: true })).toHaveAttribute("aria-selected", "true");
  // Signing out asks first and says what else it signs out; Cancel keeps the sign-in.
  await dialog.getByRole("button", { name: /^GitHub Copilot/ }).click();
  await dialog.getByRole("button", { name: "Sign out of GitHub Copilot…", exact: true }).click();
  const question = page.getByRole("dialog", { name: "Sign out of GitHub Copilot?" });
  await expect(question).toContainText("Copilot CLI may also sign out if it shares this account.");
  await question.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(question).toHaveCount(0);
  await expect(dialog).toBeVisible();
  // Claude, added on the welcome, has a card; Remove asks, then it waits under Add a provider with focus on Add.
  await dialog.getByRole("button", { name: "Back to Model providers" }).click();
  await dialog.getByRole("button", { name: /^Claude/ }).click();
  const claudeCard = dialog.locator("[data-provider-card=claude]");
  await claudeCard.getByRole("button", { name: "Sign in to Claude", exact: true }).waitFor();
  await claudeCard.getByRole("button", { name: "Remove Claude from Botkins", exact: true }).click();
  await page.getByRole("dialog", { name: "Remove Claude from Botkins?" }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(claudeCard).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Add Claude", exact: true })).toBeFocused();
  // Adding it back brings the card back, with focus on its Sign in.
  await dialog.getByRole("button", { name: "Add Claude", exact: true }).click();
  await expect(claudeCard.getByRole("button", { name: "Sign in to Claude", exact: true })).toBeFocused();
  // The last provider can't be removed; the main process says why.
  await dialog.getByRole("button", { name: "Back to Model providers" }).click();
  await dialog.getByRole("button", { name: /^GitHub Copilot/ }).click();
  await dialog.locator("[data-provider-card=copilot]").getByRole("button", { name: "Remove GitHub Copilot from Botkins", exact: true }).click();
  await page.getByRole("dialog", { name: "Remove GitHub Copilot from Botkins?" }).getByRole("button", { name: "Remove", exact: true }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Keep at least one model provider on." })).toBeVisible();
  await dialog.getByRole("button", { name: "Back to Model providers" }).focus();
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("button", { name: /^GitHub Copilot/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // 5. Create a bot: name, role and instructions up front; the Botkin opens Bot Studio.
  await page.getByRole("button", { name: "Add a bot", exact: true }).first().click();
  const sheet = page.getByRole("dialog", { name: "New bot" });
  await sheet.getByLabel("Name", { exact: true }).fill("Juniper");
  await sheet.getByLabel("Role", { exact: true }).fill("Garden planner");
  await sheet.getByLabel("Instructions", { exact: true }).fill("Plan plantings by season and keep lists short.");
  await sheet.getByRole("button", { name: "Customize", exact: true }).waitFor();
  await shoot("create-bot");
  await stubTemplate(app);
  await sheet.getByRole("button", { name: /^Start from/ }).click();
  await page.getByRole("button", { name: "Templates", exact: true }).click();
  await page.getByRole("group", { name: "Marketplace templates" }).waitFor();
  await shoot("create-bot-templates");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("group", { name: "Marketplace templates" })).toHaveCount(0);
  await expect(sheet).toBeVisible();

  const studio = page.getByRole("dialog", { name: "Bot Studio" });
  const characters = studio.getByRole("radiogroup", { name: "Character" });
  const checked = () => characters.getByRole("radio", { checked: true }).textContent();
  await sheet.getByRole("button", { name: "Open Bot Studio", exact: true }).click();
  await studio.waitFor();
  const initial = await checked();
  // Cancel discards the change.
  const other = initial === "Skiff" ? "Muse" : "Skiff";
  await characters.getByRole("radio", { name: other, exact: true }).click();
  await expect.poll(checked).not.toBe(initial);
  await studio.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(studio).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Open Bot Studio", exact: true }).click();
  await expect.poll(checked).toBe(initial);
  // Escape closes only the studio.
  await page.keyboard.press("Escape");
  await expect(studio).toHaveCount(0);
  await expect(sheet).toBeVisible();
  // Save returns the look to the form.
  await sheet.getByRole("button", { name: "Open Bot Studio", exact: true }).click();
  await characters.getByRole("radio", { name: other, exact: true }).click();
  await studio.getByRole("radiogroup", { name: "Palette" }).getByRole("radio", { name: "Tidepool", exact: true }).click();
  await shoot("bot-studio");
  await size(760, 560);
  await shoot("bot-studio-min");
  await size(1190, 830);
  await studio.getByRole("button", { name: "Save", exact: true }).click();
  await expect(studio).toHaveCount(0);
  await sheet.getByRole("button", { name: "Create bot", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect
    .poll(async () => (await page.evaluate(() => window.botkins.snapshot())).bots.find((b) => b.name === "Juniper")?.look)
    .toEqual({ head: other.toLowerCase(), palette: "tidepool" });
  const t = await stubbed();
  assert.equal(t.signOuts, 0);
  assert.deepEqual(errors, []);
  console.log(
    "Welcome: ChatGPT, Claude and GitHub Copilot as three equal choices (none connected, a failed sign-in for each, waiting and cancel, a tool not installed, one switched off, one connected, More providers, all connected), Get started, second launch; Settings sections and keys; Model providers sign-out question, remove, add back and last provider kept; Create a bot with Bot Studio Save and Cancel passed.",
  );
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
