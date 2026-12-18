// The Copilot runtime beside the SDK in the existing provider Update path: status words, the Link
// arguments a phone or another computer may send, unified routing and the terminal's --channel.
import assert from "node:assert/strict";
import test from "node:test";
import * as summary from "../src/shared/providerSummary.ts";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { main as cliMain } from "../cli/main.mjs";

const sdk = { binarySource: "bundled", canUpdate: true, installedVersion: "2.0.1", latestVersion: "2.0.1", checkedAt: 1 };
const runtime = { installedVersion: "1.0.1", latestVersion: "1.0.2", source: "system", channel: "stable", updateAvailable: true };

test("a runtime-only update is actionable even when the SDK is current", () => {
  const cli = { ...sdk, updateAvailable: true, sdkUpdateAvailable: false, runtime };
  assert.equal(summary.hasProviderUpdate(cli), true);
  assert.equal(summary.sdkUpdate(cli), false);
  assert.equal(summary.cliStatus(cli, "copilot"), "Runtime update available");
  assert.equal(summary.pendingUpdates(cli), "Runtime 1.0.1 → 1.0.2");
  // The SDK alone can't be installed here, but the runtime can: the row must still offer Install.
  assert.equal(summary.hasProviderUpdate({ ...cli, canUpdate: false }), true);
});

test("SDK and runtime versions stay distinct, with source and channel", () => {
  const both = { ...sdk, latestVersion: "2.0.2", updateAvailable: true, sdkUpdateAvailable: true, runtime };
  assert.equal(summary.cliStatus(both, "copilot"), "SDK and runtime updates available");
  assert.equal(summary.pendingUpdates(both), "SDK 2.0.1 → 2.0.2 · Runtime 1.0.1 → 1.0.2");
  const current = { ...sdk, updateAvailable: false, sdkUpdateAvailable: false, runtime: { ...runtime, latestVersion: "1.0.1", updateAvailable: false } };
  assert.equal(summary.cliStatus(current, "copilot"), "SDK and runtime are up to date");
  assert.equal(summary.hasProviderUpdate(current), false);
  assert.equal(summary.runtimeSourceLabel("system"), "Copilot CLI on this computer");
  assert.equal(summary.runtimeSourceLabel("managed"), "Managed by Botkins");
  assert.equal(summary.runtimeSourceLabel("bundled"), "Bundled with the SDK");
  assert.equal(summary.runtimeSourceLabel("other"), "");
  assert.equal(summary.runtimeChannel(current), "stable");
  assert.equal(summary.runtimeChannel({ ...current, runtime: { ...current.runtime, channel: "prerelease" } }), "prerelease");
  assert.equal(summary.runtimeChannel({ ...sdk, updateAvailable: false }), "stable");
  assert.equal(summary.cliStatus({ ...both, state: "error", error: "x" }, "copilot"), "Couldn't check or update Copilot. Try again.");
  assert.equal(summary.cliStatus({ ...both, state: "updating" }, "copilot"), "Updating…");
});

test("hosts without runtime and other providers keep today's words", () => {
  const legacy = { ...sdk, latestVersion: "2.1.0", updateAvailable: true };
  assert.equal(summary.sdkUpdate(legacy), true);
  assert.equal(summary.cliStatus(legacy, "copilot"), "SDK update available");
  assert.equal(summary.pendingUpdates(legacy), "SDK 2.0.1 → 2.1.0");
  const codex = { binarySource: "npm", canUpdate: true, updateAvailable: true, installedVersion: "0.1", latestVersion: "0.2", checkedAt: 1 };
  assert.equal(summary.cliStatus(codex, "codex"), "Update available");
  assert.equal(summary.cliStatus({ ...codex, runtime }, "codex"), "Update available");
});

