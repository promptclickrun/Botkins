// Standalone hooks (desktop/hooks.mjs): saved, matched, run and logged like a plugin's hooks, with
// no plugin. Every command here is a fixture written into a temporary folder; no person's hook runs.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { combineHooks, filesOf, Hooks, HOOK_EVENTS, hookRevision, matches, normalizeHook } from "../desktop/hooks.mjs";
import { newStops, pluginSession } from "../desktop/plugin-runtime.mjs";

const root = mkdtempSync(join(tmpdir(), "botkins-hooks-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const SECRET = "sk-live-0123456789abcdef";

function workspace({ bots = ["b1", "b2"], secrets = [SECRET] } = {}) {
  const dir = join(root, "ws-" + ++n);
  mkdirSync(dir, { recursive: true });
  const notes = [];
  const ws = {
    dir,
    state: { bots: bots.map((id) => ({ id, name: id.toUpperCase() })) },
    notified: 0,
    notify() { this.notified++; },
    activeSecrets: () => secrets,
    pluginNote: (chatId, line) => notes.push({ chatId, line }),
    plugins: { stops: new Map(), stopsFor(id) { if (!this.stops.has(id)) this.stops.set(id, newStops()); return this.stops.get(id); } },
  };
  return { ws, notes };
}

/** A node script hook that logs what it was told to $HOOK_DATA/seen.jsonl and prints `answer`. */
function script(dir, name, body) {
  const file = join(dir, name + ".mjs");
  writeFileSync(file, body);
  return JSON.stringify(process.execPath) + " " + JSON.stringify(file);
}
const echo = (dir, answer = {}) => script(dir, "echo-" + ++n, [
  'import { appendFileSync } from "node:fs";',
  'let d = ""; process.stdin.on("data", (b) => (d += b)).on("end", () => {',
  '  appendFileSync(process.env.HOOK_DATA + "/seen.jsonl", d + "\\n");',
  "  console.log(" + JSON.stringify(JSON.stringify(answer)) + ");",
  "});",
].join("\n"));

test("normalizeHook validates events, conditions, scope and timeouts", () => {
  assert.deepEqual(HOOK_EVENTS.slice(0, 3), ["sessionStart", "userPromptSubmitted", "preToolUse"]);
  const hook = normalizeHook({ name: " Format ", event: "PostToolUse", command: "prettier --write", conditions: { tools: ["edit", "write"], files: ["*.ts"] }, bots: "all", timeoutSec: 99 });
  assert.equal(hook.name, "Format");
  assert.equal(hook.event, "postToolUse");
  assert.equal(hook.timeoutSec, 30);
  assert.deepEqual(hook.conditions, { tools: ["edit", "write"], files: ["*.ts"] });
  assert.throws(() => normalizeHook({ name: "x", event: "Notification", command: "true" }), /event/);
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "" }), /command/);
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "a\0b" }), /command/);
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "x".repeat(4001) }), /command/);
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "true", conditions: { tools: ["edit"] } }), /tool events/);
  assert.throws(() => normalizeHook({ name: "x", event: "preToolUse", command: "true", bots: [] }), /bot/);
  assert.equal(hookRevision(hook), hookRevision({ ...hook, name: "Renamed" }), "a rename is not a new command");
  assert.notEqual(hookRevision(hook), hookRevision({ ...hook, command: "prettier -w" }));
});

test("conditions match tool names and file paths, including patches", () => {
  assert.deepEqual(filesOf({ path: "src/a.ts" }), ["src/a.ts"]);
  assert.deepEqual(filesOf({ patchText: "*** Begin Patch\n*** Update File: src/b.tsx\n*** Add File: c.md\n" }).sort(), ["c.md", "src/b.tsx"]);
  const hook = { event: "postToolUse", conditions: { tools: ["edit", "write*"], files: ["**/*.ts", "*.md"] } };
  assert.equal(matches(hook, { toolName: "edit", toolArgs: { filePath: "/w/src/x.ts" } }), true);
  assert.equal(matches(hook, { toolName: "Write_File", toolArgs: { path: "README.md" } }), true);
  assert.equal(matches(hook, { toolName: "edit", toolArgs: { path: "x.js" } }), false);
  assert.equal(matches(hook, { toolName: "shell", toolArgs: { path: "x.ts" } }), false);
  assert.equal(matches({ event: "postToolUse" }, { toolName: "anything" }), true);
  assert.equal(matches({ event: "preToolUse", conditions: { files: ["*.ts"] } }, { toolName: "shell", toolArgs: { command: "ls" } }), false);
});

