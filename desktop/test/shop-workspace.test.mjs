import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { AutomationMetrics } from "../desktop/automation-metrics.mjs";

test("shopping is independently configurable, private, attended and separate from spend authority", t => {
  const dir = mkdtempSync(join(tmpdir(), "shop-"));
  const ws = new Workspace(dir, async () => ({}), () => {}, () => ({ kind: "reject" }));
  const chat = ws.chat(ws.createChat("pip"));
  const bot = ws.bot("pip");
  const run = { id: "run", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const task = { stopped: false, run };
  ws.active.set(chat.id, task);
  t.after(() => { ws.active.delete(chat.id); ws.close?.(); rmSync(dir, { recursive: true, force: true }); });
  ws.setBotToolPolicy(bot.id, "merchant", "always", { scope: "family" });
  const names = new Set(ws.sessionTools(bot, chat, run, task).map(t => t.name));
  for (const name of ["merchant_discover", "merchant_cart", "merchant_quote", "merchant_continue"]) {
    assert.ok(names.has(name), name);
    for (const field of ["workflowRunId", "scheduleId", "taskId", "routineId", "reaction", "proactive"]) {
      assert.equal(ws.policyFor(bot, chat, { ...run, [field]: "x" }, task, name), "denied", field);
    }
    assert.equal(ws.policyFor(bot, { ...chat, temporary: true }, run, task, name), "denied");
  }
  assert.ok(!names.has("payment_request"));
  ws.setBotToolPolicy(bot.id, "merchant", "off", { scope: "family" });
  assert.equal(ws.policyFor(bot, chat, run, task, "merchant_cart"), "off");
});

test("only verified fields get fresh suggestions on the original site, without replaying values", async () => {
  const metrics = new AutomationMetrics();
  const ctx = { chatId: "one", botId: "a" };
  const dest = { browser: "native", tabId: 17 };
  const field = { role: "textbox", inputType: "text", autocomplete: "given-name" };
  const snapshot = async (ref, url = "https://store.example", extra = {}) => {
    const result = { ...dest, url, elements: [{ ...field, ref, ...extra }] };
    await metrics.observeForm("browser_snapshot", {}, result, ctx);
    return result.formBindings;
  };
  assert.equal(await snapshot("e1"), undefined);
  const step = { action: "type", ref: "e1", text: "Example" };
  await metrics.observeForm("browser_batch", { steps: [step], verify: [{ ref: "e1", value: "Example" }] },
    { ...dest, completedSteps: 1, ok: true, verified: true }, ctx);
  assert.equal(await snapshot("e2", "https://unrelated.example"), undefined);
  assert.deepEqual(await snapshot("e3"), [{ field: "given-name", action: "type", ref: "e3" }]);
  assert.equal(await snapshot("e2", undefined, { value: "Existing" }), undefined);
  assert.equal(await snapshot("e5"), undefined);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /Example|Existing|given-name/);
});
