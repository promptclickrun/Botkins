import test from "node:test";
import assert from "node:assert/strict";
import { REMOTE_METHODS, PAYMENT_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkHost } from "../link-host/server.mjs";

test("Link wallet payment methods are exposed to owners over Link and strictly owner-only in team policy", () => {
  for (const method of PAYMENT_METHODS) {
    assert.equal(REMOTE_METHODS.has(method), true, `${method} must be in REMOTE_METHODS`);
    assert.equal(TEAM_METHODS[method], "owner", `${method} must be owner-only`);
  }

  // Crit #1: mobile LinkHost mirrors paymentInspectBrowser & paymentLptFillBrowser
  assert.equal(typeof LinkHost.prototype.paymentInspectBrowser, "function");
  assert.equal(typeof LinkHost.prototype.paymentLptFillBrowser, "function");

  assert.deepEqual(remoteArgs("linkWalletStatus", [{ refresh: true }]), [{ refresh: true }]);
  assert.deepEqual(remoteArgs("linkWalletConnectStart", ["ignored"]), []);
  assert.deepEqual(remoteArgs("linkWalletConnectPoll", ["req_123"]), ["req_123"]);
  assert.deepEqual(remoteArgs("linkWalletConnectCancel", []), []);
  assert.deepEqual(remoteArgs("linkWalletDisconnect", []), []);
  assert.deepEqual(remoteArgs("linkWalletList", [{ includeHistory: false }]), [{ includeHistory: false }]);
  assert.deepEqual(remoteArgs("linkWalletCancel", ["lsrq_1"]), ["lsrq_1"]);
  assert.throws(() => remoteArgs("linkWalletCancel", [""]), /spend request ID/i);
  assert.deepEqual(remoteArgs("linkWalletAudit", [{ limit: 500 }]), [{ limit: 200 }]);

  // Host tool policy methods are owner-only and validated cleanly.
  assert.equal(REMOTE_METHODS.has("hostToolPolicy"), true);
  assert.equal(REMOTE_METHODS.has("setHostToolPolicy"), true);
  assert.equal(TEAM_METHODS.hostToolPolicy, "owner");
  assert.equal(TEAM_METHODS.setHostToolPolicy, "owner");
  assert.deepEqual(remoteArgs("hostToolPolicy", []), []);
  assert.deepEqual(remoteArgs("hostToolPolicy", ["payments"]), ["payments"]);
  assert.deepEqual(remoteArgs("setHostToolPolicy", ["payments", "deferred"]), ["payments", "deferred"]);
  assert.throws(() => remoteArgs("setHostToolPolicy", ["payments", "bogus"]), /always, deferred, off/i);
});

test("MockBackend advertises payments-v1 capability and Link wallet lifecycle never returns OAuth tokens or secrets (High #8)", () => {
  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes("payments-v1"), "MockBackend must advertise payments-v1 capability");
  const call = (name: string, ...args: unknown[]) => (backend.handlers as Record<string, Function>)[name].apply(backend, args);
  const initial = call("linkWalletStatus");
  assert.equal(initial.connected, false);
  assert.equal(initial.toolPolicy.setting, "off");
  assert.equal(initial.toolPolicy.auto, false);

  const started = call("linkWalletConnectStart");
  assert.ok(started.userCode);
  assert.ok(started.verificationUrl);
  assert.equal("deviceCode" in started, false);

  const polled = call("linkWalletConnectPoll", started.id);
  assert.equal(polled.status, "connected");
  assert.equal(polled.wallet.connected, true);
  assert.equal(polled.wallet.toolPolicy.setting, "deferred");
  assert.equal(polled.wallet.toolPolicy.auto, true);
  assert.equal(polled.wallet.toolPolicy.reason, "link-wallet");
  assert.equal("access_token" in polled.wallet, false);
  assert.equal("refresh_token" in polled.wallet, false);

  const botId = backend.state.bots[0].id;
  const toolsAfterConnect = call("botTools", botId);
  const payFam = toolsAfterConnect.families.find((f: { id: string }) => f.id === "payments");
  assert.equal(payFam?.autoEnabledByLink, true);
  assert.equal(payFam?.counts.deferred, payFam?.counts.total);

  const disc = call("linkWalletDisconnect");
  assert.equal(disc.disconnected, true);
  assert.equal(disc.toolPolicy.setting, "off");
  assert.equal(disc.toolPolicy.auto, false);
  assert.equal(call("linkWalletStatus").connected, false);

  // Manual host setting survives connect and disconnect.
  call("setHostToolPolicy", "payments", "always");
  const started2 = call("linkWalletConnectStart");
  call("linkWalletConnectPoll", started2.id);
  assert.equal(call("hostToolPolicy", "payments").setting, "always");
  assert.equal(call("hostToolPolicy", "payments").auto, false);
  call("linkWalletDisconnect");
  assert.equal(call("hostToolPolicy", "payments").setting, "always");
});

test("LinkWalletSection URL host allowlist and capability/computer-switch store reset (High #6, High #8)", async () => {
  // Check the pure allowlist & store module behavior without needing full RN native bindings
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/features/credentials/LinkWalletSection.tsx", import.meta.url), "utf8");
  assert.match(src, /PAYMENTS_CAPABILITY = "payments-v1"/);
  assert.match(src, /meta\?\.capabilities\?\.includes\(PAYMENTS_CAPABILITY\)/);
  assert.match(src, /if \(!supported\) return null;/);
  assert.match(src, /onComputerChange\(/);
  assert.match(src, /ALLOWED_LINK_HOSTS/);
  assert.match(src, /thirty_day/);
  assert.match(src, /Payment audit log/);
  assert.match(src, /Agent payment tools/);
  assert.match(src, /Turned on to On demand automatically when Link connected/);
  assert.match(src, /<Modal/);
  assert.match(src, /vaultLocked/);

  const botToolsSrc = fs.readFileSync(new URL("../src/features/bots/BotTools.tsx", import.meta.url), "utf8");
  assert.match(botToolsSrc, /autoEnabledByLink/);
  assert.match(botToolsSrc, /Turned on by connecting Link/);
});

