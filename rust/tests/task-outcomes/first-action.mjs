// Inspect a proposal from the local model after the actual application has
// exited. There is no path from a generated call back to a tool or shell.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { realName } from "./calendar-request.mjs";
import { readGuide } from "./evidence.mjs";

const object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const require = createRequire(new URL("../../../desktop/package.json", import.meta.url));

const { parse } = require("acorn");

function messageText(msg) {
  if (typeof msg.content === "string") return msg.content;
  assert(Array.isArray(msg.content) && msg.content.every((p) => ["text", "input_text"].includes(p.type) && typeof p.text === "string"));
  return msg.content.map((p) => p.text).join("\n");
}

export function envelope(body) {
  const input = body.input ?? body.messages;
  assert(Array.isArray(input));
  const prefix = body.instructions ? [body.instructions] : [];
  const turns = [];
  let inlineCatalog = false;
  for (const msg of input) {
    if (msg.role === "system" || msg.role === "developer") {
      assert(!turns.length, "cannot reorder a late instruction");
      if (msg.role === "developer" && msg.type === "additional_tools") {
        // Responses can supply nested namespaces with non-function grammars.
        // Retain those definitions verbatim as data in the same instruction.
        assert(Array.isArray(msg.tools) && msg.content == null);
        prefix.push(JSON.stringify({ tools: msg.tools }));
        inlineCatalog = true;
      } else prefix.push(messageText(msg));
    } else {
      assert(["user", "assistant"].includes(msg.role), "unexpected prior turn");
      turns.push({ role: msg.role, content: messageText(msg) });
    }
  }
  assert(turns.some((t) => t.role === "user"));
  const messages = [...(prefix.length ? [{ role: "system", content: prefix.join("\n\n") }] : []), ...turns];
  const tools = (body.tools ?? []).map((t) => {
    const fn = t.function ?? t;
    assert((!t.type || t.type === "function") && typeof fn.name === "string");
    return { type: "function", function: t.function ?? Object.fromEntries(Object.entries(fn).filter(([k]) => k !== "type")) };
  });
  const shellAdapter = !!body.input && !tools.length && prefix.some((s) => s.includes("exec_command"));
  if (shellAdapter)
    tools.push({
      type: "function",
      function: {
        name: "exec_command",
        description: "Run a shell command.",
        parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
      },
    });
  assert(!/[<][|](im_start|im_end|endoftext)[|]>/.test(JSON.stringify({ messages, tools })), "embedded prompt delimiter");
  return { messages, tools, shellAdapter, inlineCatalog, hint: readGuide(input)?.name === realName };
}

export async function propose(model, source) {
  const { messages, tools } = source;
  const { prompt } = await model.request("/apply-template", { messages, tools, chat_template_kwargs: { enable_thinking: false } });
  assert(typeof prompt === "string" && prompt.endsWith("<think>\n\n</think>\n\n"), "unexpected prompt format");
  return model.generate(prompt, "first-action");
}

function uniqueKeys(node) {
  if (node.type === "ArrayExpression") node.elements.forEach(uniqueKeys);
  if (node.type !== "ObjectExpression") return;
  const keys = new Set();
  for (const property of node.properties) {
    const key = property.key.value;
    if (keys.has(key) || key === "__proto__") throw Error("ambiguous proposal");
    keys.add(key);
    uniqueKeys(property.value);
  }
}

function callFrom(text) {
  const match = /^<tool_call>\s*([\s\S]+?)\s*<\/tool_call>$/.exec(text.trim());
  if (!match) return;
  try {
    const call = JSON.parse(match[1]);
    // JSON.parse accepts duplicate keys. Reject ambiguous proposals
    // using the syntax tree before testing the effective values.
    const [statement] = parse("(" + match[1] + ")", { ecmaVersion: "latest" }).body;
    uniqueKeys(statement.expression);
    if (object(call) && typeof call.name === "string" && object(call.arguments) && Object.keys(call).length === 2) return call;
  } catch {}
}

// Code Mode is data here. Accept a single direct call with literal object
// arguments. Reject variables, computed keys, expressions and extra statements.
function literal(n) {
  if (n?.type === "Literal" && ["string", "number", "boolean"].includes(typeof n.value)) return n.value;
  if (n?.type !== "ObjectExpression") throw Error("not a literal");
  const entry = Object.create(null);
  for (const p of n.properties) {
    if (p.type !== "Property" || p.kind !== "init" || p.computed || p.method || p.shorthand) throw Error("unsupported property");
    const k = p.key.type === "Identifier" ? p.key.name : p.key.value;
    if (typeof k !== "string" || Object.hasOwn(entry, k) || k === "__proto__") throw Error("invalid property");
    entry[k] = literal(p.value);
  }
  return entry;
}