test("Link takes only a stable or prerelease channel, and only from the owner", () => {
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot"]), ["copilot"]);
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot", undefined]), ["copilot"]);
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot", {}]), ["copilot"]);
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot", { channel: "prerelease" }]), ["copilot", { channel: "prerelease" }]);
  assert.deepEqual(remoteArgs("updateProviderCli", ["copilot", { channel: "stable" }]), ["copilot", { channel: "stable" }]);
  for (const bad of [{ channel: "nightly" }, { channel: "stable", target: "runtime" }, { version: "1.0.2" }, ["prerelease"], "prerelease"]) {
    assert.throws(() => remoteArgs("updateProviderCli", ["copilot", bad]), /Choose (stable or prerelease updates|a valid model provider)/);
  }
  assert.throws(() => remoteArgs("updateProviderCli", ["copilot", { channel: "stable" }, "extra"]), /Choose a valid model provider/);
  const team = { roles: [{ id: "v", name: "V", perms: { agents: ["view", "edit"] } }], groups: [{ id: "g", name: "G", roleId: "v" }], members: [{ id: "m", name: "M", groupId: "g" }] };
  assert.equal(authorize({ kind: "owner" }, team, "updateProviderCli", ["copilot", { channel: "prerelease" }]), "");
  assert.ok(authorize({ kind: "member", memberId: "m" }, team, "updateProviderCli", ["copilot", { channel: "prerelease" }]));
});

test("unified routing carries the channel to the Settings computer", () => {
  const routed = routeUnifiedCall("updateProviderCli", ["copilot", { channel: "prerelease" }], { settingsHost: "host-b", availableHostIds: new Set(["local", "host-b"]) });
  assert.deepEqual(routed, { kind: "remote", hostId: "host-b", name: "updateProviderCli", args: ["copilot", { channel: "prerelease" }] });
});

test("botkins providers update --channel reaches the plan and the update, and shows the runtime", async () => {
  const calls = [];
  const plan = { id: "copilot", name: "GitHub Copilot", canUpdate: true, installedVersion: "2.0.1", latestVersion: "2.0.1", runtime: { ...runtime, channel: "prerelease", latestVersion: "1.0.2-1" } };
  const client = {
    call: async (method, ...args) => {
      calls.push([method, ...args]);
      if (method === "providers.updatePlan") return { all: false, plans: [plan] };
      if (method === "providers.update") return { all: false, results: [{ ok: true, id: "copilot", name: "GitHub Copilot", version: "2.0.1", runtime: { ...runtime, installedVersion: "1.0.2-1", updateAvailable: false } }] };
      throw new Error("unexpected " + method);
    },
  };
  const run = async (argv) => {
    let stdout = "";
    let stderr = "";
    const code = await cliMain(argv, { client, stdout: { write: (s) => void (stdout += s), isTTY: false }, stderr: { write: (s) => void (stderr += s), isTTY: false }, stdin: { isTTY: false } });
    return { code, stdout, stderr };
  };
  const done = await run(["providers", "update", "copilot", "--channel", "prerelease", "--yes"]);
  assert.equal(done.code ?? 0, 0, done.stderr);
  assert.deepEqual(calls[0], ["providers.updatePlan", "copilot", { channel: "prerelease" }]);
  assert.deepEqual(calls[1], ["providers.update", "copilot", { agreed: true, channel: "prerelease" }]);
  assert.match(done.stdout + done.stderr, /runtime: 1\.0\.1 -> 1\.0\.2-1 \(system, prerelease\)/);
  assert.match(done.stdout, /runtime 1\.0\.2-1/);

  calls.length = 0;
  const plain = await run(["providers", "update", "copilot", "--yes"]);
  assert.equal(plain.code ?? 0, 0, plain.stderr);
  assert.deepEqual(calls[0], ["providers.updatePlan", "copilot"]);
  assert.deepEqual(calls[1], ["providers.update", "copilot", { agreed: true }]);

  calls.length = 0;
  const bad = await run(["providers", "update", "copilot", "--channel", "nightly", "--yes"]);
  assert.equal(bad.code, 2);
  const all = await run(["providers", "update", "--all", "--channel", "stable", "--yes"]);
  assert.equal(all.code, 2);
  assert.equal(calls.length, 0);
});
