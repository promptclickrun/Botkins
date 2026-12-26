// The same command lines, one real service of the JavaScript host and one control socket of the Rust
// host, and the same answer needed from both. Run by tests/parity.rs, which starts the Rust side and
// names its socket:
//   node tests/parity.mjs --socket <path of the Rust control socket> [--only <word>] [--show]
// The JavaScript service is the real one (desktop/desktop/terminal/serve.mjs, `trial: true`) in a
// temporary folder, with a port of its own and no model, no account and no network. Every command is the real
// `botkins` command line (desktop/cli/main.mjs) with `--json`; the ids and times in the answers are
// made the same on both sides, and nothing else may differ. The answers that are known to differ are
// in DIFFERENCES, each with the reason, so that a new difference is never lost among them.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareComputers } from "./parity-computers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
const load = (file) => import(join(desktop, file));
const { main } = await load("cli/main.mjs");
const { terminalPaths } = await load("desktop/terminal/paths.mjs");
const { startService } = await load("desktop/terminal/serve.mjs");
const { controlClient } = await load("desktop/terminal/socket.mjs");

const { values: args } = parseArgs({ options: { socket: { type: "string" }, names: { type: "string" }, only: { type: "string" }, show: { type: "boolean" } } });
if (!args.socket) throw new Error("--socket names the control socket of the Rust host");

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** The real JavaScript service, in a folder of its own. */
async function javascriptService() {
  const dir = mkdtempSync(join(tmpdir(), "bk-parity-"));
  const paths = terminalPaths({ root: join(dir, "r"), env: {} });
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ link: { port: await freePort(), announce: false } }));
  const running = await startService({ paths, version: "9.9.9", trial: true });
  return { socket: paths.socket, running, stop: async () => (await running.stop("the comparison ended"), rmSync(dir, { recursive: true, force: true })) };
}

/** Pairs the Rust host with a computer: parity.rs does it, as asked on a line of its own, and says which one it is. */
const said = createInterface({ input: process.stdin });
const replies = said[Symbol.asyncIterator]();
async function pairRust(address, code) {
  process.stdout.write(JSON.stringify({ pair: { address, code } }) + "\n");
  const reply = JSON.parse((await replies.next()).value);
  if (reply.error) throw new Error(reply.error);
  return reply;
}

/** The calls that the command lines made. */
const asked = new Set();

/** One command line against one socket. */
async function run(socket, argv, input = "") {
  const client = controlClient(socket, { timeout: 40_000 });
  const call = client.call.bind(client);
  client.call = (method, ...rest) => (asked.add(method), call(method, ...rest));
  let out = "";
  let err = "";
  const stdin = Readable.from(input ? [input] : []);
  stdin.isTTY = false;
  const sink = (take) => new Writable({ write: (chunk, _encoding, done) => (take(String(chunk)), done()) });
  const exit = await main(argv, { stdout: sink((text) => void (out += text)), stderr: sink((text) => void (err += text)), stdin, env: {}, client });
  return { exit, out, err };
}

// ── the same words on both sides ─────────────────────────────────────────────────────────────────
const ID = /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]+-[0-9a-f]{8,}|[0-9a-f]{16,}|(?:s|tf|n)_[a-z0-9]{8,}|gol_[0-9A-Z]{26})\b/g;
// A moment in milliseconds written inside a text, such as the id of a goal's evidence.
const MILLISECONDS = /\b1\d{12}\b/g;
const TIME = /\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?\b/g;
// The same moment as a person reads it in an exported chat: the two hosts can be on two sides of a minute.
const CLOCK = /\b\d{4}-\d\d-\d\d \d{1,2}:\d\d [AP]M\b/g;
const TIME_KEY = /(?:At|Time|time|Ms|ms|Seconds|seconds|Ago|ago|since|Since|^at|uptime|started|updated|created|modified|expires)$/;

/** Ids become `<id1>`, `<id2>`… in the order an answer has them, so two answers that use the same ids the same way are the same. */
function normaliser() {
  const seen = new Map();
  const word = (text) =>
    text.replace(TIME, "<time>").replace(CLOCK, "<clock>").replace(MILLISECONDS, "<number>").replace(ID, (id) => {
      if (!seen.has(id)) seen.set(id, `<id${seen.size + 1}>`);
      return seen.get(id);
    });
  const walk = (value, key = "") => {
    if (typeof value === "string") return word(value);
    if (typeof value === "number" && TIME_KEY.test(key)) return "<number>";
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, name)]));
    return value;
  };
  return (result) => {
    // Each answer is counted by itself: an id that only one side showed earlier, in a part that isn't compared, says nothing of this one.
    seen.clear();
    let out = result.out;
    try {
      out = JSON.stringify(walk(JSON.parse(result.out)), null, 1);
    } catch {
      out = word(result.out);
    }
    return { exit: result.exit, out, err: word(result.err) };
  };
}

