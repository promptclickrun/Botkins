// Process-local counters. Only closed vocabularies and numbers reach a readout.
// A scope is a recent bot/chat pair, not an inferred model turn or a billing unit.
import { createHmac, randomBytes } from "node:crypto";

const tools = new Set([
  "browser_open", "browser_navigate", "browser_tabs", "browser_close_tab", "browser_snapshot",
  "browser_screenshot", "browser_type", "browser_select", "browser_click", "browser_press",
  "browser_scroll", "browser_wait", "browser_batch", "browser_goal", "browser_verify",
  "computer_apps", "computer_observe", "computer_act", "computer_batch", "computer_sequence", "computer_goal", "computer_desktop", "computer_task", "node_computer_task",
]);
const actions = new Set(["click", "double_click", "right_click", "type_text", "set_value",
  "press_key", "hotkey", "scroll", "drag", "type", "select", "press", "wait", "navigate", "verify", "fill"]);
const reasons = new Set(["approval", "captcha", "authentication", "payment", "sensitive",
  "ambiguous", "stale", "dialog", "timeout", "verification_failed", "blocked", "manual"]);
const fields = new Set(["given-name", "family-name", "address-line1", "address-line2",
  "address-level2", "address-level1", "postal-code", "country", "country-name"]);

function totals() {
  return { calls: 0, operations: 0, failures: 0, verified: 0, proofFailures: 0, falseSuccesses: 0,
    takeovers: 0, totalMs: 0, maxMs: 0, byTool: {}, byAction: {}, takeoverReasons: {},
    tasks: { checked: 0, met: 0, falseSuccesses: 0, totalMs: 0 } };
}

function proof(result) {
  const checks = [result?.verified, result?.verification?.ok, result?.verification?.matched,
    result?.goal?.met, result?.goal?.ok, result?.outcome?.matched, result?.outcome?.ok,
    result?.check?.ok, result?.check?.matched];
  if (checks.includes(false)) return false;
  if (checks.includes(true)) return true;
}

function failed(result) {
  return result?.ok === false || result?.success === false || result?.isError === true || Boolean(result?.error);
}

function measure(driver, name, args, result, threw, ms) {
  const tool = tools.has(name) && name.startsWith(`${driver}_`) ? name : "other";
  const batch = tool.endsWith("_batch") || tool === "computer_sequence";
  const steps = batch ? args?.steps ?? args?.actions : null;
  const rows = batch && Array.isArray(result?.results) ? result.results : [];
  // Count attempted steps when the driver returns them, not the unexecuted tail.
  const attempted = Array.isArray(result?.results) ? rows.length : threw ? 0 : steps?.length;
  const ops = batch ? (Array.isArray(steps) ? steps.slice(0, attempted) : []) : [args];
  const checks = [proof(result), ...rows.flatMap(row => [proof(row), proof(row?.result)])];
  const rejected = threw || failed(result) || (tool.endsWith("computer_task") && result?.status === "paused") || rows.some(row => failed(row) || failed(row?.result));
  const mismatch = checks.includes(false);
  const claimed = result?.ok === true || result?.success === true || result?.clicked === true || result?.typed === true || result?.selected === true;
  const reason = result?.takeoverReason ?? result?.takeover?.reason ?? result?.handoff?.reason
    ?? (result?.dialog ? "dialog" : undefined);
  const takeover = reason != null || result?.takeover === true || result?.needsTakeover === true || result?.requiresTakeover === true;
  return {
    tool, ms, operations: ops.flatMap(op => {
      const action = batch || tool === "computer_act" ? op?.action : tool.slice(driver.length + 1);
      if (action === "fill" && Array.isArray(op.fields)) return op.fields.map(f => f?.text != null ? "type" : "select");
      return actions.has(action) ? action : "other";
    }),
    failure: rejected || mismatch, verified: !rejected && !mismatch && checks.includes(true),
    mismatch, falseSuccess: !threw && (result?.falseSuccess === true || (claimed && (mismatch || rejected))),
    reason: takeover ? reason ?? "other" : null,
  };
}

function add(t, event) {
  t.calls++;
  t.operations += event.operations.length;
  t.totalMs += event.ms;
  t.maxMs = Math.max(t.maxMs, event.ms);
  const row = t.byTool[event.tool] ??= { calls: 0, totalMs: 0, failures: 0 };
  row.calls++;
  row.totalMs += event.ms;
  if (event.failure) { row.failures++; t.failures++; }
  if (event.verified) t.verified++;
  if (event.mismatch) t.proofFailures++;
  if (event.falseSuccess) t.falseSuccesses++;
  if (event.reason !== null) countTakeover(t, event.reason);
  for (const action of event.operations) t.byAction[action] = (t.byAction[action] ?? 0) + 1;
}

function countTakeover(t, reason) {
  const category = reasons.has(reason) ? reason : "other";
  t.takeovers++;
  t.takeoverReasons[category] = (t.takeoverReasons[category] ?? 0) + 1;
}

// Templates describe fields only. Never replay a selector, value, ref, key or click.
function target(elements, field, action) {
  if (!fields.has(field) || !Array.isArray(elements)) return null;
  const matches = elements.filter(el => el.autocomplete === field);
  if (matches.length !== 1) return null;
  const el = matches[0];
  if (el.disabled || el.readOnly || el.secure || el.isSecret || el.hasValue || el.value || typeof el.ref !== "string" || !/^e\d+$/.test(el.ref)) return null;
  if (action === "type" && el.role === "textbox" && el.inputType === "text") return el;
  if (action === "select" && el.role === "combobox" && (!el.inputType || el.inputType === "select-one")) return el;
  return null;
}

