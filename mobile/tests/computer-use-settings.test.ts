import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { LinkHost } from "../link-host/server.mjs";
import { COMPUTER_USE_MODEL_CAP } from "../link-host/settings-sync.mjs";
import { defaultTeam } from "../link-host/team.mjs";
import { mergeUnifiedParts, routeMobileCall, type PooledHostSnapshot } from "../src/state/unified";

test("Link computer-use settings and catalog require an owner device and the advertised capability", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-computer-use-link-"));
  const backend = new MockBackend();
  const link = new LinkHost({ dir, backend, relay: false });
  t.after(async () => {
    await link.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const choice = { provider: "copilot", model: "gpt-5.5", reasoningEffort: "low" };
  const calls = [
    { m: "setModel", a: ["computerUse", null, choice] },
    { m: "setPreferences", a: [{ realtimeComputerUse: false }] },
    { m: "models", a: [{ computerUse: true }] },
  ];
  const team = defaultTeam();
  const member = { kind: "member", memberId: "member-1", name: "Member" };
  link.store.data.team = { ...team, members: [{ id: member.memberId, name: member.name }] };
  const devices = Object.fromEntries(["phone", "member", "gadget", "browser"].map((kind) => [kind, link.store.addDevice({
    name: kind, kind: kind === "member" ? "phone" : kind, platform: "ios", publicKey: new Uint8Array(32),
    memberId: kind === "member" ? member.memberId : undefined,
  }).id]));
  for (const { m, a } of calls) {
    for (const kind of ["member", "gadget", "browser"]) {
      await assert.rejects(link.dispatch({ deviceId: devices[kind] }, { m, a }), /owner's phone or computer|browser extension/);
    }
    await link.dispatch({ deviceId: devices.phone }, { m, a });
  }
  await assert.rejects(link.dispatch({ deviceId: devices.phone }, { m: "models", a: [{ computerUse: "true" }] }), /whether to list/);
  link.refresh([]);
  const view = (kind: string, part: string) => JSON.parse(link.viewParts({ deviceId: devices[kind] }, [], false).get(part)?.json ?? "null");
  assert.ok(view("phone", "meta").capabilities.includes(COMPUTER_USE_MODEL_CAP));
  assert.deepEqual(view("phone", "settings").computerUseModel, choice);
  for (const kind of ["member", "gadget", "browser"]) {
    assert.ok(!view(kind, "meta").capabilities.includes(COMPUTER_USE_MODEL_CAP));
    const settings = view(kind, "settings") ?? {};
    assert.ok(!Object.hasOwn(settings, "computerUseModel"));
    assert.ok(!Object.hasOwn(settings, "realtimeComputerUse"));
  }

  backend.capabilities = backend.capabilities.filter((name: string) => name !== COMPUTER_USE_MODEL_CAP);
  await assert.rejects(link.dispatch({ deviceId: devices.phone }, { m: "setModel", a: ["computerUse", null, null] }), /Update Botkins/);
  assert.deepEqual(backend.snapshot().settings.computerUseModel, choice);
  await link.dispatch({ deviceId: devices.phone }, { m: "setPreferences", a: [{ computerUse: true }] });
});

test("Unified mobile never writes or presents another computer's live settings for a pinned host", () => {
  const context = { primaryId: "primary", settingsHostId: "selected", poolIds: ["primary", "selected"] };
  const value = { model: "rh~primary~model" };
  const modelArgs = ["computerUse", null, value];
  assert.deepEqual(routeMobileCall("setModel", modelArgs, context), { kind: "single", hostId: "selected", args: modelArgs });
  const catalogArgs = [{ computerUse: true }];
  assert.deepEqual(routeMobileCall("models", catalogArgs, context), { kind: "single", hostId: "selected", args: catalogArgs });
  for (const key of ["computerUse", "realtimeComputerUse"]) {
    const prefsArgs = [{ [key]: true, appearance: { theme: "dark" } }];
    assert.deepEqual(routeMobileCall("setPreferences", prefsArgs, context), { kind: "single", hostId: "selected", args: prefsArgs });
    assert.deepEqual(routeMobileCall("setPreferences", prefsArgs, { ...context, poolIds: ["primary"] }), {
      kind: "unavailable", hostId: "selected", error: "That computer is not connected.",
    });
  }

  const primary: PooledHostSnapshot = {
    pairing: { serverId: "primary", serverKey: "", deviceId: "", secretKey: "", hosts: [], name: "Primary" },
    link: "online",
    synced: true,
    parts: { meta: { name: "Primary", capabilities: [COMPUTER_USE_MODEL_CAP] }, settings: { ...new MockBackend().snapshot().settings, computerUseModel: value, realtimeComputerUse: true } },
  };
  const parts = mergeUnifiedParts([primary], context.primaryId, context.settingsHostId);
  assert.ok(!parts.meta?.capabilities?.includes(COMPUTER_USE_MODEL_CAP));
  assert.equal(parts.settings?.computerUseModel, undefined);
  assert.equal(parts.settings?.realtimeComputerUse, undefined);
  assert.equal(primary.parts.settings?.realtimeComputerUse, true);
});
