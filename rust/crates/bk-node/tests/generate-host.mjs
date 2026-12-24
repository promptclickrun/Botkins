// Writes tests/golden/host.json: a real JavaScript NodeHost, in a temporary folder, is driven through the
// same steps the Rust tests drive the Rust host through, and each answer is kept.
//   /opt/homebrew/opt/node@24/bin/node tests/generate-host.mjs
//
// A step is `{ call, ... }`. `$now` in a payload is the time at which the steps began, one for all (a request sent twice is
// the same request only with the same time on it), `$ask:<n>` is the id of the approval that
// job <n> showed, `$ROOT` is the folder. Answers are kept with ids and times made the same on both sides.
import { chmodSync, symlinkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Workspace } from "../../../../desktop/desktop/workspace.mjs";
import { fakeClient } from "../../../../desktop/test/fake-copilot.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const job = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const peer = { profileId: "owner-profile", serverId: "host-a", serverKey: "key-a", name: "Laptop", targetId: "host-b", targetKey: "key-b", targetName: "Studio", verify: async () => {} };
const submit = (n, operation, extra = {}) => ({
  call: "receive",
  op: "job.submit",
  payload: { id: job(n), sourceBotId: "bot-a", sourceBotName: "Ada", operation, resourceId: "", path: "", createdAt: "$now", relayApproval: true, ...extra },
});
const status = (n, extra = {}) => ({ call: "receive", op: "job.status", payload: { id: job(n), ...extra } });
const answer = (n, action, extra = {}) => ({ call: "receive", op: "job.answer", payload: { id: job(n), askId: `$ask:${n}`, action, ...extra } });
const settle = (n) => ({ call: "settle", id: job(n) });
/** Submits, shows the approval, answers it and waits for the end. */
const run = (n, operation, extra, action = "approve") => [submit(n, operation, extra), status(n), answer(n, action), settle(n)];

