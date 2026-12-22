// Cases for link/activityModel.mjs: step kinds, inputs, headlines, groups and the feed's summary of a run.
import { classifyStep, clipLines, commandShown, formatFeedWork, formatLookupLine, formatWorkingDuration, groupForOpenMode, isBridgeWrapperTool, isCodingKind, isLookupStep, isLookupTool, isStepCoveredByRail, lookupSteps, parseStepInput, partitionForFoldMode, stepHeadline, summarizeSteps, summarizeToolNames, toolKind, uniqueKinds, visibleSteps } from "../../../../../desktop/desktop/link/activityModel.mjs";
import { literals, one, over, sample, variants } from "./common.mjs";

const json = (value) => JSON.stringify(value);

// A step is kept by its id in what the lists give back: the Rust side writes its own field order.
const ids = (list) => list.map((step) => step.id);
const visible = (steps) => ids(visibleSteps(steps));
const openGroups = (steps) => groupForOpenMode(steps).map((g) => ({ id: g.id, primaryKind: g.primaryKind, steps: ids(g.steps), running: g.running, failedCount: g.failedCount, label: g.label }));
const foldBlocks = (steps) =>
  partitionForFoldMode(steps).map((b) =>
    b.kind === "group" ? { kind: b.kind, id: b.id, steps: ids(b.steps), kinds: b.kinds, label: b.label, running: b.running, failedCount: b.failedCount } : { kind: b.kind, id: b.id, step: b.step.id, parsed: b.parsed });
const lookupIds = (steps) => ids(lookupSteps(steps));

