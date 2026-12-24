// Runs the real dashboard (`botkins tui` of desktop/cli) and the Rust one on a pseudo terminal of three sizes, with the same
// scripted control socket and the same keys, and compares the screen after each key.
//
//   node tests/tui-parity.mjs --bin <botkins> [--filter text] [--verbose]
//
// The screen is the last full frame the program wrote (everything after its last "home" sequence). A step that runs a command
// outside the dashboard (the commands screen's line) compares what the terminal got as it is.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
const flag = (name) => process.argv.includes("--" + name);
const value = (name) => (flag(name) ? process.argv[process.argv.indexOf("--" + name) + 1] : undefined);
const NODE = process.env.BOTKINS_NODE || process.execPath;
const BIN = value("bin") || process.env.BOTKINS_BIN;
if (!BIN) throw new Error("Give the Rust program: --bin <path to botkins>.");

const THEN = 1700000000000;
const status = {
  version: "1.2.3", uptimeSeconds: 3725, memory: { rssMb: 120 }, dataDir: "/data", vault: { locked: false }, secrets: { where: "keychain" },
  link: { enabled: true, listening: true, name: "Mac", port: 8443, addresses: ["192.168.1.2", "10.0.0.2"], devices: 2, connected: 1, pairing: true },
  relay: { enabled: true, connected: false }, workspace: { bots: 2, chats: 2, routines: 2, working: 1, waiting: 1 },
  nodeHost: { enabled: true, name: "Node\u001b", paused: false, sharedProjects: [{ name: "P" }, { name: "Q" }], lastCompleted: { sourceBotName: "Ada", sourceHostName: "Mac", operation: "read", resourceName: "f.txt", at: THEN } },
  unified: true, hosts: [{ name: "Lab", state: "online", requests: 2 }, { name: "Den", state: "" }],
};
const replies = {
  status,
  "providers.list": [{ name: "Claude", enabled: true, installed: true, connected: true, account: "me@example.com", plan: "max" }, { name: "Codex", enabled: true, installed: false }, { name: "Off", enabled: false }, { name: "Err", enabled: true, installed: true, error: "x" }],
  "devices.list": [{ id: "d1", name: "iPhone\u001b[2J", person: "Bo", kind: "phone", platform: "ios", connected: true }, { id: "d2", name: "Mac", kind: "computer", platform: "mac", lastSeenAt: THEN }],
  "bots.list": [{ id: "b1", name: "Ada", role: "Assistant", model: { provider: "claude", model: "opus" }, chats: 3, working: true }, { id: "b2", name: "Bo", role: "Coder", chats: 0 }],
  "chat.list": [{ id: "c1", title: "Hello", bot: "Ada", messages: 4, working: true }, { id: "c2", title: "Plan\u001b", bot: "Bo", messages: 1, hostName: "Lab", waiting: true }],
  "routines.list": [{ id: "r1", name: "Daily", bot: "Ada", cadence: "every day", enabled: true, nextRun: 1900000000000 }, { id: "r2", name: "Weekly", bot: "Bo", cadence: "weekly", enabled: false }, { id: "r3", name: "Once", running: true, cadence: "now" }],
  "runs.list": [{ bot: "Ada", status: "Completed", title: "Run 1", time: THEN }, { bot: "Bo", status: "Working", title: "Run 2", time: THEN + 100000 }, { status: "Failed", time: THEN }, { bot: "X", status: "Stopped", title: "t", time: THEN }],
  "chat.read": { messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello\nworld " + "word ".repeat(30) }, { role: "user", from: { name: "Agent X", kind: "bot" }, text: "from an agent" }], working: true, stream: "typing…", count: 3, seen: 1 },
  "models": [{ ref: "claude/opus" }, { ref: "claude/sonnet" }],
};
const logEntries = [{ time: "2025-01-02T03:04:05Z", level: "info", text: "started" }, { time: "2025-01-02T03:04:06Z", level: "error", text: "boom\u001b[31m" }, ...Array.from({ length: 40 }, (_, i) => ({ time: "2025-01-02T03:05:" + String(i).padStart(2, "0") + "Z", text: "line " + i }))];

// The service: answers what is scripted at once; `events.wait` and a waiting `logs.read` and `chat.read` never answer.
async function serve(socket) {
  const calls = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/hello") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ app: "botkins" }));
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { method, args = [] } = JSON.parse(body);
      calls.push(method);
      const send = (value) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, value }));
      if (method === "events.wait") return;
      if (method === "logs.read") return args[0]?.wait ? undefined : send({ entries: logEntries, next: "c9" });
      if (method === "chat.read") return args[1]?.wait ? undefined : send(replies["chat.read"]);
      if (method === "pair.start") return send({ qr: "##\n##", code: "123456", url: "http://x/y", expiresAt: THEN });
      if (method === "chat.main") return send({ chatId: "c1" });
      if (method in replies) return send(replies[method]);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: { message: "No scripted reply for " + method + ".", code: "NO_REPLY" } }));
    });
  });
  await new Promise((done) => server.listen(socket, done));
  return { calls, drop: () => server.closeAllConnections(), close: () => new Promise((done) => (server.closeAllConnections(), server.close(done))) };
}

