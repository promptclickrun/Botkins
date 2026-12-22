// Compares the commands that act on this computer, not on a running service: `botkins service …` and
// `botkins workspace …`, run by the JavaScript command line and by the Rust one, each in a made-up home of its own.
//
//   node tests/system-parity.mjs --bin <botkins> [--filter <text>] [--verbose]
//
// The service manager's tools are stand-ins that only write down what they were asked. `PATH` holds nothing but them,
// so the real `launchctl` can't be reached: each program is checked to reach the stand-in before anything else runs.
// The comparison is of standard output, standard error, the exit code, the tools' calls and the files left behind.
// It runs on macOS: the programs pick the service manager by the computer they run on.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
const flag = (name) => process.argv.includes("--" + name);
const value = (name) => (flag(name) ? process.argv[process.argv.indexOf("--" + name) + 1] : undefined);
const NODE = process.env.BOTKINS_NODE || process.execPath;
const BIN = value("bin") || process.env.BOTKINS_BIN;
if (!BIN) throw new Error("Give the Rust program: --bin <path to botkins> (or BOTKINS_BIN).");
if (process.platform !== "darwin") {
  console.log("system-parity: only macOS is compared here; skipped.");
  process.exit(0);
}
const JS = { name: "js", program: NODE, prefix: [join(repo, "desktop/cli/botkins.mjs")] };
const RS = { name: "rs", program: resolve(BIN), prefix: [] };

const FAKE = `#!/bin/sh
echo "\${0##*/} $*" >> "$FAKE_LOG"
if [ "$1" = "print" ]; then
  if [ "$FAKE_LOADED" = "running" ]; then printf '\\tstate = running\\n\\tpid = 123\\n'; exit 0; fi
  if [ "$FAKE_LOADED" = "waiting" ]; then printf '\\tstate = waiting\\n'; exit 0; fi
  echo "Could not find service" >&2; exit 113
fi
if [ "$FAKE_FAIL" = "$1" ]; then printf 'first line\\nBootstrap failed: 5: Input/output error\\n' >&2; exit 5; fi
exit 0
`;
const PLIST = "Library/LaunchAgents/app.botkins.terminal.plist";

function files(root, folder = "") {
  const out = {};
  for (const name of readdirSync(join(root, folder)).sort()) {
    const path = folder ? folder + "/" + name : name;
    // (The lock the Rust store holds while it brings a folder's file in stays behind on purpose.)
    if (path === "bin" || path === "tools.log" || name === ".workspace.lock") continue;
    const at = join(root, path);
    const stat = statSync(at);
    if (stat.isDirectory()) Object.assign(out, { [path + "/"]: (stat.mode & 0o777).toString(8) }, files(root, path));
    else out[path] = (stat.mode & 0o777).toString(8);
  }
  return out;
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

/** Sizes, times and stamps differ from run to run, and the two programs' databases differ in size. */
const steady = (text) =>
  text
    .replace(/\b\d+(\.\d+)? (B|KB|MB)\b/g, "<size>")
    .replace(/(Read|Import \+ verify|Total): [\d.]+ ms/g, "$1: <ms> ms")
    .replace(/ in [\d.]+ ms\./g, " in <ms> ms.")
    .replace(/"(readMs|importMs|totalMs|elapsedMs|dbBytes|bytes|walBytes)":[\d.]+/g, '"$1":<n>')
    .replace(/(workspace\.json\.migrated-)\d+/g, "$1<time>")
    // (The turn's own record of the time a file was read.)
    .replace(/"(seededAt|migratedAt)":\d+/g, '"$1":<time>');

async function run(who, item) {
  const root = mkdtempSync("/tmp/bks-");
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const tool of ["launchctl", "systemctl", "loginctl", "security", "id", "useradd", "sudo", "systemd-creds", "systemd-run"]) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  const log = join(root, "tools.log");
  writeFileSync(log, "");
  for (const [name, content] of Object.entries(item.files ?? {})) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const base = { PATH: bin, HOME: root, TMPDIR: root, FAKE_LOG: log, NO_COLOR: "1", TZ: "UTC", LANG: "C.UTF-8", ...(!item.usualFolder && { BOTKINS_DATA_DIR: join(root, "d") }) };
  // The programs' own words differ: this program's path, and how it is started.
  const clean = (text) =>
    steady(
      text
        .split("/private" + root).join("<root>")
        .split(root).join("<root>")
        .split(who.program === NODE ? NODE + "</string>\n    <string>" + JS.prefix[0] : RS.program).join("<botkins>")
        .split(who.program === NODE ? NODE + " " + JS.prefix[0] : RS.program).join("<botkins>"),
    );
  // Before anything that could change a service: the stand-in is what this program reaches.
  mkdirSync(join(root, "Library/LaunchAgents"), { recursive: true });
  const had = existsSync(join(root, PLIST));
  if (!had) writeFileSync(join(root, PLIST), "");
  await exec(who.program, [...who.prefix, "service", "status"], { cwd: root, env: base });
  if (!readFileSync(log, "utf8").startsWith("launchctl print ")) throw new Error(who.name + " did not reach the stand-in launchctl. Stopping.");
  if (!had) rmSync(join(root, PLIST));
  if (!item.files?.[PLIST]) rmSync(join(root, "Library"), { recursive: true });
  const steps = [];
  for (const step of item.steps) {
    if (step.edit) {
      const file = join(root, step.edit.file);
      writeFileSync(file, step.edit.change(readFileSync(file, "utf8")));
      continue;
    }
    writeFileSync(log, "");
    const out = await exec(who.program, [...who.prefix, ...step.argv], { cwd: root, env: { ...base, ...item.env, ...step.env }, stdin: step.stdin });
    const show = {};
    for (const name of step.show ?? []) show[name] = existsSync(join(root, name)) ? clean(readFileSync(join(root, name), "utf8")) : null;
    steps.push({ argv: step.argv.join(" "), stdout: clean(out.stdout), stderr: clean(out.stderr), code: out.code, tools: clean(readFileSync(log, "utf8")), show: JSON.stringify(show) });
  }
  const left = steady(JSON.stringify(files(root)));
  rmSync(root, { recursive: true, force: true });
  return { steps, left };
}

