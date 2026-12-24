// Writes tests/golden/scenarios.json.gz: calls made to a real JavaScript Workspace, with what each answered and what the
// workflows, their runs and the chats held after it. `tests/scenarios.rs` makes the same calls to the Rust crate and compares.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-workflows/tests/scenarios.mjs
//
// Ids, times and secrets differ between runs, so both sides write them as <id:n> (by first appearance), <t> and <secret>.
// A step is [call, ...args]; an argument "@wf0" or "@run1" stands for the id of the first workflow or the second run made so far.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
const { Workspace } = await import(join(desktop, "test/starter.mjs"));

const trigger = (triggerKind = "manual", config = {}, id = "t") => ({ id, kind: "trigger", triggerKind, label: "Start", config });
const chat = (id, template) => ({ id, kind: "output", label: id, config: { destination: "chat", template } });
const edge = (from, to, branch) => (branch ? { id: `${from}-${to}-${branch}`, from, to, branch } : { id: `${from}-${to}`, from, to });
const flow = (name, nodes, edges, extra = {}) => ({ name, description: "", nodes, edges, ...extra });

const hello = flow("Hello", [trigger(), chat("o", "Hello {{triggered_by}}")], [edge("t", "o")]);
const branching = flow(
  "Branching",
  [
    trigger("manual", { inputs: [{ name: "kind", required: false }] }),
    { id: "c", kind: "condition", label: "Is it a bug?", config: { rules: [{ field: "kind", op: "equals", value: "bug" }] } },
    chat("yes", "A bug: {{kind}}"),
    chat("no", "Not a bug: {{kind?}}"),
  ],
  [edge("t", "c"), edge("c", "yes", "yes"), edge("c", "no", "no")],
);
const approval = flow(
  "Approval",
  [trigger(), { id: "p", kind: "approval", label: "Ship it?", config: { message: "Ship {{triggered_by}}?" } }, chat("o", "Shipped")],
  [edge("t", "p"), edge("p", "o")],
);
const required = flow("Required", [trigger("manual", { inputs: [{ name: "topic", required: true }] }), chat("o", "{{topic}}")], [edge("t", "o")]);
// A feed, idea or goal output goes through the Today board, which another crate gives; it has no scenario here.
const notify = flow(
  "Notify",
  [trigger(), { id: "n", kind: "output", label: "Tell", config: { destination: "notification", title: "Done", template: "All {{triggered_by}}" } }],
  [edge("t", "n")],
);
const webhook = flow("Hook", [trigger("webhook", { path: "x" }), chat("o", "{{body}}")], [edge("t", "o")]);
const secretish = flow("Leaky", [trigger(), { id: "a", kind: "agent", label: "A", config: { botId: "pip", prompt: "use sk-abcdefghijklmnopqrstuvwxyz0123456789" } }], [edge("t", "a")]);

