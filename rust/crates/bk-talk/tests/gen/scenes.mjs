// Scenarios for canvas.mjs, activity.mjs and transcript.mjs: events happen to a run, a chat and a turn,
// each at a time of its own, and what is left is compared. The turn (`task`) is a plain object here.
import { associateHelper, bindRailStep, helperId, markBridgeManaged, recordActivity, visibleActivity } from "../../../../../desktop/desktop/activity.mjs";
import { closeRoute, finishCanvas, liveReasoning, recordCanvas, recordProgress } from "../../../../../desktop/desktop/canvas.mjs";
import { answerReceipt, commitInterim, committedInterims, finishReply, hasCommittedInterim, rawSegmentText, wholeMessage } from "../../../../../desktop/desktop/transcript.mjs";
import { createHash } from "node:crypto";
import { lone, one, over } from "./common.mjs";

const scrubber = (text) => text.replaceAll("SECRET", "***");

// The task's own fields, in the form both sides write them: what is not set is null, and the flags are booleans.
const block = (b) => (b ? { id: b.id, botId: b.botId ?? null, before: b.before ?? "", started: b.started ?? null, text: b.text ?? "", overflow: !!b.overflow, finished: b.finished ?? null } : null);
const taskOf = (t) =>
  t && {
    stream: t.stream ?? "", streamTime: t.streamTime ?? null, streamMessage: t.streamMessage ?? null, sourceText: t.sourceText ?? null, sourceMessageId: t.sourceMessageId ?? null,
    speaker: t.speaker ?? null, thinking: t.thinking ?? "", thinkingBlock: block(t.thinkingBlock), lastProgressAt: t.lastProgressAt ?? null, liveCheck: !!t.liveCheck, replyFrom: t.replyFrom ?? null, cacheState: t.cacheState ?? null,
  };

// A value with its fields in order: the Rust documents write their own fields first, so the state is compared that way.
const sorted = (value) => (Array.isArray(value) ? value.map(sorted) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value);
const plain = (value) => JSON.parse(JSON.stringify(value));

// A long text is kept as its length and its hash, and a long list of requests as its length and its ends:
// what such a scene shows is the cut, not the text.
const hash = (text) => ({ len: text.length, sha256: createHash("sha256").update(text, "utf8").digest("hex") });
const shrunk = (value) => (typeof value === "string" ? (value.length > 300 ? hash(value) : value) : Array.isArray(value) ? value.map(shrunk) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrunk(v)])) : value);
const ends = (list) => (Array.isArray(list) ? { length: list.length, first: list[0], last: list.at(-1) } : list);

// `{ "$each": [count, field, row] }` is a list of `count` copies of `row`, each with its place (from 1) in `field`.
const expand = (value) => {
  if (Array.isArray(value)) return value.map(expand);
  if (!value || typeof value !== "object") return value;
  if (value.$pad) return value.$pad[0].padEnd(value.$pad[1], value.$pad[2]);
  if (value.$each) return Array.from({ length: value.$each[0] }, (_, i) => ({ ...value.$each[2], [value.$each[1]]: i + 1 }));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
};

/** Plays the events of a scene with the real modules and writes down what is left. */
export function play(scene) {
  const events = expand(scene.events);
  const run = structuredClone(scene.run);
  const chat = scene.chat ? structuredClone(scene.chat) : undefined;
  const task = scene.task ? structuredClone(scene.task) : undefined;
  const rets = [];
  const notifies = [];
  const clock = Date.now;
  try {
    for (const event of events) {
      Date.now = () => event.now;
      let notified = 0;
      const notify = () => notified++;
      let ret;
      switch (event.op) {
        case "canvas": ret = recordCanvas(run, chat, task, { type: event.type, data: event.data, agentId: event.agentId }); break;
        case "activity": ret = recordActivity(run, { type: event.type, data: event.data, agentId: event.agentId }, notify, event.scrub ? { scrubText: scrubber } : {}); break;
        case "bridge": markBridgeManaged(run); break;
        case "associate": associateHelper(run, event.instance, event.toolCallId); break;
        case "helper_id": ret = helperId(run, event.instance) ?? null; break;
        case "bind": bindRailStep(run, run[event.list][event.index], { toolName: event.toolName, toolCallId: event.toolCallId, args: event.args }); break;
        case "progress": recordProgress(task, event.streaming); break;
        case "finish_canvas": finishCanvas(run); break;
        case "close_route": closeRoute(run, event.at ?? undefined); break;
        case "commit": commitInterim(chat, run, task); break;
        case "finish_reply": finishReply(chat, run, task, event.final ?? undefined); break;
        case "whole": wholeMessage(task, event.data); break;
        case "task": Object.assign(task, event.patch); for (const key of event.drop ?? []) delete task[key]; break;
        case "committed": ret = committedInterims(chat, run, task).map((m) => chat.messages.indexOf(m)); break;
        case "thinking": ret = task.thinking ?? ""; break;
        case "has_committed": ret = hasCommittedInterim(chat, run, task); break;
        case "live_reasoning": ret = liveReasoning(run, task) ?? null; break;
        case "visible": ret = visibleActivity(run); break;
        default: throw new Error("unknown event " + event.op);
      }
      rets.push(ret === undefined ? null : structuredClone(ret));
      notifies.push(notified);
    }
  } finally {
    Date.now = clock;
  }
  // The saved run keeps its steps apart, and an empty list is no list there.
  if (!run.steps?.length) delete run.steps;
  const part = (key) => run[key] ?? null;
  const ordered = { reasoning: part("reasoning"), agents: part("agents"), usage: part("usage"), contextBreakdown: part("contextBreakdown"), route: part("route"), context: chat?.context ?? null, thinkingBlock: block(task?.thinkingBlock), usedTools: part("usedTools"), calls: part("calls") };
  // Each of these is kept once, in its own order, and not again in the run and the chat.
  const rest = { ...run };
  for (const key of ["reasoning", "agents", "usage", "contextBreakdown", "route", "usedTools", "calls"]) delete rest[key];
  const restChat = chat && { ...chat };
  if (restChat) delete restChat.context;
  const state = { rets, notifies, run: rest, chat: restChat ?? null, task: taskOf(task) ?? null, raw: chat ? chat.messages.map((m) => rawSegmentText(m)) : null };
  if (scene.shrink) return { state: sorted(shrunk(plain(state))), ordered: shrunk(plain(ordered)) };
  if (scene.ends && ordered.usage) ordered.usage = { ...ordered.usage, requests: ends(ordered.usage.requests) };
  return { state: sorted(plain(state)), ordered };
}

const baseRun = (more = {}) => ({ id: "r1", chatId: "c1", botId: "b1", time: 1000, status: "Working", steps: [], ...more });
const baseChat = (more = {}) => ({ id: "c1", botId: "b1", time: 900, messages: [{ role: "user", text: "Hi", time: 950 }], ...more });
const ev = (op, now, more = {}) => ({ op, now, ...more });
const canvas = (now, type, data, agentId) => ev("canvas", now, { type, data, ...(agentId ? { agentId } : {}) });
const act = (now, type, data, more = {}) => ev("activity", now, { type, data, ...more });

