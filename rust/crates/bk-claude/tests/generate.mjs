// Writes tests/golden/*.json from the real JavaScript:  node tests/generate.mjs [tools] [frames] [run] [relay]
// Every file is a list of cases { call, in: [arguments], out | throws }: what the JavaScript answers to the
// arguments, or what it throws. `tests/golden.rs` replays them against the Rust port. A body that holds
// bytes that aren't text is written as { "$b64": "..." }, and a function that gave a Buffer back answers the same way.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assemble,
  cliArgs,
  collectToolReferenceResults,
  extraBody,
  frames,
  listedTools,
  outline,
  runEnvironment,
  serverToolsOf,
  sessionIdFor,
  startedUp,
  thinkingLevel,
  toolNames,
  toolSchema,
} from "../../../../desktop/desktop/harness/claude.mjs";
import {
  breakpoints,
  dropMessageBreakpoints,
  pinMessageBreakpoint,
  QueriedTurnMismatch,
  restoreQueriedTurn,
  restoreToolReferences,
  stableRequestContext,
  transformMessagesBody,
  upgradeCacheTtl,
} from "../../../../desktop/desktop/harness/claude-relay.mjs";
import { extractToolReferences, isAnthropicToolSearch, isSearchToolName, isServerTool, unwrapBotkinsToolName } from "../../../../desktop/desktop/harness/claude-defer.mjs";
import { requestToolSchema } from "../../../../desktop/desktop/tool-schema-size.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const wanted = process.argv.slice(2);
mkdirSync(join(here, "golden"), { recursive: true });

// ---- the harness ----------------------------------------------------------------------------------------------

/** A value as the test file keeps it: only what JSON can hold. */
const jsonable = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, (_, v) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v))));
const bytes = (value) => (Buffer.isBuffer(value) ? { $b64: value.toString("base64") } : value);
const unbytes = (value) => (value && typeof value === "object" && typeof value.$b64 === "string" ? Buffer.from(value.$b64, "base64") : value);

/** One of every this many random cases is kept in the repository's files; FULL_DIR keeps all. */
const KEEP_ONE_IN = Number(process.env.KEEP_ONE_IN ?? 1e9);
let fuzzCount = 0;
let fuzzing = false;
/** Cases that are always kept in the repository's files (each is the only one of its kind). */
let always = false;
/** Of the other cases, how many of each call and kind of answer are kept, spread over all of them. */
const KEEP_EACH = Number(process.env.KEEP_EACH ?? 20);
const BODY_CALLS = new Set(["stableRequestContext", "pinMessageBreakpoint", "dropMessageBreakpoints", "restoreQueriedTurn", "restoreToolReferences", "upgradeCacheTtl", "transformMessagesBody"]);
const cases = [];
const seen = new Set();
/** Runs `fn` on the arguments and records what it gives or throws. A body given back as it came is written as "$same". */
function record(call, args, fn) {
  const entry = { call, in: jsonable(args) };
  if (fuzzing) entry.fuzz = ++fuzzCount;
  if (always) entry.keep = true;
  const key = call + JSON.stringify(entry.in);
  if (seen.has(key)) return;
  seen.add(key);
  try {
    const out = fn(...args.map(unbytes));
    if (out !== undefined) entry.out = typeof out === "string" && out === args[0] && BODY_CALLS.has(call) ? "$same" : jsonable(bytes(out));
  } catch (error) {
    entry.throws = error instanceof QueriedTurnMismatch ? "QueriedTurnMismatch" : error?.status !== undefined ? { status: error.status, type: error.type, message: error.message } : String(error?.message ?? error);
  }
  cases.push(entry);
}
/**
 * Writes a group. The full file (FULL_DIR, for hunting a difference) keeps every body and answer whole; the one
 * that is kept in the repository holds each long body once, in a table, and a long answer as the start of its SHA-256.
 */
function flush(group) {
  const full = process.env.FULL_DIR;
  if (full) {
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, group + ".json"), JSON.stringify({ bodies: [], cases: cases.map(({ fuzz: _f, keep: _k, ...entry }) => entry) }));
  }
  const bodies = [];
  const table = new Map();
  // What stays in the repository: the cases marked `always`, an even spread of the others (KEEP_EACH of each call and kind of answer)
  // and one in KEEP_ONE_IN of the random ones.
  const groups = new Map();
  for (const entry of cases) {
    if (entry.keep || entry.fuzz) continue;
    const kind = entry.call + (entry.throws ? "!" : entry.out === "$same" ? "=" : "~");
    groups.set(kind, [...(groups.get(kind) ?? []), entry]);
  }
  const chosen = new Set(cases.filter((entry) => entry.keep || (entry.fuzz && entry.fuzz % KEEP_ONE_IN === 0)));
  for (const list of groups.values()) {
    const take = Math.min(list.length, list[0].call === "frames" ? KEEP_EACH * 2 : KEEP_EACH);
    for (let k = 0; k < take; k++) chosen.add(list[Math.floor((k * list.length) / take)]);
  }
  const shrunk = cases.filter((entry) => chosen.has(entry)).map(({ fuzz: _f, keep: _k, ...entry }) => {
    const first = entry.in[0];
    if (typeof first === "string" && first.length > 300) {
      if (!table.has(first)) table.set(first, bodies.push(first) - 1);
      entry = { ...entry, in: [{ $body: table.get(first) }, ...entry.in.slice(1)] };
    }
    if (typeof entry.out === "string" && entry.out !== "$same" && entry.out.length > 300) entry = { ...entry, out: { $sha256: createHash("sha256").update(entry.out).digest("hex").slice(0, 16) } };
    return entry;
  });
  const text = JSON.stringify({ bodies, cases: shrunk });
  writeFileSync(join(here, "golden", group + ".json"), text);
  console.log(group + ": " + shrunk.length + " of " + cases.length + " cases, " + text.length + " bytes");
  cases.length = 0;
  seen.clear();
}

// ---- tools -------------------------------------------------------------------------------------------------------