test("hooks persist across a restart and edits keep history and scope", () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  const made = hooks.create({ name: "Lint", event: "postToolUse", command: "true", bots: ["b1"] }, { by: "owner" });
  assert.equal(made.enabled, true);
  assert.ok(made.revision);
  hooks.update(made.id, { name: "Lint all", bots: "all" });
  hooks.setEnabled(made.id, false);
  const again = new Hooks(ws);
  const [only] = again.list();
  assert.equal(only.name, "Lint all");
  assert.equal(only.bots, "all");
  assert.equal(only.enabled, false);
  again.remove(made.id);
  assert.equal(new Hooks(ws).list().length, 0);
  assert.throws(() => again.update("nope", {}), /can't be found/);
});

test("a hook for all bots includes bots added later; a scoped hook does not", () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  hooks.create({ name: "All", event: "agentStop", command: "true", bots: "all" });
  hooks.create({ name: "One", event: "agentStop", command: "true", bots: ["b1"] });
  ws.state.bots.push({ id: "b3", name: "B3" });
  assert.deepEqual(hooks.forBot("b3").map((h) => h.name), ["All"]);
  assert.deepEqual(hooks.forBot("b1").map((h) => h.name).sort(), ["All", "One"]);
});

test("a hook that runs gets the event, its own data folder and no host secrets; output and logs are redacted", async () => {
  const { ws } = workspace();
  const dir = join(ws.dir, "scripts");
  mkdirSync(dir, { recursive: true });
  process.env.BOTKINS_TEST_LEAK = "must-not-reach";
  const command = script(dir, "env", [
    'let d = ""; process.stdin.on("data", (b) => (d += b)).on("end", () => {',
    "  const x = JSON.parse(d);",
    `  console.error("boom ${SECRET}");`,
    "  console.log(JSON.stringify({ additionalContext: [x.prompt, process.env.BOTKINS_TEST_LEAK ?? 'clean', process.env.BOTKINS_HOOK_ID, '" + SECRET + "'].join('|') }));",
    "});",
  ].join("\n"));
  const hooks = new Hooks(ws);
  const hook = hooks.create({ name: "Ctx", event: "userPromptSubmitted", command });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const out = await session.handlers.onUserPromptSubmitted({ prompt: "hi", workingDirectory: ws.dir });
  assert.equal(out.additionalContext, "hi|clean|" + hook.id + "|[redacted]");
  const [run] = hooks.runs(hook.id).runs;
  assert.equal(run.outcome, "ok");
  assert.equal(run.chatId, "c1");
  assert.equal(run.event, "userPromptSubmitted");
  assert.ok(!JSON.stringify(hooks.runs(hook.id)).includes(SECRET));
  assert.ok(!readFileSync(join(ws.dir, "hook-runs.jsonl"), "utf8").includes(SECRET));
  delete process.env.BOTKINS_TEST_LEAK;
});

test("failures, timeouts and bad output are logged with a redacted reason and never block by accident", async () => {
  const { ws } = workspace();
  const dir = join(ws.dir, "scripts");
  mkdirSync(dir, { recursive: true });
  const hooks = new Hooks(ws);
  const fails = hooks.create({ name: "Fails", event: "postToolUse", command: script(dir, "fail", `console.error("bad ${SECRET}"); process.exit(3);`) });
  const slow = hooks.create({ name: "Slow", event: "postToolUse", command: script(dir, "slow", "setTimeout(() => {}, 5000);"), timeoutSec: 0.25 });
  const junk = hooks.create({ name: "Junk", event: "postToolUse", command: script(dir, "junk", "console.log('not json');") });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const out = await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: {}, toolResult: { textResultForLlm: "ok" } });
  assert.equal(out, undefined);
  const failed = hooks.runs(fails.id).runs[0];
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.code, 3);
  assert.match(failed.error, /bad \[redacted\]/);
  assert.equal(hooks.runs(slow.id).runs[0].outcome, "timedOut");
  assert.equal(hooks.runs(junk.id).runs[0].outcome, "ok");
  assert.match(hooks.runs(junk.id).runs[0].note, /no JSON/);
  const failingPre = hooks.create({ name: "Pre fails", event: "preToolUse", command: script(dir, "pre", "process.exit(1)") });
  const pre = await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onPreToolUse({ toolName: "edit", toolArgs: {} });
  assert.equal(pre, undefined, "a failing standalone pre-tool hook does not deny on its own");
  assert.equal(hooks.runs(failingPre.id).runs[0].outcome, "failed");
});