export function cases() {
  const out = [];
  const scene = (name, s) => {
    // A turn that has helpers has a turn object, which is where their owners are kept.
    const helpers = s.events.some((e) => e.op === "canvas" && e.type === "subagent.started");
    const made = one("scene", [{ name, ...(helpers && !s.task ? { task: { stream: "" } } : {}), ...s }], play);
    if (!made) console.error("scene dropped:", name);
    out.push(made);
  };

  // ---- reasoning
  const reason = (now, id, text, delta = true) => canvas(now, delta ? "assistant.reasoning_delta" : "assistant.reasoning", delta ? { reasoningId: id, deltaContent: text } : { reasoningId: id, content: text });
  scene("reasoning deltas", { run: baseRun(), chat: baseChat(), task: { stream: "" }, events: [reason(2000, "a", "Think"), reason(2100, "a", "ing about"), reason(2200, "a", " it"), reason(2300, "b", "Second"), reason(2400, "a", " more"), ev("live_reasoning", 2500), ev("finish_canvas", 3000)] });
  scene("reasoning without a turn", { run: baseRun(), events: [reason(2000, "a", "No task"), reason(2100, "a", " here"), reason(2200, "a", "Final text", false), reason(2300, "b", "More", false)] });
  scene("reasoning of a speaker", { run: baseRun(), task: { stream: "", speaker: "bot-2", thinking: "earlier thought" }, events: [reason(2000, "a", "Mine"), reason(2100, "a", " goes on"), ev("task", 2150, { patch: { speaker: "bot-3" } }), reason(2200, "a", "Theirs"), reason(2300, "a", "Complete", false), ev("live_reasoning", 2400)] });
  scene("reasoning with spaces and agents", { run: baseRun(), task: { stream: "" }, events: [reason(2000, "a", "  "), reason(2100, "a", ""), reason(2200, "a", "x", false), canvas(2300, "assistant.reasoning_delta", { reasoningId: "z", deltaContent: "from agent" }, "agent-1"), canvas(2400, "assistant.reasoning_delta", { deltaContent: "no id" }), canvas(2500, "assistant.reasoning", { reasoningId: "q", content: "   " }), canvas(2600, "assistant.reasoning_delta", { reasoningId: "q", deltaContent: 5 }), canvas(2700, "assistant.reasoning", null)] });
  scene("reasoning cut at the cap", { run: baseRun(), task: { stream: "" }, events: [reason(2000, "a", "a".repeat(15000)), reason(2100, "a", "b".repeat(8000)), reason(2200, "b", "c".repeat(100)), ev("live_reasoning", 2300), reason(2400, "a", "d".repeat(100), false), ev("live_reasoning", 2500), ev("finish_canvas", 2600)] });
  scene("one huge block", { shrink: true, run: baseRun(), task: { stream: "" }, events: [reason(2000, "a", "w".repeat(30000) + " tail " + "z".repeat(5000)), ev("live_reasoning", 2100), reason(2200, "a", "y".repeat(10)), reason(2300, "a", "n".repeat(25000) + " " + "m".repeat(12000), false), ev("live_reasoning", 2400), ev("finish_canvas", 2500)] });
  scene("reasoning full then more", { run: baseRun({ reasoning: [{ id: "old", text: "o".repeat(19990), started: 1, finished: 2 }] }), task: { stream: "" }, events: [reason(2000, "a", "0123456789ABCDEF"), reason(2100, "a", "more"), reason(2200, "old", "p".repeat(100), false), reason(2300, "c", "no room")] });
  scene("progress sampling", { run: baseRun(), task: { stream: "", lastProgressAt: 1000 }, events: [reason(1500, "a", "fast"), reason(2900, "a", " stream"), reason(3100, "a", "x"), ev("task", 3200, { patch: { liveCheck: true } }), ev("progress", 3300, { streaming: true }), ev("progress", 3400, { streaming: false }), ev("progress", 3500, { streaming: true })] });
  scene("progress at the start", { run: baseRun(), task: { stream: "" }, events: [ev("progress", 100, { streaming: true }), ev("progress", 200, { streaming: true }), ev("progress", 2200, { streaming: true }), reason(2300, "r", "hello", false)] });
  scene("finish reasoning", { run: baseRun({ reasoning: [{ id: "a", text: "keep", started: 1 }, { id: "b", text: "  ", started: 2 }, { id: "c", text: "done", started: 3, finished: 4 }] }), events: [ev("finish_canvas", 5000)] });
  scene("finish nothing", { run: baseRun({ reasoning: [{ id: "b", text: " ", started: 2 }] }), events: [ev("finish_canvas", 5000)] });

  // The turns of canvas.test.mjs, as events.
  const thought = (now, id, text) => reason(now, id, text);
  scene("the first turn of canvas.test", { run: baseRun({ model: { provider: "copilot", model: "m1" } }), chat: baseChat(), task: { stream: "", cacheState: { model: "m1", expiresAt: 5 } }, events: [
    thought(100, "r1", "Let me "), thought(110, "r1", "think."), canvas(120, "assistant.reasoning_delta", { reasoningId: "x", deltaContent: "helper" }, "sub"), ev("thinking", 125), reason(130, "r1", "Let me think.", false),
    canvas(140, "assistant.usage", { model: "m1", inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 30, cost: 1, copilotUsage: { totalNanoAiu: 2_500_000_000 }, aiCreditsStatus: "complete", duration: 900 }),
    canvas(150, "assistant.usage", { model: "m2", inputTokens: 10, outputTokens: 5, copilotUsage: { totalNanoAiu: 500_000_000 }, aiCreditsStatus: "complete" }, "sub"),
    canvas(160, "session.usage_info", { currentTokens: 3800, tokenLimit: 10000, messagesLength: 4 }),
    canvas(170, "subagent.started", { toolCallId: "a1", agentName: "explore", agentDisplayName: "Explorer", agentDescription: "Looks around" }), canvas(180, "subagent.started", { toolCallId: "a2", agentName: "task", agentDisplayName: "Task", agentDescription: "" }),
    canvas(190, "subagent.completed", { toolCallId: "a1", agentName: "explore", agentDisplayName: "Explorer" }), canvas(200, "subagent.failed", { toolCallId: "a2", agentName: "task", agentDisplayName: "Task", error: "boom" }),
    act(210, "tool.execution_start", { toolCallId: "t1", toolName: "bash", arguments: { command: "ls -la" } }), act(220, "tool.execution_complete", { toolCallId: "t1", success: true }), act(230, "tool.execution_start", { toolCallId: "t2", toolName: "view", arguments: { path: "/a" } }), act(240, "tool.execution_complete", { toolCallId: "t2", success: true }), ev("finish_canvas", 250)] });
  scene("reasoning is capped per run", { run: baseRun(), task: { stream: "" }, events: Array.from({ length: 30 }, (_, i) => reason(100 + i, "r" + (i % 3), "x".repeat(1000))).concat([ev("finish_canvas", 500)]) });
  const opening = "Checking the queue. ";
  const saved = { $pad: [opening, 20000, "a"] };
  const continuation = { $pad: [" working or not", 4005, "x"] };
  scene("live thinking keeps rolling", { shrink: true, run: baseRun(), task: { stream: "" }, events: [
    canvas(100, "assistant.reasoning_delta", { reasoningId: "a", deltaContent: saved }), canvas(110, "assistant.reasoning_delta", { reasoningId: "a", deltaContent: "more" }), ev("live_reasoning", 115), canvas(120, "assistant.reasoning", { reasoningId: "a" }), ev("thinking", 125),
    thought(130, "b", "draft"), thought(140, "b", " text"), ev("live_reasoning", 145), ev("thinking", 146), canvas(150, "assistant.reasoning_delta", { reasoningId: "b", deltaContent: continuation }), ev("live_reasoning", 155),
    canvas(160, "assistant.reasoning", { reasoningId: "b", content: { $pad: ["Revised heading. " + " working or not", 4022, "x"] } }), ev("live_reasoning", 165), ev("thinking", 166),
    ...Array.from({ length: 40 }, (_, i) => thought(200 + i, "next" + i, "x")), ev("live_reasoning", 300), ev("thinking", 301), ev("finish_canvas", 400)] });
  scene("work summaries use tool names only", { run: baseRun({ steps: [{ id: "1", name: "bash", label: "rm -rf secret" }, { id: "2", name: "bash" }, { id: "3", name: "bash" }, { id: "4", name: "view" }, { id: "5", name: "view" }, { id: "6", name: "web_search" }, { id: "7", name: "report_intent" }] }), events: [ev("finish_canvas", 100)] });
  scene("work summary of an outside tool", { run: baseRun({ steps: [{ id: "1", name: "lookup", source: "my-mcp" }] }), events: [ev("finish_canvas", 100)] });
  scene("work summary of nothing", { run: baseRun({ steps: [{ id: "1", name: "report_intent" }], summary: "stale" }), events: [ev("finish_canvas", 100)] });

  // ---- helpers
  const agentRun = (more = {}) => baseRun({ steps: [{ id: "tc1", name: "task", status: "Running", input: JSON.stringify({ prompt: "From the step" }) }], ...more });
  scene("helper lifecycle", { run: agentRun(), events: [canvas(2000, "subagent.started", { toolCallId: "tc1", agentName: "researcher", prompt: "Look it up" }), canvas(2100, "subagent.started", { toolCallId: "tc1", agentName: "researcher" }), canvas(2200, "assistant.intent", { intent: "Searching" }, "tc1"), canvas(2300, "assistant.usage", { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, model: "claude-opus-4-5" }, "tc1"), canvas(2400, "subagent.completed", { toolCallId: "tc1", result: "Found it" }), canvas(2500, "subagent.completed", { toolCallId: "tc1" }), ev("finish_canvas", 3000)] });
  scene("helper prompt from the step", { run: agentRun(), events: [canvas(2000, "subagent.started", { toolCallId: "tc1", agentDisplayName: "Display", agentDescription: "d".repeat(400), instanceId: "inst-1" }), ev("helper_id", 2100, { instance: "inst-1" }), ev("helper_id", 2200, { instance: "tc1" }), ev("helper_id", 2300, { instance: "nobody" }), canvas(2400, "assistant.intent", { intent: "i".repeat(5000) }, "inst-1"), canvas(2500, "subagent.failed", { toolCallId: "tc1", error: "e".repeat(600) })] });
  scene("helper stopped and cancelled", { run: agentRun(), events: [canvas(2000, "subagent.started", { toolCallId: "tc1" }), canvas(2100, "subagent.completed", { toolCallId: "tc1", stopped: true, detail: "Because" }), canvas(2200, "subagent.completed", { toolCallId: "tc1", result: "ignored" }), canvas(2300, "subagent.started", { toolCallId: "tc2", prompt: 5 }), canvas(2400, "subagent.completed", { toolCallId: "tc2", cancelled: true, result: "partial" }), canvas(2500, "subagent.started", { toolCallId: "tc3", prompt: "p".repeat(5000), agentName: "x" }), canvas(2600, "subagent.failed", { toolCallId: "tc3" }), canvas(2700, "subagent.failed", { toolCallId: "tc4" }), canvas(2800, "subagent.completed", null), canvas(2900, "subagent.started", {}), canvas(3000, "subagent.started", { toolCallId: "tc5", agentName: "five" }), canvas(3100, "subagent.completed", { toolCallId: "tc5", stopped: true })] });
  scene("helper running at the end", { run: agentRun({ agents: [{ id: "tc1", name: "A", status: "Running", started: 1, stoppable: true }, { id: "tc2", name: "B", status: "Running", started: 2, childWork: true, stoppable: true }, { id: "tc3", name: "C", status: "Done", started: 3 }], steps: [{ id: "s1", name: "bash", status: "Done", stoppable: true }, { id: "s2", name: "view", status: "Running", stoppable: true }], route: [{ id: "x", status: "running" }, { id: "y", status: "done" }] }), events: [ev("finish_canvas", 4000)] });
  scene("route closed", { run: baseRun({ route: [{ id: "x", status: "running" }, { id: "y", status: "done" }, { id: "z", status: "running" }] }), events: [ev("close_route", 100, { at: 555 }), ev("close_route", 200, { at: null })] });
  scene("route closed without time", { run: baseRun({ route: [{ id: "x", status: "running" }] }), events: [ev("close_route", 100, { at: null })] });

  // ---- usage_info
  const info = (now, data, agentId) => canvas(now, "session.usage_info", data, agentId);
  scene("usage info", { run: baseRun(), chat: baseChat(), task: { stream: "", cacheState: { read: 5 } }, events: [info(2000, { tokenLimit: 200000, currentTokens: 5000, systemTokens: 1000, toolDefinitionsTokens: 2000, subagentDefinitionsTokens: 300, conversationTokens: 1700, toolCount: 12, subagentCount: 2, messagesLength: 14 }), info(2100, { tokenLimit: 200000, currentTokens: 0, systemTokens: 100, toolDefinitionsTokens: 200, subagentDefinitionsTokens: 50, conversationTokens: 10 }), info(2200, { tokenLimit: 1000, currentTokens: 10 }), info(2300, { tokenLimit: 0, currentTokens: 10 }), info(2400, { tokenLimit: 10 }, "agent"), info(2500, null)] });
  scene("usage info odd numbers", { run: baseRun(), chat: baseChat({ context: { cache: { ttl: 300 } } }), events: [info(2000, { tokenLimit: 5, currentTokens: -1, systemTokens: "5", toolDefinitionsTokens: 3.5, subagentDefinitionsTokens: 0, conversationTokens: NaN, toolCount: 2.5, subagentCount: -1, messagesLength: 3 }), info(2100, { tokenLimit: 5, currentTokens: 500, subagentDefinitionsTokens: 20, cache: { read: 1 } }), info(2200, { tokenLimit: 5, systemTokens: 50, subagentDefinitionsTokens: 20, toolDefinitionsTokens: 10, currentTokens: 0 }), info(2300, { tokenLimit: 5, currentTokens: 5, subagentDefinitionsTokens: 10, systemTokens: 100, toolDefinitionsTokens: 100, conversationTokens: 100 })] });
  scene("usage info without a chat", { run: baseRun(), events: [info(2000, { tokenLimit: 5, currentTokens: 5 })] });
  scene("usage info of a single part", { run: baseRun(), chat: baseChat(), events: [info(2000, { tokenLimit: 100, subagentDefinitionsTokens: 1 }), info(2100, { tokenLimit: 100, subagentDefinitionsTokens: 0, conversationTokens: 7 }), info(2200, { tokenLimit: 100, subagentDefinitionsTokens: 0, toolDefinitionsTokens: 0, systemTokens: 0, currentTokens: 0 })] });

  // ---- usage
  const usage = (now, data, agentId) => canvas(now, "assistant.usage", data, agentId);
  const models = ["claude-opus-4-5", "claude-sonnet-4-5", "gpt-5", "gpt-5-mini", "unknown-model-x", "opus", "claude-haiku-4-5", "gemini-2.5-pro"];
  const tokens = { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 5000, cacheWriteTokens: 800 };
  for (const [provider, harness, model] of [["anthropic", "anthropic", "claude-opus-4-5"], ["openai", "openai", "gpt-5"], ["claude", "claude", "claude-opus-4-5"], ["codex", "codex", "gpt-5"], ["copilot", "copilot", "gpt-5"], ["ollama", "ollama", "unknown-model-x"], ["openrouter", "openrouter", "claude-opus-4-5"], ["google", "google", "gemini-2.5-pro"], ["anthropic", "claude", "claude-sonnet-4-5"], ["openai", "codex", "gpt-5-mini"], ["botkins-router", "botkins-router", "claude-opus-4-5"], ["lmstudio", "lmstudio", "unknown-model-x"]]) {
    {
      scene(`usage ${provider}/${harness}/${model}`, { run: baseRun({ model: { provider, harness, model } }), chat: baseChat(), events: [usage(2000, { ...tokens, model, duration: 900, firstTokenMs: 123.6 }), usage(2100, { ...tokens, model, cost: 0.5, firstTokenMs: 5 })] });
    }
  }
  scene("usage billing hints", { run: baseRun({ model: { provider: "claude", model: "claude-opus-4-5" } }), events: [usage(2000, { ...tokens, model: "claude-opus-4-5", metered: true }), usage(2100, { ...tokens, model: "claude-opus-4-5", cost: 0.25, metered: true }), usage(2200, { inputTokens: 1, model: "gpt-5", local: true }), usage(2300, { inputTokens: 1, model: "gpt-5", billing: "credits", aiCredits: 2.5, cost: 0.02 }), usage(2400, { inputTokens: 1, model: "gpt-5", aiCredits: 1 })] });
  scene("usage credits", { run: baseRun({ model: { provider: "copilot", model: "gpt-5" } }), events: [usage(2000, { ...tokens, model: "gpt-5", aiCredits: 1.25, cost: 0.0125 }), usage(2100, { ...tokens, model: "gpt-5", aiCredits: 0.75 }), usage(2200, { ...tokens, model: "gpt-5", cost: 0.1 })] });
  scene("usage api costs", { run: baseRun({ model: { provider: "anthropic", model: "claude-opus-4-5" } }), events: [usage(2000, { ...tokens, model: "claude-opus-4-5", cost: 0.123456789012 }), usage(2100, { ...tokens, model: "claude-opus-4-5", cost: 0.000000000049 }), usage(2200, { ...tokens, model: "claude-opus-4-5" }), usage(2300, { ...tokens, model: "unknown-model-x" })] });
  scene("usage requests list", { run: baseRun({ model: { provider: "anthropic", model: "claude-opus-4-5" } }), events: [usage(2000, { model: "claude-opus-4-5", inputTokens: 5, requests: [{ inputTokens: 100, outputTokens: 10, model: "claude-opus-4-5" }, { inputTokens: 50, outputTokens: 5, cacheReadTokens: 1000, model: "claude-haiku-4-5" }, { inputTokens: 7 }] }), usage(2100, { model: "gpt-5", requests: [] }), usage(2200, { model: "claude-opus-4-5", requests: "x", inputTokens: 3 })] });
  scene("usage many requests", { ends: true, run: baseRun({ model: { provider: "anthropic", model: "claude-opus-4-5" } }), events: [usage(2000, { model: "claude-opus-4-5", requests: { $each: [510, "inputTokens", { outputTokens: 1, model: "claude-opus-4-5" }] } })] });
  scene("usage aliases", { run: baseRun({ model: { provider: "claude", harness: "claude", model: "opus" } }), events: [usage(2000, { model: "opus", resolvedModel: "claude-opus-4-5", ...tokens }), usage(2100, { model: "sonnet", ...tokens }), usage(2200, { model: "claude-opus-4-5", resolvedModel: "claude-opus-4-1" })] });
  scene("usage durations and first token", { run: baseRun({ model: { provider: "anthropic", model: "m" } }), events: [usage(2000, { inputTokens: 1, duration: 100, firstTokenMs: -1 }), usage(2100, { inputTokens: 1, duration: 50, firstTokenMs: 0 }), usage(2200, { inputTokens: 1, firstTokenMs: 9 }), usage(2300, { inputTokens: 1, firstTokenMs: "5" })] });
  scene("usage first token of a helper", { run: baseRun({ model: { provider: "anthropic", model: "m" }, agents: [{ id: "h1", name: "H", status: "Running", started: 1 }] }), events: [usage(2000, { inputTokens: 5, outputTokens: 2, firstTokenMs: 7, model: "claude-opus-4-5" }, "h1"), usage(2100, { inputTokens: 5, firstTokenMs: 8 }, "nobody"), usage(2200, { inputTokens: 5, firstTokenMs: 8, model: "claude-opus-4-5" })] });
  scene("usage with no data", { run: baseRun(), events: [usage(2000, null), usage(2100, {}), usage(2200, { inputTokens: 5, outputTokens: null })] });
  scene("usage of workers", { run: baseRun({ model: { provider: "claude", harness: "claude", model: "claude-opus-4-5" } }), events: [usage(2000, { ...tokens, model: "claude-opus-4-5" }), usage(2100, { inputTokens: 100, outputTokens: 20, model: "gpt-5", workerProvider: "openai", cost: 0.4 }, "w1"), usage(2200, { inputTokens: 100, outputTokens: 20, model: "gpt-5", workerProvider: "openai" }, "w1"), usage(2300, { inputTokens: 10, model: "unknown-model-x", workerProvider: "openai" }, "w2"), usage(2400, { inputTokens: 10, model: "gpt-5", workerProvider: "codex", duration: 70 }, "w3"), usage(2500, { inputTokens: 10, model: "gpt-5", workerProvider: "ollama" }, "w4"), usage(2600, { inputTokens: 10, model: "gpt-5", workerProvider: "copilot", aiCredits: 3, cost: 0.03 }, "w5"), usage(2700, { inputTokens: 1, model: "gpt-5", workerProvider: "openai", requests: [{ inputTokens: 5, model: "gpt-5" }, { inputTokens: 6 }] }, "w6".repeat(30)), usage(2800, { inputTokens: 1, model: "claude-opus-4-5", metered: true }), usage(2900, { inputTokens: 1, model: "gpt-5", workerProvider: "openai", billing: "plan" }, "w7")] });
  scene("usage of a worker then the turn", { run: baseRun({ model: { provider: "anthropic", model: "claude-opus-4-5" } }), events: [usage(2000, { inputTokens: 100, model: "gpt-5", workerProvider: "openai", cost: 0.4 }, "w1"), usage(2100, { inputTokens: 100, outputTokens: 50, model: "claude-opus-4-5", cost: 0.3 }), usage(2200, { inputTokens: 100, model: "claude-opus-4-5" })] });
  scene("usage of the same provider helper", { run: baseRun({ model: { provider: "anthropic", model: "claude-opus-4-5" }, agents: [{ id: "h1", name: "H", status: "Running", started: 1 }] }), events: [usage(2000, { ...tokens, model: "claude-haiku-4-5" }, "h1"), usage(2100, { ...tokens, model: "claude-haiku-4-5" }, "h1")] });
  scene("usage in a session chat", { run: baseRun({ model: { provider: "claude", harness: "claude", model: "opus" } }), chat: baseChat({ sessionId: "sess-1" }), events: [usage(2000, { ...tokens, model: "opus" })] });
  scene("usage unknown events", { run: baseRun(), events: [canvas(2000, "assistant.other", {}), canvas(2100, "tool.execution_start", { toolCallId: "x" }), canvas(2200, "assistant.intent", { intent: "x" }), canvas(2300, "assistant.intent", { intent: "x" }, "nobody")] });

  // ---- tool activity
  const start = (now, id, name, args, more = {}) => act(now, "tool.execution_start", { toolCallId: id, toolName: name, arguments: args, ...more.data }, more);
  const done = (now, id, content, more = {}) => act(now, "tool.execution_complete", { toolCallId: id, success: true, result: { content }, ...more.data }, more);
  const fail = (now, id, message, more = {}) => act(now, "tool.execution_complete", { toolCallId: id, success: false, error: { message }, ...more.data }, more);
  const plainRun = () => baseRun({ steps: [] });
  scene("a command", { run: plainRun(), events: [start(2000, "t1", "bash", { command: "cd /w && npm test\nsecond line", description: "" }), act(2100, "tool.execution_progress", { toolCallId: "t1", progressMessage: "Running" }), act(2200, "tool.shell_output", { toolCallId: "t1", text: "out1\n" }), act(2300, "tool.shell_output", { toolCallId: "t1", text: "out2\n" }), act(2400, "tool.backgrounded", { toolCallId: "t1" }), act(2500, "tool.backgrounded", { toolCallId: "t1" }), done(2600, "t1", "all passed"), done(2700, "t1", "again")] });
  scene("tools of every kind", { run: plainRun(), events: [start(2000, "t1", "view", { path: "/a/b.js" }), done(2100, "t1", "content"), start(2200, "t2", "grep", { query: "TODO", extra: 1 }), fail(2300, "t2", "bad regex"), start(2400, "t3", "web_fetch", { url: "https://example.com/x" }), act(2450, "tool.execution_complete", { toolCallId: "t3", success: false, stopped: true }), start(2500, "t4", "edit", { file_path: "/x", description: "Fix it" }), done(2600, "t4", { rich: true }), start(2700, "t5", "unnamed", undefined), done(2800, "t5", ""), start(2900, "t6", undefined, { command: "ls" }, { data: { mcpToolName: "mcp__srv__tool", mcpServerName: "srv", via: "x" } }), done(3000, "t6", "r"), start(3100, "t7", "tool_search", { query: "q" }), done(3200, "t7", "found"), ev("finish_canvas", 3300)] });
  scene("a start that says more later", { run: plainRun(), events: [start(2000, "t1", "bash", {}), start(2100, "t1", "bash", { command: "ls" }), start(2200, "t1", "bash", { command: "ls" }), start(2300, "t1", "bash", { command: "ls" }, { data: { mcpServerName: "srv" } }), start(2400, "t1", "bash", { command: "ls" }, { data: { mcpServerName: "srv", via: "tool_call" } }), done(2500, "t1", "x"), start(2600, "t1", "bash", { command: "later" })] });
  scene("progress and output of a missing step", { run: plainRun(), events: [act(2000, "tool.execution_progress", { toolCallId: "nope", progressMessage: "x" }), act(2100, "tool.other", { toolCallId: "nope" }), act(2200, "agent.other", { toolCallId: "nope" }), act(2300, "tool.execution_start", {}), start(2400, "t1", "bash", { command: "x" }), act(2500, "tool.weird", { toolCallId: "t1" }), act(2600, "tool.execution_partial_result", { toolCallId: "t1", partialOutput: { a: 1 } }), act(2700, "tool.execution_partial_result", { toolCallId: "t1", partialOutput: "p".repeat(13000) }), act(2800, "tool.execution_progress", { toolCallId: "t1", progressMessage: "p".repeat(2000) }), act(2900, "tool.shell_output", { toolCallId: "t1", text: "s".repeat(13000) }), act(3000, "tool.shell_output", { toolCallId: "t1", text: "tail" }), done(3100, "t1", "ignored: output exists")] });
  scene("secrets are scrubbed", { run: plainRun(), events: [start(2000, "t1", "bash", { command: "echo SECRET", description: "uses SECRET" }, { scrub: true }), act(2100, "tool.shell_output", { toolCallId: "t1", text: "SECRET out" }, { scrub: true }), act(2200, "tool.execution_progress", { toolCallId: "t1", progressMessage: "SECRET" }, { scrub: true }), done(2300, "t1", "result SECRET", { scrub: true }), start(2400, "t2", "bash", { command: "x" }, { scrub: true }), act(2500, "tool.execution_partial_result", { toolCallId: "t2", partialOutput: "SECRET" }, { scrub: true }), fail(2600, "t2", "SECRET failed", { scrub: true })] });
  scene("home tools", { run: baseRun({ steps: [{ id: "x1", name: "execute", status: "Running", input: "{}", output: "o", progress: "p", label: "execute" }, { id: "x2", name: "execute", status: "Done" }] }), events: [start(2000, "h1", "phone_home_list", { room: "kitchen" }), done(2100, "h1", "lights: on"), start(2200, "h2", "mcp__srv__phone_home_status", { a: 1 }), act(2250, "tool.execution_progress", { toolCallId: "h2", progressMessage: "hm" }), done(2300, "h2", "x"), ev("visible", 2400)] });
  scene("private reads and code mode", { run: baseRun({ steps: [{ id: "x1", name: "execute", status: "Running", input: '{"code":"phone_home_list"}', output: "o", progress: "p", label: "execute" }, { id: "x2", name: "run_execute", status: "Running", input: "{}", output: "o2", label: "l" }] }), events: [start(2000, "p1", "shared_todos", {}), act(2050, "tool.execution_progress", { toolCallId: "x1", progressMessage: "still private" }), done(2100, "p1", "secret todos"), start(2200, "p2", "mcp__x__active_work", {}), done(2300, "p2", "work"), start(2400, "x3", "execute", { code: "phone_home_list()" }), done(2500, "x3", "result"), start(2600, "x4", "execute", { code: "other()" }), done(2700, "x4", "result 2"), act(2800, "tool.shell_output", { toolCallId: "x2", text: "added" }), act(2900, "tool.execution_partial_result", { toolCallId: "x2", partialOutput: "added" }), done(3000, "x1", "after"), done(3100, "x2", "after 2")] });
  scene("live updates", { shrink: true, run: plainRun(), events: [start(2000, "u1", "work_interject", { message: "m".repeat(13000) }), done(2100, "u1", "ok"), start(2200, "u2", "mcp__s__work_interject", { message: "hi" }), fail(2300, "u2", "no"), start(2400, "u3", "work_interject", { message: "x" }), act(2500, "tool.execution_complete", { toolCallId: "u3", success: false, stopped: true })] });
  scene("widgets", { run: plainRun(), events: [start(2000, "w1", "render_widget", { title: "T", layout: { a: 1, b: 2 }, data: { secret: 1 } }), done(2100, "w1", "ok"), start(2200, "w2", "render_widget", { title: "U" }), fail(2300, "w2", "light contrast 2.50:1 failed"), start(2400, "w3", "render_widget", { title: "V", layout: {} }), fail(2500, "w3", "dark contrast 12.00:1"), start(2600, "w4", "render_widget", { title: "W" }), fail(2700, "w4", "tinted contrast 1.00:1 x"), start(2800, "w5", "mcp__s__render_widget", {}), fail(2900, "w5", "has image/png data"), start(3000, "w6", "render_widget", {}), fail(3100, "w6", { not: "text" }), start(3200, "w7", "render_widget", {}), fail(3300, "w7", "plain failure"), start(3400, "w8", "render_widget", { title: "x" }), act(3500, "tool.execution_complete", { toolCallId: "w8", success: false, result: { detailedContent: "dark contrast 3.10:1" } })] });
  scene("location tools", { run: plainRun(), events: [start(2000, "l1", "resolve_location", { detail: "exact", stated_in_chat: "my home" }), done(2100, "l1", JSON.stringify({ found: true, source: "stated_in_chat", location: { city: "Rome" } })), start(2200, "l2", "mcp__srv__phone_location", { detail: "city" }), fail(2300, "l2", "no permission"), start(2400, "l3", "resolve_location", {}), act(2450, "tool.execution_partial_result", { toolCallId: "l3", partialOutput: "lat 1.2" }), done(2500, "l3", "not json"), start(2600, "l4", "phone_location", "x"), done(2700, "l4", undefined)] });
  scene("a wrapper that batches", { run: plainRun(), events: [start(2000, "o1", "tool_call", { calls: [{ name: "bash", args: { command: "ls" } }, { name: "view", args: { path: "/a" } }, { name: "  ", args: {} }, { name: "grep" }] }), act(2100, "tool.execution_progress", { toolCallId: "o1", progressMessage: "ignored" }), done(2200, "o1", JSON.stringify({ results: [{ ok: true, result: "r1" }, { ok: false, error: "e2" }, { name: "x", result: "r3" }] })), done(2300, "o1", "again")] });
  scene("a wrapper of one", { run: plainRun(), events: [start(2000, "o2", "mcp__botkins__tool_call", { name: "bash", args: { command: "run tests" } }, { data: { parentToolCallId: "parent-1" } }), done(2100, "o2", "fine"), start(2200, "o3", "botkins_tool_call", { name: "view", args: [1] }, { agentId: "inst-9" }), fail(2300, "o3", "bad"), start(2400, "o4", "tool_call", {}), start(2500, "o5", "tool_call", { name: "tool_get", args: { name: "bash" } }), done(2600, "o5", "def"), start(2700, "o6", "tool_call", { name: "bash", args: {} }, { data: { mcpServerName: "other" } }), done(2800, "o6", "x")] });
  scene("a wrapper with homes", { run: plainRun(), events: [start(2000, "o1", "tool_call", { calls: [{ name: "phone_home_list", args: {} }, { name: "bash", args: { command: "x" } }] }), done(2100, "o1", JSON.stringify({ results: [{ name: "phone_home_list", result: "lamp on" }, { name: "bash", result: "fine" }] })), start(2200, "o2", "tool_call", { calls: [{ name: "phone_home_list" }, { name: "bash" }] }), done(2300, "o2", JSON.stringify({ results: [{ name: "wrong", result: "leak" }] }))] });
  scene("a wrapper on a bridged run", { run: plainRun(), events: [ev("bridge", 1900), start(2000, "o1", "tool_call", { name: "bash", args: { command: "x" } }), start(2100, "o1:inner", "bash", { command: "x" }, { data: { via: "tool_call" } }), done(2200, "o1:inner", "r"), done(2300, "o1", "outer")] });
  scene("a helper's steps", { run: agentRun(), events: [start(2000, "c1", "bash", { command: "a" }, { agentId: "inst-1" }), canvas(2100, "subagent.started", { toolCallId: "tc1", instanceId: "inst-1" }), start(2200, "c2", "bash", { command: "b" }, { agentId: "inst-1" }), ev("associate", 2300, { instance: "inst-2", toolCallId: "tc1" }), start(2400, "c3", "view", { path: "/x" }, { agentId: "inst-2" }), start(2500, "c4", "view", { path: "/y" }, { data: { parentToolCallId: "P" } }), ev("associate", 2600, { instance: "", toolCallId: "tc1" }), ev("associate", 2700, { instance: "inst-3", toolCallId: "" })] });
  scene("background shells", { run: plainRun(), events: [start(2000, "b1", "bash", { command: "npm run dev &" }), start(2100, "b2", "bash", { command: "nohup server", run_in_background: true }), start(2200, "b3", "bash", { command: "ls", async: true }), start(2300, "b4", "powershell", { command: "Start-Process x" }), start(2400, "b5", "Bash", { command: "sleep 10 &" }, { data: { mcpServerName: "srv" } }), start(2500, "b6", "write_bash", { command: "x" }), start(2600, "b7", "bash", { command: "x", mode: "async" }), start(2700, "b8", "bash", { command: "x", detach: true })] });
  scene("tool names that count as used", { run: plainRun(), events: [start(2000, "u1", "view", {}), done(2100, "u1", "r"), start(2200, "u2", "view", {}), done(2300, "u2", "r"), start(2400, "u3", "tool_get", {}), done(2500, "u3", "r"), start(2600, "u4", "bash", {}), fail(2700, "u4", "no"), start(2800, "u5", "ToolSearch", {}), done(2900, "u5", "r")] });
  scene("long labels", { run: plainRun(), events: [start(2000, "t1", "bash", { command: "x".repeat(300) }), start(2100, "t2", "view", { path: "/p".repeat(200) }), start(2200, "t3", "view", { description: ["not text"] }), start(2300, "t4", "bash", { description: "line1\nline2", command: "c" }), start(2400, "t5", "bash", { command: "cd /a && cd /b && make\nthen" }), start(2500, "t6", "x", { intention: "Why", path: "/p" }), start(2600, "t7", "x", { filename: "f.txt" }), start(2700, "t8", "x", { url: "https://u" })] });
  scene("huge input", { shrink: true, run: plainRun(), events: [start(2000, "t1", "bash", { command: "c", blob: "b".repeat(20000) }), start(2100, "t2", "bash", { list: Array.from({ length: 50 }, (_, i) => i) }), done(2200, "t1", "o".repeat(20000))] });
  const reactStep = { id: "r1", name: "react", status: "Done" };
  scene("what goes on the wire", { run: baseRun({ steps: [reactStep, { id: "r2", name: "mcp__botkins__react", status: "Done" }, { id: "r3", name: "react", source: "other" }, { id: "r4", name: "phone_home_list", status: "Done", output: "private", input: "private" }, { id: "r5", name: "bash", status: "Done" }], usedTools: ["react", "bash", "view"], cards: [{ id: "k1", widget: { layout: { a: 1 }, data: { b: 2 }, title: "T" } }, { id: "k2", widget: { title: "no layout" } }, { id: "k3" }], teamwork: [{ id: "tw", steps: [reactStep, { id: "q", name: "bash" }], usedTools: ["react", "bash"] }, { id: "tw2", steps: [{ id: "q", name: "view" }] }] }), events: [ev("visible", 100)] });
  scene("nothing to take out", { run: baseRun({ steps: [{ id: "r5", name: "bash" }], usedTools: ["bash"], cards: [{ id: "k2", widget: { title: "x" } }], teamwork: [{ steps: [{ id: "q", name: "view" }] }] }), events: [ev("visible", 100)] });

  // ---- rail cards
  const railRun = () => baseRun({ teamwork: [{ id: "tw1", message: "hi" }, { id: "tw2", message: "hello" }], taskHandoffs: [{ id: "th1", taskId: "T1" }], steps: [{ id: "s1", name: "ask_teammate", status: "Running", input: '{"message":"hi"}' }, { id: "s2", name: "ask_teammate", status: "Running", input: '{"message":"hello"}' }, { id: "s3", name: "task_create", status: "Running", input: "{}" }, { id: "s4", name: "task_create", status: "Running", input: "{}" }, { id: "s5", name: "ask_teammate", status: "Done", source: "mcp", input: "{}" }] });
  scene("rail cards with an id", { run: railRun(), events: [ev("bind", 100, { list: "teamwork", index: 0, toolCallId: "given" }), ev("bind", 200, { list: "taskHandoffs", index: 0, toolCallId: "" , toolName: "task_create" }), ev("bind", 300, { list: "teamwork", index: 1, toolName: "nothing" })] });
  scene("rail cards by name", { run: railRun(), events: [ev("bind", 100, { list: "teamwork", index: 0, toolName: "ASK_TEAMMATE", args: { message: "hi" } }), ev("bind", 200, { list: "teamwork", index: 1, toolName: "ask_teammate", args: { message: "hello" } }), ev("bind", 300, { list: "teamwork", index: 1, toolName: "ask_teammate", args: { message: "other" } })] });
  scene("rail cards that wait", { run: baseRun({ teamwork: [{ id: "a" }, { id: "b" }], taskHandoffs: [{ id: "c" }], steps: [] }), events: [ev("bind", 100, { list: "teamwork", index: 0, toolName: "ask_teammate", args: { message: "hi" } }), ev("bind", 150, { list: "teamwork", index: 1, toolName: "ask_teammate", args: { message: "yo" } }), ev("bind", 200, { list: "taskHandoffs", index: 0, toolName: "task_create" }), start(300, "x1", "ask_teammate", { message: "yo" }), start(400, "x2", "ask_teammate", { message: "hi" }), start(500, "x3", "task_create", {}), start(600, "x4", "ask_teammate", { message: "zz" })] });
  scene("rail cards that wait ambiguously", { run: baseRun({ teamwork: [{ id: "a" }, { id: "b" }], steps: [] }), events: [ev("bind", 100, { list: "teamwork", index: 0, toolName: "ask_teammate" }), ev("bind", 150, { list: "teamwork", index: 1, toolName: "ask_teammate" }), start(300, "x1", "ask_teammate", { message: "one" }), start(400, "x2", "ask_teammate", { message: "two" })] });
  scene("rail card of a step already started", { run: baseRun({ teamwork: [{ id: "a" }], steps: [], taskHandoffs: [] }), events: [start(100, "x1", "ask_teammate", { message: "one" }), ev("bind", 200, { list: "teamwork", index: 0, toolName: "ask_teammate", args: { message: "one" } }), ev("bind", 300, { list: "teamwork", index: 0, toolName: "", args: null }), ev("bind", 400, { list: "taskHandoffs", index: 5, toolCallId: "z" })] });

  // ---- the transcript of a reply
  const ask = (text, more = {}) => ({ role: "assistant", text, runId: "r1", time: 1500, ...more });
  const tchat = (messages) => baseChat({ messages });
  scene("interims and a final reply", { run: baseRun(), chat: tchat([{ role: "user", text: "go", time: 900 }]), task: { stream: "  First thought ", streamTime: 1100, speaker: "" }, events: [ev("commit", 1200), ev("task", 1300, { patch: { stream: "Second" } }), ev("commit", 1400), ev("task", 1500, { patch: { stream: "Final answer here" } }), ev("committed", 1550), ev("has_committed", 1560), ev("finish_reply", 1600, { final: "First thought\n\nSecond\n\nFinal answer here" })] });
  scene("final reply that repeats the updates", { run: baseRun(), chat: tchat([]), task: { stream: "Update one", streamTime: 100 }, events: [ev("commit", 200), ev("task", 300, { patch: { stream: "" } }), ev("finish_reply", 400, { final: "Update one" })] });
  scene("final reply extends the updates", { run: baseRun(), chat: tchat([]), task: { stream: "Part one", streamTime: 100 }, events: [ev("commit", 200), ev("task", 300, { patch: { stream: "" } }), ev("finish_reply", 400, { final: "Part one and then the rest" })] });
  scene("final reply of nothing", { run: baseRun(), chat: tchat([]), task: { stream: "Part one" }, events: [ev("commit", 200), ev("finish_reply", 300, {}), ev("finish_reply", 400, { final: "" })] });
  scene("silent replies", { run: baseRun(), chat: tchat([]), task: { stream: "NO_REPLY" }, events: [ev("commit", 100), ev("task", 150, { patch: { stream: "x" } }), ev("finish_reply", 200, { final: "NO_REPLY" }), ev("task", 250, { patch: { stream: "NO_REPLY" } }), ev("finish_reply", 300, { final: "text" })] });
  scene("no output", { run: baseRun({ noOutput: true }), chat: tchat([]), task: { stream: "text" }, events: [ev("commit", 100), ev("finish_reply", 200, { final: "text" })] });
  scene("recovery draft", { run: baseRun({ recovery: { draft: "d", other: 1 } }), chat: tchat([]), task: { stream: "text", streamTime: 5 }, events: [ev("commit", 100)] });
  scene("a speaker's replies", { run: baseRun(), chat: tchat([ask("Other bot", { interim: true, botId: "bot-1" }), ask("Mine", { interim: true, botId: "bot-2" }), ask("Not interim", { botId: "bot-2" }), ask("Voice", { interim: true, botId: "bot-2", voiceId: "v" }), ask("Other run", { interim: true, botId: "bot-2", runId: "r9" })]), task: { stream: "", speaker: "bot-2", replyFrom: 1 }, events: [ev("committed", 100), ev("has_committed", 200), ev("task", 300, { patch: { replyFrom: 3 } }), ev("committed", 400), ev("task", 500, { patch: { replyFrom: 0, speaker: "bot-1" } }), ev("committed", 600), ev("task", 700, { patch: { speaker: "" } }), ev("committed", 800)] });
  const pres = (name, started) => ({ id: "p" + started, name, status: "Done", started });
  scene("updates before a card", { run: baseRun({ steps: [pres("render_card", 1450), pres("react", 1460)] }), chat: tchat([ask("Look at this", { interim: true, time: 1400 })]), task: { stream: "" }, events: [ev("finish_reply", 100, { final: "Look at this" })] });
  scene("updates before work", { run: baseRun({ steps: [pres("bash", 1450)] }), chat: tchat([ask("Running it", { interim: true, time: 1400 })]), task: { stream: "" }, events: [ev("finish_reply", 100, { final: "Running it" })] });
  scene("updates before a card and more", { run: baseRun({ steps: [pres("mcp__botkins__render_ui", 1450), pres("side_pane_show", 1500)] }), chat: tchat([ask("First", { interim: true, time: 1400 }), ask("Second", { interim: true, time: 1480 }), { role: "user", text: "wait", time: 1490 }]), task: { stream: "" }, events: [ev("finish_reply", 100, { final: "Second" })] });
  scene("updates then an answer", { run: baseRun({ steps: [pres("emote", 1450)] }), chat: tchat([ask("First", { interim: true, time: 1400 }), ask("Answer", { answer: true, time: 1480 })]), task: { stream: "" }, events: [ev("finish_reply", 100, { final: "First" })] });
  scene("whole messages", { run: baseRun(), chat: tchat([]), task: { stream: "" }, events: [ev("whole", 100, { data: { messageId: "m1", content: "Hello" } }), ev("whole", 200, { data: { messageId: "m1", content: "Hello wor" } }), ev("whole", 300, { data: { messageId: "m1", content: "Hello world" } }), ev("whole", 400, { data: { messageId: "m1", content: "Different" } }), ev("whole", 500, { data: { messageId: "m2", content: "Second message" } }), ev("whole", 600, { data: { messageId: 0, content: "numeric id" } }), ev("whole", 700, { data: { messageId: 0, content: "numeric id plus" } }), ev("whole", 800, { data: { content: "no id" } }), ev("whole", 900, { data: { messageId: "m3", content: "" } }), ev("whole", 950, { data: null })] });
  scene("whole message with spaces", { run: baseRun(), chat: tchat([]), task: { stream: "", sourceMessageId: "m1", sourceText: "abc" }, events: [ev("whole", 100, { data: { messageId: "m1", content: "abc   " } }), ev("whole", 200, { data: { messageId: "m1", content: "abc   def" } }), ev("task", 250, { patch: { streamTime: 7 } }), ev("whole", 300, { data: { messageId: "m1", content: "abc   def ghi" } })] });
  scene("whole message with a time", { run: baseRun(), chat: tchat([]), task: { stream: "kept", streamTime: 11 }, events: [ev("whole", 100, { data: { messageId: "m1", content: "new" } })] });
  scene("whole message without a source", { run: baseRun(), chat: tchat([]), task: {}, events: [ev("whole", 100, { data: { messageId: "m1", content: "start" } }), ev("whole", 200, { data: { messageId: "m1", content: "start more" } })] });

  // ---- receipts
  const views = [{ kind: "secure", title: "Keys", fields: [{ key: "a", label: "A" }, { key: "b", label: "B" }, { key: "c" }] }, { kind: "secure", title: "Keys", fields: [] }, { dispatch: true }, { otpGrant: true }, { otpGrant: true, otpSubmit: true }, { recipientGrant: true, recipientLabel: "Ann", recipient: "ann@x" }, { recipientGrant: true, recipient: "ann@x" }, { recipientGrant: true }, { artifactGrant: true }, { kind: "permission" }, { kind: "question", questions: [{ id: "q1", prompt: "Q?", options: [{ label: "A" }] }, { id: "q2", header: "Pick", prompt: "Which password?" }, { id: "q3" }] }, { kind: "question", freeform: false, choices: ["a", "b"] }, { kind: "question" }, {}, { kind: "question", questions: [] }];
  const answers = [{ action: "cancel" }, { action: "approve" }, { action: "today" }, { action: "remember" }, { action: "deny" }, { action: "deny_always" }, { action: "other" }, { action: "approve", content: { a: 1, c: 2 } }, { action: "approve", content: {} }, { action: "approve", answers: { q1: ["A"], q2: "x" } }, { action: "approve", answers: { q1: ["Custom"] } }, { action: "submit", value: "a" }, { action: "submit", value: "z" }, { action: "approve", content: { toString: 1 } }, { action: "approve", answers: {} }, {}];
  views.forEach((view, v) => answers.forEach((answer, a) => { if ((v * 7 + a * 3) % 4 === 0 || a < 2) out.push(one("answer_receipt", [view, answer], answerReceipt)); }));
  void over; void lone;
  return out;
}
