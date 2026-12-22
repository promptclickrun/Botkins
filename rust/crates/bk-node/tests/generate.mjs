// Writes tests/golden/*.json from the JavaScript host, so the Rust crate is held to its answers.
// Run it again when node-exec.mjs, node-files.mjs, node-screen.mjs or node-host.mjs change:
//   /opt/homebrew/opt/node@24/bin/node tests/generate.mjs
//
// Every case runs the real module in a folder made for it. The folder is written as `$ROOT` in what is
// kept, so the Rust tests build the same layout in their own folder and compare. Nothing here reads the
// person's own Botkins, and nothing reaches the network.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateExecPolicy,
  matchesAllowlist,
  parseShellCommand,
  prepareExecRequest,
  runBoundExec,
  verifyExecBinding,
} from "../../../../desktop/desktop/node-exec.mjs";
import {
  inspectWriteTarget,
  nodeDelete,
  nodeMkdir,
  nodeMove,
  nodeReadFile,
  nodeSearch,
  nodeStat,
  nodeWriteFile,
  resolveFileScope,
  resolveScopedPath,
} from "../../../../desktop/desktop/node-files.mjs";
import { listProjectFiles } from "../../../../desktop/desktop/node-host.mjs";
import { normalizeHostId } from "../../../../desktop/desktop/remote-teamwork.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const golden = join(here, "golden");
mkdirSync(golden, { recursive: true });

/** The layout every file case starts from. `$ROOT` stands for the folder it is built in. */
export const LAYOUT = [
  { path: "proj", kind: "dir" },
  { path: "proj/readme.md", kind: "file", content: "hello world" },
  { path: "proj/docs", kind: "dir" },
  { path: "proj/docs/notes.txt", kind: "file", content: "notes" },
  { path: "proj/docs/deep", kind: "dir" },
  { path: "proj/docs/deep/a.txt", kind: "file", content: "alpha beta" },
  { path: "proj/Upper.TXT", kind: "file", content: "UP" },
  { path: "proj/inside-link.md", kind: "symlink", target: "$ROOT/proj/readme.md" },
  { path: "proj/escape-file.txt", kind: "symlink", target: "$ROOT/outside/secret.txt" },
  { path: "proj/escape-dir", kind: "symlink", target: "$ROOT/outside" },
  { path: "proj/dangling", kind: "symlink", target: "$ROOT/outside/missing.txt" },
  { path: "proj/emptydir", kind: "dir" },
  { path: "outside", kind: "dir" },
  { path: "outside/secret.txt", kind: "file", content: "top secret" },
  { path: "bin", kind: "dir" },
  { path: "bin/tool", kind: "file", content: '#!/bin/sh\necho "$1"\necho "err" >&2\nexit 3\n', mode: 0o755 },
  { path: "bin/quiet", kind: "file", content: "#!/bin/sh\nprintf ok\n", mode: 0o755 },
  { path: "bin/script.sh", kind: "file", content: "echo from script\n" },
];

function build(root) {
  for (const item of LAYOUT) {
    const path = join(root, item.path);
    if (item.kind === "dir") mkdirSync(path, { recursive: true });
    else if (item.kind === "file") {
      writeFileSync(path, item.content);
      if (item.mode) chmodSync(path, item.mode);
    } else if (item.kind === "symlink") symlinkSync(item.target.replaceAll("$ROOT", root), path);
    else if (item.kind === "hardlink") linkSync(join(root, item.target), path);
  }
}

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "botkins-node-gen-")));
  build(root);
  return root;
}

const expand = (value, root) =>
  JSON.parse(JSON.stringify(value).replaceAll("$ROOT", root), (_, item) => {
    const repeat = typeof item === "string" && /^\$REPEAT:(.):(\d+)$/.exec(item);
    return repeat ? repeat[1].repeat(Number(repeat[2])) : item;
  });
