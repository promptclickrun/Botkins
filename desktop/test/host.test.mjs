// The host interface (desktop/host): what a host must have, what the headless one refuses and how
// it says so, and that the workspace's calls reach a window, a dialog or the clipboard only
// through the host they were given.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { checkHost, HOST_MEMBERS, HostUnavailable, missingMembers, unavailable } from "../desktop/host/index.mjs";
import { DESKTOP_ONLY, headlessHost } from "../desktop/host/headless.mjs";
import { Failure } from "../desktop/link/tools.mjs";
import { createRuntime, linkCapabilities } from "../desktop/runtime.mjs";
import { applyBotA2uiRecipe } from "../desktop/a2ui-host.mjs";
import { AVATAR_METHODS, REMOTE_METHODS, remoteArgs } from "../desktop/link/methods.mjs";
import { authorize, TEAM_METHODS } from "../desktop/link/team.mjs";
import { desktopUpdates } from "../desktop/mac-update.mjs";
import { LinkClient, pair } from "../desktop/remote/link-client.mjs";
import { fakeHost } from "./fake-host.mjs";

const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** A runtime on `host` in a folder of its own, with no provider this computer happens to have. */
async function runtimeOn(t, host, options = {}) {
  const before = process.env.BOTKINS_PROVIDERS;
  process.env.BOTKINS_PROVIDERS = "grok";
  const runtime = await createRuntime({ host, dataDir: join(tempDir(t), "data"), trial: true, link: { port: 0 }, ...options });
  if (before === undefined) delete process.env.BOTKINS_PROVIDERS;
  else process.env.BOTKINS_PROVIDERS = before;
  t.after(() => runtime.stop());
  return runtime;
}

test("a host that leaves a member out is named for it", () => {
  const whole = headlessHost({ version: "1.2.3" });
  assert.deepEqual(missingMembers(whole), []);
  assert.equal(checkHost(whole), whole);
  const { pdf: _pdf, ...rest } = whole;
  const broken = { ...rest, dialogs: { ...whole.dialogs, save: undefined }, version: 5 };
  assert.deepEqual(missingMembers(broken).sort(), ["dialogs.save", "pdf", "version"]);
  assert.throws(() => checkHost(broken), /This host is missing: .*dialogs\.save/);
  assert.deepEqual(missingMembers({}), Object.keys(HOST_MEMBERS));
});

test("the Mac's automatic update choice survives a workspace restart", async t => {
  const host = fakeHost();
  host.updates = options => desktopUpdates({ ...options, mac: true, app: { getVersion: () => host.version }, native: new EventEmitter() });
  const options = { host, dataDir: tempDir(t), trial: true, link: { port: 0, announce: false } };
  const first = await createRuntime(options);
  try {
    assert.equal(first.handlers.appUpdateStatus().auto, false);
    assert.equal(first.handlers.setAppUpdateAuto(true).auto, true);
  } finally { await first.stop(); }
  const reopened = await createRuntime(options);
  try {
    assert.equal(reopened.handlers.appUpdateStatus().auto, true);
    assert.equal(reopened.handlers.setAppUpdateAuto(false).auto, false);
  } finally { await reopened.stop(); }
});

test("the preview builds switch survives a workspace restart, off until someone turns it on", async t => {
  const host = fakeHost();
  const stable = async () => ({ version: host.version, assets: [] });
  host.updates = options => desktopUpdates({ ...options, mac: true, platform: "darwin", app: { isPackaged: true, getVersion: () => host.version }, native: new EventEmitter(), latest: stable, previews: async () => ({}) });
  const options = { host, dataDir: tempDir(t), trial: true, link: { port: 0, announce: false } };
  const first = await createRuntime(options);
  try {
    assert.equal(first.handlers.appUpdateStatus().preview, false);
    assert.equal(first.handlers.setAppUpdatePreview(true).preview, true);
    await assert.rejects(first.handlers.goBackAppUpdate(), /no stable release to go back to/);
  } finally { await first.stop(); }
  const reopened = await createRuntime(options);
  try {
    assert.equal(reopened.handlers.appUpdateStatus().preview, true);
    assert.equal(reopened.handlers.setAppUpdatePreview(false).preview, false);
  } finally { await reopened.stop(); }
});

test("what a host can't do is one sentence, and one of the link's own failures", () => {
  const error = unavailable("Choosing a file");
  assert.ok(error instanceof HostUnavailable);
  // A Failure reaches a phone with its own words (desktop/link/server.mjs, plain()).
  assert.ok(error instanceof Failure);
  assert.equal(error.message, "Choosing a file is not available on this host.");
  assert.equal(error.code, "HOST_UNAVAILABLE");
});

