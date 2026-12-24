// Scenarios for the A2UI host: the real a2ui-host.mjs and workspace.chatCardAction run each one against a
// small fake workspace; what every step answered, what the bot was sent and what the chats hold in the end
// are written down. The Rust test builds the same world and replays the same steps.
import { applyBotA2uiMessages, attachRunA2uiSurfaces, attachRunLegacyCards, handleChatA2uiAction, handleChatA2uiFunction, handleChatA2uiPatchData, settleAgentFunctionResponse } from "../../../../../desktop/desktop/a2ui-host.mjs";
import { Workspace } from "../../../../../desktop/desktop/workspace.mjs";
import { rec, recAsync } from "./lib.mjs";

const BOTKINS = "https://botkins.app/a2ui/catalog/v1.json";
const CALC = "https://example.com/a2ui/calc.json";
const calc = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: CALC,
  protocolVersion: "1.0",
  catalogId: CALC,
  components: { CalcBox: { type: "object", properties: { component: { const: "CalcBox" }, child: { $ref: "common_types.json#/$defs/Child" } }, required: ["component"] } },
  functions: {
    estimateCost: { type: "object", properties: { "@call": { const: "estimateCost" }, args: { type: "object", properties: { units: { type: "number" } } } }, required: ["@call"], returnType: "number", allowedCallers: "rendererOrAgent" },
    localOnlyFn: { type: "object", properties: { "@call": { const: "localOnlyFn" } }, required: ["@call"], returnType: "string", allowedCallers: "rendererOnly" },
    approve: { type: "object", properties: { "@call": { const: "approve" } }, required: ["@call"], returnType: "object", allowedCallers: "rendererOrAgent" },
    cancel: { type: "object", properties: { "@call": { const: "cancel" } }, required: ["@call"], returnType: "object", allowedCallers: "rendererOrAgent" },
  },
};

const team = {
  roles: [
    { id: "r_guest", name: "Guest", perms: { agents: ["view", "chat"], today: ["view"] }, bots: "all" },
    { id: "r_collab", name: "Collaborator", perms: { agents: ["view", "chat"], today: ["view", "use"] }, bots: "all" },
  ],
  groups: [{ id: "g_guest", name: "Guests", roleId: "r_guest" }, { id: "g_collab", name: "Collabs", roleId: "r_collab" }],
  members: [{ id: "m_guest", name: "Guest Member", groupId: "g_guest" }, { id: "m_collab", name: "Collab Member", groupId: "g_collab" }],
};

const card = (id, extra = {}, button = { name: "go", context: { k: "v" } }) => ({
  version: "1.0",
  createSurface: {
    surfaceId: id,
    sendDataModel: true,
    components: [
      { id: "root", component: "Column", children: ["t", "b"] },
      { id: "t", component: "Text", text: { "@path": "/status" } },
      { id: "b", component: "Button", child: "bt", action: { event: button } },
      { id: "bt", component: "Text", text: "Go" },
    ],
    dataModel: { status: "Ready" },
    ...extra,
  },
});
const seed = (id, fields = {}) => ({
  surfaceId: id,
  catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
  components: [{ id: "root", component: "Column", children: ["b"] }, { id: "b", component: "Button", child: "bt", action: { event: { name: "go" } } }, { id: "bt", component: "Text", text: "Go" }],
  dataModel: { status: "Ready" },
  sendDataModel: true,
  updatedAt: 1,
  ...fields,
});
const said = (surfaces, text = "Card") => ({ role: "assistant", text, time: 5, runId: "run-0", botId: "bot-alfie", a2uiSurfaces: surfaces });
const act = (surfaceId, name, extra = {}) => ({ op: "action", payload: { surfaceId, sourceComponentId: "b", name, ...extra } });
const as = (actor, step) => ({ ...step, actor });

