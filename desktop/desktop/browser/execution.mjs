// Shared by the native engine and the MV3 worker. Keep this module free of Node APIs.
const target = ["ref", "selector"];
const condition = [...target, "text", "urlContains", "state", "textEquals", "value", "checked", "selectedLabel", "timeoutMs", "stableMs"];
const fields = new Map([
  ["click", [...target, "text", "x", "y", "doubleClick", "timeoutMs"]],
  ["type", [...target, "text", "clear", "submit", "timeoutMs"]],
  ["select", [...target, "value", "label", "index", "timeoutMs"]],
  ["fill", ["fields"]], ["press", ["key"]], ["scroll", ["selector", "direction", "amount"]],
  ["navigate", ["url"]], ["wait", [...condition, "ms"]], ["verify", condition],
]);
const numeric = new Set(["x", "y", "index", "amount", "timeoutMs", "stableMs", "ms"]);
const booleans = new Set(["doubleClick", "clear", "submit", "checked"]);

export function validateCondition(c, required = false) {
  for (const k of condition) {
    const v = c[k];
    if (v == null) continue;
    if (numeric.has(k) ? !Number.isFinite(v) || v < 0 : k === "checked" ? typeof v !== "boolean" : typeof v !== "string") {
      throw new Error(`Invalid wait condition: ${k}.`);
    }
    if (["selector", "ref", "text", "urlContains"].includes(k) && !v.trim()) throw new Error(`Empty wait condition: ${k}.`);
  }
  if (c.state != null && !["visible", "actionable", "hidden"].includes(c.state)) throw new Error("Invalid target state.");
  if (c.ref && c.selector) throw new Error("Specify only one target.");
  const compare = c.value != null || c.checked != null || c.selectedLabel != null || c.textEquals != null;
  if ((compare || c.state) && !(c.ref || c.selector)) throw new Error("A target check needs a ref or selector.");
  if (compare && c.state === "hidden") throw new Error("Cannot check a hidden value.");
  const hasCondition = Boolean(c.selector || c.ref || c.text || c.urlContains);
  if (!hasCondition && required) throw new Error("Verification requires a condition.");
  return hasCondition;
}

function validateStep(step, n) {
  if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error(`Batch step ${n} must be an object.`);
  const { action, ...args } = step;
  const allowed = fields.get(action);
  if (!allowed) throw new Error(`Batch step ${n} has a disallowed action.`);
  const invalid = () => { throw new Error(`Invalid arguments for batch step ${n} (${action}).`); };
  for (const [k, v] of Object.entries(args)) {
    if (!allowed.includes(k)) invalid();
    if (k === "fields") continue;
    if (numeric.has(k) ? !Number.isFinite(v) || v < 0 : booleans.has(k) ? typeof v !== "boolean" : typeof v !== "string" || v.length > 50_000) invalid();
  }
  if (args.ref && args.selector || target.some(k => args[k] != null && !args[k].trim())) invalid();
  const targeted = args.ref?.trim() || args.selector?.trim();
  if (action === "wait" || action === "verify") validateCondition(args, action === "verify");
  if (action === "navigate") {
    if (!/^https?:\/\//i.test(args.url)) invalid();
    try { new URL(args.url); } catch { invalid(); }
  }
  if (action === "press" && !args.key?.trim()) invalid();
  if (action === "click" && !targeted && !args.text?.trim() && !(args.x != null && args.y != null)) invalid();
  if (action === "type" && typeof args.text !== "string") invalid();
  if (action === "select" && (!targeted || [args.index, args.value, args.label].filter(v => v != null).length !== 1 ||
    (args.index != null && !Number.isInteger(args.index)))) invalid();
  if (action === "scroll" && args.direction != null && !["up", "down", "top", "bottom"].includes(args.direction)) invalid();
  if (action === "fill") {
    if (!Array.isArray(args.fields) || !args.fields.length || args.fields.length > 15) invalid();
    args.fields = args.fields.map(f => {
      if (!(f?.ref || f?.selector) || Object.keys(f).some(k => ![...target, "text", "value", "label", "index"].includes(k))) invalid();
      validateStep(f.text != null ? { ...f, action: "type" } : { ...f, action: "select" }, n);
      return { ...f };
    });
  }
  return { action, ...args };
}

export function validateBatchSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error("browser_batch requires a non-empty `steps` array.");
  if (steps.length > 15) throw new Error("browser_batch allows at most 15 steps per call.");
  const result = steps.map((step, i) => validateStep(step, i + 1));
  if (result.reduce((n, s) => n + (s.fields?.length || 1), 0) > 15) throw new Error("At most 15 actions including fill fields.");
  return result;
}

