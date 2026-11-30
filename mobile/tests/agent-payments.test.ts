import test from "node:test";
import assert from "node:assert/strict";
import { REMOTE_METHODS, PAYMENT_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";

test("Link wallet payment methods are exposed to owners over Link and strictly owner-only in team policy", () => {
  for (const method of PAYMENT_METHODS) {
    assert.equal(REMOTE_METHODS.has(method), true, `${method} must be in REMOTE_METHODS`);
    assert.equal(TEAM_METHODS[method], "owner", `${method} must be owner-only`);
  }

  assert.deepEqual(remoteArgs("linkWalletStatus", [{ refresh: true }]), [{ refresh: true }]);
  assert.deepEqual(remoteArgs("linkWalletConnectStart", ["ignored"]), []);
  assert.deepEqual(remoteArgs("linkWalletConnectPoll", ["req_123"]), ["req_123"]);
  assert.deepEqual(remoteArgs("linkWalletConnectCancel", []), []);
  assert.deepEqual(remoteArgs("linkWalletDisconnect", []), []);
  assert.deepEqual(remoteArgs("linkWalletList", [{ includeHistory: false }]), [{ includeHistory: false }]);
  assert.deepEqual(remoteArgs("linkWalletCancel", ["lsrq_1"]), ["lsrq_1"]);
  assert.throws(() => remoteArgs("linkWalletCancel", [""]), /spend request ID/i);
  assert.deepEqual(remoteArgs("linkWalletAudit", [{ limit: 500 }]), [{ limit: 200 }]);
});

test("MockBackend Link wallet lifecycle never returns OAuth tokens or secrets", () => {
  const backend = new MockBackend();
  const initial = backend.handlers.linkWalletStatus();
  assert.equal(initial.connected, false);

  const started = backend.handlers.linkWalletConnectStart();
  assert.ok(started.userCode);
  assert.ok(started.verificationUrl);
  assert.equal("deviceCode" in started, false);

  const polled = backend.handlers.linkWalletConnectPoll(started.id);
  assert.equal(polled.status, "connected");
  assert.equal(polled.wallet.connected, true);
  assert.equal("access_token" in polled.wallet, false);
  assert.equal("refresh_token" in polled.wallet, false);

  const disc = backend.handlers.linkWalletDisconnect();
  assert.equal(disc.disconnected, true);
  assert.equal(backend.handlers.linkWalletStatus().connected, false);
});