const scenarios = [
  ["create, change, pause, resume, delete", [
    ["workflowsList"],
    ["workflowCreate", hello],
    ["workflowsList"],
    ["workflowUpdate", "@wf0", { name: "Hello again", description: "Says hello" }],
    ["workflowUpdate", "@wf0", { enabled: false }],
    ["workflowPause", "@wf0"],
    ["workflowResume", "@wf0"],
    ["workflowsList"],
    ["workflowDelete", "@wf0"],
    ["workflowsList"],
  ]],
  ["what creating and changing refuse", [
    ["workflowCreate", null],
    ["workflowCreate", {}],
    ["workflowCreate", flow("No steps", [], [])],
    ["workflowCreate", flow("No trigger", [chat("o", "x")], [])],
    ["workflowCreate", flow("Two ids", [trigger(), chat("o", "a"), chat("o", "b")], [edge("t", "o")])],
    // No cycle: the JavaScript's layout never ends on one that a trigger leads into, so there is nothing to compare.
    ["workflowCreate", flow("Dangling", [trigger(), chat("a", "a")], [edge("t", "a"), edge("a", "ghost")])],
    ["workflowCreate", flow("Unknown kind", [trigger(), { id: "x", kind: "code", config: {} }], [edge("t", "x")])],
    ["workflowCreate", flow("Bad field", [trigger(), chat("o", "{{nope}}")], [edge("t", "o")])],
    ["workflowCreate", secretish],
    ["workflowCreate", flow("", [trigger(), chat("o", "x")], [edge("t", "o")])],
    ["workflowCreate", flow("n".repeat(300), [trigger(), chat("o", "x")], [edge("t", "o")])],
    ["workflowCreate", flow("Unknown bot", [trigger(), { id: "a", kind: "agent", config: { botId: "nobody", prompt: "x" } }], [edge("t", "a")])],
    ["workflowsList"],
    ["workflowUpdate", "nope", { name: "x" }],
    ["workflowUpdate", null, { name: "x" }],
    ["workflowPause", "nope"],
    ["workflowResume", "nope"],
    ["workflowDelete", "nope"],
    ["workflowRun", "nope"],
    ["workflowCreate", hello],
    ["workflowUpdate", "@wf0", null],
    ["workflowUpdate", "@wf0", { nodes: [] }],
    ["workflowUpdate", "@wf0", { nodes: [trigger()], edges: [] }],
    ["workflowUpdate", "@wf0", { name: "" }],
    ["workflowsList"],
  ]],
  ["a run that writes to the chat", [
    ["workflowCreate", hello],
    ["workflowRun", "@wf0"],
    ["workflowsList"],
    ["workflowRun", "@wf0", { inputs: { extra: 1 }, triggeredBy: "someone" }],
    ["workflowRun", "@wf0", { triggerNodeId: "nope" }],
    ["workflowsList"],
  ]],
  ["a condition chooses a branch", [
    ["workflowCreate", branching],
    ["workflowRun", "@wf0", { inputs: { kind: "bug" } }],
    ["workflowRun", "@wf0", { inputs: { kind: "idea" } }],
    ["workflowRun", "@wf0"],
    ["workflowsList"],
  ]],
  ["declared inputs", [
    ["workflowCreate", required],
    ["workflowRun", "@wf0"],
    ["workflowRun", "@wf0", { inputs: { topic: "" } }],
    ["workflowRun", "@wf0", { inputs: { topic: "tea" } }],
    ["workflowsList"],
  ]],
  ["an approval waits, is answered, or is cancelled", [
    ["workflowCreate", approval],
    ["workflowRun", "@wf0"],
    ["workflowsList"],
    ["workflowRespondApproval", "@run0", "p", "approved", "go"],
    ["workflowsList"],
    ["workflowRun", "@wf0"],
    ["workflowRespondApproval", "@run1", "p", "rejected", "no"],
    ["workflowRespondApproval", "@run1", "p", "approved", ""],
    ["workflowRun", "@wf0"],
    ["workflowRespondApproval", "@run2", "other", "approved", ""],
    ["workflowRespondApproval", "@run2", "p", "maybe", ""],
    ["workflowCancelRun", "@run2"],
    ["workflowCancelRun", "@run2"],
    ["workflowCancelRun", "nope"],
    ["workflowRespondApproval", "nope", "p", "approved", ""],
    ["workflowRetryRun", "@run1"],
    ["workflowRetryRun", "@run2", "p"],
    ["workflowRetryRun", "nope"],
    ["workflowsList"],
  ]],
  ["a notification", [
    ["workflowCreate", notify],
    ["workflowRun", "@wf0"],
    ["workflowsList"],
  ]],
  ["export and import", [
    ["workflowCreate", branching],
    ["workflowExportText", "@wf0"],
    ["workflowExportText", "nope"],
    ["workflowImportText", "not json"],
    ["workflowImportText", "{}"],
    ["workflowImportText", "[]"],
    ["workflowImportText", ""],
    ["workflowImportText", "$export0"],
    ["workflowImportText", "$export0", { Pip: "scout" }],
    ["workflowsList"],
  ]],
  ["webhook secrets", [
    ["workflowCreate", webhook],
    ["workflowRotateWebhookSecret", "@wf0", "t"],
    ["workflowRotateWebhookSecret", "@wf0", "nope"],
    ["workflowRotateWebhookSecret", "nope", "t"],
    ["workflowSetWebhookSecret", "@wf0", "t", "whsec_" + "a".repeat(30)],
    ["workflowSetWebhookSecret", "@wf0", "t", ""],
    ["workflowSetWebhookSecret", "@wf0", "t", "   "],
    ["workflowSetWebhookSecret", "@wf0", "t", 5],
    ["workflowSetWebhookSecret", "@wf0", "t", "x".repeat(513)],
    ["workflowSetWebhookSecret", "@wf0", "t", "line\nbreak"],
    ["workflowSetWebhookSecret", "@wf0", "nope", "whsec_" + "a".repeat(30)],
    ["workflowsList"],
    ["workflowDelete", "@wf0"],
    ["workflowsList"],
  ]],
];

