// A sequence is a client of single, independently authorized actions. Never send a
// batch to the driver or to another computer, even if the first step is approved.
import { evaluateToolScopeDecision } from "./tool-policy.mjs";

export function requireSequenceAccess(ws, bot, chat, run, task, remote = false) {
  for (const op of ["observe", "act", "sequence"]) {
    const name = `${remote ? "node_" : ""}computer_${op}`;
    const check = evaluateToolScopeDecision(ws, bot, chat, run, task, name);
    if (!check.allowed) throw new Error(check.reason);
  }
}

const MAX_STEPS = 8;
const actions = ["click", "double_click", "right_click", "type_text", "set_value", "press_key", "hotkey", "scroll"];
const checks = ["changed", "focused", "checked", "unchecked", "enabled", "disabled", "value_matches"];
const stepFields = {
  action: { type: "string", enum: actions },
  element_token: { type: "string", minLength: 1, maxLength: 256 },
  text: { type: "string", maxLength: 4096 },
  key: { type: "string", maxLength: 32 },
  keys: { type: "array", items: { type: "string", maxLength: 32 }, minItems: 1, maxItems: 6 },
  delta_x: { type: "number" }, delta_y: { type: "number" },
  expect: { type: "string", enum: checks, description: "Required outcome on the target. Text always requires value_matches. Otherwise defaults to changed." },
};

export const sequenceDescription = "Run 1 to 8 background accessibility actions in one observed window. Use current element_token handles only, never secrets. Each step needs its own permission and fresh verification. Stops at the first failed check. Returns typed outcomes and changed controls only, without field values or images.";

export function sequenceParameters(remote = false) {
  return {
    type: "object", additionalProperties: false,
    required: [...(remote ? ["host"] : []), "pid", "window_id", "steps"],
    properties: {
      ...(remote && { host: { type: "string" } }),
      pid: { type: "integer", minimum: 1 }, window_id: { type: "string", minLength: 1 },
      steps: {
        type: "array", minItems: 1, maxItems: MAX_STEPS,
        items: { type: "object", additionalProperties: false, required: ["action", "element_token"], properties: stepFields },
      },
    },
  };
}

export function validateStep({ pid, window_id, ...step }) {
  if (!Number.isSafeInteger(pid) || pid < 1 || typeof window_id !== "string" || !window_id.trim() || window_id.length > 128)
    throw new Error("Provide a pid and window_id from the same observation.");
  const { action, element_token, text, key, keys, delta_x, delta_y } = step;
  const typed = action === "type_text" || action === "set_value";
  const expect = step.expect ?? (typed ? "value_matches" : "changed");
  const allowed = ["action", "element_token", "expect"];
  if (typed) allowed.push("text");
  if (action === "press_key") allowed.push("key");
  if (action === "hotkey") allowed.push("keys");
  if (action === "scroll") allowed.push("delta_x", "delta_y");
  const validKey = (k) => typeof k === "string" && !!k.trim() && k.length <= 32 && !/[\x00-\x1f]/.test(k);
  if (!actions.includes(action) || Object.keys(step).some(k => !allowed.includes(k)) ||
      typeof element_token !== "string" || !element_token.trim() || element_token.length > 256 ||
      !checks.includes(expect) || typed !== (expect === "value_matches") ||
      (typed && (typeof text !== "string" || text.length > 4096 || (!text && action === "type_text"))) ||
      (action === "press_key" && !validKey(key)) ||
      (action === "hotkey" && (!Array.isArray(keys) || !keys.length || keys.length > 6 || !keys.every(validKey))) ||
      [delta_x, delta_y].some(d => d !== undefined && !Number.isFinite(d))) {
    throw new Error("Invalid computer step. Use one accessibility token, matching action arguments and a supported outcome.");
  }
  return { pid, window_id, ...step, ...(keys && { keys: [...keys] }), expect };
}

export async function runSequence({ pid, window_id, steps, ...extra }, execute) {
  if (Object.keys(extra).length || !Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS)
    throw new Error(`Provide 1 to ${MAX_STEPS} computer steps for one window.`);
  // Validate the entire input before the first side effect. Reject nested target overrides.
  const plan = Array.from(steps, step => {
    if (!step || typeof step !== "object" || Object.keys(step).some(k => !Object.hasOwn(stepFields, k)))
      throw new Error("Invalid computer step. Use tokens from the same window.");
    return validateStep({ pid, window_id, ...step });
  });
  const results = [];
  for (const step of plan) {
    const result = await execute(step, results.length + 1, plan.length);
    results.push(result);
    if (result?.verified !== true || result.outcome !== step.expect) return { ok: false, stoppedAt: results.length, results };
  }
  return { ok: true, results };
}

// Tokens rotate with every snapshot. Compare the same control index, not the
// snapshot prefix. Values and labels are local comparison material, never output.
const identity = n => n.index === undefined ? n.token : n.index;
const changed = (a, b) => ["role", "title", "focused", "enabled", "checked", "value", "selected"].some(k => a[k] !== b[k]);

export function verifyOutcome(step, before, after, target, current) {
  const prior = new Map(before.nodes.map(n => [identity(n), n]));
  const changes = [];
  let truncated = false;
  function add(n, change) {
    if (n.secure) return;
    if (changes.length >= 24) { truncated = true; return; }
    changes.push({ change, element_token: n.token, role: n.role, focused: n.focused, enabled: n.enabled, checked: n.checked, selected: n.selected });
  }
  for (const n of after.nodes) {
    const old = prior.get(identity(n));
    prior.delete(identity(n));
    if (!old) add(n, "added");
    else if (!old.secure && changed(old, n)) add(n, "updated");
  }
  for (const n of prior.values()) add(n, "removed");
  let verified = false;
  if (current && !current.secure) {
    switch (step.expect) {
      case "focused": verified = current.focused === true; break;
      case "enabled": case "disabled": verified = current.enabled === (step.expect === "enabled"); break;
      case "checked": case "unchecked": verified = current.checked === (step.expect === "checked"); break;
      case "changed": verified = changed(target, current); break;
      case "value_matches": {
        const value = current.value;
        verified = value === step.text;
        // type_text can insert at a caret. Prove the exact insertion, not just a substring match.
        if (!verified && step.action === "type_text" && typeof target.value === "string" && typeof value === "string" &&
            value.length === target.value.length + step.text.length) {
          let i = 0;
          while (i < target.value.length && target.value[i] === value[i]) i++;
          // A repeated prefix can put the first mismatch past the insertion.
          // Require the unchanged suffix and exact inserted text at one caret.
          let end = target.value.length;
          while (end > 0 && target.value[end - 1] === value[end - 1 + step.text.length]) end--;
          const at = value.indexOf(step.text, end);
          verified = at >= 0 && at <= i;
        }
        break;
      }
    }
  }
  return { outcome: step.expect, verified, changes, ...(truncated && { truncated }) };
}
