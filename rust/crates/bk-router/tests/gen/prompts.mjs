// What the workers, critics and the judge are told, how a judge's answer is read, the guidance a routed chat gets,
// and the trace, counters, label and saving of a routed turn.
import {
  criticFound, criticPrompt, draftTask, escalateTask, judgePrompt, lastCheckOutput, parentNote, parseJudge, repairTask, reviewTask, reviseTask, revisePrompt, routerCounters, routerGuidance, routerLabel, routerSaving, routerTrace,
  workerContext,
} from "../../../../../desktop/desktop/router.mjs";
import { brief, play } from "./run.mjs";

const call = (name, ...args) => ({ call: name, args });
const rep = (text, times) => ({ $repeat: [text, times] });

const table = {
  context: (input) => brief(workerContext(input)),
  draft: (ctx, options) => brief(draftTask(ctx, options)),
  escalate: (ctx, draft, options) => brief(escalateTask(ctx, draft, options)),
  review: (ctx, draft) => brief(reviewTask(ctx, draft)),
  revise: (ctx, draft, feedback, options) => brief(reviseTask(ctx, draft, feedback, options)),
  note: (input) => brief(parentNote(input)),
  critic: (evidence) => brief(criticPrompt(evidence)),
  judge: (evidence) => brief(judgePrompt(evidence)),
  parse: (text) => parseJudge(text) ?? null,
  found: (text) => criticFound(text),
  revisePrompt: (critiques) => brief(revisePrompt(critiques)),
  repair: (ctx, options) => brief(repairTask(ctx, options)),
  check: (run, since) => brief(lastCheckOutput(run, since)),
  // The native router can run in an interactive chat or a one-shot job.
  // Only the former has delegate_teammate. Keep the generic guidance
  // independent of which teammate tool is available in this turn.
  guidance: (level, pool) => brief(routerGuidance(level, pool).replace('teammates (`ask_teammate`)', 'teammates')),
  trace: (record) => routerTrace(record),
  counters: (record) => routerCounters(record),
  label: (trace) => routerLabel(trace, (model) => "<" + model + ">"),
  saving: (requests, frontier, options) => routerSaving(requests, frontier, options),
};

