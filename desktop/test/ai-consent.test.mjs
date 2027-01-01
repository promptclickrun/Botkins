// The AI sharing choice on the computer (setting "aiSharing") and the access its features need.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";
import { splitPreferences, windowPreferences } from "../desktop/remotehosts.mjs";
import { AI_OFF_HERE } from "../desktop/link/ai-sharing.mjs";
import { createComputerAccess } from "../desktop/computer-access.mjs";
import { accessButton } from "../src/deviceAccessRows.ts";

const make = (t) => {
  const dir = tempDir(t);
  const fake = fakeClient();
  const copilot = new CopilotProvider({ connect: fake.client });
  t.after(() => copilot.stop());
  const open = () => new Workspace(join(dir, "data"), new Providers([copilot]), () => {});
  return { ws: open(), open };
};

test("a fresh install has no choice, only allow or deny is one, and it survives a restart", (t) => {
  assert.equal("aiSharing" in defaultSettings, false, "missing is what makes the window ask");
  assert.throws(() => changeSettings({ ...defaultSettings }, { aiSharing: "maybe" }));
  const { ws, open } = make(t);
  assert.equal(ws.state.settings.aiSharing, undefined);
  ws.setPreferences({ aiSharing: "allow" });
  assert.equal(open().state.settings.aiSharing, "allow");
});

test("deny opens no conversation, whoever asks; allow opens them again; a headless host with no choice works", async (t) => {
  const { ws } = make(t);
  const provider = ws.providers.default;
  const opens = () => provider.openSession({});
  const held = { message: AI_OFF_HERE };
  await assert.doesNotReject(async () => ws.requireAISharing());
  ws.setPreferences({ aiSharing: "deny" });
  await assert.rejects(opens, held);
  const id = ws.createChat("pip");
  await assert.rejects(async () => ws.send(id, "hello"), held);
  await assert.rejects(async () => ws.sideQuestion(id, "why?"), held);
  assert.equal(ws.chat(id).messages.length, 0, "nothing was added to the chat");
  ws.setPreferences({ aiSharing: "allow" });
  await assert.doesNotReject(async () => ws.requireAISharing());
});

test("the choice belongs to this window: it isn't sent to another computer, and theirs never stands in", () => {
  assert.deepEqual(splitPreferences({ aiSharing: "allow" }), { own: { aiSharing: "allow" }, theirs: null });
  assert.equal(windowPreferences({ settings: { aiSharing: "allow" } }, {}).aiSharing, undefined);
  assert.equal(windowPreferences({ settings: { aiSharing: "allow" } }, { aiSharing: "deny" }).aiSharing, "deny");
});

test("the window asks before setup, a profile prompt or any page", () => {
  const app = readFileSync(new URL("../src/app.tsx", import.meta.url), "utf8");
  const ask = app.indexOf("return <AIConsent />");
  assert.ok(ask > 0);
  for (const later of ["<ProfileMigrationPrompt", "<SetupPhone", "<AccessStep", "<Welcome\n", "<FirstBot\n"]) assert.ok(app.indexOf(later, ask) > ask && app.lastIndexOf(later, ask) < 0, later);
  const main = readFileSync(new URL("../desktop/main.mjs", import.meta.url), "utf8");
  assert.ok(main.indexOf('aiSharing !== "allow" && carriesToAI(name, args)') < main.indexOf("await remoteHere.call(name, args, settingsHost)"), "held before it goes to any computer");
});

const access = (platform, extra = {}) => {
  const asked = [];
  const perms = { accessibility: false, screenRecording: true };
  const api = createComputerAccess({
    platform,
    computerUse: { status: async () => ({ permissions: perms }), requestPermission: async (kind) => (asked.push(kind), (perms[kind] = true)) },
    dictation: () => ({ status: () => ({ permissions: { microphone: extra.mic ?? "not-determined" } }), requestPermission: async (kind) => asked.push("ask " + kind), openPermissionSettings: async (kind) => asked.push("open " + kind) }),
    mac: { available: () => platform === "darwin", detect: { fullDisk: async () => false }, grant: async (kind) => asked.push(kind) },
    systemPreferences: { getMediaAccessStatus: () => extra.mic ?? "granted" },
    notifications: { supported: () => extra.notifications ?? true, test: () => asked.push("test") },
    openExternal: async (url) => asked.push(url),
  });
  return { ...api, asked };
};
const ids = (rows) => rows.map((row) => row.id + " " + row.state);

test("each system lists only what applies there, and looking asks for nothing", async () => {
  const mac = access("darwin");
  assert.deepEqual(ids(await mac.status()), ["accessibility ask", "screenRecording granted", "microphone ask", "notifications unknown", "fullDisk ask"]);
  assert.deepEqual(ids(await access("win32").status()), ["microphone granted", "notifications unknown"]);
  assert.deepEqual(ids(await access("linux").status()), ["notifications unknown"]);
  assert.deepEqual(await access("linux", { notifications: false }).status(), [], "nothing to show: the step is skipped");
  assert.deepEqual(mac.asked, []);
  assert.deepEqual(ids(await mac.status("screen")), ["accessibility ask", "screenRecording granted"]);
  await assert.rejects(mac.request("fullDisk", "screen"));
  assert.deepEqual(ids(await mac.request("accessibility", "screen")), ["accessibility granted", "screenRecording granted"]);
  assert.deepEqual(mac.asked, ["accessibility"]);
});

test("a row asks for its own permission, and a refused one opens its settings page", async () => {
  const mac = access("darwin");
  assert.equal((await mac.request("accessibility"))[0].state, "granted");
  await mac.request("screenRecording");
  await mac.request("microphone");
  await mac.request("notifications");
  await mac.request("fullDisk");
  assert.deepEqual(mac.asked, ["accessibility", "ask microphone", "test", "fullDisk"], "an allowed one isn't asked again");
  const refused = access("darwin", { mic: "denied" });
  await refused.request("microphone");
  assert.deepEqual(refused.asked, ["open microphone"]);
  const windows = access("win32", { mic: "denied" });
  await windows.request("microphone");
  assert.deepEqual(windows.asked, ["ms-settings:privacy-microphone"]);
  await assert.rejects(access("linux").request("fullDisk"));
  assert.deepEqual([accessButton("microphone", "granted"), accessButton("microphone", "ask"), accessButton("microphone", "denied"), accessButton("notifications", "unknown")], [undefined, "Allow", "Open settings", "Send a test"]);
});