function world(setup) {
  const calls = [];
  const submitted = [];
  const created = [];
  const ws = {
    closing: false,
    active: new Map(),
    state: {
      bots: [{ id: "bot-alfie", name: "Alfie" }, { id: "bot-glory", name: "Glory" }],
      chats: [{ id: "chat-main", botId: "bot-alfie", main: true, title: "Alfie", messages: structuredClone(setup.messages ?? []), time: 1 }],
      runs: structuredClone(setup.runs ?? []),
    },
    chat(id) {
      const found = this.state.chats.find((x) => x.id === id);
      if (!found) throw new Error("Unknown chat");
      return found;
    },
    createChat(botId, title) {
      const id = "chat-" + (this.state.chats.length + 1);
      created.push(id);
      this.state.chats.push({ id, botId, title, messages: [], time: Date.now(), createdAt: Date.now(), established: false });
      return id;
    },
    submit(chatId, prompt, opts) {
      submitted.push({ chatId, prompt, opts });
      return Promise.resolve();
    },
    save() {},
    memberAuthor(id) {
      return { memberId: id, name: ws.teamOf().members.find((m) => m.id === id)?.name ?? "A member" };
    },
    teamOf: () => team,
    workflows: setup.workflows
      ? {
          runs: structuredClone(setup.workflowRuns ?? []),
          respondApproval: (...a) => calls.push(["respondApproval", ...a]),
          runManual: (id, options) => { calls.push(["runManual", id, options]); return { id: "wfr-new" }; },
        }
      : undefined,
    board: {
      readGoalBrief: (goal, date, actor) => { calls.push(["readGoalBrief", goal, date, actor]); return setup.brief; },
      markGoalLetterRead: (goal, date, read, actor) => { calls.push(["markRead", goal, date, read, actor]); return { read }; },
    },
    agentPayments: setup.payments ? { reviewAction: (chat, surface, action) => { calls.push(["review", surface.surfaceId, action.name]); return { ok: true, route: "payment" }; } } : undefined,
  };
  return { ws, calls, submitted, created };
}

function bot(ws, id) {
  return ws.state.bots.find((b) => b.id === id);
}
function runOf(ws, id, chat = "chat-main") {
  let run = ws.state.runs.find((r) => r.id === id);
  if (!run) ws.state.runs.push((run = { id, chatId: chat, status: "Working" }));
  return run;
}
const clean = ({ turn, wait, ...rest }) => rest;

async function play(scenario) {
  const { ws, calls, submitted, created } = world(scenario.setup ?? {});
  const results = [];
  for (const step of scenario.steps) {
    const before = { submitted: submitted.length, calls: calls.length };
    let out;
    try {
      const actor = step.actor ?? "owner";
      const chatId = step.chat ?? "chat-main";
      switch (step.op) {
        case "apply": out = applyBotA2uiMessages(ws, bot(ws, step.bot ?? "bot-alfie"), ws.chat(chatId), runOf(ws, step.run ?? "run-1", chatId), step.messages, step.extra ?? {}); break;
        case "attach": attachRunA2uiSurfaces(ws.chat(chatId), runOf(ws, step.run ?? "run-1", chatId), step.bot ?? "bot-alfie", step.from ?? 0); out = null; break;
        case "legacy": attachRunLegacyCards(ws.chat(chatId), runOf(ws, step.run ?? "run-1", chatId), step.bot ?? "bot-alfie", step.from ?? 0); out = null; break;
        case "action": out = clean(handleChatA2uiAction(ws, chatId, step.payload, actor)); break;
        case "function": out = clean(handleChatA2uiFunction(ws, chatId, step.payload, actor)); break;
        case "patch": out = handleChatA2uiPatchData(ws, chatId, step.payload, actor); break;
        case "respond": out = settleAgentFunctionResponse(ws, chatId, step.body); break;
        case "card": out = clean(Workspace.prototype.chatCardAction.call(ws, chatId, step.target, step.action, actor)); break;
        default: throw new Error("step " + step.op);
      }
    } catch (error) {
      out = { $error: String(error?.message ?? error) };
    }
    results.push({ out: out === undefined ? null : out, sent: submitted.slice(before.submitted), calls: calls.slice(before.calls) });
  }
  const text = JSON.stringify({ results, chats: ws.state.chats.map(({ id, messages, ...rest }) => ({ id, messages, ...rest })).sort((a, b) => a.id.localeCompare(b.id)), runs: ws.state.runs, created });
  return JSON.parse(text);
}

const scenarios = [];
const add = (name, setup, steps) => scenarios.push({ name, setup, steps });