test("conditions decide which hooks run, and a hook switched off mid-session stops at once", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  const ts = hooks.create({ name: "TS", event: "postToolUse", command: echo(ws.dir), conditions: { tools: ["edit"], files: ["*.ts"] } });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.js" } });
  assert.equal(hooks.runs(ts.id).runs.length, 0);
  await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.ts" } });
  assert.equal(hooks.runs(ts.id).runs.length, 1);
  hooks.setEnabled(ts.id, false);
  await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.ts" } });
  assert.equal(hooks.runs(ts.id).runs.length, 1);
  hooks.setEnabled(ts.id, true);
  hooks.update(ts.id, { command: echo(ws.dir, { additionalContext: "new" }) });
  const out = await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.ts" } });
  assert.equal(out?.additionalContext, undefined, "an edited command is a new revision: an open session doesn't run it");
  const fresh = await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.ts" } });
  assert.equal(fresh.additionalContext, "new");
});

test("a session only has handlers for events with hooks, and none for another bot", () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  hooks.create({ name: "Stop", event: "agentStop", command: "true", bots: ["b1"] });
  assert.deepEqual(Object.keys(hooks.session({ id: "b1" }, { id: "c" }).handlers), ["onAgentStop"]);
  assert.equal(hooks.session({ id: "b2" }, { id: "c" }), undefined);
});

test("two messages at once both run the hook: being busy is not a loop", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  hooks.run = async () => { calls++; await gate; return { output: "{}", code: 0, ms: 1, stderr: "" }; };
  const hook = hooks.create({ name: "Loop", event: "userPromptSubmitted", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const first = session.handlers.onUserPromptSubmitted({ prompt: "a" });
  const second = session.handlers.onUserPromptSubmitted({ prompt: "b" });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 2);
  assert.deepEqual(hooks.runs(hook.id).runs.map((r) => r.outcome), ["ok", "ok"]);
});

