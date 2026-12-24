// The computer's own updates from a phone ("app-update-v1"; docs/link-contract.md): what the
// computer's page says and offers, the link's calls and their shape, the owner-only rule, the
// "a newer Botkins is out" notification (link-host/push.mjs), and the demo computer end to end.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { remoteArgs, REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { DEMO_BEFORE, DEMO_LATEST, DEMO_PREVIEW, DEMO_VERSION, DemoUpdates } from "../link-host/mock-update.mjs";
import { authorize, TEAM_METHODS } from "../link-host/team.mjs";
import { afterRestart, copyLine, gaveUpLine, goBackQuestion, installQuestion, lastLine, previewLine, RESTART_BANNER_MS, restartPending, RESTART_MS, restartStep, updateButton, updateLine } from "../src/features/settings/updates";
import { checkJoin, type FetchLike, LinkClient, pair, type Pairing, startJoin } from "../src/link/client";
import { agree, fromUtf8, hkdf, open, unb64u, utf8 } from "../src/link/crypto";
import type { AppUpdate } from "../src/link/types";

const real = fetch as unknown as FetchLike;
const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const CALLS = ["appUpdateStatus", "checkAppUpdate", "installAppUpdate", "setAppUpdateAuto", "setAppUpdatePreview", "goBackAppUpdate", "dismissAppUpdateCopy"];
/** What a call takes: one of the two switches takes a boolean, the rest nothing. */
const argsOf = (method: string): unknown[] => (method === "setAppUpdateAuto" || method === "setAppUpdatePreview" ? [true] : []);
const update = (more: Partial<AppUpdate>): AppUpdate => ({ status: "idle", current: "0.16.4", canInstall: false, ...more });
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the page says where the update stands in the desktop app's words, the computer's own sentence first", () => {
  assert.equal(updateLine(update({ status: "current" })), "You’re up to date.");
  assert.equal(updateLine(update({ status: "available", latest: "0.16.5", canInstall: true })), "Version 0.16.5 is available.");
  assert.equal(updateLine(update({ status: "checking" })), "Checking GitHub…");
  assert.equal(updateLine(update({ status: "downloading" })), "Downloading update…");
  assert.equal(updateLine(update({ status: "restarting" })), "Restarting after the current request…");
  assert.equal(updateLine(update({ status: "idle" })), "Botkins checks GitHub Releases automatically.");
  // A copy that can't install it says what to do instead, and an error says what failed.
  const docker = "This copy runs in Docker. Pull the new image to update.";
  assert.equal(updateLine(update({ status: "available", latest: "0.16.5", message: docker })), docker);
  // The computer's sentences when it can't find the latest release (desktop #59), the longest too.
  const unreachable = "GitHub did not say which release is the latest: it could not be reached (ENOTFOUND). Try again later.";
  const bothFailed =
    "GitHub did not say which release is the latest: its release page did not lead to a stable release of Botkins (HTTP 200); its API is not answering this address for now (it limits how often one address may ask). Try again later.";
  assert.equal(updateLine(update({ status: "error", message: unreachable })), unreachable);
  assert.equal(updateLine(update({ status: "error", message: bothFailed })), bothFailed);
  // A folder that isn't safe to update in: the sentence carries the commands that mend it, so it is
  // shown whole, and the button only checks again.
  const folder = "The folder /opt can be changed by users other than root (its mode is 777), so Botkins can't be updated in /opt/botkins. On the computer: `sudo chown root /opt && sudo chmod go-w /opt`.";
  const unsafe = update({ status: "available", latest: "0.16.6", canInstall: false, message: folder });
  assert.equal(updateLine(unsafe), folder);
  assert.deepEqual(updateButton(unsafe), { kind: "check", title: "Check for updates", disabled: false });
  assert.equal(updateLine(update({ status: "error" })), "Botkins couldn't check for updates.");
});