add("lifecycle and promotion", {}, [
  { op: "apply", messages: [card("live")] },
  { op: "attach" },
  { op: "apply", run: "run-2", messages: [{ version: "1.0", updateDataModel: { surfaceId: "live", path: "/status", value: "Passed" } }] },
  { op: "attach", run: "run-2" },
  { op: "apply", bot: "bot-glory", run: "run-3", messages: [{ version: "1.0", updateDataModel: { surfaceId: "live", path: "/status", value: "Hijacked" } }] },
  { op: "apply", run: "run-4", messages: [card("one"), card("two"), card("three"), card("four"), card("five")] },
  { op: "apply", run: "run-5", messages: [card("one"), card("two"), card("three"), card("four")] },
  { op: "attach", run: "run-5" },
  { op: "apply", run: "run-6", messages: [{ version: "1.0", deleteSurface: { surfaceId: "one" } }] },
  { op: "attach", run: "run-6" },
  { op: "apply", run: "run-7", messages: [card("plan_0123456789abcdef0123456789abcdef0123")] },
  { op: "apply", run: "run-7", messages: [card("payment_approval_x")] },
  { op: "apply", run: "run-7", messages: [{ version: "1.0", deleteSurface: { surfaceId: "nothing" } }] },
]);

add("silent turn and updates elsewhere", { messages: [said([seed("old", { botId: "bot-alfie" })], "Old card")], runs: [{ id: "run-0", chatId: "chat-main", status: "Done" }] }, [
  { op: "apply", run: "run-1", messages: [{ version: "1.0", updateDataModel: { surfaceId: "old", path: "/status", value: "New" } }] },
  { op: "attach", run: "run-1", from: 0 },
  { op: "apply", run: "run-2", messages: [card("fresh")] },
  { op: "attach", run: "run-2", from: 1 },
  { op: "apply", run: "run-3", messages: [{ version: "1.0", deleteSurface: { surfaceId: "fresh" } }] },
  { op: "attach", run: "run-3", from: 0 },
]);

add("legacy cards", { runs: [{ id: "run-1", chatId: "chat-main", status: "Done", cards: [{ title: " Sales ", blocks: [{ type: "metric", label: "Total", value: 42, note: "up" }] }, { blocks: [{ type: "progress", label: "", value: 3, max: 4 }] }, { title: "T", blocks: [{ type: "markdown", text: "\n\n  first line \nsecond" }] }, { blocks: [{ type: "bars", items: [{ label: "a", value: 2 }, { label: "b", value: 9 }] }] }, { blocks: [{ type: "line", label: "L", series: [{ values: [1, 7] }] }] }, { blocks: [{ type: "table", rows: [["a", null, "c"]] }, { type: "list", items: ["x"] }] }, { blocks: [{ type: "badges", items: [{ label: "p" }, { label: "q" }] }] }, {}] }] }, [
  { op: "legacy" },
  { op: "legacy" },
]);

add("actions go to the bot once", { messages: [said([seed("form", { botId: "bot-alfie", ownerBotId: "bot-alfie" })])] }, [
  { op: "action", payload: { surfaceId: "form", sourceComponentId: "b", name: "go", actionId: "a1", context: { note: "Ship" }, dataModel: { status: "Ship" } } },
  { op: "action", payload: { surfaceId: "form", sourceComponentId: "b", name: "go", actionId: "a1" } },
  { op: "action", payload: { surfaceId: "form", sourceComponentId: "b", name: "go", actionId: "a2", userMessage: "Hello there" } },
  { op: "action", payload: { surfaceId: "missing", sourceComponentId: "b", name: "go" } },
  { op: "action", payload: { surfaceId: "form", sourceComponentId: "", name: "go" } },
  as("member:m_collab", { op: "action", payload: { surfaceId: "form", sourceComponentId: "b", name: "go", actionId: "a3" } }),
]);

add("members need the card's leave and a rate limit", { messages: [said([seed("open", { allowMembers: true, ownerBotId: "bot-alfie" }), seed("closed", {})])] }, [
  as("member:m_collab", { op: "action", payload: { surfaceId: "closed", sourceComponentId: "b", name: "go", actionId: "x" } }),
  ...[1, 2, 3, 4, 5, 6, 7].map((n) => as("member:m_collab", { op: "action", payload: { surfaceId: "open", sourceComponentId: "b", name: "go", actionId: "m" + n } })),
  as("member:m_guest", { op: "patch", payload: { surfaceId: "open", path: "/status", value: "x" } }),
]);

