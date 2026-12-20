import { backgroundShell } from "./link/activity-steps.mjs";
import { homeReceipt, isHomeTool } from "./link/apple-home.mjs";
import { displayValue } from "./display.mjs";
import { commandShown } from "./link/activityModel.mjs";
import { isLocationToolName, redactLocationStepInput, redactLocationStepOutput } from "./time-location.mjs";

function toolLabel(name, args) {
  if (isHomeTool(name)) return name;
  if (liveUpdate(name)) return "Sending live update";
  if (!args || typeof args !== "object") return name;
  const detail =
    args.description ||
    args.intention ||
    args.command ||
    args.query ||
    args.url ||
    args.path ||
    args.file_path ||
    args.filename;
  if (typeof detail !== "string") return name;
  const shown = detail === args.command ? commandShown(detail) : detail;
  return shown.split("\n")[0].slice(0, 180);
}

// Provider instance IDs and tool-call IDs can differ. Keep the association private to the run.
const owners = new WeakMap();
const pendingOwners = new WeakMap();
// Pending rail entries whose tool handler ran over MCP without a toolCallId (matched on next start/complete).
const pendingRailEntries = new WeakMap();
// Runs whose tool_call bridge emits synthetic inner tool.execution_start/complete events directly.
// On those runs, outer tool_call wrapper events are ignored so steps are never double-recorded.
const bridgeManagedRuns = new WeakSet();
// For non-bridge-managed runs (e.g. replays or tests), track synthetic inner step IDs expanded from an outer tool_call.
const expandedOuterCalls = new WeakMap();
const LOOKUP_TOOLS = new Set(["tool_search", "tool_get", "toolsearch"]);
// Shared titles and live work handles belong to the caller, not run snapshots.
const privateRead = name => isHomeTool(name) || /(?:^|[_-])(?:shared_todos|active_work)$/.test(name);
const codeMode = name => /(?:^|[_-])execute$/.test(name);
const liveUpdate = name => /(?:^|[_-])work_interject$/.test(name);
const widgetTool = name => /(?:^|[_-])render_widget$/.test(name);
function stepInput(name, args, clean) {
  if (isHomeTool(name) || (codeMode(name) && /phone_home_/i.test(args?.code))) return "";
  if (widgetTool(name)) return clean(displayValue({ title: args?.title, sizes: args?.layout && Object.keys(args.layout) }, 256));
  if (liveUpdate(name)) return clean(displayValue({ message: args?.message }, 12000));
  return isLocationToolName(name) ? redactLocationStepInput(name, args) : clean(displayValue(args, 12000));
}
function updateReceipt(step) {
  if (liveUpdate(step.name)) step.label = step.status === "Done" ? "Live update accepted" : "Live update not accepted";
}
const privateWrappers = new WeakSet();
const omitResult = step => privateRead(step.name) || privateWrappers.has(step) || (widgetTool(step.name) && step.status !== 'Failed');

function stepOutput(step, value) {
  if (widgetTool(step.name)) {
    // A contrast failure quotes a bound reading. Keep the reason, not the
    // reading or any private image parts, in the activity history.
    if (typeof value !== 'string') return 'Widget request failed.';
    const issue = /\b(light|dark|tinted) contrast \d{1,2}\.\d{2}:1\b/.exec(value);
    if (issue) return `Widget text failed the ${issue[1]} contrast check.`;
    if (value.includes('image/png')) return 'Widget request failed.';
  }
  return displayValue(value, 12000);
}

export function markBridgeManaged(run) {
  if (run) bridgeManagedRuns.add(run);
}
export function isLookupToolName(name) {
  return LOOKUP_TOOLS.has(String(name || "").toLowerCase());
}
export function isReactionStep({ name, source }) {
  return (!source || source === "botkins") && /^(?:mcp__botkins__|botkins[_-])?react$/.test(name);
}

export function isReactionCall(data) {
  const name = data.mcpToolName || data.toolName;
  if (!isToolCallWrapper(name, data.mcpServerName)) return isReactionStep({ name, source: data.mcpServerName });
  const calls = unpackToolCallArgs(data.arguments);
  return calls.length > 0 && calls.every(isReactionStep);
}