function tools() {
  const long = "a_tool_with_a_name_that_is_far_longer_than_the_fifty_characters_allowed";
  const longer = long + "_and_one_more_beyond_it";
  const schema = { type: "object", properties: { q: { type: "string" } } };
  const lists = [
    undefined,
    null,
    "tools",
    [],
    [{ name: "lookup" }, { name: long }],
    [{ name: "lookup" }, { name: "lookup" }],
    [{ name: "mcp__botkins__read" }, { name: "write" }],
    [{ name: "mcp__botkins__read" }, { name: "read" }],
    [{ name: "mcp__botkins__read" }, { name: "mcp__botkins__mcp__botkins__x" }],
    [{ name: "mcp__botkins__" + long }, { name: "other" }],
    [{ name: "a".repeat(50) }, { name: "b".repeat(51) }, { name: "c".repeat(49) }],
    [{ name: long }, { name: longer }],
    [{ name: "é".repeat(60) }, { name: "x" + "😀".repeat(30) }],
    [{ name: "" }, { name: 3 }, null, "x", { name: "ok" }, {}],
    [{ name: "mcp__botkins__a" }, { name: "a" }, { name: "mcp__botkins__b" }],
    [{ name: "x".repeat(41) + "_" + "0".repeat(8) }, { name: "x".repeat(41) + "_" + "0".repeat(8) + "y" }],
  ];
  const probes = ["lookup", "read", "write", "x", "mcp__botkins__lookup", "mcp__botkins__read", "mcp__botkins__mcp__botkins__read", "mcp__botkins__mcp__botkins__mcp__botkins__read", "plain", "gone", "", "mcp__botkins__", long, longer, "mcp__botkins__" + long, "a", "b", "mcp__botkins__a", "mcp__botkins__b", "x" + "😀".repeat(30), "é".repeat(60), "a".repeat(50), "b".repeat(51)];
  for (const list of lists) {
    const names = (() => { try { return toolNames(list); } catch { return null; } })();
    const extra = names && Array.isArray(list) ? list.map((tool) => tool?.name).filter((name) => typeof name === "string") : [];
    const all = [...new Set([...probes, ...extra, ...(names ? extra.map((name) => names.native(name)) : []), ...(names ? extra.map((name) => names.native(name).slice("mcp__botkins__".length)) : [])])];
    record("toolNames", [list, all], (list, all) => {
      const names = toolNames(list);
      return { native: all.map((n) => names.native(n)), original: all.map((n) => names.original(n)), called: all.map((n) => names.called(n)), of: all.map((n) => names.of(n)) };
    });
  }
  for (const value of [undefined, null, {}, [], "x", 3, { type: "object" }, schema, { oneOf: [{ required: ["a"] }], type: "object", properties: { a: { type: "string" } } }, { anyOf: [{ type: "object" }] }, { allOf: [] }, { oneOf: [], type: "string" }, { type: "object", properties: null }, { type: "object", properties: "p" }, { type: "object", properties: [] }, { type: "string" }, { type: "array", items: {} }, { properties: { a: {} } }, { type: "object", properties: { a: { oneOf: [{ type: "string" }] } } }, { oneOf: 1, anyOf: 2, type: null }, { type: "object", required: ["a"], additionalProperties: false }, { $schema: "x", type: "object" }]) {
    record("toolSchema", [value], toolSchema);
  }
  const server = { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" };
  const schemaTool = { name: "lookup", description: "Looks up.", input_schema: schema };
  const toolLists = [
    undefined,
    [],
    [schemaTool, { name: "plain", input_schema: schema }, { name: "", input_schema: schema }, { description: "no name", input_schema: schema }, { name: "no-schema" }, { name: "bad-schema", input_schema: "object" }, null, { name: "arr", input_schema: [] }, { name: "num", input_schema: 3 }, { name: 5, input_schema: schema }],
    [server, schemaTool, { type: "web_search_20250305", name: "web_search", max_uses: 3 }, { name: "t", type: "custom", input_schema: schema }, { type: "", name: "empty", input_schema: schema }, { type: 5, name: "n" }],
    [{ name: "deferred", description: "d", input_schema: schema, defer_loading: true }, { name: "no", input_schema: schema, defer_loading: "true" }, { name: "ex", input_schema: schema, input_examples: [{ q: "a" }] }, { name: "ex0", input_schema: schema, input_examples: [] }, { name: "exs", input_schema: schema, input_examples: "x" }, { name: "d2", description: 3, input_schema: { oneOf: [{}] } }],
    [{ name: long, input_schema: { type: "object" } }, { name: "mcp__botkins__read", input_schema: schema }],
    [server, { type: "x", input_schema: schema }, { type: "y", name: "z", input_schema: null }, { name: "w", type: "custom", input_schema: {} }],
  ];
  for (const list of toolLists) {
    record("serverToolsOf", [list], serverToolsOf);
    record("listedTools", [list], (list) => listedTools(list).map(({ handler: _h, ...tool }) => tool));
  }
  for (const value of [server, { type: "x" }, { type: "", name: "q" }, { type: 5 }, { type: "t", input_schema: {} }, { type: "t", input_schema: null }, { type: "t", input_schema: 0 }, { type: "t", input_schema: "" }, { type: "t", input_schema: [] }, {}, null, undefined, "x", [], 5, true, { type: "tool_search_tool_regex_20251119" }, { type: "tool_search" }, { type: "tool_search_tool_" }]) {
    record("isServerTool", [value], isServerTool);
    record("isAnthropicToolSearch", [value], isAnthropicToolSearch);
  }
  for (const name of ["tool_search", "mcp__botkins__tool_search", "botkins-tool_search", "mcp__botkins__botkins-tool_search", "botkins-mcp__botkins__tool_search", "tool_search ", "Tool_search", "", undefined, null, 5, {}, ["tool_search"], "botkins-", "mcp__botkins__", "x"]) {
    record("isSearchToolName", [name], isSearchToolName);
    record("unwrapBotkinsToolName", [name], unwrapBotkinsToolName);
  }
  const refs = (value) => JSON.stringify(value);
  const refContents = [
    undefined, null, 5, "", "plain text", refs({ tool_references: ["a", "b", "a"] }), refs({ matches: ["a", { name: "b" }, { name: 5 }, 7, null, { x: 1 }, "  c  ", ""] }), refs({ tool_references: "a" }), refs({ tool_references: [], matches: ["a"] }), refs({ tool_references: ["  x  ", 5, null, "y"] }),
    "  " + refs({ tool_references: ["trim"] }) + "\n", "\u00a0" + refs({ tool_references: ["nbsp"] }), "\ufeff" + refs({ tool_references: ["bom"] }), "[" + refs({ tool_references: ["a"] }) + "]", "{not json", "{}", "{\"matches\":null}", "{\"tool_references\":null,\"matches\":[\"m\"]}",
    [{ type: "text", text: refs({ tool_references: ["a"] }) }, { type: "text", text: refs({ matches: ["b", "a"] }) }, { type: "image" }, { type: "text", text: 5 }, null, "str"],
    [{ type: "text", text: "{broken" }, { type: "text", text: refs({ tool_references: ["ok"] }) }],
    { type: "text", text: refs({ tool_references: ["a"] }) },
    [],
    [{ type: "tool_reference", tool_name: "a" }],
  ];
  for (const content of refContents) record("extractToolReferences", [content], extractToolReferences);

  const bodies = [
    undefined,
    null,
    {},
    { tools: [schemaTool] },
    { tools: [server, schemaTool, { type: "web_search_20250305", name: "ws" }, { name: "plain", input_schema: schema }, { name: "bad" }, { name: "x", input_schema: schema, defer_loading: true, input_examples: [{ a: 1 }] }] },
    { thinking: { type: "adaptive", display: "summarized", other: 1 }, output_config: { effort: "high", format: { type: "json_schema" }, x: 1 }, max_tokens: 64000, stop_sequences: ["END"], temperature: 0.2, top_p: 0.9, tools: [{ name: "lookup", description: "Looks something up. ".repeat(20), input_schema: { type: "object", properties: {} } }] },
    { thinking: { type: "enabled", budget_tokens: 2048 } },
    { thinking: { type: "enabled", budget_tokens: 2048.5 } },
    { thinking: { type: "enabled", budget_tokens: "2048" } },
    { thinking: { type: "enabled", budget_tokens: -1 } },
    { thinking: { type: "enabled", display: 5 } },
    { thinking: { type: "" } },
    { thinking: { type: 5 } },
    { thinking: "on", output_config: { effort: "turbo" }, max_tokens: 0, stop_sequences: [""] },
    { thinking: [], output_config: [], max_tokens: -5 },
    { output_config: { effort: "low" } },
    { output_config: { effort: "xhigh", format: { type: "json_schema", schema: { type: "object" } } } },
    { output_config: { format: "text" } },
    { output_config: { format: [] } },
    { output_config: { format: null, effort: "max" } },
    { output_config: {} },
    { max_tokens: 1 },
    { max_tokens: 1.5 },
    { max_tokens: 1e3 },
    { max_tokens: "10" },
    { max_tokens: 9007199254740993 },
    { stop_sequences: ["a", "b"] },
    { stop_sequences: ["a", ""] },
    { stop_sequences: ["a", 1] },
    { stop_sequences: [] },
    { stop_sequences: "a" },
    { tools: "none" },
    { tools: [{ name: long2(), description: "d", input_schema: schema }, { name: "mcp__botkins__read", input_schema: schema }, { name: "read", input_schema: schema }] },
  ];
  function long2() { return "a_tool_with_a_name_that_is_far_longer_than_the_fifty_characters_allowed"; }
  for (const body of bodies) {
    record("extraBody", [body], (body) => {
      const names = toolNames(body?.tools);
      return extraBody(body, listedTools(body?.tools, names));
    });
  }
  for (const effort of ["low", "medium", "high", "xhigh", "max", "turbo", "", "HIGH", undefined, null, 3, "high "]) record("thinkingLevel", [effort], thinkingLevel);
  for (const value of [undefined, null, {}, [], "x", { tools: [] }, [{ type: "function", name: "a" }], [{ name: "a", input_schema: { type: "object" } }, { name: "b", defer_loading: true, input_schema: {} }, "x", null, [], 5, { name: "c" }], [{ x: "é😀" }], [{ name: "d".repeat(100), description: "é".repeat(100), defer_loading: true }, { name: "e", input_schema: { properties: { z: { type: "string", description: "😀" } } } }]]) {
    record("requestToolSchema", [value], requestToolSchema);
  }
  flush("tools");
}

// ---- frames ------------------------------------------------------------------------------------------------------

function framesGroup() {
  const user = (content) => ({ role: "user", content });
  const assistant = (content) => ({ role: "assistant", content });
  const tr = (id, content, more = {}) => ({ type: "tool_result", tool_use_id: id, content, ...more });
  const search = (id) => ({ type: "tool_use", id, name: "tool_search", input: { query: "x" } });
  const refsText = (names) => JSON.stringify({ tool_references: names });
  const toolList = [{ name: "lookup" }, { name: "mcp__botkins__read" }, { name: "a_tool_with_a_name_that_is_far_longer_than_the_fifty_characters_allowed" }];
  const longName = toolList[2].name;
  const native = (name) => toolNames(toolList).native(name);
  const lists = [
    [user("hi")],
    [user("hi"), assistant("ok"), user("again")],
    [user([{ type: "text", text: "a" }, { type: "text", text: "b" }]), assistant("ok"), user("again")],
    [user("one"), user([tr("t1", "r")]), assistant("x"), assistant("y"), user("last")],
    [user("/weekly-report first"), assistant("/example"), user("Mention /weekly-report here"), assistant("/example"), user("/usr/bin/node --version"), assistant("/example"), user("/report.txt is a file"), assistant("/example"), user("/.config"), assistant("/example"), user([tr("t1", "/weekly-report")]), assistant("/example"), user("/weekly-report earlier"), user("ordinary follow-up"), assistant("/example"), user("context"), user("/notes:weekly_report\nlast")],
    [user("/a"), assistant("x"), user("/é accent"), assistant("x"), user("/_u"), assistant("x"), user("/a-b"), assistant("x"), user("/a:b c"), assistant("x"), user("/a\u00a0b"), assistant("x"), user("/a\tb"), assistant("x"), user("/a\u2028b"), assistant("x"), user("/a\n"), assistant("x"), user("/a\u3000")],
    [user("go"), assistant([{ type: "tool_use", id: "toolu_1", name: "lookup", input: { q: 1 } }]), user([tr("toolu_1", "found")])],
    [user("go"), assistant([{ type: "tool_use", id: "toolu_1", name: longName, input: {} }, { type: "tool_use", id: "toolu_2", name: "mcp__botkins__read", input: {} }, { type: "tool_use", id: "toolu_3", name: "gone" }, { type: "tool_use", id: "toolu_4", name: 5 }]), user([tr("toolu_1", "ok")])],
    [user([{ type: "text", text: "a", cache_control: { type: "ephemeral" } }, { type: "image", source: { type: "base64", data: "x" }, cache_control: null }, null, "str", 5])],
    [user("a"), assistant(""), assistant([]), null, user("b")],
    [user("a"), { role: "system", content: "s" }, { role: "tool", content: "x" }, { content: "no role" }, user("b")],
    [user(""), user([]), user("z")],
    [user("a"), assistant("b")],
    [],
    undefined,
    null,
    "text",
    { role: "user", content: "x" },
    [assistant("only")],
    [user("go"), assistant([search("s1")]), user([tr("s1", refsText(["lookup", "read", "ghost"]))])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "text", text: refsText(["lookup"]) }])])],
    [user("go"), assistant([search("s1")]), user([tr("s1", refsText(["lookup"]), { is_error: true })])],
    [user("go"), assistant([search("s1")]), user([tr("s1", "no refs here")])],
    [user("go"), assistant([{ type: "tool_use", id: "s1", name: "mcp__botkins__tool_search", input: {} }, { type: "tool_use", id: "s2", name: "botkins-tool_search", input: {} }]), user([tr("s1", refsText(["lookup"])), tr("s2", { x: 1 })])],
    [user("go"), assistant([search("s1")]), user([tr("s1", refsText(["lookup", "mcp__botkins__read", longName]))]), assistant("done"), user("next")],
    [user("go"), assistant([{ type: "tool_use", id: 5, name: "tool_search" }]), user([tr(5, refsText(["lookup"]))])],
    [user("go"), assistant("search later"), user([tr("s1", refsText(["lookup"]))])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "tool_reference", tool_name: "lookup" }, { type: "tool_reference", tool_name: native("mcp__botkins__read") }, { type: "tool_reference", tool_name: "mcp__botkins__" + longName.slice(0, 41) + "_x" }, { type: "text", text: "ignored", cache_control: { type: "ephemeral" } }, null, "s", { type: "tool_reference", tool_name: 5 }, { type: "tool_reference" }])])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "tool_reference", tool_name: "ghost" }, { type: "tool_reference", tool_name: "ghost2" }])])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "tool_reference", tool_name: 7 }, { type: "tool_reference" }, null])])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "tool_reference", tool_name: "lookup", cache_control: { type: "ephemeral" }, extra: 1 }])])],
    [user("go"), assistant([search("s1")]), user([tr("s1", [{ type: "tool_reference", tool_name: "mcp__botkins__lookup" }, { type: "tool_reference", tool_name: "mcp__botkins__read" }])]), user("hi")],
  ];
  const availableSets = [undefined, [], ["lookup"], ["lookup", "mcp__botkins__read", longName], ["read"]];
  for (const messages of lists) {
    for (const available of availableSets) {
      for (const allow of [true, false]) {
        // The unusual option combinations are only for the conversations that hold references.
        if (available !== undefined && !JSON.stringify(messages ?? null).includes("tool_")) continue;
        if (available === undefined && allow === false && !JSON.stringify(messages ?? null).includes("tool_reference")) continue;
        fuzzing = !(available === undefined && allow);
        record("frames", [messages, toolList, { availableTools: available ?? null, allowToolReferences: allow }], (messages, tools, options) => {
          const opts = { availableTools: options.availableTools ? new Set(options.availableTools) : null, allowToolReferences: options.allowToolReferences };
          return frames(messages, toolNames(tools), opts);
        });
      }
    }
  }
  fuzzing = false;
  for (const messages of lists.slice(0, 8)) {
    record("frames", [messages, [{ name: "lookup" }, { name: "lookup" }]], (messages, tools) => frames(messages, toolNames(tools)));
    record("frames", [messages, undefined], (messages) => frames(messages));
  }
  record("frames", [[user("x")], [{ name: "a" }, { name: "mcp__botkins__a" }, { name: "b" }]], (messages, tools) => frames(messages, toolNames(tools)));
  const turnLists = [
    undefined,
    [],
    "x",
    [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "tool_reference", tool_name: "x" }] }] } }],
    [{ type: "assistant", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "tool_reference", tool_name: "x" }] }] } }],
    [null, 5, { type: "user" }, { type: "user", message: null }, { type: "user", message: { content: "s" } }],
    [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "no" }, null, { type: "tool_reference", tool_name: "x" }] }, { type: "tool_result", tool_use_id: 5, content: [{ type: "tool_reference" }] }, { type: "tool_result", tool_use_id: "b", content: "s" }, null, { type: "text" }, { type: "tool_result", tool_use_id: "c", content: [{ type: "tool_reference", tool_name: "y" }, { type: "tool_reference", tool_name: "z" }] }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "tool_reference", tool_name: "later" }] }] } }],
  ];
  for (const turns of turnLists) record("collectToolReferenceResults", [turns], collectToolReferenceResults);
  flush("frames");
}

