// `botkins status`, `logs`, `stop` and `doctor` against a running service, and with none.
import { createServer } from "node:http";

const dirty = "\u001b[2J\u0007";
const link = { enabled: true, listening: true, name: "Studio", port: 47610, addresses: ["192.168.1.2", "host.local"], devices: 2, connected: 1, pairing: true };
const status = {
  version: "2.0.0", uptimeSeconds: 93784, pid: 42, node: "24.1.0", platform: "darwin",
  link, relay: { enabled: true, connected: false, problem: "no route" },
  workspace: { bots: 2, chats: 5, routines: 1, working: 1, waiting: 2 },
  vault: { locked: false }, secrets: { where: "macOS keychain", source: "keychain" }, memory: { rssMb: 180 }, dataDir: "/tmp/d",
};
const busy = {
  ...status, link: { enabled: true, listening: false }, relay: { enabled: true, connected: true },
  nodeHost: { enabled: true, name: "Mini" + dirty, paused: true, sharedProjects: [{ name: "Site" }, {}], lastCompleted: { sourceBotName: "Ada", sourceHostName: "Studio", operation: "shell.run", resourceName: "ls" } },
  unified: true, hosts: [{}], vault: { locked: true }, disk: [{ message: "Disk full" + dirty }],
  update: { last: { ok: false, from: "1.9.0", to: "2.0.0" } },
  workspace: { bots: 0, chats: 0, routines: 0, working: 0, waiting: 0 },
};
const entries = [{ n: 1, time: "2030-01-01T00:00:00.000Z", level: "info", text: "Started" + dirty }, { n: 2, time: "t", level: "error", text: "Broke" }, { n: 3, time: "t", level: "warn", text: "" }];
const log = ["2030-01-01T00:00:00.000Z info  Started", "no shape at all", "2030-01-01T00:00:01.000Z error   Broke " + dirty, "", "x warn y\r", ""].join("\n");
const refusal = { $error: { message: "Not now.", code: "DENIED" } };

// The relay that answers, for doctor. It does not keep the harness running.
const relay = createServer((_, res) => res.writeHead(302, { location: "/elsewhere" }).end());
relay.on("error", () => {});
relay.listen(58231, "127.0.0.1");
relay.unref();
const config = (url, more = {}) => JSON.stringify({ link: { enabled: true, port: 58232 }, relay: { enabled: true, url }, ...more });
const reachable = { "d/config.json": config("http://127.0.0.1:58231") };
const unreachable = { "d/config.json": config("http://127.0.0.1:58233") };
const off = { "d/config.json": JSON.stringify({ link: { enabled: false, port: 58232 }, relay: { enabled: false, url: "http://127.0.0.1:58231" } }) };

const seen = {
  version: "2.0.0", node: "24.1.0",
  health: { eventLoop: { ok: true, stalls: 0 }, agentWork: { running: 1, waiting: 0 }, disk: [] },
  vault: { locked: false }, secrets: { where: "keychain", source: "keychain" },
  botShell: { ok: true, launcher: "/x/botkins", pid: 9 },
  link: { enabled: true, listening: true, port: 58232 },
  relay: { enabled: true, connected: true, url: "http://127.0.0.1:58231/" },
  providers: [{ id: "claude", name: "Claude", enabled: true, installed: true, connected: true, account: "a@b", plan: "Max" }, { id: "x", name: "Off", enabled: false }],
  desktopOnly: ["Screen sharing", "Dictation"],
};
const unwell = {
  version: "2.0.0", node: "24.1.0",
  health: { eventLoop: { ok: false, stalls: 2, window: { stalls: 1, minutes: 30 }, sleeps: 3 }, agentWork: { running: 4, waiting: 2, limit: 0, pressured: true, signal: "memory" }, disk: [{ message: "Disk full." }, { message: "Quota." }] },
  vault: { locked: true }, botShell: { ok: false, problem: "No `botkins` found." },
  link: { locked: true, enabled: true },
  relay: { enabled: true, connected: false },
  providers: [{ id: "a", name: "A", enabled: true, error: "Broke" + dirty }, { id: "b", name: "B", enabled: true, installed: false }, { id: "c", name: "C", enabled: true, installed: true }, { id: "d", name: "D", enabled: true, installed: true, message: "Expired." }],
  hosts: [{ state: "online" }, { state: "revoked" }, { state: "offline" }],
  desktopOnly: ["x"],
};
// The Rust build has no Node.js, so doctor checks none.
const asBuilt = ({ stdout, stderr }) => {
  if (stdout.startsWith("{")) {
    const report = JSON.parse(stdout);
    if (report.checks) {
      report.checks = report.checks.filter((entry) => entry.name !== "Node.js");
      report.ok = report.checks.every((entry) => entry.ok !== false);
      return { stdout: JSON.stringify(report) + "\n" };
    }
    return { stdout };
  }
  return { stdout: stdout.replace(/^.{4}  Node\.js: .*\n(      .*\n)?/m, ""), stderr };
};
const doctor = (name, more) => ({ name: "doctor " + name, argv: ["doctor"], asBuilt, ...more });

