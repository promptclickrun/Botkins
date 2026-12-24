import { createHash } from "node:crypto";
import { clone, expand, load, rep, run, write } from "../lib.mjs";

// Images only. The JavaScript host also cleared tool results by itself, at a size and after a rest. This host
// never does (fit.rs, whole_results.rs), so what is recorded here is the JavaScript's image limit on its own.
const { BotkinsContexts, capBotkinsImages } = await load("harness/botkins-context.mjs");

const PNG = { type: "base64", media_type: "image/png", data: "AAAA" };
/** One tool call and its result, in a format's own words. */
function exchange(api, id, { tool = "read", args = { filePath: "/f" + id }, text = rep("line of output\n", 140), images = 0, mark = false, plain = false }) {
  const argText = JSON.stringify(args);
  const parts = (kind) => [{ type: kind === "chat" ? "text" : kind === "responses" ? "input_text" : "text", text, ...(mark && { cache_control: { type: "ephemeral" } }) }, ...Array.from({ length: images }, () => (kind === "messages" ? { type: "image", source: PNG } : kind === "responses" ? { type: "input_image", image_url: "data:image/png;base64,AAAA" } : { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }))];
  if (api === "messages") return [{ role: "assistant", content: [{ type: "text", text: "calling" }, { type: "tool_use", id, name: tool, input: args }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: plain ? text : parts("messages") }] }];
  if (api === "responses") return [{ type: "function_call", call_id: id, name: tool, arguments: argText }, { type: "function_call_output", call_id: id, output: plain ? text : parts("responses") }];
  return [{ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: tool, arguments: argText } }] }, { role: "tool", tool_call_id: id, content: plain ? text : parts("chat") }];
}
const head = (api) => (api === "messages" ? { model: "m", system: "S", messages: [{ role: "user", content: "start" }] } : api === "responses" ? { model: "m", instructions: "S", input: [{ role: "user", content: "start" }] } : { model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "start" }] });
function conversation(api, specs) {
  const body = head(api);
  const list = api === "responses" ? body.input : body.messages;
  for (const [id, spec] of specs) list.push(...exchange(api, id, spec));
  return body;
}
const kinds = [
  ["c1", { tool: "read", args: { filePath: "/a" } }], ["c2", { tool: "bash", args: { command: "ls   -la\n  /tmp" }, text: rep("out ", 500) }], ["c3", { tool: "read", args: { path: "/a", offset: 5, limit: 10 } }],
  ["c4", { tool: "grep", args: { pattern: "foo", path: "/src" } }], ["c5", { tool: "find", args: { pattern: "*.rs" } }], ["c6", { tool: "ls", args: { path: "/x" } }], ["c7", { tool: "node_exec", args: { command: "node -e 1" } }],
  ["c8", { tool: "bash", args: { command: "x" }, text: "tiny" }], ["c9", { tool: "read", args: { filePath: "/b" }, mark: true }], ["c10", { tool: "other" }], ["c11", { tool: "read", args: { filePath: "/a" } }], ["c12", { tool: "bash", args: "not json", text: rep("Full output saved to: /tmp/o.txt ", 60) }],
  ["c13", { tool: "x", args: {}, plain: true, text: rep("plain text ", 300) }], ["c14", { tool: "read", args: { filePath: "/z" } }], ["c15", { tool: "read", args: { filePath: "/y" } }], ["c16", { tool: "read", args: { filePath: "/w" } }], ["c17", { tool: "read", args: { filePath: "/v" } }], ["c18", { tool: "read", args: { filePath: "/u" } }],
];
const MIN = 60_000;
const T0 = 1_700_000_000_000;
const scenarios = [];
const play = (name, api, settings, steps, extra = {}) => scenarios.push({ name, api, settings, steps, extra });