// ---- the command line, the environment, the replay ---------------------------------------------------------------

function thinkingKey(prefix, content) {
  const parts = [];
  for (const block of content) {
    if (block.type === "thinking") {
      if (!block.signature) return null;
      parts.push([block.signature, block.thinking ?? ""]);
    } else if (block.type === "redacted_thinking") {
      if (!block.data) return null;
      parts.push([block.data]);
    }
  }
  return parts.length ? createHash("sha256").update(prefix).update(JSON.stringify(parts)).digest("hex") : null;
}

function run() {
  const first = { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } };
  for (const [system, firstFrame] of [["system", first], ["system", structuredClone(first)], ["another system", first], ["system", { ...first, message: { ...first.message, content: [{ type: "text", text: "ho" }] } }], ["", undefined], ["", null], ["é😀\u2028", first], ["a\"b\\c\n", { x: 1e21, y: -0, z: 0.1 }], ["s", { b: 1, a: [1, 2, { "2": 1, "1": 2, c: 3 }] }]]) {
    record("sessionIdFor", [system, firstFrame], sessionIdFor);
  }
  for (const args of [
    { model: "claude-opus-5-5", systemFile: "/t/system.md", mcpFile: "/t/mcp.json", settingsFile: "/t/settings.json", sessionId: "sid" },
    { model: "m", systemFile: "s", mcpFile: "m", sessionId: "i" },
    { model: "m" },
    { model: "m", logFile: "/t/log.txt" },
    { model: "m", systemFile: "s", mcpFile: "m", sessionId: "i", settingsFile: "st", logFile: "lg" },
    { model: "m", settingsFile: "st" },
    { model: "m", systemFile: "", mcpFile: "m", sessionId: "i" },
    { model: "claude sonnet", systemFile: "/with space/s.md", mcpFile: "/é/m.json", sessionId: "x y" },
  ]) record("cliArgs", [args], cliArgs);
  const probe = "[fs.watch probe] verdict: ";
  for (const log of ["", "nothing", probe + "event", probe + "silent", probe + "silent\n(polling every 250ms)", probe + "silent\n(polling every 250 ms)", probe + "silent (polling every ms)", "(polling every 100ms)\n" + probe + "silent", "(polling every 100ms)\n" + probe + "silent\nlater (polling every 5ms)", probe + "other_1", probe + "", probe + "é", "x " + probe + "inotify\n" + probe + "silent", probe + "silent\n" + probe + "event (polling every 9ms)", probe.toUpperCase(), "\n".repeat(3) + probe + "poll\n"]) {
    record("startedUp", [log], startedUp);
  }
  for (const [env, tmp] of [
    [{ PATH: "/bin" }, undefined],
    [{ PATH: "/bin", CLAUDE_CODE_TETHER_LIVE: "1" }, undefined],
    [{ CLAUDE_CODE_EXTRA_BODY: "{}", CLAUDE_CODE_EFFORT_LEVEL: "high", CLAUDECODE: "1", CLAUDE_CODE_SSE_PORT: "9", KEEP: "1" }, "/t"],
    [{ CLAUDE_CODE_ENTRYPOINT: "sdk-cli", ENABLE_TOOL_SEARCH: "true", DISABLE_COMPACT: "0" }, ""],
    [{}, "/data/claude-tmp"],
    [{ TMPDIR: "/old", TMP: "/o", TEMP: "/o" }, "/data/claude-tmp"],
    [undefined, "/x"],
    [{ A: "1", B: "2" }, null],
  ]) {
    record("runEnvironment", [env, tmp], (env, tmp) => runEnvironment(env, tmp));
  }

  const system = "You are a bot.";
  const user = (text) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  const assistantOf = (content) => ({ type: "assistant", message: { role: "assistant", content } });
  const signed = [{ type: "thinking", thinking: "plan", signature: "sig-1" }, { type: "text", text: "ok" }];
  const redacted = [{ type: "redacted_thinking", data: "blob" }, { type: "text", text: "ok" }];
  const turnLists = [
    [],
    [user("hi")],
    [user("hi"), assistantOf([{ type: "text", text: "yes" }]), user("more")],
    [user("hi"), assistantOf(signed), user("more")],
    [user("hi"), assistantOf(redacted), user("more"), assistantOf(signed), user("last")],
    [user("é😀"), assistantOf([{ type: "thinking", signature: "s" }]), user("x"), assistantOf([{ type: "thinking", thinking: "t" }]), user("y"), assistantOf([{ type: "redacted_thinking" }])],
  ];
  const bases = [
    { system, model: "claude-opus-5-5", effort: "high", maxTokens: 64000, extra: { thinking: { type: "adaptive" } } },
    { system, model: "claude-opus-5-5", effort: "turbo", maxTokens: 1, extra: {} },
    { system: "", model: "m", effort: undefined, maxTokens: 0, extra: { b: 1, a: [1, { "2": 1, "1": 2 }] }, fastMode: true },
    { system: "s", model: "m", effort: "max", maxTokens: 8, extra: { tools: [{ name: "x", description: "é\u2028😀", input_schema: { type: "object", properties: {} } }] }, fastMode: 1 },
  ];
  for (const turns of turnLists) {
    for (const base of bases) {
      record("outline", [{ ...base, turns }, []], (input, models) => outline({ ...input, thinkingModels: new Map(models) }));
    }
    // A run that resolved the model of a signed turn replays the turn with that model.
    for (const base of bases.slice(0, 2)) {
      const plain = outline({ ...base, turns });
      const mark0 = createHash("sha256").update(JSON.stringify([base.system, base.model, ["low", "medium", "high", "xhigh", "max"].includes(base.effort) ? base.effort : null, base.maxTokens, base.extra, !!base.fastMode])).digest("hex");
      const entries = [];
      turns.forEach((frame, i) => {
        if (frame.type !== "assistant") return;
        const key = thinkingKey(i === 0 ? mark0 : plain.marks[i - 1], frame.message.content);
        if (key) entries.push([key, "claude-opus-5-5-20260101"]);
      });
      entries.push(["unrelated", "other"]);
      record("outline", [{ ...base, turns }, entries], (input, models) => outline({ ...input, thinkingModels: new Map(models) }));
    }
  }
  flush("run");
}

