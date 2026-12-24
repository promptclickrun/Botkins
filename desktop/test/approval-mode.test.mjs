// "Approve all" (desktop/approval-mode.mjs): no card for the owner's own turn, and still one for anybody else's.
import test from "node:test";
import assert from "node:assert/strict";
import { approval } from "../desktop/approval-mode.mjs";

function ask({ mode = "all", member = false, task = { run: {} } } = {}) {
  const asked = [];
  const ws = {
    effectiveApproval: () => mode,
    accessForTurn: () => ({ member }),
    interactions: { request: async (_chat, _task, view) => (asked.push(view), { action: "deny" }) },
  };
  return approval(ws, { id: "c" }, task, { kind: "permission" }).then(({ action }) => ({ action, asked: asked.length }));
}

test("Approve all answers the owner's card, and only that one", async () => {
  assert.deepEqual(await ask(), { action: "approve", asked: 0 });
  for (const mode of ["ask", "read", "assisted"]) assert.deepEqual(await ask({ mode }), { action: "deny", asked: 1 }, mode);
  assert.deepEqual(await ask({ member: true }), { action: "deny", asked: 1 }, "someone else in the chat");
});

test("another agent's turn never uses the owner's Approve all", async () => {
  const from = { kind: "agent", id: "t3", name: "T3" };
  for (const task of [{ run: {}, agentOrigin: from }, { run: { agentOrigin: from } }]) assert.deepEqual(await ask({ task }), { action: "deny", asked: 1 });
});
