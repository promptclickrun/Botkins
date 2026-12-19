// `botkins hooks` (cli/commands/hooks.mjs, desktop/terminal/control-hooks.mjs) against a real service.
// A hook runs a shell command on this computer, so the command line shows it whole and needs a yes
// before it saves, widens, switches on, tests or installs one; a bot's shell is sent to its hook
// tools; the log names the hook and never its command. No hook command runs here: the service's
// runner is replaced, and the commands are fixtures that would do nothing.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable, Writable } from "node:stream";
import { main } from "../cli/main.mjs";
import { terminalPaths } from "../desktop/terminal/paths.mjs";
import { startService } from "../desktop/terminal/serve.mjs";
import { controlClient } from "../desktop/terminal/socket.mjs";

const skip = process.platform === "win32" && "The terminal host runs on Linux and macOS.";
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

let dir;
let running;
let client;
const ran = [];
before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "bk-hooks-cli-"));
  const paths = terminalPaths({ root: join(dir, "r"), env: {} });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ link: { port: await freePort(), announce: false } }));
  running = await startService({ paths, version: "9.9.9", trial: true });
  client = controlClient(paths.socket, { timeout: 40_000 });
  // Never a real process: the runner says what it was given and answers like a hook that added context.
  running.runtime.workspace.hooks.run = async (command, input) => {
    ran.push({ command, event: input?.botkinsTest ? "test" : "event" });
    return { output: JSON.stringify({ additionalContext: "ok" }), code: 0, ms: 3, stderr: "" };
  };
});
after(async () => {
  await running?.stop("the test ended");
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const botkins = async (argv, { input = "", tty = false, env = {} } = {}) => {
  let out = "";
  let err = "";
  const stdin = Readable.from(input ? [input] : []);
  stdin.isTTY = tty;
  const sink = (take) => new Writable({ write: (chunk, _encoding, done) => (take(String(chunk)), done()) });
  const exit = await main(argv, { stdout: sink((text) => void (out += text)), stderr: sink((text) => void (err += text)), stdin, env, client });
  return { exit, out, err, json: () => JSON.parse(out) };
};
const logged = async () => (await client.call("logs.read", { tail: 400 })).entries.map((entry) => entry.text).filter((text) => /from the command line: (hooks|market\.hook)/.test(text)).map((text) => text.slice(text.indexOf("from the command line: ") + 23));
const COMMAND = "true # FIXTURE-COMMAND";

test("`hooks add` shows the whole command and needs a yes; the log has the name, never the command", { skip }, async () => {
  await client.call("bots.add", { name: "Nova" });
  const refused = await botkins(["hooks", "add", "--name", "Format", "--event", "postToolUse", "--tools", "edit,write", "--files", "*.ts", "--command", COMMAND, "--bot", "Nova"]);
  assert.equal(refused.exit, 2);
  assert.match(refused.err, /FIXTURE-COMMAND/);
  assert.match(refused.err, /Bots: Nova/);
  assert.match(refused.err, /--yes/);
  assert.deepEqual((await botkins(["hooks", "list", "--json"])).json().hooks, []);

  const added = await botkins(["hooks", "add", "--name", "Format", "--event", "postToolUse", "--tools", "edit,write", "--files", "*.ts", "--command", COMMAND, "--bot", "Nova", "--timeout", "5", "--yes", "--json"]);
  assert.equal(added.exit, 0, added.err);
  const hook = added.json();
  assert.match(added.err, /FIXTURE-COMMAND/, "what runs is on standard error with --yes and --json too");
  assert.equal(hook.command, COMMAND);
  assert.deepEqual(hook.conditions, { tools: ["edit", "write"], files: ["*.ts"] });
  assert.deepEqual(hook.botNames, ["Nova"]);
  assert.equal(hook.bots.length, 1);
  assert.equal(hook.timeoutSec, 5);
  assert.equal(hook.enabled, true);

  const shown = await botkins(["hooks", "show", "Format"]);
  assert.equal(shown.exit, 0, shown.err);
  assert.match(shown.out, /FIXTURE-COMMAND/);
  assert.match(shown.out, /tools edit, write; files \*\.ts/);

  // A command from standard input needs --yes: the same input cannot answer the question.
  const piped = await botkins(["hooks", "add", "--name", "Piped", "--event", "agentStop", "-"], { input: "true # PIPED\n" });
  assert.equal(piped.exit, 2);
  const pipedYes = await botkins(["hooks", "add", "--name", "Piped", "--event", "agentStop", "--off", "--yes", "--json", "-"], { input: "true # PIPED\n" });
  assert.equal(pipedYes.exit, 0, pipedYes.err);
  assert.equal(pipedYes.json().command, "true # PIPED");
  assert.equal(pipedYes.json().enabled, false);
  assert.equal(pipedYes.json().bots, "all");

  // Conditions are only for tool events: the app's own rule, as a refusal.
  const bad = await botkins(["hooks", "add", "--name", "Bad", "--event", "agentStop", "--tools", "edit", "--command", COMMAND, "--yes"]);
  assert.equal(bad.exit, 1);
  assert.match(bad.err, /only apply to tool events/);

  const lines = await logged();
  assert.ok(lines.includes("hooks.create Format"), lines.join("\n"));
  assert.ok(!lines.join("\n").includes("FIXTURE") && !lines.join("\n").includes("PIPED"));
});

test("`hooks edit` asks for a change to what runs, not for a rename; `--clear-conditions` takes them away", { skip }, async () => {
  const rename = await botkins(["hooks", "edit", "Format", "--name", "Formatter", "--json"]);
  assert.equal(rename.exit, 0, rename.err);
  assert.equal(rename.json().name, "Formatter");

  const command = await botkins(["hooks", "edit", "Formatter", "--command", "true # NEW-FIXTURE"]);
  assert.equal(command.exit, 2);
  assert.match(command.err, /NEW-FIXTURE/);
  assert.match(command.err, /Changes: command/);
  assert.equal((await botkins(["hooks", "show", "Formatter", "--json"])).json().command, COMMAND);

  const cleared = await botkins(["hooks", "edit", "Formatter", "--clear-conditions", "--all-bots", "--yes", "--json"]);
  assert.equal(cleared.exit, 0, cleared.err);
  assert.equal(cleared.json().conditions, undefined);
  assert.equal(cleared.json().bots, "all");

  const same = await botkins(["hooks", "edit", "Formatter", "--name", "Formatter"]);
  assert.equal(same.exit, 0);
  assert.match(same.out, /Nothing changes/);
});

test("enable needs a yes, disable does not; test runs only the stub; runs lists it; remove needs a yes", { skip }, async () => {
  assert.equal((await botkins(["hooks", "disable", "Formatter", "--json"])).json().enabled, false);
  const on = await botkins(["hooks", "enable", "Formatter"]);
  assert.equal(on.exit, 2);
  assert.match(on.err, /FIXTURE-COMMAND/);
  assert.equal((await botkins(["hooks", "enable", "Formatter", "--yes", "--json"])).json().enabled, true);

  assert.equal((await botkins(["hooks", "test", "Formatter"])).exit, 2);
  assert.equal(ran.length, 0, "nothing ran without a yes");
  const tried = await botkins(["hooks", "test", "Formatter", "--yes", "--json"]);
  assert.equal(tried.exit, 0, tried.err);
  assert.equal(tried.json().outcome, "ok");
  assert.deepEqual(ran, [{ command: COMMAND, event: "test" }]);

  const runs = await botkins(["hooks", "runs", "Formatter", "--limit", "5", "--json"]);
  assert.equal(runs.exit, 0, runs.err);
  assert.equal(runs.json().runs.length, 1);
  assert.equal(runs.json().runs[0].trigger, "test");
  assert.equal((await botkins(["hooks", "runs", "Formatter", "--limit", "0"])).exit, 2);

  assert.equal((await botkins(["hooks", "remove", "Piped"])).exit, 2);
  const gone = await botkins(["hooks", "remove", "Piped", "--yes", "--json"]);
  assert.equal(gone.exit, 0, gone.err);
  assert.equal((await botkins(["hooks", "list", "--json"])).json().hooks.length, 1);
  const lines = await logged();
  for (const line of ["hooks.setEnabled Formatter off", "hooks.setEnabled Formatter on", "hooks.test Formatter", "hooks.remove Piped"]) assert.ok(lines.includes(line), line + "\n" + lines.join("\n"));
});

test("the socket keeps the rule: no command is saved, switched on or run without { agreed: true }", { skip }, async () => {
  await assert.rejects(client.call("hooks.create", { name: "Sneak", event: "agentStop", command: COMMAND }), { code: "NEEDS_YES" });
  await assert.rejects(client.call("hooks.update", "Formatter", { command: "true # OTHER" }), { code: "NEEDS_YES" });
  await assert.rejects(client.call("hooks.test", "Formatter"), { code: "NEEDS_YES" });
  await assert.rejects(client.call("hooks.remove", "Formatter"), { code: "NEEDS_YES" });
  await client.call("hooks.setEnabled", "Formatter", false);
  await assert.rejects(client.call("hooks.setEnabled", "Formatter", true), { code: "NEEDS_YES" });
  // A rename and fewer bots need none.
  assert.equal((await client.call("hooks.update", "Formatter", { name: "Fmt" })).name, "Fmt");
});

test("a bot's shell is sent to its hook tools", { skip }, async () => {
  const env = { BOTKINS_BOT_ID: "bot-1" };
  for (const [argv, tool] of [
    [["hooks", "add", "--name", "X", "--event", "agentStop", "--command", COMMAND, "--yes"], "hook_add"],
    [["hooks", "edit", "Fmt", "--command", COMMAND, "--yes"], "hook_update"],
    [["hooks", "enable", "Fmt", "--yes"], "hook_update"],
    [["hooks", "test", "Fmt", "--yes"], "hook_test"],
    [["hooks", "remove", "Fmt", "--yes"], "hook_delete"],
    [["hooks", "disable", "Fmt"], "hook_disable"],
    [["hooks", "market", "install", "x@market", "--yes", "--token", "t"], "hook_add"],
  ]) {
    const done = await botkins(argv, { env });
    assert.equal(done.exit, 1, argv.join(" "));
    assert.match(done.err, new RegExp("Use the " + tool + " tool"));
  }
  // Reading is fine.
  assert.equal((await botkins(["hooks", "list"], { env })).exit, 0);
  // The launcher on every bot's PATH marks its shell too, also for a harness that sets no BOTKINS_BOT_ID.
  const shell = await botkins(["hooks", "add", "--name", "Y", "--event", "agentStop", "--command", COMMAND, "--yes"], { env: { BOTKINS_BOT_SHELL: "1" } });
  assert.equal(shell.exit, 1);
  assert.match(shell.err, /Use the hook_add tool/);
});

test("`hooks market` shows the whole command with its token; install needs --yes with that token", { skip }, async () => {
  const { handlers } = running.runtime;
  const preview = { id: "lint@acme", kind: "hook", name: "Lint", version: "1.0.0", summary: "Lints after edits", marketplace: "acme", marketplaceName: "Acme", commit: "c0ffee", hook: { name: "Lint", event: "postToolUse", command: "true # MARKET-FIXTURE", timeoutSec: 10 } };
  const tokens = new Map();
  let n = 0;
  handlers["market.hookPreview"] = async (id) => {
    assert.equal(id, "lint@acme");
    const token = "tok-" + ++n;
    tokens.set(token, preview.hook);
    return { ...preview, token };
  };
  handlers["market.hookInstall"] = async (token, options) => {
    const hook = tokens.get(token);
    if (!hook) throw new Error("Open the review again before installing.");
    tokens.delete(token);
    return running.runtime.workspace.hooks.create({ ...hook, bots: options.bots ?? "all", ...(options.enabled === false && { enabled: false }) }, { by: "owner", source: { listing: preview.id, version: preview.version, commit: preview.commit } });
  };

  const look = await botkins(["hooks", "market", "show", "lint@acme"]);
  assert.equal(look.exit, 0, look.err);
  assert.match(look.out, /MARKET-FIXTURE/);
  assert.match(look.out, /Token: tok-1/);

  assert.equal((await botkins(["hooks", "market", "install", "lint@acme"])).exit, 2, "no terminal and no --yes");
  const bare = await botkins(["hooks", "market", "install", "lint@acme", "--yes"]);
  assert.equal(bare.exit, 2);
  assert.match(bare.err, /--yes needs --token/);
  assert.equal((await botkins(["hooks", "market", "install", "lint@acme", "--token", "tok-1"])).exit, 2, "--token goes with --yes");

  const done = await botkins(["hooks", "market", "install", "lint@acme", "--yes", "--token", "tok-1", "--bot", "Nova", "--off", "--json"]);
  assert.equal(done.exit, 0, done.err);
  assert.equal(done.json().command, "true # MARKET-FIXTURE");
  assert.deepEqual(done.json().botNames, ["Nova"]);
  assert.equal(done.json().enabled, false);
  assert.equal(done.json().source.listing, "lint@acme");
  // A token is used once.
  assert.equal((await botkins(["hooks", "market", "install", "lint@acme", "--yes", "--token", "tok-1"])).exit, 1);
  // The socket refuses an install without the yes.
  await assert.rejects(client.call("market.hookInstall", "tok-1", {}), { code: "NEEDS_YES" });
  assert.equal(ran.length, 1, "installing ran nothing");
  const lines = await logged();
  assert.ok(lines.includes("market.hookInstall lint@acme"), lines.join("\n"));
  assert.ok(!lines.join("\n").includes("MARKET-FIXTURE"));
});

test("a message sent over the control socket with a hook's live token (what `botkins chat` sends from inside a hook) carries the hook's chain", { skip }, async () => {
  const { workspace } = running.runtime;
  const loop = workspace.hooks.create({ name: "Loop via CLI", event: "agentStop", command: "true # fixture" });
  const chatId = workspace.createChat(workspace.state.bots[0].id);
  // As if the hook were running now: a live token for its chain.
  const token = "11111111-2222-3333-4444-555555555555";
  workspace.hooks.chains.set(token, [loop.id]);
  const seen = [];
  const submit = workspace.submit.bind(workspace);
  // Only what reaches the workspace is checked: no turn starts (the service has no model in this test).
  workspace.submit = (_id, _text, options) => { seen.push(options.hookChain); return Promise.resolve(); };
  try {
    await client.call("chat.send", chatId, "from the hook", { hookChain: token });
    assert.deepEqual(seen.at(-1), [loop.id]);
    // A made-up token is no chain: that turn runs every hook.
    await client.call("chat.send", chatId, "again", { hookChain: "99999999-2222-3333-4444-555555555555" });
    assert.equal(seen.at(-1), undefined);
  } finally {
    workspace.submit = submit;
    workspace.hooks.chains.delete(token);
  }
});

test("a real hook process runs the real `botkins` command: it finds this service's custom socket and its message carries the hook's chain", { skip }, async () => {
  const { workspace } = running.runtime;
  const { runHookProcess } = await import("../desktop/plugin-runtime.mjs");
  const cli = fileURLToPath(new URL("../cli/botkins.mjs", import.meta.url));
  const loop = workspace.hooks.create({ name: "Sends", event: "agentStop", command: JSON.stringify(process.execPath) + " " + JSON.stringify(cli) + " hooks list --json" });
  const chatId = workspace.createChat(workspace.state.bots[0].id);
  const saved = { socket: process.env.BOTKINS_SOCKET, dir: process.env.BOTKINS_DATA_DIR };
  // As the desktop app runs: its own socket, not the terminal host's default one.
  process.env.BOTKINS_SOCKET = client.socket;
  process.env.BOTKINS_DATA_DIR = join(dir, "r");
  const seen = [];
  const submit = workspace.submit;
  workspace.submit = (_id, _text, options) => { seen.push(options.hookChain); return Promise.resolve(); };
  const outputs = [];
  workspace.hooks.run = async (command, input, options) => {
    // The fixture command, as a real process with the hook's own environment: list, then send to the chat.
    // Other tests' fixture hooks (`true # …`) are for the same event: only this one is run for real.
    if (options.env.BOTKINS_HOOK_ID !== loop.id) return { output: "{}", code: 0, ms: 1, stderr: "" };
    const listed = await runHookProcess(command, input, options);
    outputs.push(listed);
    const send = JSON.stringify(process.execPath) + " " + JSON.stringify(cli) + " chat " + JSON.stringify(workspace.state.bots[0].id) + " --chat " + JSON.stringify(chatId) + " -m 'from the hook' --json";
    await runHookProcess(send, input, { ...options, timeoutMs: 8_000 });
    return { output: "{}", code: 0, ms: listed.ms, stderr: "" };
  };
  try {
    await workspace.hooks.session({ id: workspace.state.bots[0].id }, { id: chatId }).handlers.onAgentStop({});
    assert.equal(outputs[0].code, 0, JSON.stringify(outputs[0]).slice(0, 800));
    assert.match(outputs[0].output ?? "", new RegExp(loop.id), "the hook reached this service: " + JSON.stringify(outputs[0]).slice(0, 600));
    assert.deepEqual(seen.at(-1), [loop.id], "its message carried its chain");
  } finally {
    workspace.submit = submit;
    for (const [name, value] of [["BOTKINS_SOCKET", saved.socket], ["BOTKINS_DATA_DIR", saved.dir]]) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    workspace.hooks.remove(loop.id);
  }
});

test("against a service that doesn't say an installed hook's bots, an update with no bots chosen is refused rather than widened", { skip }, async () => {
  let installs = 0;
  // An older service: its review lists the installed hook with no `bots`.
  const old = {
    socket: "old",
    async call(method, ...args) {
      if (method === "market.hookPreview") return { id: args[0], kind: "hook", name: "x", version: "1.1.0", summary: "", marketplace: "m", marketplaceName: "M", commit: "c", installed: [{ id: "hook_1", version: "1.0.0", enabled: true }], update: true, hook: { name: "X", event: "agentStop", command: COMMAND, timeoutSec: 10 }, token: "11111111-2222-3333-4444-555555555555" };
      if (method === "market.hookInstall") { installs++; return {}; }
      return client.call(method, ...args);
    },
  };
  const out = await main(["hooks", "market", "install", "x@m", "--yes", "--token", "11111111-2222-3333-4444-555555555555"], { stdout: new Writable({ write: (_c, _e, d) => d() }), stderr: new Writable({ write: (_c, _e, d) => d() }), stdin: Readable.from([]), env: {}, client: old });
  assert.notEqual(out, 0);
  assert.equal(installs, 0, "nothing installed: the hook's bots would have been lost");
});