// ---- what the reply is assembled from ----------------------------------------------------------------------------

function reply() {
  const start = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5-20260101", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } };
  const text = (index, ...pieces) => [{ type: "content_block_start", index, content_block: { type: "text", text: "" } }, ...pieces.map((piece) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text: piece } })), { type: "content_block_stop", index }];
  const tool = (index, ...pieces) => [{ type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_" + index, name: "mcp__botkins__read", input: {} } }, ...pieces.map((piece) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: piece } })), { type: "content_block_stop", index }];
  const thinking = (index, sig) => [{ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }, { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "hm" } }, { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "m" } }, { type: "content_block_delta", index, delta: { type: "signature_delta", signature: sig } }, { type: "content_block_stop", index }];
  const end = [{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 22 } }, { type: "message_stop" }];
  const streams = [
    [],
    [start, ...text(0, "Hel", "lo"), ...end],
    [start, ...thinking(0, "sig-1"), ...text(1, "ok"), ...tool(2, "{\"path\":", "\"a.txt\"}"), ...end],
    [start, ...tool(0), ...end],
    [start, ...tool(0, "{broken"), ...end],
    [start, ...tool(0, ""), ...end],
    [start, ...tool(0, "{\"a\":1}", "{\"b\":2}"), ...end],
    [start, ...text(2, "late"), ...text(0, "early"), ...end],
    [...text(0, "no start"), ...end],
    [{ type: "message_delta", delta: { stop_reason: "x" } }],
    [start, { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "orphan" } }, ...text(0, "a")],
    [start, { type: "content_block_start", index: 0, content_block: { type: "text" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "pre" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta" } }, { type: "content_block_delta", index: 0, delta: { type: "other", text: "z" } }, { type: "content_block_delta", index: 0 }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "n", input: { keep: 1 } } }, { type: "content_block_stop", index: 0 }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "n", input: { keep: 1 } } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta" } }, { type: "content_block_stop", index: 0 }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "n" } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "[1,2]" } }, { type: "content_block_stop", index: 0 }],
    [start, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_stop", index: 0 }, { type: "content_block_stop", index: 5 }],
    [start, { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5, cache_read_input_tokens: 3 } }],
    [start, { type: "message_delta", usage: { output_tokens: 5 } }, { type: "message_delta", delta: null }, { type: "message_delta" }],
    [{ type: "message_start", message: { id: "a" } }, { type: "message_start", message: { id: "b", role: "assistant" } }, ...text(0, "x")],
    [{ type: "message_start" }, ...text(0, "x")],
    [{ type: "message_start", message: null }],
    [{ type: "message_start", message: "str" }],
    [{ type: "message_start", message: ["a", "b"] }],
    [{ type: "ping" }, { type: "error", error: { type: "overloaded_error", message: "x" } }, {}],
    [start, { type: "content_block_start", index: 0, content_block: "x" }],
    [start, { type: "content_block_start", index: 0, content_block: ["a"] }],
    [start, { type: "content_block_start", index: 0, content_block: null }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "t" } }],
    [start, ...text(0, "é", "😀", "\u2028")],
    [start, ...thinking(0, "s1"), ...thinking(1, "s2"), { type: "content_block_start", index: 2, content_block: { type: "redacted_thinking", data: "d" } }],
  ];
  for (const events of streams) {
    record("assemble", [events], (events) => {
      const reply = assemble();
      // Each step is copied: a later event changes the blocks an earlier message still holds.
      const snapshot = () => JSON.parse(JSON.stringify(reply.message()));
      const steps = [snapshot()];
      for (const event of events) {
        reply.take(event);
        steps.push(snapshot());
      }
      return steps;
    });
  }
  flush("reply");
}