test("the page's button installs what this copy can install, and otherwise checks", () => {
  assert.deepEqual(updateButton(update({ status: "available", latest: "0.16.5", canInstall: true })), { kind: "install", title: "Update and restart", disabled: false });
  assert.deepEqual(updateButton(update({ status: "available", latest: "0.16.5" })), { kind: "check", title: "Check for updates", disabled: false });
  assert.deepEqual(updateButton(update({ status: "current" })), { kind: "check", title: "Check for updates", disabled: false });
  for (const status of ["checking", "downloading", "restarting"] as const) assert.equal(updateButton(update({ status })).disabled, true, status);
  assert.equal(updateButton(undefined).disabled, true);
  const question = installQuestion("Studio server", "0.16.5");
  assert.equal(question.title, "Update Botkins on Studio server?");
  assert.match(question.message, /restarts to install version 0\.16\.5/);
});

test("how the last install ended is said once the computer is back, a rollback too", () => {
  assert.equal(lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.4", to: "0.16.5", ok: true }), "Updated from 0.16.4 to 0.16.5.");
  assert.equal(lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.4", to: "0.16.5", ok: false, message: "0.16.5 didn't stay up, so 0.16.4 is back." }), "0.16.5 didn't stay up, so 0.16.4 is back.");
  assert.equal(lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.4", to: "0.16.5", ok: false }), "The update to 0.16.5 didn't finish, so 0.16.4 is back.");
  assert.equal(lastLine(undefined), null);
  // An install that worked can carry a note from the computer: it follows the result, as it comes.
  const kept = "The service still uses its older system files.";
  assert.equal(lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.5", to: "0.16.6", ok: true, message: kept }), "Updated from 0.16.5 to 0.16.6. " + kept);
  assert.equal(lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.5", to: "0.16.6", ok: true, message: "" }), "Updated from 0.16.5 to 0.16.6.");

  const since = Date.parse("2026-11-20T20:00:00Z");
  const old = { at: "2026-11-01T00:00:00Z", from: "0.16.2", to: "0.16.3", ok: true };
  const pending = { serverId: "s1", since, from: "0.16.4", to: "0.16.5", before: old.at };
  // While it downloads or restarts there is nothing to say yet.
  assert.deepEqual(afterRestart(pending, update({ status: "restarting", last: old })), { done: false });
  assert.deepEqual(afterRestart(pending, update({ status: "current", current: "0.16.5", last: { at: "2026-11-20T20:01:00Z", from: "0.16.4", to: "0.16.5", ok: true } })), { done: true, ok: true, text: "Updated from 0.16.4 to 0.16.5." });
  assert.deepEqual(afterRestart(pending, update({ status: "current", current: "0.16.5", last: { at: "2026-11-20T20:01:00Z", from: "0.16.4", to: "0.16.5", ok: true, message: "Kept the older system files." } })), { done: true, ok: true, text: "Updated from 0.16.4 to 0.16.5. Kept the older system files." });
  assert.deepEqual(afterRestart(pending, update({ status: "idle", last: { at: "2026-11-20T20:01:00Z", from: "0.16.4", to: "0.16.5", ok: false, message: "Rolled back." } })), { done: true, ok: false, text: "Rolled back." });
  // The two clocks are never compared: a computer whose clock is an hour behind the phone's still
  // has its rollback told in its own words.
  assert.deepEqual(afterRestart(pending, update({ status: "idle", last: { at: "2026-11-20T19:00:00Z", from: "0.16.4", to: "0.16.5", ok: false, message: "Rolled back." } })), { done: true, ok: false, text: "Rolled back." });
  // The `last` shown before this install says nothing about it: the version running decides.
  assert.deepEqual(afterRestart(pending, update({ status: "current", current: "0.16.5", last: old })), { done: true, ok: true, text: "Botkins is now 0.16.5." });
  assert.deepEqual(afterRestart(pending, update({ status: "error", current: "0.16.4", last: old, message: "The update could not be installed." })), { done: true, ok: false, text: "The update could not be installed." });
  // With no `last` before, any `last` is this install's.
  assert.deepEqual(afterRestart({ ...pending, before: undefined }, update({ status: "current", current: "0.16.5", last: { ...old, from: "0.16.4", to: "0.16.5" } })), { done: true, ok: true, text: "Updated from 0.16.4 to 0.16.5." });
  // The restart counts only for the computer it was started on, and not for ever.
  assert.equal(restartPending(pending, "s1", since + 1000), true);
  assert.equal(restartPending(pending, "s2", since + 1000), false);
  assert.equal(restartPending(pending, "s1", since + RESTART_MS + 1), false);
  assert.equal(restartPending(null, "s1", since), false);
  // An install that never starts ends in an error after 10 minutes on the computer, with no `last`:
  // the phone is still waiting then, and says the computer's sentence.
  const never = "The update did not start. On the computer, `botkins update` says why.";
  assert.equal(restartPending(pending, "s1", since + 10 * 60_000 + 5000), true);
  assert.deepEqual(afterRestart(pending, update({ status: "error", current: "0.16.4", message: never })), { done: true, ok: false, text: never });
});

test("while a restart is pending the banner says so for two minutes, then its usual words, and the phone gives up at the end", () => {
  const since = Date.parse("2026-11-20T20:00:00Z");
  const pending = { serverId: "s1", since, from: "0.16.4", to: "0.16.5" };
  assert.deepEqual(restartStep(pending, "s1", since + 1000), { kind: "wait", stage: "restarting" });
  assert.deepEqual(restartStep(pending, "s1", since + RESTART_BANNER_MS - 1), { kind: "wait", stage: "restarting" });
  // After a couple of minutes the banner is "Can't reach … Retry" again.
  assert.deepEqual(restartStep(pending, "s1", since + RESTART_BANNER_MS), { kind: "wait", stage: "waiting" });
  assert.deepEqual(restartStep(pending, "s1", since + RESTART_MS - 1), { kind: "wait", stage: "waiting" });
  // When the wait runs out, the phone says so instead of falling silent.
  assert.deepEqual(restartStep(pending, "s1", since + RESTART_MS), { kind: "gave-up" });
  assert.equal(gaveUpLine("Studio server", false), "Botkins on Studio server hasn't come back since the update started.");
  assert.equal(gaveUpLine("Studio server", true), "The update on Studio server hasn't finished yet.");
  // Another computer in use: the restart is forgotten, and nothing of it shows there.
  assert.deepEqual(restartStep(pending, "s2", since + 1000), { kind: "drop" });
  assert.deepEqual(restartStep(pending, undefined, since + 1000), { kind: "drop" });
});

test("the computer's own sentences are shown whole, the longest note too", () => {
  // The form the terminal host sends with ok: true (#55), at the 300 characters a record allows.
  const reason = "x".repeat(160);
  const note = ("The service's files could not be brought up to date with Botkins 0.16.6 (" + reason + "). On the computer, `botkins doctor` says what to do.").slice(0, 300);
  const line = lastLine({ at: "2026-11-20T20:00:00Z", from: "0.16.5", to: "0.16.6", ok: true, message: note });
  assert.equal(line, "Updated from 0.16.5 to 0.16.6. " + note);
  // On the page, the status row and the "Last update" row have no line limit.
  const page = readFileSync(new URL("../src/features/settings/AppUpdates.tsx", import.meta.url), "utf8");
  assert.match(page, /subtitle=\{line \|\| " "\} subtitleLines=\{0\}/);
  assert.match(page, /title="Last update" subtitle=\{last\} subtitleLines=\{0\}/);
});

test("the computer's page starts afresh for each computer", () => {
  // Host.tsx is the page of every computer, and /settings/desktop is that page for the computer
  // Settings is for: keyed by the computer, it never shows the last computer's update, held switch or
  // "Update and restart" after a switch, and each section on it is keyed by the computer too.
  const page = readFileSync(new URL("../src/features/settings/Host.tsx", import.meta.url), "utf8");
  assert.match(page, /<HostPage key=\{id\} id=\{id\} \/>/);
  for (const section of ["HostConnection", "ScreenAccess", "HostRunning", "Devices"]) assert.match(page, new RegExp("<" + section + " key=\\{[^}]*host\\.id\\}"), section);
  const desktop = readFileSync(new URL("../src/features/settings/Desktop.tsx", import.meta.url), "utf8");
  assert.match(desktop, /<HostPage key=\{id\} id=\{id\} \/>/);
});

test("the link lets the owner's devices make the update calls, with nothing in them but a switch", () => {
  assert.deepEqual(remoteArgs("goBackAppUpdate", ["0.1.0"]), [], "no version goes with going back either");
  assert.deepEqual(remoteArgs("setAppUpdatePreview", [false]), [false]);
  for (const bad of [[], ["true"], [true, "0.19.0-preview.1"]]) assert.throws(() => remoteArgs("setAppUpdatePreview", bad), /on or off/, JSON.stringify(bad));
  for (const method of CALLS) {
    assert.ok(REMOTE_METHODS.has(method), method + " is a phone's call");
    assert.equal(TEAM_METHODS[method], "owner", method + " is the owner's alone");
  }
  // No version, address or channel gets through.
  assert.deepEqual(remoteArgs("installAppUpdate", ["0.99.0", "https://evil.example/botkins.tar.gz"]), []);
  assert.deepEqual(remoteArgs("checkAppUpdate", [{ channel: "beta" }]), []);
  assert.deepEqual(remoteArgs("appUpdateStatus", [1]), []);
  assert.deepEqual(remoteArgs("setAppUpdateAuto", [true]), [true]);
  assert.deepEqual(remoteArgs("setAppUpdateAuto", [false]), [false]);
  for (const bad of [[], ["true"], [1], [true, false], [{ on: true }], [null]]) assert.throws(() => remoteArgs("setAppUpdateAuto", bad), /on or off/, JSON.stringify(bad));
  // A team member's device is refused every one of them.
  const team = { roles: [{ id: "r_admin", name: "Admin", perms: { agents: ["view", "chat", "create", "manage"], today: [], skills: [], mcp: [], plugins: [], settings: ["view", "manage"] }, bots: "all" }], groups: [{ id: "g_x", name: "X", roleId: "r_admin" }], members: [{ id: "m_1", name: "Sam", groupId: "g_x" }] };
  const member = { kind: "member", memberId: "m_1", name: "Sam", groupId: "g_x" };
  for (const method of CALLS) assert.match(authorize(member, team, method, argsOf(method)), /owner/i, method);
  assert.equal(authorize({ kind: "owner" }, team, "installAppUpdate", []), "");
});

/** A computer with one paired phone whose notifications are on, and a stand-in for the relay's push route. */
async function withPush() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-update-")));
  folders.push(dir);
  const sent: any[] = [];
  let down = false;
  const relay = (async (_url: string, init: any) => {
    if (down) return new Response("", { status: 503 });
    const items = JSON.parse(JSON.parse(init.body).sends);
    sent.push(...items);
    return new Response(JSON.stringify({ results: items.map(() => ({ status: 200 })) }), { status: 200 });
  }) as unknown as typeof fetch;
  const link = new LinkHost({ dir, backend: new MockBackend({ speed: 0.01 }), port: 0, extraHosts: ["127.0.0.1"], searchPath: [], relay: false, fetch: relay });
  (link as any).relayUrl = () => "https://relay.test";
  await link.setEnabled(true);
  link.setName("Studio server");
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  await client.call("link.push.register", { token: "ab".repeat(32), env: "production" }, {});
  return { link, client, paired, sent, relayDown: (on: boolean) => void (down = on), settle: () => delay(80), stop: async () => (client.stop(), await link.stop()) };
}
function unseal(paired: Pairing, b: string) {
  const deviceKey = hkdf(agree(unb64u(paired.secretKey), unb64u(paired.serverKey)), utf8(paired.deviceId), "botkins/device/v1");
  const key = hkdf(deviceKey, utf8(paired.deviceId), "botkins/push/v1");
  const bytes = new Uint8Array(Buffer.from(b, "base64"));
  return JSON.parse(fromUtf8(open(key, bytes.subarray(0, 12), bytes.subarray(12), "botkins-push-v1")));
}

test("a newer Botkins is told to the owner's phone once per version, sealed, under the computer's name", async () => {
  const { link, client, paired, sent, settle, stop } = await withPush();
  try {
    assert.equal(link.push.updateAvailable("0.16.5"), 1);
    await settle();
    assert.equal(sent.length, 1);
    const [alert] = sent;
    // What Apple and the relay see: a generic line. What the phone shows: the computer's name and the version.
    assert.deepEqual(alert.payload.aps.alert, { title: "Botkins", body: "An update is available" });
    assert.equal(alert.payload.aps["thread-id"], undefined);
    assert.equal(typeof alert.collapse, "string");
    assert.deepEqual(unseal(paired, alert.payload.b), { t: "Studio server", m: "Botkins 0.16.5 is available.", k: "update" });
    // Once per version, also after the phone registers again; a newer one is told; a non-version never.
    assert.equal(link.push.updateAvailable("0.16.5"), 0);
    await client.call("link.push.register", { token: "ab".repeat(32), env: "production" }, {});
    assert.equal(link.push.updateAvailable("v0.16.5"), 0);
    assert.equal(link.push.updateAvailable("0.16.6"), 1);
    for (const bad of ["", "latest", "1.2", "0.16.7; rm -rf /", null]) assert.equal(link.push.updateAvailable(bad), 0, String(bad));
    // The phone's own choice turns it off.
    await client.call("link.push.prefs", { updates: false });
    assert.equal(link.push.updateAvailable("0.16.8"), 0);
    // A phone registered before the choice existed counts as wanting it.
    const record = link.store.push(paired.deviceId);
    const { updates: _gone, ...older } = record.prefs;
    link.store.setPush(paired.deviceId, { ...record, prefs: older });
    assert.equal(link.push.updateAvailable("0.16.9"), 1);
  } finally {
    await stop();
  }
});

test("a team member's device never hears of an update", async () => {
  const { link, sent, settle, stop } = await withPush();
  try {
    const member = link.store.addDevice({ name: "Member phone", platform: "ios", publicKey: new Uint8Array(32).fill(7), memberId: "m_1", person: "Sam" });
    link.store.setPush(member.id, { token: "cd".repeat(32), env: "production", prefs: { replies: true, requests: true, routines: true, previews: true, activities: true, updates: true }, activities: {} });
    assert.equal(link.push.updateAvailable("0.17.0"), 1, "the owner's phone only");
    await settle();
    assert.deepEqual(sent.map((item) => item.token), ["ab".repeat(32)]);
  } finally {
    await stop();
  }
});

test("a notice the relay didn't take is sent again at the next check, and two checks close together send it once", async () => {
  const { link, paired, sent, relayDown, settle, stop } = await withPush();
  try {
    relayDown(true);
    assert.equal(link.push.updateAvailable("0.16.5"), 1);
    // Still on its way: a second check sends nothing more.
    assert.equal(link.push.updateAvailable("0.16.5"), 0);
    await settle();
    assert.equal(sent.length, 0);
    assert.equal(link.store.push(paired.deviceId).updateSeen, undefined, "not seen: the relay refused it");
    relayDown(false);
    assert.equal(link.push.updateAvailable("0.16.5"), 1);
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(link.store.push(paired.deviceId).updateSeen, "0.16.5");
    assert.equal(link.push.updateAvailable("0.16.5"), 0);
  } finally {
    await stop();
  }
});

test("a team member's device is refused the update calls by the computer itself", async () => {
  const { link, client, stop } = await withPush();
  let member: LinkClient | undefined;
  try {
    const invite = await client.call<any>("link.team.createInvite", { groupId: "g_everyone", days: 7, maxUses: 1 });
    const target = { hosts: ["127.0.0.1:" + link.port], code: invite.code, serverId: link.status().serverId, serverKey: Buffer.from(link.store.data.keys.publicKey).toString("base64url"), name: link.status().name };
    const started = await startJoin(real, target, { name: "Sam's phone", platform: "ios", kind: "phone" });
    if (started.result.status !== "pending") throw new Error("not pending");
    await client.call("link.team.approve", started.result.requestId);
    const checked = await checkJoin(real, started.attempt);
    if (checked.status !== "approved") throw new Error("not approved");
    member = new LinkClient(checked.pairing, { fetch: real, onParts() {}, onState() {} });
    for (const method of CALLS) await assert.rejects(member.call(method, ...argsOf(method)), /owner/i, method);
    // The owner's own phone is let through.
    assert.equal((await client.call<AppUpdate>("appUpdateStatus")).current, DEMO_VERSION);
  } finally {
    member?.stop();
    await stop();
  }
});

/** The demo computer in one update case, with a paired owner phone. */
async function demo(mode: string) {
  const saved = process.env.BOTKINS_DEV_UPDATE;
  process.env.BOTKINS_DEV_UPDATE = mode;
  const backend = new MockBackend({ speed: 0.01 });
  if (saved === undefined) delete process.env.BOTKINS_DEV_UPDATE;
  else process.env.BOTKINS_DEV_UPDATE = saved;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "botkins-update-demo-")));
  folders.push(dir);
  const link = new LinkHost({ dir, backend, port: 0, extraHosts: ["127.0.0.1"], relay: false });
  await link.setEnabled(true);
  const told: string[] = [];
  let restarts = 0;
  backend.updates.onAvailable = (version: string) => void told.push(version);
  backend.updates.onRestart = async () => void restarts++;
  const paired = await pair(real, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: "Owner phone", platform: "ios" });
  const client = new LinkClient(paired, { fetch: real, onParts() {}, onState() {} });
  const call = <T,>(method: string, ...args: unknown[]) => client.call<T>(method, ...args);
  const until = async (check: (state: AppUpdate) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const state = await call<AppUpdate>("appUpdateStatus");
      if (check(state)) return state;
      await delay(10);
    }
    throw new Error("The demo's update never got there.");
  };
  return { backend, call, until, told, restarts: () => restarts, stop: async () => (client.stop(), await link.stop()) };
}