export class AutomationMetrics {
  #all = totals();
  #salt = randomBytes(32);
  #recent = new Map();

  #scope(context, create = false) {
    const { botId, chatId } = context ?? {};
    if (!botId || !chatId || typeof botId !== "string" || typeof chatId !== "string") return;
    const key = createHmac("sha256", this.#salt).update(JSON.stringify([botId, chatId])).digest("hex");
    let scope = this.#recent.get(key);
    if (create) {
      scope ??= { totals: totals() };
      this.#recent.delete(key);
      this.#recent.set(key, scope);
      if (this.#recent.size > 128) this.#recent.delete(this.#recent.keys().next().value);
    }
    return scope;
  }

  async wrap(driver, name, args, run, context) {
    const start = performance.now();
    let result, threw = false;
    try {
      result = await run();
      return result;
    } catch (err) {
      threw = true;
      result = err;
      throw err;
    } finally {
      try {
        const event = measure(driver, name, args, result, threw, Math.round(performance.now() - start));
        add(this.#all, event);
        const scope = this.#scope(context, true);
        if (scope) add(scope.totals, event);
      } catch { /* Instrumentation must never change driver behavior. */ }
    }
  }

  snapshot(context) {
    const t = context === undefined ? this.#all : this.#scope(context)?.totals ?? totals();
    return { ...structuredClone(t), meanMs: t.calls ? t.totalMs / t.calls : 0 };
  }

  // Only retain the minimum structure of the most recent observation. Never replay
  // a write. Suggestions are fresh references on the same origin and profile.
  async observeForm(name, input, result, context) {
    const scope = this.#scope(context, true);
    if (!scope) return;
    const previous = scope.fields;
    delete scope.fields;
    if (name === "browser_batch" && previous && previous.tabId === result.tabId &&
        previous.browser === result.browser && input.verify?.length && result.verified === true) {
      if (this.rememberForm(input.steps, previous.elements, result, context)) scope.formSite = previous.site;
    }
    const page = name === "browser_snapshot" ? result : result.snapshot;
    if (!page || !Array.isArray(page.elements) || page.dialog || input.delta || result.ok === false) return;
    let url;
    try { url = new URL(page.url); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol)) return;
    const site = createHmac("sha256", this.#salt).update(JSON.stringify([result.browser, url.origin])).digest("hex");
    const elements = page.elements.filter(el => fields.has(el?.autocomplete)).slice(0, 128).map(el => ({
      autocomplete: el.autocomplete, ref: el.ref, role: el.role, inputType: el.inputType,
      disabled: !!(el.disabled || el.readOnly || el.secure || el.isSecret || el.hasValue || el.value),
    }));
    scope.fields = { elements, site, tabId: result.tabId, browser: result.browser };
    if (site !== scope.formSite) return;
    const suggestions = await this.resolveForm(() => page, context);
    if (suggestions) page.formBindings = suggestions;
    else if (elements.length) delete scope.template;
  }

  // For host-initiated pauses that have no corresponding driver response.
  recordTakeover(reason, context) {
    countTakeover(this.#all, reason);
    const scope = this.#scope(context, true);
    if (scope) countTakeover(scope.totals, reason);
  }

  // Record independent end-to-end evidence, separately from individual tool results.
  recordGoal({ met, claimed, elapsedMs }, context) {
    if (typeof met !== "boolean" || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
    const scope = this.#scope(context, true);
    for (const { tasks } of scope ? [this.#all, scope.totals] : [this.#all]) {
      tasks.checked++;
      tasks.totalMs += Math.round(elapsedMs);
      if (met) tasks.met++;
      else if (claimed === true) tasks.falseSuccesses++;
    }
  }

  // Host-only. Require a separate positive goal check for the entire completed batch.
  rememberForm(steps, elements, result, context) {
    const scope = this.#scope(context, true);
    if (!scope) return false;
    delete scope.template;
    if (!Array.isArray(steps) || !steps.length || steps.length > fields.size || !Array.isArray(elements)
      || result?.ok !== true || failed(result) || proof(result) !== true || result.completedSteps !== steps.length
      || result.dialog || result.takeover || result.takeoverReason || result.falseSuccess
      || result.results?.some(row => failed(row) || failed(row?.result) || proof(row) === false || proof(row?.result) === false)) return false;
    const template = [];
    for (const step of steps) {
      if (!step?.ref || !["type", "select"].includes(step.action)) return false;
      const allowed = step.action === "type" ? ["action", "ref", "text", "clear"] : ["action", "ref", "value"];
      if (Object.keys(step).some(key => !allowed.includes(key))) return false;
      const field = elements.find(el => el.ref === step.ref)?.autocomplete;
      if (!field || target(elements, field, step.action)?.ref !== step.ref || template.some(t => t.field === field)) return false;
      template.push({ field, action: step.action });
    }
    scope.template = template;
    return true;
  }

  // Return incomplete bindings, never executable steps. The caller supplies current
  // values and applies the same policy and verification as for a new form.
  async resolveForm(readSnapshot, context) {
    const template = this.#scope(context)?.template;
    if (!template) return null;
    const snapshot = await readSnapshot();
    if (snapshot?.dialog || this.#scope(context)?.template !== template) return null;
    const bindings = [];
    for (const { field, action } of template) {
      const el = target(snapshot?.elements, field, action);
      if (!el || bindings.some(b => b.ref === el.ref)) return null;
      bindings.push({ field, action, ref: el.ref });
    }
    return bindings;
  }
}

export const automationMetrics = new AutomationMetrics();