const KEY = { up: "\u001b[A", down: "\u001b[B", right: "\u001b[C", left: "\u001b[D", esc: "\u001b", enter: "\r", tab: "\t", back: "\u007f", pgup: "\u001b[5~", pgdn: "\u001b[6~", ctrlu: "\u0015", ctrlc: "\u0003" };
const k = (...names) => names.map((name) => KEY[name] ?? name).join("");

function areaIndex(word) {
  const out = spawnSync(NODE, [join(repo, "desktop/cli/botkins.mjs"), "help", "--json"], { encoding: "utf8" });
  const names = JSON.parse(out.stdout).areas.map((area) => area.name).filter((name) => name !== "tui" && name !== "serve");
  return names.indexOf(word);
}
const BOTS = areaIndex("bots");
const Q = 0.35; // (an escape key waits 0.8: Node holds a lone escape for half a second)
const scenarios = [
  { name: "tabs", steps: [["", 1.2], ["2", Q], ["down", Q], ["3", Q], ["down", Q], ["up", Q], ["4", Q], ["5", Q], ["down", Q], ["6", Q], ["up", Q], ["pgup", Q], ["pgdn", Q], ["f", Q], ["right", Q], ["left", Q], ["left", Q], ["1", Q]] },
  { name: "help", steps: [["", 1.2], ["?", Q], ["x", Q], ["?", Q], ["esc", 0.8], ["q", 0.5]] },
  { name: "reading", steps: [["", 1.2], ["4", Q], ["down", Q], ["up", Q], ["enter", 0.8], ["esc", 0.8], ["x", Q]] },
  { name: "prompts", steps: [["", 1.2], ["3", Q], ["a", Q], ["Z", Q], ["a", Q], ["back", Q], ["ctrlu", Q], ["esc", 0.8], ["x", Q], ["n", Q], ["esc", 0.8]] },
  { name: "overlay", steps: [["", 1.2], ["p", 0.8], ["x", Q]] },
  { name: "menu", steps: [["", 1.2], [":", Q], ["down", Q], ["up", Q], ...Array.from({ length: BOTS }, () => ["down", 0.05]), ["", Q], ["enter", 0.9], ["down", Q], ["tab", Q], ["down", Q], ["down", Q], ["enter", Q], ["x", Q], ["left", Q], ["ctrlu", Q], ["esc", 0.8], ["esc", 0.8], ["esc", 0.8], ["esc", 0.8]] },
  { name: "menu rows", steps: [["", 1.2], [":", Q], ...Array.from({ length: BOTS }, () => ["down", 0.05]), ["enter", 0.9], ["enter", Q], ["?", Q], ["q", 0.5]] },
  { name: "menu run", steps: [["", 1.2], [":", Q], ...Array.from({ length: BOTS }, () => ["down", 0.05]), ["enter", 0.9], ["tab", Q], ["enter", Q], ["ctrlu", Q], ["bots list", Q], ["enter", 1.5], [" ", 0.8], ["esc", 0.8], ["q", 0.5]] },
  { name: "quit by ctrl-c", steps: [["", 1.2], ["ctrlc", 0.5]] },
];
const sizes = [[80, 24], [120, 40], [40, 12]];
const variants = [{ name: "color", env: {} }, { name: "plain", env: { NO_COLOR: "1" } }];

function lastFrame(raw) {
  const at = raw.lastIndexOf("\u001b[H");
  return at < 0 ? null : raw.slice(at + 3);
}