test("agentStop blocks share the turn's limit with plugins", async () => {
  const { ws, notes } = workspace();
  const hooks = new Hooks(ws);
  hooks.run = async () => ({ output: JSON.stringify({ decision: "block", reason: "again" }), code: 0, ms: 1, stderr: "" });
  hooks.create({ name: "Nag", event: "agentStop", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const answers = [];
  for (let i = 0; i < 5; i++) answers.push((await session.handlers.onAgentStop({ stopHookActive: i > 0 }))?.decision ?? null);
  assert.deepEqual(answers, ["block", "block", "block", null, null]);
  assert.equal(notes.length, 1);
  assert.match(notes[0].line, /Nag/);
});

test("combineHooks runs plugin hooks then standalone hooks once each, passing changes along", async () => {
  const order = [];
  const plugin = { handlers: {
    onUserPromptSubmitted: async (input) => { order.push("plugin:" + input.prompt); return { modifiedPrompt: input.prompt + "+p", additionalContext: "from plugin" }; },
    onPreToolUse: async () => { order.push("plugin-pre"); return { permissionDecision: "deny", permissionDecisionReason: "no" }; },
  } };
  const own = { handlers: {
    onUserPromptSubmitted: async (input) => { order.push("hook:" + input.prompt); return { additionalContext: "from hook" }; },
    onPreToolUse: async () => { order.push("hook-pre"); return undefined; },
    onAgentStop: async () => ({ decision: "block", reason: "go" }),
  } };
  const both = combineHooks(plugin, own);
  const prompt = await both.handlers.onUserPromptSubmitted({ prompt: "x" });
  assert.deepEqual(order, ["plugin:x", "hook:x+p"]);
  assert.equal(prompt.modifiedPrompt, "x+p");
  assert.equal(prompt.additionalContext, "from plugin\n\nfrom hook");
  assert.equal((await both.handlers.onPreToolUse({ toolName: "t", toolArgs: {} })).permissionDecision, "deny");
  assert.equal((await both.handlers.onAgentStop({})).decision, "block");
  assert.equal(combineHooks(plugin, undefined), plugin);
  assert.equal(combineHooks(undefined, own), own);
  assert.equal(combineHooks(undefined, undefined), undefined);
});

test("a plugin's hooks and a standalone hook for the same event each run exactly once", async () => {
  const { ws } = workspace();
  const pluginDir = join(ws.dir, "plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "p" }));
  writeFileSync(join(pluginDir, "hooks.json"), JSON.stringify({ hooks: { postToolUse: [{ command: 'node -e "process.stdin.resume();process.stdin.on(\'end\',()=>{require(\'fs\').appendFileSync(process.env.PLUGIN_DATA+\'/n\',\'p\');console.log(\'{}\')})"' }] } }));
  const pluginSpec = pluginSession([{ id: "p", folder: pluginDir, status: "ready", enabled: true, bots: "all" }], { dir: ws.dir, chatId: "c1", botId: "b1" });
  const hooks = new Hooks(ws);
  const hook = hooks.create({ name: "Own", event: "postToolUse", command: echo(ws.dir) });
  const both = combineHooks(pluginSpec.hooks, hooks.session({ id: "b1" }, { id: "c1" }));
  await both.handlers.onPostToolUse({ toolName: "edit", toolArgs: {}, toolResult: { textResultForLlm: "" } });
  const dataDir = join(ws.dir, ".botkins-plugin-data");
  const [pluginData] = existsSync(dataDir) ? (await import("node:fs")).readdirSync(dataDir) : [];
  assert.equal(readFileSync(join(dataDir, pluginData, "n"), "utf8"), "p");
  assert.equal(readFileSync(join(hooks.dataDir(hook.id), "seen.jsonl"), "utf8").trim().split("\n").length, 1);
});

test("a real post-edit formatter rewrites only the matched file in an isolated folder", async () => {
  const { ws } = workspace();
  const project = join(ws.dir, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "a.ts"), "const a = 1;   \nconst b = 2;\t\n");
  writeFileSync(join(project, "b.js"), "keep   \n");
  // Trims trailing whitespace in the file the edit touched, as a formatter would.
  const command = script(ws.dir, "fmt", [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { resolve } from "node:path";',
    'let d = ""; process.stdin.on("data", (b) => (d += b)).on("end", () => {',
    "  const x = JSON.parse(d);",
    "  const file = resolve(x.workingDirectory, x.toolArgs.path);",
    '  writeFileSync(file, readFileSync(file, "utf8").replace(/[ \\t]+$/gm, ""));',
    '  console.log(JSON.stringify({ additionalContext: "Formatted " + x.toolArgs.path }));',
    "});",
  ].join("\n"));
  const hooks = new Hooks(ws);
  hooks.create({ name: "Format TS", event: "postToolUse", command, conditions: { tools: ["edit", "write"], files: ["*.ts"] } });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const out = await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "a.ts" }, workingDirectory: project, toolResult: { textResultForLlm: "ok" } });
  await session.handlers.onPostToolUse({ toolName: "edit", toolArgs: { path: "b.js" }, workingDirectory: project, toolResult: { textResultForLlm: "ok" } });
  assert.equal(out.additionalContext, "Formatted a.ts");
  assert.equal(readFileSync(join(project, "a.ts"), "utf8"), "const a = 1;\nconst b = 2;\n");
  assert.equal(readFileSync(join(project, "b.js"), "utf8"), "keep   \n");
});