function fakeClient() {
  const session = {
    on: () => () => {},
    emit: () => {},
    disconnect: async () => {},
    abort: async () => {},
    send: async () => "wf-msg",
  };
  return async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
}

/** The handlers of desktop/runtime.mjs, as that file writes them. */
function handlers(ws, version) {
  const w = () => ws.workflows;
  return {
    workflowsList: () => ({ workflows: w().list(), runs: w().listRuns(null, 100) }),
    workflowCreate: (data) => w().create(data),
    workflowUpdate: (id, patch) => w().update(id, patch),
    workflowDelete: (id) => w().remove(id),
    workflowPause: (id) => w().pause(id),
    workflowResume: (id) => w().resume(id),
    workflowRun: (id, options) => w().runManual(id, options ?? {}),
    workflowRetryRun: (runId, nodeId, options) => w().retryRun(runId, nodeId ?? null, options && typeof options === "object" ? { allowUncertainRetry: options.allowUncertainRetry === true } : {}),
    workflowRespondApproval: (runId, nodeId, decision, note) => w().respondApproval(runId, nodeId ?? null, decision, note ?? ""),
    workflowCancelRun: (runId) => w().cancelRun(runId),
    workflowRotateWebhookSecret: (id, nodeId) => w().rotateWebhookSecret(id, nodeId),
    workflowSetWebhookSecret: (id, nodeId, secret) => w().setWebhookSecret(id, nodeId, secret),
    workflowExportText: (id) => JSON.stringify(w().exportJson(id, version), null, 2),
    workflowImportText: (raw, agentMap) => w().importJson(raw, agentMap ?? {}),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = async (ws) => {
  for (let i = 0; i < 300; i++) {
    if (!ws.workflows.runs.some((run) => run.status === "running" || run.status === "queued")) return;
    await sleep(10);
  }
};

/** What the chats hold: who said what, in order. */
const chats = (ws) => ws.state.chats.map((c) => ({ title: c.title, messages: (c.messages ?? []).map((m) => [m.role, m.text]) }));

const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const version = "0.0.0-test";
const out = [];
for (const [title, steps] of scenarios) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-wf-golden-"));
  const ws = new Workspace(dir, fakeClient(), () => {}, {});
  const call = handlers(ws, version);
  const known = { wf: [], run: [], export: [] };
  const record = [];
  for (const [name, ...raw] of steps) {
    const args = raw.map((arg) => {
      if (typeof arg !== "string") return arg;
      const ref = /^@(wf|run)(\d+)$/.exec(arg);
      if (ref) return known[ref[1]][Number(ref[2])] ?? "@missing";
      const text = /^\$export(\d+)$/.exec(arg);
      return text ? (known.export[Number(text[1])] ?? "@missing") : arg;
    });
    let answer;
    if (process.env.TRACE) console.error(title, name, JSON.stringify(args).slice(0, 80));
    try {
      // A run is answered as a caller gets it: the host writes the answer after the microtasks that go on with the run.
      let value = call[name](...copy(args));
      if (value instanceof Promise) value = await value;
      else await new Promise((resolve) => setImmediate(resolve));
      answer = value === undefined ? {} : { v: copy(value) };
      const found = value && typeof value === "object" ? (value.workflow ?? value.run ?? value) : null;
      if (name === "workflowRun" || name === "workflowCreate" || name === "workflowImportText") {
       if (found && typeof found.id === "string") {
        if (Array.isArray(found.nodes)) known.wf.push(found.id);
        else if (found.steps) known.run.push(found.id);
       }
      }
      if (name === "workflowExportText") known.export.push(value);
    } catch (error) {
      answer = { e: String(error?.message ?? error) };
    }
    await settled(ws);
    record.push({ call: name, args: raw, answer, workflows: copy(ws.workflows.list()), runs: copy(ws.workflows.listRuns(null, 100)), chats: chats(ws) });
  }
  out.push({ title, steps: record });
  rmSync(dir, { recursive: true, force: true });
}

const text = JSON.stringify(out);
const dirOut = join(here, "golden");
mkdirSync(dirOut, { recursive: true });
const packed = gzipSync(text, { level: 9 });
writeFileSync(join(dirOut, "scenarios.json.gz"), packed);
console.log(`${out.length} scenarios, ${out.reduce((n, s) => n + s.steps.length, 0)} steps, ${(packed.length / 1024).toFixed(0)} KB gzipped, ${(text.length / 1024).toFixed(0)} KB plain`);
process.exit(0);