add("dismiss and dispatch", { messages: [said([seed("d1", { dispatch: { prompt: " Do it ", botName: "glory", chatTitle: "Work" } }), seed("d2", { dispatch: { prompt: "p" } }), seed("d3", { dispatch: {} }), seed("d4", { state: "dismissed" }), seed("d5", { state: "dispatched", dispatchedChatId: "chat-9", dispatchedBotId: "bot-glory", dispatchedBotName: "Glory" })])] }, [
  as("member:m_collab", { op: "action", payload: { surfaceId: "d1", sourceComponentId: "b", name: "dispatch" } }),
  { op: "action", payload: { surfaceId: "d1", sourceComponentId: "b", name: "Dispatch", actionId: "k1" } },
  { op: "action", payload: { surfaceId: "d1", sourceComponentId: "b", name: "dispatch", actionId: "k1" } },
  { op: "action", payload: { surfaceId: "d2", sourceComponentId: "b", name: "dispatch", actionId: "k2", context: { prompt: "from context", botId: "bot-glory", chatTitle: "From ctx" }, userMessage: "msg" } },
  { op: "action", payload: { surfaceId: "d3", sourceComponentId: "b", name: "dispatch", actionId: "k3" } },
  { op: "action", payload: { surfaceId: "d4", sourceComponentId: "b", name: "dispatch", actionId: "k4" } },
  { op: "action", payload: { surfaceId: "d4", sourceComponentId: "b", name: "dismiss", actionId: "k5" } },
  { op: "action", payload: { surfaceId: "d5", sourceComponentId: "b", name: "dispatch", actionId: "k6" } },
  { op: "action", payload: { surfaceId: "d5", sourceComponentId: "b", name: "dismiss", actionId: "k7" } },
  { op: "action", payload: { surfaceId: "d2", sourceComponentId: "b", name: "dismiss", actionId: "k8" } },
  { op: "action", payload: { surfaceId: "d2", sourceComponentId: "b", name: "dispatch", actionId: "k9" } },
]);

add("action cards of a chat", {
  messages: [
    { role: "assistant", text: "A", time: 5, actionCard: { id: "ac1", title: "Plan", dispatch: { prompt: " go ", botName: "GLORY" } } },
    { role: "assistant", text: "B", time: 6, actionCard: { id: "ac2", state: "dismissed" } },
    { role: "assistant", text: "C", time: 7, actionCard: { id: "ac3", state: "dispatched", dispatchedChatId: "chat-7", dispatchedBotId: "bot-glory", dispatchedBotName: "Glory" } },
    { role: "assistant", text: "D", time: 8, actionCard: { id: "ac4", dispatch: {} } },
    { role: "assistant", text: "E", time: 9 },
  ],
}, [
  { op: "card", target: "ac1", action: "dismiss" },
  { op: "card", target: "ac1", action: "dispatch" },
  { op: "card", target: 0, action: "dismiss" },
  { op: "card", target: "1", action: "dispatch" },
  { op: "card", target: "ac2", action: "dismiss" },
  { op: "card", target: 2, action: "dispatch" },
  { op: "card", target: "ac3", action: "dismiss" },
  { op: "card", target: "ac4", action: "dispatch" },
  { op: "card", target: 4, action: "dismiss" },
  { op: "card", target: "nope", action: "dismiss" },
  { op: "card", target: 99, action: "dismiss" },
  { op: "card", target: "ac1", action: "explode" },
  { op: "card", target: "ac1", action: "dispatch", actor: "member:m_collab" },
]);

