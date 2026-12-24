import { clone, expand, load, rep, run, write } from "../lib.mjs";

const { payloadTools, requestToolSchema, requestContextBreakdown } = await load("tool-schema-size.mjs");

const tool = (name, extra = {}) => ({ name, description: "does " + name, input_schema: { type: "object", properties: { a: { type: "string" } } }, ...extra });
const fn = (name, extra = {}) => ({ type: "function", function: { name, description: "d", parameters: { type: "object" } }, ...extra });
const section = "## Subagents\nYou may call subagents.\n\n### Rules\n- one\n- two\n\n1. first\n2. second\n\nA paragraph that ends it.\n\n## Other\nbody";
const toolSets = {
  anthropic: [tool("read"), tool("bash"), tool("lookup", { defer_loading: true }), tool("subagent_run"), tool("mcp__srv__subagent_x"), tool("x-subagent_y"), tool(" subagent_pad "), tool("subagentless")],
  openai: [fn("read"), fn("subagent_a"), fn("later", { defer_loading: true }), { type: "web_search" }],
  nested: [{ functionDeclarations: [{ name: "a" }, { name: "subagent_b" }] }, { functionDeclarations: [{ name: "c", defer_loading: true }] }],
  nestedEmpty: [{ functionDeclarations: [] }, { name: "z" }],
  junk: [null, 5, "x", [], tool("ok")],
  empty: [],
};
const payloads = [
  null, 5, "x", [], {}, { tools: [] }, { tools: toolSets.anthropic }, { tools: toolSets.openai }, { tools: toolSets.nested }, { tools: toolSets.nestedEmpty }, { tools: toolSets.junk },
  { config: { tools: toolSets.anthropic } }, { generationConfig: { tools: toolSets.openai } }, { config: { tools: "x" }, generationConfig: { tools: toolSets.openai } }, { config: null, generationConfig: { tools: toolSets.nested } },
  { system: "Be good." }, { system: [{ type: "text", text: "A" }, { type: "text", text: "B" }, "C", null] }, { system: { text: "T" } }, { system: { parts: [{ text: "P1" }, { text: "P2" }] } }, { system: { content: "nested content" } }, { system: 5 }, { system: null }, { system: "" },
  { instructions: "Instr" }, { instructions: 5 }, { systemInstruction: { parts: [{ text: "G" }] } }, { config: { systemInstruction: "CS" } }, { generationConfig: { systemInstruction: { text: "GS" } } },
  { messages: [{ role: "system", content: "S1" }, { role: "developer", content: [{ type: "text", text: "D1" }] }, { role: "user", content: "u" }, null, { role: "assistant" }] },
  { input: [{ role: "system", content: "I1" }, { role: "user", content: "u" }, { type: "function_call" }] }, { messages: "x", input: [{ role: "developer", content: "DI" }] }, { contents: [1, 2, 3] },
  { system: section + "\n" + "x".repeat(30), tools: toolSets.anthropic, messages: [{ role: "user", content: "hi" }] },
  { system: "## Subagents", tools: [] }, { system: "## Subagents   \n- a\n\n\n- b\n\n" }, { system: "intro\n## Subagents\n" + "- a\n".repeat(5) + "\n<context>x</context>" }, { system: "## Subagents\r\n- a\r\n\r\n## Next\r\nz" }, { system: "## Subagents\ntext\n\nParagraph\n- later" },
  { system: "## Subagents\n\n\n" }, { system: "## Subagents\n#### deep\n- x\n\n### sub\n- y\n\n<tag>" }, { system: "## SubagentsX\nnot it" }, { system: "text ## Subagents\nno" },
  { customAgents: [{ name: "a", prompt: "p" }, "str", 5, null], system: "s" }, { subagents: { a: { x: 1 }, b: "yy", c: null, d: 5 }, system: "s" }, { agents: [] }, { agents: "x" }, { customAgents: [{ name: "a" }], subagents: [{ name: "b" }, { name: "c" }] },
  { system: "日本語🌍 text", tools: [tool("日本語")] }, { system: "é".repeat(5), tools: [fn("ünï")], messages: [{ role: "user", content: "x" }] },
  { tools: [tool("a", { defer_loading: false }), tool("b", { defer_loading: "true" }), tool("c", { defer_loading: true })] },
  { tools: [{ name: 5 }, { function: { name: 7 } }, { function: {} }, { name: "  " }, { name: "subagent_" }, { name: "SUBAGENT_X" }, { name: "a:subagent_b" }, { name: "a__subagent_b" }, { name: "a-subagent_b" }, { name: "subagent-b" }] },
  { messages: [], system: "x" }, { input: [], system: "x" }, { messages: [{ role: "user" }, { role: "system" }, {}] },
  { tools: [tool("big", { description: "x".repeat(4000) })], system: "y".repeat(8000) }, { tools: [tool("big", { description: "x".repeat(4002) })], system: "y".repeat(8001) },
];
write("tools-payload", payloads.map((p) => ({ i: p, o: { tools: run(() => payloadTools(clone(p))), breakdown: run(() => requestContextBreakdown(clone(p))), schema: run(() => requestToolSchema(payloadTools(clone(p)))) } })));
write("tools-schema", [undefined, null, 5, "x", {}, [], [tool("a")], [null, 5, tool("a"), tool("b", { defer_loading: true }), tool("c", { defer_loading: false }), "x"], [tool("é日本語", { description: "🌍".repeat(3) })], [{ a: 1 }, { b: [1, 2, 3] }], [{ n: 1.5 }], [{}]].map((t) => ({ i: t === undefined ? { undefined: true } : t, o: run(() => requestToolSchema(t === undefined ? undefined : clone(t))) })));
