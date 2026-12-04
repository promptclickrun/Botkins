// Layer L2 of the Botkins harness: Botkins tools as Pi tool definitions, their fixed order, and deferral.
import test from "node:test";
import assert from "node:assert/strict";
import { defineTool } from "../desktop/providers/provider.mjs";
import { sessionTools } from "../desktop/providers/botkins/tools.mjs";
import { deferralFor } from "../desktop/providers/botkins/deferral.mjs";

const object = (properties = {}, required = []) => ({ type: "object", properties, required });
const echo = defineTool("echo_text", {
  description: "Repeat the text.",
  parameters: object({ text: { type: "string" }, mode: { enum: ["loud", "soft"] } }, ["text"]),
  handler: async (args) => ({ said: args.text }),
});
const shout = defineTool("shout", { description: "Shout.", parameters: object(), handler: async () => "HEY" });
const broken = defineTool("broken", { description: "Fails.", parameters: object(), handler: async () => { throw new Error("Use echo_text instead."); } });
const picture = defineTool("picture", {
  description: "A picture.",
  parameters: object(),
  handler: async () => ({ content: [{ type: "text", text: "a dot" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }),
});
const later = (name) => defineTool(name, { description: name + " on demand.", parameters: object({ q: { type: "string" } }), defer: "auto", handler: async (args) => name + ":" + (args.q ?? "") });
const spec = (tools, extra = {}) => ({ sessionId: "s1", tools, temporary: true, ...extra });
const run = (tool, args = {}) => tool.execute("call-1", args, undefined, undefined, {});

test("conversion keeps names and descriptions and gives typed, canonical schemas", () => {
  const { tools, names, mode } = sessionTools(spec([echo, shout]));
  assert.equal(mode, "all");
  assert.deepEqual(names, ["echo_text", "shout"]);
  const converted = tools[0];
  assert.equal(converted.name, "echo_text");
  assert.equal(converted.label, "echo_text");
  assert.equal(converted.description, "Repeat the text.");
  assert.deepEqual(converted.parameters.properties.mode, { enum: ["loud", "soft"], type: "string" });
  assert.deepEqual(converted.parameters.required, ["text"]);
  assert.equal(echo.parameters.properties.mode.type, undefined, "the source schema is left as it was");
});

test("a handler is called directly and its answer becomes text, images or an error", async () => {
  const { tools } = sessionTools(spec([echo, broken, picture]));
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(await run(byName.get("echo_text"), { text: "hi" }), { content: [{ type: "text", text: '{"said":"hi"}' }], details: undefined });
  assert.deepEqual(await run(byName.get("broken")), { content: [{ type: "text", text: "Use echo_text instead." }], details: undefined, isError: true });
  const shown = await run(byName.get("picture"));
  assert.deepEqual(shown.content[1], { type: "image", data: "AAAA", mimeType: "image/png" });
  assert.equal(shown.isError, undefined);
});

test("the list is the same bytes whatever order the tools come in", () => {
  const shuffled = { ...echo, parameters: { required: ["text"], properties: { text: { type: "string" }, mode: { enum: ["loud", "soft"] } }, type: "object" } };
  const declared = (list) => JSON.stringify(list.map(({ name, description, parameters }) => ({ name, description, parameters })));
  const a = sessionTools(spec([echo, shout])).tools;
  const b = sessionTools(spec([shout, shuffled])).tools;
  assert.equal(declared(a), declared(b));
});

test("a tool a later turn lacks stays listed and refuses", async () => {
  const session = {};
  sessionTools(spec([echo, shout]), { session });
  const { tools, names } = sessionTools(spec([shout]), { session });
  assert.deepEqual(names, ["echo_text", "shout"]);
  const gone = await run(tools[0], { text: "hi" });
  assert.equal(gone.isError, true);
  assert.equal(gone.content[0].text, "echo_text isn't available in this turn.");
});

test("update_plan and skill_read join, except in a sources-only session", () => {
  const plan = { setPlan: async () => {} };
  const skills = { tools: [defineTool("skill_read", { description: "Read a skill.", parameters: object(), handler: () => "" })] };
  const full = sessionTools(spec([echo], { temporary: false }), { plan, skills });
  assert.deepEqual(full.names, ["echo_text", "skill_read", "update_plan"]);
  const only = sessionTools(spec([shout, later("weather")], { temporary: false, sourcesOnly: true }), { plan, skills });
  assert.deepEqual(only.names, ["shout", "weather"]);
  assert.equal(only.mode, "all");
});

test("bridge mode lists tool_search, tool_get and tool_call, not the deferred tools, and tool_call runs the right one", async () => {
  const { tools, names, mode, deferred } = sessionTools(spec([shout, later("weather"), later("lights")]));
  assert.equal(mode, "bridge");
  assert.deepEqual(names, ["shout", "tool_call", "tool_get", "tool_search"]);
  assert.deepEqual(deferred, ["weather", "lights"]);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const found = JSON.parse((await run(byName.get("tool_search"), { query: "weather" })).content[0].text);
  assert.equal(found.results[0].name, "weather");
  assert.equal((await run(byName.get("tool_call"), { name: "lights", args: { q: "on" } })).content[0].text, "lights:on");
  const refused = await run(byName.get("tool_call"), { name: "nope" });
  assert.equal(refused.isError, true);
});

test("a Claude model on the gateway keeps every tool listed with tool_search", () => {
  const { mode, always, deferred, tools } = deferralFor(spec([shout, later("weather")], { model: { model: "claude-sonnet", source: "botkins-claude" } }), [shout, later("weather")]);
  assert.equal(mode, "claude-gateway");
  assert.deepEqual(tools.map((tool) => tool.name), ["shout", "weather", "tool_search"]);
  assert.deepEqual(always, ["shout", "tool_search"]);
  assert.deepEqual(deferred, ["weather"]);
});

test("tools the workspace already deferred are passed through with their mode", () => {
  const bridge = ["tool_search", "tool_get", "tool_call"].map((name) => defineTool(name, { description: name, parameters: object(), handler: () => "" }));
  assert.equal(sessionTools(spec([shout, ...bridge])).mode, "bridge");
  assert.equal(sessionTools(spec([shout, bridge[0]])).mode, "claude-gateway");
});
