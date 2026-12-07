// Botkins Router multi-role pool models on the phone (features/models/Router.tsx): the role chips' logic, read
// through the phone's own import of the shared module.
import test from "node:test";
import assert from "node:assert/strict";
import { changePool, entryRoles, routerSetupNote, toggleRole, type RouterModel, type RouterPoolEntry, type RouterStatus } from "../src/features/models/modelRouter";

const model: RouterModel = { provider: "claude", providerName: "Claude", model: "big-1", name: "Big", available: true, inPool: true, tier: "balanced", suggestedTier: "frontier", billing: "plan" };

test("router-multi-role (phone): an older computer's model shows its one role chip on", () => {
  assert.deepEqual(entryRoles(model), ["balanced"], "no roles field: the tier is the one role");
  assert.deepEqual(entryRoles({ ...model, roles: ["balanced", "frontier", "reviewer"] }), ["balanced", "frontier", "reviewer"]);
});

test("router-multi-role (phone): chips add and drop roles; the last one off takes the model out of the pool", () => {
  const pool = [{ provider: "claude", model: "big-1", tier: "balanced" as const }];
  const two = changePool(pool, model, { roles: toggleRole(entryRoles(model), "frontier") });
  assert.deepEqual(two, [{ provider: "claude", model: "big-1", tier: "balanced", roles: ["balanced", "frontier"] }]);
  assert.equal(routerSetupNote({ enabled: true, pool: two, decisionModel: { provider: "openrouter", model: "d" } }), "", "a model with the Frontier role counts as a frontier model");
  assert.deepEqual(changePool(pool, model, { roles: toggleRole(["balanced"], "balanced") }), []);
});

const statusOf = (pool: RouterPoolEntry[], over: Partial<RouterStatus> = {}): RouterStatus => ({ enabled: true, preferPlan: false, decisionModel: null, ready: true, levels: [], pool, models: [model, { ...model, model: "mid-1", name: "Mid" }], atomicEdits: true, ...over });

test("router-multi-role (phone): a removal sends one model's edit with what was shown, so a model added meanwhile survives", async () => {
  const { applyPoolEdit } = await import("../src/features/models/modelRouter");
  const shown = statusOf([{ provider: "claude", model: "big-1", tier: "balanced" }]);
  const sent: unknown[] = [];
  await applyPoolEdit({ shown, model, change: { inPool: false }, confirmRemove: () => true, show: () => {}, refresh: () => {}, latest: async () => undefined, send: async (p) => (sent.push(p), undefined) });
  assert.deepEqual(sent, [{ edit: { provider: "claude", model: "big-1", roles: [], expect: { roles: ["balanced"], enabled: true, turnsOff: true } } }], "no whole pool, no enabled:false; the warned last-model consent rides along");
});

test("router-multi-role (phone): a refused edit reloads, cancel sends nothing, and a lost computer gets nothing", async () => {
  const { applyPoolEdit } = await import("../src/features/models/modelRouter");
  const shown = statusOf([{ provider: "claude", model: "big-1", tier: "balanced" }]);
  let reloads = 0;
  const sent: unknown[] = [];
  const base = { shown, model, show: () => {}, refresh: () => void reloads++, send: async (p: unknown) => (sent.push(p), undefined) };
  await applyPoolEdit({ ...base, change: { roles: ["balanced", "frontier"] }, confirmRemove: () => true, latest: async () => undefined });
  assert.equal(reloads, 1);
  await applyPoolEdit({ ...base, change: { roles: [] }, confirmRemove: () => false, latest: async () => undefined });
  assert.equal(sent.length, 1, "cancel sent nothing");
  await applyPoolEdit({ ...base, shown: { ...shown, atomicEdits: undefined }, change: { inPool: false }, confirmRemove: () => true, latest: async () => undefined });
  assert.deepEqual([sent.length, reloads], [1, 2], "whole-pool edit with no fresh status sends nothing");
});

test("router-multi-role (phone): the consent to turn the Router off is sent only when the question warned", async () => {
  const { applyPoolEdit, removeQuestion } = await import("../src/features/models/modelRouter");
  const one = statusOf([{ provider: "claude", model: "big-1", tier: "balanced" }]);
  const two = statusOf([{ provider: "claude", model: "big-1", tier: "balanced" }, { provider: "claude", model: "mid-1", tier: "balanced" }]);
  const sent: { edit: { expect: { turnsOff?: boolean } } }[] = [];
  const base = { model, change: { inPool: false }, show: () => {}, refresh: () => {}, latest: async () => undefined, confirmRemove: () => true, send: async (p: unknown) => (sent.push(p as (typeof sent)[number]), undefined) };
  await applyPoolEdit({ ...base, shown: one });
  await applyPoolEdit({ ...base, shown: two });
  assert.match(removeQuestion(model, one), /turns off/);
  assert.deepEqual(sent.map((p) => p.edit.expect.turnsOff), [true, undefined]);
});