// ── the commands ─────────────────────────────────────────────────────────────────────────────────
// Each step is a command line. A step after others may use what they made, by name, or "{id}" for the id
// that the side's last new thing got, or "{chat}" for the chat of the side's last list of one bot's chats. Nothing needs a model or an account, so a step that works on a
// fresh service works the same on the other one.
const STEPS = [
  ["bots", "list", "--json"],
  ["bots", "add", "Nova", "--json"],
  ["bots", "add", "Orbit", "--json"],
  ["bots", "add", "Pip", "--json"],
  ["bots", "list", "--json"],
  ["bots", "duplicate", "Orbit", "--json"],
  ["bots", "primary", "Pip", "--json"],
  ["bots", "list", "--json"],
  ["bots", "tools", "Nova", "--json"],
  ["bots", "skills", "Nova", "--json"],
  ["bots", "access", "Nova", "--json"],
  ["bots", "menu", "Nova", "--json"],
  ["bots", "flags", "Nova", "--json"],
  ["bots", "remove", "Nobody", "--json"],
  ["bots", "order", "Pip", "Nova", "--json"],
  ["bots", "sections", "--json"],
  ["bots", "sections", "add", "Work", "--json"],
  ["bots", "flags", "Nova", "--section", "Work", "--json"],
  ["bots", "sections", "--json"],
  ["bots", "memory", "Nova", "--json"],
  ["bots", "proactive", "Nova", "--json"],
  ["bots", "profile", "Nova", "--json"],
  ["bots", "learning", "Nova", "--json"],
  ["templates", "save", "Nova", "--json"],
  ["templates", "list", "--json"],
  ["chats", "list", "--json"],
  ["chats", "list", "--bot", "Nova", "--json"],
  ["chats", "show", "nothing", "--json"],
  ["chats", "queue", "nothing", "--json"],
  ["chats", "sections", "list", "--json"],
  ["workers", "list", "--json"],
  ["workers", "show", "nothing", "--json"],
  ["projects", "list", "--json"],
  ["projects", "add", "--name", "Alpha", "--json"],
  ["projects", "add", "--name", "Beta", "--description", "Second one", "--json"],
  ["projects", "list", "--json"],
  ["projects", "show", "Alpha", "--json"],
  ["projects", "rename", "Alpha", "Alpha2", "--json"],
  ["projects", "edit", "Beta", "--color", "teal", "--json"],
  ["projects", "show", "Nobody", "--json"],
  ["todos", "add", "Alpha2", "Write the docs", "--json"],
  ["todos", "add", "Alpha2", "Ship it", "--json"],
  ["todos", "list", "Alpha2", "--json"],
  ["todos", "done", "Alpha2", "1", "--json"],
  ["todos", "show", "Alpha2", "2", "--json"],
  ["todos", "list", "Alpha2", "--json"],
  ["jobs", "list", "Alpha2", "--json"],
  ["notes", "notebook", "Alpha2", "--json"],
  ["projects", "coordinator", "Alpha2", "--json"],
  ["projects", "brief", "Alpha2", "--json"],
  ["projects", "changes", "Alpha2", "--json"],
  ["projects", "remove", "Beta", "--yes", "--json"],
  ["projects", "list", "--json"],
  ["tools", "list", "--json"],
  ["tools", "show", "nothing", "--json"],
  ["skills", "list", "--json"],
  ["skills", "show", "nothing", "--json"],
  ["plugins", "list", "--json"],
  ["plugins", "show", "nothing", "--json"],
  ["routines", "list", "--json"],
  ["routines", "show", "nothing", "--json"],
  ["preferences", "show", "--json"],
  ["preferences", "set", "no.such.preference", "yes", "--json"],
  ["orchestration", "list", "--json"],
  ["voice", "show", "--json"],
  ["voice", "options", "--json"],
  ["images", "show", "--json"],
  ["wiki", "tree", "--json"],
  ["wiki", "search", "nothing", "--json"],
  ["credentials", "list", "--json"],
  ["credentials", "audit", "--json"],
  ["team", "show", "--json"],
  ["team", "roles", "--json"],
  ["team", "invites", "--json"],
  ["people", "list", "--json"],
  ["people", "show", "nobody", "--json"],
  ["hosts", "list", "--json"],
  ["channels", "list", "--json"],
  ["permissions", "show", "--json"],
  ["simulators", "list", "--json"],
  ["payments", "list", "--json"],
  ["hooks", "list", "--json"],
  ["apps", "list", "--json"],
  ["usage", "show", "--json"],
  ["usage", "prices", "--json"],
  ["cache", "show", "--json"],
  ["workspace", "stats", "--json"],
  // ── spaces, panels, cards and goals ──
  ["spaces", "list", "--json"],
  ["spaces", "show", "Today", "--json"],
  ["spaces", "show", "nothing", "--json"],
  ["spaces", "add", "Lab", "--json"],
  ["spaces", "rename", "Lab", "Workshop", "--json"],
  ["spaces", "project", "Workshop", "Alpha2", "--json"],
  ["spaces", "show", "Workshop", "--json"],
  ["spaces", "project", "Workshop", "--none", "--json"],
  ["spaces", "remove", "Workshop", "--json"],
  ["spaces", "remove", "Workshop", "--yes", "--json"],
  ["spaces", "list", "--json"],
  ["panels", "list", "--json"],
  ["panels", "list", "--space", "Today", "--bot", "Nova", "--json"],
  ["panels", "show", "nothing", "--json"],
  ["panels", "refresh", "nothing", "--json"],
  ["cards", "brief", "--json"],
  ["cards", "set-brief", "Keep it short.", "--json"],
  ["cards", "brief", "--json"],
  ["goals", "add", "Run", "five", "kilometres", "--body", "By spring", "--category", "health", "--json"],
  ["goals", "add", "Nonsense", "--category", "nonsense", "--json"],
  ["goals", "show", "Run five kilometres", "--json"],
  ["goals", "progress", "Run five kilometres", "Ran two today", "--json"],
  ["goals", "doc", "Run five kilometres", "# Plan", "--json"],
  ["goals", "note", "Run five kilometres", "week1.md", "Slow and steady", "--json"],
  ["goals", "letter-read", "Run five kilometres", "soon", "--json"],
  ["goals", "leads", "Nova", "--json"],
  ["cards", "list", "--json"],
  ["cards", "list", "--kind", "goal", "--status", "open", "--json"],
  ["cards", "show", "nothing", "--json"],
  ["cards", "act", "Run five kilometres", "read", "--json"],
  ["cards", "act", "Run five kilometres", "delete", "--json"],
  ["cards", "act", "Run five kilometres", "delete", "--yes", "--json"],
  ["cards", "list", "--json"],
  // ── the task board ──
  ["tasks", "list", "--json"],
  ["tasks", "add", "Write", "the", "guide", "--priority", "high", "--json"],
  ["tasks", "add", "Check it", "--bot", "Nova", "--details", "Read the words", "--after", "Write the guide", "--project", "Alpha2", "--status", "later", "--json"],
  ["tasks", "add", "The big one", "--kind", "epic", "--json"],
  ["tasks", "add", "A part", "--parent", "The big one", "--assignee", "owner", "--json"],
  ["tasks", "list", "--json"],
  ["tasks", "show", "Write the guide", "--json"],
  ["tasks", "show", "The big one", "--json"],
  ["tasks", "show", "nothing", "--json"],
  ["tasks", "edit", "Write the guide", "--title", "Write the manual", "--reviewer", "owner", "--target-date", "2027-03-01", "--json"],
  ["tasks", "edit", "Write the manual", "--json"],
  ["tasks", "edit", "Write the manual", "--assignee", "nobody at all", "--json"],
  ["tasks", "list", "--assignee", "Nova", "--json"],
  ["tasks", "list", "--project", "Alpha2", "--json"],
  ["tasks", "list", "--status", "nowhere", "--json"],
  ["tasks", "inbox", "--json"],
  ["tasks", "stats", "--json"],
  ["tasks", "stats", "--project", "Alpha2", "--json"],
  ["tasks", "stats", "--stuck-hours", "0", "--json"],
  ["tasks", "filters", "--json"],
  ["tasks", "filter-save", "Pressing", "--priority", "high", "--json"],
  ["tasks", "filter-save", "Nothing", "--json"],
  ["tasks", "filters", "--json"],
  ["tasks", "filter", "Pressing", "--json"],
  ["tasks", "filter-rename", "Pressing", "First", "--json"],
  ["tasks", "filter-remove", "First", "--yes", "--json"],
  ["tasks", "move", "Write the manual", "blocked", "--note", "Waiting for words", "--json"],
  ["tasks", "move", "Write the manual", "nowhere", "--json"],
  ["tasks", "move", "A part", "review", "--json"],
  ["tasks", "review", "A part", "approved", "--json"],
  ["tasks", "interject", "Write the manual", "Also mind the dates", "--json"],
  ["tasks", "stage", "Write the manual", "done", "--json"],
  ["tasks", "gate", "Write the manual", "approve", "--json"],
  ["tasks", "pipeline", "A part", "nothing", "--json"],
  ["tasks", "pipeline", "A part", "none", "--json"],
  ["projects", "pipeline", "Alpha2", "--json"],
  ["projects", "pipeline", "Alpha2", "none", "--json"],
  ["tasks", "remove", "A part", "--json"],
  ["tasks", "remove", "A part", "--yes", "--json"],
  ["tasks", "list", "--json"],
  // ── working notes ──
  ["notes", "list", "--json"],
  ["notes", "add", "Alpha2", "The guide lives in docs.", "--kind", "finding", "--json"],
  ["notes", "show", "{id}", "--json"],
  ["notes", "list", "--project", "Alpha2", "--kind", "finding", "--json"],
  ["notes", "resolve", "{id}", "--reason", "Moved", "--json"],
  ["notes", "list", "--json"],
  ["notes", "list", "--resolved", "--json"],
  ["notes", "remove", "{id}", "--yes", "--json"],
  ["notes", "show", "nothing", "--json"],
  // ── reading chats ──
  ["chats", "search", "nothing", "--json"],
  ["chats", "list", "--bot", "Nova", "--json"],
  ["chats", "messages", "{chat}", "--json"],
  ["chats", "messages", "nothing", "--json"],
  ["chats", "export", "{chat}", "--json"],
  ["chats", "goal", "{chat}", "show", "--json"],
  ["chats", "goal", "{chat}", "pause", "--json"],
  // ── a channel's shared work (nothing here names a repository that could be reached) ──
  ["chats", "channel", "create", "Bike shop plans", "Nova", "Pip", "--purpose", "Plan", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goals", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal", "--text", "Ship it", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal", "Ship it", "--done", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal", "nothing", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal", "--text", "", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "lead", "Pip", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "lead", "Nobody", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "brief", "--text", "Keep it small.", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "brief", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "history", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "restore", "nothing", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "repo", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "repo-detach", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "repo-sync", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "repo-resolve", "nothing", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "repo-attach", "not a repository", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goals", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal-remove", "Ship it", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "goal-remove", "Ship it", "--json"],
  ["chats", "channel", "work", "Bike shop plans", "nothing", "--json"],
  ["chats", "channel", "work", "nothing", "goals", "--json"],
  ["chats", "channel", "work", "Alpha2", "goals", "--json"],
  ["chats", "channel", "work", "Alpha2", "repo", "--json"],
  ["not-a-command", "--json"],
];

/** Where two answers differ: the paths, with what each has there (at most a dozen). */
function differences(a, b, path = "", found = []) {
  if (found.length >= 12) return found;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differences(a[key], b[key], path + "." + key, found);
  } else if (JSON.stringify(a) !== JSON.stringify(b)) found.push(`${path || "."}: js ${JSON.stringify(a)?.slice(0, 160)} / rust ${JSON.stringify(b)?.slice(0, 160)}`);
  return found;
}
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** Answers that are known to differ, by command line: what differs and why. */
const DIFFERENCES = {
  "bots tools Nova --json": "the first-party skills are the skills crate's, which the Rust assembly does not hold yet",
  "bots skills Nova --json": "the first-party skills are the skills crate's, which the Rust assembly does not hold yet",
  "skills list --json": "the first-party skills are the skills crate's, which the Rust assembly does not hold yet",
  "bots menu Nova --json": "the menu is the harness's own answer, and the comparison starts no harness",
  "voice show --json": "the JavaScript host reads which provider accounts this computer holds",
  "hosts list --json": "the name of this computer comes from the operating system in one host and from the phone link in the other",
  "simulators list --json": "the simulators feature is not in the Rust assembly yet",
  "cache show --json": "the cache feature is not in the Rust assembly yet",
  "workers show nothing --json": "background commands are in the same list, which came after the JavaScript host was frozen",
  "workspace stats --json": "the size of the folder, and the automation counts of the computer-use feature, differ",
};

