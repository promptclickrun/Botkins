// The real connected-window entry and Settings > Computers. No Electron, network or native permissions.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("desktop enrollment separates Calendar requests, local app consent and team access", async t => {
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
          : <LocalDevice state={{...window.state}} />);`,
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
    window.device = { revision: 0, thisMac: true, allowed: true, enrolled: false, member: false, available: ["calendarCreate"], calendarAccess: "ask", eligibleBots: ["pip", "nova"], grants: [] };
    window.botkins = {
      teamJoins: async () => [], fleetStatus: async () => ({ hosts: [], updates: {}, errors: {} }),
      computerAccess: async () => { window.calls.push("unexpected computer permission check"); return []; },
      setPreferences: async patch => {
        window.calls.push(patch);
        Object.assign(window.state.settings, patch);
        if (patch.aiSharing === "allow") Object.assign(window.device, { nextStep: null, reason: null });
      },
      localDevice: async arg => {
        const d = window.device;
        if (arg.op !== "status") { window.calls.push(arg); d.revision++; }
        if (arg.op === "enroll") {
          d.enrolled = true;
          if (d.member) Object.assign(d, { nextStep: "aiSharing", reason: "Review AI sharing." });
        }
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
  const allow = button("Allow requests");
  await allow.waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "enroll" }]);
  const picker = sheet.getByRole("combobox");
  assert.deepEqual(await sheet.getByRole("option").allTextContents(), ["Choose a bot", "Pip", "Nova"]);
  await picker.selectOption("pip");
  assert.ok(await allow.isDisabled());
  await sheet.getByText("No access to email or updates about new or changed mail.").waitFor();
  await sheet.getByText("No access to conversations, sending or new-message alerts.").waitFor();
  assert.equal(await sheet.getByRole("button", { name: /Share |Full Disk Access|Screen|Phone access|Notifications|Mouse|Relay/i }).count(), 0);
  await button("Allow adding events").click();
  await button("Open Calendar settings").waitFor();
  assert.ok(await allow.isDisabled());
  assert.deepEqual(await calls(), [{ ...binding, op: "requestCalendar", revision: 1, confirmed: true }]);
  await page.evaluate(() => { window.device.calendarAccess = "granted"; window.dispatchEvent(new Event("focus")); });
  await sheet.getByText("Adding events · Allowed").waitFor();
  assert.deepEqual(await calls(), []);
  await allow.click();
  await button("Revoke access for Pip").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 2, botId: "pip", scopes: ["calendarCreate"] }]);
  await button("Close").click();
  await page.getByText("Calendar requests from Pip on Studio.").waitFor();
  await button("Pause").click();
  await page.getByText("Calendar requests paused.").waitFor();
  await button("Manage").click();
  await button("Resume").click();
  await button("Already allowed").waitFor();
  assert.deepEqual(await calls(), [
    { ...binding, op: "pause" }, { ...binding, op: "resume", revision: 4 },
  ]);
  // Choosing a second bot grants nothing. Each approved bot stays listed.
  await picker.selectOption("nova");
  assert.deepEqual(await calls(), []);
  await allow.click();
  await sheet.getByText("Calendar requests from 2 bots on Studio.").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 5, botId: "nova", scopes: ["calendarCreate"] }]);
  // A tray pause reaches an already focused window. Revoking one bot leaves the other paused.
  await page.evaluate(() => {
    window.device.paused = true;
    window.device.revision++;
    window.dispatchEvent(new Event("botkins-local-device-changed"));
  });
  await button("Resume").waitFor();
  await button("Revoke access for Pip").click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await button("Revoke access for Pip").click();
  await button("Revoke access").click();
  await button("Revoke access for Pip").waitFor({ state: "detached" });
  await button("Revoke access for Nova").waitFor();
  await button("Resume").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "share", revision: 7, botId: "pip", scopes: [] }]);
  await button("Disconnect").click();
  await button("Disconnect", page.getByRole("dialog", { name: "Disconnect this device?" })).click();
  await button("Enroll").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "disconnect" }]);

  // A computer without native Calendar support can register only.
  await page.evaluate(() => {
    Object.assign(window.device, { enrolled: true, available: [], thisMac: false, calendarAccess: "unavailable" });
    window.dispatchEvent(new Event("focus"));
  });
  await sheet.getByText("Adding events requires Calendar support on macOS 14 or later.").waitFor();
  assert.equal(await picker.count(), 0);
  assert.equal(await allow.count(), 0);
  assert.deepEqual(await calls(), []);

  // Changing the selected computer closes the old dialog. A team grant never offers owner tools.
  await page.evaluate(() => {
    Object.assign(window.device, { member: true, enrolled: false, thisMac: true, calendarAccess: "granted", nextStep: null, reason: null, eligibleBots: ["member"], available: ["calendarCreate"] });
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
  assert.equal(await button("Share Screen images").count(), 0);
  assert.equal(await button("Turn on Phone access").count(), 0);
  assert.deepEqual(await sheet.getByRole("option").allTextContents(), ["Choose a bot", "Tim"]);
  assert.ok(await allow.isDisabled());
  await button("Review AI sharing").click();
  await button("Allow", sheet).click();
  await picker.selectOption("member");
  await allow.click();
  await button("Revoke access for Tim").waitFor();
  assert.deepEqual(await calls(), [
    { hostId: "team", selection: 5, op: "enroll" },
    { aiSharing: "allow" },
    { hostId: "team", selection: 5, op: "share", revision: 10, botId: "member", scopes: ["calendarCreate"] },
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
