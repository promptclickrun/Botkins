// Writes tests/golden/pure.json.gz: what the JavaScript workflow modules answer for a few hundred inputs.
// The Rust test `golden.rs` asks bk-workflows the same questions and compares the answers (text for text, field order included).
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-workflows/tests/generate.mjs
//
// A case is [name, args, answer]: the answer is {v: value} or {e: message} for a refusal, and {} for `undefined`.

import { writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const load = (name) => import(join(desktop, name));
const fields = await load("workflow-fields.mjs");
const port = await load("workflow-port.mjs");
const destinations = await load("workflow-credential-destinations.mjs");
const review = await load("workflow-credential-review.mjs");
const wf = await load("workflows.mjs");

const out = {};
let total = 0;
const skipped = [];

const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/** Records `fn(...args)` for every case `[name, ...args]`. */
function record(key, fn, cases) {
  const list = (out[key] ??= []);
  for (const [name, ...args] of cases) {
    if (process.env.TRACE) console.error(key, name);
    const entry = [name, copy(args)];
    try {
      const value = fn(...copy(args));
      entry.push(value === undefined ? {} : { v: copy(value) });
    } catch (error) {
      // A TypeError is the engine objecting to a shape nobody checks for, not a sentence anyone reads.
      if (error instanceof TypeError || error instanceof RangeError) {
        skipped.push(`${key}: ${name}: ${error.message}`);
        continue;
      }
      entry.push({ e: String(error?.message ?? error) });
    }
    list.push(entry);
    total += 1;
  }
}

// ---------------------------------------------------------------- fields

const wrongTypes = [null, 0, 1.5, true, "", "text", [], ["a"], {}];

record(
  "isValidFieldName",
  fields.isValidFieldName,
  [["a", "a"], ["a_b1", "a_b1"], ["_x", "_x"], ["1a", "1a"], ["a.b", "a.b"], ["a-b", "a-b"], ["empty", ""], ["64", "x".repeat(64)], ["65", "x".repeat(65)], ["accent", "é"], ["space", "a b"], ...wrongTypes.map((v, i) => ["wrong" + i, v])],
);

record(
  "parseTemplateTokens",
  fields.parseTemplateTokens,
  [
    ["plain", "no tokens"],
    ["one", "hello {{name}}"],
    ["optional", "hello {{name?}} and {{ other }}"],
    ["dotted", "{{a.b.c}} {{a.b?}}"],
    ["spaces", "{{ spaced }} {{  spaced?  }}"],
    ["nested", "{{{x}}} {{{{y}}}}"],
    ["unterminated", "{{a} {{b"],
    ["unicode", "é{{a}}😀{{b}}"],
    ["dash", "{{a-b}} {{1a}} {{_a}}"],
    ["repeat", "{{a}}{{a}}{{a?}}"],
    ["empty", "{{}} {{?}}"],
    ["newline", "{{a\nb}}"],
    ["empty text", ""],
  ],
);

const context = {
  title: "Hello",
  count: 3,
  zero: 0,
  yes: true,
  no: false,
  nothing: null,
  list: ["a", " b ", "", "c"],
  nums: [1, 2, null, 3],
  obj: { a: { b: { c: "deep" } }, "x.y": "dotted", arr: [1, 2] },
  "dot.key": "own",
  text: 'He said "hi"\nnew line',
  big: 12345678901234567890,
  float: 1.5,
  empty: "",
  nested: { list: ["x", "y"], n: 2 },
};

record(
  "lookupField",
  fields.lookupField,
  [
    ...["title", "count", "zero", "yes", "no", "nothing", "list", "obj", "obj.a.b.c", "obj.a.b", "obj.x.y", "dot.key", "missing", "obj.missing", "obj.arr.0", "obj.arr", "nested.list", "nested.n.x", "", ".", "a.", ".a", "nothing.x"].map((name) => [name, context, name]),
    ["no context", null, "a"],
    ["array context", ["a"], "0"],
    ["string context", "text", "length"],
    ["number name", context, 5],
    ["proto", {}, "constructor"],
    ["proto dotted", { a: {} }, "a.toString"],
    ["own proto", { toString: 1 }, "toString"],
  ].map(([name, ctx, key]) => [name, ctx, key]),
);

record(
  "formatFieldValue",
  fields.formatFieldValue,
  [
    ...["title", "count", "yes", "no", "nothing", "list", "nums", "obj", "text", "big", "float", "empty", "nested", "missing"].flatMap((name) =>
      ["person", "model", "lines", "other"].map((reader) => [`${name}/${reader}`, context[name], reader]),
    ),
    ["default reader", ["a", "b"]],
    ["list of lists", [["a"], ["b", "c"]], "person"],
    ["list of objects", [{ a: 1 }, { b: 2 }], "person"],
    ["list of objects model", [{ a: 1 }, null, "x"], "model"],
    ["lines trims", [" a ", "", "b "], "lines"],
  ],
);

record(
  "parseNeedsYou",
  fields.parseNeedsYou,
  [
    ...[true, false, 0, 1, -1, 0.5, "true", "True", " YES ", "y", "Y", "1", "on", "On", "off", "no", "false", "0", "", "yes please", "yes_please", "yes-please", "yesterday", "y1", "truex", "true.", "1 ", null, [], {}, ["true"]].map((v, i) => [`v${i}:${JSON.stringify(v)}`, v]),
  ],
);

const resolveContext = {
  ...context,
  person: { name: "Ada", tags: ["x", "y"] },
  reply: 'He said "hi"',
};
const templates = [
  "plain",
  "{{title}}",
  "{{title}} and {{count}} and {{yes}}",
  "{{missing}}",
  "{{missing?}}",
  "{{ missing }} then {{ missing? }}",
  "{{nothing}}",
  "{{list}}",
  "{{obj}}",
  "{{obj.a.b.c}}",
  "{{person.tags}}",
  "{{reply}}",
  "{{text}}",
  "{{empty}}|{{zero}}|{{no}}",
  "{{a}} {{b}} {{c?}}",
  "é{{title}}😀",
  "{{title}}{{title}}",
  "{{ a-b }}",
];
record(
  "resolveTemplate",
  (text, ctx, options) => fields.resolveTemplate(text, ctx, options ?? undefined),
  templates.flatMap((text) => [
    [`lenient ${text}`, text, resolveContext, {}],
    [`strict ${text}`, text, resolveContext, { strict: true }],
    [`model ${text}`, text, resolveContext, { reader: "model" }],
    [`lines ${text}`, text, resolveContext, { reader: "lines" }],
    [`strict model ${text}`, text, resolveContext, { strict: true, reader: "model" }],
  ]),
);

record(
  "evaluateCondition",
  fields.evaluateCondition,
  (() => {
    const ctx = { status: "Open", n: "10", m: 9, empty: "", nothing: null, tags: ["a", "b"], text: "Hello World", flag: true, nested: { v: "x" }, d: "2024-01-02" };
    const rule = (field, op, value) => ({ field, op, value });
    const cases = [];
    const ops = ["equals", "not_equals", "contains", "not_contains", "starts_with", "ends_with", "matches", "in", "not_in", "gt", "gte", "lt", "lte", "exists", "not_exists", "is_empty", "is_not_empty", "bogus", "", null];
    for (const op of ops) {
      cases.push([`status ${op} open`, { rules: [rule("status", op, "open")] }, ctx]);
      cases.push([`n ${op} 9`, { rules: [rule("n", op, "9")] }, ctx]);
      cases.push([`missing ${op}`, { rules: [rule("missing", op, "x")] }, ctx]);
      cases.push([`tags ${op}`, { rules: [rule("tags", op, "a, b")] }, ctx]);
      cases.push([`empty ${op}`, { rules: [rule("empty", op, "")] }, ctx]);
      cases.push([`nothing ${op}`, { rules: [rule("nothing", op, "")] }, ctx]);
    }
    cases.push(
      ["no rules", {}, ctx],
      ["empty rules", { rules: [] }, ctx],
      ["null config", null, ctx],
      ["match any", { match: "any", rules: [rule("status", "equals", "closed"), rule("n", "gt", 5)] }, ctx],
      ["match all", { match: "all", rules: [rule("status", "equals", "open"), rule("n", "gt", 50)] }, ctx],
      ["match all passes", { rules: [rule("status", "equals", "open"), rule("n", "gt", 5)] }, ctx],
      ["value template", { rules: [rule("status", "equals", "{{text}}")] }, { ...ctx, text: "open" }],
      ["value number", { rules: [rule("m", "equals", 9)] }, ctx],
      ["value null", { rules: [rule("m", "equals", null)] }, ctx],
      ["value list", { rules: [rule("tags", "equals", ["a", "b"])] }, ctx],
      ["bad regex", { rules: [rule("text", "matches", "(")] }, ctx],
      ["regex ascii class", { rules: [rule("text", "matches", "^\\w+ \\w+$")] }, ctx],
      ["regex unicode", { rules: [rule("text", "matches", "héllo")] }, { text: "HÉLLO" }],
      ["regex boundary", { rules: [rule("text", "matches", "\\bworld\\b")] }, ctx],
      ["dotted field", { rules: [rule("nested.v", "equals", "x")] }, ctx],
      ["expression eq", { expression: "{{status}} == open" }, ctx],
      ["expression contains", { expression: "status contains pen" }, ctx],
      ["expression gt", { expression: "n > 5" }, ctx],
      ["expression blank", { expression: "   " }, ctx],
      ["expression junk", { expression: "!!!" }, ctx],
      ["rules beat expression", { rules: [rule("status", "equals", "open")], expression: "n > 50" }, ctx],
      ["rules not list", { rules: "x" }, ctx],
      ["rule not object", { rules: ["x", null] }, ctx],
      ["number compare text", { rules: [rule("status", "gt", "a")] }, ctx],
      ["number infinity", { rules: [rule("n", "lt", "Infinity")] }, ctx],
      ["number hex", { rules: [rule("n", "gt", "0x05")] }, ctx],
      ["number empty", { rules: [rule("empty", "lt", "1")] }, ctx],
      ["date compare", { rules: [rule("d", "gt", "2024-01-01")] }, ctx],
    );
    return cases;
  })(),
);

record(
  "parseConditionExpression",
  fields.parseConditionExpression,
  [
    ...["a == b", "a != b", "a>=3", "a > 3", "a <= 3", "a < 3", "{{a}} == b", "a contains b", "a not contains b", "a startsWith b", "a starts_with b", "a endsWith b", "a matches ^x", "a in x, y", "a not in x", "a exists", "a is empty", "a is not empty", "!a", "a", "", "  ", "== b", "a ==", "a = b", "{{a.b}} equals 'c d'", 'a == "q"', "a equals b equals c", "a  ==  b  "].map((v, i) => [`e${i}:${v}`, v]),
    ["null", null],
    ["number", 5],
    ["list", ["a == b"]],
  ],
);

record(
  "normalizedConditionRules",
  fields.normalizedConditionRules,
  [
    ["none", {}],
    ["null", null],
    ["rules", { rules: [{ field: "a", op: "equals", value: "b" }, { field: " ", op: "equals" }, { field: "c" }, null, "x", { field: 5, op: "gt", value: 1 }, { field: "d", op: "weird", value: "z" }] }],
    ["expression", { expression: "a == b" }],
    ["expression blank", { expression: " " }],
    ["both", { rules: [], expression: "a == b" }],
    ["rules not array", { rules: {} }],
    ["field trimmed", { rules: [{ field: "  a  ", op: "  equals ", value: " v " }] }],
  ],
);

const nodeSamples = [
  { id: "t", kind: "trigger", triggerKind: "manual", config: {} },
  { id: "t", kind: "trigger", triggerKind: "schedule", config: {} },
  { id: "t", kind: "trigger", triggerKind: "task", config: {} },
  { id: "t", kind: "trigger", triggerKind: "routine", config: {} },
  { id: "t", kind: "trigger", triggerKind: "chat", config: {} },
  { id: "t", kind: "trigger", triggerKind: "webhook", config: {} },
  { id: "t", kind: "trigger", triggerKind: "github", config: { events: ["issues"] } },
  { id: "t", kind: "trigger", triggerKind: "channel", config: {} },
  { id: "t", kind: "trigger", triggerKind: "geofence", config: {} },
  { id: "t", kind: "trigger", triggerKind: "bogus", config: {} },
  { id: "t", kind: "trigger", config: {} },
  { id: "a", kind: "agent", config: { prompt: "x" } },
  { id: "a", kind: "agent", config: { prompt: "x", outputFields: [{ name: "summary", type: "text" }, { name: "score", type: "number" }, { name: "ok", type: "boolean" }, { name: "tags", type: "list" }, { name: "bad name", type: "text" }, { name: "summary", type: "text" }] } },
  { id: "a", kind: "agent", config: { outputKey: "result" } },
  { id: "a", kind: "agent", config: { outputKey: "result", outputFields: [{ name: "x" }] } },
  { id: "a", kind: "agent", config: { outputFields: "x" } },
  { id: "m", kind: "model", config: { prompt: "x" } },
  { id: "m", kind: "model", config: { outputFields: [{ name: "a", type: "text" }] } },
  { id: "c", kind: "condition", config: {} },
  { id: "p", kind: "approval", config: {} },
  { id: "o", kind: "output", config: { destination: "chat" } },
  { id: "o", kind: "output", config: { destination: "task", action: "create" } },
  { id: "o", kind: "output", config: { destination: "github", action: "comment" } },
  { id: "x", kind: "weird", config: {} },
  { id: "x", config: {} },
  {},
  null,
  "text",
];
record("nodeOutputFields", fields.nodeOutputFields, nodeSamples.map((n, i) => [`n${i}`, n]));
record("defaultNodeLabel", fields.defaultNodeLabel, nodeSamples.map((n, i) => [`n${i}`, n]));

record(
  "nodeTemplateStrings",
  fields.nodeTemplateStrings,
  [
    ["agent", { kind: "agent", config: { prompt: "do {{x}}" } }],
    ["agent plain", { kind: "agent", config: { prompt: "do x" } }],
    ["model", { kind: "model", config: { prompt: "{{a}}" } }],
    ["approval", { kind: "approval", config: { message: "ok {{a}}?" } }],
    ["output chat", { kind: "output", config: { destination: "chat", template: "{{a}}", title: "{{b}}", body: "{{c}}" } }],
    ["output github", { kind: "output", config: { destination: "github", template: "{{a}}", title: "{{b}}", body: "{{c}}", repository: "{{r}}", repo: "{{r2}}", item: "{{i}}", itemNumber: "{{n}}", labels: "{{l}}", assignees: "{{s}}", reviewers: "{{v}}" } }],
    ["output task", { kind: "output", config: { destination: "task", action: "create", title: "{{a}}", template: "{{b}}", assignee: "{{c}}", status: "{{d}}", taskId: "{{e}}", note: "{{f}}", labels: "{{g}}" } }],
    ["output list", { kind: "output", config: { destination: "chat", labels: ["{{a}}", "b"] } }],
    ["condition rules", { kind: "condition", config: { rules: [{ field: "a", op: "equals", value: "{{b}}" }], expression: "{{c}} == d" } }],
    ["condition", { kind: "condition", config: { expression: "{{c}} == d" } }],
    ["trigger", { kind: "trigger", config: { prompt: "{{a}}" } }],
    ["null", null],
    ["no config", { kind: "agent" }],
    ["card", { kind: "output", config: { destination: "chat", card: { title: "{{a}}", body: "{{b}}", sections: [{ title: "{{c}}", body: "{{d}}" }], actions: [{ label: "{{e}}" }] } } }],
  ],
);

// A run, as frameExternalPrompt reads it.
const eventRun = (kind, outputs, extra = {}) => ({ triggerKind: kind, triggerNodeId: "t", steps: { t: { outputs } }, ...extra });
record(
  "frameExternalPrompt",
  fields.frameExternalPrompt,
  [
    ["no run", "do it", null],
    ["manual trigger", "do it", { triggerKind: "manual" }],
    ["manual github", "do it", eventRun("github", { a: 1 }, { manual: true })],
    ["manual github external", "do it", eventRun("github", { a: 1 }, { manual: true, hasExternalInput: true })],
    ["routine external", "do it", { triggerKind: "routine", hasExternalInput: true }],
    ["task external", "do it", { triggerKind: "task", hasExternalInput: true }],
    ["webhook", "do it", eventRun("webhook", { body: "hello", n: 1 })],
    ["github", "do it", eventRun("github", { title: "x", labels: ["a"] })],
    ["channel", "do it", eventRun("channel", { text: "x" })],
    ["geofence", "do it", eventRun("geofence", { place: "home" })],
    ["no outputs", "do it", { triggerKind: "webhook", triggerNodeId: "t", steps: {} }],
    ["no steps", "do it", { triggerKind: "webhook" }],
    ["long body", "do it", eventRun("webhook", { body: "b".repeat(20000) })],
    ["long body unicode", "do it", eventRun("webhook", { body: "é😀".repeat(9000) })],
    ["huge event", "do it", eventRun("webhook", { body: "b".repeat(5000), other: "o".repeat(70000) })],
    ["huge body", "do it", eventRun("webhook", { body: "b".repeat(70000) })],
    ["body not text", "do it", eventRun("webhook", { body: { a: 1 } })],
    ["body at cap", "do it", eventRun("webhook", { body: "b".repeat(16384) })],
  ],
);

// ---------------------------------------------------------------- workflows

const trigger = (triggerKind = "manual", config = {}, id = "t") => ({ id, kind: "trigger", triggerKind, config });
const agent = (id, config = {}) => ({ id, kind: "agent", label: id, config: { prompt: `Do ${id}`, ...config } });
const edge = (from, to, branch) => (branch ? { id: `${from}-${to}-${branch}`, from, to, branch } : { id: `${from}-${to}`, from, to });
const chat = (id, template = "{{result}}") => ({ id, kind: "output", config: { destination: "chat", template } });

const workflows = {
  empty: { nodes: [], edges: [] },
  noTrigger: { nodes: [agent("a")], edges: [] },
  twoTriggers: { nodes: [trigger("manual", {}, "t1"), trigger("schedule", {}, "t2")], edges: [] },
  simple: { nodes: [trigger(), agent("a", { outputFields: [{ name: "summary", type: "text" }] }), chat("o", "{{summary}}")], edges: [edge("t", "a"), edge("a", "o")] },
  badField: { nodes: [trigger(), agent("a"), chat("o", "{{nope}} {{nope2?}}")], edges: [edge("t", "a"), edge("a", "o")] },
  cycle: { nodes: [trigger(), agent("a"), agent("b")], edges: [edge("t", "a"), edge("a", "b"), edge("b", "a")] },
  selfLoop: { nodes: [trigger(), agent("a")], edges: [edge("t", "a"), edge("a", "a")] },
  dangling: { nodes: [trigger(), agent("a")], edges: [edge("t", "a"), edge("a", "ghost"), edge("ghost", "t")] },
  duplicateIds: { nodes: [trigger(), agent("a"), agent("a")], edges: [edge("t", "a")] },
  unreachable: { nodes: [trigger(), agent("a"), agent("island")], edges: [edge("t", "a")] },
  condition: {
    nodes: [trigger(), { id: "c", kind: "condition", config: { rules: [{ field: "title", op: "contains", value: "x" }] } }, chat("yes"), chat("no")],
    edges: [edge("t", "c"), edge("c", "yes", "true"), edge("c", "no", "false")],
  },
  conditionEmpty: { nodes: [trigger(), { id: "c", kind: "condition", config: {} }, chat("yes")], edges: [edge("t", "c"), edge("c", "yes", "true")] },
  conditionOneBranch: { nodes: [trigger(), { id: "c", kind: "condition", config: { expression: "a == b" } }, chat("yes")], edges: [edge("t", "c"), edge("c", "yes", "true")] },
  approval: { nodes: [trigger(), { id: "p", kind: "approval", config: { message: "Send {{missing}}?" } }, chat("o", "done")], edges: [edge("t", "p"), edge("p", "o")] },
  schedule: { nodes: [trigger("schedule", { cadence: "daily", time: "09:00" }), agent("a"), chat("o")], edges: [edge("t", "a"), edge("a", "o")] },
  scheduleBad: { nodes: [trigger("schedule", { cadence: "weekly" }), agent("a")], edges: [edge("t", "a")] },
  webhook: { nodes: [trigger("webhook", { path: "x", fields: [{ name: "repo", type: "text" }] }), agent("a", { prompt: "{{repo}} {{body}}" })], edges: [edge("t", "a")] },
  github: { nodes: [trigger("github", { events: ["issues"], repositories: ["a/b"] }), agent("a", { prompt: "{{title}} {{number}} {{repo}}" })], edges: [edge("t", "a")] },
  task: { nodes: [trigger("task", { statuses: ["done"] }), agent("a", { prompt: "{{taskTitle}} {{task.title}}" })], edges: [edge("t", "a")] },
  chatTrigger: { nodes: [trigger("chat", { botId: "b1" }), agent("a", { prompt: "{{message}}" })], edges: [edge("t", "a")] },
  routineTrigger: { nodes: [trigger("routine", { routineId: "r" }), agent("a", { prompt: "{{reply}} {{routineName}}" })], edges: [edge("t", "a")] },
  geofence: { nodes: [trigger("geofence", { place: "home", event: "enter" }), agent("a", { prompt: "{{place}} {{event}}" })], edges: [edge("t", "a")] },
  unknownTrigger: { nodes: [trigger("bogus"), agent("a")], edges: [edge("t", "a")] },
  unknownKind: { nodes: [trigger(), { id: "x", kind: "code", config: {} }], edges: [edge("t", "x")] },
  diamond: {
    nodes: [trigger(), agent("a", { outputFields: [{ name: "one", type: "text" }] }), agent("b", { outputFields: [{ name: "one", type: "number" }, { name: "two", type: "text" }] }), agent("c", { prompt: "{{one}} {{two}} {{two?}}" })],
    edges: [edge("t", "a"), edge("t", "b"), edge("a", "c"), edge("b", "c")],
  },
  outputs: {
    nodes: [trigger(), agent("a", { outputFields: [{ name: "x", type: "text" }] }),
      { id: "o1", kind: "output", config: { destination: "feed", template: "{{x}}", title: "{{x}}" } },
      { id: "o2", kind: "output", config: { destination: "notification", title: "T", template: "{{x}}" } },
      { id: "o3", kind: "output", config: { destination: "idea", template: "{{x}}" } },
      { id: "o4", kind: "output", config: { destination: "goal", template: "{{x}}" } },
      { id: "o5", kind: "output", config: { destination: "task", action: "create", title: "{{x}}" } },
      { id: "o6", kind: "output", config: { destination: "bogus" } },
      { id: "o7", kind: "output", config: { destination: "task", action: "teleport" } },
      { id: "o8", kind: "output", config: {} }],
    edges: [edge("t", "a"), ...["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8"].map((id) => edge("a", id))],
  },
  pipeline: { mode: "pipeline", stages: [], nodes: [], edges: [] },
  pipelineStages: { mode: "pipeline", stages: [{ id: "s1", name: "Todo" }], nodes: [], edges: [] },
  pipelineNodes: { mode: "pipeline", stages: [{ id: "s1", name: "Todo" }], nodes: [trigger("task"), agent("a")], edges: [edge("t", "a")] },
  notLists: { nodes: "x", edges: "y" },
  noEdges: { nodes: [trigger(), agent("a")] },
  credentials: { nodes: [trigger(), agent("a", { credentials: [{ id: "c1", scope: "x" }] })], edges: [edge("t", "a")] },
  model: { nodes: [trigger(), { id: "m", kind: "model", config: { prompt: "{{title}}", outputFields: [{ name: "r", type: "text" }] } }, chat("o", "{{r}}")], edges: [edge("t", "m"), edge("m", "o")] },
  labelled: { nodes: [{ ...trigger(), label: "Start" }, { ...agent("a"), label: "Write" }, chat("o", "{{missing}}")], edges: [edge("t", "a"), edge("a", "o")] },
};

record("validateWorkflow", fields.validateWorkflow, [
  ...Object.entries(workflows).flatMap(([name, workflow]) => [[name, workflow], [`${name} strict`, workflow, { strictFields: true }]]),
  ["null", null],
  ["string", "x"],
  ["array", []],
  ["number", 3],
]);

record("analyzeWorkflowFields", fields.analyzeWorkflowFields, [...Object.entries(workflows).map(([name, workflow]) => [name, workflow]), ["null", null], ["empty object", {}]]);

// ---------------------------------------------------------------- port

const bots = [
  { id: "b1", name: "Ada" },
  { id: "b2", name: "Grace", role: "Reviewer" },
  { id: "b3", name: "Ada" },
];
const portable = {
  id: "wf1",
  name: "Daily",
  description: "Every day",
  enabled: true,
  createdAt: 1,
  updatedAt: 2,
  nodes: [
    { id: "t", kind: "trigger", triggerKind: "schedule", label: "Start", position: { x: 10.4, y: 20.6 }, config: { cadence: "daily", time: "09:00" } },
    { id: "a", kind: "agent", config: { prompt: "Hi", botId: "b1", model: { id: "m" } }, position: { x: 1, y: 2 } },
    { id: "o", kind: "output", config: { destination: "chat", template: "{{x}}" } },
  ],
  edges: [{ id: "e1", from: "t", to: "a" }, { from: "a", to: "o", branch: "default" }, { id: "e3", from: "a", to: "o", branch: "true" }],
};
const exportCases = [
  ["portable", portable, bots],
  ["no bots", portable, []],
  ["bot name kept", { ...portable, nodes: [{ id: "a", kind: "agent", config: { botId: "gone", botName: "Old" } }] }, bots],
  ["external actor", { ...portable, nodes: [{ id: "a", kind: "agent", config: { botId: "b2", actor: { kind: "external", id: "x" }, externalAgentId: "e" } }] }, bots],
  ["human actor", { ...portable, nodes: [{ id: "a", kind: "agent", config: { actor: { kind: "person", id: "x" } } }] }, bots],
  ["webhook trigger", { ...portable, nodes: [{ id: "t", kind: "trigger", triggerKind: "webhook", config: { path: "p", secretRef: "s", hasSecret: true, authMode: "standard" } }] }, bots],
  ["secret in prompt", { ...portable, nodes: [{ id: "a", kind: "agent", config: { prompt: "use sk-abcdefghijklmnopqrstuvwxyz0123456789" } }] }, bots],
  ["secret in config", { ...portable, nodes: [{ id: "a", kind: "agent", config: { apiKey: "hunter2hunter2" } }] }, bots],
  ["bearer", { ...portable, nodes: [{ id: "a", kind: "agent", config: { prompt: "Authorization: Bearer abcdefghijklmnop1234567890" } }] }, bots],
  ["github token", { ...portable, nodes: [{ id: "a", kind: "agent", config: { prompt: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" } }] }, bots],
  ["card bot", { ...portable, nodes: [{ id: "o", kind: "output", config: { destination: "chat", card: { dispatch: { botId: "b2" } } } }] }, bots],
  ["a2ui bot", { ...portable, nodes: [{ id: "o", kind: "output", config: { destination: "chat", a2ui: { dispatch: { botId: "b1", botName: "x" } } } }] }, bots],
  ["no description", { ...portable, description: null }, bots],
  ["no position", { ...portable, nodes: [{ id: "t", kind: "trigger", triggerKind: "manual", config: {} }] }, bots],
  ["channel destination", { ...portable, nodes: [{ id: "o", kind: "output", config: { destination: "notification", channels: [{ id: "c1" }], to: "x" } }] }, bots],
  ["empty", { id: "w", name: "N", nodes: [], edges: [] }, bots],
];
record("exportWorkflow", port.exportWorkflow, [...exportCases, ["version", portable, bots, "9.9.9"]]);
record("detectSecretsInWorkflow", port.detectSecretsInWorkflow, exportCases.map(([name, workflow]) => [name, workflow]));

const exported = (workflow, bots) => {
  try {
    return port.exportWorkflow(workflow, bots);
  } catch {
    return null;
  }
};
const file = exported(portable, bots);
const importCases = [
  ["roundtrip", file, bots, {}],
  ["roundtrip no bots", file, [], {}],
  ["roundtrip map", file, [], { Ada: "b2" }],
  ["roundtrip map missing", file, bots, { Ada: "zzz" }],
  ["duplicate names", file, [bots[0], bots[2]], {}],
  ["wrong format", { ...file, format: "other" }, bots, {}],
  ["no format", { ...file, format: undefined }, bots, {}],
  ["newer schema", { ...file, schemaVersion: 99 }, bots, {}],
  ["schema zero", { ...file, schemaVersion: 0 }, bots, {}],
  ["schema text", { ...file, schemaVersion: "1" }, bots, {}],
  ["no workflow", { format: file?.format, schemaVersion: 1 }, bots, {}],
  ["workflow text", { ...file, workflow: "x" }, bots, {}],
  ["null", null, bots, {}],
  ["number", 5, bots, {}],
  ["list", [], bots, {}],
  ["no nodes", { ...file, workflow: { ...file?.workflow, nodes: [] } }, bots, {}],
  ["many nodes", { ...file, workflow: { ...file?.workflow, nodes: Array.from({ length: 300 }, (_, i) => ({ id: `n${i}`, kind: "agent", config: {} })) } }, bots, {}],
  ["secret", { ...file, workflow: { ...file?.workflow, nodes: [{ id: "a", kind: "agent", config: { prompt: "sk-abcdefghijklmnopqrstuvwxyz0123456789" } }] } }, bots, {}],
  ["agents list", { ...file, agents: ["Ada", "Grace", "Nobody", "Ada"] }, bots, {}],
  ["agents junk", { ...file, agents: [1, null, "", "  "] }, bots, {}],
  ["agents text", { ...file, agents: "Ada" }, bots, {}],
  ["bot name only", { ...file, workflow: { ...file?.workflow, nodes: [{ id: "a", kind: "agent", config: { botName: "Grace" } }] } }, bots, {}],
  ["bot name unknown", { ...file, workflow: { ...file?.workflow, nodes: [{ id: "a", kind: "agent", config: { botName: "Zed" } }] } }, bots, {}],
  ["description", { ...file, workflow: { ...file?.workflow, description: "d".repeat(5000) } }, bots, {}],
  ["name long", { ...file, workflow: { ...file?.workflow, name: "n".repeat(500) } }, bots, {}],
  ["no name", { ...file, workflow: { ...file?.workflow, name: "" } }, bots, {}],
  ["enabled", { ...file, workflow: { ...file?.workflow, enabled: true } }, bots, {}],
  ["card bot", { ...file, workflow: { ...file?.workflow, nodes: [{ id: "o", kind: "output", config: { destination: "chat", card: { dispatch: { botName: "Ada" } } } }] } }, bots, {}],
  ["edges junk", { ...file, workflow: { ...file?.workflow, edges: [null, "x", { from: "a" }, { from: "a", to: "b", branch: "x" }] } }, bots, {}],
];
record("parseImportedWorkflow", port.parseImportedWorkflow, importCases);

// ---------------------------------------------------------------- credentials

record("cleanCredentialDestination", destinations.cleanCredentialDestination, [
  ...["api.github.com", "https://api.github.com", "https://api.github.com/", "https://api.github.com/x", "HTTPS://API.GITHUB.COM", "http://localhost", "localhost", "127.0.0.1", "http://127.0.0.1:8080", "[::1]", "http://[::1]:80", "*.github.com", "*", "github.com:443", "api.github.com:abc", " api.github.com ", "", "  ", "a b", "a/b", "ftp://x.com", "user@x.com", "x.com?q=1", "x.com#f", "bücher.de", "xn--bcher-kva.de", "-bad.com", "bad-.com", "a..b", ".a.com", "a.com.", "1.2.3.4", "999.1.1.1", "x".repeat(300) + ".com", "https://", "http://x.com:99999"].map((v, i) => [`d${i}:${v.slice(0, 30)}`, v]),
  ["null", null],
  ["number", 5],
  ["list", ["x.com"]],
]);

record("cleanCredentialDestinations", destinations.cleanCredentialDestinations, [
  ["list", ["a.com", "b.com"]],
  ["duplicates", ["a.com", "A.com", "https://a.com"]],
  ["blank", ["a.com", "", "  "]],
  ["bad lenient", ["a.com", "a b"]],
  ["bad strict", ["a.com", "a b"], { strict: true }],
  ["not list", "a.com"],
  ["not list strict", "a.com", { strict: true }],
  ["null", null],
  ["null strict", null, { strict: true }],
  ["too many", Array.from({ length: 15 }, (_, i) => `h${i}.com`)],
  ["too many strict", Array.from({ length: 15 }, (_, i) => `h${i}.com`), { strict: true }],
  ["non-text", [1, null, "a.com"]],
  ["non-text strict", [1, null, "a.com"], { strict: true }],
  ["empty", []],
]);

record("credentialDestinationAllowed", destinations.credentialDestinationAllowed, [
  ["no list", "https://api.github.com/x", null],
  ["empty list", "https://api.github.com/x", []],
  ["match", "https://api.github.com/x", ["api.github.com"]],
  ["host only", "api.github.com", ["api.github.com"]],
  ["other", "https://evil.com/x", ["api.github.com"]],
  ["case", "https://API.github.com/x", ["api.github.com"]],
  ["port", "https://api.github.com:8443/x", ["api.github.com"]],
  ["port listed", "https://api.github.com:8443/x", ["api.github.com:8443"]],
  ["wildcard", "https://x.github.com/x", ["*.github.com"]],
  ["wildcard apex", "https://github.com/x", ["*.github.com"]],
  ["star", "https://anything.com", ["*"]],
  ["suffix trick", "https://api.github.com.evil.com/", ["api.github.com"]],
  ["userinfo", "https://api.github.com@evil.com/", ["api.github.com"]],
  ["not url", "not a url", ["api.github.com"]],
  ["null target", null, ["a.com"]],
  ["list not list", "https://a.com", "a.com"],
]);

const credA = { id: "c1", label: "L" };
record("cleanWorkflowCredentials", wf.cleanWorkflowCredentials, [
  ["none", null],
  ["text", "x"],
  ["empty", []],
  ["one", [{ id: "c1" }]],
  ["list", [{ id: "c1", label: "A", destinations: ["a.com"] }, { id: "c2" }]],
  ["text entries", ["c1", "c2"]],
  ["duplicates", [{ id: "c1" }, { id: "c1" }]],
  ["blank", [{ id: "" }, { id: "  " }, { }, null, 3]],
  ["too many", Array.from({ length: 14 }, (_, i) => ({ id: `c${i}` }))],
  ["extra fields", [{ id: "c1", secret: "s", value: "v", x: 1 }]],
  ["destinations bad", [{ id: "c1", destinations: ["a b"] }]],
  ["destinations text", [{ id: "c1", destinations: "a.com" }]],
  ["trim", [{ id: " c1 ", label: " x " }]],
  ["long", [{ id: "c".repeat(300), label: "l".repeat(300) }]],
  ["object", { id: "c1" }],
]);

const credNode = (id, config = {}) => ({ id, kind: "agent", config: { prompt: "p", credentials: [credA], ...config } });
const credWorkflow = (nodes, triggers = [trigger()], edges = []) => ({ id: "w", name: "W", nodes: [...triggers, ...nodes], edges });

record("hasCredentialedSteps", wf.hasCredentialedSteps, [
  ["none", null],
  ["empty", {}],
  ["plain", workflows.simple],
  ["credentialed", credWorkflow([credNode("a")])],
  ["empty list", credWorkflow([credNode("a", { credentials: [] })])],
  ["not agent", credWorkflow([{ id: "m", kind: "model", config: { credentials: [credA] } }])],
  ["not list", { nodes: "x" }],
]);

const base = credWorkflow([credNode("a")], [trigger()], [edge("t", "a")]);
const reviewPairs = [
  ["new", null, base],
  ["same", base, base],
  ["prompt", base, credWorkflow([credNode("a", { prompt: "changed" })], [trigger()], [edge("t", "a")])],
  ["prompt null", base, credWorkflow([credNode("a", { prompt: null })], [trigger()], [edge("t", "a")])],
  ["narrowed", credWorkflow([credNode("a", { credentials: [credA, { id: "c2" }] })], [trigger()], [edge("t", "a")]), base],
  ["widened", base, credWorkflow([credNode("a", { credentials: [credA, { id: "c2" }] })], [trigger()], [edge("t", "a")])],
  ["external opt in", base, credWorkflow([credNode("a", { allowExternalCredentials: true })], [trigger()], [edge("t", "a")])],
  ["external opt out", credWorkflow([credNode("a", { allowExternalCredentials: true })], [trigger()], [edge("t", "a")]), base],
  ["bot", base, credWorkflow([credNode("a", { botId: "b1" })], [trigger()], [edge("t", "a")])],
  ["bot name", base, credWorkflow([credNode("a", { botName: "Ada" })], [trigger()], [edge("t", "a")])],
  ["settings", base, credWorkflow([{ ...credNode("a", { model: { id: "x" } }) }], [trigger()], [edge("t", "a")])],
  ["label", base, credWorkflow([{ ...credNode("a"), label: "New label" }], [trigger()], [edge("t", "a")])],
  ["trigger", base, credWorkflow([credNode("a")], [trigger("schedule", { cadence: "daily" })], [edge("t", "a")])],
  ["trigger secret ignored", credWorkflow([credNode("a")], [trigger("webhook", { path: "p", secretRef: "one" })], [edge("t", "a")]), credWorkflow([credNode("a")], [trigger("webhook", { path: "p", secretRef: "two", hasSecret: true })], [edge("t", "a")])],
  ["upstream", credWorkflow([credNode("a"), agent("u")], [trigger()], [edge("t", "u"), edge("u", "a")]), credWorkflow([credNode("a"), agent("u", { prompt: "changed" })], [trigger()], [edge("t", "u"), edge("u", "a")])],
  ["upstream added", base, credWorkflow([credNode("a"), agent("u")], [trigger()], [edge("t", "u"), edge("u", "a")])],
  ["node bookkeeping", base, credWorkflow([{ ...credNode("a", { updatedBy: "x" }), position: { x: 5, y: 5 } }], [trigger()], [edge("t", "a")])],
  ["two steps", null, credWorkflow([credNode("a"), credNode("b")], [trigger()], [edge("t", "a"), edge("a", "b")])],
  ["credential removed", base, credWorkflow([agent("a")], [trigger()], [edge("t", "a")])],
  ["new step added", base, credWorkflow([credNode("a"), credNode("b")], [trigger()], [edge("t", "a"), edge("t", "b")])],
  ["destinations changed", credWorkflow([credNode("a", { credentials: [{ ...credA, destinations: ["a.com", "b.com"] }] })], [trigger()], [edge("t", "a")]), credWorkflow([credNode("a", { credentials: [{ ...credA, destinations: ["a.com"] }] })], [trigger()], [edge("t", "a")])],
  ["not a workflow", null, null],
  ["no nodes", {}, {}],
];
record("credentialChanges", review.credentialChanges, reviewPairs);
record("credentialReviewKey", (before, after) => review.credentialReviewKey(before, after, review.credentialChanges(before, after)), reviewPairs);
record("changedStepSettings", review.changedStepSettings, [
  ["same", credNode("a"), credNode("a")],
  ["none", null, null],
  ["added", null, credNode("a")],
  ["label", credNode("a"), { ...credNode("a"), label: "x" }],
  ["key order", { config: { a: 1, b: 2 } }, { config: { b: 2, a: 1 } }],
  ["nested", { config: { a: { x: 1, y: 2 } } }, { config: { a: { y: 2, x: 1 } } }],
  ["nested diff", { config: { a: { x: 1 } } }, { config: { a: { x: 2 } } }],
  ["own reasons", { config: { credentials: [credA], prompt: "a", botId: "x" } }, { config: { credentials: [], prompt: "b", botId: "y" } }],
  ["many keys", { config: { z: 1, a: 1, m: 1 } }, { config: { z: 2, a: 2, m: 2 } }],
]);
record("shownConfig", review.shownConfig, [
  ["agent", credNode("a")],
  ["webhook", trigger("webhook", { path: "p", secretRef: "s", secret: "x", hasSecret: true, authMode: "standard" })],
  ["bookkeeping", { config: { prompt: "p", updatedBy: "x", updatedAt: 3, createdBy: "y" } }],
  ["none", null],
  ["no config", { id: "a" }],
]);

// ---------------------------------------------------------------- graph

record("sanitizeWorkflow", wf.sanitizeWorkflow, [
  ["webhook", { id: "w", nodes: [trigger("webhook", { path: "p", secretRef: "s", secret: "raw", authMode: "standard" }), agent("a")], edges: [] }],
  ["webhook no secret", { id: "w", nodes: [trigger("webhook", { path: "p" })] }],
  ["webhook has", { id: "w", nodes: [trigger("webhook", { path: "p", hasSecret: true })] }],
  ["other trigger", { id: "w", nodes: [trigger("schedule", { secretRef: "x" })] }],
  ["not a workflow", null],
  ["text", "x"],
  ["no nodes", { id: "w" }],
  ["nodes text", { id: "w", nodes: "x" }],
  ["no config", { nodes: [{ id: "t", kind: "trigger", triggerKind: "webhook" }] }],
]);

record("autoLayoutNodes", (nodes, edges) => {
  wf.autoLayoutNodes(nodes, edges);
  return nodes;
}, [
  ["line", [trigger(), agent("a"), chat("o")], [edge("t", "a"), edge("a", "o")]],
  ["positioned", [{ ...trigger(), position: { x: 5, y: 6 } }, agent("a")], [edge("t", "a")]],
  ["fan", [trigger(), agent("a"), agent("b"), agent("c"), chat("o")], [edge("t", "a"), edge("t", "b"), edge("t", "c"), edge("a", "o"), edge("b", "o")]],
  // The JavaScript never ends on a cycle behind a trigger, so there is no case for one.
  ["island", [trigger(), agent("a"), agent("x")], [edge("t", "a")]],
  ["dangling", [trigger(), agent("a")], [edge("t", "a"), edge("a", "ghost")]],
  ["empty", [], []],
  ["partial", [{ ...trigger(), position: { x: 1, y: 1 } }, agent("a"), { ...agent("b"), position: { x: 9, y: 9 } }], [edge("t", "a"), edge("a", "b")]],
  ["many", [trigger(), ...Array.from({ length: 12 }, (_, i) => agent(`a${i}`))], Array.from({ length: 12 }, (_, i) => edge("t", `a${i}`))],
  ["bad position", [{ ...trigger(), position: { x: "a" } }, agent("a")], [edge("t", "a")]],
]);

// ---------------------------------------------------------------- write

const dir = join(here, "golden");
mkdirSync(dir, { recursive: true });
const text = JSON.stringify(out);
const packed = gzipSync(text, { level: 9 });
writeFileSync(join(dir, "pure.json.gz"), packed);
for (const line of skipped) console.log(`skipped (the JavaScript threw a TypeError): ${line}`);
console.log(`${total} cases, ${(packed.length / 1024).toFixed(0)} KB gzipped, ${(text.length / 1024).toFixed(0)} KB plain`);