/** An answer without the two preferences that choose a harness (here is one, so there is nothing to choose) and without the dock's and the Home screen, which came after the JavaScript host was frozen. */
const oneHarness = (answer) => {
  const less = (text) => text.replace(/"(harness(Engine)?|dock\.\w+|appearance\.homeScreen)":("[^"]*"|true|false),/g, "").replace(/ (harness(Engine)?|dock\.\w+|appearance\.homeScreen),/g, "");
  return { ...answer, out: less(answer.out), err: less(answer.err) };
};

/** The calls of the JavaScript host that the Rust control socket does not answer: the call and why. The list is the check that none is lost. */
const NOT_ANSWERED = {
  "preferences.harnesses": "there is one harness, so there are none to list",
  "profile.approve": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.connect": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.deleteAccount": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.disconnect": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.finish": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.home": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.markMigrationPrompted": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.optOut": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.reconnect": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.refresh": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.revoke": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.signOut": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.start": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.status": "registered only when the host gives Terminal::profile(); the comparison host has none",
  "profile.update": "registered only when the host gives Terminal::profile(); the comparison host has none",
};

/** Every call that the JavaScript host answers, against what the Rust host answers (`--names`, one to a line). */
async function missingCalls() {
  if (!args.names) return [];
  const { controlApi } = await load("desktop/terminal/control.mjs");
  const anything = new Proxy(function () {}, { get: (_, key) => (key === "then" ? undefined : anything), apply: () => anything });
  const js = Object.keys(controlApi(new Proxy({}, { get: (_, key) => (key === "then" ? undefined : anything) })));
  const rust = new Set(readFileSync(args.names, "utf8").split("\n"));
  return js.filter((name) => !rust.has(name) && !Object.hasOwn(NOT_ANSWERED, name)).sort();
}

const only = args.only;
const rust = args.socket;
const js = await javascriptService();
let failures = 0;
let compared = 0;
try {
  const sides = [js.socket, rust].map((socket) => ({ socket, normal: normaliser(), id: "none", chat: "none" }));
  for (const argv of STEPS) {
    const line = argv.join(" ");
    if (only && only !== "computers" && !line.includes(only)) continue;
    const answers = [];
    for (const side of sides) {
      const answer = await run(side.socket, ["--socket", side.socket, ...argv.map((word) => (word === "{id}" ? side.id : word === "{chat}" ? side.chat : word))]);
      const made = parsed(answer.out);
      if (argv[1] === "add" && typeof made?.id === "string") side.id = made.id;
      if (argv[0] === "chats" && argv[1] === "list" && argv[2] === "--bot" && made?.[0]) side.chat = made[0].id;
      answers.push(side.normal(oneHarness(answer)));
    }
    const [fromJs, fromRust] = answers;
    compared += 1;
    const same = JSON.stringify(fromJs) === JSON.stringify(fromRust);
    if (args.show) console.log(`${same ? "same" : "DIFFERENT"}: botkins ${line}\n  js:   ${JSON.stringify(fromJs).slice(0, 400)}\n  rust: ${JSON.stringify(fromRust).slice(0, 400)}`);
    if (same) continue;
    if (DIFFERENCES[line]) continue;
    failures += 1;
    console.error(`DIFFERENT: botkins ${line}`);
    console.error(`  exit: js ${fromJs.exit}, rust ${fromRust.exit}`);
    for (const line of differences(parsed(fromJs.out), parsed(fromRust.out))) console.error("  " + line);
    if (fromJs.err !== fromRust.err) console.error(`  stderr: js ${JSON.stringify(fromJs.err.slice(0, 200))} / rust ${JSON.stringify(fromRust.err.slice(0, 200))}`);
  }
  // ── the person's other computers ──
  if (!only || only === "computers") {
    const sides = [
      { name: "js", socket: js.socket, pair: (address, code) => js.running.service.remote.pair({ address, code }) },
      { name: "rust", socket: rust, pair: pairRust },
    ];
    const found = await compareComputers(sides, { run, parsed, normaliser, differences, known: DIFFERENCES, show: args.show });
    compared += found.compared;
    failures += found.failures;
  }
} finally {
  await js.stop();
}
const missing = await missingCalls();
if (missing.length) {
  failures += missing.length;
  console.error(`${missing.length} calls of the JavaScript host are not answered, and are not in NOT_ANSWERED:\n${missing.join("\n")}`);
}
console.log(`${compared} command lines compared (${asked.size} calls), ${failures} different or missing`);
process.exit(failures ? 1 : 0);