test("the phone's words for preview builds: what it means, what is saved first, and what going back can't promise", () => {
  const update: AppUpdate = { status: "available", current: "0.18.0", latest: "0.18.1-preview.1", canInstall: true, preview: true };
  assert.equal(updateLine(update), "Preview 0.18.1-preview.1 is available.");
  assert.match(updateLine({ ...update, canInstall: false }), /Get it from Settings › About on the computer, which copies your data first\./);
  assert.match(installQuestion("Studio", update.latest, update.current).message, /restarts to install preview 0\.18\.1-preview\.1\. It saves a copy of your data first\./);
  assert.doesNotMatch(installQuestion("Studio", "0.18.1-preview.2", "0.18.1-preview.1").message, /saves a copy/);
  assert.match(previewLine({ ...update, previewNote: "Preview 0.19.0-preview.1 has no build for this computer yet, so it stays on stable." }), /may have bugs\. Preview 0\.19\.0-preview\.1 has no build/);
  const question = goBackQuestion("Studio", { version: "0.18.0", canInstall: true, warning: "Botkins can't promise that." });
  assert.deepEqual(question, { title: "Go back to Botkins 0.18.0 on Studio?", message: "Botkins on Studio restarts. Botkins can't promise that." });
});

test("a preview with a plain version is one because the computer says so", () => {
  const update: AppUpdate = { status: "available", current: "0.18.2", latest: "0.18.3", latestIsPreview: true, currentIsPreview: false, canInstall: true, preview: true };
  assert.equal(updateLine(update), "Preview 0.18.3 is available.");
  assert.equal(updateLine({ ...update, latestIsPreview: false }), "Version 0.18.3 is available.");
  assert.match(installQuestion("Studio", update.latest, update.current, update).message, /restarts to install preview 0\.18\.3\. It saves a copy of your data first\./);
  assert.doesNotMatch(installQuestion("Studio", "0.18.4", "0.18.3", { latestIsPreview: true, currentIsPreview: true }).message, /saves a copy/);
  assert.match(installQuestion("Studio", "0.18.3", "0.18.2", { latestIsPreview: false, currentIsPreview: false }).message, /restarts to install version 0\.18\.3\./);
});