export function cases() {
  const out = [];
  const names = ["bash", "Bash", "powershell", "view", "read", "create", "write", "edit", "apply_patch", "str_replace", "multi_edit", "multiedit", "notebook_edit", "grep", "glob", "ls", "web_search", "websearch", "web_fetch", "webfetch", "browser_navigate", "browser_click", "ask_user", "ask", "task", "sql", "todowrite", "update_plan", "skill", "render_card", "today_weather", "report_intent", "think", "tool_search", "tool_get", "toolsearch", "tool_call", "Tool_Call", " tool_search ", "ask_teammate", "task_create", "node_read_file", "node_exec", "mcp_x", "", "  ", "read_bash", "insert", "fetch", "search"];
  out.push(...over("is_lookup_tool", [...names.map((n) => [n]), [null], [5]], isLookupTool), ...over("is_bridge_wrapper_tool", [...names.map((n) => [n]), [null]], isBridgeWrapperTool), ...over("tool_kind", [...names.map((n) => [n]), [null], [5]], toolKind));
  out.push(...over("is_coding_kind", ["command", "edit", "write", "read", "", "tool"].map((k) => [k]), isCodingKind), ...over("command_shown", ["ls", "cd /tmp && ls", "cd /tmp; ls", "cd /tmp", "cd /tmp ||ls", 'cd "a b" && cd \'c d\' && make', "  cd x && ", "cd x &&", "cd x && cd y", "cdx && y", "echo cd x && y", "\ncd x &&\nls", "cd a&&b", "cd a;;b", "cd 'unclosed && ls", "", "   "].map((c) => [c]), commandShown));
  out.push(...over("format_lookup_line", [[0], [-1], [1], [2], [10], [1, { running: true }], [3, { running: true }], [0, { running: true }]].map(([c, o]) => [c, !!o?.running]), (c, running) => formatLookupLine(c, { running })));
  out.push(...over("format_working_duration", [0, -5, 999, 1000, 59999, 60000, 61000, 3599000, 3600000, 3661000, 86400000, 360000000, 1.5, 59000.9].map((n) => [n]), formatWorkingDuration));
  out.push(...over("clip_lines", [["", 4, false], ["  \n ", 4, false], ["a", 4, false], ["a\nb\nc\nd", 4, false], ["a\nb\nc\nd\ne", 4, false], ["a\nb\nc\nd\ne", 4, true], ["a\r\nb\r\nc\r\nd\r\ne\r\nf", 2, false], ["a\r\nb\r\nc\r\nd\r\ne\r\nf", 2, true], ["\n\nx\n\ny\n\n", 4, false], ["x\n\n\n\ny", 3, true], ["one\ntwo", 1, false], ["one\ntwo", 1, true]], clipLines));

  const inputs = [
    undefined, "", "  ", "ls -la", "  npm test  ", "src/a.js", "C:\\dir\\file.txt", "file.TXT", "plain words", "two\nlines", "{bad", "[1,2]", "[]",
    json({ command: "npm test", description: "Run the tests" }), json({ cmd: "x".repeat(200) }), json({ script: "cd /a && make\nsecond" }), json({ command: "  ", cmd: "real" }), json({ command: 5 }), json({ description: " d ", intent: "i" }), json({ intent: "only intent" }),
    json({ path: "/a/b/c.js" }), json({ file_path: "src/x.ts" }), json({ filePath: "C:\\x\\y.txt" }), json({ file: "f.txt" }), json({ target_file: "t/u.py" }), json({ path: "/trailing/" }), json({ path: "" , file: "second" }), json({ path: "a\\b/c.d" }),
    json({ pattern: "TODO" }), json({ query: "q".repeat(100) }), json({ q: "short" }), json({ url: "https://www.example.com/a?b=c" }), json({ uri: "http://localhost:3000/x" }), json({ url: "not a url" }), json({ url: "https://user:pw@sub.example.org:8080/p" }), json({ url: "" }), json({ url: "mailto:a@b.c" }), json({ url: "https://WWW.Example.COM" }), json({ url: "https://www.xn--bcher-kva.example/" }),
    json({ path: "/a.js", old_str: "a\nb\nc", new_str: "a\nB\nc" }), json({ old_string: "x", new_string: "y" }), json({ old_str: "", new_str: "new" }), json({ old_str: "gone", new_str: "" }), json({ old_str: "a\nb", new_str: "a\nb" }), json({ old_str: 5, new_str: "y" }), json({ old_str: "x" }),
    json({ old_str: Array.from({ length: 120 }, (_, i) => "line " + i).join("\n"), new_str: Array.from({ length: 120 }, (_, i) => "line " + (i === 60 ? "X" : i)).join("\n") }),
    json({ old_str: Array.from({ length: 50 }, (_, i) => "o" + i).join("\n"), new_str: Array.from({ length: 50 }, (_, i) => "n" + i).join("\n") }),
    json({ path: "/new.txt", file_text: "hello\nworld" }), json({ content: "c1\nc2\n" }), json({ file_text: "" }), json({ file_text: Array.from({ length: 100 }, (_, i) => "w" + i).join("\n") }), json({ content: "x\r\ny" }),
    json({ patch: "--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n" }), json({ diff: "*** Begin Patch\n*** Update File: src/z.js\n@@\n-old\n+new\n*** End Patch" }), json({ patch: "*** Add File: n.txt\n+hi\n+there" }), json({ patch: "no diff here" }), json({ patch: "" , content: "c" }),
    "*** Update File: a/b.js\n@@\n-x\n+y", "*** Add File: q.txt\n+one\n+two", "@@ -1 +1 @@\n-a\n+b", "text\n@@ -1 +1 @@\n-a\n+b", "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-1\n+2", "head\n+++ b/file.c\nbody", "*** Update File: ", "@@ only",
    json({ command: "cd /w && ls" }), json({ command: "\n\nfirst real line\nsecond" }), json({ command: "a".repeat(88) }), json({ command: "a".repeat(89) }), json({ command: "é".repeat(100) }),
  ];
  const stepNames = ["bash", "view", "read", "edit", "create", "grep", "web_search", "web_fetch", "task", "update_plan", "render_card", "unknown_tool", "ask_user", "tool_search", "tool_get", "tool_call", "report_intent", "apply_patch", "skill", "today_x"];
  const makeStep = (name, input, more = {}) => ({ id: "s-" + name, name, input, status: "Done", ...more });
  const steps = [];
  for (const n of ["bash", "view", "edit", "create", "grep", "web_search", "web_fetch", "unknown_tool", "apply_patch"]) for (const i of inputs) steps.push(makeStep(n, i));
  const parsedSteps = sample(steps, 190, 11);
  out.push(...over("parse_step_input", parsedSteps.map((s) => [s]), parseStepInput));
  out.push(...over("step_headline", sample(steps, 170, 12).map((s) => [s]), (s) => stepHeadline(s)));
  const labels = [undefined, "", "A label", "bash", "label x", " "];
  const states = ["Done", "Running", "Failed", undefined, "Weird"];
  const small = [];
  for (const n of stepNames) for (const label of labels) for (const status of states) small.push({ id: "i", name: n, label, status });
  out.push(...over("step_headline", sample(small, 140, 13).map((s) => [s]), (s) => stepHeadline(s)), ...over("classify_step", [...small.slice(0, 0), ...sample(small, 90, 14), { source: "mcp", name: "x" }, { source: "", name: "bash" }, { name: "tool_call", status: "Failed" }, { name: "report_intent", status: "Failed" }, { name: "think" }, {}, { name: null }].map((s) => [s]), classifyStep));
  const lookups = [{ name: "tool_search", input: json({ query: "git tools" }), status: "Running" }, { name: "tool_search", input: json({ family: " files " }) }, { name: "tool_search", input: json({ query: "q".repeat(80) }) }, { name: "tool_search", input: "{bad" }, { name: "tool_search" }, { name: "tool_get", input: json({ name: "bash" }), status: "Running" }, { name: "tool_get", input: json({ name: " " }) }, { name: "tool_get", input: json({ name: "n".repeat(70) }) }, { name: "toolsearch", input: json({ query: "x" }) }, { name: "Tool_Get" }, { name: "tool_search", source: "mcp" }, { name: " tool_get " }, { name: "tool_search", input: json({ query: 5, family: "fam" }) }, { name: "tool_search", input: "[1]" }];
  out.push(...over("step_headline", lookups.map((s) => [s]), (s) => stepHeadline(s)), ...over("is_lookup_step", [...lookups, null, {}].map((s) => [s]), isLookupStep), ...over("lookup_steps", [[lookups.map((s, i) => ({ ...s, id: "l" + i }))], [[]], [null], [[null, ...lookups.slice(0, 3).map((s, i) => ({ ...s, id: "l" + i }))]]], lookupIds));
  // label and name edge cases of headlines: a label equal to the name is no label
  for (const n of ["edit", "create", "view", "grep", "web_search", "web_fetch"]) for (const s of [{ name: n, label: n }, { name: n, label: "Custom", status: "Running" }, { name: n, status: "Running" }, { name: n }, { name: n, source: "mcp", label: "L" }]) out.push(one("step_headline", [s], (x) => stepHeadline(x)));
  out.push(...over("step_headline", [[{ name: "mystery", source: "srv" }], [{ name: "mystery" }], [{ source: "s" }], [{}], [{ name: "", label: "L" }], [{ name: "mystery", label: "mystery" }]], (s) => stepHeadline(s)));

  // lists of steps
  const mixed = [
    { id: "1", name: "view", status: "Done" }, { id: "2", name: "view", status: "Done" }, { id: "3", name: "bash", status: "Failed", input: "ls" }, { id: "4", name: "report_intent" }, { id: "5", name: "edit", input: json({ path: "/a.js", old_str: "a", new_str: "b" }) }, { id: "6", name: "grep", status: "Running" },
    { id: "7", name: "web_search", input: json({ query: "weather" }) }, { id: "8", name: "web_fetch" }, { id: "9", name: "mcp", source: "srv" }, { id: "10", name: "create", input: json({ path: "/n.txt", file_text: "x" }) }, { id: "11", name: "tool_call" }, { id: "12", name: "think", status: "Failed" }, { id: "13", name: "task" }, { id: "14", name: "update_plan" }, { id: "15", name: "skill" }, { id: "16", name: "render_card" }, { id: "17", name: "today_a" }, { id: "18", name: "ask_user" }, { id: "19", name: "bash", input: "cd /w && npm test" },
  ];
  const lists = [[], mixed, mixed.slice(0, 2), mixed.slice(2, 3), mixed.slice(3, 4), mixed.slice(4, 7), mixed.slice(5, 9), mixed.slice(9, 19), mixed.slice(0, 1), [...mixed.slice(0, 2), mixed[5], mixed[5]], [mixed[0], mixed[5], mixed[6], mixed[7], mixed[8]], [null, ...mixed.slice(0, 3)], null, { not: "list" }, mixed.filter((s) => s.id !== "4"), mixed.map((s) => ({ ...s, status: "Running" })), mixed.slice(12, 19)];
  for (const l of lists) {
    out.push(one("visible_steps", [l], visible), one("summarize_steps", [l, false], (s, r) => summarizeSteps(s, { running: r })), one("summarize_steps", [l, true], (s, r) => summarizeSteps(s, { running: r })), one("group_for_open_mode", [l], openGroups), one("partition_for_fold_mode", [l], foldBlocks), one("unique_kinds", [l, null, 4], (s, u, m) => uniqueKinds(s, u ?? undefined, m)), one("unique_kinds", [l, ["bash", "view"], 2], uniqueKinds));
  }
  const toolLists = [[], ["bash"], ["bash", "bash", "view"], ["bash", "view", "edit", "grep", "web_search", "task"], ["report_intent", "think"], ["unknown", "mcp_x"], [null, 5, "bash"], ["update_plan", "update_plan"], ["bash", "view", "edit", "create", "grep", "web_search", "web_fetch", "ask_user"], null];
  out.push(...over("summarize_tool_names", toolLists.map((t) => [t]), summarizeToolNames), ...over("unique_kinds", toolLists.flatMap((t) => [[[], t, 4], [[], t, 2], [null, t, 1]]), uniqueKinds));

  // rail coverage
  const teamwork = (entries) => entries;
  const asks = (message, extra = {}) => ({ name: "ask_teammate", id: "a1", input: json({ message, teammate: "@Bob", ...extra }), status: "Done" });
  const runsCover = [
    { teamwork: [{ toolCallId: "a1" }], steps: [asks("hi")] }, { teamwork: [{ toolCallId: "zz" }], steps: [asks("hi")] }, { teamwork: [{ message: "hi" }], steps: [asks("hi", { teammate: "" })] }, { teamwork: [{ message: "hi" }], steps: [asks("hi"), { ...asks("hi"), id: "a2" }] },
    { teamwork: [{ message: "hi", botId: "bob", remote: { hostId: "h1", botName: "Bob" } }], steps: [asks("hi", { host: "h1", teammate: "bob" })] }, { teamwork: [{ message: "hi", botId: "carl", remote: { hostId: "h1" } }], steps: [asks("hi", { host: "h1", teammate: "bob" })] },
    { teamwork: [{ message: "hi", expecting: "yes" }], steps: [asks("hi", { expecting: "yes" })] }, { teamwork: [{ message: "hi", expecting: "no" }], steps: [asks("hi", { expecting: "yes" })] }, { teamwork: [{ message: "hi", reply: "r" }], steps: [{ ...asks("hi"), output: json({ reply: "other" }) }] },
    { teamwork: [{ message: "hi", reply: "r" }], steps: [{ ...asks("hi"), output: json({ reply: "r" }) }] }, { teamwork: [{ message: "hi" }, { message: "hi" }], steps: [asks("hi")] }, { teamwork: [{ message: "hi" }], steps: "x" }, { teamwork: [null, 5, { message: "hi" }], steps: [asks("hi")] },
    { taskHandoffs: [{ toolCallId: "t1" }], steps: [{ id: "t1", name: "task_create" }] }, { taskHandoffs: [{ toolCallId: "t2" }], steps: [{ id: "t1", name: "task_create" }] }, { taskHandoffs: [{ taskId: "T9" }], steps: [{ id: "t1", name: "task_create", output: json({ id: "T9" }) }] }, { taskHandoffs: [{ id: "T9" }], steps: [{ id: "t1", name: "task_create", output: json({ id: "T8" }) }] }, { taskHandoffs: [{ taskId: "T9" }], steps: [{ id: "t1", name: "task_create", output: "[" }] },
    { teamwork: [], taskHandoffs: [], steps: [asks("hi")] }, { steps: [] },
  ];
  for (const run of runsCover) for (const step of run.steps === "x" ? [asks("hi")] : run.steps.slice(0, 2)) out.push(one("is_step_covered_by_rail", [step, run], isStepCoveredByRail));
  const base = { teamwork: [{ toolCallId: "a1" }], taskHandoffs: [{ toolCallId: "t1" }] };
  for (const [step, run] of [[{ name: "ask_teammate", id: "a1", status: "Failed" }, base], [{ name: "ask_teammate", id: "a1", source: "x" }, base], [{ name: "", id: "a1" }, base], [{ name: "task_create", id: "t1" }, base], [{ name: "node_read_file", id: "a1" }, base], [{ name: "NODE_EXEC", id: "a1" }, base], [{ name: " ask_teammate ", id: "a1" }, base], [{ name: "bash", id: "a1" }, base], [null, base], [{ name: "task_create" }, null], [{ name: "ask_teammate", id: "a1" }, { teamwork: [] }]]) out.push(one("is_step_covered_by_rail", [step, run], isStepCoveredByRail));
  for (const n of ["ask_teammate", "list_node_files", "node_read_file", "node_write_file", "node_mkdir", "node_move_file", "node_delete_file", "node_stat_file", "node_search_files", "node_exec", "node_which", "node_screen_info", "node_screen_capture", "node_screen_input", "node_other", "task_create", "task_creates"]) out.push(one("is_step_covered_by_rail", [{ name: n, id: "a1" }, base], isStepCoveredByRail));

  // the feed
  const runsFeed = [
    {}, { steps: [] }, { steps: mixed }, { steps: mixed, status: "Working" }, { steps: mixed.slice(0, 3), summary: "Given summary" }, { steps: mixed.slice(0, 3), summary: "" }, { steps: mixed, stepKinds: ["a", "b", "c", "d", "e"] }, { steps: mixed, stepKinds: [] }, { steps: mixed, stepCount: 3, failedCount: 2 }, { steps: mixed, stepCount: "3", failedCount: "x" },
    { usedTools: ["bash", "view", "report_intent"] }, { usedTools: ["bash"], summary: "S" }, { usedTools: [], status: "Working" }, { usedTools: ["bash", "bash"], stepKinds: ["tool"] }, { usedTools: [null, 0, "grep"] }, { usedTools: "bash" }, { steps: [], usedTools: ["bash"] }, { steps: mixed.slice(0, 1), usedTools: ["bash", "view"] },
    { steps: [{ id: "x", name: "ask_teammate", status: "Done" }], teamwork: [{ toolCallId: "x" }] }, { steps: [{ id: "x", name: "ask_teammate" }, { id: "y", name: "bash" }], teamwork: [{ toolCallId: "x" }] }, { steps: [{ name: "report_intent" }] }, { steps: [{ name: "bash", status: "Failed" }, { name: "bash", status: "Failed" }] }, { stepCount: 0, failedCount: 0, steps: mixed }, { stepCount: -1.5 }, { failedCount: 3, usedTools: ["bash"] }, null, 5, { steps: "x" },
  ];
  out.push(...over("format_feed_work", runsFeed.map((r) => [r]), formatFeedWork));
  return out;
}