export function visibleActivity(run) {
  // Only resolved display content belongs on the wire. Keep the original
  // design and unreferenced readings on the host for the next refresh.
  if (run?.cards?.some(card => card.widget?.layout)) {
    run = { ...run, cards: run.cards.map(card => {
      if (!card.widget?.layout) return card;
      const { layout, data, ...widget } = card.widget;
      return { ...card, widget };
    }) };
  }
  const needsStrip = step => isReactionStep(step) || isHomeTool(step.name);
  const strip = item => {
    if (!item.steps?.some(needsStrip)) return item;
    const steps = item.steps.filter(step => !isReactionStep(step)).map(step => isHomeTool(step.name) ? homeReceipt(step) : step);
    const usedTools = item.usedTools?.filter(name => !isReactionStep({ name }) || steps.some(step => step.name === name));
    return { ...item, steps, usedTools };
  };
  const visible = strip(run);
  if (!run.teamwork?.some(ask => ask.steps?.some(needsStrip))) return visible;
  return { ...visible, teamwork: run.teamwork.map(strip) };
}

function isToolCallWrapper(name, source) {
  return (!source || source === "botkins") && /^(?:mcp__botkins__?|botkins[_-])?tool_call$/i.test(name);
}
function unpackToolCallArgs(args) {
  if (!args || typeof args !== "object") return [];
  if (Array.isArray(args.calls) && args.calls.length > 0) {
    return args.calls
      .filter((entry) => entry && typeof entry.name === "string" && entry.name.trim())
      .map((entry) => ({
        name: entry.name.trim(),
        args: entry.args && typeof entry.args === "object" && !Array.isArray(entry.args) ? entry.args : {},
      }));
  }
  if (typeof args.name === "string" && args.name.trim()) {
    return [{
      name: args.name.trim(),
      args: args.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args : {},
    }];
  }
  return [];
}
function parseBatchOutputs(rawOutput, count) {
  if (rawOutput == null) return [];
  let parsed = rawOutput;
  if (typeof rawOutput === "string") {
    try { parsed = JSON.parse(rawOutput); } catch { return []; }
  }
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.results)) {
    return parsed.results.slice(0, count);
  }
  return [];
}
export function associateHelper(run, instance, toolCallId) {
  if (!instance || !toolCallId) return;
  if (!owners.has(run)) owners.set(run, new Map());
  owners.get(run).set(instance, toolCallId);
  for (const step of run.steps ?? []) if (pendingOwners.get(step) === instance) {
    step.agentId = toolCallId;
    pendingOwners.delete(step);
  }
}
export function helperId(run, instance) {
  return owners.get(run)?.get(instance) ?? run.agents?.find(a => a.id === instance)?.id;
}
/**
 * Link a rail card entry (run.teamwork or run.taskHandoffs) to the exact tool step that created it.
 * Copilot supplies `toolCallId` directly; MCP bridge providers don't pass it in tools/call, so we
 * bind to the uniquely matching in-flight step on `run.steps` (or queue until that step arrives).
 */
