// Settings that end something ask first, in the app's own dialog, and Cancel leaves everything as it was:
// GitHub's Disconnect, a channel's Remove and the built-in browser's Clear. Also what a settled page shows:
// AI sharing as one row with its full words behind it, and a channel's everyday settings before More.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("ending a connection asks first, and Cancel changes nothing", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css'; import './settings.css';
        import GithubSettings from './GithubSettings';
        import ChannelsSettings from './ChannelsSettings';
        import DeviceAccessSettings from './DeviceAccess';
        import { NativeBrowserSection } from './AccessSettings';
        const root = createRoot(document.getElementById('app'));
        const pages = { github: GithubSettings, channels: ChannelsSettings, device: DeviceAccessSettings, browser: () => <NativeBrowserSection enabled /> };
        window.show = (page, state) => { const Page = pages[page]; root.render(<Page key={page + JSON.stringify(state?.settings)} state={state} />); };`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    // Avatars come from Vite's kit (virtual:botkins-kit); these pages draw none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 760, height: 900 } });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  await page.evaluate(() => {
    const channel = { id: "ch1", kind: "slack", label: "Team Slack", botId: "pip", botName: "Pip", transport: "socket", paused: false, status: { state: "auth_error", detail: "The token was revoked." },
      policy: { dm: "pairing", allowlist: ["ann"], ownerAccounts: [{ account: "U0OLD" }], groups: { enabled: false, mode: "mention", channels: [] }, limits: { dailyTurnCap: 100 }, toolProfile: "restricted" } };
    const github = { appSlug: "a", mentionHandle: "@botkins-agent", relayConnected: true, eventsOn: true, installations: [{ installationId: 7, accountLogin: "acme", accountType: "Organization", installerLogin: "ann", repositorySelection: "all", repos: [], suspended: false, updatedAt: 1 }], repos: [], lastDelivery: null, manageAppUrl: "https://github.com" };
    window.calls = [];
    const answers = {
      githubAgentStatus: async () => github, githubAgentRefresh: async () => github, githubAgentUnbind: async () => github, channelsList: async () => [channel], channelPairList: async () => [], channelLogs: async () => [{ time: 1798320000000, connectionId: "ch1", kind: "slack", senderId: "U7", decision: "denied", reason: "not_allowlisted" }], channelRemoteBots: async () => [],
      nativeBrowserStatus: async () => ({ available: true, running: false, tabs: 0, visible: false, persistent: true }), computerAccess: async () => [],
    };
    window.botkins = new Proxy({}, { get: (_t, name) => typeof name !== "string" ? undefined : async (...args) => { window.calls.push([name, ...args]); return answers[name] ? answers[name](...args) : null; } });
    window.state = { bots: [{ id: "pip", name: "Pip" }], chats: [], channels: [channel], settings: {} };
  });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
  const called = (name) => page.evaluate((name) => window.calls.filter(([n]) => n === name).length, name);
  const show = (name, settings = {}) => page.evaluate(({ name, settings }) => window.show(name, { ...window.state, settings }), { name, settings });
  /** Presses `press`, reads the question, cancels, and only then agrees. */
  async function asks(press, title, says, agree, method) {
    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await press();
    assert.match(await dialog.innerText(), says);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(await called(method), 0, title + " Cancel does nothing");
    await press();
    await dialog.getByRole("button", { name: agree, exact: true }).click();
    await page.waitForFunction((name) => window.calls.some(([n]) => n === name), method);
  }

  await show("github");
  await asks(() => page.getByRole("button", { name: "Disconnect" }).click(), "Disconnect acme?", /stop reaching this computer/, "Disconnect", "githubAgentUnbind");

  await show("browser");
  await asks(() => page.getByRole("button", { name: "Clear browser data…" }).click(), "Clear built-in browser data?", /signs you out of sites/, "Clear data", "clearNativeBrowserProfile");

  // A channel: why it stopped is in sight, everyday settings come first, the rest is folded.
  await show("channels");
  // Activity says which service, who and when, in the host's own fields.
  await page.getByRole("button", { name: /^Activity/ }).click();
  const entry = await page.getByText("denied (not_allowlisted) · Slack").locator("xpath=ancestor::*[contains(., 'U7')][1]").innerText();
  assert.match(entry, /U7 · .*2026/);
  assert.doesNotMatch(entry, /undefined|Invalid/);
  await page.getByRole("button", { name: "Channels", exact: true }).click();
  await page.getByRole("button", { name: /Team Slack/ }).click();
  await page.getByText("The token was revoked.").waitFor();
  await page.getByLabel("Direct messages", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Daily limit", { exact: true }).isVisible(), false);
  // Your account: taking one away asks first; one is added by typing it, or with one tap from the allowlist.
  const saved = () => page.evaluate(() => window.calls.filter(([n]) => n === "channelSetPolicy").map(([, , patch]) => patch.ownerAccounts));
  await page.getByText("Messages from you follow your approval setting. Restricted tools stay off.").waitFor();
  await asks(() => page.getByRole("button", { name: "Remove U0OLD" }).click(), "Remove U0OLD?", /treated like anyone's/, "Remove", "channelSetPolicy");
  await page.getByRole("button", { name: "ann", exact: true }).click();
  await page.waitForFunction(() => window.calls.filter(([n]) => n === "channelSetPolicy").length === 2);
  await page.getByLabel("Your account", { exact: true }).fill(" U012AB3CD ");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.waitForFunction(() => window.calls.filter(([n]) => n === "channelSetPolicy").length === 3);
  assert.deepEqual(await saved(), [[], [{ account: "U0OLD" }, { account: "ann" }], [{ account: "U0OLD" }, { account: "U012AB3CD" }]]);
  await page.locator("details.set-more > summary").click();
  assert.equal(await page.getByLabel("Daily limit", { exact: true }).isVisible(), true);
  // Off a webhook, its check is folded with the rest. What is typed goes to the computer's vault, and nothing is asked.
  await page.getByText("Adding it makes the webhook check who posts.").waitFor();
  await page.getByLabel("Signing secret", { exact: true }).fill(" abc123 ");
  await page.locator(".set-row", { has: page.getByLabel("Signing secret", { exact: true }) }).getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => window.calls.some(([n]) => n === "channelUpdate"));
  assert.deepEqual(await page.evaluate(() => window.calls.find(([n]) => n === "channelUpdate").slice(1)), ["ch1", { secrets: { signingSecret: "abc123" } }]);
  assert.equal(await page.getByLabel("Signing secret", { exact: true }).inputValue(), "");
  await asks(() => page.getByRole("button", { name: "Remove channel…" }).click(), "Remove Team Slack?", /deletes its tokens from the vault/, "Remove channel", "channelRemove");

  // On iMessage a number typed with spaces is the one on the allowlist, so that person isn't offered again.
  await page.evaluate(() => {
    const channel = window.state.channels[0];
    Object.assign(channel, { label: "Home iMessage", kind: "imessage", policy: { ...channel.policy,
      allowlist: [{ senderId: "+18165550100", display: "Ada" }, { senderId: "+18165550142", display: "Bo" }], ownerAccounts: [{ account: "+1 816 555 0100" }] } });
    window.show("channels", { ...window.state, settings: { again: true } });
  });
  await page.getByRole("button", { name: /Home iMessage/ }).click();
  await page.getByRole("button", { name: "Bo · +18165550142" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Ada · +18165550100" }).count(), 0);

  // AI sharing: the answer in one row, the whole choice behind it, and today's answer filled in.
  await show("device", { aiSharing: "deny" });
  const row = page.getByRole("button", { name: /AI sharing/ });
  assert.match(await row.innerText(), /can't answer[\s\S]*Off/);
  await row.click();
  const sheet = page.getByRole("dialog", { name: "AI sharing" });
  assert.match(await sheet.innerText(), /AI providers you choose can receive[\s\S]*Privacy policy/);
  assert.match(await sheet.getByRole("button", { name: "Don’t allow" }).getAttribute("class"), /filled/);
  assert.doesNotMatch(await sheet.getByRole("button", { name: "Allow", exact: true }).getAttribute("class"), /filled/);
  await sheet.getByRole("button", { name: "Allow", exact: true }).click();
  await sheet.waitFor({ state: "detached" });
  assert.deepEqual(await page.evaluate(() => window.calls.filter(([n]) => n === "setPreferences").map(([, patch]) => patch)), [{ aiSharing: "allow" }]);
  // Not asked yet: the full words are on the page itself.
  await show("device");
  await page.getByText("Change it any time in Settings › Device access.", { exact: false }).waitFor();
  assert.deepEqual(errors, []);
});