const wf = (fields) => seed("wf", { allowMembers: true, workflow: { workflowId: "wf-1", onAction: "resume", runId: "wfr-1", ...fields } });
add("workflow cards", {
  workflows: true,
  workflowRuns: [{ id: "wfr-1", status: "waiting_approval", pendingApproval: { nodeId: "n1" } }, { id: "wfr-2", status: "done" }],
  messages: [said([wf({}), seed("wf2", { workflow: { workflowId: "wf-2", onAction: "trigger", targetWorkflowId: "wf-3", decisions: { Ship: "approved" } }, allowMembers: true }), seed("wf3", { workflow: { workflowId: "wf-1", onAction: "resume", runId: "wfr-2" } })])],
}, [
  act("wf", "cancel", { actionId: "w0" }),
  act("wf", "Approve", { actionId: "w1", context: { note: "ok go", n: 3, flag: true, deep: { a: 1 } } }),
  act("wf", "approve", { actionId: "w1b" }),
  act("wf2", "Ship", { actionId: "w2", userMessage: "shipping", context: { amount: 5, name: "x" } }),
  act("wf3", "reject", { actionId: "w3", context: { q: "z" } }),
  as("member:m_guest", act("wf2", "go", { actionId: "w4" })),
  as("member:m_collab", act("wf2", "go", { actionId: "w5" })),
  as("member:m_collab", act("wf3", "go", { actionId: "w6" })),
]);

add("workflow cards without workflows", { messages: [said([seed("wf", { workflow: { workflowId: "wf-1", onAction: "trigger" } })])] }, [act("wf", "go", { actionId: "z1" })]);

add("goal letters", { brief: { read: true }, messages: [said([seed("g1", { dataModel: { goalId: "goal-1", date: "2026-01-14", read: false } }), seed("g2", {})])] }, [
  act("g1", "goal_letter_mark_read", { actionId: "r1" }),
  act("g1", "goal_letter_mark_read", { actionId: "r2", context: { goalId: " goal-2 ", date: "2026-01-13" } }),
  act("g2", "goal_letter_mark_read", { actionId: "r3" }),
  as("member:m_collab", act("g1", "Goal_Letter_Mark_Read", { actionId: "r4" })),
]);

add("link reviews", { payments: true, messages: [said([
  seed("payment_approval_1", { hostPayment: true, ownerOnly: true, components: [{ id: "root", component: "Column", children: ["b"] }, { id: "b", component: "Button", child: "bt", action: { event: { name: "payment_review" } } }, { id: "bt", component: "Text", text: "Review" }] }),
  seed("payment_approval_2", { components: [{ id: "root", component: "Column", children: ["b"] }, { id: "b", component: "Button", child: "bt", action: { event: { name: "payment_review" } } }, { id: "bt", component: "Text", text: "Review" }] }),
  seed("plain", {}),
])] }, [
  act("payment_approval_1", "payment_review", { actionId: "p1", context: { openOnDevice: true } }),
  act("payment_approval_1", "payment_review", { actionId: "p2", context: { other: 1 } }),
  act("payment_approval_1", "payment_review", { actionId: "p3", userMessage: "x" }),
  act("payment_approval_1", "payment_review", { actionId: "p4", dataModel: {} }),
  act("payment_approval_1", "payment_other", { actionId: "p5" }),
  act("payment_approval_1", "payment_review", { actionId: "p6" }),
  as("member:m_collab", act("payment_approval_1", "payment_review", { actionId: "p7" })),
  act("payment_approval_2", "payment_review", { actionId: "p8" }),
  act("plain", "payment_review", { actionId: "p9" }),
  { op: "patch", payload: { surfaceId: "payment_approval_1", path: "/x", value: 1 } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "payment_approval_1", functionCallId: "f", callFunction: { "@call": "approve", catalogId: CALC } } },
]);

add("data patches", { messages: [said([seed("p", { dataModel: { a: { b: 1 }, list: [1] } })])] }, [
  { op: "patch", payload: { surfaceId: "p", path: "/a/b", value: 2 } },
  { op: "patch", payload: { surfaceId: "p", patches: [{ path: "/list/1", value: 5 }, { path: "/x", value: null }] } },
  { op: "patch", payload: { surfaceId: "p", path: "/big", value: "x".repeat(8000) } },
  { op: "patch", payload: { surfaceId: "p", patches: Array.from({ length: 7 }, (_, i) => ({ path: "/k" + i, value: "y".repeat(7000) })) } },
  { op: "patch", payload: { surfaceId: "p", path: "/__proto__/x", value: 1 } },
  { op: "patch", payload: { surfaceId: "p", path: "nope", value: 1 } },
  { op: "patch", payload: { surfaceId: "zz", path: "/a", value: 1 } },
  { op: "patch", payload: { surfaceId: "plan_0123456789abcdef0123456789abcdef0123", path: "/a", value: 1 } },
]);

