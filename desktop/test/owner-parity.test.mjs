// An owner's paired device does what the computer's own window does ("If I'm on a trusted device,
// everything should work": the owner, 2026-12-05). desktop/owner-calls.mjs sends the window's calls to
// the other computer by the link's own names; the link refuses a member every one of them.
//
// Here: every call the window makes is sent, kept here with a reason, or kept for this window (the
// regression this guards against is a call that silently says "can only be done on X itself");
// a member is refused every owner call; a real host behind a real link answers an owner's window with
// labels and states only, never a value, for its password managers and saved credentials; and the
// phone's own credentials screen uses exactly the link calls this window's page is sent through.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { authorize, OWNER_DEVICE_ONLY, TEAM_METHODS } from "../desktop/link/team.mjs";
import { OWNER_REMOTE_METHODS, REMOTE_METHODS, nodeArgs, remoteArgs } from "../desktop/link/methods.mjs";
import { drivers } from "../desktop/link/managers.mjs";
import { DIALOG_CALLS, LIVE_CALLS, LOCAL_ONLY, OWNER_CALLS, SHARED_CALLS, ownerArgs, ownerRoute } from "../desktop/owner-calls.mjs";
import { HERE, REMOTE_HOSTS, RemoteHosts } from "../desktop/remotehosts.mjs";
import { trialToolDirs } from "../desktop/savedcredentials.mjs";
import { SHELL_CALLS } from "../desktop/shell/routes.mjs";
import * as lib from "../desktop/remote/link-client.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Every `api.<name>` / `window.botkins.<name>` / `api["<name>"]` the window's code calls. */
function windowCalls() {
  const names = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(tsx?|mts)$/.test(entry) && !entry.endsWith(".d.ts")) {
        for (const m of readFileSync(path, "utf8").matchAll(/\b(?:api|window\.botkins)\s*\??\s*\.\s*([A-Za-z_$][\w$]*)\b|\b(?:api|window\.botkins)\s*\??\.?\s*\[\s*"([^"]+)"\s*\]/g)) {
          const name = m[1] ?? m[2];
          if (!names.has(name)) names.set(name, path.slice(root.length));
        }
      }
    }
  };
  walk(join(root, "src"));
  return names;
}
/** The bridge's own names (desktop/preload.cjs): a name the window uses that isn't one of them is a property of something else. */
function bridgeNames() {
  const text = readFileSync(join(root, "desktop/preload.cjs"), "utf8");
  const list = text.slice(text.indexOf("for (const name of ["), text.indexOf("api[name] = (...args)"));
  const names = new Set([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  for (const m of text.matchAll(/^api\.([A-Za-z]+)\s*=/gm)) names.add(m[1]);
  return names;
}
/** What remotehosts.mjs answers itself, from what the other computer already sent (no call there). */
const ANSWERED_HERE = ["chatPeople", "savedCredentials", "voiceSettings", "speak", "previewLiveVoice", "inviteToChat", "removeFromChat", "voiceOptions", "stepDetail"];

/** The dock came with the Rust host: its calls are the shell's own, and the JavaScript host's tables, which are frozen, don't name them. */
const DOCK = new Set([...SHELL_CALLS.filter((name) => name.startsWith("dock")), "onDockState"]);

test("every call the window makes is sent to the computer in use, opens its dialog here, or stays here with a reason", () => {
  const bridge = bridgeNames();
  const missing = [];
  for (const [name, where] of windowCalls()) {
    if (!bridge.has(name)) continue; // `api.label` in keyedProviders.ts, an editor's own `api.markdownUpdated`, …
    const sent = name.startsWith("link.") || REMOTE_METHODS.has(name) || !!ownerRoute(name) || ANSWERED_HERE.includes(name);
    // Rust-only main window call. It checks the paired host, then changes the local device.
    const here = HERE.has(name) || name === "localDevice" || DOCK.has(name) || Object.hasOwn(LOCAL_ONLY, name) || Object.hasOwn(DIALOG_CALLS, name) || Object.hasOwn(LIVE_CALLS, name);
    if (!sent && !here) missing.push(name + " (" + where + ")");
  }
  assert.deepEqual(missing, [], "send each to the computer in use (desktop/owner-calls.mjs) or list it in LOCAL_ONLY with its reason");
  // A reason is a sentence, and a call is never both sent and kept here.
  for (const [name, reason] of Object.entries(LOCAL_ONLY)) {
    assert.ok(typeof reason === "string" && reason.length > 20, name + " has a reason");
    assert.ok(!ownerRoute(name) && !REMOTE_METHODS.has(name), name + " is not also sent");
  }
  // A dialog call moves its file by a call the other computer takes.
  for (const [name, through] of Object.entries(DIALOG_CALLS)) assert.ok(REMOTE_METHODS.has(through), name + " goes through " + through);
});

test("every owner call is the owner's alone on the other computer: a member is refused each one, in plain words", () => {
  const team = { members: [{ id: "m_avery", name: "Avery", groupId: "g_everyone" }], groups: [{ id: "g_everyone", name: "Everyone", roleId: "r_admin" }], roles: [{ id: "r_admin", name: "Admin", perms: { agents: ["view", "chat", "create", "manage", "delete"], today: ["view", "use", "create", "manage", "delete"], skills: ["read", "use", "create", "manage", "delete"], mcp: ["view", "use", "create", "manage", "delete"], plugins: ["view", "use", "install", "manage", "uninstall"], settings: ["view", "manage"] }, bots: "all" }], invites: [], requests: [], chats: {} };
  const member = { kind: "member", memberId: "m_avery", name: "Avery", groupId: "g_everyone" };
  // Even an Admin role: these change the computer itself, its secrets, its devices and its team.
  for (const call of OWNER_CALLS) {
    const { name } = ownerRoute(call);
    assert.equal(TEAM_METHODS[name], "owner", name + " is the owner's alone");
    assert.equal(authorize(member, team, name, []), "Only the owner can do that.", name + " is refused a member");
    assert.equal(authorize({ kind: "owner" }, team, name, []), "", name + " is the owner's");
  }
  // The few a member's window sends too are decided by the member's role there, never given to everyone.
  for (const call of SHARED_CALLS) assert.ok(Array.isArray(TEAM_METHODS[ownerRoute(call).name]), call + " follows the member's role");
  // A gadget is the owner's too, but never runs the computer's node host or its phone access.
  for (const name of OWNER_DEVICE_ONLY) assert.match(authorize({ kind: "owner" }, team, name, [], { gadget: true }), /phone or computer/, name);
  assert.ok(OWNER_REMOTE_METHODS.every((name) => OWNER_DEVICE_ONLY.has(name)));
});

test("the node host's calls are cut to their shape before the computer sees them", () => {
  assert.deepEqual(nodeArgs("nodeSetExecMode", ["ask"]), ["ask"]);
  assert.throws(() => nodeArgs("nodeSetExecMode", ["root"]), /deny, allowlist, ask or full/);
  assert.deepEqual(nodeArgs("nodePause", [true]), [true]);
  assert.throws(() => nodeArgs("nodePause", ["yes"]), /on or off/);
  assert.deepEqual(nodeArgs("nodeAddAllowlistRule", [{ pattern: "git status", botId: "*", extra: "dropped" }]), [{ pattern: "git status", botId: "*" }]);
  assert.deepEqual(nodeArgs("nodeRevokeGrant", [null]), []);
  assert.deepEqual(nodeArgs("nodeSetup", [{ name: " Studio " }]), [{ name: "Studio" }]);
  assert.throws(() => nodeArgs("nodeConvertRun", [{ nodeName: "x", runAs: "root" }]), /conversion choices/);
  assert.deepEqual(nodeArgs("nodeConvertRun", [{ nodeName: "Studio", botActions: { pip: "keep" } }]), [{ nodeName: "Studio", botActions: { pip: "keep" } }]);
  assert.deepEqual(nodeArgs("resetVault", ["anything"]), []);
});

test("a master password goes only as the link's { password }", () => {
  assert.deepEqual(ownerArgs("unlockPasswordManager", ["bitwarden", "pw"]), ["bitwarden", { password: "pw" }]);
  assert.deepEqual(ownerRoute("unlockPasswordManager"), { name: "link.credentials.unlock", capability: "credentials-v1" });
});

// ── Against a real host ─────────────────────────────────────────────────────────────────────────

const BW_PASSWORD = "standin-master-pass";
const VALUE = "sk-remote-VALUE-0123456789";
// Bitwarden: locked until `unlock` gets the right password (in its environment, never on its command line).
const BW = `
echo "$*" >> "$STATE/bw.log"
case "$*" in
  "--version --nointeraction") echo 2024.9.0 ;;
  "status --nointeraction") if [ -f "$STATE/unlocked" ]; then echo '{"status":"unlocked","userEmail":"someone@example.com"}'; else echo '{"status":"locked","userEmail":"someone@example.com"}'; fi ;;
  "unlock --passwordenv BW_PASSWORD --raw --nointeraction") [ "$BW_PASSWORD" = "${BW_PASSWORD}" ] || exit 1; touch "$STATE/unlocked"; printf %s session-standin ;;
  "lock --nointeraction") rm -f "$STATE/unlocked" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
function bwTool(t) {
  const base = tempDir(t, "botkins-tools-");
  const dir = join(base, "bin");
  const state = join(base, "state");
  mkdirSync(dir);
  mkdirSync(state);
  writeFileSync(join(dir, "bw"), '#!/bin/sh\nSTATE="' + state + '"\n' + BW, { mode: 0o755 });
  return { dir, log: () => readFileSync(join(state, "bw.log"), "utf8") };
}

/**
 * Proton Pass, standing in for its pinned CLI and sign-in (the link's setup driver: status, run, and the setup calls).
 * Installs, asks which vaults to share, then answers items with a value that must never leave the computer.
 */
class StandInProton {
  state = "missing";
  jobs = new Map();
  vaults = [{ id: "v-personal", name: "Personal", suggested: true }];
  status() {
    return { id: "protonpass", name: "Proton Pass", state: this.state, setup: true, install: { url: "https://proton.me/pass/download" }, ...(this.state !== "missing" && { version: "1.0.0", source: "managed" }) };
  }
  record() {
    return undefined;
  }
  run(makeArgs, vaultId) {
    const args = makeArgs(vaultId);
    if (!this.shared) throw new Error("Not shared with Botkins.");
    if (args[0] === "vault") return JSON.stringify(this.shared);
    const item = { id: "item-1", title: "Example service", username: "demo" };
    if (args[1] === "list") return JSON.stringify({ items: [item], folders: [] });
    if (args.some((arg) => arg.startsWith("--field="))) return "demo-value";
    return JSON.stringify({ ...item, password: "demo-value" });
  }
  call(method, input = {}) {
    if (method === "protonPassInstallPlan") return { version: "1.0.0", url: "https://proton.me/download/pass-cli", sha256: "a".repeat(64), sizeBytes: 1, destination: "/stand-in" };
    if (method === "protonPassInstall" || method === "protonPassSignInStart") {
      const session = "s-" + this.jobs.size;
      const kind = method === "protonPassInstall" ? "install" : "sign-in";
      this.jobs.set(session, { kind, events: kind === "install" ? [] : [{ type: "choose-vaults", vaults: this.vaults }], done: kind === "install" });
      this.state = kind === "install" ? "signed-out" : "signing-in";
      return { session };
    }
    const job = this.jobs.get(input.session);
    if (method === "protonPassSignInRead") return { events: job.events.slice(input.after ?? 0), done: job.done, next: job.events.length };
    if (method === "protonPassSignInInput") {
      this.shared = this.vaults.filter((vault) => input.vaultIds.includes(vault.id));
      this.state = "ready";
      job.done = true;
      return {};
    }
    return {};
  }
}

/** A computer with a real link, its phone link on, a Proton Pass that is set up for show, and a stand-in Bitwarden. */
async function host(t) {
  const listeners = new Set();
  const ws = new Workspace(tempDir(t), fakeClient().client, () => listeners.forEach((fn) => fn()));
  const demo = { protonDemo: new StandInProton() };
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    managerSearchPath: [],
    backend: {
      info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }),
      capabilities: [REMOTE_HOSTS],
      protonDemo: demo.protonDemo,
      snapshot: () => ws.snapshot(),
      call: async () => {
        throw new Error("not used here");
      },
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    },
  });
  t.after(() => link.stop());
  await link.start();
  await link.setEnabled(true);
  const bw = bwTool(t);
  link.credentials.drivers = new Map(drivers({ dirs: trialToolDirs(bw.dir), proton: () => demo.protonDemo }).map((driver) => [driver.id, driver]));
  link.credentials.statuses = null;
  return { ws, link, bw, address: "127.0.0.1:" + link.status().port };
}
function client(t, device = { name: "Laptop", platform: "darwin" }) {
  const remote = new RemoteHosts({ file: join(tempDir(t), "remote-hosts.json"), protect: null, lib, device });
  t.after(() => remote.stop());
  return remote;
}
const until = async (what, check, ms = 15000) => {
  const limit = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > limit) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
};
/** No value in what came back. */
const clean = (value, ...secrets) => {
  const text = JSON.stringify(value ?? null);
  for (const secret of secrets) assert.ok(!text.includes(secret), "a value came back: " + text);
  return value;
};

test("an owner's computer uses the other computer's password managers and saved credentials, and sees labels only", async (t) => {
  const a = await host(t);
  const remote = client(t);
  const { id } = await remote.pair({ address: a.address, code: a.link.startPairing().code });
  remote.use(id);
  await until("the host to answer", () => remote.state === "online" && remote.parts.meta);
  const call = (name, ...args) => remote.call(name, args);

  // The managers load: none stays at "Checking…", and none is refused as "that computer's own".
  const managers = await call("passwordManagers", true);
  assert.deepEqual(managers.map((m) => m.id).sort(), ["bitwarden", "onepassword", "protonpass"]);
  assert.equal(managers.find((m) => m.id === "bitwarden").state, "locked");

  // Proton Pass is set up through the computer, its prompts read back here, until it says Ready.
  const plan = await call("protonPassInstallPlan");
  const installing = await call("protonPassInstall", { sha256: plan.sha256 });
  await until("Proton Pass to install", async () => (await call("protonPassSignInRead", { session: installing.session })).done || (await call("protonPassSignInRead", { session: installing.session })).done);
  const signing = await call("protonPassSignInStart", {});
  const prompt = await until("the vault question", async () => (await call("protonPassSignInRead", { session: signing.session, after: 0 })).events.find((e) => e.type === "choose-vaults"));
  await call("protonPassSignInInput", { session: signing.session, vaultIds: [prompt.vaults[0].id] });
  const proton = (await call("passwordManagers", true)).find((m) => m.id === "protonpass");
  assert.equal(proton.state, "ready");
  // Its items come as titles and field labels, never a value.
  const [vault] = await call("passwordManagerVaults", "protonpass");
  const items = clean(await call("passwordManagerItems", "protonpass", vault.id), "demo-value");
  assert.ok(items.length > 0);
  const item = clean(await call("passwordManagerItem", "protonpass", vault.id, items[0].id), "demo-value");
  assert.ok(item.fields.some((f) => f.secret));

  // Bitwarden unlocks with the master password typed here: it went to the tool's environment, and nothing came back with it.
  const unlocked = clean(await call("unlockPasswordManager", "bitwarden", BW_PASSWORD), BW_PASSWORD, "session-standin");
  assert.equal(unlocked.state, "ready");
  assert.ok(!a.bw.log().includes(BW_PASSWORD), "never on the tool's command line");
  clean(await call("lockPasswordManager", "bitwarden"), "session-standin");

  // A credential typed here is saved there; Check reads it there; the answers name it and never hold it.
  const savedId = clean(await call("saveSavedCredential", { name: "Deploy key", kind: "api-key", value: VALUE }), VALUE);
  assert.match(savedId, /^cred-/);
  assert.deepEqual(clean(await call("checkSavedCredential", savedId), VALUE), { ok: true });
  // A linked Proton field is read on demand there; Check works on it as well.
  const linked = await call("linkPasswordManagerField", { manager: "protonpass", vaultId: vault.id, itemId: items[0].id, fieldId: item.fields.find((f) => f.secret).id, name: "Example login" });
  assert.deepEqual(clean(await call("checkSavedCredential", linked), "demo-value"), { ok: true });
  // What the window lists comes from the parts the computer already sends: labels, never values.
  await until("the list to have both", () => (remote.parts.credentials ?? []).length === 2);
  clean(await call("savedCredentials"), VALUE, "demo-value");
  await call("removeSavedCredential", savedId);
  await until("the list to lose one", () => (remote.parts.credentials ?? []).length === 1);
});

test("a member's window is refused the owner's calls here, before anything is sent, and by the computer too", async (t) => {
  const a = await host(t);
  const remote = client(t, { name: "Avery's laptop", platform: "darwin" });
  const invite = await a.link.createInvite({ groupId: "g_everyone", days: 7, maxUses: 1 });
  const { serverKey } = lib.parseJoinUrl(invite.link);
  const pending = await remote.startTeamJoin({ hosts: [a.address], code: invite.code, serverId: a.link.status().serverId, serverKey, name: "Studio" });
  await a.link.approve(a.link.team().requests[0].id);
  assert.equal((await remote.checkTeamJoin(pending.id)).status, "approved");
  remote.use(remote.list()[0].id);
  await until("the member's view", () => remote.state === "online" && remote.parts.meta);
  for (const name of ["passwordManagers", "unlockPasswordManager", "saveSavedCredential", "team", "startPhonePairing", "nodeSetup", "resetVault", "setVoiceKey", "walletProfile", "walletSaveProfile", "shopWalletStatus", "shopWalletAction"])
    await assert.rejects(remote.call(name, []), { message: "Only the owner can do that." }, name);
  // Sent around the window's guard, the computer refuses as well.
  await assert.rejects(remote.client.call("link.credentials.unlock", "bitwarden", { password: "x" }), /Only the owner/);
  await assert.rejects(remote.client.call("nodeSetup", {}), /Only the owner/);
  await assert.rejects(remote.client.call("link.host.status"), /Only the owner/);
  await assert.rejects(remote.client.call("walletProfile"), /Only the owner/);
  await assert.rejects(remote.client.call("walletSaveProfile", {}), /Only the owner/);
  await assert.rejects(remote.client.call("shopWalletStatus"), /Only the owner/);
  await assert.rejects(remote.client.call("shopWalletAction", { action: "grant", shop: "example.com", currency: "USD", limit: 100, perOrder: 100, period: "total" }), /Only the owner/);
});

test("an owner's computer manages the other computer's phones, relay and team, and an older computer says to update it", async (t) => {
  const a = await host(t);
  const remote = client(t);
  const { id } = await remote.pair({ address: a.address, code: a.link.startPairing().code });
  remote.use(id);
  await until("the host to answer", () => remote.state === "online" && remote.parts.meta);
  const view = await remote.call("phoneLink", []);
  assert.equal(view.devices.length, 1);
  assert.equal(view.devices[0].current, true, "this window is marked, so it never removes itself");
  assert.equal(view.screen.permissions.system, false, "the other computer's system permissions aren't this window's to grant");
  assert.ok(!JSON.stringify(view).includes("publicKey") && !JSON.stringify(view).includes("serverId"));
  const pairing = await remote.call("startPhonePairing", []);
  assert.match(pairing.pairing.code, /^[A-Z0-9]+$/);
  assert.ok(pairing.pairing.qr.d.length > 10, "the QR code is drawn here");
  await remote.call("cancelPhonePairing", []);
  assert.equal((await remote.call("setPhoneRelay", [false])).relay.enabled, false);
  // The team.
  const team = await remote.call("team", []);
  assert.ok(Array.isArray(team.roles) && Array.isArray(team.groups));
  const invite = await remote.call("createTeamInvite", [{ groupId: "g_everyone", days: 7, maxUses: 1 }]);
  assert.match(invite.link, /join/);
  // A computer that doesn't name a call's capability: the window says to update it, never "only on that computer".
  remote.parts.meta = { ...remote.parts.meta, capabilities: remote.parts.meta.capabilities.filter((c) => c !== "owner-host-v1") };
  await assert.rejects(remote.call("phoneLink", []), { message: /^Update .+ to do this from here\.$/ });
  for (const capabilities of [["payments-v1", "credentials-v1", "wallet-profile-v1"], undefined]) {
    remote.parts.meta = { ...remote.parts.meta, capabilities };
    for (const name of ["shopWalletStatus", "shopWalletAction"]) {
      await assert.rejects(remote.call(name, []), { message: /^Update .+ to do this from here\.$/ });
    }
  }
  for (const capabilities of [["payments-v1", "credentials-v1"], undefined]) {
    remote.parts.meta = { ...remote.parts.meta, capabilities };
    for (const name of ["walletProfile", "walletSaveProfile"]) {
      await assert.rejects(remote.call(name, []), { message: /^Update .+ to do this from here\.$/ });
    }
  }
  await assert.rejects(remote.call("openChatPath", []), { message: /^Choose This computer to do that here, or do it on .+\.$/ });
  await assert.rejects(remote.call("noSuchCallYet", []), { message: /^Update .+ to do this from here\.$/ });
});

test("the phone's own credentials screen and this window's page reach the computer by the same link calls", () => {
  const phone = new Set();
  const dir = join(root, "../mobile/src/features/credentials");
  for (const file of readdirSync(dir)) for (const m of readFileSync(join(dir, file), "utf8").matchAll(/"(link\.credentials\.[A-Za-z]+)"/g)) phone.add(m[1]);
  const window = new Set(OWNER_CALLS.map((name) => ownerRoute(name).name).filter((name) => name.startsWith("link.credentials.")));
  // Every call the phone's screen makes, this window's page makes too, and nothing more.
  assert.deepEqual([...phone].sort(), [...window].filter((name) => phone.has(name) || !["link.credentials.copy", "link.credentials.setGrant"].includes(name)).sort());
  for (const name of window) assert.equal(TEAM_METHODS[name], "owner", name);
});

test("consumeProviderResetCredit is owner-device-only, validates inputs strictly, and strips hostId on remote forwarding", () => {
  assert.equal(TEAM_METHODS.consumeProviderResetCredit, "owner");
  assert.ok(OWNER_DEVICE_ONLY.has("consumeProviderResetCredit"));
  assert.deepEqual(ownerRoute("consumeProviderResetCredit"), { name: "consumeProviderResetCredit", capability: "chatgpt-banked-resets-v1" });
  assert.deepEqual(ownerArgs("consumeProviderResetCredit", [{ provider: "codex", idempotencyKey: "k1", hostId: "host-b" }]), [
    { provider: "codex", idempotencyKey: "k1" },
  ]);

  // Valid payloads pass remoteArgs cleanly.
  assert.deepEqual(remoteArgs("consumeProviderResetCredit", [{ provider: "codex" }]), [{ provider: "codex" }]);
  assert.deepEqual(
    remoteArgs("consumeProviderResetCredit", [{ provider: "codex", creditId: "rc_1", idempotencyKey: "uuid-1" }]),
    [{ provider: "codex", creditId: "rc_1", idempotencyKey: "uuid-1" }],
  );

  // Invalid providers, extra keys (including hostId), empty/overlong/control-char IDs and keys are refused.
  assert.throws(() => remoteArgs("consumeProviderResetCredit", []), /banked resets/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "claude" }]), /banked resets/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", hostId: "host-b" }]), /banked resets/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", creditId: "  " }]), /Invalid reset credit ID/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", creditId: "c".repeat(201) }]), /Invalid reset credit ID/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", creditId: "bad\nid" }]), /Invalid reset credit ID/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", idempotencyKey: "" }]), /Invalid idempotency key/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", idempotencyKey: "k".repeat(129) }]), /Invalid idempotency key/);
  assert.throws(() => remoteArgs("consumeProviderResetCredit", [{ provider: "codex", idempotencyKey: "bad\u0000key" }]), /Invalid idempotency key/);
});
