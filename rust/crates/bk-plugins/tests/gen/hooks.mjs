// Standalone hooks (hooks.mjs): what is saved, how conditions match, and a store run through scripted operations.
import { mkdirSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expandDeep, flat, mod, run, shrink, write } from "./lib.mjs";

const hk = await mod("hooks.mjs");
const rt = await mod("plugin-runtime.mjs");

// What the generator's own environment says to a hook: a fixed set, so that the answer is the same on every computer.
for (const name of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "SystemRoot", "COMSPEC", "ComSpec", "PATHEXT", "WINDIR", "BOTKINS_SOCKET", "BOTKINS_DATA_DIR"]) delete process.env[name];
Object.assign(process.env, { PATH: "/usr/bin:/bin", HOME: "/home/me", LANG: "en_US.UTF-8", BOTKINS_SOCKET: "/run/botkins.sock", BOTKINS_DATA_DIR: "/data/botkins", BOTKINS_SECRET_KEY: "must-not-pass", ANOTHER: "x" });
const hostEnv = { PATH: "/usr/bin:/bin", HOME: "/home/me", LANG: "en_US.UTF-8", BOTKINS_SOCKET: "/run/botkins.sock", BOTKINS_DATA_DIR: "/data/botkins" };

const good = { name: "Format", event: "postToolUse", command: "prettier --write $FILE" };
const inputs = [
  [good], [{ ...good, event: "PostToolUse" }], [{ ...good, event: " posttoolusefailure " }], [{ ...good, event: "Stop" }], [{ ...good, event: "UserPromptSubmit" }], [{ ...good, event: "userpromptsubmitted" }], [{ ...good, event: "constructor" }], [{ ...good, event: "nope" }], [{ ...good, event: 5 }], [{ ...good, event: null }], [{ name: "x", command: "c" }],
  [{ ...good, name: "  spaced  " }], [{ ...good, name: "" }], [{ ...good, name: "   " }], [{ ...good, name: "a\nb" }], [{ ...good, name: "a\rb" }], [{ ...good, name: "a\0b" }], [{ ...good, name: "@@repeat:n:80" }], [{ ...good, name: "@@repeat:n:81" }], [{ ...good, name: " @@repeat:n:80 " }], [{ ...good, name: "@@repeat:😀:41" }], [{ ...good, name: 5 }], [{ ...good, name: null }], [{ event: "sessionStart", command: "c" }],
  [{ ...good, command: "" }], [{ ...good, command: "  " }], [{ ...good, command: "a\0b" }], [{ ...good, command: "@@repeat:c:4000" }], [{ ...good, command: "@@repeat:c:4001" }], [{ ...good, command: "@@repeat:😀:2000" }], [{ ...good, command: "@@repeat:😀:2001" }], [{ ...good, command: 5 }], [{ ...good, command: "a\tb\nc" }], [{ ...good, command: "a\rb" }], [{ ...good, command: "a\u202eb" }], [{ ...good, command: "a\u200bb" }], [{ ...good, command: "a\u2028b" }], [{ ...good, command: "a\u00adb" }], [{ ...good, command: "a\u00a0b" }], [{ ...good, command: "a\ufeffb" }], [{ ...good, command: "a\u0085b" }], [{ ...good, command: "a\u007fb" }], [{ ...good, command: "é€😀 ok" }], [{ ...good, command: "a\u3164b" }], [{ ...good, command: "a\ufe0fb" }], [{ ...good, command: "a\u034fb" }], [{ ...good, command: "  keep spaces  " }],
  [{ ...good, conditions: { tools: ["edit", "write*"], files: ["*.ts", "src/**/*.tsx"] } }], [{ ...good, conditions: { tools: [] } }], [{ ...good, conditions: { files: [] } }], [{ ...good, conditions: {} }], [{ ...good, conditions: null }], [{ ...good, conditions: [] }], [{ ...good, conditions: "x" }], [{ ...good, conditions: { tools: ["a"], extra: 1 } }],
  [{ ...good, conditions: { tools: "edit" } }], [{ ...good, conditions: { tools: ["a", "a", " a "] } }], [{ ...good, conditions: { tools: ["@@repeat:a:200"] } }], [{ ...good, conditions: { tools: ["@@repeat:a:201"] } }], [{ ...good, conditions: { tools: ["a\nb"] } }], [{ ...good, conditions: { tools: [""] } }], [{ ...good, conditions: { tools: [5] } }],
  [{ ...good, conditions: { tools: { "@@each": { item: "t{i}", count: 20 } } } }], [{ ...good, conditions: { tools: { "@@each": { item: "t{i}", count: 21 } } } }], [{ ...good, event: "sessionStart", conditions: { tools: ["a"] } }], [{ ...good, event: "sessionStart", conditions: { files: ["a"] } }], [{ ...good, event: "sessionStart", conditions: { tools: [] } }], [{ ...good, event: "preToolUse", conditions: { files: ["*.env"] } }],
  [{ ...good, bots: "all" }], [{ ...good, bots: ["b1", "b2", "b1"] }], [{ ...good, bots: [] }], [{ ...good, bots: "b1" }], [{ ...good, bots: [""] }], [{ ...good, bots: [5] }], [{ ...good, bots: null }], [{ ...good, bots: { "@@each": { item: "b{i}", count: 200 } } }], [{ ...good, bots: { "@@each": { item: "b{i}", count: 201 } } }], [{ ...good, bots: ["@@repeat:b:200"] }], [{ ...good, bots: ["@@repeat:b:201"] }],
  [{ ...good, timeoutSec: 5 }], [{ ...good, timeoutSec: 0 }], [{ ...good, timeoutSec: 0.1 }], [{ ...good, timeoutSec: 0.25 }], [{ ...good, timeoutSec: 100 }], [{ ...good, timeoutSec: -3 }], [{ ...good, timeoutSec: "7" }], [{ ...good, timeoutSec: "abc" }], [{ ...good, timeoutSec: null }], [{ ...good, timeoutSec: true }], [{ ...good, timeoutSec: 1.5 }], [{ ...good, timeoutSec: [] }], [{ ...good, timeoutSec: [4] }], [{ ...good, timeoutSec: " 12 " }], [{ ...good, timeoutSec: "" }], [{ ...good, timeoutSec: "0x10" }], [{ ...good, timeoutSec: "1e1" }],
  [{ ...good, description: "Runs the formatter." }], [{ ...good, description: "" }], [{ ...good, description: null }], [{ ...good, description: "  " }], [{ ...good, description: "a\nb" }], [{ ...good, description: "@@repeat:d:300" }], [{ ...good, description: "@@repeat:d:301" }], [{ ...good, description: 5 }], [{ ...good, description: false }],
  [null], [[]], ["x"], [5], [{}], [{ ...good, id: "x", enabled: false, revision: "r", created: 1, unknown: [1] }],
  [{ description: null }, { name: "Old", event: "postToolUse", command: "old", description: "d", conditions: { tools: ["edit"] }, bots: ["b"], timeoutSec: 3 }], [{ command: "new" }, { name: "Old", event: "postToolUse", command: "old", description: "d", conditions: { tools: ["edit"] }, bots: ["b"], timeoutSec: 3 }],
  [{ event: "sessionStart" }, { name: "Old", event: "postToolUse", command: "old", conditions: { tools: ["edit"] } }], [{ event: "sessionStart", conditions: null }, { name: "Old", event: "postToolUse", command: "old", conditions: { tools: ["edit"] } }], [{ conditions: { files: ["*.md"] } }, { name: "Old", event: "postToolUse", command: "old", conditions: { tools: ["edit"] } }],
  [{}, { name: "Old", event: "postToolUse", command: "old", description: "d", bots: ["b"], timeoutSec: 3 }], [{ bots: null }, { name: "Old", event: "postToolUse", command: "old", bots: ["b"] }], [{ timeoutSec: null }, { name: "Old", event: "postToolUse", command: "old", timeoutSec: 3 }], [{ name: "New" }, { name: "Old", event: "stop", command: "old" }],
];
const normalizeCases = inputs.map(([input, before]) => ({ input, ...(before && { before }), out: run(() => shrink(hk.normalizeHook(expandDeep(input), before ? expandDeep(before) : undefined))) }));

