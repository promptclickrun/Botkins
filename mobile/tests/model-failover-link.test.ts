// The Backup model and model holds over the link ("model-failover-v1"): the calls a phone may make,
// who may make them, the demo computer's answers, and the shared words for a hold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REMOTE_METHODS } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { authorize } from "../link-host/team.mjs";
import { heldStatus, holdLine, holdTitle } from "../src/features/models/holdWords";

test("a phone may read holds and set backups; only the owner ends a hold early", () => {
  for (const method of ["modelHolds", "clearModelHold", "setModel"]) assert.equal(REMOTE_METHODS.has(method), true, method);
  const perms = { agents: ["view", "manage"], settings: ["view"] };
  const team = { roles: [{ id: "r", perms, bots: "all" }], groups: [{ id: "g", roleId: "r" }], members: [{ id: "m", groupId: "g" }] };
  const member = { kind: "member", memberId: "m" };
  assert.equal(authorize(member, team, "modelHolds", []), "");
  assert.equal(authorize(member, team, "clearModelHold", ["model:copilot/gpt-5"]), "Only the owner can do that.");
  assert.equal(authorize({ kind: "owner" }, team, "clearModelHold", ["model:copilot/gpt-5"]), "");
});

test("the demo computer keeps a Backup model, a bot's own, and lists and clears holds", () => {
  const backend = new MockBackend() as unknown as {
    capabilities: string[];
    state: { settings: Record<string, unknown>; bots: Array<{ id: string; backupModel?: unknown }> };
    handlers: Record<string, (...args: unknown[]) => unknown>;
  };
  const calls = backend.handlers;
  assert.ok(backend.capabilities.includes("model-failover-v1"));
  const choice = { provider: "claude", model: "opus" };
  calls.setModel.call(backend, "backup", null, choice);
  assert.deepEqual(backend.state.settings.backupModel, choice);
  calls.setModel.call(backend, "backup", null, null);
  assert.equal(backend.state.settings.backupModel, undefined);
  const bot = backend.state.bots[0]!;
  calls.setModel.call(backend, "botBackup", bot.id, choice);
  assert.deepEqual(bot.backupModel, choice);
  const holds = calls.modelHolds.call(backend) as Array<{ key: string }>;
  assert.equal(holds.length, 1);
  assert.deepEqual(calls.clearModelHold.call(backend, holds[0]!.key), []);
  assert.throws(() => calls.clearModelHold.call(backend, holds[0]!.key), /no hold/);
});

test("a hold reads the same on the phone and the computer", () => {
  const now = Date.UTC(2026, 11, 5, 12);
  const models = [{ id: "gpt-5", name: "GPT-5", provider: "copilot", providerName: "GitHub Copilot" }];
  const quota = { kind: "quota" as const, key: "model:copilot/gpt-5", provider: "copilot", model: "gpt-5", until: now + 6 * 3600_000 };
  const out = { kind: "signed_out" as const, key: "provider:copilot", provider: "copilot", until: now + 30 * 24 * 3600_000, stretched: true };
  assert.equal(holdTitle(quota, models), "GPT-5");
  assert.equal(holdTitle(out, models), "GitHub Copilot");
  assert.equal(holdLine(quota, now), "Reached its usage limit · tried again in 6 hours");
  const temporary = { ...quota, provider: "claude", model: "opus", key: "model:claude/opus", until: now + 60_000 };
  assert.equal(holdLine(temporary, now), "Temporarily rate limited · tried again in a minute");
  assert.equal(heldStatus(temporary, [temporary], now), "Rate limited, on hold for a minute");
  assert.match(holdLine({ ...temporary, resetAt: temporary.until }, now), /^Reached its usage limit/);
  assert.match(holdLine(out, now), /^Signed out again · tried again on Jan 4$/);
  assert.equal(heldStatus({ provider: "copilot", model: "other" }, [out], now)?.startsWith("Signed out"), true);
  assert.equal(heldStatus({ provider: "claude", model: "opus" }, [quota, out], now), null);
});