for (const api of ["messages", "responses", "chat"]) {
  play("cold-sweep-" + api, api, null, [
    { specs: kinds.slice(0, 10), now: T0 },
    { specs: kinds.slice(0, 12), now: T0 + 6 * MIN },
    { specs: kinds.slice(0, 14), now: T0 + 7 * MIN },
    { specs: kinds.slice(0, 14), now: T0 + 13 * MIN, warming: true },
    { specs: kinds.slice(0, 16), now: T0 + 20 * MIN, retention: "long" },
    { specs: kinds.slice(0, 18), now: T0 + 90 * MIN, retention: "long" },
  ]);
  play("images-" + api, api, null, [
    { specs: kinds.slice(0, 6).map(([id, s]) => [id, { ...s, text: "see", images: 1 }]), now: T0 },
    { specs: kinds.slice(0, 12).map(([id, s]) => [id, { ...s, text: "see", images: 1 }]), now: T0 + MIN },
    { specs: kinds.slice(0, 14).map(([id, s]) => [id, { ...s, text: "see", images: 2 }]), now: T0 + 2 * MIN },
    { specs: kinds.slice(2, 14).map(([id, s]) => [id, { ...s, text: "see", images: 1 }]), now: T0 + 3 * MIN },
  ]);
  play("trigger-" + api, api, { contextWindow: 40000, compaction: { triggerPercent: 60, keepPercent: 15 } }, [
    { specs: kinds.slice(0, 9).map(([id, s]) => [id, { ...s, text: rep("0123456789", 2200) }]), now: T0 },
    { specs: kinds.slice(0, 12).map(([id, s]) => [id, { ...s, text: rep("0123456789", 2200) }]), now: T0 + MIN },
    { specs: kinds.slice(0, 14).map(([id, s]) => [id, { ...s, text: rep("0123456789", 2200) }]), now: T0 + 2 * MIN },
  ]);
  play("rebuilt-" + api, api, { contextWindow: 1000000 }, [
    { specs: kinds.slice(0, 12), now: T0 },
    { specs: kinds.slice(0, 13), now: T0 + 6 * MIN },
    { specs: kinds.slice(0, 8), now: T0 + 7 * MIN },
    { specs: kinds.slice(0, 15), now: T0 + 14 * MIN },
  ]);
  play("stateless-" + api, api, null, [
    { specs: kinds.slice(0, 14).map(([id, s]) => [id, { ...s, images: 1 }]), now: T0, stateless: true },
    { specs: kinds.slice(0, 14).map(([id, s]) => [id, { ...s, images: 1 }]), now: T0 + 10 * MIN, stateless: true },
  ]);
  play("settings-" + api, api, { contextWindow: "big", compaction: { triggerPercent: "x" } }, [
    { specs: kinds.slice(0, 12), now: T0 },
    { specs: kinds.slice(0, 12), now: T0 + 6 * MIN },
  ]);
}
play("odd-bodies", "messages", null, [{ body: null, now: T0 }, { body: 5, now: T0 }, { body: {}, now: T0 }, { body: { messages: "x" }, now: T0 }, { body: { messages: [null, 5, { role: "user", content: [null, { type: "tool_result" }, { type: "tool_result", tool_use_id: "q", content: null }] }] }, now: T0 + 6 * MIN }]);

const out = [];
for (const scenario of scenarios) {
  const contexts = new BotkinsContexts();
  const bridge = "botkins-0123456789abcdef";
  if (scenario.settings) contexts.set(bridge, clone(scenario.settings));
  const state = contexts.state(bridge);
  const log = [];
  for (const step of scenario.steps) {
    const input = "body" in step ? step.body : conversation(scenario.api, step.specs);
    const body = expand(clone(input) ?? null);
    const target = step.stateless ? null : state;
    const evicted = target?.images.evicted.size;
    const result = run(() => {
      const imagesLeftOut = capBotkinsImages(body, scenario.api, target?.images ?? null);
      return { imagesLeftOut, changed: target ? target.images.evicted.size !== evicted : false };
    });
    const whole = JSON.stringify(body);
    log.push({ in: { ...("body" in step ? { body: input } : { specs: step.specs }), now: step.now, warming: step.warming ?? false, retention: step.retention ?? "short", stateless: step.stateless ?? false }, out: { result, body: { length: whole.length, sha: createHash("sha256").update(whole).digest("hex").slice(0, 16) }, evicted: [...state.images.evicted] } });
  }
  out.push({ name: scenario.name, api: scenario.api, settings: scenario.settings, bridge, log });
}
write("fit-scenarios", out);
