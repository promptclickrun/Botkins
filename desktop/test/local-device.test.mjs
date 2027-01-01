// The real connected-window entry and Settings > Computers. No Electron, network or native permissions.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("device sharing keeps local enrollment, system permissions and each bot’s tools separate", async t => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import {createRoot} from "react-dom/client";
        import "./style.css"; import "./shell.css"; import "./integrations.css";
        import LocalDevice from "./LocalDevice";
        import FleetSettings from "./FleetSettings";
        import TeamSettings from "./TeamSettings";
        import MacTools from "./MacTools";
        const root = createRoot(document.getElementById("app"));
        window.apps = () => root.render(<MacTools state={{...window.state}} background />);
        window.teamSettings = () => root.render(<TeamSettings state={{...window.state}} initialView="members" />);
        window.show = (settings = false) => root.render(settings
          ? <FleetSettings state={{...window.state}} openPage={() => {}} />
          : <LocalDevice state={{...window.state}} openProfile={() => { window.profileOpened = true; }} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out",
    loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    plugins: [{
      name: "no-avatars",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, args => ({ path: args.path, namespace: "fixture" }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: "export const useAvatarAnimations = () => false, botkinArt = () => null, BotAvatar = () => null, botActivity = () => 'idle', chatActivity = () => 'idle';",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 830 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.abort());
  await page.setContent('<div class="shell"><main id="app"></main></div>');
  await page.evaluate(() => {
    const host = { id: "r", name: "Studio", state: "online", capabilities: ["device-enrollment-v1", "desktop-calendar-create-v1"] };
    window.state = { settings: {}, bots: [{ id: "pip", name: "Pip" }, { id: "nova", name: "Nova" }, { id: "disabled", name: "Mo", teamwork: false }, { id: "hidden", name: "Tin", hidden: true }, { id: "member", name: "Tim", createdBy: "m" }], chats: [], remote: { using: host, selection: 4, hosts: [host], localName: "Desk" } };
    window.calls = [];
    window.permissions = { screenRecording: "ask", accessibility: "denied", fullDisk: "ask" };
    window.device = { revision: 0, thisMac: true, allowed: true, enrolled: false, member: false, available: ["screen", "input", "notify", "calendarCreate"], calendarAccess: "ask", eligibleBots: ["pip", "nova"], grants: [] };
    window.botkins = {
      teamJoins: async () => [], fleetStatus: async () => ({ hosts: [], updates: {}, errors: {} }),
      appInfo: async () => ({ platform: "darwin" }),
      computerAccess: async scope => Object.entries(window.permissions).filter(([id]) => scope === "screen" && id !== "fullDisk").map(([id, state]) => ({ id, state })),
      requestComputerAccess: async (id, scope) => { window.calls.push([id, scope]); return window.botkins.computerAccess(scope); },
      setPreferences: async patch => {
        window.calls.push(patch);
        Object.assign(window.state.settings, patch);
        if (patch.aiSharing === "allow") Object.assign(window.device, window.device.member ? { nextStep: null, reason: null } : { nextStep: "phone", reason: "Phone access is off." });
      },
      localDevice: async arg => {
        const d = window.device;
        if (arg.op !== "status") { window.calls.push(arg); d.revision++; }
        if (arg.op === "enroll") {
          d.enrolled = true;
          if (d.member) Object.assign(d, { nextStep: "aiSharing", reason: "Review AI sharing." });
        }
        if (arg.op === "enablePhone") Object.assign(d, { nextStep: "relay", reason: "No direct route." });
        if (arg.op === "enableRelay") Object.assign(d, { nextStep: null, reason: null, routeReady: true });
        if (arg.op === "status" && arg.checkRoute) window.checked = true;
        if (arg.op === "requestCalendar") d.calendarAccess = "denied";
        if (arg.op === "share") {
          d.grants = d.grants.filter(g => g.botId !== arg.botId);
          if (arg.scopes.length) d.grants.push({ botId: arg.botId, scopes: arg.scopes });
          if (!d.grants.length) d.paused = false;
        }
        if (arg.op === "pause" || arg.op === "resume") d.paused = arg.op === "pause";
        if (arg.op === "disconnect") Object.assign(d, { grants: [], paused: false, enrolled: false });
        return { ...d, sharing: !d.paused && d.grants.length > 0 };
      },
    };
  });
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith(".js")).text });
  const button = (name, parent = page) => parent.getByRole("button", { name, exact: true });
  const sheet = page.getByRole("dialog", { name: "This computer" });
  const calls = () => page.evaluate(() => window.calls.splice(0));
  const binding = { hostId: "r", selection: 4 };
  await page.evaluate(() => window.show());
  await button("Set up").click();
  assert.deepEqual(await calls(), []);
  await button("Enroll").click();
  const screen = button("Share Screen images");
  await screen.waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "enroll" }]);
  assert.ok(await button("Share Notifications").isDisabled());
  const picker = sheet.getByRole("combobox");
  assert.deepEqual(await sheet.getByRole("option").allTextContents(), ["Choose a bot", "Pip", "Nova"]);
  await picker.selectOption("pip");
  assert.ok(await screen.isDisabled());
  await sheet.getByText("No access to email or updates about new or changed mail.").waitFor();
  await sheet.getByText("No access to conversations, sending or new-message alerts.").waitFor();
  assert.equal(await sheet.getByRole("button", { name: /Share (iMessage|Messages|Mail)|Full Disk Access/ }).count(), 0);
  await button("Allow Screen Recording").click();
  assert.deepEqual(await calls(), [["screenRecording", "screen"]]);
  assert.ok(await screen.isDisabled(), "requesting a permission does not grant it");
  await page.evaluate(() => { window.permissions.screenRecording = "granted"; window.dispatchEvent(new Event("focus")); });
  await screen.click();
  await button("Stop sharing Screen images").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 1, botId: "pip", scopes: ["screen"] }]);
  assert.ok(await button("Share Mouse and keyboard").isDisabled());
  await button("Stop sharing Screen images").click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await button("Close").click();
  await page.getByText("Sharing with Pip on Studio.").waitFor();
  await button("Pause").click();
  await page.getByText("Sharing paused.").waitFor();
  await button("Manage").click();
  await button("Resume").click();
  await button("Share Notifications").click();
  await button("Stop sharing Notifications").waitFor();
  assert.deepEqual(await calls(), [
    { ...binding, op: "pause" }, { ...binding, op: "resume", revision: 3 },
    { ...binding, op: "share", revision: 4, botId: "pip", scopes: ["screen", "notify"] },
  ]);
  // Selecting a second bot does not copy or revoke the first bot’s tools.
  await picker.selectOption("nova");
  await screen.waitFor();
  assert.ok(await button("Share Calendar").isDisabled());
  assert.deepEqual(await calls(), []);
  await button("Allow adding events").click();
  await button("Open Calendar settings").waitFor();
  assert.ok(await button("Share Calendar").isDisabled());
  assert.deepEqual(await calls(), [{ ...binding, op: "requestCalendar", revision: 5, confirmed: true }]);
  await page.evaluate(() => { window.device.calendarAccess = "granted"; window.dispatchEvent(new Event("focus")); });
  await sheet.getByText("Adding events · Allowed").waitFor();
  assert.deepEqual(await calls(), []);
  await button("Share Calendar").click();
  await sheet.getByText("Sharing with 2 bots on Studio.").waitFor();
  await sheet.getByText("Screen images · Notifications").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 6, botId: "nova", scopes: ["calendarCreate"] }]);
  // A tray pause reaches an already focused window. Narrow the grant while it stays paused.
  await page.evaluate(() => {
    window.device.paused = true;
    window.device.revision++;
    window.dispatchEvent(new Event("botkins-local-device-changed"));
  });
  await button("Resume").waitFor();
  await picker.selectOption("pip");
  assert.ok(await button("Share Calendar").isDisabled());
  await button("Stop sharing Notifications").click();
  await button("Stop sharing").click();
  await button("Share Notifications").waitFor();
  assert.ok(await button("Share Notifications").isDisabled());
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 8, botId: "pip", scopes: ["screen"] }]);
  // Revoke just Pip from the paused list while editing Nova. Cancelling preserves both.
  await picker.selectOption("nova");
  await button("Revoke access for Pip").click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await button("Revoke access for Pip").click();
  await button("Revoke access").click();
  await button("Revoke access for Pip").waitFor({ state: "detached" });
  await button("Revoke access for Nova").waitFor();
  await button("Stop sharing Calendar").waitFor();
  await button("Resume").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 9, botId: "pip", scopes: [] }]);
  await button("Disconnect").click();
  await button("Disconnect", page.getByRole("dialog", { name: "Disconnect this device?" })).click();
  await button("Enroll").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "disconnect" }]);

  // With a registered Mac, guide local settings one decision at a time. No tool is implicit.
  await page.evaluate(() => {
    window.checked = false;
    window.state.settings.aiSharing = "deny";
    Object.assign(window.device, { enrolled: true, nextStep: "aiSharing", reason: "Review AI sharing." });
    window.dispatchEvent(new Event("focus"));
  });
  await button("Review AI sharing").click();
  assert.ok(await page.evaluate(() => window.checked));
  assert.deepEqual(await calls(), []);
  await button("Allow", sheet).click();
  await button("Turn on Phone access").click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), [{ aiSharing: "allow" }]);
  await button("Turn on Phone access").click();
  await button("Turn on Phone access", page.getByRole("dialog", { name: "Turn on Phone access here?" })).click();
  await sheet.getByText("No direct route.").waitFor();
  // The Calendar path only needs the existing signed-in desktop connection.
  await picker.selectOption("pip");
  assert.ok(await button("Share Calendar").isEnabled());
  assert.ok(await button("Share Notifications").isDisabled());
  await button("Use away from home").click();
  await button("Enable relay").click();
  await sheet.getByText("The host can reach this computer.").waitFor();
  await sheet.getByText("Enrolled with Studio. Nothing shared.").waitFor();
  assert.ok(await picker.isEnabled());
  assert.deepEqual(await calls(), [
    { ...binding, op: "enablePhone", revision: 11, confirmed: true },
    { ...binding, op: "enableRelay", revision: 12, confirmed: true },
  ]);
  await page.evaluate(() => {
    Object.assign(window.device, { nextStep: "profile", reason: "Check profile.", routeReady: false });
    window.dispatchEvent(new Event("focus"));
  });
  await button("Open Profile").click();
  assert.ok(await page.evaluate(() => window.profileOpened));

  // Changing the selected computer closes the old dialog. A team grant never offers owner tools.
  await page.evaluate(() => {
    Object.assign(window.device, { member: true, enrolled: false, nextStep: null, reason: null, eligibleBots: ["member"], available: ["calendarCreate"] });
    window.state.settings.aiSharing = "deny";
    window.state.remote.using = { ...window.state.remote.using, id: "team", member: true };
    window.state.remote.selection = 5;
    window.state.team = { me: { memberId: "m" } };
    window.show(true);
  });
  await sheet.waitFor({ state: "detached" });
  await page.getByText("Ask the owner to allow device enrollment.").waitFor();
  await page.evaluate(() => { window.state.team.me.canEnrollDevices = true; window.show(true); });
  await button("Set up").click();
  await button("Enroll").click();
  await button("Disconnect").waitFor();
  assert.equal(await screen.count(), 0);
  assert.equal(await button("Turn on Phone access").count(), 0);
  assert.deepEqual(await sheet.getByRole("option").allTextContents(), ["Choose a bot", "Tim"]);
  assert.ok(await button("Share Calendar").isDisabled());
  await button("Review AI sharing").click();
  await button("Allow", sheet).click();
  await picker.selectOption("member");
  await button("Share Calendar").click();
  await button("Revoke access for Tim").waitFor();
  assert.deepEqual(await calls(), [
    { hostId: "team", selection: 5, op: "enroll" },
    { aiSharing: "allow" },
    { hostId: "team", selection: 5, op: "share", revision: 14, botId: "member", scopes: ["calendarCreate"] },
  ]);
  // When the owner revokes enrollment, discard the open sheet and local choices.
  await page.evaluate(() => {
    window.state.team.me.canEnrollDevices = false;
    Object.assign(window.device, { allowed: false, enrolled: false, grants: [], eligibleBots: [] });
    window.show(true);
  });
  await sheet.waitFor({ state: "detached" });
  await page.getByText("Ask the owner to allow device enrollment.").waitFor();
  // The owner must confirm each change against the selected host, even for an Admin.
  await page.evaluate(() => {
    window.state.remote.using = { ...window.state.remote.using, member: false };
    window.state.team = {
      name: "Studio", requests: [], groups: [{ id: "g", name: "Everyone", roleId: "admin" }],
      roles: [{ id: "admin", name: "Admin", perms: {}, bots: "all" }],
      members: [{ id: "m", name: "Sam", groupId: "g", joinedAt: 1 }],
    };
    window.botkins["link.team.setDeviceEnrollment"] = async (...args) => {
      window.calls.push(args);
      const team = window.state.team;
      return { ...team, members: [{ ...team.members[0], canEnrollDevices: args[1] }] };
    };
    window.teamSettings();
  });
  const enrollment = page.getByRole("switch", { name: "Sam · May enroll own computers" });
  await enrollment.click();
  await page.getByText(/They approve each addition/).waitFor();
  await button("Allow").click();
  assert.deepEqual(await calls(), [["m", true, "team"]]);
  await enrollment.click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await enrollment.click();
  await button("Revoke").click();
  assert.deepEqual(await calls(), [["m", false, "team"]]);
  // On this Mac is a separate, local-only control. No automatic permission checks.
  await page.evaluate(() => {
    window.state.macTools = { available: true };
    window.state.settings.macTools = { mail: "off", imessage: "off" };
    window.state.settings.backgroundSync = { mac: {} };
    const status = () => ({
      levels: window.state.settings.macTools, imsg: { found: false, install: { command: "example" } },
      permissions: { mailAutomation: false, fullDisk: false, messagesAutomation: false },
    });
    window.botkins.macToolsStatus = async () => {
      window.calls.push("check");
      return status();
    };
    window.botkins.setMacTool = async (tool, level) => {
      window.calls.push([tool, level]);
      window.state.settings.macTools[tool] = level;
      window.apps();
      return status();
    };
    window.botkins.setBackgroundSync = async (kind, id, grant) => {
      window.calls.push([kind, id, grant]);
      window.state.settings.backgroundSync.mac[id] = grant;
      window.apps();
    };
    window.apps();
  });
  await enrollment.waitFor({ state: "detached" });
  assert.equal(await page.getByText("Read only", { exact: true }).count(), 0);
  await page.evaluate(() => { delete window.state.remote; window.apps(); });
  const read = page.getByText("Read only", { exact: true }).first();
  await read.click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await read.click();
  await button("Allow read only").click();
  const background = page.getByRole("switch", { name: "Mail background reads" });
  await background.waitFor();
  assert.deepEqual(await calls(), [["mail", "read"]]);
  assert.equal(await background.isChecked(), false);
  await button("Grant Mail automation").waitFor();
  await background.click();
  await button("Allow background reads").click();
  assert.deepEqual(await calls(), [["mac", "mail", "allow"]]);
  await background.click();
  await button("Stop background reads").click();
  assert.deepEqual(await calls(), [["mac", "mail", "deny"]]);
  await page.getByText("Off", { exact: true }).first().click();
  await button("Turn off").click();
  await background.waitFor({ state: "detached" });
  assert.deepEqual(await calls(), [["mail", "off"]]);
  await page.locator('[aria-label="Messages"]').getByText("Read and interact", { exact: true }).first().click();
  await button("Allow interaction").click();
  await button("Grant Full Disk Access").waitFor();
  await button("Grant Messages automation").waitFor();
  await page.getByText("iMessage needs imsg").waitFor();
  assert.equal(await page.getByRole("switch", { name: "Messages background reads" }).isChecked(), false);
  assert.deepEqual(await calls(), [["imessage", "interact"]]);
  assert.deepEqual(errors, []);
});