const revisions = [
  { event: "preToolUse", command: "c", timeoutSec: 10 }, { event: "preToolUse", command: "c", timeoutSec: 10, name: "other", bots: ["x"], description: "d" }, { event: "preToolUse", command: "c", conditions: { tools: ["a"] }, timeoutSec: 10 }, { event: "preToolUse", command: "c", conditions: null, timeoutSec: 10 }, { event: "preToolUse", command: "c" },
  { event: "sessionStart", command: "é", timeoutSec: 0.25 }, { event: "agentStop", command: "c\n", timeoutSec: 30, conditions: { tools: ["a", "b"], files: ["*.ts"] } }, {}, { event: 5, command: { a: 1 }, timeoutSec: "x" },
].map((hook) => ({ hook, out: run(() => hk.hookRevision(hook)) }));

const filesOfCases = [
  { path: "a.ts" }, { filePath: "b.ts", file_path: "c.ts", file: "d.ts", filename: "e.ts", target_file: "f.ts", notebook_path: "g.ipynb" }, { path: "" }, { path: 5 }, { paths: ["a", "", 5, "b", "a"], files: ["c", null] }, { paths: "a" }, { path: "a", paths: ["a", "b"] },
  { patchText: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: src/b.ts\n+z\n*** Delete File: old.ts\n*** Move to: new/place.ts\n*** End Patch" }, { patch: "*** Update File:   spaced.ts   \r\n*** Update File: x.ts" }, { input: "*** Update File: in.ts\n  *** Update File: indented.ts\n*** update file: lower.ts" }, { patchText: "*** Update File: a\u2028*** Update File: b\u2029*** Add File: c\r*** Add File: d" },
  { patchText: "*** Update File:  \n*** Update File: ok" }, { patchText: "x*** Update File: no" }, { patchText: 5 }, "{\"path\":\"j.ts\"}", "not json", "[]", "5", "null", "\"x\"", null, 5, [], [1], { },
  { path: "a", patchText: "*** Update File: a" }, { patchText: "*** Update File: é/ü.ts" },
].map((args) => ({ args, out: run(() => hk.filesOf(args)) }));

const hooksFor = [
  { event: "preToolUse", conditions: { tools: ["edit"] } }, { event: "preToolUse", conditions: { tools: ["write*", "Shell"] } }, { event: "postToolUse", conditions: { files: ["*.ts"] } }, { event: "postToolUse", conditions: { files: ["src/**/*.tsx", "docs/*.md"] } }, { event: "postToolUse", conditions: { files: ["./lib/*.js"] } },
  { event: "postToolUse", conditions: { files: ["**/test/*.rs"] } }, { event: "postToolUse", conditions: { files: ["a?c.txt"] } }, { event: "postToolUse", conditions: { files: ["**"] } }, { event: "postToolUse", conditions: { files: ["*"] } }, { event: "postToolUse", conditions: { files: ["a.b+c(d)[e]{f}^$|\\g"] } }, { event: "postToolUse", conditions: { files: ["Ke*", "SS*"] } },
  { event: "postToolUse", conditions: { tools: ["e*"], files: ["*.ts"] } }, { event: "postToolUseFailure", conditions: { tools: ["?dit"] } }, { event: "sessionStart", conditions: { tools: ["edit"] } }, { event: "sessionStart" }, { event: "preToolUse" }, { event: "preToolUse", conditions: {} }, { event: "preToolUse", conditions: { tools: [] } }, { event: "preToolUse", conditions: { files: [] } },
  { event: "postToolUse", conditions: { files: ["é*.ts"] } }, { event: "postToolUse", conditions: { files: ["\u212A*", "\u017F*"] } }, { event: "postToolUse", conditions: { tools: ["EDIT"] } }, { event: "preToolUse", conditions: { tools: ["a**b", "a*/b"] } },
];
const matchInputs = [
  { toolName: "edit", toolArgs: { path: "a.ts" } }, { toolName: "Edit", toolArgs: { path: "src/x/y.tsx" } }, { toolName: "write_file", toolArgs: { path: "docs/readme.md" } }, { toolName: "shell", toolArgs: {} }, { toolName: "SHELL" }, { toolName: null, toolArgs: { path: "a.ts" } }, { toolArgs: { files: ["lib/x.js", "other.txt"] } },
  { toolName: "edit", toolArgs: { path: "lib/x.js" } }, { toolName: "edit", toolArgs: { path: "a/lib/x.js" } }, { toolName: "edit", toolArgs: { path: "deep/er/test/x.rs" } }, { toolName: "edit", toolArgs: { path: "test/x.rs" } }, { toolName: "edit", toolArgs: { path: "abc.txt" } }, { toolName: "edit", toolArgs: { path: "a/c.txt" } }, { toolName: "edit", toolArgs: { path: "a\nc.txt" } },
  { toolName: "edit", toolArgs: { path: "C:\\work\\src\\x\\y.tsx" } }, { toolName: "edit", toolArgs: { path: "a.b+c(d)[e]{f}^$|\\g" } }, { toolName: "edit", toolArgs: { path: "KEY.md" } }, { toolName: "edit", toolArgs: { path: "\u212Aey.md" } }, { toolName: "edit", toolArgs: { path: "\u017Fs.md" } }, { toolName: "edit", toolArgs: { path: "É.ts" } }, { toolName: "edit", toolArgs: "{\"path\":\"j.ts\"}" },
  { toolName: 5, toolArgs: null }, {}, null, undefined, { toolName: "a/b" }, { toolName: "ab" }, { toolName: "a\nb" }, { toolName: "e\ndit" },
].map((input) => (input === undefined ? { undef: true } : { input }));
const matchCases = [];
for (const hook of hooksFor) for (const [i, wrapped] of matchInputs.entries()) if ((i + JSON.stringify(hook).length) % 4 === 0) matchCases.push({ hook, input: wrapped.undef ? { undef: true } : wrapped.input ?? null, out: run(() => hk.matches(hook, wrapped.undef ? undefined : wrapped.input)) });

// carried: what a standalone hook is passed after a plugin's hook answered (through combineHooks)
const carriedCases = [];
const answersForCarry = [undefined, null, {}, { modifiedPrompt: "new prompt" }, { modifiedPrompt: 5 }, { modifiedArgs: { path: "x" } }, { modifiedArgs: "s" }, { modifiedArgs: [1] }, { modifiedResult: "text" }, { modifiedResult: { resultType: "failure", extra: 1 } }, { modifiedResult: 5 }, { modifiedResponse: "reply" }, { modifiedResponse: 5 },
  { modifiedPrompt: "p", modifiedArgs: { a: 1 }, modifiedResult: "r", modifiedResponse: "q", additionalContext: "c" }, { permissionDecision: "deny", modifiedPrompt: "p" }, { permissionDecision: "ask", additionalContext: "c" }];
const baseInputs = [{ prompt: "old", toolArgs: { path: "old" }, arguments: { path: "old" }, toolResult: { textResultForLlm: "was", resultType: "success" } }, { prompt: "old" }, { toolResult: "string" }, { toolResult: [1] }, {}];
for (const answer of answersForCarry) {
  for (const input of baseInputs.slice(0, answer?.modifiedResult !== undefined || answer?.modifiedArgs !== undefined ? 5 : 2)) {
    const seen = [];
    const first = { handlers: { onPreToolUse: async () => answer } };
    const second = { handlers: { onPreToolUse: async (next) => { seen.push(next); return { additionalContext: "second" }; } } };
    const combined = hk.combineHooks(first, second);
    const out = await combined.handlers.onPreToolUse(input, {});
    carriedCases.push({ answer: answer === undefined ? { undef: true } : answer, input, out: out ?? null, seen });
  }
}
const combineShapes = [];
{
  const handler = (answer) => ({ handlers: { onA: async () => answer } });
  const shape = async (name, first, second) => {
    const combined = hk.combineHooks(first, second);
    combineShapes.push({ name, names: combined?.handlers ? Object.keys(combined.handlers) : null, sameAsFirst: combined === first, sameAsSecond: combined === second });
  };
  await shape("both undefined", undefined, undefined); await shape("first empty, second none", { handlers: {} }, undefined); await shape("first none, second has", undefined, handler(1)); await shape("first has, second none", handler(1), undefined); await shape("first empty, second empty", { handlers: {} }, { handlers: {} });
  await shape("first has, second empty", handler(1), { handlers: {} }); await shape("first empty, second has", { handlers: {} }, { handlers: { onB: async () => 1 } }); await shape("disjoint", { handlers: { onA: async () => 1 } }, { handlers: { onB: async () => 1 } }); await shape("overlap", { handlers: { onA: async () => 1, onC: async () => 1 } }, { handlers: { onB: async () => 1, onA: async () => 1 } });
}
const merged = [];
for (const [a, b] of [[{ permissionDecision: "deny" }, { additionalContext: "no" }], [{ additionalContext: "a" }, { additionalContext: "b", permissionDecision: "ask" }], [undefined, { decision: "block", reason: "r" }], [{ decision: "block" }, undefined], [undefined, undefined], [{ permissionDecision: "ask" }, { permissionDecision: "deny" }], [{ modifiedArgs: { a: 1 } }, { modifiedArgs: { b: 2 } }]]) {
  const seen = [];
  const combined = hk.combineHooks({ handlers: { onPreToolUse: async () => a } }, { handlers: { onPreToolUse: async (input) => { seen.push(input); return b; } } });
  merged.push({ a: a ?? { undef: true }, b: b ?? { undef: true }, out: (await combined.handlers.onPreToolUse({ toolName: "t" }, {})) ?? null, seenSecond: seen.length });
}

// ---- the store ----
const dirOf = (root) => join(root, "ws");
const scenarios = [];
const scenario = async (name, ops) => {
  const root = join("/tmp/bk-plugins-golden-hooks", name);
  rmSync(root, { recursive: true, force: true });
  const dir = dirOf(root);
  mkdirSync(dir, { recursive: true });
  const state = { secrets: [], secretsBroken: false, notify: 0, notes: [], scripted: {}, calls: [], sharedStops: null };
  const ws = { dir, notify: () => state.notify++, activeSecrets: () => { if (state.secretsBroken) throw new Error("broken"); return state.secrets; }, plugins: { stopsFor: () => state.sharedStops ?? rt.newStops() }, pluginNote: (chat, line) => state.notes.push([chat, line]) };
  let hooks = new hk.Hooks(ws);
  const makeRun = () => async (command, input, options) => {
    state.calls.push({ command, input, options: { cwd: options.cwd, env: Object.fromEntries(Object.entries(options.env).sort(([a], [b]) => (a < b ? -1 : 1))), timeoutMs: options.timeoutMs, redact: options.redact ? options.redact("<" + (state.secrets[0] ?? "") + ">") : null, redactOverlap: options.redactOverlap ?? null } });
    const list = state.scripted[command];
    const answer = Array.isArray(list) ? (list.length > 1 ? list.shift() : list[0]) : list;
    return answer ?? { output: null, code: 1, stderr: "", ms: 1 };
  };
  hooks.run = makeRun();
  const ids = [];
  const idOf = (n) => ids[n - 1] ?? "hook_unknown";
  const unhook = (value) => (value && typeof value === "object" && !Array.isArray(value) && "$hook" in value ? idOf(value.$hook) : Array.isArray(value) ? value.map(unhook) : value);
  const results = [];
  for (const op of ops) {
    const out = { op: op.op };
    try {
      switch (op.op) {
        case "create": { const row = hooks.create(expandDeep(op.input), { by: op.by, source: op.source }); ids.push(row.id); out.out = row; break; }
        case "fill": for (let i = 0; i < op.count; i++) ids.push(hooks.create({ name: "n" + i, event: "sessionStart", command: "c" + i }).id); break;
        case "update": out.out = hooks.update(op.hook ? idOf(op.hook) : op.id, expandDeep(op.patch)); break;
        case "enable": out.out = hooks.setEnabled(idOf(op.hook), op.enabled); break;
        case "remove": out.out = hooks.remove(op.hook ? idOf(op.hook) : op.id); break;
        case "runs": out.out = hooks.runs(op.hook ? idOf(op.hook) : op.id, op.limit); break;
        case "get": out.out = hooks.get(op.hook ? idOf(op.hook) : op.id); break;
        case "list": out.out = hooks.list(); break;
        case "forBot": out.out = hooks.forBot(op.bot).map((row) => row.id); break;
        case "script": for (const [command, answer] of Object.entries(op.answers)) state.scripted[command] = structuredClone(expandDeep(answer)); break;
        case "secrets": state.secrets = op.value ?? []; state.secretsBroken = op.value === null; break;
        case "sharedStops": state.sharedStops = op.on ? rt.newStops() : null; break;
        case "test": out.out = await hooks.test(idOf(op.hook), op.sample ? expandDeep(op.sample) : undefined); break;
        case "session": {
          const session = hooks.session({ id: op.bot }, { id: op.chat }, { hookChain: (op.chain ?? []).map(idOf) });
          out.out = { ids: session?.ids ?? null, names: session ? Object.keys(session.handlers) : null, calls: [] };
          for (const call of op.calls ?? []) {
            const handler = session?.handlers[call.handler];
            const input = expandDeep(call.input);
            out.out.calls.push({ ...call, out: handler ? ((await handler(input)) ?? null) : "no handler" });
          }
          break;
        }
        case "reopen": { hooks = new hk.Hooks(ws); hooks.run = makeRun(); out.out = { list: hooks.list(), runs: ids.map((id) => { try { return hooks.runs(id); } catch (error) { return { error: error.message }; } }) }; break; }
        case "files": out.out = { hooks: existsSync(hooks.file) ? readFileSync(hooks.file, "utf8") : null, runs: existsSync(hooks.runsFile) ? readFileSync(hooks.runsFile, "utf8") : null, dir: readdirSync(dir).filter((n) => !n.endsWith(".jsonl") && n !== "hooks.json").sort(), data: (existsSync(join(dir, ".botkins-hook-data")) ? readdirSync(join(dir, ".botkins-hook-data")) : []).map((name) => ids.indexOf(name) + 1).sort((a, b) => a - b) }; break;
        case "reopenStats": { hooks = new hk.Hooks(ws); hooks.run = makeRun(); out.out = { count: hooks.list().length, runCounts: hooks.list().map((row) => row.runCount), last: hooks.list().map((row) => row.lastRun?.outcome ?? null) }; break; }
        case "filesStats": { const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : null); out.out = { hooksLines: lines(hooks.file), runsLines: lines(hooks.runsFile), hooksBytes: existsSync(hooks.file) ? readFileSync(hooks.file, "utf8").length : null }; break; }
        case "stateStats": out.out = { notify: state.notify, revision: hooks.revision, generation: hooks.generation, calls: state.calls.splice(0).length }; break;
        case "state": out.out = { notify: state.notify, notes: state.notes, revision: hooks.revision, generation: hooks.generation, calls: state.calls.splice(0) }; break;
        case "chain": out.out = hooks.chainOf(op.token) ?? null; break;
        case "call": out.out = await hk.hookHandlers(hooks)[op.method](...(op.args ?? []).map(unhook)); break;
        case "writeFile": writeFileSync(join(dir, op.name), op.text); break;
        case "dataDir": out.out = hooks.dataDir(idOf(op.hook)); break;
        default: throw new Error("unknown op " + op.op);
      }
    } catch (error) {
      out.error = error.message;
    }
    results.push(out);
  }
  const tokens = { hook: new Map(), uuid: new Map() };
  const text = flat(JSON.stringify(results).replaceAll(root, "<root>"), tokens);
  scenarios.push({ name, ops, results: JSON.parse(text) });
};
import { writeFileSync } from "node:fs";