async function once(program, args, scenario, size, variant, slower = 1) {
  const root = mkdtempSync(join("/tmp", "bkt-"));
  const socket = join(root, "run.sock");
  const server = await serve(socket);
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, TZ: "UTC", LANG: "en_US.UTF-8", TERM: "xterm", BOTKINS_DATA_DIR: root, ...variant.env };
  const spec = { argv: [program, ...args, "--socket", socket], env, cwd: root, size, until: "\u001b[H", steps: scenario.steps.map(([keys, quiet]) => [k(keys), quiet * slower]) };
  // Not spawnSync: this process is the service, and has to answer while the program runs.
  const run = await new Promise((done) => {
    const child = spawn("python3", [join(here, "pty_run.py")]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("ending\n")) server.drop();
    });
    child.on("close", (status) => done({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(spec));
  });
  await server.close();
  rmSync(root, { recursive: true, force: true });
  if (run.status !== 0) throw new Error("pty_run.py failed: " + run.stderr);
  const result = JSON.parse(run.stdout);
  // A busy terminal that takes a line end in two parts writes its carriage return twice: the screen is the same.
  result.outputs = result.outputs.map((output) => output.replace(/\r+/g, "\r"));
  if (flag("raw")) console.log("RAW " + program + ": " + JSON.stringify(result.outputs.slice(0, 2)).slice(0, 1500) + "\nserver calls: " + server.calls.join(","));
  let frame = null;
  const frames = result.outputs.map((output) => {
    frame = lastFrame(output) ?? frame;
    // A step that left the dashboard shows what the terminal got.
    return output.includes("\u001b[?1049l") && !output.includes("\u001b[?1049h" + "\u001b[?25l\u001b[2J") ? output : frame;
  });
  return { frames, code: result.code, left: result.outputs.join("").includes("\u001b[?25h") && result.outputs.join("").includes("\u001b[?1049l"), termios: JSON.stringify(result.termios[0]) === JSON.stringify(result.termios[1]) };
}

const cases = [];
for (const scenario of scenarios) for (const size of sizes) for (const variant of variants) {
  const name = `${scenario.name} ${size.join("x")} ${variant.name}`;
  if (!value("filter") || name.includes(value("filter"))) cases.push({ name, scenario, size, variant });
}

/** The differences between the two dashboards in one case: none, or what to print. */
async function compare({ name, scenario, size, variant }, slower) {
  const js = await once(NODE, [join(repo, "desktop/cli/botkins.mjs"), "tui"], scenario, size, variant, slower);
  const rs = await once(BIN, ["tui"], scenario, size, variant, slower);
  if (flag("dump")) for (const [who, side] of [["js", js], ["rs", rs]]) console.log("---- " + who + " step " + value("dump") + "\n" + String(side.frames[Number(value("dump"))]).replaceAll("\r\n", "\n"));
  const bad = [];
  js.frames.forEach((frame, step) => {
    if (frame !== rs.frames[step]) bad.push(step);
  });
  if (!bad.length && js.code === rs.code && js.termios === rs.termios && js.left === rs.left) return [];
  const lines = ["FAIL " + name + "   exit js " + js.code + " rs " + rs.code + "   termios restored js " + js.termios + " rs " + rs.termios + "   screen given back js " + js.left + " rs " + rs.left];
  for (const step of bad.slice(0, 2)) {
    lines.push("  step " + step + " (" + JSON.stringify(scenario.steps[step][0]) + ") of " + bad.length + " that differ");
    const a = String(js.frames[step]).split("\r\n");
    const b = String(rs.frames[step]).split("\r\n");
    for (let line = 0; line < Math.max(a.length, b.length); line++) {
      if (a[line] !== b[line]) lines.push("    line " + line + "\n      js: " + JSON.stringify(a[line]) + "\n      rs: " + JSON.stringify(b[line]));
    }
  }
  return lines;
}

let failed = 0;
const next = cases[Symbol.iterator]();
await Promise.all(
  Array.from({ length: Number(value("jobs") || 2) }, async () => {
    for (const item of next) {
      let lines = await compare(item, 1);
      if (lines.length) lines = await compare(item, 2.5);
      if (lines.length) {
        failed++;
        console.log(lines.join("\n"));
      } else if (flag("verbose")) console.log("ok   " + item.name);
    }
  }),
);
console.log(`${cases.length - failed}/${cases.length} cases agree`);
process.exit(failed ? 1 : 0);