const scrub = (value, root) => JSON.parse(JSON.stringify(value === undefined ? null : value).replaceAll(root, "$ROOT"));
/** The hash of a binding names the folder it was made in, so the kept hash is the one of the `$ROOT` form. */
const rehash = (value) => {
  if (value?.binding?.bindingHash) {
    const { bindingHash, ...canonical } = value.binding;
    value.binding.bindingHash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  }
  return value;
};
const attempt = async (root, work) => {
  try {
    return { ok: rehash(scrub(await work(), root)) };
  } catch (error) {
    return { error: scrub(String(error?.message ?? error), root) };
  }
};
const write = (name, value) => writeFileSync(join(golden, name), JSON.stringify(value));

// ── node-exec: parse, allowlist and policy ───────────────────────────────────────────────────────

const COMMANDS = [
  "ls -la",
  "  echo   hello   world  ",
  'echo "a b" \'c d\' e\\ f',
  "echo 'unterminated",
  'echo "unterminated',
  "echo a | grep a",
  "echo a && echo b",
  "echo a; echo b",
  "echo $(whoami)",
  "echo `whoami`",
  "echo a > /tmp/x",
  "FOO=bar env",
  "sh -c 'echo hi'",
  "bash -lc \"echo hi\"",
  "",
  "   ",
  "echo \\",
  "echo a\\ b",
  "echo \"a\\\"b\"",
  "echo 'a\\nb'",
  "echo ünï cödé",
  "echo *.txt",
  "echo ~",
  "echo a\nb",
  "echo a # comment",
  "echo ${HOME}",
  "echo {a,b}",
  "echo a & echo b",
  "(echo a)",
  "echo a || echo b",
  "echo <<EOF",
  "echo \u2028x",
  "x".repeat(5000),
  null,
  42,
  ["echo", "a"],
];
const parse = COMMANDS.map((input) => {
  try {
    return { input, ok: parseShellCommand(input) };
  } catch (error) {
    return { input, error: error.message };
  }
});

const RULES = [
  { id: "r1", botId: "*", pattern: "/bin/echo" },
  { id: "r2", botId: "bot-a", pattern: "/usr/bin/git" },
  { id: "r3", botId: "*", pattern: "/usr/bin/*" },
  { id: "r4", botId: "bot-b", pattern: "git" },
  { id: "r5", botId: "*", pattern: "NPM" },
  { id: "r6", botId: "*", pattern: "ls?" },
  { id: "r7", botId: "*", pattern: "/opt/tools/**" },
  { id: "r8", botId: "*", pattern: "a*b" },
  { id: "r9", botId: "*", pattern: "" },
  { id: "r10", botId: "*", pattern: "*" },
];
const BINDINGS = [
  { resolvedExecutable: "/bin/echo", argv: ["echo", "x"] },
  { resolvedExecutable: "/usr/bin/git", argv: ["git", "status"] },
  { resolvedExecutable: "/usr/bin/git", argv: ["/usr/bin/git"] },
  { resolvedExecutable: "/usr/local/bin/npm", argv: ["npm", "i"] },
  { resolvedExecutable: "/usr/local/bin/NPM", argv: ["NPM"] },
  { resolvedExecutable: "/bin/ls", argv: ["ls"] },
  { resolvedExecutable: "/bin/lsx", argv: ["lsx"] },
  { resolvedExecutable: "/opt/tools/a/b/c", argv: ["c"] },
  { resolvedExecutable: "/opt/tools/x", argv: ["tool"] },
  { resolvedExecutable: "/tmp/a\nb", argv: ["ab"] },
  { resolvedExecutable: "/tmp/ab", argv: ["ab"] },
  { resolvedExecutable: "/home/üser/bin", argv: [] },
];
const BOTS = ["bot-a", "bot-b", "bot-c", ""];
const RULE_SETS = [RULES, RULES.slice(0, 2), RULES.slice(1, 4), [RULES[3]], [RULES[8]], [], [RULES[9]]];
const allowlist = { rules: RULE_SETS, bindings: BINDINGS, bots: BOTS, allowed: [] };
for (const rules of RULE_SETS) {
  for (const binding of BINDINGS) {
    for (const bot of BOTS) allowlist.allowed.push(matchesAllowlist(rules, bot, binding));
  }
}

