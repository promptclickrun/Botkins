import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { remoteArgs } from "../link-host/methods.mjs";
import { authorize } from "../link-host/team.mjs";
import { cliUpdateLine, providerBadge, providerLine } from "../src/features/models/status";
import type { ProviderStatus } from "../src/link/types";

const fetcher = fetch as unknown as FetchLike;

function tempDir(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-mobile-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function pairClient(host: LinkHost, name: string) {
  const { code } = host.startPairing();
  const pairing = await pair(fetcher, { hosts: ["127.0.0.1:" + host.port], code }, { name, platform: "ios", person: "Owner" });
  let latestMeta: { capabilities?: string[] } | undefined;
  let latestRevs: { providers?: number } | undefined;
  const ready = Promise.withResolvers<void>();
  const client = new LinkClient(pairing, {
    fetch: fetcher,
    onState() {},
    onParts(parts) {
      if (parts.meta) latestMeta = parts.meta;
      if (parts.revs) latestRevs = parts.revs;
      ready.resolve();
    },
  });
  client.start();
  await ready.promise;
  return { client, getMeta: () => latestMeta, getRevs: () => latestRevs };
}

test("Link end-to-end: models-refresh-v1 and provider-cli-update-v1 capabilities, revision bump, and owner gating", async (t) => {
  const backend = new MockBackend({ speed: 0.01 });
  const host = new LinkHost({ relay: false, dir: tempDir(t), backend, port: 0, extraHosts: ["127.0.0.1"] });
  await host.setEnabled(true);
  t.after(() => host.stop());

  const { client, getMeta, getRevs } = await pairClient(host, "Owner iPhone");
  t.after(() => client.stop());

  const caps = getMeta()?.capabilities ?? [];
  assert.ok(caps.includes("models-refresh-v1"), "advertises models-refresh-v1");
  assert.ok(caps.includes("provider-cli-update-v1"), "advertises provider-cli-update-v1");

  const revBefore = getRevs()?.providers ?? 0;

  // Owner refreshes all models -> bumps providers revision
  const allRefreshed = await client.call("models", { refresh: true });
  assert.ok(Array.isArray(allRefreshed) && allRefreshed.length > 0);
  await new Promise((r) => setTimeout(r, 80));
  const revAfterAll = getRevs()?.providers ?? revBefore;
  assert.ok(revAfterAll > revBefore, "models({ refresh: true }) bumps providers revision");

  // Owner refreshes single provider
  const singleRefreshed = await client.call("models", { refresh: true, provider: "codex" });
  assert.ok(Array.isArray(singleRefreshed) && singleRefreshed.length > 0);

  // Unknown provider rejects cleanly
  await assert.rejects(() => client.call("models", { refresh: true, provider: "unknown-provider" }), /Unknown model provider/);

  // Owner triggers provider CLI update
  const upd = await client.call("updateProviderCli", "codex");
  assert.equal((upd as { id: string }).id, "codex");
  await new Promise((r) => setTimeout(r, 80));
  assert.ok((getRevs()?.providers ?? 0) > revAfterAll, "updateProviderCli bumps providers revision");

  // Invalid args rejected at Link boundary
  assert.throws(() => remoteArgs("models", [{ extra: true }]), /Invalid model list options/);
  assert.throws(() => remoteArgs("models", [{ refresh: 1 }]), /Choose whether to refresh models/);
  assert.throws(() => remoteArgs("updateProviderCli", [""]), /Choose a valid model provider/);

  // Member authorization: cached models() allowed, refresh & updateProviderCli refused
  const team = {
    roles: [{ id: "viewer", name: "Viewer", perms: { agents: ["view"] } }],
    groups: [{ id: "g1", name: "Viewers", roleId: "viewer" }],
    members: [{ id: "mem1", name: "Alex", groupId: "g1" }],
  };
  const member = { kind: "member", memberId: "mem1" };
  assert.equal(authorize(member, team, "models", []), "");
  assert.match(authorize(member, team, "models", [{ refresh: true }]), /Only the owner can refresh models/);
  assert.ok(authorize(member, team, "updateProviderCli", ["codex"]));
});

test("Mobile provider status presentation for CLI updates and wait-for-idle state", () => {
  const base: ProviderStatus = {
    id: "codex",
    name: "ChatGPT",
    description: "Your ChatGPT plan, through the Codex CLI.",
    enabled: true,
    default: false,
    installed: true,
    version: "0.171.0",
    connected: true,
    account: "user@example.com",
    plan: "Plus",
    signIn: "browser",
    signOut: true,
  };

  assert.equal(cliUpdateLine(base), null);
  assert.deepEqual(providerBadge(base), { label: "Connected", tone: "success" });
  assert.equal(providerLine(base), "user@example.com · Plus");

  const outdated: ProviderStatus = {
    ...base,
    cliUpdate: {
      installedVersion: "0.171.0",
      latestVersion: "0.177.1",
      updateAvailable: true,
      binaryPath: "/usr/local/bin/codex",
      binarySource: "npm",
      canUpdate: true,
      state: "idle",
    },
  };
  assert.equal(cliUpdateLine(outdated), "Update available: 0.171.0 -> 0.177.1");
  assert.deepEqual(providerBadge(outdated), { label: "Update", tone: "accent" });
  assert.equal(providerLine(outdated), "Update available: 0.171.0 -> 0.177.1");

  const waiting: ProviderStatus = {
    ...outdated,
    cliUpdate: { ...outdated.cliUpdate!, state: "waiting-for-idle", message: "Updating when idle..." },
  };
  assert.equal(cliUpdateLine(waiting), "Updating when idle…");
  assert.deepEqual(providerBadge(waiting), { label: "Waiting", tone: "info" });
  assert.equal(providerLine(waiting), "Updating when idle…");

  const updating: ProviderStatus = {
    ...outdated,
    cliUpdate: { ...outdated.cliUpdate!, state: "updating" },
  };
  assert.equal(cliUpdateLine(updating), "Updating…");
  assert.deepEqual(providerBadge(updating), { label: "Updating…", tone: "info" });
});

test("Copilot advertises a bundled SDK update only when the host can install it", () => {
  const copilot: ProviderStatus = {
    id: "copilot",
    name: "GitHub Copilot",
    description: "GitHub Copilot",
    enabled: true,
    default: true,
    installed: true,
    connected: true,
    signIn: "browser",
    signOut: true,
    cliUpdate: { binarySource: "bundled", canUpdate: true, updateAvailable: true, installedVersion: "2.0.1", latestVersion: "2.1.0" },
  };
  assert.equal(providerLine(copilot), "SDK update available: 2.0.1 -> 2.1.0");
  assert.equal(providerBadge(copilot).label, "Update");
  const older = { ...copilot, cliUpdate: { ...copilot.cliUpdate!, canUpdate: false } };
  assert.equal(cliUpdateLine(older), null);
  assert.equal(providerBadge(older).label, "Connected");
});

test("Copilot runtime-only updates show on the phone, with SDK and runtime kept apart", () => {
  const copilot: ProviderStatus = {
    id: "copilot",
    name: "GitHub Copilot",
    description: "GitHub Copilot",
    enabled: true,
    default: true,
    installed: true,
    connected: true,
    signIn: "browser",
    signOut: true,
    cliUpdate: {
      binarySource: "bundled",
      canUpdate: false,
      updateAvailable: true,
      sdkUpdateAvailable: false,
      installedVersion: "2.0.1",
      latestVersion: "2.0.1",
      runtime: { installedVersion: "1.0.1", latestVersion: "1.0.2", source: "system", channel: "stable", updateAvailable: true },
    },
  };
  assert.equal(providerLine(copilot), "Runtime 1.0.1 → 1.0.2");
  assert.equal(providerBadge(copilot).label, "Update");
  const current = { ...copilot, cliUpdate: { ...copilot.cliUpdate!, updateAvailable: false, runtime: { ...copilot.cliUpdate!.runtime!, latestVersion: "1.0.1", updateAvailable: false } } };
  assert.equal(cliUpdateLine(current), null);
  assert.equal(providerBadge(current).label, "Connected");
  const updating = { ...copilot, cliUpdate: { ...copilot.cliUpdate!, state: "updating" as const } };
  assert.equal(cliUpdateLine(updating), "Updating…");
});

test("The phone sends a runtime channel only with one, over Link and to another computer", async (t) => {
  // The Link boundary keeps the provider alone when no channel is given, so older computers keep working.
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot"]), ["copilot"]);
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot", { channel: "prerelease" }]), ["copilot", { channel: "prerelease" }]);
  assert.throws(() => remoteArgs("updateProviderCli", ["copilot", { channel: "beta" }]), /Choose stable or prerelease updates/);
  assert.throws(() => remoteArgs("updateProviderCli", ["codex", { channel: "prerelease" }]), /Choose stable or prerelease updates/);
  assert.throws(() => remoteArgs("updateProviderCli", ["copilot", { channel: "stable", version: "9" }]), /Choose stable or prerelease updates/);
  const backend = new MockBackend({ speed: 0.01 });
  const host = new LinkHost({ relay: false, dir: tempDir(t), backend, port: 0, extraHosts: ["127.0.0.1"] });
  await host.setEnabled(true);
  t.after(() => host.stop());
  const { client } = await pairClient(host, "Owner iPhone");
  t.after(() => client.stop());
  const upd = await client.call("updateProviderCli", "copilot", { channel: "prerelease" });
  assert.equal((upd as { id: string }).id, "copilot");
  await assert.rejects(() => client.call("updateProviderCli", "copilot", { channel: "nightly" }), /Choose stable or prerelease updates/);
});

test("Older host omits models-refresh-v1 and provider-cli-update-v1 capabilities cleanly", async (t) => {
  const prevRefresh = process.env.BOTKINS_DEV_MODELS_REFRESH;
  const prevCli = process.env.BOTKINS_DEV_PROVIDER_CLI_UPDATE;
  process.env.BOTKINS_DEV_MODELS_REFRESH = "off";
  process.env.BOTKINS_DEV_PROVIDER_CLI_UPDATE = "off";
  t.after(() => {
    if (prevRefresh === undefined) delete process.env.BOTKINS_DEV_MODELS_REFRESH;
    else process.env.BOTKINS_DEV_MODELS_REFRESH = prevRefresh;
    if (prevCli === undefined) delete process.env.BOTKINS_DEV_PROVIDER_CLI_UPDATE;
    else process.env.BOTKINS_DEV_PROVIDER_CLI_UPDATE = prevCli;
  });
  const demo = new MockBackend({ speed: 0.01 });
  assert.equal(demo.capabilities.includes("models-refresh-v1"), false);
  assert.equal(demo.capabilities.includes("provider-cli-update-v1"), false);
});

test("Unified secondary host never inherits primary host capabilities or owner role", async () => {
  const { resolveHostCapability, resolveHostMember } = await import("../src/state/unified");
  const capsByHost = new Map<string, string[]>([
    ["host-primary", ["models-refresh-v1", "provider-cli-update-v1"]],
    ["host-secondary", ["models-v2"]],
  ]);
  const metaByHost = new Map<string, { you?: { kind?: string } }>([
    ["host-primary", { you: { kind: "owner" } }],
    ["host-secondary", { you: { kind: "member" } }],
  ]);

  assert.equal(
    resolveHostCapability({
      name: "models-refresh-v1",
      hostId: null,
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeCaps: ["models-refresh-v1", "provider-cli-update-v1"],
      capsForHost: (id) => capsByHost.get(id),
    }),
    false,
    "secondary host without capability must not inherit primary when hostId is null",
  );
  assert.equal(
    resolveHostCapability({
      name: "provider-cli-update-v1",
      hostId: undefined,
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeCaps: ["models-refresh-v1", "provider-cli-update-v1"],
      capsForHost: (id) => capsByHost.get(id),
    }),
    false,
  );
  assert.equal(
    resolveHostCapability({
      name: "models-refresh-v1",
      hostId: "host-primary",
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeCaps: ["models-refresh-v1"],
      capsForHost: (id) => capsByHost.get(id),
    }),
    true,
  );
  assert.equal(
    resolveHostMember({
      hostId: null,
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeMember: false,
      metaForHost: (id) => metaByHost.get(id),
    }),
    true,
    "member on secondary host must not inherit primary owner role",
  );
  assert.equal(
    resolveHostMember({
      hostId: "host-primary",
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeMember: false,
      metaForHost: (id) => metaByHost.get(id),
    }),
    false,
  );
  assert.equal(
    resolveHostMember({
      hostId: "host-unloaded",
      unified: true,
      primaryHostId: "host-primary",
      settingsHost: "host-secondary",
      activeMember: false,
      metaForHost: (id) => metaByHost.get(id),
    }),
    true,
    "unloaded secondary host fails closed as member",
  );
});
