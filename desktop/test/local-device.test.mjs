// The real connected-window entry and Settings > Computers. No Electron, network or native permissions.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("device sharing needs local enrollment, a bot, each tool and its system permission", async t => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import {createRoot} from "react-dom/client";
        import "./style.css"; import "./shell.css"; import "./integrations.css";
        import LocalDevice from "./LocalDevice";
        import FleetSettings from "./FleetSettings";
        import TeamSettings from "./TeamSettings";
        const root = createRoot(document.getElementById("app"));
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
          contents: "export const BotAvatar = () => null, botActivity = () => 'idle', chatActivity = () => 'idle';",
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
    const host = { id: "r", name: "Studio", state: "online", capabilities: ["device-enrollment-v1"] };
    window.state = { settings: {}, bots: [{ id: "pip", name: "Pip" }, { id: "hidden", name: "Tin", hidden: true }, { id: "member", name: "Tim", createdBy: "m" }], chats: [], remote: { using: host, selection: 4, hosts: [host], localName: "Desk" } };
    window.calls = [];
    window.permissions = { screenRecording: "ask", accessibility: "denied", fullDisk: "ask" };
    window.device = { revision: 0, allowed: true, enrolled: false, member: false, available: ["screen", "input", "notify", "imessage"], scopes: [] };
    window.botkins = {
      teamJoins: async () => [], fleetStatus: async () => ({ hosts: [], updates: {}, errors: {} }),
      appInfo: async () => ({ platform: "darwin" }),
      computerAccess: async () => Object.entries(window.permissions).map(([id, state]) => ({ id, state })),
      requestComputerAccess: async id => { window.calls.push(id); return window.botkins.computerAccess(); },
      localDevice: async arg => {
        const d = window.device;
        if (arg.op !== "status") { window.calls.push(arg); d.revision++; }
        if (arg.op === "enroll") d.enrolled = true;
        if (arg.op === "share") Object.assign(d, { scopes: arg.scopes, botId: arg.botId });
        if (arg.op === "pause" || arg.op === "resume") d.paused = arg.op === "pause";
        if (arg.op === "disconnect") Object.assign(d, { scopes: [], enrolled: false });
        return { ...d, sharing: !d.paused && d.scopes.length > 0 };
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
  assert.deepEqual(await sheet.getByRole("option").allTextContents(), ["Choose a bot", "Pip"]);
  await sheet.getByRole("combobox").selectOption("pip");
  assert.ok(await screen.isDisabled());
  assert.ok(await button("Share iMessage").isDisabled());
  await button("Allow Screen Recording").click();
  assert.deepEqual(await calls(), ["screenRecording"]);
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
  // A tray pause reaches an already focused window. Narrow the grant while it stays paused.
  await page.evaluate(() => {
    window.device.paused = true;
    window.device.revision++;
    window.dispatchEvent(new Event("botkins-local-device-changed"));
  });
  await button("Resume").waitFor();
  assert.ok(await sheet.getByRole("combobox").isDisabled());
  await button("Stop sharing Notifications").click();
  await button("Stop sharing").click();
  await button("Share Notifications").waitFor();
  assert.ok(await button("Share Notifications").isDisabled());
  await button("Resume").click();
  await button("Stop sharing Screen images").click();
  await button("Stop sharing").click();
  await screen.waitFor();
  assert.deepEqual(await calls(), [
    { ...binding, op: "pause" }, { ...binding, op: "resume", revision: 3 },
    { ...binding, op: "share", revision: 4, botId: "pip", scopes: ["screen", "notify"] },
    { ...binding, op: "share", revision: 6, botId: "pip", scopes: ["screen"] },
    { ...binding, op: "resume", revision: 7 }, { ...binding, op: "share", revision: 8, botId: "pip", scopes: [] },
  ]);
  await button("Disconnect").click();
  await button("Disconnect", page.getByRole("dialog", { name: "Disconnect this device?" })).click();
  await button("Enroll").waitFor();
  assert.deepEqual(await calls(), [{ ...binding, op: "disconnect" }]);

  // Changing the selected computer closes the old dialog. A team grant never offers owner tools.
  await page.evaluate(() => {
    window.device.member = true;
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
  assert.equal(await sheet.getByRole("combobox").count(), 0);
  assert.deepEqual(await calls(), [{ hostId: "team", selection: 5, op: "enroll" }]);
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
  await button("Allow").click();
  assert.deepEqual(await calls(), [["m", true, "team"]]);
  await enrollment.click();
  await button("Cancel").click();
  assert.deepEqual(await calls(), []);
  await enrollment.click();
  await button("Revoke").click();
  assert.deepEqual(await calls(), [["m", false, "team"]]);
  assert.deepEqual(errors, []);
});
