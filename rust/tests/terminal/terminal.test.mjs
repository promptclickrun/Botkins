// The headless host against the JavaScript one: `botkins-host serve` and `botkins serve` are started
// on folders of their own, the same commands are typed into the JavaScript command line at both, and
// what it prints is compared. Both run as trials with a temporary HOME, and nothing leaves this
// computer but to a model that the test itself plays.
//
//   cargo build -p bk-host && node --test rust/tests/terminal/terminal.test.mjs
//
// BOTKINS_HOST_BIN names another build of the host. TERMINAL_SHOW=1 prints what differs.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { MODEL, resultOf, startModel } from "../parity/model.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const CLI = join(repo, "desktop/cli/botkins.mjs");
const HOST = process.env.BOTKINS_HOST_BIN || join(process.env.CARGO_TARGET_DIR || join(repo, "rust/target"), "debug/botkins-host");
const ENGINE = process.env.BOTKINS_TEST_ENGINE || join(homedir(), "Library/Caches/botkins-rs-dev/engine-2.3.2/opencode");

const freePort = () =>
  new Promise((done) => {
    const server = createServer().listen(0, "0.0.0.0", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

/** A proxy that refuses every address but this computer's. */
function refusingProxy() {
  const proxy = createServer((_request, response) => response.writeHead(403).end());
  proxy.on("connect", (_request, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  return new Promise((done) => proxy.listen(0, "127.0.0.1", () => done(proxy)));
}

async function start(kind, proxy, config) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bkt-")));
  const root = join(base, "root");
  const home = join(base, "home");
  const work = join(base, "work");
  for (const folder of [root, home, work, join(home, "garden")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (config) writeFileSync(join(root, "config.json"), JSON.stringify(config), { mode: 0o600 });
  const engine = join(root, "data/botkins-harness/default/bin/2.3.2");
  if (existsSync(ENGINE)) {
    mkdirSync(engine, { recursive: true });
    symlinkSync(ENGINE, join(engine, "opencode"));
  }
  const port = await freePort();
  const closed = "http://127.0.0.1:" + proxy.address().port;
  const env = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: home,
    TMPDIR: tmpdir(),
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    BOTKINS_KEY_SOURCE: "file",
    BOTKINS_PROVIDERS: "openrouter,foundry,openai-api,botkins",
    BOTKINS_FOLDERS_HOME: home,
    HTTP_PROXY: closed,
    HTTPS_PROXY: closed,
    http_proxy: closed,
    https_proxy: closed,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    NODE_USE_ENV_PROXY: "1",
  };
  const host = { kind, base, root, home, work, port, env, out: "", ids: {}, started: [] };
  host.boot = async () => {
    const [program, args] =
      kind === "js" ? [process.execPath, [CLI, "--data-dir", root, "serve", "--trial"]] : [HOST, ["serve", "--data-dir", root, "--trial", "--tied"]];
    const child = spawn(program, args, { cwd: work, env: { ...env, BOTKINS_LINK_PORT: String(port), BOTKINS_LINK_BIND: "127.0.0.1" }, stdio: ["pipe", "pipe", "pipe"] });
    host.child = child;
    host.started.push(child);
    host.out = "";
    child.stdout.on("data", (chunk) => (host.out += chunk));
    child.stderr.on("data", (chunk) => (host.out += chunk));
    host.ended = new Promise((done) => child.once("exit", done));
    for (const end = Date.now() + 60_000; !/ Ready\. /.test(host.out); await sleep(50)) {
      if (child.exitCode !== null) throw new Error("The " + kind + " host ended (" + child.exitCode + ").\n" + host.out);
      if (Date.now() > end) throw new Error("The " + kind + " host did not start.\n" + host.out);
    }
    // The lines that follow "Ready." are written with it.
    await sleep(500);
  };
  /** The JavaScript command line, as a person types it at this host. */
  host.run = (args, { input = "", env: more = {}, timeout = 90_000 } = {}) =>
    new Promise((done) => {
      const child = execFile(process.execPath, ["--no-warnings", CLI, "--data-dir", root, ...args], { cwd: work, env: { ...env, ...more }, timeout, maxBuffer: 32 << 20 }, (error, stdout, stderr) =>
        done({ code: error ? (error.code ?? "killed") : 0, stdout, stderr }),
      );
      child.stdin.end(input);
    });
  host.json = async (args) => {
    const said = await host.run([...args, "--json"]);
    try {
      return JSON.parse(said.stdout.trim().split("\n").at(-1));
    } catch {
      return null;
    }
  };
  host.close = async () => {
    for (const child of host.started) {
      if (child.exitCode !== null || child.signalCode) continue;
      const ended = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await Promise.race([ended, sleep(10_000, null, { ref: false })]);
      child.kill("SIGKILL");
    }
    if (!process.env.KEEP) rmSync(base, { recursive: true, force: true });
  };
  await host.boot();
  return host;
}

/** What differs between two hosts because they are two: folders, ports, ids, times and sizes. */
function plain(host, text) {
  return String(text)
    .replace(/^(\(node:\d+\)|\(Use `node).*\n/gm, "")
    .replaceAll(host.base, "BASE")
    .replaceAll(String(host.port), "PORT")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?/g, "TIME")
    .replace(/\d{4}-\d{2}-\d{2},? \d{2}:\d{2}(:\d{2})?/g, "TIME")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{4},? \d{1,2}:\d{2}(:\d{2})?( [AP]M)?/g, "TIME")
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}(, \d{4})?,?( at)? \d{1,2}:\d{2}(\s?[AP]M)?/g, "TIME")
    .replace(/\b\d{13}\b/g, "MILLIS")
    .replace(/"(uptimeSeconds|pid|rssBytes|bytes|size|heapBytes|memoryBytes|diskBytes|freeBytes|ms|durationMs|latencyMs)":\s*[\d.]+/g, '"$1":N')
    .replace(/\b(pid|process) \d+/g, "$1 N")
    .replace(/Node\.js (v?[\d.]+|null)/g, "Node.js X")
    .replace(/"node":\s*(null|"v?[\d.]+")/g, '"node":X')
    .replace(/\b\d+(\.\d+)? ?(bytes|B|KB|MB|GB|TB)\b/g, "N SIZE")
    .replace(/running for \d+\w*( \d+\w+)?/g, "running for D")
    .replace(/\b\d+ (second|minute)s? ago\b/g, "N ago")
    .replace(/\bhook_[0-9a-f]{16}\b/g, "hook_ID")
    .replace(/\b(cs|s|agent)_[A-Za-z0-9_-]{6,32}(?![A-Za-z0-9_-])/g, "$1_ID")
    // How much each takes, and how a proxy's refusal is named.
    .replace(/"(rssMb|heapUsedMb)":\s*[\d.]+/g, '"$1":N')
    .replace(/reached \((0|ENOTFOUND)\)/g, "reached (NET)")
    // The Rust link keeps no count of what it carried.
    .replace(/"traffic":\{.*?\}(?=,"relay":\{"enabled")/, '"traffic":T')
    .replace(/\b[0-9a-f]{12,64}\b/g, "HEX");
}

const title = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");

/** The model both hosts are given. It runs `botkins status` in its shell when it is asked to. */
function answer(text, body) {
  if (title(text)) return "A short greeting";
  const result = resultOf(body);
  const asked = text.match(/Run this in your shell: (.+)/)?.[1];
  if (asked) {
    if (result !== null) return "The shell said:\n" + result;
    const shell = body.tools?.map((tool) => tool.function).find((tool) => /(^|_)(bash|shell)$/.test(tool.name));
    if (!shell) return "No shell among " + body.tools?.map((tool) => tool.function.name).join(", ");
    return { tools: [{ name: shell.name, arguments: { command: asked.trim(), description: "Look at Botkins" } }] };
  }
  return "Hello from the test model.";
}

/**
 * Every step is typed at both hosts. `[name, args, options]`; `args` may be a function of the host,
 * for what a host named itself. `shape` compares what is left after a step's own `plain`.
 */
function steps(model) {
  const s = [];
  const add = (args, options = {}) => s.push({ args, ...options });
  const both = (args, options) => (add(args, options), add(typeof args === "function" ? (h) => [...args(h), "--json"] : [...args, "--json"], options));
  // status, doctor and the settings, on an empty workspace.
  both(["status"]);
  add(["doctor"], { shape: (text) => text.replace(/^.*(event-loop|stalls|Node\.js).*$/gm, "") });
  both(["config", "get"]);
  add(["config", "path"]);
  add(["config", "get", "name"]);
  add(["config", "set", "name", "Test box"]);
  add(["config", "get", "name"]);
  add(["config", "set", "updates.check", "false"]);
  add(["config", "set", "link.port", "99999"]);
  add(["config", "set", "nothing.here", "1"]);
  add(["config", "edit"], { env: (h) => ({ EDITOR: h.base + "/editor", VISUAL: h.base + "/editor" }) });
  both(["config", "get"]);
  both(["update"]);
  both(["update", "--check"]);
  add(["folders"]);
  // bots
  both(["bots", "list"]);
  add(["bots", "add", "Robin", "--role", "Assistant", "--instructions", "Answer the person directly."]);
  add(["bots", "add", "Wren", "--role", "Writer"]);
  add(["bots", "add", ""]);
  both(["bots", "list"]);
  add(["bots", "edit", "Robin", "--role", "Helper"]);
  add(["bots", "edit", "Nobody", "--role", "Helper"]);
  add(["bots", "primary", "Wren"]);
  add(["bots", "flags", "Robin", "--pin"]);
  add(["bots", "duplicate", "Wren"]);
  add(["bots", "order"]);
  add(["bots", "order", "Wren", "Robin"]);
  add(["bots", "sections", "add", "Work"]);
  add(["bots", "sections", "add", "Home"]);
  add(["bots", "sections", "list"]);
  add(["bots", "sections", "rename", "Home", "House"]);
  add(["bots", "sections", "move", "House", "1"]);
  add(["bots", "flags", "Robin", "--section", "Work"]);
  add(["bots", "sections", "remove", "House", "--yes"]);
  both(["bots", "flags", "Robin"]);
  add(["bots", "tools", "Robin"]);
  add(["bots", "tools", "list", "Robin"]);
  add(["bots", "tools", "set", "Robin", "web", "off"]);
  add(["bots", "skills", "Robin"]);
  add(["bots", "access", "Robin"]);
  add(["bots", "access", "Robin", "--none"]);
  add(["bots", "access", "Robin", "--all"]);
  add(["bots", "menu", "Robin"]);
  add(["bots", "memory", "Robin"]);
  add(["bots", "memory", "Robin", "--file", (h) => h.base + "/memory.md", "--yes"]);
  add(["bots", "memory", "Robin"]);
  add(["bots", "memory", "Robin", "--search", "tea"]);
  add(["bots", "memory", "Robin", "--history"]);
  add(["bots", "profile", "Robin"]);
  add(["bots", "traces", "Robin"]);
  add(["bots", "voice-context", "Robin"]);
  add(["bots", "learning", "Robin"]);
  add(["bots", "learning", "Robin", "--off"]);
  add(["bots", "proactive", "Robin"]);
  add(["bots", "proactive", "Robin", "off", "--yes"]);
  add(["bots", "alert", "Robin"]);
  add(["bots", "reload-tools", "Robin"]);
  add(["bots", "import"]);
  add(["bots", "export", "Robin", "--output", (h) => h.work + "/robin.botkin", "--yes"]);
  add(["bots", "import-file", (h) => h.work + "/robin.botkin", "--name", "Lark", "--yes"]);
  add(["bots", "remove", "Lark", "--yes"]);
  add(["bots", "remove", "Lark", "--yes"]);
  both(["bots", "list"]);
  add(["templates", "list"]);
  add(["templates", "save", "Robin", "--name", "Helper kit"]);
  add(["templates", "list"]);
  add(["templates", "show", "Helper kit"]);
  add(["templates", "rename", "Helper kit", "Kit"]);
  add(["templates", "use", "Kit", "--name", "Finch", "--yes"]);
  add(["templates", "remove", "Kit", "--yes"]);
  add(["bots", "remove", "Finch", "--yes"]);
  // providers and models, with the model this test plays
  both(["providers", "list"]);
  add(["providers", "set", "openai-api", "--base-url", model.baseUrl, "--api", "completions", "--model", MODEL, "--yes"]);
  add(["providers", "login", "openai-api", "--token", "--yes"], { input: "test-key\n" });
  add(["providers", "list"]);
  add(["providers", "disable", "foundry"]);
  add(["providers", "enable", "foundry"]);
  add(["providers", "usage"]);
  add(["providers", "command", "openai-api"]);
  add(["models", "--default", "openai-api/" + MODEL]);
  add(["models"]);
  add(["models", "holds"]);
  add(["models", "decisions"]);
  add(["models", "router"]);
  // chats
  add(["chats", "list"]);
  add(["chat", "Robin", "-m", "Hello", "--yes", "--no-identity"]);
  add(async (h) => {
    const chats = await h.json(["chats", "list", "--bot", "Robin"]);
    h.ids.chat = (chats?.chats ?? chats)?.[0]?.id ?? "none";
    return ["chats", "show", h.ids.chat];
  });
  add(["chats", "rename", (h) => h.ids.chat, "First", "chat"]);
  add(["chats", "list"], { shape: (text) => text });
  add(["chats", "messages", (h) => h.ids.chat]);
  add(["chats", "export", (h) => h.ids.chat, "--output", "-", "--yes"]);
  add(["chats", "react", (h) => h.ids.chat, "2", "👍"]);
  add(["chats", "search", "model"]);
  add(["chats", "flags", (h) => h.ids.chat, "--pin"]);
  add(["chats", "read", "--all"]);
  add(["chats", "mentions", (h) => h.ids.chat]);
  add(["chats", "queue", (h) => h.ids.chat]);
  add(["chats", "stop", (h) => h.ids.chat]);
  add(["chats", "stop-helper", (h) => h.ids.chat]);
  add(["chats", "goal", (h) => h.ids.chat]);
  add(["chats", "compact", (h) => h.ids.chat]);
  add(["chats", "regenerate-title", (h) => h.ids.chat]);
  add(["chats", "retry", (h) => h.ids.chat]);
  add(["chats", "fork", (h) => h.ids.chat]);
  add(["chats", "reset", (h) => h.ids.chat]);
  add(["chats", "sections", "add", "Later"]);
  add(["chats", "sections", "list"]);
  add(["chats", "sections", "rename", "Later", "Soon"]);
  add(["chats", "sections", "order", "Soon"]);
  add(["chats", "sections", "set", (h) => h.ids.chat, "Soon"]);
  add(["chats", "sections", "delete", "Soon", "--yes"]);
  add(["chats", "group", "Robin", "Wren", "--title", "Both"]);
  add(["chats", "aside", (h) => h.ids.chat, "What", "did", "I", "say?"]);
  // Channels: made, changed, and what is refused of one.
  add(["chats", "channel", "create", "Weekly news"]);
  add(["chats", "channel", "create", "Weekly news", "Robin", "Robin"]);
  add(["chats", "channel", "create", "Weekly news", "Robin", "--purpose", "Plan the newsletter", "--json"]);
  add(["chats", "rename", "Weekly news", "Test"]);
  add(["chats", "regenerate-title", "Weekly news"]);
  add(["chats", "project", "Weekly news", "--none"]);
  add(["chats", "channel", "edit", "Weekly news", "Wren", "Robin"]);
  add(["chats", "channel", "edit", "Weekly news", "Wren", "Robin", "--yes", "--json"]);
  add(["chats", "show", "Weekly news"]);
  add(["chats", "list"]);
  add(["chats", "channel", "edit", "Weekly news", "--title", "News", "--purpose", "", "--json"]);
  add(["chats", "channel", "edit", "News"]);
  add(["chats", "channel", "edit", "Both", "--title", "News"]);
  add(["chats", "channel", "edit", "No such chat", "--title", "News"]);
  add(["chats", "delete", "News", "--yes"]);
  add(["chats", "delete", "Both", "--yes"]);
  add(["chats", "show", "No such chat"]);
  add(["chats", "list"]);
  // A bot's shell has the `botkins` command, which finds this host.
  // Without a question for each command, so that it runs.
  add(["preferences", "set", "approval", "all", "--yes"]);
  add(["chat", "Wren", "-m", "Run this in your shell: botkins status", "--yes", "--no-identity"], {
    name: "a bot's shell runs botkins status",
    expect: /running[\s\S]*Data folder\s+BASE\/root/,
    // A host with no Node names none.
    shape: (text) => text.replace(/Memory +\S+ \S+/g, "Memory M").replace("Node.js X, ", ""),
  });
  add(["preferences", "set", "approval", "ask"]);
  // routines
  both(["routines", "list"]);
  add(["routines", "when", "0 9 * * 1-5", "--timezone", "UTC"]);
  add(["routines", "when", "--cadence", "daily", "--at", "08:30", "--timezone", "UTC"]);
  add(["routines", "add", "Morning", "--bot", "Robin", "--prompt", "Say good morning.", "--cadence", "daily", "--at", "08:30", "--timezone", "UTC", "--yes"]);
  add(["routines", "add", "Script", "--bot", "Robin", "--script", "echo hello", "--cron", "0 9 * * *", "--timezone", "UTC", "--yes"]);
  both(["routines", "list"]);
  add(["routines", "show", "Morning"]);
  add(["routines", "pause", "Morning"]);
  add(["routines", "resume", "Morning"]);
  add(["routines", "edit", "Morning", "--name", "Early", "--at", "07:00", "--cadence", "daily", "--yes"]);
  add(["routines", "duplicate", "Early", "--name", "Copy", "--yes"]);
  add(["routines", "runs", "Early"]);
  add(["routines", "run", "Script"]);
  add(["routines", "runs", "Script"], { wait: 1500, shape: (text) => text.replace(/\d+ ?(ms|s)\b/g, "N") });
  add(["routines", "remove", "Copy", "--yes"]);
  add(["routines", "schedules"]);
  add(["routines", "show", "Nothing"]);
  both(["routines", "list"]);
  // link
  add(["devices", "list"]);
  add(["relay", "status"]);
  add(["relay", "on"]);
  add(["relay", "off"]);
  add(["relay", "reset", "--yes"]);
  add(["pair", "--no-wait", "--no-qr"], {
    shape: (text) => text.replace(/(Link +)\S+/g, "$1URL").replace(/(Code +)[A-Z0-9]+/g, "$1CODE").replace(/until \d{1,2}:\d{2}:\d{2}( [AP]M)?/g, "until TIME"),
  });
  add(["devices", "remove", "Nobody", "--yes"]);
  add(["alarms", "list", "Nobody"]);
  // at least one of every other area
  add(["plugins", "list"]);
  add(["plugins", "marketplaces"]);
  add(["plugins", "show", "nothing"]);
  add(["tools", "list"]);
  add(["tools", "add", "docs", "--url", "http://127.0.0.1:9/mcp", "--all-bots", "--yes"]);
  add(["tools", "show", "docs"]);
  add(["tools", "disable", "docs"]);
  add(["tools", "forget-approvals"]);
  add(["skills", "list"]);
  add(["skills", "add", "Tea", "--description", "How to make tea", "--instructions", "Boil water.", "--all-bots"]);
  add(["skills", "show", "Tea"]);
  add(["skills", "folders"]);
  add(["profile", "status"]);
  add(["node", "status"]);
  add(["node", "approvals"]);
  add(["hosts", "list"]);
  add(["resources"]);
  add(["telemetry", "status"]);
  add(["telemetry", "off"]);
  add(["ids"]);
  add(["learning", "status"]);
  add(["identity"]);
  add(["identity", "set", "Sam", "--role", "Owner"]);
  add(["identity"]);
  add(["marketplace", "list"]);
  add(["workspace", "status"], { wait: 1500 });
  add(["workspace", "stats"]);
  add(["workers", "list"]);
  add(["workflows", "list"]);
  add(["hooks", "list"]);
  add(["hooks", "add", "--name", "Note", "--event", "Stop", "--command", "true", "--yes"]);
  add(["hooks", "show", "Note"]);
  add(["projects", "add", (h) => h.home + "/garden", "--name", "Garden"]);
  add(["projects", "list"]);
  add(["todos", "add", "Garden", "Water", "the", "plants"]);
  add(["todos", "list", "Garden"]);
  add(["tasks", "add", "Prune", "--project", "Garden"]);
  add(["tasks", "list"]);
  add(["notes", "list"]);
  add(["jobs", "list", "Garden"]);
  add(["chats", "project", (h) => h.ids.chat, "Garden"]);
  add(["artifacts", "list", "--bot", "Robin"]);
  add(["files", "places", (h) => h.ids.chat]);
  add(["wiki", "tree"]);
  add(["people", "list"]);
  add(["people", "save", "--name", "Alex", "--summary", "A friend"]);
  add(["preferences", "show"]);
  add(["preferences", "harnesses"]);
  add(["orchestration", "list"]);
  add(["usage", "turns", "--limit", "1"], { shape: (text) => text.replace(/\$?\d+(\.\d+)?/g, "N") });
  add(["cache", "show"]);
  add(["mac-tools", "status"]);
  add(["credentials", "list"]);
  add(["vault", "list"]);
  add(["password-managers", "list"]);
  add(["voice", "show"]);
  add(["images", "show"]);
  add(["spaces", "list"]);
  add(["spaces", "add", "Home"]);
  add(["panels", "list"]);
  add(["cards", "list"]);
  add(["goals", "add", "Sleep", "--bot", "Robin"]);
  add(["sharing", "list"]);
  add(["team", "show"]);
  add(["apps", "connected"]);
  add(["pi", "list"]);
  add(["channels", "list"]);
  add(["github", "status"]);
  add(["payments", "status"]);
  add(["permissions", "show"]);
  add(["simulators", "status"]);
  add(["tools", "nonsense"]);
  add(["doctor"], { shape: (text) => text.replace(/^.*(event-loop|stalls|Node\.js).*$/gm, "") });
  both(["status"]);
  return s;
}

test("the headless host answers the command line as the JavaScript one does", { timeout: 15 * 60_000 }, async (t) => {
  assert.ok(existsSync(HOST), "Build the host first: " + HOST);
  const proxy = await refusingProxy();
  const model = await startModel(answer);
  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.close()));
    await model.close();
    proxy.close();
  });
  for (const kind of ["js", "rust"]) {
    const host = await start(kind, proxy);
    hosts.push(host);
    writeFileSync(join(host.base, "memory.md"), "Likes tea.\n");
    writeFileSync(
      join(host.base, "editor"),
      "#!" + process.execPath + "\nconst fs = require('node:fs');\nconst file = process.argv[2];\nconst value = JSON.parse(fs.readFileSync(file, 'utf8'));\nvalue.name = 'Edited box';\nfs.writeFileSync(file, JSON.stringify(value, null, 2));\n",
    );
    chmodSync(join(host.base, "editor"), 0o700);
  }
  const [js, rust] = hosts;

  await t.test("the start is said in the same words", () => {
    const lines = (host) => plain(host, host.out).split("\n").filter((line) => line.startsWith("TIME info"));
    assert.deepEqual(lines(rust), lines(js));
  });

  const differ = [];
  const missed = [];
  let same = 0;
  for (const step of steps(model)) {
    if (step.wait) await sleep(step.wait);
    const said = [];
    let name = step.name;
    for (const host of hosts) {
      let args = typeof step.args === "function" ? await step.args(host) : step.args;
      args = args.map((arg) => (typeof arg === "function" ? arg(host) : arg));
      name ??= plain(host, args.join(" "));
      const env = typeof step.env === "function" ? step.env(host) : step.env;
      const out = await host.run(args, { input: step.input, env });
      const shape = step.shape ?? ((text) => text);
      said.push({ code: out.code, stdout: shape(plain(host, out.stdout)), stderr: shape(plain(host, out.stderr)) });
    }
    if (step.expect && !step.expect.test(said[1].stdout + said[1].stderr)) missed.push(name + ": " + said[1].stdout + said[1].stderr);
    // To see which steps only compare two refusals.
    if (process.env.TERMINAL_REFUSED && said[0].code !== 0) console.log("REFUSED " + name + " :: " + (said[0].stderr || said[0].stdout).split("\n")[0].slice(0, 160));
    if (JSON.stringify(said[0]) === JSON.stringify(said[1])) same++;
    else differ.push({ name, js: said[0], rust: said[1] });
  }

  if (process.env.TERMINAL_SHOW) {
    for (const one of differ) {
      console.log("=== " + one.name);
      for (const kind of ["js", "rust"]) console.log("--- " + kind + " (" + one[kind].code + ")\n" + (one[kind].stdout + one[kind].stderr).slice(0, Number(process.env.TERMINAL_SHOW) > 1 ? 1e6 : 1500));
    }
  }
  t.diagnostic(same + " commands print the same on both hosts, " + differ.length + " differ");

  await t.test("the logs are read", async () => {
    const lines = async (host) => {
      const said = await host.run(["logs", "-n", "200"]);
      assert.equal(said.code, 0, said.stderr);
      return plain(host, said.stdout).split("\n");
    };
    for (const host of hosts) assert.ok((await lines(host)).some((line) => line.includes("Ready. Control socket: BASE/root/run/botkins.sock")));
  });

  await t.test("stop ends both in the same words, with nothing left behind", async () => {
    const said = [];
    for (const host of hosts) {
      const out = await host.run(["stop", "--yes"]);
      said.push({ code: out.code, text: plain(host, out.stdout + out.stderr) });
      const code = await Promise.race([host.ended, sleep(30_000, "still running", { ref: false })]);
      // Node ends with 13 when a stop that was asked from inside leaves its `serve` waiting.
      assert.ok(code === 0 || (host.kind === "js" && code === 13), host.kind + " ended with " + code);
      assert.ok(!existsSync(join(host.root, "run/botkins.sock")), host.kind + " leaves no socket");
    }
    assert.deepEqual(said[1], said[0]);
    const after = [];
    for (const host of hosts) {
      const out = await host.run(["status"]);
      after.push({ code: out.code, text: plain(host, out.stdout + out.stderr) });
    }
    assert.deepEqual(after[1], after[0]);
  });

  await t.test("a config with problems is refused in the same words, and nothing starts", async () => {
    const said = [];
    for (const host of hosts) {
      writeFileSync(join(host.root, "config.json"), JSON.stringify({ link: { port: 0 }, nothing: true }));
      const out = await host.boot().then(
        () => "started",
        (error) => plain(host, error.message.split("\n").slice(1).join("\n")),
      );
      said.push({ out, code: await host.ended });
    }
    assert.deepEqual(said[1], said[0]);
  });

  assert.deepEqual(missed, [], "what a step had to say on the Rust host");
  assert.deepEqual(differ.map((one) => one.name).filter((name) => !KNOWN.includes(name)), [], "a command differs that is not known to (TERMINAL_SHOW=1 shows it)");
});

/**
 * The commands whose answers may differ. None of these is the terminal host's own: each is a part of
 * the Rust host that the window meets too. The first five depend on which turns had ended.
 */
const KNOWN = [
  // A command menu is listed for a bot whose model's provider is switched off; the JavaScript host refuses (engine).
  "bots menu Robin",
  // A finished turn that used no tool has no line in the resources report.
  "resources",
  // Upkeep's goal study, which the added goal starts on the JavaScript host, is not run (one run less).
  "workspace status",
  "workspace stats",
  // The version of the harness program is told as the app's here (bk-plans).
  "preferences harnesses",
  // The Rust host has one harness, so there is no choice of one or of its engine to show (bk-prefs, boot).
  "preferences show",
  // An upkeep turn with a model at an address of this computer is counted as local, not as a key (usage).
  "usage turns --limit 1",
  // A space the owner makes is not pinned: the Link's `space_made` hook is not connected (bk-integration, assemble).
  "sharing list",
  // The catalog is asked for before the sign-in is looked at (bk-connects).
  "apps connected",
  // The Rust host has no Pi packages.
  "pi list",
];

test("the host of the desktop app has the control socket, and refuses what only a service does", { timeout: 3 * 60_000 }, async (t) => {
  // The stand-in for the app takes the host from the build folder.
  process.env.CARGO_TARGET_DIR = dirname(dirname(HOST));
  const { startShell } = await import("../shell/shell.mjs");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "bkt-")));
  const root = join(base, "root");
  const home = join(base, "home");
  for (const folder of [root, home]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const proxy = await refusingProxy();
  const closed = "http://127.0.0.1:" + proxy.address().port;
  const env = { HOME: home, BOTKINS_FOLDERS_HOME: home, BOTKINS_PROVIDERS: "openrouter", BOTKINS_TELEMETRY: "0", DO_NOT_TRACK: "1", HTTP_PROXY: closed, HTTPS_PROXY: closed, http_proxy: closed, https_proxy: closed, NO_PROXY: "127.0.0.1,localhost" };
  // Not a trial: a trial has no socket, as in the JavaScript app.
  const host = await startShell({ root, args: ["--link-port", "0"], env });
  t.after(() => {
    host.child.kill("SIGKILL");
    proxy.close();
    rmSync(base, { recursive: true, force: true });
  });
  const { peer } = await host.attach();
  const socket = join(root, "run/botkins.sock");
  for (const end = Date.now() + 30_000; !existsSync(socket); await sleep(50)) assert.ok(Date.now() < end, "no control socket\n" + host.log());
  const run = (...args) =>
    new Promise((done) => {
      execFile(process.execPath, ["--no-warnings", CLI, "--data-dir", root, ...args], { env: { PATH: "/usr/bin:/bin", HOME: home }, timeout: 60_000 }, (error, stdout, stderr) =>
        done({ code: error ? error.code : 0, text: stdout + stderr }),
      );
    });
  assert.ok(existsSync(join(root, "run/bin/botkins")), "a bot's shell has the command");
  const status = await run("status");
  assert.equal(status.code, 0, status.text);
  assert.match(status.text, /running/);
  const bots = await run("bots", "add", "Robin");
  assert.equal(bots.code, 0, bots.text);
  assert.match((await run("bots", "list")).text, /Robin/);
  assert.match((await run("config", "get")).text, /The desktop app has no config file/);
  assert.match((await run("stop", "--yes")).text, /`stop` ends the terminal host's service/);
  assert.match(readFileSync(join(root, "logs/botkins.log"), "utf8"), /Control socket: .*botkins\.sock/);
  await peer.request("shell.quit");
  assert.deepEqual(await host.ended, { code: 0, signal: null });
  assert.ok(!existsSync(socket), "the socket is taken away when the app's host stops");
});
