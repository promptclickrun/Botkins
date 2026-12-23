// Runs the real `desktop/cli/botkins.mjs` and the Rust `botkins` with the same command lines against the same
// scripted control socket, and compares standard output, standard error, the exit code and the calls that were made.
//
//   node tests/parity.mjs [--bin <botkins>] [--filter <text>] [--part <1/4>] [--list] [--verbose] [--hostile]
//
// --part runs one share of the cases, so that a few of these can run side by side.
//
// --hostile runs only the Rust program, on a pseudo terminal, with every name and text in the answers ending in characters
// that move the cursor, change colours and turn text around, and fails for each command that lets one reach the terminal.
// (The JavaScript command line lets some through, `bots list` among them, so there is nothing to compare with.)
//
// A case is { name, argv, replies?, stdin?, env?, files?, noServer?, asBuilt? } (tests/parity/*.mjs). `replies` maps a method to what the socket
// answers: a value, { $error: { message, code } }, { $seq: [first, second, …] }, or a function (args, calls) → either.
// A method that has no reply is refused, so a command that makes a call nobody expected shows as a difference.
// Everything runs in a temporary folder (BOTKINS_DATA_DIR, HOME, TMPDIR); never the person's own Botkins.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const crate = resolve(here, "..");
const repo = resolve(crate, "../../..");
const flag = (name) => process.argv.includes("--" + name);
const value = (name) => (process.argv.includes("--" + name) ? process.argv[process.argv.indexOf("--" + name) + 1] : undefined);
const NODE = process.env.BOTKINS_NODE || process.execPath;
const BIN = value("bin") || process.env.BOTKINS_BIN;
if (!BIN) throw new Error("Give the Rust program: --bin <path to botkins> (or BOTKINS_BIN).");

const cases = [];
const files = readdirSync(join(here, "parity")).filter((name) => name.endsWith(".mjs")).sort();
for (const file of files) cases.push(...(await import(pathToFileURL(join(here, "parity", file)))).default);
const [part, parts] = (value("part") ?? "1/1").split("/").map(Number);
if (!(part >= 1 && part <= parts)) throw new Error("--part is like 1/4.");
if (parts > 1) cases.splice(0, cases.length, ...cases.filter((_, at) => at % parts === part - 1));
if (flag("list")) {
  for (const item of cases) console.log(item.name);
  process.exit(0);
}

async function scripted(socket, replies) {
  const calls = [];
  const state = Object.fromEntries(Object.entries(replies ?? {}).map(([method, entry]) => [method, typeof entry === "object" && entry && "$seq" in entry ? { ...entry, used: 0 } : entry]));
  const server = createServer((req, res) => {
    const send = (body) => {
      const text = JSON.stringify(body);
      res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/hello") return send({ app: "botkins", api: 1, version: "0.0.0", pid: 1 });
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { method, args } = JSON.parse(body);
      calls.push({ method, args });
      if (!Object.hasOwn(state, method)) return send({ ok: false, error: { message: "No reply is scripted for " + method + ".", code: "UNSCRIPTED" } });
      const entry = state[method];
      let answer = typeof entry === "function" ? entry(args, calls) : entry;
      if (answer && typeof answer === "object" && "$seq" in answer) {
        answer = answer.$seq[Math.min(entry.used, answer.$seq.length - 1)];
        entry.used++;
      }
      if (answer && typeof answer === "object" && "$error" in answer) return send({ ok: false, error: answer.$error });
      send({ ok: true, value: answer === undefined ? null : answer });
    });
  });
  await new Promise((done) => server.listen(socket, done));
  return { calls, close: () => new Promise((done) => server.close(done)) };
}