test("the page says how the copy of the data goes, and keeps saying that there is none until it is dismissed", async () => {
  assert.equal(copyLine(update({}), "Studio"), null);
  assert.match(copyLine(update({ dataCopy: { state: "saving" } }), "Studio") ?? "", /is copying your data from the version before on Studio\. You can go on working\./);
  assert.equal(copyLine(update({ backup: "/older", dataCopy: { state: "failed", message: "There is not enough room." } }), "Studio"), "There is not enough room.");
  assert.equal(copyLine(update({ backup: "/data/before-preview/0.18.2" }), "Studio"), "A copy of your earlier data is on Studio: /data/before-preview/0.18.2");
  const demo = new DemoUpdates(new MockBackend({ speed: 0.01 }), "moved");
  assert.equal((await demo.check()).dataCopy?.state, "failed", "a check doesn't take the notice away");
  assert.deepEqual([demo.status().back?.version, demo.status().back?.warning], [DEMO_BEFORE, undefined]);
  assert.equal(demo.dismissCopy().dataCopy, undefined);
});

test("the demo goes back from a preview, warned first, and switches preview builds", async () => {
  const demo = new DemoUpdates(new MockBackend({ speed: 0.01 }), "preview");
  assert.deepEqual([demo.status().preview, demo.status().current, (await demo.check()).back?.version], [false, DEMO_PREVIEW, DEMO_LATEST]);
  assert.match(demo.status().back?.warning ?? "", /can't promise/);
  assert.equal(demo.setPreview(true).back, undefined, "switched on, there is nothing to go back from");
  demo.setPreview(false);
  assert.equal(demo.goBack().status, "restarting");
  await delay(30);
  assert.deepEqual([demo.status().current, demo.status().back], [DEMO_LATEST, undefined]);
});

test("the demo installs an update from the phone, restarts, and says how it went", async () => {
  const { backend, call, until, told, restarts, stop } = await demo("available");
  try {
    assert.ok(backend.capabilities.includes("app-update-v1"));
    const first = await call<AppUpdate>("appUpdateStatus");
    assert.deepEqual(first, { status: "available", current: DEMO_VERSION, latest: DEMO_LATEST, canInstall: true, auto: false, preview: false });
    assert.equal((await call<AppUpdate>("setAppUpdateAuto", true)).auto, true);
    await assert.rejects(call("setAppUpdateAuto", "yes"), /on or off/);
    // A check that finds the newer version tells the phones (link.push.updateAvailable on the real one).
    assert.equal((await call<AppUpdate>("checkAppUpdate")).status, "available");
    assert.deepEqual(told, [DEMO_LATEST]);
    assert.equal((await call<AppUpdate>("installAppUpdate")).status, "downloading");
    const done = await until((state) => !!state.last);
    assert.equal(restarts(), 1, "the link was restarted");
    assert.equal(done.current, DEMO_LATEST);
    assert.equal(done.status, "current");
    assert.deepEqual({ ...done.last, at: undefined }, { at: undefined, from: DEMO_VERSION, to: DEMO_LATEST, ok: true });
    assert.equal(backend.info().version, DEMO_LATEST);
    await assert.rejects(call("installAppUpdate"), /no update to install/);
  } finally {
    await stop();
  }
});

test("the demo's other cases: a rollback, a copy that can't install, a failed check, up to date, and off", async () => {
  const rollback = await demo("rollback");
  try {
    await rollback.call("installAppUpdate");
    const ended = await rollback.until((state) => !!state.last);
    assert.equal(ended.last?.ok, false);
    assert.equal(ended.current, DEMO_VERSION);
    assert.match(lastLine(ended.last) ?? "", /didn't stay up/);
  } finally {
    await rollback.stop();
  }
  const cannot = await demo("cannot");
  try {
    const state = await cannot.call<AppUpdate>("appUpdateStatus");
    assert.equal(state.canInstall, false);
    assert.equal(state.auto, undefined, "a copy that can't install has no switch");
    assert.match(updateLine(state), /docker compose pull/);
    await assert.rejects(cannot.call("installAppUpdate"), /docker compose pull/);
    await assert.rejects(cannot.call("setAppUpdateAuto", true), /can't install updates by itself/);
  } finally {
    await cannot.stop();
  }
  const failing = await demo("error");
  try {
    assert.equal((await failing.call<AppUpdate>("checkAppUpdate")).message, "GitHub did not say which release is the latest: it could not be reached (ENOTFOUND). Try again later.");
    assert.deepEqual(failing.told, []);
  } finally {
    await failing.stop();
  }
  const current = await demo("current");
  try {
    assert.equal(updateLine(await current.call<AppUpdate>("checkAppUpdate")), "You’re up to date.");
  } finally {
    await current.stop();
  }
  const off = await demo("off");
  try {
    assert.ok(!off.backend.capabilities.includes("app-update-v1"));
  } finally {
    await off.stop();
  }
});