export const STEPS = [
  { call: "view" },
  { call: "capabilities" },
  { call: "receive", op: "capabilities", payload: {} },
  submit(1, "project.list_files", { resourceId: "proj-1" }),
  { call: "setup", name: "Studio Mac" },
  { call: "rename", name: "   " },
  { call: "rename", name: "Studio" },
  { call: "share", id: "proj-1", shared: true },
  { call: "share", id: "nope", shared: true },
  { call: "share", id: "", shared: true },
  { call: "view" },
  { call: "capabilities" },
  { call: "receive", op: "capabilities", payload: {} },
  { call: "receive", op: "control.status", payload: {} },
  ...run(2, "project.list_files", { resourceId: "proj-1", path: "docs" }),
  ...run(3, "project.list_files", { resourceId: "proj-1", path: "../outside" }),
  submit(4, "project.list_files", { resourceId: "proj-9" }),
  submit(5, "project.list_files", { resourceId: "" }),
  ...run(6, "fs.read", { resourceId: "proj-1", params: { path: "readme.md" } }),
  ...run(7, "fs.read", { resourceId: "proj-1", params: { path: "escape-file.txt" } }),
  submit(8, "fs.write", { resourceId: "proj-1", params: { path: "readme.md", content: "x" } }),
  ...run(9, "fs.write", { resourceId: "proj-1", params: { path: "readme.md", content: "replaced", overwrite: true } }),
  ...run(10, "fs.write", { resourceId: "proj-1", params: { path: "new.txt", content: "fresh" } }),
  ...run(11, "fs.mkdir", { resourceId: "proj-1", params: { path: "made" } }),
  ...run(12, "fs.move", { resourceId: "proj-1", params: { from: "new.txt", to: "made/new.txt" } }),
  submit(13, "fs.move", { resourceId: "proj-1", params: { from: "made/new.txt", to: "readme.md" } }),
  ...run(14, "fs.stat", { resourceId: "proj-1", params: { path: "made/new.txt" } }),
  ...run(15, "fs.search", { resourceId: "proj-1", params: { pattern: "*.txt" } }),
  ...run(16, "fs.delete", { resourceId: "proj-1", params: { path: "made/new.txt" } }),
  ...run(17, "fs.read", { resourceId: "@computer", params: { path: "$ROOT/outside/secret.txt" } }),
  submit(18, "fs.read", { resourceId: "", params: { path: "readme.md" } }),
  { call: "whole", on: true },
  ...run(19, "fs.read", { resourceId: "@computer", params: { path: "$ROOT/outside/secret.txt" } }),
  submit(20, "fs.read", { resourceId: "@computer", params: { path: "" } }),
  { call: "whole", on: false },
  ...run(21, "system.which", { params: { names: ["sh", "definitely-not-a-program-xyz"] } }),
  submit(22, "system.which", { params: { names: [] } }),
  ...run(23, "system.run", { params: { argv: ["$ROOT/bin/tool", "hi"], cwd: "$ROOT" } }),
  ...run(24, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" } }, "today"),
  submit(25, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" } }),
  settle(25),
  { call: "view" },
  submit(26, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" } }),
  settle(26),
  ...run(38, "system.run", { params: { argv: ["$ROOT/bin/tool", "deny-me"], cwd: "$ROOT" } }, "deny"),
  ...run(27, "system.run", { params: { argv: ["$ROOT/bin/tool", "once"], cwd: "$ROOT" } }, "remember"),
  submit(28, "system.run", { params: { argv: ["$ROOT/bin/tool", "once"], cwd: "$ROOT" } }),
  settle(28),
  submit(29, "system.run", { params: { argv: ["$ROOT/bin/tool", "twice"], cwd: "$ROOT" } }),
  status(29),
  { call: "revokeAll" },
  { call: "view" },
  { call: "mode", mode: "bogus" },
  { call: "mode", mode: "deny" },
  submit(30, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" } }),
  { call: "capabilities" },
  { call: "allow", rule: { pattern: "*/quiet", botId: "bot-a" } },
  { call: "allow", rule: { pattern: "*/quiet", botId: "bot-a" } },
  { call: "allow", rule: { pattern: "   " } },
  { call: "mode", mode: "allowlist" },
  submit(31, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" } }),
  settle(31),
  submit(32, "system.run", { params: { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" }, sourceBotId: "bot-b" }),
  { call: "removeRule", index: 0 },
  { call: "removeRule", id: "missing" },
  { call: "mode", mode: "ask" },
  ...run(33, "node.notify", { params: { title: "Build done", body: "ok" } }),
  submit(34, "node.notify", { params: { title: "" } }),
  submit(35, "screen.info", {}),
  submit(36, "computer.apps", {}),
  submit(37, "bogus.operation", {}),
  // What a request must look like.
  { call: "receive", op: "job.submit", payload: {} },
  { call: "receive", op: "job.submit", payload: { id: "not-a-uuid" } },
  { call: "receive", op: "job.bogus", payload: { id: job(40) } },
  submit(41, "fs.read", { resourceId: 5 }),
  submit(42, "fs.read", { path: "x".repeat(1025), resourceId: "proj-1" }),
  submit(43, "fs.read", { params: [], resourceId: "proj-1" }),
  submit(44, "fs.read", { params: null, resourceId: "proj-1" }),
  submit(45, "fs.read", { createdAt: 1.5, resourceId: "proj-1" }),
  submit(46, "fs.read", { createdAt: "$now-8d", resourceId: "proj-1" }),
  submit(47, "fs.read", { createdAt: "$now+1h", resourceId: "proj-1" }),
  submit(48, "fs.read", { sourceBotId: "", resourceId: "proj-1" }),
  { call: "receive", op: "job.status", payload: { id: job(49) } },
  { call: "receive", op: "job.answer", payload: { id: job(49), askId: "x", action: "approve" } },
  // A request that arrives twice, or again with something else, and a cancel that comes first.
  submit(50, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  submit(50, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  submit(50, "fs.stat", { resourceId: "proj-1", params: { path: "docs" } }),
  status(50),
  answer(50, "approve", { askId: "wrong" }),
  answer(50, "maybe"),
  answer(50, "approve"),
  settle(50),
  answer(50, "approve"),
  { call: "receive", op: "job.cancel", payload: { id: job(51) } },
  submit(51, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  submit(52, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  { call: "receive", op: "job.cancel", payload: { id: job(52) } },
  status(52),
  { call: "receive", op: "job.cancel", payload: { id: job(52) } },
  ...run(53, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }, "cancel"),
  // Pause and the kill switch.
  submit(54, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  status(54),
  { call: "pause", on: true },
  status(54),
  submit(55, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  { call: "receive", op: "capabilities", payload: {} },
  { call: "pause", on: false },
  { call: "share", id: "proj-1", shared: false },
  submit(56, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  { call: "revoke", id: "missing" },
  { call: "audit", limit: 5 },
  { call: "audit" },
  { call: "audit", limit: -1 },
  { call: "view" },
  { call: "disconnect" },
  submit(57, "fs.stat", { resourceId: "proj-1", params: { path: "readme.md" } }),
  { call: "view" },
];

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Ids by order of appearance, and times as a word, so a run and a rerun say the same. */
export function normalizer(root) {
  const seen = new Map();
  const fix = (value) => {
    if (typeof value === "string") {
      return value.replaceAll(root, "$ROOT").replace(/\b[0-9a-f]{16}\b/g, "<hash16>").replace(uuid, (id) => {
        if (/^00000000-0000-4000-8000-\d{12}$/.test(id)) return id;
        if (!seen.has(id)) seen.set(id, `<id${seen.size + 1}>`);
        return seen.get(id);
      });
    }
    if (typeof value === "number") return value > 1.5e12 && value < 4e12 ? "<time>" : value;
    if (Array.isArray(value)) return value.map(fix);
    if (value && typeof value === "object") {
      const out = {};
      for (const [key, item] of Object.entries(value)) {
        if (key === "durationMs" || key === "mtimeMs" || key === "pid" || (key === "mode" && "mtimeMs" in value) || (key === "output" && value.status === "working")) continue;
        out[key] = fix(item);
      }
      return out;
    }
    return value;
  };
  return fix;
}

const NOW = Date.now();
/** Puts `$now`, `$ask:n` and `$ROOT` into a payload. */
export function resolve(value, { root, asks }) {
  const text = JSON.stringify(value)
    .replaceAll("$ROOT", root)
    .replaceAll('"$now"', String(NOW))
    .replaceAll('"$now-8d"', String(NOW - 8 * 24 * 3600 * 1000))
    .replaceAll('"$now+1h"', String(NOW + 3600 * 1000))
    .replace(/"\$ask:(\d+)"/g, (_, n) => JSON.stringify(asks.get(Number(n)) ?? "no-ask"));
  return JSON.parse(text);
}

/** What imsg says depends on the Mac the generator runs on. */
function withoutImessage(caps) {
  caps.operations = caps.operations.filter((operation) => !operation.id.startsWith("channel.imessage"));
  delete caps.imessage;
  return caps;
}

const dirs = [];
export function layout(root) {
  mkdirSync(join(root, "proj/docs"), { recursive: true });
  mkdirSync(join(root, "outside"), { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "proj/readme.md"), "hello world");
  writeFileSync(join(root, "proj/docs/notes.txt"), "notes");
  writeFileSync(join(root, "outside/secret.txt"), "top secret");
  writeFileSync(join(root, "bin/tool"), '#!/bin/sh\necho "$1"\necho err >&2\nexit 3\n');
  writeFileSync(join(root, "bin/quiet"), "#!/bin/sh\nprintf ok\n");
  symlinkSync(join(root, "outside/secret.txt"), join(root, "proj/escape-file.txt"));
  symlinkSync(join(root, "outside"), join(root, "proj/escape-dir"));
  chmodSync(join(root, "bin/tool"), 0o755);
  chmodSync(join(root, "bin/quiet"), 0o755);
}

async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "botkins-host-gen-")));
  dirs.push(root);
  layout(root);
  const ws = new Workspace(join(root, "data"), fakeClient().client, () => {});
  ws.state.projects.push({ id: "proj-1", name: "Proj", folder: join(root, "proj") });
  const host = ws.nodeHost;
  const fix = normalizer(root);
  const asks = new Map();
  const out = [];
  const call = async (step) => {
    const given = resolve(step, { root, asks });
    switch (step.call) {
      case "view": return host.view();
      case "capabilities": return withoutImessage(host.capabilities());
      case "receive": {
        const result = await host.receive(peer, given.op, given.payload);
        return given.op === "capabilities" ? withoutImessage(result) : result;
      }
      case "settle": {
        for (let i = 0; i < 200; i += 1) {
          const result = await host.receive(peer, "job.status", { id: given.id });
          if (!["pending", "working"].includes(result.status) || (result.status === "pending" && !result.ask && i > 100)) return result;
          if (result.status === "pending" && result.ask) return result;
          await new Promise((done) => setTimeout(done, 20));
        }
        return { status: "timeout" };
      }
      case "setup": return host.setup({ name: given.name });
      case "rename": return host.rename(given.name);
      case "share": return host.shareProject(given.id, given.shared);
      case "whole": return host.setWholeComputer(given.on);
      case "mode": return host.setExecMode(given.mode);
      case "allow": return host.addAllowlistRule(given.rule);
      case "removeRule": return host.removeAllowlistRule(given.id ?? host.execPolicy.allowlist[given.index]?.id);
      case "revoke": return host.revokeGrant(given.id);
      case "revokeAll": return host.revokeGrant();
      case "pause": return host.setPaused(given.on);
      case "audit": return host.getAuditLog(given.limit);
      case "disconnect": return host.disconnect();
      default: throw new Error(`unknown step ${step.call}`);
    }
  };
  for (const step of STEPS) {
    let record;
    try {
      const result = await call(step);
      record = { ok: result };
      const match = /^00000000-0000-4000-8000-0*(\d+)$/.exec(step.payload?.id ?? step.id ?? "");
      if (match && result?.ask?.id) asks.set(Number(match[1]), result.ask.id);
    } catch (error) {
      record = { error: String(error?.message ?? error) };
    }
    out.push({ step, ...JSON.parse(JSON.stringify(fix(record))) });
  }
  // What was kept on disk is what a restart reads.
  host.close();
  writeFileSync(join(here, "golden/host.json"), JSON.stringify(out));
  console.log("host steps", out.length);
}

await main();
for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
process.exit(0);