const PREPARED = [
  { binding: { resolvedExecutable: "/bin/echo", argv: ["echo", "x"] }, dangerousEnv: [], unpinnedReason: null },
  { binding: { resolvedExecutable: "/usr/bin/git", argv: ["git", "status"] }, dangerousEnv: [], unpinnedReason: null },
  { binding: { resolvedExecutable: "/bin/echo", argv: ["echo"] }, dangerousEnv: ["LD_PRELOAD", "NODE_OPTIONS"], unpinnedReason: null },
  { binding: { resolvedExecutable: "/bin/sh", argv: ["sh", "-c", "x"] }, dangerousEnv: [], unpinnedReason: 'Interpreter "sh" flag "-c" cannot be pinned to a script file (only allowed in full mode).' },
];
const policy = [];
for (const prepared of PREPARED) {
  for (const mode of ["deny", "allowlist", "ask", "full", "bogus", undefined]) {
    for (const bot of ["bot-a", "bot-c"]) {
      for (const rules of [RULES.slice(0, 3), []]) {
        const options = { allowlist: rules, sourceBotId: bot };
        if (mode !== undefined) options.mode = mode;
        policy.push({ prepared, options: { mode: mode ?? null, allowlist: rules, sourceBotId: bot }, decision: evaluateExecPolicy(prepared, options) });
      }
    }
  }
}

// ── node-exec: prepare, verify and run in a folder ───────────────────────────────────────────────

const PREPARE = [
  { command: "$ROOT/bin/quiet", cwd: "$ROOT" },
  { command: "$ROOT/bin/tool a1", cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool", "a b"], cwd: "$ROOT/bin" },
  { argv: ["tool", "x"], cwd: "$ROOT/bin" },
  { argv: ["quiet"], cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", env: { FOO: "bar", ZED: "1" } },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", env: { LD_PRELOAD: "x" } },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", env: { "bad key": "x" } },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", env: { A: 1 } },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", env: [] },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", timeoutMs: 5 },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", timeoutMs: 999999999 },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", timeoutMs: "x" },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT", timeoutMs: 1500 },
  { argv: ["sh", "$ROOT/bin/script.sh"], cwd: "$ROOT" },
  { argv: ["sh", "-c", "echo hi"], cwd: "$ROOT" },
  { argv: ["sh", "-ec", "echo hi"], cwd: "$ROOT" },
  { argv: ["sh"], cwd: "$ROOT" },
  { argv: ["sh", "-x"], cwd: "$ROOT" },
  { argv: ["sh", "$ROOT/bin/missing.sh"], cwd: "$ROOT" },
  { argv: ["env", "sh", "$ROOT/bin/script.sh"], cwd: "$ROOT" },
  { argv: ["/nonexistent/prog"], cwd: "$ROOT" },
  { argv: ["nonexistent-prog-xyz"], cwd: "$ROOT" },
  { argv: [], cwd: "$ROOT" },
  { argv: "echo", cwd: "$ROOT" },
  { command: "", cwd: "$ROOT" },
  { command: "echo a | cat", cwd: "$ROOT" },
  { command: 5, cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool", 5], cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool", "a\u0000b"], cwd: "$ROOT" },
  { argv: Array.from({ length: 129 }, () => "x"), cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT/missing" },
  { argv: ["$ROOT/bin/tool"], cwd: "$ROOT/bin/tool" },
  { argv: ["$ROOT/proj"], cwd: "$ROOT" },
  { argv: ["$ROOT/bin/tool"], env: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`K${i}`, "v"])), cwd: "$ROOT" },
  {},
  { command: "$ROOT/bin/quiet", argv: ["$ROOT/bin/tool"], cwd: "$ROOT" },
];

function prepareCase(root, payload) {
  const resolveCwd = (p) => realpathSync(typeof p.cwd === "string" && p.cwd ? p.cwd : root);
  return () => prepareExecRequest(expand(payload, root), { resolveCwd });
}