export async function steps() {
  const s = [];
  const files = [{ path: "/a/b.txt", name: "b.txt" }, { path: "/a/dir", kind: "directory" }, { name: "no path" }, null, { path: "/p".repeat(5), name: "n".repeat(300) }];
  const recent = Array.from({ length: 6 }, (_, i) => ({ from: i % 2 ? "User" : "Assistant", text: "line " + i }));
  for (const input of [{ message: "Fix it" }, { message: "Fix it", recent }, { message: rep("long ", 5000), recent: [{ from: rep("F", 60), text: rep("t", 700) }] }, { message: "m", attachments: files }, { message: "m", attachments: Array.from({ length: 12 }, (_, i) => ({ path: "/f" + i })) },
    { message: "", recent: [], attachments: [] }, { message: "m", attachments: null }, { message: "tail\n\n  \t" }]) s.push(call("context", input));
  for (const writable of [false, true, undefined]) {
    const options = writable === undefined ? undefined : { writable };
    s.push(call("draft", "CTX", options), call("escalate", "CTX", "DRAFT", options), call("revise", "CTX", "DRAFT", "FEEDBACK", options), call("repair", "CTX", { reply: "R", diff: "D", notes: "N", score: 2, writable }));
  }
  s.push(call("escalate", "CTX", rep("d", 20000), { writable: true }), call("revise", "CTX", rep("d", 20000), rep("f", 9000), { writable: false }), call("review", "CTX", "DRAFT"), call("review", "CTX", rep("d", 20000)));
  s.push(call("repair", "CTX", {}), call("repair", "CTX", { reply: rep("r", 9000), diff: rep("d", 30000), notes: rep("n", 4000), score: 1, writable: true }), call("repair", "CTX", { score: undefined, writable: false }));
  for (const applied of [false, true]) for (const pattern of ["cascade", "critique"]) s.push(call("note", { pattern, result: "RESULT", models: ["a", "b"], applied }));
  s.push(call("note", { pattern: "cascade", result: rep("r", 20000), models: [] }), call("note", { pattern: "critique", result: "", models: ["only"] }));
  const evidences = [{ request: "Do it", reply: "Done", diff: "d", checks: "ok" }, { request: "Do it" }, { request: rep("r", 20000), reply: rep("p", 9000), diff: rep("d", 30000), checks: rep("c", 5000) }, { request: "", reply: "", diff: "", checks: "" }, {}];
  for (const e of evidences) s.push(call("critic", e), call("judge", e));
  const judged = ["SCORE: 4", "score = 5\nGood work", "Score:** 3 fine", "4/5 great", "**4** nice", "3", "  2 /5", "SCORE: 6", "SCORE 4", "score:4 but also SCORE: 2", "no score here", "", "0", "9", "1. first", "5 stars", rep("x", 5000) + " SCORE: 5", "SCORE: 1\n" + "n".repeat(4000), "text SCORE: 2 more\n" + "k".repeat(100), 4, null, undefined, { score: 3 }, "SCORE:\t5", "Score: 5.5", "1/5", "3 / 5 ok"];
  for (const text of judged) s.push(call("parse", text));
  const found = ["No problems.", "no problems", "  No real problems!  ", "No real problems", "Problems: x", "", "   ", "No problems. But the loop is wrong.", null, undefined, 3, "- no problems -", "*No problems*", "no problem"];
  for (const text of found) s.push(call("found", text));
  s.push(call("revisePrompt", ["one", "two"]), call("revisePrompt", []), call("revisePrompt", [rep("c", 4000), "x"]));
  const bash = (input, extra = {}) => ({ name: "bash", input, output: "out", status: "Done", started: 10, ...extra });
  const runs = [undefined, {}, { steps: [] }, { steps: [bash("npm test")] }, { steps: [bash("npm test"), bash("ls -la"), bash("cargo clippy --all-targets")] }, { steps: [bash("echo hi"), { name: "read", input: "npm test" }] },
    { steps: [bash("npm test", { agentId: "w1" }), bash("pytest -x", { started: 3 })] }, { steps: [bash("make", { status: "Failed", output: rep("o", 6000) })] }, { steps: [bash({ command: "yarn build" })] }, { steps: [bash("ls", { label: "run the tests" })] },
    { steps: [{ name: "Shell", input: "tsc --noEmit", output: 4 }] }, { steps: [{ name: "terminal", input: null, label: "typecheck", output: "e" }] }, { steps: [bash(rep("npm test ", 100), { output: undefined, status: "Stopped" })] }, { steps: [bash("go vet ./..."), bash("go test ./...")] },
    { steps: [bash("xcodebuild -scheme A"), bash("swift test"), bash("dotnet build")] }, { steps: [bash("echo 'mypy x'", { status: undefined })] }];
  for (const run of runs) for (const since of run?.steps?.length > 2 ? [undefined, 0, 5, 11] : [undefined, 5]) s.push(call("check", run, since));
  s.push(call("check", { steps: [bash("npm test", { started: undefined })] }, 1), call("check", { steps: [bash("npm test", { started: undefined })] }, 0));
  const pools = [undefined, [], [{ tier: "fast" }, { roles: ["frontier", "reviewer"] }, { tier: "fast" }], [{ provider: "x" }]];
  for (const level of ["lite", "balanced", "ultra", "max", undefined]) for (const pool of pools) s.push(call("guidance", level, pool));
  const worker = (model, effort) => ({ model, ...(effort && { reasoningEffort: effort }), provider: "p" });
  const records = [
    { level: "balanced", pattern: "single", parent: worker("m1") }, { level: "ultra", pattern: "cascade", parent: worker("m1", "high"), workers: [worker("m2"), worker("m3"), worker("m2")], reason: "needs-frontier", rule: "r1", policyVersion: "v1" },
    { level: "lite", pattern: "critique", parent: worker("m1"), workers: Array.from({ length: 8 }, (_, i) => worker("w" + i)), limit: "depth", wanted: "critique", job: "j", depth: 2, dispatch: "task", fallback: "no-decision-model" },
    { level: "lite", pattern: "single", parent: worker("m"), depth: 0, boundary: "new", keptPlan: "short-follow-up", kept: { gain: 0.01, cost: 0.02, tokens: 10 }, switch: { gain: 1, cost: 0.5, tokens: 5, to: "frontier" }, healthSkipped: [{ model: "a", why: "held" }], healthFallback: 1, domain: "general" },
    { level: "lite", pattern: "single", parent: worker("m"), depth: 1.5, healthSkipped: [], healthFallback: 0, domain: "frontend", decision: { latencyMs: 10, model: "d" }, savedTokens: 0, savedUsd: -0.2, orchestration: { source: "rule", ruleIds: ["a"] } },
    { level: "ultra", pattern: "cascade", parent: worker("m"), savedUsd: null, savedTokens: NaN, reason: "", rule: "", limit: "", job: "", fallback: "", workers: [] }, { level: "x" }, { level: "balanced", pattern: "single", parent: worker("m"), depth: 8, savedUsd: 0 },
  ];
  for (const record of records) s.push(call("trace", record), call("counters", record));
  s.push(call("counters", undefined), call("counters", null), call("counters", { keptPlan: "decision-timeout", healthSkipped: [1, 2, 3], healthFallback: 2 }), call("counters", { keptPlan: "other" }));
  const traces = [undefined, null, {}, { level: "ultra", pattern: "cascade", parent: worker("sonnet"), workers: [worker("opus", "high")], savedUsd: 0.0432 }, { level: "lite", pattern: "critique", parent: worker("a", "low"), workers: [worker("a", "low"), worker("b")], savedUsd: 0.004 },
    { level: "balanced", pattern: "single", parent: worker("a"), fallback: "decision-unavailable", limit: "depth", savedUsd: -0.5 }, { pattern: "weird", savedUsd: 0 }, { level: "lite", parent: null, workers: [null], savedUsd: -0.0032 }, { level: "lite", savedUsd: "1" }, { level: "ultra", savedUsd: 12.345 }];
  for (const trace of traces) s.push(call("label", trace));
  const row = (model, input, output, more = {}) => ({ model, input, output, cacheRead: 0, cacheWrite: 0, cost: (input + output) / 1e6, ...more });
  const requests = [row("claude-sonnet-5", 1000, 200), row("claude-sonnet-5", 500, 50, { agent: "w" }), row("claude-opus-5", 100, 10, { agent: "w" })];
  const savings = [
    [requests, { model: "claude-opus-5" }], [requests, { model: "unknown-frontier" }], [requests, null], [requests, {}], [undefined, { model: "claude-opus-5" }], [[], { model: "claude-opus-5" }], [[null, ...requests], { model: "claude-opus-5" }],
    [[row("claude-opus-5", 1000, 100)], { model: "claude-opus-5" }], [[{ model: "claude-sonnet-5", input: 1000, output: 100 }], { model: "claude-opus-5" }], [[row("claude-sonnet-5", 1000, 100, { cacheRead: 5000, cacheWrite: 300 })], { model: "claude-opus-5" }],
    [[row("claude-sonnet-5", 1000, 100, { cost: NaN })], { model: "claude-opus-5" }], [[row("x-unpriced", 1, 1, { cost: 0.001 })], { model: "claude-opus-5" }], [requests, { model: "claude-opus-5" }, { decisionCost: 0.002 }], [requests, { model: "claude-opus-5" }, { decisionCost: null }],
    [requests, { model: "claude-opus-5" }, {}], [[row("gpt-5.2", 100000, 20000, { cost: 0.4 })], { model: "claude-opus-5" }, { decisionCost: 0 }], [[row("claude-sonnet-5", 123456, 7890, { cost: 0.1234567891234 })], { model: "claude-opus-5" }, { decisionCost: 0.00000000049 }],
  ];
  for (const [r, f, o] of savings) s.push(call("saving", r, f, o));
  return play(s, table);
}