export function bindRailStep(run, entry, { toolName, toolCallId, args } = {}) {
  if (!run || !entry) return;
  if (typeof toolCallId === "string" && toolCallId) {
    entry.toolCallId = toolCallId;
    return;
  }
  const match = findMatchingRunningStep(run, toolName, args);
  if (match) {
    entry.toolCallId = match.id;
    return;
  }
  if (!pendingRailEntries.has(run)) pendingRailEntries.set(run, []);
  pendingRailEntries.get(run).push({ entry, toolName, input: args ? displayValue(args, 12000) : "" });
}
function usedRailStepIds(run) {
  const used = new Set();
  for (const item of run.teamwork ?? []) if (item?.toolCallId) used.add(item.toolCallId);
  for (const item of run.taskHandoffs ?? []) if (item?.toolCallId) used.add(item.toolCallId);
  return used;
}
function findMatchingRunningStep(run, toolName, args) {
  const name = String(toolName || "").toLowerCase();
  if (!name) return null;
  const used = usedRailStepIds(run);
  const candidates = (run.steps ?? []).filter(
    (s) => !s.source && s.status === "Running" && !used.has(s.id) && String(s.name || "").toLowerCase() === name,
  );
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && args) {
    const serialized = displayValue(args, 12000);
    const exact = candidates.filter((s) => s.input === serialized);
    if (exact.length === 1) return exact[0];
  }
  return null;
}
function resolvePendingRailEntries(run, step) {
  const queue = pendingRailEntries.get(run);
  if (!queue?.length || step.source) return;
  const stepName = String(step.name || "").toLowerCase();
  const used = usedRailStepIds(run);
  if (used.has(step.id)) return;
  const exactIdx = queue.findIndex(
    (p) => !p.entry.toolCallId && String(p.toolName || "").toLowerCase() === stepName && p.input && p.input === step.input,
  );
  const idx = exactIdx >= 0
    ? exactIdx
    : queue.filter((p) => !p.entry.toolCallId && String(p.toolName || "").toLowerCase() === stepName).length === 1
      ? queue.findIndex((p) => !p.entry.toolCallId && String(p.toolName || "").toLowerCase() === stepName)
      : -1;
  if (idx >= 0) {
    queue[idx].entry.toolCallId = step.id;
    queue.splice(idx, 1);
  }
}
export function recordActivity(run, { type, data, agentId }, notify, { scrubText } = {}) {
  const id = data?.toolCallId;
  if (!id || !type.startsWith("tool.")) return;
  const clean = (value) => (typeof value === "string" && value && typeof scrubText === "function" ? scrubText(value) : value);
  run.steps ??= [];

  // Never record raw `tool_call` wrapper steps. When the live bridge is active on this run,
  // it emits synthetic inner events with `via: "tool_call"`. Otherwise (replays/tests),
  // unwrap single and batched `tool_call` events into one step per inner call here.
  const rawName = data.mcpToolName || data.toolName;
  const wrapper = isToolCallWrapper(rawName, data.mcpServerName) || expandedOuterCalls.get(run)?.has(id);
  const innerCalls = wrapper && type === "tool.execution_start" ? unpackToolCallArgs(data.arguments) : [];
  const home = isHomeTool(rawName) || innerCalls.some(call => isHomeTool(call.name));
  if (type === "tool.execution_start" && (home || privateRead(rawName))) {
    // Code Mode can return a nested read through the outer execute step. It
    // doesn't name its parent, so redact concurrent wrappers conservatively.
    for (const step of run.steps) if (step.status === "Running" && codeMode(step.name)) {
      privateWrappers.add(step);
      delete step.output;
      delete step.progress;
      if (home) { delete step.input; step.label = step.name; }
    }
  }
  if (wrapper) {
    if (bridgeManagedRuns.has(run)) return;
    let map = expandedOuterCalls.get(run);
    if (type === "tool.execution_start") {
      if (!innerCalls.length) return;
      if (!map) { map = new Map(); expandedOuterCalls.set(run, map); }
      const existing = map.get(id);
      if (existing) return;
      const innerIds = [];
      const owner = data.parentToolCallId ?? (agentId && helperId(run, agentId));
      const now = Date.now();
      for (let i = 0; i < innerCalls.length; i++) {
        const inner = innerCalls[i];
        const innerId = innerCalls.length === 1 ? `${id}:inner` : `${id}:inner:${i}`;
        innerIds.push(innerId);
        const step = {
          id: innerId,
          ...(owner && { agentId: owner }),
          name: inner.name,
          via: "tool_call",
          ...(backgroundShell(inner.name, undefined, inner.args) && { background: true }),
          label: clean(toolLabel(inner.name, isLocationToolName(inner.name) ? {} : inner.args)),
          input: stepInput(inner.name, inner.args, clean),
          status: "Running",
          started: now,
          lastActivity: now,
        };
        if (!owner && agentId) pendingOwners.set(step, agentId);
        run.steps.push(step);
        resolvePendingRailEntries(run, step);
      }
      map.set(id, { innerIds, home });
      notify();
      return;
    }
    const { innerIds, home: includesHome } = map?.get(id) ?? {};
    if (!innerIds?.length) return;
    if (type === "tool.execution_complete") {
      const rawOut = data.error?.message ?? data.result?.content ?? data.result?.detailedContent;
      const batchResults = innerIds.length > 1 ? parseBatchOutputs(rawOut, innerIds.length) : [];
      const now = Date.now();
      for (let i = 0; i < innerIds.length; i++) {
        const step = run.steps.find((s) => s.id === innerIds[i]);
        if (!step || step.status === "Stopped") continue;
        const item = batchResults[i];
        const ok = item ? item.ok !== false : !!data.success;
        step.status = ok ? "Done" : data.stopped ? "Stopped" : "Failed";
        updateReceipt(step);
        step.finished = now;
        // Don't copy a malformed or partial batch, including another tool's private
        // response, onto every sibling step when an individual result is missing.
        const matched = !includesHome || item?.name === step.name;
        const itemOut = !matched ? undefined : item ? (item.error ?? item.result) : rawOut;
        if (omitResult(step)) {
          delete step.output;
        } else if (isLocationToolName(step.name)) {
          step.output = redactLocationStepOutput(step.name, itemOut, ok ? "ok" : "error");
        } else if (itemOut != null && !step.output) {
          step.output = clean(stepOutput(step, itemOut));
        }
        if (ok && !isLookupToolName(step.name)) {
          run.usedTools ??= [];
          if (!run.usedTools.includes(step.name)) run.usedTools.push(step.name);
        }
      }
      notify();
    }
    return;
  }

  let step = run.steps.find((s) => s.id === id);
  if (type === "tool.execution_start") {
    if (step) {
      // A start that came before the arguments were written (Pi's toolcall_start) says more later:
      // the arguments, and which MCP server's tool it is once the harness has asked about it.
      if (step.status !== "Running") return;
      const name = data.mcpToolName || data.toolName || step.name;
      const args = data.arguments && typeof data.arguments === "object" && Object.keys(data.arguments).length ? data.arguments : null;
      const input = privateWrappers.has(step) || isHomeTool(name) ? "" : args ? stepInput(name, args, clean) : step.input;
      const source = data.mcpServerName ?? step.source;
      const via = data.via ?? step.via;
      if (name === step.name && source === step.source && input === step.input && via === step.via) return;
      if (isHomeTool(name)) { delete step.output; delete step.progress; }
      Object.assign(step, { name, source, ...(via && { via }), input, label: isHomeTool(name) ? name : args ? clean(toolLabel(name, isLocationToolName(name) ? {} : args)) : step.label, lastActivity: Date.now() });
      resolvePendingRailEntries(run, step);
      notify();
      return;
    }
    const name = data.mcpToolName || data.toolName || "Tool";
    const owner = data.parentToolCallId ?? (agentId && helperId(run, agentId));
    const now = Date.now();
    step = {
      id,
      ...(owner && {agentId:owner}),
      name,
      source: data.mcpServerName,
      ...(data.via && { via: data.via }),
      ...(backgroundShell(name, data.mcpServerName, data.arguments) && { background: true }),
      label: clean(toolLabel(name, isLocationToolName(name) ? {} : data.arguments)),
      input: stepInput(name, data.arguments, clean),
      status: "Running",
      started: now,
      lastActivity: now,
    };
    if (!owner && agentId) pendingOwners.set(step, agentId);
    run.steps.push(step);
    resolvePendingRailEntries(run, step);
  } else if (!step) return;
  else if (type === "tool.backgrounded") {
    // A command that was moved to the background while it ran.
    if (step.background) return;
    step.background = true;
    step.lastActivity = Date.now();
  } else if (type === "tool.execution_progress") {
    if (!omitResult(step)) step.progress = clean(displayValue(data.progressMessage, 1200));
    step.lastActivity = Date.now();
  } else if (type === "tool.shell_output") {
    if (!omitResult(step)) step.output = clean(((step.output || "") + data.text).slice(-12000));
    step.lastActivity = Date.now();
  } else if (type === "tool.execution_partial_result") {
    if (!isLocationToolName(step.name) && !omitResult(step)) {
      step.output = clean(displayValue(data.partialOutput, 12000));
    }
    step.lastActivity = Date.now();
  } else if (type === "tool.execution_complete") {
    // The person stopped it (Workspace.stopHelper): the harness's report of that is not another ending.
    if (step.status === "Stopped") return;
    // `stopped`: the call was written but never ran (a harness ended its message first), so it
    // neither did anything nor failed.
    step.status = data.success ? "Done" : data.stopped ? "Stopped" : "Failed";
    updateReceipt(step);
    step.finished = Date.now();
    const output =
      data.error?.message ??
      data.result?.content ??
      data.result?.detailedContent;
    if (omitResult(step)) {
      delete step.output;
    } else if (isLocationToolName(step.name)) {
      step.output = redactLocationStepOutput(step.name, output, data.success ? "ok" : "error");
    } else if (output && !step.output) {
      step.output = clean(stepOutput(step, output));
    }
    if (data.success && !isLookupToolName(step.name)) {
      run.usedTools ??= [];
      if (!run.usedTools.includes(step.name)) run.usedTools.push(step.name);
    }
  } else return;
  notify();
}