async function execCases() {
  const prepared = [];
  for (const payload of PREPARE) {
    const root = sandbox();
    const out = { payload, ...(await attempt(root, prepareCase(root, payload))) };
    if (out.ok) {
      const modes = {};
      for (const mode of ["deny", "allowlist", "ask", "full"]) {
        const real = prepareCase(root, payload)();
        modes[mode] = scrub(evaluateExecPolicy(real, { mode, allowlist: [{ id: "x", botId: "*", pattern: "*/quiet" }], sourceBotId: "bot-a" }), root);
      }
      out.policy = modes;
    }
    prepared.push(out);
    rmSync(root, { recursive: true, force: true });
  }

  // A binding that was approved, then something changed on disk before it ran.
  const verify = [];
  const changes = [
    { name: "unchanged", change: () => {} },
    { name: "script edited", change: (root) => writeFileSync(join(root, "bin/script.sh"), "echo changed\n") },
    { name: "binary edited", change: (root) => writeFileSync(join(root, "bin/quiet"), "#!/bin/sh\nprintf evil\n") },
    { name: "binary swapped for a link", change: (root) => { rmSync(join(root, "bin/quiet")); symlinkSync(join(root, "bin/tool"), join(root, "bin/quiet")); } },
    { name: "binary removed", change: (root) => rmSync(join(root, "bin/quiet")) },
    { name: "script removed", change: (root) => rmSync(join(root, "bin/script.sh")) },
    { name: "cwd replaced by a link", change: (root) => { rmSync(join(root, "proj/emptydir"), { recursive: true }); symlinkSync(join(root, "outside"), join(root, "proj/emptydir")); } },
    { name: "cwd removed", change: (root) => rmSync(join(root, "proj/emptydir"), { recursive: true }) },
  ];
  const requests = [
    { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT/proj/emptydir" },
    { argv: ["sh", "$ROOT/bin/script.sh"], cwd: "$ROOT/proj/emptydir" },
  ];
  for (const request of requests) {
    for (const { name, change } of changes) {
      const root = sandbox();
      const resolveCwd = (p) => realpathSync(p.cwd);
      const binding = prepareExecRequest(expand(request, root), { resolveCwd }).binding;
      change(root);
      const same = expand(request, root);
      const withPayload = await attempt(root, () => verifyExecBinding(binding, same, { resolveCwd }));
      const without = await attempt(root, () => verifyExecBinding(binding, null, { resolveCwd }));
      const changed = await attempt(root, () => verifyExecBinding(binding, { ...same, argv: [...same.argv, "extra"] }, { resolveCwd }));
      verify.push({ request, change: name, withPayload, without, changedArguments: changed });
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Real runs.
  const runs = [];
  for (const run of [
    { argv: ["$ROOT/bin/tool", "hello"], cwd: "$ROOT" },
    { argv: ["$ROOT/bin/quiet"], cwd: "$ROOT" },
    { argv: ["sh", "$ROOT/bin/script.sh"], cwd: "$ROOT" },
    { argv: ["$ROOT/bin/tool", "é\u00e9日本"], cwd: "$ROOT" },
  ]) {
    const root = sandbox();
    const resolveCwd = (p) => realpathSync(p.cwd);
    const payload = expand(run, root);
    const binding = prepareExecRequest(payload, { resolveCwd }).binding;
    const handle = runBoundExec(binding, { timeoutMs: 10000, payload, resolveCwd });
    const result = await handle.promise;
    delete result.durationMs;
    runs.push({ request: run, result: scrub(result, root) });
    rmSync(root, { recursive: true, force: true });
  }
  return { parse, allowlist, policy, prepare: prepared, verify, runs };
}

// ── node-files and the listing ───────────────────────────────────────────────────────────────────

/** Calls for each scope; they run one after another in one folder, so a write is seen by what follows. */
const FILE_STEPS = [
  { scope: "p1", call: "resolve", path: "readme.md" },
  { scope: "p1", call: "resolve", path: "" },
  { scope: "p1", call: "resolve", path: "", options: { forbidRoot: true } },
  { scope: "p1", call: "resolve", path: "docs/../readme.md" },
  { scope: "p1", call: "resolve", path: "../outside/secret.txt" },
  { scope: "p1", call: "resolve", path: "docs/../../outside" },
  { scope: "p1", call: "resolve", path: "$ROOT/proj/readme.md" },
  { scope: "p1", call: "resolve", path: "$ROOT/outside/secret.txt" },
  { scope: "p1", call: "resolve", path: "/etc/passwd" },
  { scope: "p1", call: "resolve", path: "upper.txt", caseSensitive: true },
  { scope: "p1", call: "resolve", path: "Upper.TXT" },
  { scope: "p1", call: "resolve", path: "inside-link.md" },
  { scope: "p1", call: "resolve", path: "escape-file.txt" },
  { scope: "p1", call: "resolve", path: "escape-dir" },
  { scope: "p1", call: "resolve", path: "escape-dir/secret.txt" },
  { scope: "p1", call: "resolve", path: "escape-dir/new.txt", options: { allowMissing: true } },
  { scope: "p1", call: "resolve", path: "dangling" },
  { scope: "p1", call: "resolve", path: "dangling", options: { allowMissing: true } },
  { scope: "p1", call: "resolve", path: "missing.txt" },
  { scope: "p1", call: "resolve", path: "missing.txt", options: { allowMissing: true } },
  { scope: "p1", call: "resolve", path: "missing/dir/file.txt", options: { allowMissing: true } },
  { scope: "p1", call: "resolve", path: "a\u0000b" },
  { scope: "p1", call: "resolve", path: "~" },
  { scope: "p1", call: "resolve", path: "~/x" },
  { scope: "p1", call: "resolve", path: "  readme.md  " },
  { scope: "p1", call: "resolve", path: "docs/" },
  { scope: "p1", call: "resolve", path: "./docs/./notes.txt" },
  { scope: "p1", call: "resolve", path: "..hidden", options: { allowMissing: true } },
  { scope: "p1", call: "inspect", path: "readme.md" },
  { scope: "p1", call: "inspect", path: "new.txt" },
  { scope: "p1", call: "inspect", path: "escape-file.txt" },
  { scope: "p1", call: "inspect", path: "docs" },
  { scope: "p1", call: "read", args: { path: "readme.md" } },
  { scope: "p1", call: "read", args: { path: "inside-link.md" } },
  { scope: "p1", call: "read", args: { path: "escape-file.txt" } },
  { scope: "p1", call: "read", args: { path: "docs" } },
  { scope: "p1", call: "read", args: { path: "missing.txt" } },
  { scope: "p1", call: "read", args: { path: "readme.md", maxBytes: 5 } },
  { scope: "p1", call: "read", args: { path: "readme.md", maxBytes: 0 } },
  { scope: "p1", call: "read", args: { path: "readme.md", encoding: "base64" } },
  { scope: "p1", call: "read", args: { path: "readme.md", offset: 6, maxBytes: 3 } },
  { scope: "p1", call: "read", args: {} },
  { scope: "p1", call: "write", args: { path: "new.txt", content: "fresh" } },
  { scope: "p1", call: "write", args: { path: "new.txt", content: "again" } },
  { scope: "p1", call: "write", args: { path: "new.txt", content: "again", overwrite: true } },
  { scope: "p1", call: "write", args: { path: "sub/dir/x.txt", content: "deep", createParents: true } },
  { scope: "p1", call: "write", args: { path: "sub2/x.txt", content: "deep" } },
  { scope: "p1", call: "write", args: { path: "b64.bin", content: "aGVsbG8=", encoding: "base64" } },
  { scope: "p1", call: "write", args: { path: "b64.bin", content: "!!!", encoding: "base64", overwrite: true } },
  { scope: "p1", call: "write", args: { path: "escape-file.txt", content: "x", overwrite: true } },
  { scope: "p1", call: "write", args: { path: "escape-dir/new.txt", content: "x" } },
  { scope: "p1", call: "write", args: { path: "docs", content: "x", overwrite: true } },
  { scope: "p1", call: "write", args: { path: "big.txt", content: "$REPEAT:x:262145" } },
  { scope: "p1", call: "write", args: { path: "n.txt", content: 5 } },
  { scope: "p1", call: "write", args: { path: "", content: "x" } },
  { scope: "p1", call: "read", args: { path: "new.txt" } },
  { scope: "p1", call: "mkdir", args: { path: "made" } },
  { scope: "p1", call: "mkdir", args: { path: "made" } },
  { scope: "p1", call: "mkdir", args: { path: "a/b/c", recursive: true } },
  { scope: "p1", call: "mkdir", args: { path: "x/y" } },
  { scope: "p1", call: "mkdir", args: { path: "escape-dir/made" } },
  { scope: "p1", call: "mkdir", args: { path: "readme.md" } },
  { scope: "p1", call: "stat", args: { path: "readme.md" } },
  { scope: "p1", call: "stat", args: { path: "docs" } },
  { scope: "p1", call: "stat", args: { path: "missing" } },
  { scope: "p1", call: "stat", args: { path: "inside-link.md" } },
  { scope: "p1", call: "stat", args: { path: "escape-dir" } },
  { scope: "p1", call: "stat", args: { path: "" } },
  { scope: "p1", call: "search", args: { path: "", pattern: "*.txt" } },
  { scope: "p1", call: "search", args: { path: "docs", pattern: "*" } },
  { scope: "p1", call: "search", args: { pattern: "upper*" } },
  { scope: "p1", call: "search", args: { pattern: "*.txt", content: "alpha" } },
  { scope: "p1", call: "search", args: { pattern: "*", maxResults: 2 } },
  { scope: "p1", call: "search", args: { pattern: "*", maxDepth: 0 } },
  { scope: "p1", call: "search", args: { pattern: "", content: "beta" } },
  { scope: "p1", call: "search", args: { path: "escape-dir", pattern: "*" } },
  { scope: "p1", call: "search", args: { path: "missing", pattern: "*" } },
  { scope: "p1", call: "move", args: { from: "new.txt", to: "moved.txt" } },
  { scope: "p1", call: "move", args: { from: "moved.txt", to: "readme.md" } },
  { scope: "p1", call: "move", args: { from: "moved.txt", to: "readme.md", overwrite: true } },
  { scope: "p1", call: "move", args: { from: "readme.md", to: "escape-dir/x.txt" } },
  { scope: "p1", call: "move", args: { from: "escape-file.txt", to: "mine.txt" } },
  { scope: "p1", call: "move", args: { from: "missing", to: "x" } },
  { scope: "p1", call: "move", args: { from: "docs", to: "docs/deep/inner" } },
  { scope: "p1", call: "move", args: { from: "docs", to: "docs2" } },
  { scope: "p1", call: "delete", args: { path: "docs2/notes.txt" } },
  { scope: "p1", call: "delete", args: { path: "docs2" } },
  { scope: "p1", call: "delete", args: { path: "docs2", recursive: true } },
  { scope: "p1", call: "delete", args: { path: "emptydir" } },
  { scope: "p1", call: "delete", args: { path: "missing" } },
  { scope: "p1", call: "delete", args: { path: "" } },
  { scope: "p1", call: "delete", args: { path: "inside-link.md" } },
  { scope: "p1", call: "delete", args: { path: "escape-file.txt" } },
  { scope: "p1", call: "delete", args: { path: "$ROOT/outside/secret.txt" } },
  { scope: "p1", call: "read", args: { path: "$ROOT/outside/secret.txt" } },
  { scope: "p1", call: "stat", args: { path: "..\\x" } },
  // The whole computer.
  { scope: "@computer", call: "resolve", path: "$ROOT/outside/secret.txt" },
  { scope: "@computer", call: "resolve", path: "relative.txt" },
  { scope: "@computer", call: "resolve", path: "" },
  { scope: "@computer", call: "resolve", path: "/" , options: { forbidRoot: true } },
  { scope: "@computer", call: "resolve", path: "$ROOT/proj/escape-dir/secret.txt" },
  { scope: "@computer", call: "read", args: { path: "$ROOT/outside/secret.txt" } },
  { scope: "@computer", call: "write", args: { path: "$ROOT/outside/whole.txt", content: "w" } },
  { scope: "@computer", call: "stat", args: { path: "$ROOT/outside" } },
  { scope: "@computer", call: "search", args: { path: "$ROOT/outside", pattern: "*" } },
  { scope: "@computer", call: "delete", args: { path: "$ROOT/outside/whole.txt" } },
  { scope: "off", call: "scope", project: "@computer" },
  { scope: "off", call: "scope", project: "" },
  { scope: "off", call: "scope", project: "p9" },
  { scope: "off", call: "scope", project: "p1" },
  { scope: "p-gone", call: "scope", project: "p-gone" },
];

function scopeFor(root, name) {
  const projects = [
    { id: "p1", name: "Proj", path: join(root, "proj") },
    { id: "p-gone", name: "Gone", path: join(root, "no-such-folder") },
  ];
  if (name === "@computer") return resolveFileScope({ projectId: "@computer", projects, wholeComputer: true });
  if (name === "off") return null;
  return resolveFileScope({ projectId: name, projects, wholeComputer: false });
}

async function fileCases() {
  const root = sandbox();
  const steps = [];
  for (const step of FILE_STEPS) {
    const input = expand(step, root);
    const result = await attempt(root, () => {
      if (step.call === "scope") {
        const projects = [
          { id: "p1", name: "Proj", path: join(root, "proj") },
          { id: "p-gone", name: "Gone", path: join(root, "no-such-folder") },
        ];
        return resolveFileScope({ projectId: input.project, projects, wholeComputer: false });
      }
      const scope = scopeFor(root, step.scope);
      switch (step.call) {
        case "resolve": return resolveScopedPath(scope, input.path, input.options ?? {});
        case "inspect": return inspectWriteTarget(scope, input.path);
        case "read": return nodeReadFile(scope, input.args);
        case "write": return nodeWriteFile(scope, input.args);
        case "mkdir": return nodeMkdir(scope, input.args);
        case "move": return nodeMove(scope, input.args);
        case "delete": return nodeDelete(scope, input.args);
        case "stat": return nodeStat(scope, input.args);
        case "search": return nodeSearch(scope, input.args);
        default: throw new Error(`unknown call ${step.call}`);
      }
    });
    steps.push({ ...step, ...result });
  }
  rmSync(root, { recursive: true, force: true });

  const listings = [];
  const listRoot = sandbox();
  writeFileSync(join(listRoot, "proj/Zed.md"), "z");
  writeFileSync(join(listRoot, "proj/ünï.md"), "u");
  for (const [path, options] of [
    ["", {}],
    ["docs", {}],
    ["docs/deep", {}],
    ["docs/../docs", {}],
    ["../outside", {}],
    ["docs/../../outside", {}],
    ["/etc", {}],
    ["C:\\Windows", {}],
    ["docs\u0000evil", {}],
    ["escape-dir", {}],
    ["escape-dir/sub", {}],
    ["readme.md", {}],
    ["missing", {}],
    ["", { maxEntries: 2 }],
    ["", { maxEntries: 1 }],
    ["", { maxBytes: 50 }],
    ["", { maxBytes: 1 }],
    ["emptydir", {}],
    [".", {}],
    ["./docs", {}],
    ["docs\\deep", {}],
    [" docs ", {}],
    [5, {}],
    [null, {}],
  ]) {
    listings.push({ path, options, ...(await attempt(listRoot, () => listProjectFiles(join(listRoot, "proj"), path, options))) });
  }
  rmSync(listRoot, { recursive: true, force: true });
  return { steps, listings };
}

const hostIds = ["", "  ", "abc", "ABC", " Abc ", "a b", "a.b-c_d", "x".repeat(200), "ünï", null, undefined, 5, "host/one", "host-1", "HOST_1.local", "-lead", "trail-", "a".repeat(64), "a".repeat(65), "a\u0000b"].map((input) => {
  let value;
  try {
    value = normalizeHostId(input);
  } catch (error) {
    value = { error: error.message };
  }
  return { input: input === undefined ? { undefined: true } : input, value: value === undefined ? { undefined: true } : value };
});

const exec = await execCases();
write("exec.json", exec);
write("files.json", await fileCases());
write("fs.json", { caseInsensitive: (() => { const root = sandbox(); try { return existsSync(join(root, "proj/UPPER.txt")); } finally { rmSync(root, { recursive: true, force: true }); } })() });
write("host_ids.json", hostIds);
write("layout.json", LAYOUT);
console.log("wrote", Object.keys(exec).map((key) => `${key}:${exec[key].length ?? Object.keys(exec[key]).length}`).join(" "));