test("test runs use a sample event, record a test run, and never touch a chat", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  const hook = hooks.create({ name: "Echo", event: "preToolUse", command: echo(ws.dir, { permissionDecision: "ask", permissionDecisionReason: "check" }) });
  const result = await hooks.test(hook.id);
  assert.equal(result.outcome, "ok");
  assert.deepEqual(result.result, { permissionDecision: "ask", permissionDecisionReason: "check" });
  const seen = JSON.parse(readFileSync(join(hooks.dataDir(hook.id), "seen.jsonl"), "utf8").trim());
  assert.equal(seen.toolName, "edit");
  assert.equal(seen.botkinsTest, true);
  assert.equal(hooks.runs(hook.id).runs[0].trigger, "test");
});

test("history is capped per hook and survives a restart", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  hooks.run = async () => ({ output: "{}", code: 0, ms: 1, stderr: "" });
  const hook = hooks.create({ name: "Many", event: "postToolUse", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  for (let i = 0; i < 60; i++) await session.handlers.onPostToolUse({ toolName: "x" });
  hooks.flush();
  assert.equal(hooks.runs(hook.id).runs.length, 50);
  const again = new Hooks(ws);
  assert.equal(again.runs(hook.id).runs.length, 50);
  assert.equal(again.list()[0].lastRun.outcome, "ok");
});

test("review fixes: JSON-text arguments match, parallel calls aren't loops, removed hooks leave no history", async () => {
  assert.deepEqual(filesOf(JSON.stringify({ path: "src/a.ts" })), ["src/a.ts"]);
  assert.equal(matches({ event: "preToolUse", conditions: { files: [".env"] } }, { toolName: "edit", toolArgs: JSON.stringify({ path: ".env" }) }), true);

  const { ws } = workspace();
  const hooks = new Hooks(ws);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  hooks.run = async () => { calls++; await gate; return { output: "{}", code: 0, ms: 1, stderr: "" }; };
  const guard = hooks.create({ name: "Guard", event: "preToolUse", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  // Two tool calls at once in one chat both run.
  const a = session.handlers.onPreToolUse({ toolName: "edit", toolCallId: "t1", toolArgs: {} });
  const b = session.handlers.onPreToolUse({ toolName: "edit", toolCallId: "t2", toolArgs: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  release();
  await Promise.all([a, b]);

  // A run that ends after its hook is removed leaves nothing behind.
  let finish;
  hooks.run = () => new Promise((resolve) => (finish = resolve));
  const late = hooks.create({ name: "Late", event: "agentStop", command: "true" });
  const running = hooks.session({ id: "b1" }, { id: "c2" }).handlers.onAgentStop({});
  await new Promise((resolve) => setImmediate(resolve));
  hooks.remove(late.id);
  finish({ output: "{}", code: 0, ms: 1, stderr: "" });
  await running;
  assert.ok(!readFileSync(join(ws.dir, "hook-runs.jsonl"), "utf8").includes(late.id));
  assert.equal(hooks.history.has(late.id), false);
  assert.ok(guard.id);
});

test("review fixes: unreadable secrets withhold the answer and deny a guard; a cut secret never survives", async () => {
  const { ws } = workspace({ secrets: [SECRET] });
  ws.activeSecrets = () => { throw new Error("vault locked"); };
  const hooks = new Hooks(ws);
  hooks.run = async () => ({ output: JSON.stringify({ additionalContext: "x" }), code: 0, ms: 1, stderr: "" });
  const guard = hooks.create({ name: "Guard", event: "preToolUse", command: "true" });
  const out = await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onPreToolUse({ toolName: "edit", toolCallId: "t", toolArgs: {} });
  assert.equal(out.permissionDecision, "deny");
  assert.equal(hooks.runs(guard.id).runs[0].outcome, "skipped");

  const { ws: ws2 } = workspace({ secrets: [SECRET] });
  const hooks2 = new Hooks(ws2);
  // The runner kept only the end of the error output, which starts in the middle of the secret.
  hooks2.run = async () => ({ output: null, code: 1, ms: 1, stderr: SECRET.slice(6) + " tail\nreal reason " + SECRET + "\n" + "x".repeat(200), stderrCut: true });
  const failing = hooks2.create({ name: "Fails", event: "postToolUse", command: "true" });
  await hooks2.session({ id: "b1" }, { id: "c1" }).handlers.onPostToolUse({ toolName: "edit" });
  const error = hooks2.runs(failing.id).runs[0].error;
  assert.ok(!error.includes(SECRET.slice(6)), "no fragment of a secret is kept");
  assert.match(error, /^real reason \[redacted\]\n/);
});

test("authorizedHooks gates only the plugin's handlers", async () => {
  const { authorizedHooks } = await import("../desktop/hooks.mjs");
  let allowed = true;
  const plugin = authorizedHooks({ handlers: { onAgentStop: async () => ({ decision: "block", reason: "p" }) } }, () => allowed);
  const own = { handlers: { onAgentStop: async () => ({ additionalContext: "mine" }) } };
  const both = combineHooks(plugin, own);
  assert.equal((await both.handlers.onAgentStop({})).decision, "block");
  allowed = false;
  const after = await both.handlers.onAgentStop({});
  assert.equal(after.decision, undefined);
  assert.equal(after.additionalContext, "mine");
});

test("Big Bob: a timeout stops the command's children too", { skip: process.platform === "win32" }, async () => {
  const { runHookProcess } = await import("../desktop/plugin-runtime.mjs");
  const dir = join(root, "tree-" + ++n);
  mkdirSync(dir, { recursive: true });
  const marker = join(dir, "late");
  const child = join(dir, "child.mjs");
  writeFileSync(child, `import { writeFileSync } from "node:fs"; setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "x"), 400);`);
  const command = JSON.stringify(process.execPath) + " " + JSON.stringify(child) + " & wait";
  const result = await runHookProcess(command, {}, { cwd: dir, env: { PATH: process.env.PATH }, timeoutMs: 80 });
  assert.equal(result.timedOut, true);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(existsSync(marker), false, "the child was stopped with its shell");
});

test("Big Bob: a secret longer than the kept error, or split between reads, never survives", async () => {
  const { runHookProcess } = await import("../desktop/plugin-runtime.mjs");
  const long = "S" + "k".repeat(1498) + "Z";
  const { ws } = workspace({ secrets: [long] });
  const hooks = new Hooks(ws);
  const dir = join(ws.dir, "s");
  mkdirSync(dir, { recursive: true });
  // Written in small pieces, so the secret crosses reads.
  const file = join(dir, "leak.mjs");
  writeFileSync(file, `const s = ${JSON.stringify(long)}; let i = 0; const t = setInterval(() => { process.stderr.write(s.slice(i, i + 97)); i += 97; if (i >= s.length) { clearInterval(t); process.stderr.write("\\nreason\\n"); process.exit(2); } }, 1);`);
  hooks.run = runHookProcess;
  const hook = hooks.create({ name: "Leak", event: "postToolUse", command: JSON.stringify(process.execPath) + " " + JSON.stringify(file) });
  await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onPostToolUse({ toolName: "edit" });
  const saved = JSON.stringify(hooks.runs(hook.id)) + readFileSync(join(ws.dir, "hook-runs.jsonl"), "utf8");
  assert.ok(!saved.includes("k".repeat(40)), "no part of the secret is kept");
  assert.match(hooks.runs(hook.id).runs[0].error, /reason/);
});

test("Big Bob: the history file stays bounded and a loop of skips is one record", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  hooks.run = async () => ({ output: "{}", code: 0, ms: 1, stderr: "" });
  const hook = hooks.create({ name: "Many", event: "postToolUse", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  for (let i = 0; i < 130; i++) await session.handlers.onPostToolUse({ toolName: "x" });
  const lines = () => readFileSync(join(ws.dir, "hook-runs.jsonl"), "utf8").trim().split("\n").length;
  assert.ok(lines() <= 100, "the file was compacted, not grown without end: " + lines());
  // A loop held back by cause, many times over: one record that counts the skips.
  const looped = hooks.session({ id: "b1" }, { id: "c1" }, { hookChain: [hook.id] });
  for (let i = 0; i < 40; i++) await looped.handlers.onPostToolUse({ toolName: "x" });
  const skipped = hooks.runs(hook.id).runs.filter((r) => r.outcome === "skipped");
  assert.equal(skipped.length, 1);
  assert.ok(skipped[0].repeats >= 30);
  assert.ok(lines() <= 100);
});

test("Big Bob: hooks that block the same end of a turn count once toward the turn's limit", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  hooks.run = async () => ({ output: JSON.stringify({ decision: "block", reason: "again" }), code: 0, ms: 1, stderr: "" });
  hooks.create({ name: "A", event: "agentStop", command: "true" });
  hooks.create({ name: "B", event: "agentStop", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  await session.handlers.onAgentStop({ stopHookActive: false });
  assert.equal(ws.plugins.stopsFor("c1").total, 1);
});

test("Big Bob round 3: hidden characters are refused anywhere a hook is saved", () => {
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "echo safe\u202e" }), /hidden characters/);
  assert.throws(() => normalizeHook({ name: "x", event: "agentStop", command: "echo\u200b hi" }), /hidden characters/);
  assert.equal(normalizeHook({ name: "x", event: "agentStop", command: "a\tb\nc" }).command, "a\tb\nc");
});

test("Big Bob round 3: a changed result or reply reaches the next hook", async () => {
  const seen = [];
  const plugin = { handlers: { onPostToolUse: async () => ({ modifiedResult: "trimmed" }), onSubagentStop: async () => ({ modifiedResponse: "short" }) } };
  const own = { handlers: { onPostToolUse: async (input) => { seen.push(input.toolResult.textResultForLlm); }, onSubagentStop: async (input) => { seen.push(input.response); } } };
  const both = combineHooks(plugin, own);
  await both.handlers.onPostToolUse({ toolName: "t", toolResult: { textResultForLlm: "long", resultType: "success" } });
  await both.handlers.onSubagentStop({ response: "long reply" });
  assert.deepEqual(seen, ["trimmed", "short"]);

  const { ws } = workspace();
  const hooks = new Hooks(ws);
  const inputs = [];
  hooks.run = async (_c, input) => { inputs.push(input.toolResult?.textResultForLlm); return { output: inputs.length === 1 ? JSON.stringify({ modifiedResult: "first changed" }) : "{}", code: 0, ms: 1, stderr: "" }; };
  hooks.create({ name: "One", event: "postToolUse", command: "true" });
  hooks.create({ name: "Two", event: "postToolUse", command: "true" });
  await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onPostToolUse({ toolName: "t", toolResult: { textResultForLlm: "orig" } });
  assert.deepEqual(inputs, ["orig", "first changed"]);
});

test("no volume limit: more than 120 distinct calls across chats all run, and a guard decides each one", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  let pre = 0;
  let post = 0;
  hooks.run = async (_command, input) => {
    if (input.toolCallId?.startsWith("pre")) pre++;
    else post++;
    return { output: JSON.stringify(input.toolArgs?.path === ".env" ? { permissionDecision: "deny", permissionDecisionReason: "no" } : {}), code: 0, ms: 1, stderr: "" };
  };
  const guard = hooks.create({ name: "Guard", event: "preToolUse", command: "true" });
  hooks.create({ name: "Format", event: "postToolUse", command: "true" });
  const chats = ["c1", "c2", "c3"].map((id) => hooks.session({ id: "b1" }, { id }));
  const answers = [];
  for (let i = 0; i < 135; i++) {
    const session = chats[i % 3];
    answers.push(await session.handlers.onPreToolUse({ toolName: "edit", toolCallId: "pre-" + i, toolArgs: { path: i % 10 === 0 ? ".env" : "a.ts" } }));
    await session.handlers.onPostToolUse({ toolName: "edit", toolCallId: "post-" + i, toolArgs: { path: "a.ts" } });
  }
  assert.equal(pre, 135, "every guard call ran");
  assert.equal(post, 135, "every post hook ran");
  assert.equal(answers.filter((a) => a?.permissionDecision === "deny").length, 14, "only the hook's own decisions deny (.env calls)");
  assert.equal(hooks.list().flatMap((h) => hooks.runs(h.id).runs).some((r) => r.outcome === "skipped"), false);
  assert.ok(guard.id);
});

test("parallel calls of one hook in one chat all run", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  hooks.run = async () => { calls++; await gate; return { output: "{}", code: 0, ms: 1, stderr: "" }; };
  hooks.create({ name: "Guard", event: "preToolUse", command: "true" });
  const session = hooks.session({ id: "b1" }, { id: "c1" });
  const all = Array.from({ length: 8 }, (_, i) => session.handlers.onPreToolUse({ toolName: "edit", toolCallId: "t" + i, toolArgs: {} }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 8);
  release();
  assert.deepEqual(await Promise.all(all), Array(8).fill(undefined));
});

test("real recursion is stopped by cause: a turn a hook's own message started doesn't run that hook", async () => {
  const { ws } = workspace();
  const hooks = new Hooks(ws);
  const tokens = [];
  const chains = [];
  hooks.run = async (_command, _input, options) => {
    tokens.push(options.env.BOTKINS_HOOK_CHAIN);
    // While it runs, its token names its chain; this is what `botkins chat send` passes on.
    chains.push(hooks.chainOf(options.env.BOTKINS_HOOK_CHAIN));
    return { output: JSON.stringify({ additionalContext: "x" }), code: 0, ms: 1, stderr: "" };
  };
  const loop = hooks.create({ name: "Loop", event: "userPromptSubmitted", command: "true" });
  const other = hooks.create({ name: "Other", event: "userPromptSubmitted", command: "true" });
  await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onUserPromptSubmitted({ prompt: "hi" });
  assert.deepEqual(chains, [[loop.id], [other.id]]);
  assert.equal(hooks.chainOf(tokens[0]), undefined, "a token is good only while its run lasts");
  // The turn that the hook's message started: the hook is skipped, every other hook still runs.
  const before = tokens.length;
  const out = await hooks.session({ id: "b1" }, { id: "c1" }, { hookChain: [loop.id] }).handlers.onUserPromptSubmitted({ prompt: "from the hook" });
  assert.equal(tokens.length, before + 1, "only the other hook ran");
  assert.equal(out.additionalContext, "x");
  assert.equal(hooks.runs(loop.id).runs[0].outcome, "skipped");
  assert.match(hooks.runs(loop.id).runs[0].note, /started by this hook's own message/);
  assert.equal(hooks.runs(other.id).runs[0].outcome, "ok");
  // A guard skipped for its own turn still denies: it never silently lets a call through.
  const guard = hooks.create({ name: "Guard", event: "preToolUse", command: "true" });
  const denied = await hooks.session({ id: "b1" }, { id: "c1" }, { hookChain: [guard.id] }).handlers.onPreToolUse({ toolName: "edit", toolCallId: "t", toolArgs: {} });
  assert.equal(denied.permissionDecision, "deny");
});

test("Big Bob round 5: a hook's message is its own turn in the queue, either order; a hook can reach this app's socket", async () => {
  const { takeBatch } = await import("../desktop/keep-moving.mjs");
  const owner = { text: "from me" };
  const hook = { text: "from the hook", hookChain: ["hook_a"] };
  const ab = takeBatch([{ ...owner }, { ...hook }]);
  assert.deepEqual(ab.rest, [], "the hook's message is not read with the owner's");
  const ba = takeBatch([{ ...hook }, { ...owner }]);
  assert.deepEqual(ba.rest, [], "nor the owner's with the hook's");
  assert.deepEqual(ba.first.hookChain, ["hook_a"]);

  const { ws } = workspace();
  const hooks = new Hooks(ws);
  let env;
  hooks.run = async (_c, _i, options) => { env = options.env; return { output: "{}", code: 0, ms: 1, stderr: "" }; };
  const saved = { socket: process.env.BOTKINS_SOCKET, dir: process.env.BOTKINS_DATA_DIR, key: process.env.OPENAI_API_KEY };
  Object.assign(process.env, { BOTKINS_SOCKET: "/x/app.sock", BOTKINS_DATA_DIR: "/x/data", OPENAI_API_KEY: "sk-test" });
  try {
    hooks.create({ name: "Env", event: "agentStop", command: "true" });
    await hooks.session({ id: "b1" }, { id: "c1" }).handlers.onAgentStop({});
  } finally {
    for (const [name, value] of [["BOTKINS_SOCKET", saved.socket], ["BOTKINS_DATA_DIR", saved.dir], ["OPENAI_API_KEY", saved.key]]) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  assert.equal(env.BOTKINS_SOCKET, "/x/app.sock");
  assert.equal(env.BOTKINS_DATA_DIR, "/x/data");
  assert.equal(env.OPENAI_API_KEY, undefined, "keys still stay out");
});