const step = (...argv) => ({ argv });
const loaded = (how, ...argv) => ({ argv, env: { FAKE_LOADED: how } });
const install = { argv: ["service", "install"], show: [PLIST] };
const bot = { BOTKINS_BOT_SHELL: "1" };

const message = (id, role, text) => ({ id, role, text, time: 1700000000000 });
const workspace = JSON.stringify({
  bots: [{ id: "b1", name: "Ada" }],
  chats: [{ id: "c1", botId: "b1", title: "Hi", createdAt: 1700000000000, messages: [message("m1", "user", "Hello"), message("m2", "assistant", "Hi there")] }],
  runs: [],
  tasks: [],
  notes: [],
});

export const cases = [
  { name: "service status none", steps: [step("service", "status"), step("service", "status", "--json")] },
  { name: "service nothing installed", steps: [step("service", "start"), step("service", "stop", "--yes"), step("service", "restart", "-y"), step("service", "uninstall", "--yes"), step("service", "refresh"), step("service", "refresh", "--check", "--json")] },
  { name: "service refusals", steps: [step("service", "install", "--system", "--user"), step("service", "install", "--screen", "--no-screen"), step("service", "install", "--system"), step("service", "install", "--system", "--json"), step("service", "install", "--screen"), step("service", "start", "x"), step("service", "stop", "x"), step("service", "restart", "x"), step("service", "uninstall", "x"), step("service", "stop"), step("service", "restart"), step("service", "uninstall"), step("service", "stop", "--json")] },
  { name: "service from a bot's shell", env: bot, steps: [step("service", "stop", "--yes"), step("service", "restart", "--yes"), step("service", "uninstall", "--yes"), step("service", "stop", "--yes", "--json")] },
  { name: "service install", steps: [install, loaded("running", "service", "status"), loaded("running", "service", "status", "--json"), loaded("waiting", "service", "status"), step("service", "status"), loaded("running", "service", "start"), step("service", "start"), loaded("running", "service", "stop", "--yes"), step("service", "stop", "--yes"), loaded("running", "service", "restart", "--yes"), step("service", "restart", "--yes", "--json"), step("service", "refresh"), step("service", "refresh", "--check"), step("service", "refresh", "--check", "--json"), loaded("running", "service", "uninstall", "--yes"), step("service", "status")] },
  { name: "service install json", steps: [{ argv: ["service", "install", "--json"], show: [PLIST] }, step("service", "uninstall", "--yes", "--json")] },
  { name: "service install without start", steps: [{ argv: ["service", "install", "--no-start", "--user"], show: [PLIST] }] },
  { name: "service install by the installer", env: { BOTKINS_INSTALLER: "1" }, steps: [install] },
  { name: "service install in the usual folder", usualFolder: true, steps: [install] },
  { name: "service install twice", steps: [install, install] },
  { name: "service install fails to load", steps: [{ argv: ["service", "install"], env: { FAKE_FAIL: "bootstrap" } }, { argv: ["service", "install", "--json"], env: { FAKE_FAIL: "bootstrap" } }] },
  { name: "service stop fails", steps: [install, { argv: ["service", "stop", "--yes"], env: { FAKE_LOADED: "running", FAKE_FAIL: "kill" } }, { argv: ["service", "restart", "--yes"], env: { FAKE_LOADED: "running", FAKE_FAIL: "kickstart" } }] },
  {
    name: "service refresh a changed file",
    steps: [
      install,
      { edit: { file: PLIST, change: (text) => text.replace(/<key>ProcessType<\/key>\s*<string>[^<]*<\/string>\s*/, "").replace(/<key>ThrottleInterval<\/key>\s*<integer>[^<]*<\/integer>\s*/, "") } },
      step("service", "refresh", "--check"),
      step("service", "refresh", "--check", "--json"),
      { argv: ["service", "refresh", "--no-restart"], show: [PLIST, PLIST + ".bak"] },
      step("service", "refresh"),
    ],
  },
  {
    name: "service refresh a file of the person's",
    steps: [install, { edit: { file: PLIST, change: (text) => text.replace("<key>RunAtLoad</key>", "<key>Nice</key>\n  <integer>5</integer>\n  <key>RunAtLoad</key>") } }, { argv: ["service", "refresh"], show: [PLIST] }, step("service", "refresh", "--json")],
  },
  { name: "service data folder is a file", files: { d: "x" }, steps: [step("service", "install")] },

  { name: "workspace none", steps: [step("workspace", "status"), step("workspace", "status", "--json"), step("workspace", "migrate"), step("workspace", "migrate", "--json"), step("workspace", "migrate", "--dry-run"), step("workspace", "export"), step("workspace", "export", "--json")] },
  { name: "workspace words", steps: [step("workspace", "status", "x"), step("workspace", "migrate", "x"), step("workspace", "export", "x")] },
  {
    name: "workspace migrate",
    files: { "d/data/workspace.json": workspace },
    steps: [step("workspace", "status"), step("workspace", "status", "--json"), step("workspace", "migrate", "--dry-run"), step("workspace", "migrate", "--dry-run", "--json"), step("workspace", "migrate"), step("workspace", "migrate"), step("workspace", "status"), step("workspace", "status", "--json"), step("workspace", "export"), step("workspace", "export", "--out", "copy/out.json"), step("workspace", "export", "--out", " ", "--json"), step("workspace", "migrate", "--json")],
  },
  { name: "workspace migrate json", files: { "d/data/workspace.json": workspace }, steps: [step("workspace", "migrate", "--json")] },
  {
    name: "workspace at the root",
    files: { "d/workspace.json": workspace },
    steps: [step("workspace", "status"), step("workspace", "migrate"), step("workspace", "status")],
    // The Rust store builds the message search index the first time it is opened, so a write-ahead log may be there.
    same: (text) => text.replace(/, WAL <size>/g, ""),
  },
  {
    name: "workspace broken",
    files: { "d/data/workspace.json": "{" },
    steps: [step("workspace", "migrate"), step("workspace", "migrate", "--dry-run", "--json"), step("workspace", "status")],
    // What is wrong with the file is said by each language's own JSON reader.
    same: (text) => text.replace(/(Workspace migration failed: )[^"\n]*(?:"[^"}]*")?[^"\n]*/g, "$1<the reader's words>"),
  },
];

let failed = 0;
let ran = 0;
for (const item of cases) {
  if (value("filter") && !item.name.includes(value("filter"))) continue;
  ran++;
  const js = await run(JS, item);
  const rs = await run(RS, item);
  const differences = [];
  const same = (value) => (item.same && typeof value === "string" ? item.same(value) : value);
  for (let at = 0; at < Math.max(js.steps.length, rs.steps.length); at++)
    for (const part of ["stdout", "stderr", "code", "tools", "show"])
      if (same(js.steps[at]?.[part]) !== same(rs.steps[at]?.[part])) differences.push(`  step ${at + 1} \`botkins ${js.steps[at]?.argv}\` ${part}\n    js: ${JSON.stringify(js.steps[at]?.[part]).slice(0, 1500)}\n    rs: ${JSON.stringify(rs.steps[at]?.[part]).slice(0, 1500)}`);
  if (js.left !== rs.left) differences.push(`  files left\n    js: ${js.left.slice(0, 1500)}\n    rs: ${rs.left.slice(0, 1500)}`);
  if (!differences.length) {
    if (flag("verbose")) console.log("ok   " + item.name + "   " + JSON.stringify(rs.steps.map((s) => s.code)));
    continue;
  }
  failed++;
  console.log("FAIL " + item.name + "\n" + differences.join("\n"));
}
console.log(`${ran - failed}/${ran} cases agree`);
process.exit(failed ? 1 : 0);