export default [
  { name: "status", argv: ["status"], replies: { status } },
  { name: "status json", argv: ["status", "--json"], replies: { status } },
  { name: "status busy", argv: ["status"], replies: { status: busy } },
  { name: "status off", argv: ["status"], replies: { status: { ...status, link: { enabled: false, devices: 0, connected: 0 }, relay: { enabled: false }, using: { name: "Desk" + dirty, state: "online" } } } },
  { name: "status updated", argv: ["status"], replies: { status: { ...status, update: { last: { ok: true, from: "1.0.0", to: "2.0.0", message: "Fine." } } } } },
  { name: "status update back", argv: ["status"], replies: { status: { ...status, update: { last: { ok: false, to: "2.0.0", from: "1.0.0", message: "It didn't stay up." } } } } },
  { name: "status empty", argv: ["status"], replies: { status: {} } },
  { name: "status empty json", argv: ["status", "--json"], replies: { status: {} } },
  { name: "status refused", argv: ["status"], replies: { status: refusal } },
  { name: "status stopped", argv: ["status"], noServer: true },
  { name: "status stopped json", argv: ["status", "--json"], noServer: true },
  { name: "status stopped app", argv: ["status"], noServer: true, env: { BOTKINS_LAUNCHED_BY: "app" } },

  { name: "logs", argv: ["logs"], replies: { "logs.read": { entries, next: 3 } } },
  { name: "logs count", argv: ["logs", "-n", "7", "--json"], replies: { "logs.read": { entries, next: 3 } } },
  { name: "logs none", argv: ["logs", "--lines", "0"], replies: { "logs.read": { entries: [], next: 0 } } },
  { name: "logs follow", argv: ["logs", "-f"], replies: { "logs.read": { $seq: [{ entries, next: 3 }, { entries: [entries[1]], next: 4 }, { $error: { message: "gone", code: "NOT_RUNNING" } }] } } },
  { name: "logs follow json", argv: ["logs", "--follow", "--json"], replies: { "logs.read": { $seq: [{ entries, next: 3 }, { entries: [], next: 3 }, { $error: { message: "gone", code: "NOT_RUNNING" } }] } } },
  { name: "logs follow refused", argv: ["logs", "-f"], replies: { "logs.read": { $seq: [{ entries, next: 3 }, refusal] } } },
  { name: "logs refused", argv: ["logs"], replies: { "logs.read": refusal } },
  { name: "logs bad", argv: ["logs", "-n", "x"] },
  { name: "logs bad part", argv: ["logs", "-n", "1.5"] },
  { name: "logs bad big", argv: ["logs", "-n", "100001", "--json"] },
  { name: "logs stopped", argv: ["logs"], noServer: true, files: { "d/logs/botkins.log": log } },
  { name: "logs stopped two", argv: ["logs", "-n", "2"], noServer: true, files: { "d/logs/botkins.log": log } },
  { name: "logs stopped all", argv: ["logs", "-n", "0", "--json"], noServer: true, files: { "d/logs/botkins.log": log } },
  { name: "logs stopped none", argv: ["logs"], noServer: true },
  { name: "logs stopped none json", argv: ["logs", "--json"], noServer: true },
  { name: "logs stopped follow", argv: ["logs", "-f"], noServer: true, files: { "d/logs/botkins.log": log } },

  { name: "stop", argv: ["stop", "--yes"], replies: { stop: { stopping: true } } },
  { name: "stop json", argv: ["stop", "-y", "--json"], replies: { stop: { stopping: true } } },
  { name: "stop ask", argv: ["stop"] },
  { name: "stop words", argv: ["stop", "chat1"] },
  { name: "stop bot", argv: ["stop", "--yes"], env: { BOTKINS_BOT_SHELL: "1" } },
  { name: "stop refused", argv: ["stop", "--yes"], replies: { stop: refusal } },
  { name: "stop stopped", argv: ["stop", "--yes"], noServer: true },

  doctor("well", { files: reachable, replies: { doctor: seen } }),
  { ...doctor("well json", { files: reachable, replies: { doctor: seen } }), argv: ["doctor", "--json"] },
  doctor("unwell", { files: unreachable, replies: { doctor: unwell } }),
  { ...doctor("unwell json", { files: unreachable, replies: { doctor: unwell } }), argv: ["doctor", "--json"] },
  doctor("relay off", { files: off, replies: { doctor: { ...seen, link: { enabled: false }, relay: { enabled: false }, health: undefined, botShell: null, providers: [], desktopOnly: undefined } } }),
  doctor("limit", { files: reachable, replies: { doctor: { ...seen, health: { agentWork: { running: 1, waiting: 1, limit: 3, pressured: false, signal: "cpu" } }, providers: [] } } }),
  doctor("denied", { files: reachable, replies: { doctor: refusal } }),
  doctor("other error", { files: unreachable, replies: { doctor: { $error: { message: "Broke.", code: "FAILED" } } } }),
  doctor("stopped", { files: reachable, noServer: true }),
  { ...doctor("stopped json", { files: unreachable, noServer: true }), argv: ["doctor", "--json"] },
  doctor("stopped off", { files: off, noServer: true }),
  doctor("stopped app", { files: off, noServer: true, env: { BOTKINS_LAUNCHED_BY: "app" } }),
  doctor("bad config", { files: { "d/config.json": "{", "d/data/vault.key": "k", "d/logs/botkins.log": "x" }, noServer: true }),
  doctor("wrong config", { files: { "d/config.json": JSON.stringify({ link: { port: "x" }, nope: 1 }) }, noServer: true }),
  // `botkins update`. This checkout wasn't installed from a release, and no case reaches GitHub.
  ...[
    ["available", { status: "available", current: "1.0.0", latest: "2.0.0", canInstall: true }],
    ["available message", { status: "available", current: "1.0.0", latest: "2.0.0", canInstall: false, message: "Ask the owner." }],
    ["available bare", { status: "available", current: "1.0.0", latest: "2.0.0", canInstall: false }],
    ["current", { status: "current", current: "2.0.0" }],
    ["empty", {}],
  ].flatMap(([kind, answer]) => [
    { name: "update check " + kind, argv: ["update", "--check"], replies: { "update.check": answer } },
    { name: "update check " + kind + " json", argv: ["update", "--check", "--json"], replies: { "update.check": answer } },
  ]),
  { name: "update check image", argv: ["update", "--check"], env: { BOTKINS_IMAGE: "ghcr.io/x/botkins" }, replies: { "update.check": { status: "available", current: "1.0.0", latest: "2.0.0" } } },
  { name: "update check refused", argv: ["update", "--check"], replies: { "update.check": refusal } },
  { name: "update check offline", argv: ["update", "--check"], noServer: true, env: { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:58233", https_proxy: "http://127.0.0.1:58233" } },
  { name: "update checkout", argv: ["update"] },
  { name: "update checkout json", argv: ["update", "--json"] },
  { name: "update apply checkout", argv: ["update", "--apply"], files: { "d/run/update-requested": "1" } },
  { name: "update image", argv: ["update"], env: { BOTKINS_IMAGE: "ghcr.io/x/botkins" } },
];