test("only the desktop app's own files load Electron, and its host is checked whole when it is built", () => {
  // The Electron host can only be built inside Electron, which the smokes do: `checkHost` then
  // refuses a host with a member missing, so the app would not start. Here its source is read
  // for each group of the interface, and every other file is read for Electron.
  const source = readFileSync(new URL("../desktop/host/electron.mjs", import.meta.url), "utf8");
  assert.match(source, /return checkHost\(\{/);
  for (const group of new Set(Object.keys(HOST_MEMBERS).map((path) => path.split(".")[0])))
    assert.ok(new RegExp("^    (async )?" + group + "[:(]", "m").test(source), group + " is missing from the Electron host");
  const root = new URL("../desktop/", import.meta.url);
  const loaders = readdirSync(root, { recursive: true })
    .filter((file) => /\.(mjs|cjs)$/.test(file) && !file.split(sep).includes("node_modules") && !file.split(sep).includes("generated"))
    .filter((file) => /from "electron"|require\("electron"\)|import\("electron"\)/.test(readFileSync(new URL(file.split(sep).join("/"), root), "utf8")))
    .map((file) => file.split(sep).join("/"))
    .sort();
  assert.deepEqual(loaders, ["app-preload.cjs", "app-window.mjs", "host/electron.mjs", "host/screen-recorder.cjs", "main.mjs", "preload.cjs", "shell/main.mjs", "start.mjs"]);
});

test("the headless host refuses what needs a desktop, and does the rest", async () => {
  const host = headlessHost({ version: "1.2.3", packaged: true, env: {} });
  assert.equal(host.kind, "terminal");
  assert.equal(host.headless, true);
  assert.deepEqual(host.displayStatus(), { available: false, note: "This host has no display." });
  assert.deepEqual(host.info(), { version: "1.2.3", electron: "", chrome: "", node: process.versions.node, platform: process.platform, host: "terminal" });
  assert.equal(await host.keys({ dataDir: "/nowhere", trial: false }), null);
  assert.equal(host.updates(), undefined);
  assert.equal(host.notifications, null);
  assert.equal(host.images, null);
  assert.equal(host.window.focused(), false);
  assert.equal(host.window.viewing(), null);
  assert.equal(host.window.send("changed", {}), false);
  assert.equal(await host.cache.size(), 0);
  for (const [what, ask] of [
    ["Choosing a file or folder", () => host.dialogs.open({})],
    ["Choosing where to save a file", () => host.dialogs.save({})],
    ["Asking a question on the computer's screen", () => host.dialogs.ask({})],
    ["Opening a web page in a browser", () => host.shell.openExternal("https://example.com")],
    ["Opening a file or folder", () => host.shell.openPath("/tmp")],
    ["Viewing the screen", () => host.screen.capture({})],
    ["Viewing the screen", () => host.screen.displays()],
    ["Exporting a PDF", () => host.pdf("<p>x</p>")],
    ["Typing a saved credential into a page", () => host.window.fillSecurePage({}, {}, null)],
  ])
    await assert.rejects(ask(), { name: "HostUnavailable", message: what + " is not available on this host." });
  assert.throws(() => host.clipboard.writeText("x"), /The clipboard is not available on this host\./);
  assert.throws(() => host.shell.showItemInFolder("/tmp"), /not available on this host\./);
  // An error box becomes a line in the service's log.
  const lines = [];
  headlessHost({ log: (line) => lines.push(line) }).dialogs.error("Panel refresh", "It failed.");
  assert.deepEqual(lines, ["Panel refresh: It failed."]);
  // A program that knows the computer woke says so, and what waited for that runs.
  let woke = 0;
  host.power.onResume(() => woke++);
  host.resumed();
  assert.equal(woke, 1);
  assert.ok(DESKTOP_ONLY.length >= 5);
});

test("the workspace's calls reach a dialog, the clipboard and the window only through their host", async (t) => {
  const dir = tempDir(t);
  const saved = join(dir, "usage.csv");
  const host = fakeHost({ save: saved, open: null, viewing: null });
  const runtime = await runtimeOn(t, host);
  const { handlers } = runtime;
  assert.deepEqual(host.asked.find(([name]) => name === "theme.set"), ["theme.set", "system"]);

  assert.equal(await handlers.exportUsage(7), true);
  assert.match(readFileSync(saved, "utf8"), /date|day/i);
  const asked = host.asked.find(([name]) => name === "dialogs.save");
  assert.equal(asked[1].defaultPath, "botkins-usage-7d.csv");

  assert.deepEqual(await handlers.chooseFiles(), []);
  assert.equal(await handlers.addProject(), null);
  handlers.copyText("copied text");
  assert.deepEqual(host.asked.findLast(([name]) => name === "clipboard.writeText"), ["clipboard.writeText", "copied text"]);
  await handlers.openLink("https://example.com/a?b=1");
  assert.deepEqual(host.asked.findLast(([name]) => name === "shell.openExternal"), ["shell.openExternal", "https://example.com/a?b=1"]);
  assert.throws(() => handlers.openLink("file:///etc/passwd"), /Unsupported link/);

  // Settings are saved, and the host is told what to make of them.
  handlers.setPreferences({ appearance: { theme: "dark" } });
  assert.deepEqual(host.asked.findLast(([name]) => name === "theme.set"), ["theme.set", "dark"]);
  assert.equal(host.asked.findLast(([name]) => name === "background.apply")[1].keepRunning, true);

  handlers.testNotification();
  assert.equal(host.Notification.shown.at(-1).options.title, "Botkins");
  assert.deepEqual(handlers.appInfo(), host.info());
  assert.equal(handlers.snapshot().phones.revision, runtime.phoneRevision());
});

test("a computer that looks for updates says so to its phones, tells them of a new one once, and answers their calls", async (t) => {
  let found = "9.9.9";
  const { AppUpdates } = await import("../desktop/updates.mjs");
  let restarted = 0;
  const updates = new AppUpdates({ current: "9.9.9", mac: true, arch: "arm64", latest: async () => ({ version: found, assets: ["Botkins-" + found + "-arm64-mac.zip", "latest-mac.yml"] }), stage: async () => {}, restart: () => void restarted++ });
  const host = { ...fakeHost(), updates: () => updates };
  const runtime = await runtimeOn(t, host);
  const { handlers, link, linkBackend } = runtime;
  assert.ok(linkBackend.capabilities.includes("app-update-v1"));
  // The link's own way of telling the owner's phones (desktop/link/push.mjs), stood in for here.
  const told = [];
  link.push.updateAvailable = (version) => told.push(version);
  assert.deepEqual(await handlers.checkAppUpdate(), { status: "current", current: "9.9.9", latest: "9.9.9", canInstall: false });
  assert.deepEqual(told, []);
  found = "9.10.0";
  assert.deepEqual(await handlers.checkAppUpdate(), { status: "available", current: "9.9.9", latest: "9.10.0", canInstall: true });
  await handlers.checkAppUpdate();
  assert.deepEqual(told, ["9.10.0"], "once for each version");
  assert.deepEqual(handlers.appUpdateStatus(), { status: "available", current: "9.9.9", latest: "9.10.0", canInstall: true });
  assert.equal((await handlers.installAppUpdate()).status, "restarting");
  // The answer is out before the app goes down: the restart waits a moment after the call returns.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(restarted, 0, "not yet: the phone that asked is still being answered");
  for (let tries = 0; tries < 40 && !restarted; tries++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(restarted, 1);
  // The desktop app has no choice to install by itself: the status has no `auto`, and the call is refused.
  assert.throws(() => handlers.setAppUpdateAuto(true), /doesn't install updates by itself/);
  // A copy with no update service names no such capability, and its calls say so.
  const plain = await runtimeOn(t, headlessHost({ version: "1.2.3" }));
  assert.equal(plain.linkBackend.capabilities.includes("app-update-v1"), false);
  assert.throws(() => plain.handlers.appUpdateStatus(), /doesn't look for updates/);
  await assert.rejects(plain.handlers.checkAppUpdate(), /doesn't look for updates/);
});

test("a setting the host refuses goes back to what it was", async (t) => {
  const host = fakeHost({
    background: (background) => {
      if (background?.runAtStartup) throw new Error("No.");
    },
  });
  const { handlers, workspace } = await runtimeOn(t, host);
  assert.throws(() => handlers.setPreferences({ background: { runAtStartup: true } }), /This computer wouldn't change what starts with it\. No\./);
  assert.equal(workspace.state.settings.background.runAtStartup, false);
  assert.equal(host.asked.at(-1)[0], "background.refresh");
});

test("a computer advertises topic channels only when paired devices can create and edit them", () => {
  assert.ok(linkCapabilities().includes("topic-channel-v1"));
  for (const omitted of ["createTopicChannel", "updateTopicChannel"]) {
    const methods = new Set(REMOTE_METHODS);
    methods.delete(omitted);
    assert.ok(!linkCapabilities(methods).includes("topic-channel-v1"));
  }
});

test("the host hides unsupported avatar generation and only owner devices can access private faces", async t => {
  const { link, linkBackend, phone: page } = await runtimeOn(t, fakeHost(), { link: { port: 0, announce: false } });
  assert.ok(linkBackend.capabilities.includes("generated-avatars-v1"));
  assert.ok(linkBackend.capabilities.includes("avatar-generation-v2"));
  for (const method of [...AVATAR_METHODS, "setModel", "models"]) {
    const caps = linkCapabilities(new Set([...REMOTE_METHODS].filter(name => name !== method)));
    assert.ok(!caps.includes("avatar-generation-v2"));
  }
  await assert.rejects(linkBackend.call("setModel", ["avatar", null, null], { principal: { kind: "member", memberId: "m" } }), /owner/);
  for (const method of AVATAR_METHODS) {
    assert.ok(!linkCapabilities(new Set([...REMOTE_METHODS].filter(name => name !== method))).includes("generated-avatars-v1"));
    await assert.rejects(linkBackend.call(method, [{}], { principal: { kind: "member", memberId: "m" } }), /owner/);
    assert.match(authorize({ kind: "owner" }, {}, method, [], { gadget: true }), /phone or computer/);
  }
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Studio phone", platform: "ios" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  assert.deepEqual(await phone.call("avatars.list", {}), []);
  assert.equal(await phone.call("avatars.read", { id: "face-" + "1".repeat(64), format: "layers" }), null);
  await assert.rejects(phone.call("avatars.generate", { description: "x".repeat(201) }), /200/);
  await assert.rejects(phone.call("avatars.generate", { refine: "a".repeat(48) }), /expired/);
  await assert.rejects(phone.call("avatars.generate", { refine: "a".repeat(48), description: "Other" }), /preview/);
  await assert.rejects(phone.call("avatars.save", { token: "a".repeat(48), source: "not a preview" }), /expired/);
});

test("the owner phone can assign an uncapped personality and the desktop sees it on the next turn", async t => {
  const { link, linkBackend, phone: page, handlers, workspace } = await runtimeOn(t, fakeHost(), { link: { port: 0, announce: false } });
  assert.ok(linkBackend.capabilities.includes("personalities-v1"));
  for (const method of ["personalities", "setPersonality", "market.personalityList", "market.personalityPreview"]) {
    assert.ok(!linkCapabilities(new Set([...REMOTE_METHODS].filter(name => name !== method))).includes("personalities-v1"));
    await assert.rejects(linkBackend.call(method, [], { principal: { kind: "member", memberId: "m" } }), /owner/);
    assert.match(authorize({ kind: "owner" }, {}, method, [], { gadget: true }), /phone or computer/);
  }
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Profile phone", platform: "ios" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  const bot = workspace.bot(workspace.addBot({ name: "Mira", role: "Editor", instructions: "Edit." }));
  const chat = workspace.chat(workspace.createChat(bot.id));
  const text = "Speak plainly.\n".repeat(5300) + "End of private style.";
  const library = await phone.call("setPersonality", bot.id, { op: "save", name: "Plain", text });
  const { id, revision } = library.items[0];
  assert.ok(!workspace.instructionsFor(chat, bot).includes(text));
  await phone.call("setPersonality", bot.id, { op: "assign", id, revision, previous: library.current });
  assert.equal(handlers.personalities(bot.id).activeId, id);
  assert.equal(workspace.instructionsFor(chat, bot).split(text).length, 2);
  const profile = await phone.call("botProfile", bot.id);
  assert.equal(profile.files.find(f => f.file === "PERSONALITY.md").text, text);
  await phone.call("setBotProfile", bot.id, "PERSONALITY.md", text, "Local edit only");
  assert.equal(handlers.personalities(bot.id).activeId, undefined);
  assert.equal(handlers.personalities(bot.id).items[0].text, text);
  assert.ok(!JSON.stringify(linkBackend.snapshot()).includes("End of private style."));
});

test("Wallet profile round-trips only through owner devices, never in a snapshot or through legacy payments", async (t) => {
  const { link, linkBackend, phone: page, handlers } = await runtimeOn(t, fakeHost(), { link: { port: 0, announce: false } });
  assert.ok(linkBackend.capabilities.includes("wallet-profile-v1"));
  for (const name of ["walletProfile", "walletSaveProfile"]) {
    const partial = linkCapabilities(new Set([...REMOTE_METHODS].filter(method => method !== name)));
    assert.ok(!partial.includes("wallet-profile-v1"));
    assert.ok(partial.includes("payments-v1"));
    const owner = { kind: "owner" };
    assert.match(authorize(owner, {}, name, [], { gadget: true }), /phone or computer/);
    assert.match(authorize(owner, {}, name, [], { browser: true }), /browser/);
    for (const context of [{}, { principal: { kind: "member", memberId: "m" } }, { principal: { kind: "agent" } },
      { principal: owner, gadget: true }, { principal: owner, browser: true }]) {
      await assert.rejects(linkBackend.call(name, [], context), /owner/i);
    }
  }
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Wallet phone", platform: "ios" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  const initial = await phone.call("walletProfile");
  const contact = { ...initial.contact, name: "Private Wallet Example" };
  const address = { id: "", label: "Example", name: contact.name, line1: "100 Test Lane", line2: "", city: "Example", region: "CA", postalCode: "90210", country: "US" };
  const next = { ...initial, contact, addresses: [address] };
  await assert.rejects(phone.call("walletProfile", "owner"));
  await assert.rejects(phone.call("walletSaveProfile", next, "owner"));
  await assert.rejects(phone.call("walletSaveProfile", { ...next, hostId: "other" }));
  const saved = await phone.call("walletSaveProfile", next);
  assert.deepEqual(saved.contact, contact);
  assert.ok(saved.defaultAddressId);
  assert.deepEqual(saved.addresses, [{ ...address, id: saved.defaultAddressId }]);
  assert.deepEqual(handlers.walletProfile(), saved);
  const entry = handlers.credentials().entries.find(item => item.kind === "wallet-profile");
  assert.equal(entry, undefined, "the terminal's generic credential list must not offer the profile");
  await assert.rejects(handlers.removeCredential("wallet-profile"), /Wallet/);
  assert.deepEqual(await phone.call("walletProfile"), saved);
  const snapshot = JSON.stringify(linkBackend.snapshot());
  assert.ok(!snapshot.includes(contact.name) && !snapshot.includes(address.line1));
});

test("Shop wallet calls reach workspace.shopWallet only from an owner phone or computer, with checked input", async (t) => {
  const { link, linkBackend, phone: page, handlers, workspace } = await runtimeOn(t, fakeHost(), { link: { port: 0, announce: false } });
  const status = { connected: true, canConnect: false, canPay: true, canGrant: true, permissions: [], orders: [] };
  const asked = [];
  Object.assign(workspace.shopWallet, {
    status: async () => (asked.push(["status"]), status),
    action: async (input) => (asked.push(["action", input]), { ...status, notice: input.action }),
  });
  assert.ok(linkBackend.capabilities.includes("shop-wallet-v1"));
  for (const name of ["shopWalletStatus", "shopWalletAction"]) {
    const partial = linkCapabilities(new Set([...REMOTE_METHODS].filter(method => method !== name)));
    assert.ok(!partial.includes("shop-wallet-v1"));
    assert.ok(partial.includes("payments-v1") && partial.includes("wallet-profile-v1"));
    const owner = { kind: "owner" };
    assert.match(authorize(owner, {}, name, [], { gadget: true }), /phone or computer/);
    assert.match(authorize(owner, {}, name, [], { browser: true }), /browser/);
    for (const context of [{}, { principal: { kind: "member", memberId: "m" } }, { principal: { kind: "agent" } },
      { principal: owner, gadget: true }, { principal: owner, browser: true }]) {
      await assert.rejects(linkBackend.call(name, name === "shopWalletStatus" ? [] : [{ action: "refresh" }], context), /owner/i);
    }
  }
  assert.deepEqual(asked, [], "refused callers never reach the shop wallet");
  const grant = { action: "grant", shop: "example.com", currency: "USD", limit: 5000, perOrder: 2500, period: "month", intent: "Groceries" };
  assert.deepEqual(remoteArgs("shopWalletAction", [grant]), [grant]);
  for (const bad of [[], [grant, "owner"], [{ action: "pay" }], [{ ...grant, limit: 12.5 }], [{ ...grant, perOrder: -1 }],
    [{ ...grant, period: "year" }], [{ ...grant, currency: "dollars" }], [{ ...grant, token: "x" }], [{ ...grant, shop: "" }]]) {
    assert.throws(() => remoteArgs("shopWalletAction", bad), /shop action/);
  }
  assert.throws(() => remoteArgs("shopWalletStatus", ["owner"]), /no arguments/);
  assert.ok(handlers.shopWalletStatus() instanceof Promise);
  assert.deepEqual(await handlers.shopWalletAction({ action: "verify", id: "p1" }), { ...status, notice: "verify" });
  asked.length = 0;
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Shop phone", platform: "ios" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  assert.deepEqual(await phone.call("shopWalletStatus"), status);
  assert.deepEqual(await phone.call("shopWalletAction", grant), { ...status, notice: "grant" });
  await assert.rejects(phone.call("shopWalletAction", { ...grant, hostId: "other" }));
  await assert.rejects(phone.call("shopWalletStatus", "owner"));
  assert.deepEqual(asked, [["status"], ["action", grant]]);
});

test("Home Screen widgets travel from a preview to the paired phone only after owner save", async t => {
  const { workspace: ws, link, linkBackend, phone: page } = await runtimeOn(t, fakeHost(), { link: { port: 0, announce: false } });
  const bot = ws.bot(ws.addBot({ name: "Planner", role: "Planner", instructions: "Be brief." }));
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "preview", status: "Completed", steps: [], botId: bot.id, chatId: chat.id, time: Date.now() };
  const task = { run };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  const render = ws.panels.tools(bot, chat, run, task).find(t => t.name === "render_widget");
  const meeting = { label: "Cover review", detail: "Read agenda", at: Date.now(), until: Date.now() + 900_000 };
  assert.throws(() => render.handler({ title: "Agenda", kind: "agenda", items: [{ ...meeting, url: "file:///tmp/example" }] }), /HTTPS/);
  await render.handler({ title: "Agenda", kind: "agenda", items: [{ ...meeting, url: "https://example.org/meet" }] });
  ws.active.delete(chat.id);
  const card = run.cards[0];
  const method = "chat.saveWidget";
  const change = { title: "Work", style: "ink", size: "large", showNotes: false, showJoin: false, revision: 0, everyMinutes: 0,
    icon: { name: "calendar", weight: "bold", position: "left" } };
  const args = [chat.id, card.id, change];
  assert.equal(ws.snapshot().homeWidgets.length, 0);
  for (const context of [{}, { principal: { kind: "member", memberId: "m" } }, { principal: { kind: "owner" }, gadget: true }, { principal: { kind: "owner" }, browser: true }]) {
    await assert.rejects(linkBackend.call(method, args, context), /owner/i);
  }
  assert.throws(() => remoteArgs(method, [chat.id, card.id, { ...change, refresh: "different source" }]), /settings/);
  assert.throws(() => remoteArgs(method, [...args, "owner"]));
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Widget phone", platform: "android" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  assert.deepEqual(await phone.call(method, ...args), { id: card.id, title: "Work" });
  const [widget] = linkBackend.snapshot().homeWidgets;
  assert.deepEqual(widget.icon, change.icon);
  assert.ok(widget.iconPaths[0].d.startsWith("M "));
  assert.deepEqual(widget.items, [{ label: meeting.label, at: meeting.at, until: meeting.until }]);
  assert.ok(widget.revision > 0);
  await assert.rejects(phone.call(method, ...args), /changed/);
  await phone.call(method, chat.id, card.id, { remove: true, revision: widget.revision });
  assert.deepEqual(ws.snapshot().homeWidgets, []);

  // The same owner-only route carries checked faces, not the underlying inputs.
  const tree = { type: 'Text', padding: 12, text: '{{count}} stops' };
  ws.active.set(chat.id, task);
  const draft = await render.handler({ title: 'Ride', layout: { small: tree, medium: tree, large: tree }, data: { count: 5, unused: 'not on the phone' } });
  await render.handler({ reviewId: JSON.parse(draft.content[0].text).reviewId });
  ws.active.delete(chat.id);
  const made = run.cards[1];
  const display = { title: 'Ride', style: 'ink', size: 'small', revision: 0, everyMinutes: 0, showNotes: true, showJoin: false };
  assert.deepEqual(linkBackend.snapshot().homeWidgets, []);
  for (const key of ['data', 'drawing', 'layout']) assert.throws(() => remoteArgs(method, [chat.id, made.id, { ...display, [key]: {} }]));
  await phone.call(method, chat.id, made.id, display);
  const [onPhone] = linkBackend.snapshot().homeWidgets;
  assert.equal(onPhone.drawing.faces.small.layers[0].text, '5 stops');
  assert.deepEqual(onPhone.items, [{ label: '5 stops' }]);
  assert.equal(onPhone.kind, 'list');
  assert.equal(onPhone.layout, undefined);
  assert.equal(onPhone.data, undefined);
  assert.equal(made.widget.data.unused, 'not on the phone');
  await phone.call(method, chat.id, made.id, { remove: true, revision: onPhone.revision });
  assert.deepEqual(ws.snapshot().homeWidgets, []);
});

test("Card Studio Link calls require an owner device and an explicit review on the target host", async (t) => {
  const runtime = await runtimeOn(t, headlessHost({ version: "1.2.3" }));
  const { link, linkBackend, phone: page, handlers } = runtime;
  const methods = ["market.recipeDraftPreview", "market.recipeDraftInstall", "market.recipeDraftExport"];
  const [preview, install, exportRecipe] = methods;
  const owner = { kind: "owner" };
  const member = { kind: "member", memberId: "m" };
  const team = { members: [{ id: "m", groupId: "g" }], groups: [{ id: "g", roleId: "r" }], roles: [{ id: "r", perms: { skills: ["read", "manage"] } }] };
  assert.ok(linkCapabilities().includes("a2ui-recipe-drafts-v1"));
  const confirm = "chat.confirmRecipeWorkflow";
  assert.ok(linkCapabilities().includes("a2ui-recipe-workflows-v1"));
  for (const name of [...methods, confirm]) {
    assert.ok(REMOTE_METHODS.has(name));
    const partial = linkCapabilities(new Set([...REMOTE_METHODS].filter((n) => n !== name)));
    assert.ok(!partial.includes("a2ui-recipe-workflows-v1"));
    if (name !== confirm) assert.ok(!partial.includes("a2ui-recipe-drafts-v1"));
    assert.equal(TEAM_METHODS[name], "owner");
    assert.match(authorize(member, team, name), /owner/i);
    assert.match(authorize(owner, team, name, [], { gadget: true }), /phone or computer/i);
    assert.match(authorize(owner, team, name, [], { browser: true }), /browser/i);
    await assert.rejects(linkBackend.call(name, ["owner"], { principal: member }), /owner/i);
    await assert.rejects(linkBackend.call(name, [], {}), /owner/i);
    await assert.rejects(linkBackend.call(name, [], { principal: owner, gadget: true }), /owner|phone or computer/i);
  }
  assert.throws(() => remoteArgs(preview, ["é".repeat(50_000)]));
  assert.throws(() => remoteArgs(install, ["rvw_abcdefgh", {}]));
  assert.throws(() => remoteArgs(exportRecipe, ["../other"]));
  for (const args of [["c", "workflow-id", true], ["c", "x".repeat(32), {}], ["c", "x".repeat(32), true, "owner"]]) {
    assert.throws(() => remoteArgs(confirm, args));
  }
  await assert.rejects(linkBackend.call("chat.cardAction", ["chat", "view", "a2ui", {}, "owner"], { principal: member }), /owner/i);
  assert.match(authorize(owner, team, "market.recipePreview", ["local/daily-brief"], { gadget: true }), /phone or computer/i);
  assert.equal(authorize(owner, team, "market.recipePreview", ["botkins/daily-brief"], { gadget: true }), "");
  await page.setPhoneLink(true);
  const { pairing } = page.startPhonePairing();
  const paired = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: pairing.code }, { name: "Studio phone", platform: "ios" });
  const phone = new LinkClient(paired, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  const source = await phone.call(exportRecipe, "botkins/daily-brief");
  const review = await phone.call(preview, JSON.stringify(source));
  assert.equal(review.envelope.id, "local/daily-brief");
  assert.throws(() => remoteArgs(install, [review.reviewToken, { botIds: "all" }]));
  assert.throws(() => remoteArgs(install, [review.reviewToken, {}, "owner"]));
  await assert.rejects(phone.call(install, review.reviewToken, { actor: "owner" }));
  const result = await phone.call(install, review.reviewToken, { usage: "For morning briefs" });
  assert.equal(result.sha256, review.sha256);
  assert.deepEqual(await handlers[exportRecipe](result.id), review.envelope);
  await assert.rejects(phone.call(install, review.reviewToken, {}), /review|preview/i);

  const { workspace: ws } = runtime;
  const bot = ws.bot(ws.addBot({ name: "Studio", role: "Editor", instructions: "Be brief." }));
  const chat = ws.chat(ws.createChat(bot.id));
  const runs = [];
  const workflow = { id: "wf-test", name: "Check status", enabled: true, updatedAt: 1,
    nodes: [{ kind: "trigger", id: "manual", triggerKind: "manual" }] };
  ws.state.workflows = [workflow];
  ws.workflows.runManual = (...args) => { runs.push(args); return { id: "test" }; };
  const draft = { ...source, id: "local/test-link", components: [
    { id: "root", component: "Button", child: "label", action: { event: { name: "request_flow" } } },
    { id: "label", component: "Text", text: "Check" },
  ] };
  const choice = await phone.call(preview, JSON.stringify(draft));
  assert.equal(choice.workflowChoices.workflows[0].name, workflow.name);
  await phone.call(install, choice.reviewToken, { workflow: { ...choice.workflowChoices.events[0], workflowId: workflow.id } });
  const run = { chatId: chat.id };
  const { surfaceId } = applyBotA2uiRecipe(ws, bot, chat, run, { recipe: draft.id, dataModel: draft.sampleData });
  chat.messages.push({ role: "assistant", text: "", a2uiSurfaces: structuredClone(run.a2uiSurfaces) });
  const action = { surfaceId, name: "request_flow", sourceComponentId: "root" };
  const first = await phone.call("chat.cardAction", chat.id, surfaceId, "a2ui", { ...action, approved: true });
  assert.equal(first.route, "recipeWorkflow");
  const { request } = await phone.call("chat.a2uiAction", chat.id, action);
  assert.equal(request.name, workflow.name);
  await assert.rejects(phone.call(confirm, chat.id, first.request.token, true));
  assert.equal(runs.length, 0);
  assert.deepEqual(await phone.call(confirm, chat.id, request.token, true), { started: true });
  assert.deepEqual(runs, [[workflow.id, { triggerNodeId: "manual", inputs: {} }]]);
  await assert.rejects(phone.call(confirm, chat.id, request.token, true));
});

test("on the headless host a phone pairs and works, and is told plainly what the host can't do", async (t) => {
  const lines = [];
  const runtime = await runtimeOn(t, headlessHost({ version: "1.2.3", log: (line) => lines.push(line) }));
  const { handlers, link, phone: page } = runtime;
  runtime.begin();
  // The calls of the app's own window work without one, or refuse in one sentence.
  for (const [name, args, what] of [
    ["chooseFiles", [], "Choosing a file or folder"],
    ["exportUsage", [7], "Choosing where to save a file"],
    ["importTemplate", [], "Choosing a file or folder"],
    ["openAppRelease", [], "Opening a web page in a browser"],
  ])
    await assert.rejects(async () => handlers[name](...args), { message: what + " is not available on this host." }, name);
  assert.throws(() => handlers.copyText("x"), /The clipboard is not available on this host\./);
  assert.throws(() => handlers.testNotification(), /Notifications aren't supported on this computer\./);
  assert.equal(await handlers["artifacts.thumbnail"]("nothing", { size: 64 }), null);
  // iMessage and Mail tools are the desktop app's, on a Mac: here they are not there, whatever this computer is.
  assert.equal((await handlers.macToolsStatus()).available, false);
  await assert.rejects(handlers.setMacTool("mail", "read"), /work only in Botkins on a Mac/);
  assert.equal(runtime.workspace.snapshot().macTools.available, false);
  assert.deepEqual(await handlers.cacheInfo(), { bytes: 0, catalogs: 0 });

  await page.setPhoneLink(true);
  const status = page.startPhonePairing();
  assert.match(status.pairing.url, /^botkins:\/\/pair\?/);
  assert.deepEqual(status.screen.permissions, { system: false, screenRecording: false, accessibility: false });
  const pairing = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: status.pairing.code }, { name: "Fixture phone", platform: "ios" });
  const phone = new LinkClient(pairing, { fetch, onState() {}, onParts() {} });
  t.after(() => phone.stop());
  assert.equal(link.headless(), true);
  // What a phone does all day: the app's own calls.
  const botId = await phone.call("addBot", { name: "Nova", role: "Editor", instructions: "Be brief." });
  assert.equal(runtime.workspace.bot(botId).name, "Nova");
  assert.equal((await phone.call("appInfo")).host, "terminal");
  assert.equal(typeof (await phone.call("exportUsageText", 7)).name, "string");
  assert.deepEqual(await phone.call("cacheInfo"), { bytes: 0, catalogs: 0 });
  // The screen: off, and when asked for, not there to show.
  assert.equal((await phone.call("link.screen.info")).canView, false);
  link.setScreenMode("view");
  const screen = await phone.call("link.screen.info");
  assert.deepEqual([screen.canView, screen.problem], [false, "Viewing the screen is not available on this host."]);
  await assert.rejects(phone.call("link.screen.frame", { display: "1" }), /Viewing the screen is not available on this host\./);
  assert.ok(link.meta().capabilities.includes("screen-tab-v1"));
  await assert.rejects(phone.call("link.screen.tab", "show"), /No working tab/);
  runtime.workspace.workingTab.target("synthetic-extension", 9, "Fixture browser");
  link.setScreenMode("control");
  const viewer = await phone.call("link.screen.tab", "show");
  assert.equal(viewer.tabId, 9);
  assert.equal(viewer.frame, undefined);
  const { lease } = await phone.call("link.screen.tab", "take", { id: viewer.id });
  await assert.rejects(runtime.workspace.browser.source().call("browser_list"), /paused/);
  await assert.rejects(runtime.workspace.computerUse.apps(), /paused/);
  await phone.call("link.screen.tab", "back", { id: viewer.id, lease, confirmed: true });
  await phone.call("link.screen.tab", "stop", { id: viewer.id });
  // A notification the computer would show has nowhere to go.
  await assert.rejects(phone.call("testNotification"), /Notifications aren't supported on this computer\./);
  assert.equal(page.phoneLink().devices.length, 1);
  assert.equal(existsSync(join(runtime.workspace.dir, "vault.key")), true, "a trial run keeps its vault key in a file");
});