// ---- the relay's transforms ----------------------------------------------------------------------------------------

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MARK = { type: "ephemeral", ttl: "1h" };
const OTHER = { type: "ephemeral", ttl: "5m" };
const SHORT = { type: "ephemeral" };
const ENV = "# Environment\nPrimary working directory: /tmp/botkins-claude-cwd\nPlatform: linux";
const DATE_BARE = "Today's date is 2026-12-02.";
const DATE_WRAPPED = "<system-reminder>\nToday's date is 2026-12-02.\n</system-reminder>";
const EMAIL_REMINDER = { type: "text", text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# userEmail\nThe user's email address is user@example.invalid.\n</system-reminder>\n" };
const ASSISTANT = { role: "assistant", content: [{ type: "thinking", thinking: "plan", signature: "sig-1" }, { type: "tool_use", id: "t1", name: "mcp__botkins__read", input: { path: "a.txt" } }] };
const RESULT = { type: "tool_result", tool_use_id: "t1", content: "file body line 1" };
const FRAME = { type: "text", text: "Follow-up user message" };
const PROMPT = "Botkins' prompt.";

const T = (text, extra = {}) => ({ type: "text", text, ...extra });
const mark = (block, value = MARK) => ({ ...block, cache_control: value });
const strip = (value) => {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "cache_control").map(([k, v]) => [k, strip(v)]));
  return value;
};