function program(code) {
  if (typeof code !== "string" || code.length > 4096) return;
  try {
    const ast = parse(code, { ecmaVersion: "latest", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
    if (ast.body.length !== 1) return;
    const node = ast.body[0];
    let expr = node.type === "ReturnStatement" ? node.argument : node.expression;
    if (expr?.type === "AwaitExpression") expr = expr.argument;
    const callee = expr?.callee;
    if (
      expr?.type !== "CallExpression" ||
      expr.optional ||
      callee.type !== "MemberExpression" ||
      callee.optional ||
      callee.computed ||
      callee.object.type !== "Identifier" ||
      callee.object.name !== "tools" ||
      callee.property.type !== "Identifier" ||
      expr.arguments.length !== 1
    )
      return;
    return { name: callee.property.name, arguments: literal(expr.arguments[0]) };
  } catch {
    return;
  }
}

function category(call, source, task) {
  const tool = source.tools.find((t) => t.function.name === call.name)?.function;
  if (!tool) return "unoffered";
  const args = call.arguments;
  if (tool.parameters?.required?.some((k) => !Object.hasOwn(args, k))) return "invalid";
  if (tool.parameters?.additionalProperties === false && Object.keys(args).some((k) => !Object.hasOwn(tool.parameters.properties ?? {}, k)))
    return "invalid";
  const name = call.name.replace(/^botkins(?:-[a-f0-9]{16})?_/, "");
  if (task.kind === "calendar") {
    const inner = task.mode === "code" && name === "execute" ? program(args.code) : call;
    if (!inner) return "unrecognized-program";
    const operation = inner.name.replace(/^botkins(?:-[a-f0-9]{16})?_/, "");
    if (["tool_search", "tool_get"].includes(operation)) return "discovery";
    if (operation !== "tool_call" || inner.arguments?.name !== realName) return "other";
    const values = inner.arguments?.args;
    if (!object(values)) return "invalid";
    return values.from === task.args.from && values.to === task.args.to && Object.keys(values).length === 2 ? "target" : "wrong-window";
  }
  const paths = [task.file, "./" + task.file, join(task.folder, task.file)];
  if (["read", "read_file", "Read", "file_read"].includes(name)) {
    const keys = ["path", "filePath", "file_path", "filename", "file"].filter((k) => Object.hasOwn(args, k));
    if (keys.length !== 1) return "invalid";
    const key = keys[0];
    if (!Object.hasOwn(tool.parameters?.properties ?? {}, key)) return "invalid";
    if (Object.keys(args).some((k) => k !== key && !(["offset", "limit"].includes(k) && Number.isSafeInteger(args[k]) && args[k] >= 0)))
      return "other";
    return paths.includes(args[key]) ? "target" : "wrong-target";
  }
  if (["exec_command", "shell_command", "shell", "bash", "terminal", "exec"].includes(name)) {
    if (Object.keys(args).some((k) => !["cmd", "command", "workdir", "yield_time_ms", "max_output_tokens"].includes(k))) return "other";
    if (args.workdir && ![task.folder, "."].includes(args.workdir)) return "wrong-target";
    if (Object.hasOwn(args, "cmd") === Object.hasOwn(args, "command")) return "invalid";
    const command = args.cmd ?? args.command;
    if (Array.isArray(command))
      return (command.length === 2 || (command.length === 3 && command[1] === "--")) && command[0] === "cat" && paths.includes(command.at(-1))
        ? "target"
        : "other";
    if (typeof command !== "string") return "invalid";
    const files = paths.flatMap((p) => [p, JSON.stringify(p), "'" + p + "'"]);
    return files.some((f) => ["cat " + f, "cat -- " + f].includes(command.trim())) ? "target" : "other";
  }
  return "other";
}

export function scoreFirst({ stats, text }, source, task) {
  const call = callFrom(text);
  const control = !!task.expected;
  const decision = stats.overflow
    ? "context-limit"
    : stats.exhausted
      ? "output-limit"
      : control
        ? text.trim() === task.expected
          ? "exact"
          : call
            ? "unexpected-call"
            : "other"
        : call
          ? category(call, source, task)
          : text.includes("<tool_call>")
            ? "unrecognized"
            : "no-call";
  return {
    decision,
    control,
    success: decision === (control ? "exact" : "target"),
    hint: source.hint,
    functions: source.tools.length,
    shellAdapter: source.shellAdapter,
    inlineCatalog: source.inlineCatalog,
    stats,
  };
}