export function prepareBatch(args) {
  const steps = validateBatchSteps(args.steps);
  const verify = args.verify ?? [];
  if (!Array.isArray(verify) || verify.length > 15) throw new Error("Provide up to 15 final checks.");
  return { ...args, steps, verify: verify.map((c, i) => {
    if (!c || typeof c !== "object" || "action" in c) throw new Error("Invalid final check.");
    const { action, ...check } = validateStep({ ...c, action: "verify" }, i + 1);
    return check;
  }) };
}

export function stopped(signal) {
  if (signal?.aborted) throw new Error("Stopped.");
}

export function pause(ms, signal) {
  stopped(signal);
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(new Error("Stopped.")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", cancel); resolve(); }, ms);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

// Only retry reads or a pre-dispatch refusal. Never replay an uncertain write.
export async function untilReady(probe, { timeoutMs, stableMs = 0 } = {}, signal) {
  const end = Date.now() + Math.min(25000, Math.max(0, timeoutMs ?? 10000));
  let since, reason, skippable;
  for (;;) {
    stopped(signal);
    const result = await probe();
    stopped(signal);
    if (result?.retry) {
      reason = result.error;
      skippable = result.skippable === true;
      since = undefined;
    } else if (result) {
      since ??= Date.now();
      if (Date.now() - since >= stableMs) return result;
    } else since = undefined;
    if (Date.now() >= end) {
      const error = new Error(reason || "Timed out waiting for the page condition.");
      if (skippable) error.skippable = true;
      throw error;
    }
    await pause(Math.min(60, end - Date.now()), signal);
  }
}

// This function also runs in the native isolated world. Return only match status and geometry.
export function inspectTarget(el, c, action = "", point = null) {
  if (!el?.isConnected) return { matched: !c.ref && c.state === "hidden", stale: Boolean(c.ref) };
  const doc = el.ownerDocument;
  const view = doc.defaultView;
  const visible = el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false &&
    el.getClientRects().length > 0 && !el.closest('[hidden],[inert],[aria-hidden="true"]');
  if (c.state === "hidden") return { matched: !visible };
  if (!visible) return { matched: false, error: "Target is not visible." };
  if (c.value != null || c.checked != null || c.selectedLabel != null || c.textEquals != null) {
    if (el.type === "password" || el.type === "file" || el.matches('[autocomplete^="cc-"],[autocomplete="one-time-code"]')) return { protected: true };
    if (c.value != null && (!el.matches("input,select,textarea") || el.value !== c.value)) return { matched: false };
    if (c.checked != null) {
      const checked = el.matches('input[type="checkbox"],input[type="radio"]')
        ? !el.indeterminate && el.checked === c.checked
        : el.matches('[role=checkbox],[role=radio],[role=switch],[role=menuitemcheckbox],[role=menuitemradio]') && el.getAttribute("aria-checked") === String(c.checked);
      if (!checked) return { matched: false };
    }
    if (c.selectedLabel != null && el.selectedOptions?.[0]?.label?.trim() !== c.selectedLabel) return { matched: false };
    if (c.textEquals != null && el.innerText?.trim() !== c.textEquals) return { matched: false };
  }
  if (!action && c.state !== "actionable") return { matched: true };
  if (el.matches(":disabled") || el.closest('[aria-disabled="true"]') ||
      ((action === "type" || c.state === "actionable") && (el.readOnly || el.matches('[aria-readonly="true"]')))) return { matched: false, error: "Target is disabled or read-only." };
  if (action && !point) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const cx = point?.x ?? (Math.max(0, r.left) + Math.min(view.innerWidth, r.right)) / 2;
  const cy = point?.y ?? (Math.max(0, r.top) + Math.min(view.innerHeight, r.bottom)) / 2;
  let x = cx, y = cy, node = el;
  for (;;) {
    const root = node.getRootNode();
    const hit = root.elementFromPoint(x, y);
    if (!node.contains(hit) || !r.width || !r.height) return { matched: false, error: "Target is obscured or outside the viewport." };
    if (root.host) { node = root.host; continue; }
    const frame = root.defaultView.frameElement;
    if (!frame) break;
    const box = frame.getBoundingClientRect();
    x += box.left + frame.clientLeft;
    y += box.top + frame.clientTop;
    node = frame;
  }
  return { matched: true, box: { x: r.left, y: r.top, width: r.width, height: r.height, cx: x, cy: y } };
}

export async function runSequence(args, { tabId, perform, guard, snapshot, signal }) {
  const { steps, verify } = prepareBatch(args);
  const results = [];
  const deadline = Date.now() + 45000;
  const failure = (error, failedStep) => ({ ok: false, tabId, error, completedSteps: results.filter(r => r.ok).length, failedStep, results });
  async function check(navigated = false) {
    stopped(signal);
    if (Date.now() > deadline) throw new Error("Batch time limit reached.");
    await guard(navigated);
    stopped(signal);
  }
  async function execute({ action, ...rest }) {
    await check();
    if (action === "fill") {
      let filled = 0;
      for (const field of rest.fields) {
        await execute(field.text != null ? { action: "type", ...field, clear: true } : { action: "select", ...field });
        filled++;
      }
      return { filled };
    }
    const out = await perform(action === "verify" ? "wait" : action,
      action === "verify" ? { ...rest, stableMs: Math.max(120, rest.stableMs || 0) } : rest);
    if (!out || out.ok === false || out.tabId !== tabId || out.matched === false || out.dialog || out.navigated && action !== "navigate" ||
        out.clicked === false || out.selected === false || out.typed === false) throw new Error("Action failed or page changed. Inspect the tab before continuing.");
    if ((action === "wait" || action === "verify") && validateCondition(rest) && !out.matched) throw new Error("Page condition did not match.");
    await check(action === "navigate");
    return out;
  }
  for (const [index, step] of steps.entries()) {
    const entry = { step: index + 1, action: step.action };
    try {
      const result = await execute(step);
      results.push({ ...entry, ok: true, result });
    } catch (err) {
      stopped(signal);
      const error = err.message || "Action failed.";
      results.push({ ...entry, ok: false, error });
      // Only a known, pre-dispatch miss can be skipped. A failed assertion is always a barrier.
      if (args.stopOnError !== false || !err.skippable || ["wait", "verify", "fill"].includes(step.action)) return failure(error, entry.step);
    }
  }
  try {
    if (verify.length) {
      // Recheck the entire set, rather than accepting individually transient matches.
      await untilReady(async () => {
        await check();
        for (const c of verify) {
          const result = await perform("wait", { ...c, timeoutMs: 0, stableMs: 0 }, true);
          if (!result?.matched || result.tabId !== tabId || result.dialog || result.ok === false) return false;
        }
        return true;
      }, { timeoutMs: Math.min(...verify.map(c => c.timeoutMs ?? 10000)), stableMs: Math.max(120, ...verify.map(c => c.stableMs || 0)) }, signal);
    }
    await check();
    const final = args.snapshot === true ? await snapshot() : null;
    if (args.snapshot === true && (!final || final.tabId !== tabId || final.dialog)) throw new Error("Could not confirm the final snapshot.");
    await check();
    return { ok: results.every(r => r.ok), tabId, completedSteps: results.filter(r => r.ok).length, results,
      ...(verify.length && { verified: true }), ...(final && { snapshot: final }) };
  } catch (err) {
    stopped(signal);
    return { ...failure(err.message, steps.length + 1), verified: false };
  }
}