function exec(program, args, { cwd, env, stdin }) {
  return new Promise((done) => {
    const child = spawn(program, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
    child.on("close", (code, signal) => done({ stdout, stderr, code: code ?? signal }));
  });
}

/** The program with a terminal for its input and output: everything the terminal got, and no exit code. */
function onTerminal(program, args, { cwd, env }) {
  return new Promise((done) => {
    const child = spawn("python3", [join(here, "pty_run.py")]);
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    // A command that asks something is stopped with ctrl-c.
    child.on("close", () => done({ stdout: JSON.parse(stdout).outputs.join(""), stderr: "", code: 0 }));
    child.stdin.end(JSON.stringify({ argv: [program, ...args], env, cwd, size: [200, 60], steps: [["", 1.0], ["\u0003", 0.2]] }));
  });
}

async function once(program, prefix, item, run = exec) {
  const root = mkdtempSync(join("/tmp", "bkp-"));
  const data = join(root, "d");
  mkdirSync(join(data, "run"), { recursive: true });
  const socket = join(data, "run", "botkins.sock");
  const server = item.noServer ? { calls: [], close: async () => {} } : await scripted(socket, item.replies);
  const files = item.files ?? {};
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, BOTKINS_DATA_DIR: data, NO_COLOR: "1", TZ: "UTC", LANG: "C.UTF-8", ...item.env };
  const out = await run(program, [...prefix, ...item.argv], { cwd: root, env, stdin: item.stdin });
  await server.close();
  rmSync(root, { recursive: true, force: true });
  // (On macOS /tmp is /private/tmp: a program that asks for its folder is told the second.)
  // (An id made for one request is different each time.)
  const clean = (text) => text.split("/private" + root).join("<root>").split(root).join("<root>").replace(/cli-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "cli-<uuid>");
  return { stdout: clean(out.stdout), stderr: clean(out.stderr), code: out.code, calls: clean(JSON.stringify(server.calls)) };
}

// Keys whose values a bot, a chat, a plugin or a server writes. Ids, kinds and states are left alone: a command decides by them.
const TEXT = new Set("name title text role summary details description label message error bot by topic project result reason note detail url path hostName section from instructions content command args line output source author model account email address website reference".split(" "));
const DIRTY = "\u001b[2J\u001b[31m\r\u0007\u009b\u202e";
function dirty(value, key) {
  if (typeof value === "string") return TEXT.has(key) ? value + DIRTY : value;
  if (Array.isArray(value)) return value.map((item) => dirty(item, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, dirty(item, name)]));
  return value;
}
function hostile(replies) {
  const one = (entry) => {
    if (typeof entry === "function") return (args, calls) => one(entry(args, calls));
    if (entry && typeof entry === "object" && "$seq" in entry) return { $seq: entry.$seq.map(one) };
    if (entry && typeof entry === "object" && "$error" in entry) return { $error: dirty(entry.$error) };
    return dirty(entry);
  };
  return Object.fromEntries(Object.entries(replies ?? {}).map(([method, entry]) => [method, one(entry)]));
}

let failed = 0;
let ran = 0;
if (flag("hostile")) {
  // (--json gives a program the text as it is.)
  const next = cases.filter((item) => !item.argv.includes("--json") && (!value("filter") || item.name.includes(value("filter"))))[Symbol.iterator]();
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (const item of next) {
        ran++;
        const out = await once(BIN, [], { ...item, replies: hostile(item.replies) }, onTerminal);
        // (A `\r` alone is the program's own line of progress; one from a text would come with the other characters.)
        const line = /[^\n]*[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069][^\n]*/.exec(out.stdout)?.[0];
        if (line === undefined) continue;
        failed++;
        console.log("FAIL " + item.name + "   botkins " + item.argv.join(" ") + "\n    " + JSON.stringify(line).slice(0, 200));
      }
    }),
  );
  console.log(`${ran - failed}/${ran} cases keep the screen`);
  process.exit(failed ? 1 : 0);
}
for (const item of cases) {
  if (value("filter") && !item.name.includes(value("filter"))) continue;
  ran++;
  const js = await once(NODE, [join(repo, "desktop/cli/botkins.mjs")], item);
  const rs = await once(BIN, [], item);
  // (`asBuilt` takes out of what JavaScript says what the Rust build leaves out on purpose.)
  if (item.asBuilt) Object.assign(js, item.asBuilt(js));
  const same = js.stdout === rs.stdout && js.stderr === rs.stderr && js.code === rs.code && js.calls === rs.calls;
  if (same) {
    if (flag("verbose")) console.log("ok   " + item.name + "   exit " + rs.code + "   " + JSON.stringify((rs.stdout || rs.stderr).slice(0, 70)));
    continue;
  }
  failed++;
  console.log("FAIL " + item.name + "   botkins " + item.argv.join(" "));
  for (const part of ["stdout", "stderr", "code", "calls"]) {
    if (js[part] !== rs[part]) console.log("  " + part + "\n    js: " + JSON.stringify(js[part]).slice(0, 1500) + "\n    rs: " + JSON.stringify(rs[part]).slice(0, 1500));
  }
}
console.log(`${ran - failed}/${ran} cases agree`);
process.exit(failed ? 1 : 0);