const cmd = (extra) => ({ name: "Fmt", event: "postToolUse", command: "fmt", ...extra });
await scenario("crud", [
  { op: "create", input: cmd() }, { op: "create", input: cmd({ name: "Second", description: "d", bots: ["b1"], timeoutSec: 3, enabled: false, conditions: { files: ["*.ts"] } }), by: "bot-x", source: { listing: "market/x" } }, { op: "create", input: { ...cmd(), name: "" } }, { op: "create", input: cmd({ event: "stop" }), source: "str" }, { op: "create", input: null },
  { op: "list" }, { op: "get", hook: 1 }, { op: "get", id: "nope" }, { op: "update", hook: 1, patch: { name: "Renamed" } }, { op: "update", hook: 1, patch: { command: "new", timeoutSec: 99 } }, { op: "update", hook: 2, patch: { description: null } }, { op: "update", hook: 2, patch: { description: "" , conditions: null } },
  { op: "update", hook: 2, patch: { conditions: { tools: ["a"] }, event: "preToolUse" } }, { op: "update", hook: 2, patch: { event: "sessionStart" } }, { op: "update", hook: 2, patch: { enabled: true, id: "evil", revision: "x", created: 5, by: "z", source: 1 } }, { op: "update", hook: 1, patch: 5 }, { op: "update", hook: 1, patch: { bots: [] } }, { op: "update", id: "nope", patch: {} },
  { op: "enable", hook: 1, enabled: false }, { op: "enable", hook: 1, enabled: true }, { op: "enable", id: "x", enabled: true }, { op: "forBot", bot: "b1" }, { op: "forBot", bot: "b2" }, { op: "update", hook: 1, patch: { enabled: false } }, { op: "forBot", bot: "b1" }, { op: "files" }, { op: "state" },
  { op: "dataDir", hook: 1 }, { op: "remove", hook: 1 }, { op: "remove", hook: 1 }, { op: "list" }, { op: "files" }, { op: "state" },
  { op: "call", method: "hooks.list" }, { op: "call", method: "hooks.create", args: [cmd({ name: "Via call" })] }, { op: "call", method: "hooks.update", args: [{ $hook: 4 }, { name: "Via call 2" }] }, { op: "call", method: "hooks.setEnabled", args: [{ $hook: 4 }, "yes"] }, { op: "call", method: "hooks.runs", args: [{ $hook: 4 }, 0] }, { op: "call", method: "hooks.remove", args: [{ $hook: 4 }] },
  { op: "fill", count: 200 }, { op: "create", input: cmd() }, { op: "filesStats" },
]);
const ok = (extra = {}) => ({ output: "", code: 0, ms: 12, stderr: "", ...extra });
await scenario("runs", [
  { op: "create", input: cmd({ name: "Guard", event: "preToolUse", command: "guard", conditions: { tools: ["edit"], files: ["*.env"] } }) }, { op: "create", input: cmd({ name: "All", event: "preToolUse", command: "all", bots: "all" }) }, { op: "create", input: cmd({ name: "Mine", event: "userPromptSubmitted", command: "prompt", bots: ["b1"], timeoutSec: 2.5 }) },
  { op: "secrets", value: ["s3cret-value", "tiny", "abc"] },
  { op: "script", answers: {
    guard: [ok({ output: '{"permissionDecision":"deny","permissionDecisionReason":"no s3cret-value"}\n' }), ok({ output: "printed but no json\n" }), { output: null, code: 2, stderr: "bad s3cret-value here\n", ms: 5 }, { output: null, code: 3, stderr: "tail of a long\nerror", stderrCut: true, ms: 6 }, { output: null, code: null, timedOut: true, stderr: "", ms: 2500 }, { output: null, code: null, error: "spawn /bin/sh ENOENT", stderr: "", ms: 1 }, { output: null, code: 1, stderr: "", ms: 1 }, ok({ output: "   \n" }), ok({ output: '{"additionalContext":"x","modifiedArgs":{"a":1}}' }), { output: null, code: 7, stderr: "@@repeat:e:1500", ms: 1 }, { output: null, code: 7, stderr: "@@repeat:line\n:300", stderrCut: true, ms: 1 }],
    all: [ok({ output: '{"permissionDecision":"ask"}' })], prompt: [ok({ output: '{"modifiedPrompt":"changed","additionalContext":"ctx","decision":"block","reason":"r"}' })],
  } },
  { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 1 }, { op: "test", hook: 2, sample: { toolName: "write", botkinsTest: false, extra: 1 } }, { op: "test", hook: 3 },
  { op: "state" }, { op: "runs", hook: 1, limit: 4 }, { op: "runs", hook: 1, limit: 3 }, { op: "runs", hook: 1, limit: "2" }, { op: "runs", hook: 1, limit: 0 }, { op: "runs", hook: 1, limit: -5 }, { op: "runs", hook: 1, limit: 6 }, { op: "runs", hook: 1, limit: 2.9 }, { op: "runs", id: "nope" },
  { op: "secrets", value: null }, { op: "test", hook: 2 }, { op: "test", hook: 1 }, { op: "secrets", value: [] },
  { op: "session", bot: "b1", chat: "c1", calls: [
    { handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: ".env" } } }, { handler: "onPreToolUse", input: { toolName: "read", toolArgs: { path: ".env" } } }, { handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: "a.ts" }, workingDirectory: "/tmp" } }, { handler: "onUserPromptSubmitted", input: { prompt: "hi", chatId: "mine", botId: "other" } }, { handler: "onSessionStart", input: {} },
  ] },
  { op: "session", bot: "b2", chat: "c2", calls: [{ handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: ".env" } } }, { handler: "onUserPromptSubmitted", input: { prompt: "x" } }] }, { op: "session", bot: "b3", chat: "", calls: [] },
  { op: "session", bot: "b1", chat: "c1", chain: [2], calls: [{ handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: ".env" } } }, { handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: ".env" } } }, { handler: "onPreToolUse", input: { toolName: "edit", toolArgs: { path: ".env" } } }] },
  { op: "state" }, { op: "files" }, { op: "reopen" }, { op: "chain", token: "nope" }, { op: "remove", hook: 3 }, { op: "files" },
]);
await scenario("repeated-skips", [
  { op: "create", input: cmd({ name: "Loop", event: "agentStop", command: "loop" }) }, { op: "create", input: cmd({ name: "Pre", event: "preToolUse", command: "pre" }) }, { op: "script", answers: { loop: [ok({ output: '{"decision":"block","reason":"again"}' })], pre: [ok()] } },
  { op: "session", bot: "b", chat: "c", chain: [1], calls: [{ handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }] },
  { op: "session", bot: "b", chat: "c2", chain: [1], calls: [{ handler: "onAgentStop", input: {} }] }, { op: "session", bot: "b", chat: "c", chain: [2], calls: [{ handler: "onPreToolUse", input: { toolName: "x" } }, { handler: "onPreToolUse", input: { toolName: "x" } }] },
  { op: "list" }, { op: "files" }, { op: "state" },
]);
await scenario("stops", [
  { op: "create", input: cmd({ name: "Stopper", event: "agentStop", command: "stop" }) }, { op: "create", input: cmd({ name: "Stopper2", event: "agentStop", command: "stop2" }) }, { op: "create", input: cmd({ name: "Quiet", event: "agentStop", command: "quiet" }) },
  { op: "script", answers: { stop: [ok({ output: '{"decision":"block","reason":"keep going"}' })], stop2: [ok({ output: '{"decision":"block","reason":"me too"}' })], quiet: [ok({ output: '{"reason":"just a note"}' })] } },
  { op: "session", bot: "b", chat: "c", calls: [{ handler: "onAgentStop", input: { stopHookActive: false } }, { handler: "onAgentStop", input: { stopHookActive: true } }, { handler: "onAgentStop", input: { stopHookActive: true } }, { handler: "onAgentStop", input: { stopHookActive: true } }, { handler: "onAgentStop", input: { stopHookActive: false } }, { handler: "onAgentStop", input: {} }] },
  { op: "sharedStops", on: true }, { op: "session", bot: "b", chat: "c", calls: [{ handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }] }, { op: "session", bot: "b", chat: "c", calls: [{ handler: "onAgentStop", input: {} }, { handler: "onAgentStop", input: {} }] },
  { op: "state" }, { op: "list" },
]);
const events = ["sessionStart", "userPromptSubmitted", "preToolUse", "postToolUse", "postToolUseFailure", "agentStop", "subagentStart", "subagentStop", "sessionEnd", "errorOccurred"];
await scenario("samples", [
  ...events.map((event) => ({ op: "create", input: cmd({ name: event, event, command: event }) })), { op: "script", answers: Object.fromEntries(events.map((event) => [event, [ok({ output: '{"additionalContext":"x"}' })]])) },
  ...events.map((_, i) => ({ op: "test", hook: i + 1 })), { op: "test", hook: 3, sample: { toolName: "other", toolArgs: "x", timestamp: "fixed" } }, { op: "state" },
]);
await scenario("history-cap", [
  { op: "create", input: cmd({ name: "Busy", event: "sessionStart", command: "busy" }) }, { op: "script", answers: { busy: [ok()] } },
  { op: "fill", count: 0 }, ...Array.from({ length: 60 }, () => ({ op: "test", hook: 1 })), { op: "runs", hook: 1, limit: 2 }, { op: "filesStats" }, { op: "reopenStats" }, { op: "stateStats" },
]);
await scenario("reload-damaged", [
  { op: "writeFile", name: "hooks.json", text: JSON.stringify([{ id: "hook_aaaaaaaaaaaaaaaa", name: "Ok", event: "sessionStart", command: "c", enabled: true }, { id: 5, command: "c" }, { id: "hook_bbbbbbbbbbbbbbbb" }, null, "x", { id: "hook_cccccccccccccccc", command: "c" }]) },
  { op: "writeFile", name: "hook-runs.jsonl", text: ['{"hookId":"hook_aaaaaaaaaaaaaaaa","outcome":"ok","ms":1}', "not json", '{"hookId":5}', "[]", "", '{"hookId":"hook_gone","outcome":"ok"}', '{"hookId":"hook_aaaaaaaaaaaaaaaa","outcome":"failed","ms":2}'].join("\n") },
  { op: "reopen" }, { op: "list" }, { op: "files" },
  { op: "writeFile", name: "hooks.json", text: "{not json" }, { op: "reopen" }, { op: "list" },
  { op: "writeFile", name: "hooks.json", text: '{"a":1}' }, { op: "reopen" }, { op: "list" },
]);

write("hooks", {
  events: hk.HOOK_EVENTS, toolEvents: [...hk.TOOL_EVENTS], capability: hk.HOOKS_CAPABILITY, methods: hk.HOOK_METHODS, limits: hk.HOOK_LIMITS, kept: hk.HOOK_RUNS_KEPT,
  hostEnv,
  event: ["userpromptsubmit", "STOP", " PostToolUseFailure ", "sessionstart", "x", "", null, 5, "constructor", "__proto__", "toString"].map((value) => ({ value, out: (() => { const out = hk.hookEvent(value); return typeof out === "string" || out === null ? out : "<not a name>"; })() })),
  normalize: normalizeCases, revision: revisions, filesOf: filesOfCases, matches: matchCases, carried: carriedCases, combine: combineShapes, merged,
  scenarios,
});