add("function calls both ways", {}, [
  { op: "apply", messages: [card("calc", { catalogId: BOTKINS }), { version: "1.0", callRendererFunction: { surfaceId: "calc", functionCallId: "rc1", callFunction: { "@call": "estimateCost", catalogId: CALC, args: { units: 2 } } } }], extra: { inlineCatalogs: [calc] } },
  { op: "apply", run: "run-2", messages: [{ version: "1.0", callRendererFunction: { surfaceId: "calc", functionCallId: "rc2", callFunction: { "@call": "nothing", catalogId: CALC } } }] },
  { op: "function", payload: { kind: "rendererFunctionResponse", surfaceId: "calc", response: { functionCallId: "rc1", value: "bad" } } },
  { op: "function", payload: { kind: "rendererFunctionResponse", surfaceId: "calc", response: { functionCallId: "rc1", value: 4.5 } } },
  { op: "function", payload: { kind: "rendererFunctionResponse", surfaceId: "calc", response: { functionCallId: "rc1", value: 1 } } },
  { op: "function", payload: { kind: "rendererFunctionResponse", surfaceId: "calc", response: { functionCallId: "unknown", value: 1 } } },
  { op: "attach" },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac1", callFunction: { "@call": "estimateCost", catalogId: CALC, args: { units: 4 } }, timeoutMs: 5000, dataModel: { units: 4 } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac1", callFunction: { "@call": "estimateCost", catalogId: CALC } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac2", callFunction: { "@call": "localOnlyFn", catalogId: CALC } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac3", callFunction: { "@call": "ghost", catalogId: CALC } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "nope", functionCallId: "ac4", callFunction: { "@call": "estimateCost", catalogId: CALC } } },
  as("member:m_guest", { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac5", callFunction: { "@call": "estimateCost", catalogId: CALC } } }),
  { op: "respond", body: { functionCallId: "ac1", value: "not-a-number" } },
  { op: "respond", body: { functionCallId: "ac1", value: 42.5 } },
  { op: "respond", body: { functionCallId: "ac1", value: 1 } },
  { op: "respond", body: { functionCallId: "" } },
  { op: "respond", body: { functionCallId: "ghost", value: 1 } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac6", callFunction: { "@call": "estimateCost", catalogId: CALC } } },
  { op: "respond", body: { functionCallId: "ac6", error: { code: "", message: "Nope" } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "calc", functionCallId: "ac1", callFunction: { "@call": "estimateCost", catalogId: CALC } } },
  { op: "apply", run: "run-9", messages: [{ version: "1.0", agentFunctionResponse: { functionCallId: "ac1", value: 3 } }] },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "plan_0123456789abcdef0123456789abcdef0123", functionCallId: "q", callFunction: { "@call": "x" } } },
  { op: "function", payload: { kind: "oops" } },
]);

add("function calls of workflow cards", {
  workflows: true,
  workflowRuns: [{ id: "wfr-1", status: "waiting_approval", pendingApproval: { nodeId: "n1" } }],
  messages: [said([seed("wfa", { catalogId: CALC, inlineCatalogs: [calc], allowMembers: true, workflow: { workflowId: "wf-1", onAction: "resume", runId: "wfr-1" } }), seed("wfb", { catalogId: CALC, inlineCatalogs: [calc], workflow: { workflowId: "wf-1", onAction: "trigger" } })])],
}, [
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "wfa", functionCallId: "w1", callFunction: { "@call": "estimateCost" } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "wfa", functionCallId: "w2", callFunction: { "@call": "approve", args: { why: "ok" } } } },
  { op: "function", payload: { kind: "callAgentFunction", surfaceId: "wfb", functionCallId: "w3", callFunction: { "@call": "estimateCost", args: { units: 3, label: "x", deep: { a: 1 } } }, dataModel: { units: 3 } } },
  as("member:m_guest", { op: "function", payload: { kind: "callAgentFunction", surfaceId: "wfb", functionCallId: "w4", callFunction: { "@call": "estimateCost" } } }),
]);

export async function run() {
  rec("host", "team", [0], () => team);
  await recAsync("host", "scenarios", scenarios.map((s) => ({ ...s })), (scenario) => play(scenario));
}
