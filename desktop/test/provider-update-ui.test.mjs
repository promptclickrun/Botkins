import assert from "node:assert/strict";
import test from "node:test";
import * as summary from "../src/shared/providerSummary.ts";

const sdk = { binarySource: "bundled", canUpdate: true, updateAvailable: true, installedVersion: "2.0.1", latestVersion: "2.1.0", checkedAt: 1 };

test("Copilot can update its managed SDK even when the host reports a bundled source", () => {
  assert.equal(summary.cliStatus(sdk, "copilot"), "SDK update available");
  assert.equal(summary.providerCopyLabel("copilot", sdk), "Managed by Botkins");
  assert.equal(summary.hasProviderUpdate(sdk), true);
  assert.equal(summary.cliStatus({ ...sdk, state: "waiting-for-idle" }, "copilot"), "Updating when idle…");
  assert.equal(summary.cliStatus({ ...sdk, state: "error" }, "copilot"), "Couldn't check or update the SDK. Try again.");
  const current = { ...sdk, installedVersion: sdk.latestVersion, updateAvailable: false };
  assert.equal(summary.hasProviderUpdate(current), false);
  assert.equal(summary.cliStatus(current, "copilot"), "SDK is up to date");
});

test("older hosts show the bundled SDK without advertising an independent update", () => {
  for (const canUpdate of [false, undefined]) {
    const legacy = { ...sdk, canUpdate };
    assert.equal(summary.cliStatus(legacy, "copilot"), "Newer SDK available");
    assert.equal(summary.providerCopyLabel("copilot", legacy), "Bundled with Botkins");
    assert.equal(summary.hasProviderUpdate(legacy), false);
  }
  assert.equal(summary.hasProviderUpdate(undefined), false);
});

test("external CLI updates still show the installed path and manual update notices", () => {
  const cli = { ...sdk, canUpdate: false, binarySource: "native", binaryPath: "/usr/local/bin/codex" };
  assert.equal(summary.cliStatus(cli, "codex"), "Update available");
  assert.equal(summary.providerCopyLabel("codex", cli), cli.binaryPath);
  assert.equal(summary.hasProviderUpdate(cli), true);
});