function relay() {
  const json = (value) => JSON.stringify(value);
  const queriedKinds = [undefined, null, [], [FRAME], [RESULT], [T("a"), T("b")], [mark(FRAME)], [RESULT, T("x")], "x", [5], [{ type: "tool_result" }], [RESULT, { type: "tool_result", tool_use_id: "t1", content: "dup" }], [{ type: "tool_result", tool_use_id: "", content: "x" }], [{ type: "tool_result", tool_use_id: 5 }]];
  const each = (name, fn, payloads, queries, extra = [[]]) => {
    for (const payload of payloads) for (const queried of queries) for (const more of extra) record(name, [payload, queried, ...more], fn);
  };

  // --- breakpoints
  for (const value of [undefined, null, 5, "cache_control", {}, [], { cache_control: null }, { cache_control: { cache_control: {} } }, [{ cache_control: 1 }, [{ cache_control: 1, x: { cache_control: 2 } }]], { messages: [{ content: [mark(T("a")), mark(T("b"), OTHER)] }], system: [mark(T("s"))], tools: [{ name: "t", input_schema: { cache_control: 1 } }] }, { a: [[[[{ cache_control: 0 }]]]] }]) {
    record("breakpoints", [value], breakpoints);
  }

  // --- payloads that are not what the transforms expect
  const odd = [
    "", "null", "5", "\"s\"", "[]", "{}", "{", "{\"messages\":5}", "{\"messages\":null}", "{\"messages\":[]}", "{\"messages\":[null]}", "{\"messages\":[\"x\"]}", "{\"messages\":[[]]}",
    json({ messages: [{ role: "user" }] }), json({ messages: [{ role: "user", content: 5 }] }), json({ messages: [{ role: "tool", content: "x" }] }), json({ messages: [{ role: "user", content: [null] }] }), json({ messages: [{ role: "user", content: [{ type: 5 }] }] }),
    json({ messages: [{ role: "user", content: [{ type: "text" }] }] }), json({ messages: [{ role: "user", content: [[]] }] }),
    "\ufeff{\"messages\":[]}", "{\"messages\":[],}", "{\"messages\":[]} x", " \n{ \"messages\" : [ ] }\n",
    { $b64: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]).toString("base64") },
    { $b64: Buffer.from("{\"a\":\"\u00e9\ufffd\"}", "utf8").toString("base64") },
    { $b64: Buffer.from(json({ messages: [{ role: "user", content: [FRAME] }, { role: "assistant", content: [T("x")] }, { role: "user", content: [mark(T("pre")), FRAME] }] }), "utf8").toString("base64") },
  ];
  // Bodies that aren't what is expected go through every transform; every kind of queried turn goes through one that is.
  const good = json({ messages: [{ role: "system", content: ENV }, { role: "user", content: [T("go")] }, ASSISTANT, { role: "user", content: [RESULT, EMAIL_REMINDER] }] });
  for (const fn of [stableRequestContext, pinMessageBreakpoint, restoreQueriedTurn]) {
    each(fn.name, fn, odd, [undefined, [FRAME], [RESULT]]);
    each(fn.name, fn, [good], queriedKinds);
  }
  for (const payload of [...odd, good]) {
    record("dropMessageBreakpoints", [payload], dropMessageBreakpoints);
    record("upgradeCacheTtl", [payload, "1h"], upgradeCacheTtl);
    record("restoreToolReferences", [payload, { t1: [{ type: "tool_reference", tool_name: "a" }] }], restoreToolReferences);
    record("transformMessagesBody", [payload, [FRAME], { systemPrompt: PROMPT, oneShot: true, cacheTtl: "1h" }], transformMessagesBody);
  }

  // --- Claude Code's request for one turn, as the relay sees it
  const env = { role: "system", content: ENV };
  const dateTail = (text = DATE_BARE, extra = {}) => ({ role: "system", content: text, ...extra });
  const userTurn = (...blocks) => ({ role: "user", content: blocks });
  const bodies = {
    opening: { model: "m", messages: [env, userTurn(mark(EMAIL_REMINDER), mark(FRAME))] },
    openingDate: { messages: [env, dateTail(), userTurn(FRAME)] },
    openingDateWrapped: { messages: [env, dateTail(DATE_WRAPPED), userTurn(mark(FRAME))] },
    dateMarked: { messages: [{ role: "system", content: [T(ENV)] }, userTurn(T("earlier", { cache_control: SHORT })), dateTail(undefined, { cache_control: OTHER })] },
    dateBlock: { messages: [{ role: "system", content: [T("a"), T(ENV)] }, userTurn(T("earlier")), { role: "system", content: [T(DATE_BARE, { cache_control: MARK }), T("more")] }] },
    dateBlockBefore: { messages: [env, userTurn(T("earlier")), { role: "system", content: [T(DATE_WRAPPED), T("more")] }] },
    dateInBlockWithMark: { messages: [env, { role: "user", content: [T("u")] }, { role: "system", content: [mark(T(DATE_BARE))] }] },
    dateAlready: { messages: [{ role: "system", content: ENV + "\n\n" + DATE_BARE }, userTurn(FRAME), dateTail()] },
    dateNoEnv: { messages: [userTurn(FRAME), dateTail()] },
    dateOnlyMessage: { messages: [dateTail()] },
    dateOnlyEnvLater: { messages: [userTurn(FRAME), env, dateTail()] },
    dateEmptyEnv: { messages: [{ role: "system", content: [] }, userTurn(FRAME), dateTail()] },
    dateImageEnv: { messages: [{ role: "system", content: [{ type: "image", source: {} }] }, userTurn(FRAME), dateTail()] },
    dateTrailing: { messages: [env, userTurn(FRAME), dateTail(DATE_BARE + "\n")] },
    dateNear: { messages: [env, userTurn(FRAME), dateTail("Today's date is 2026-1-02.")] },
    dateMultiline: { messages: [env, userTurn(FRAME), dateTail("x\n" + DATE_BARE)] },
    dateAssistantTail: { messages: [env, userTurn(FRAME), { role: "assistant", content: DATE_BARE }] },
    dateDigits: { messages: [env, userTurn(FRAME), dateTail("Today's date is ٢٠٢٦-12-02.")] },
    sysMarkedPrev: { messages: [{ role: "system", content: ENV }, { role: "user", content: [mark(T("first"))] }, { role: "assistant", content: [T("ok")] }, { role: "user", content: [T("again")] }, dateTail(undefined, { cache_control: OTHER })] },
    sysBlockMarked: { messages: [{ role: "system", content: [T(ENV)] }, { role: "user", content: [T("again")] }, { role: "system", content: [mark(T(DATE_BARE), OTHER)] }] },
    sysStringNoPrevBlocks: { messages: [env, { role: "user", content: "string content" }, dateTail(undefined, { cache_control: MARK })] },
    prefixed: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [mark(T("reminder1")), T("reminder2", { cache_control: OTHER }), FRAME] }] },
    prefixedResult: { messages: [env, { role: "user", content: [T("one")] }, ASSISTANT, { role: "user", content: [RESULT, T("reminder")] }] },
    prefixedAmbiguous: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [FRAME, FRAME] }] },
    prefixedNonText: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [{ type: "image", source: {} }, FRAME] }] },
    prefixedExtraKey: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [{ type: "text", text: "r", extra: 1 }, FRAME] }] },
    prefixedAtStart: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [FRAME, T("tail")] }] },
    prefixedMarkedFrame: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [T("r", { cache_control: OTHER }), mark(FRAME, SHORT)] }] },
    prefixedStringUser: { messages: [env, { role: "user", content: "one" }, { role: "assistant", content: [T("two")] }, { role: "user", content: "Follow-up user message" }] },
    prefixedFrameMulti: { messages: [env, { role: "user", content: [T("one")] }, { role: "assistant", content: [T("two")] }, { role: "user", content: [T("r1"), T("a"), T("b"), T("tail")] }] },
    withResult: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [RESULT, EMAIL_REMINDER] }] },
    withResultMarked: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [mark(RESULT), mark(EMAIL_REMINDER, OTHER)] }] },
    withResultInner: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [{ ...RESULT, content: [T("file body line 1"), EMAIL_REMINDER] }] }] },
    withResultInnerString: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [{ ...RESULT, content: "file body line 1" + EMAIL_REMINDER.text }] }] },
    withResultError: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [{ ...RESULT, is_error: true }] }] },
    withResultOtherId: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [{ ...RESULT, tool_use_id: "t2" }] }] },
    withResultEmail: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [{ ...RESULT, content: "file body line 1\n\n<system-reminder>x</system-reminder>" }] }] },
    twoResults: { messages: [env, userTurn(T("go")), { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "a", input: {} }, { type: "tool_use", id: "t2", name: "b", input: {} }] }, { role: "user", content: [RESULT, { type: "tool_result", tool_use_id: "t2", content: [T("x")] }, T("tail")] }] },
    noAssistant: { messages: [env, { role: "user", content: [RESULT] }] },
    resultThenAssistant: { messages: [env, userTurn(T("go")), ASSISTANT, { role: "user", content: [RESULT] }, { role: "assistant", content: [T("done")] }] },
    stringTurn: { messages: [env, { role: "user", content: "Follow-up user message" }] },
    emptyMessages: { messages: [] },
    plainText: { messages: [{ role: "user", content: [T("a"), mark(T("b"))] }, { role: "assistant", content: [T("c")] }, { role: "user", content: [T("d")] }] },
    marksInSystem: { system: [mark(T("s"), SHORT), T("t")], tools: [{ name: "a", input_schema: { type: "object" }, cache_control: OTHER }, { name: "b", input_schema: {}, cache_control: { type: "ephemeral", ttl: "1h" } }], messages: [{ role: "user", content: [T("a", { cache_control: SHORT })] }] },
    topLevelMark: { cache_control: SHORT, messages: [{ role: "user", content: [mark(T("a"), SHORT)] }] },
    nestedResultMarks: { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [mark(T("in"), SHORT), { type: "tool_reference", tool_name: "q", cache_control: OTHER }] }] }] },
    weirdMarks: { cache_control: "x", system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", ttl: "1h" } }, { type: "text", text: "t", cache_control: { type: "other" } }, { type: "text", text: "u", cache_control: null }, "str"], tools: [null, "x", { cache_control: [] }, { cache_control: { type: "ephemeral", ttl: 5 } }], messages: [{ content: [{ cache_control: { type: "ephemeral", ttl: "5m", extra: 1 } }] }, null, "s"] },
    stringSystem: { system: "plain system", messages: [{ role: "user", content: "hello" }] },
    uniLong: { model: "é😀", max_tokens: 1e21, temperature: 0.1, big: 12345678901234567890, small: 1.5e-7, neg: -0, int_keys: { "10": 1, b: 2, "2": 3 }, messages: [{ role: "user", content: [T("\u2028\u2029 é \ud83d\ude00 \u0000 \u001f \" \\ /")] }] },
  };
  const names = Object.keys(bodies);
  const wire = (body) => json(body);
  // The queried frame of each shape, as the engine would send it, and a few that don't match.
  const frameOf = (body) => {
    const last = [...(body.messages ?? [])].reverse().find((m) => m?.role === "user");
    const content = typeof last?.content === "string" ? [T(last.content)] : Array.isArray(last?.content) ? last.content : [];
    return strip(content.filter((b) => b?.text !== "reminder1" && b?.text !== "reminder2" && b?.text !== "r" && b?.text !== "r1" && b?.text !== "tail" && b !== EMAIL_REMINDER && b?.text !== EMAIL_REMINDER.text));
  };
  for (const name of names) {
    const body = bodies[name];
    const payload = wire(body);
    const framed = frameOf(body);
    const candidates = [framed, [FRAME], [RESULT], [{ ...RESULT, content: [T("file body line 1")] }], [{ ...RESULT, content: "file body line 1" }], [T("a"), T("b")], undefined, null];
    candidates.forEach((queried, ci) => {
      fuzzing = ci >= 1;
      for (const fn of [stableRequestContext, pinMessageBreakpoint, restoreQueriedTurn]) record(fn.name, [payload, queried], fn);
      [{}, { systemPrompt: PROMPT }, { systemPrompt: PROMPT, oneShot: true, cacheTtl: "1h" }, { cacheTtl: "1h" }, { oneShot: true }, { toolReferences: { t1: [{ type: "tool_reference", tool_name: "mcp__botkins__read" }] }, cacheTtl: "5m" }].forEach((options, oi) => {
        fuzzing = ci >= 1 || oi >= 1;
        record("transformMessagesBody", [payload, queried, options], transformMessagesBody);
      });
    });
    fuzzing = false;
    record("dropMessageBreakpoints", [payload], dropMessageBreakpoints);
    for (const ttl of ["1h", "5m", "", undefined, null]) record("upgradeCacheTtl", [payload, ttl], upgradeCacheTtl);
  }

  // --- the system prompt put in place of Claude Code's own
  const sdkSystem = (...tail) => [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.1; cc_entrypoint=botkins;" }, { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." }, ...tail];
  const promptBodies = [
    { system: sdkSystem(T(PROMPT, { cache_control: MARK })), messages: [{ role: "user", content: [FRAME] }] },
    { system: sdkSystem(T(PROMPT)), messages: [{ role: "user", content: [FRAME] }] },
    { system: sdkSystem(T(PROMPT), T("extra")), messages: [{ role: "user", content: [FRAME] }] },
    { system: sdkSystem(T("different")), messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("x-anthropic-billing-header: v"), T("You are a Claude agent, built on Anthropic's Claude Agent SDK."), T(PROMPT)], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("x-anthropic-billing-header: v"), T("You are something else."), T(PROMPT)], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("x-anthropic-billing-header: v")], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("x-anthropic-billing-header: v"), T("You are a Claude agent, built on Anthropic's Claude Agent SDK."), { type: "image" }], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("Claude Code's own"), T("more", { cache_control: SHORT })], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("Claude Code's own", { cache_control: MARK }), T("more", { cache_control: SHORT })], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("a", { cache_control: SHORT })], messages: [{ role: "user", content: [FRAME] }] },
    { system: [T("a", { cache_control: { type: "other" } })], messages: [{ role: "user", content: [FRAME] }] },
    { system: [null, T("a")], messages: [{ role: "user", content: [FRAME] }] },
    { system: "string system", messages: [{ role: "user", content: [FRAME] }] },
    { system: "", messages: [{ role: "user", content: [FRAME] }] },
    { system: 5, messages: [{ role: "user", content: [FRAME] }] },
    { system: null, instructions: "i", input: "x", messages: [{ role: "user", content: [FRAME] }] },
    { messages: [{ role: "user", content: [FRAME] }] },
    { tools: [{ name: "t" }], system: [T("s")], model: "m", messages: [{ role: "system", content: "sys" }, { role: "developer", content: "dev" }, { role: "user", content: [FRAME] }], max_tokens: 5 },
    { model: "m", messages: [{ role: "user", content: "Follow-up user message" }], system: [T("s")] },
    { system: [T("s")], messages: [{ role: "user", content: [T("other")] }] },
    { system: [T("s")], messages: [{ role: "user", content: [T("pre"), FRAME] }] },
    { system: [T("s")], messages: [{ role: "user", content: [mark(T("pre")), mark(FRAME)] }, { role: "assistant", content: [T("x")] }, { role: "user", content: [RESULT] }] },
    { system: [T("s")], messages: "nope" },
    { system: [T("s")], messages: [] },
    { system: [T("s")], messages: [{ role: "user", content: 5 }] },
    { system: [T("s")], messages: [{ role: "assistant", content: [FRAME] }] },
    { system: [T("s")], messages: [{ role: "user", content: [FRAME] }, { role: "assistant", content: "x" }] },
    { z: 1, messages: [{ role: "user", content: [FRAME] }], a: 2, system: [T("old")], input: [1] },
  ];
  for (const body of promptBodies) {
    fuzzing = promptBodies.indexOf(body) % 2 === 1;
    const payload = wire(body);
    for (const queried of [[FRAME], [RESULT], undefined, [], [T("Follow-up user message")], [mark(FRAME)], [T("a"), FRAME]]) {
      for (const options of [{ systemPrompt: PROMPT }, { systemPrompt: PROMPT, cacheTtl: "1h", oneShot: true }, { systemPrompt: "" }, { systemPrompt: "é😀 \u2028" }]) {
        record("transformMessagesBody", [payload, queried, options], transformMessagesBody);
      }
    }
  }
  fuzzing = false;
  record("transformMessagesBody", [wire(promptBodies[0]), [FRAME]], transformMessagesBody);

  // --- tool references
  const REF = (name, extra = {}) => ({ type: "tool_reference", tool_name: name, ...extra });
  const refTable = { t1: [REF("mcp__botkins__read"), REF("mcp__botkins__write"), { type: "text", text: "x" }, null], t2: [{ type: "text", text: "no refs" }], t3: [], t4: "str", t5: [REF("a", { cache_control: OTHER })] };
  const placeholder = T("[Tool references removed - tool search not enabled]");
  const resultBodies = [
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [placeholder] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "[Tool references removed - tool search not enabled]" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [mark(placeholder, SHORT), EMAIL_REMINDER] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [REF("mcp__botkins__read"), REF("mcp__botkins__write")] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [REF("mcp__botkins__read", { cache_control: MARK }), REF("mcp__botkins__write")] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [REF("mcp__botkins__read"), T("trailing", { cache_control: MARK })] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [REF("other")] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: {} }] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [T("x", { extra: 1 })] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [mark(T("a"), null), mark(T("b"), OTHER)] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a", cache_control: null }, { type: "text", text: "b", cache_control: OTHER }] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: null }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: 5 }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "x" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "x" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t4", content: "x" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: "x" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: [REF("a")] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: [REF("a", { cache_control: OTHER })] }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "nope", content: "x" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: 5, content: "x" }] }] },
    { messages: [{ role: "assistant", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] }] },
    { messages: [{ role: "user", content: "t1" }, null, { role: "user", content: [null, "x", { type: "text" }] }] },
    { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }, { type: "tool_result", tool_use_id: "t1", content: [placeholder] }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t5", content: "y" }] }] },
  ];
  for (const body of resultBodies) {
    fuzzing = false;
    record("restoreToolReferences", [wire(body), refTable], restoreToolReferences);
    record("restoreToolReferences", [wire(body), {}], restoreToolReferences);
    record("restoreToolReferences", [wire(body), null], restoreToolReferences);
    record("restoreToolReferences", [wire(body), [["t1", []]]], restoreToolReferences);
    record("transformMessagesBody", [wire(body), [FRAME], { toolReferences: refTable }], transformMessagesBody);
  }

  // --- long tool loops, where a turn-start mark has to be kept
  const rng = mulberry(20260101);
  const pick = (list) => list[Math.floor(rng() * list.length)];
  const maybe = (p) => rng() < p;
  const marks = [MARK, OTHER, SHORT];
  const loopBody = (rounds, { thinking = true, marksAt = [], sysMark = false, toolMarks = 0, extraMarks = 0, topUser = "text", quiet = false } = {}) => {
    const messages = [env, { role: "user", content: topUser === "string" ? "begin" : [T("begin"), T("second")] }];
    for (let i = 1; i <= rounds; i++) {
      messages.push({ role: "assistant", content: [...(thinking && (i === 1 || (!quiet && maybe(0.3))) ? [{ type: "thinking", thinking: "t" + i, signature: "s" + i }] : []), { type: "tool_use", id: "u" + i, name: "n", input: { i } }, ...(!quiet && maybe(0.3) ? [T("said" + i)] : [])] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "u" + i, content: "r" + i }, ...(!quiet && maybe(0.2) ? [T("note" + i)] : [])] });
    }
    for (const at of marksAt) {
      const message = messages[at < 0 ? messages.length + at : at];
      if (Array.isArray(message?.content) && message.content.length) message.content[message.content.length - 1] = mark(message.content[message.content.length - 1], quiet ? MARK : pick(marks));
    }
    for (let k = 0; k < extraMarks; k++) {
      const message = pick(messages.filter((m) => Array.isArray(m.content) && m.content.length));
      const idx = Math.floor(rng() * message.content.length);
      message.content[idx] = mark(message.content[idx], pick(marks));
    }
    const body = { model: "m", messages };
    if (sysMark) body.system = [T("s", { cache_control: MARK })];
    if (toolMarks) body.tools = Array.from({ length: toolMarks }, (_, k) => ({ name: "tool" + k, input_schema: { type: "object" }, cache_control: OTHER }));
    return body;
  };
  const loops = [];
  for (const rounds of [1, 2, 5, 9, 10, 11, 12, 13, 14, 20]) {
    loops.push(loopBody(rounds, { marksAt: [1, -1] }));
    loops.push(loopBody(rounds, { marksAt: [-1] }));
    loops.push(loopBody(rounds, { marksAt: [1, -3, -1], sysMark: true }));
    loops.push(loopBody(rounds, { marksAt: [-1, -2], extraMarks: 2, sysMark: true }));
    loops.push(loopBody(rounds, { thinking: false, marksAt: [1, -1] }));
    loops.push(loopBody(rounds, { marksAt: [1, 3, 5, -1], extraMarks: 1, sysMark: true }));
    loops.push(loopBody(rounds, { marksAt: [1, 2, 3, -1], topUser: "string" }));
  }
  for (let k = 0; k < 24; k++) loops.push(loopBody(2 + Math.floor(rng() * 14), { thinking: maybe(0.8), marksAt: [1, -1, -3].filter(() => maybe(0.7)), sysMark: maybe(0.5), extraMarks: Math.floor(rng() * 4), topUser: maybe(0.2) ? "string" : "text" }));
  // Where the turn-start mark is kept: copied while there is room, moved from a spare mark when there is none.
  fuzzing = false;
  const marked = [];
  for (const rounds of [9, 10, 12, 15]) {
    for (const options of [
      { marksAt: [5, -1], sysMark: true, toolMarks: 2 },
      { marksAt: [5, -1], sysMark: true, toolMarks: 1 },
      { marksAt: [5, -1], sysMark: true },
      { marksAt: [5, -1], toolMarks: 2 },
      { marksAt: [5, 7, -1], sysMark: true },
      { marksAt: [5, -1] },
      { marksAt: [-1], sysMark: true, toolMarks: 3 },
      { marksAt: [-1], sysMark: true, toolMarks: 2 },
      { marksAt: [5, -2, -1], sysMark: true, toolMarks: 1 },
      { marksAt: [3, 5, 7, -1] },
      { marksAt: [-1], thinking: false },
      { marksAt: [5, -1], thinking: false, sysMark: true, toolMarks: 1 },
    ]) marked.push(loopBody(rounds, { ...options, quiet: true }));
  }
  for (const body of marked) {
    const last = body.messages[body.messages.length - 1];
    const queried = strip(last.content.filter((block) => block.type === "tool_result"));
    always = marked.indexOf(body) % 2 === 0;
    record("pinMessageBreakpoint", [wire(body), queried], pinMessageBreakpoint);
    always = false;
    record("transformMessagesBody", [wire(body), queried, { cacheTtl: "1h" }], transformMessagesBody);
  }
  // Text between two tool results has to come back exactly; only the last run of text may have grown.
  const twoCalls = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "a", input: {} }, { type: "tool_use", id: "t2", name: "b", input: {} }] };
  const R1 = { type: "tool_result", tool_use_id: "t1", content: "one" };
  const R2 = { type: "tool_result", tool_use_id: "t2", content: [T("two")] };
  const sentTurns = [
    [R1, T("mid"), R2],
    [R1, T("mid and more"), R2],
    [R1, T("m"), T("id"), R2],
    [R1, T("mi"), R2],
    [R1, T("mid"), R2, T("tail")],
    [R1, T("mid"), R2, T("tail"), T("more")],
    [R1, T("mid", { cache_control: MARK }), R2],
    [R1, T("mid"), mark(R2)],
    [mark(R1), T("mid"), R2],
    [R1, T("mid"), { ...R2, content: [T("two"), T("extra")] }],
    [R1, T("mid"), { ...R2, content: "two plus" }],
    [R1, T("mid"), { ...R2, content: [T("tw"), T("o"), T("!")] }],
    [R1, T("mid"), { ...R2, content: [mark(T("two"), SHORT)] }],
    [R1, T("mid"), R2, { type: "image", source: {} }],
    [R2, T("mid"), R1],
    [R1, R2],
    [R1, T("mid"), R2, { type: "text", text: "x", extra: 1 }],
  ];
  const hostTurns = [[R1, T("mid"), R2], [R1, T("m"), T("id"), R2], [R1, R2], [R1, T("mid"), R2, T("t")], [R1, T("a"), T("b"), R2, T("c"), T("d")], [{ ...R1, content: [T("x")] }, R2]];
  for (const sent of sentTurns) {
    const body = { messages: [env, userTurn(T("go")), twoCalls, { role: "user", content: sent }] };
    hostTurns.forEach((host, hi) => {
      fuzzing = hi >= 2;
      always = hi === 0;
      record("restoreQueriedTurn", [wire(body), host], restoreQueriedTurn);
      always = false;
      fuzzing = hi >= 1;
      record("transformMessagesBody", [wire(body), host, {}], transformMessagesBody);
    });
    fuzzing = false;
  }
  // The request that holds the queried turn is found by its tool results' ids, whatever kind of value they are.
  for (const id of ["t1", 5, 5.5, null, true, [1], { a: 1 }, "", "5"]) {
    for (const queriedId of ["t1", 5, 5.5, null, true, [1], { a: 1 }, "", "5", undefined]) {
      const result = (id) => ({ type: "tool_result", ...(id === undefined ? {} : { tool_use_id: id }), content: "x" });
      const body = { system: [T("s")], messages: [{ role: "user", content: [result(id)] }] };
      always = id === queriedId || (id === "t1" && queriedId === undefined) || (id === 5 && queriedId === 5.5);
      record("transformMessagesBody", [wire(body), [result(queriedId)], { systemPrompt: PROMPT }], transformMessagesBody);
    }
  }
  always = false;
  fuzzing = true;
  for (const body of loops) {
    const payload = wire(body);
    const last = body.messages[body.messages.length - 1];
    const queried = strip(last.content.filter((block) => block.type === "tool_result"));
    for (const q of [queried, strip([T("begin"), T("second")]), [FRAME]]) {
      record("pinMessageBreakpoint", [payload, q], pinMessageBreakpoint);
      record("stableRequestContext", [payload, q], stableRequestContext);
    }
    record("restoreQueriedTurn", [payload, queried], restoreQueriedTurn);
    record("transformMessagesBody", [payload, queried, { cacheTtl: "1h", systemPrompt: PROMPT }], transformMessagesBody);
  }

  // --- random conversations with the usual reminders, marks and prefixes
  const randomBlock = () => {
    const kind = rng();
    if (kind < 0.55) return T("t" + Math.floor(rng() * 100));
    if (kind < 0.65) return { type: "image", source: { type: "base64", data: "x" } };
    if (kind < 0.72) return { type: "tool_use", id: "u" + Math.floor(rng() * 5), name: "n", input: {} };
    if (kind < 0.8) return { type: "thinking", thinking: "t", signature: "s" };
    if (kind < 0.84) return { type: "redacted_thinking", data: "d" };
    if (kind < 0.9) return EMAIL_REMINDER;
    return { type: "tool_result", tool_use_id: "u" + Math.floor(rng() * 5), content: maybe(0.5) ? "res" : [T("res")] };
  };
  for (let k = 0; k < 120; k++) {
    const turns = 1 + Math.floor(rng() * 4);
    const messages = [];
    if (maybe(0.8)) messages.push(maybe(0.3) ? { role: "system", content: [T(ENV)] } : env);
    for (let i = 0; i < turns; i++) {
      messages.push({ role: "user", content: maybe(0.1) ? "str" + i : Array.from({ length: 1 + Math.floor(rng() * 4) }, () => (maybe(0.15) ? mark(randomBlock(), pick(marks)) : randomBlock())) });
      if (i < turns - 1 || maybe(0.1)) messages.push({ role: "assistant", content: Array.from({ length: 1 + Math.floor(rng() * 3) }, () => (maybe(0.15) ? mark(randomBlock(), pick(marks)) : randomBlock())) });
    }
    if (maybe(0.4)) messages.push(dateTail(maybe(0.5) ? DATE_BARE : DATE_WRAPPED, maybe(0.3) ? { cache_control: pick(marks) } : {}));
    else if (maybe(0.2)) messages.push({ role: "system", content: [mark(T(DATE_BARE), pick(marks)), T("more")] });
    const body = { model: "m", messages };
    if (maybe(0.4)) body.system = [mark(T("s"), pick(marks))];
    if (maybe(0.3)) body.tools = [{ name: "a", input_schema: {}, cache_control: pick(marks) }];
    const payload = wire(body);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const content = typeof lastUser?.content === "string" ? [T(lastUser.content)] : lastUser?.content ?? [];
    const candidates = [strip(content), strip(content.slice(-1)), strip(content.filter((b) => b.type === "tool_result")), strip(content.filter((b) => b.type !== "tool_result" && b !== EMAIL_REMINDER)), [FRAME]];
    for (const queried of candidates.slice(0, 3 + Math.floor(rng() * 3))) {
      record("stableRequestContext", [payload, queried], stableRequestContext);
      record("pinMessageBreakpoint", [payload, queried], pinMessageBreakpoint);
      record("restoreQueriedTurn", [payload, queried], restoreQueriedTurn);
      record("transformMessagesBody", [payload, queried, { systemPrompt: maybe(0.5) ? PROMPT : undefined, oneShot: maybe(0.2), cacheTtl: maybe(0.5) ? "1h" : undefined }], transformMessagesBody);
    }
  }
  fuzzing = false;
  flush("relay");
}

const groups = { tools, frames: framesGroup, run: () => { run(); reply(); }, relay };
for (const [name, fn] of Object.entries(groups)) {
  if (wanted.length && !wanted.includes(name)) continue;
  fn();
}
