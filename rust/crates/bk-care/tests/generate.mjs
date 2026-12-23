// Writes tests/golden/*.json: what the real JavaScript modules answer to many inputs, for the Rust
// tests of this crate to replay. Run it with the Node of the JavaScript host from any folder:
//
//   HOME=$(mktemp -d) /opt/homebrew/opt/node@24/bin/node rust/crates/bk-care/tests/generate.mjs
//
// It reads the JavaScript (desktop/desktop) and writes only into tests/golden. Everything it
// makes lives in temporary folders; it never touches the network.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "../../../../desktop/node_modules/semver/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const host = join(here, "../../../../desktop/desktop");
const load = (name) => import(pathToFileURL(join(host, name)).href);
const out = (name, data) => writeFileSync(join(here, "golden", name + ".json"), JSON.stringify(data));
mkdirSync(join(here, "golden"), { recursive: true });

const updates = await load("updates.mjs");
const mac = await load("mac-update.mjs");
const linux = await load("linux-update.mjs");
const telemetry = await load("telemetry.mjs");
const sentinel = await load("sentinel.mjs");
const perf = await load("perf-monitor.mjs");
const stall = await load("stall-watch.mjs");
const disk = await load("disk-health.mjs");
const prune = await load("workspace-prune.mjs");

/** A small seeded random, so a rerun writes the same files. */
let seed = 12345;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = (list) => list[Math.floor(random() * list.length)];
const attempt = (work) => {
  try {
    return { ok: work() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};

// ── versions ────────────────────────────────────────────────────────────────────────────────────
{
  const texts = [
    "1.2.3", "v1.2.3", "V1.2.3", "=1.2.3", " 1.2.3 ", "1.2", "1", "01.2.3", "1.02.3", "1.2.03", "1.2.3-rc.1", "1.2.3-rc.01", "1.2.3-0", "1.2.3-", "1.2.3+build.5",
    "1.2.3-rc.1+b", "1.2.3-alpha", "1.2.3-alpha.1", "1.2.3-alpha.beta", "1.2.3-beta.2", "1.2.3-beta.11", "1.2.3-rc.1", "1.2.4", "1.3.0", "2.0.0", "0.0.0", "10.0.0", "9007199254740991.0.0",
    "9007199254740992.0.0", "1.2.3.4", "a", "", "x.y.z", "1.2.x", "-1.2.3", "1.2.3-é", "1.2.3-a..b", "v", "1.2.3 4", "1.2.3\n", "1.2.3-0.3.7", "1.2.3-x.7.z.92", "1.2.3-x-y-z.-", "١.٢.٣",
    "1.2.3-" + "a".repeat(300), "1.".repeat(130) + "1", "v1.2.3-RC.1", "1.2.3-RC.1", "1.2.3+", "1.2.3++", "1.0.0-alpha+001", "1.0.0+20130313144700",
  ];
  const valid = texts.map((text) => ({ text, valid: semver.valid(text), pre: (() => { try { return semver.prerelease(text) } catch { return "throws" } })() }));
  const pairs = [];
  for (const a of texts.filter((text) => semver.valid(text)))
    for (const b of texts.filter((text) => semver.valid(text))) pairs.push([a, b, attempt(() => semver.gt(a, b))]);
  const broken = [];
  for (const a of texts.filter((text) => !semver.valid(text)).slice(0, 12)) broken.push([a, "1.0.0", attempt(() => semver.gt(a, "1.0.0"))], ["1.0.0", a, attempt(() => semver.gt("1.0.0", a))]);
  out("version", { valid, pairs, broken });
}

// ── mac and linux ───────────────────────────────────────────────────────────────────────────────
{
  const cases = [];
  const paths = [
    "/Applications/Botkins.app/Contents/MacOS/Botkins", "/Users/me/Applications/Botkins.app/Contents/MacOS/Botkins", "/private/var/folders/x/AppTranslocation/ABC/d/Botkins.app/Contents/MacOS/Botkins",
    "/private/var/folders/x/apptranslocation/ABC/d/Botkins.app/Contents/MacOS/Botkins", "/Volumes/Botkins/Botkins.app/Contents/MacOS/Botkins", "/opt/tools/Botkins.app", "/opt/tools/Botkins.app/", "/opt/tools/My.application/x",
    "/opt/.app/x", ".app/x", "/opt/a.app.app/Contents", "/opt/a.apple.app/Contents/x", "/opt/plain/botkins", "", "/Applications/Botkins.app",
  ];
  for (const execPath of paths) {
    for (const inApplications of [undefined, true, false]) {
      for (const existing of [[], ["/Applications/Botkins.app"], ["/Users/me/Applications/Botkins.app"]]) {
        for (const unwritable of [[], ["/opt/tools/Botkins.app"], ["/opt/tools"], ["/Applications/Botkins.app"], ["/Applications"]]) {
          if (random() < 0.82) continue;
          const spec = { execPath, inApplications, existing, unwritable, home: pick(["/Users/me", "", null]) };
          const result = mac.diagnoseMacInstall({
            execPath,
            isInApplicationsFolder: inApplications,
            exists: (path) => existing.includes(path),
            canWrite: (path) => !unwritable.includes(path),
            home: spec.home ?? "",
          });
          cases.push({ spec, result });
        }
      }
    }
  }
  const failures = [];
  const errors = [
    { code: "EROFS" }, { code: "EACCES" }, { code: "RELEASE_CHANGED" }, { code: "OTHER" }, { message: "Read-only file system" }, { message: "read only" }, { message: "READ-ONLY" }, { message: "App Translocation active" },
    { message: "Permission denied" }, { message: "no permission to write here" }, { message: "PERMISSION TO WRITE" }, { message: "bad signature" }, { message: "Checksum mismatch" }, { message: "sha512 differs" },
    { message: "something else" }, { message: "" }, {}, { code: "EROFS", message: "read-only" }, { code: "EACCES", message: "signature" }, { code: "RELEASE_CHANGED", message: "checksum" },
  ];
  for (const error of errors)
    for (const found of [null, { message: "A reason." }, { code: "X" }])
      failures.push({ error, found, result: mac.macInstallFailure(error, found === null ? undefined : () => found) ?? null }, { error, found, none: true, result: mac.macInstallFailure(error) ?? null });
  const root = mkdtempSync(join(tmpdir(), "bk-care-linux-"));
  const trees = [
    { name: "current link to folder", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/current", "link", "botkins-1"]], exe: "opt/botkins-1/botkins-desktop" },
    { name: "inside current", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/current", "link", "botkins-1"]], exe: "opt/current/botkins-desktop" },
    { name: "current to another", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/botkins-2/botkins-desktop", "file"], ["opt/current", "link", "botkins-2"]], exe: "opt/botkins-1/botkins-desktop" },
    { name: "current a folder", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/current/x", "file"]], exe: "opt/botkins-1/botkins-desktop" },
    { name: "no current", entries: [["opt/botkins-1/botkins-desktop", "file"]], exe: "opt/botkins-1/botkins-desktop" },
    { name: "other name", entries: [["opt/botkins-1/other", "file"], ["opt/current", "link", "botkins-1"]], exe: "opt/botkins-1/other" },
    { name: "dangling current", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/current", "link", "gone"]], exe: "opt/botkins-1/botkins-desktop" },
    { name: "current inside current", entries: [["opt/botkins-1/botkins-desktop", "file"], ["opt/current", "link", "botkins-1"]], exe: "opt/current/botkins-desktop" },
    { name: "nothing", entries: [], exe: "opt/botkins-1/botkins-desktop" },
  ];
  const linuxCases = trees.map((tree, at) => {
    const base = join(root, String(at));
    for (const [path, kind, target] of tree.entries) {
      mkdirSync(dirname(join(base, path)), { recursive: true });
      if (kind === "file") writeFileSync(join(base, path), "");
      else symlinkSync(target, join(base, path));
    }
    return { ...tree, result: linux.isLinuxTarballExecutable(join(base, tree.exe)) };
  });
  rmSync(root, { recursive: true, force: true });
  out("platform", { mac: cases, failures, linux: linuxCases });
}

// ── telemetry words ─────────────────────────────────────────────────────────────────────────────
{
  const envs = [];
  for (const dnt of [undefined, "", "1", "true", "YES", " yes ", "0", "no", "2", "TRUE\n"])
    for (const tel of [undefined, "", "0", "false", "No", "OFF", " off", "1", "on"])
      for (const config of [undefined, null, true, false]) {
        const env = { ...(dnt !== undefined && { DO_NOT_TRACK: dnt }), ...(tel !== undefined && { BOTKINS_TELEMETRY: tel }) };
        envs.push({ env, config: config === undefined ? null : config, result: telemetry.lockedOff(env, config === undefined ? undefined : config === null ? { telemetry: {} } : { telemetry: { enabled: config } }) });
      }
  const errors = [{ code: "ECONNRESET" }, { code: "enoent" }, { code: "E-NOENT" }, { name: "TypeError" }, { name: "AbortError" }, { name: "DOMException" }, { code: "weird", name: "TypeError" }, { code: 5, name: "RangeError" }, {}, null, "text",
    { code: "ERR_INVALID_URL" }, { code: "x".repeat(70) }, { name: "Error" }, { name: "error " }, { code: "" , name: "TypeError" }, { name: "SyntaxError" }, { name: "EAI_AGAIN" }, { code: "EAI_AGAIN" }, { code: "ENOSPC" }, { code: "Ünknown" }]
    .map((error) => ({ error, result: telemetry.errorCode(error) }));
  const harnesses = ["botkins", "Claude", "CLAUDE", "claude-code", "codex", "gpt", "", null, undefined, 5, "acp", "acp-foo", "acpx", "opencode", "pi", "gemini", "goose", "keyed", "hermes", "openclaw", "legacy", "copilot", "custom", "Some Thing", "claude_code", "claude-agent-sdk", "codex-cli", "open-code", "openai", "OpenCode"]
    .map((value) => ({ value: value === undefined ? { missing: true } : value, result: telemetry.harnessName(value) ?? null }));
  const runs = [];
  for (const scheduleId of [undefined, null, "s"]) for (const taskId of [undefined, "", "t"]) for (const panelId of [undefined, "p"]) for (const workflowRunId of [undefined, "w"]) for (const group of [false, true])
    runs.push({ run: { scheduleId, taskId, panelId, workflowRunId }, group, kind: telemetry.runKind({ scheduleId, taskId, panelId, workflowRunId }, group) });
  const outcomes = ["Completed", "Stopped", "Interrupted", "Failed", "Working", "", undefined, "completed"].map((status) => ({ status: status ?? null, result: telemetry.runOutcome({ status }) }));
  out("telemetry-words", { locks: envs, errors, harnesses, runs, outcomes });
}

// ── the sentinel's words ────────────────────────────────────────────────────────────────────────
{
  const texts = [
    "", "plain words", "https://example.com/a?b=1 and http://x.y", "mail me at a.b+c@example.co.uk now", "/Users/me/Code/x.js and ~/notes/a.txt and C:\\Users\\me\\a.txt", "/a", "/a/b", "/a/b/", "\\\\server\\share\\file",
    "id 123e4567-e89b-12d3-a456-426614174000 end", "token abcDEF123456789xyz and ABCDEFGHIJKLMNOP and abc_def-ghi-jkl1", "deadbeefcafe1234567890 and DEADBEEFCAFE12", "took 12.5 ms, -3 and +4 and 1e5", "x".repeat(200),
    "ftp://a.b/c d", "a://b", "1a://b", "+x://y", "file:///etc/passwd", "user@host", "user@host.com.", "a@b.c@d.e", "Ünïcode ünder /pâth/é/x", "tab\tnewline\nspace", "a.b.c/d/e.f", "version 1.2.3 build 4567",
    "https://" + "a".repeat(500), "x/y/z/w", "./a/b", "../a/b", "word-with-dash-and-123numbers-long", "ABCDEF123456", "abcdefabcdef", "Error: ENOENT: no such file '/tmp/x/y.txt'", "çafé ЖЖЖЖЖЖЖЖЖЖЖЖЖЖ123",
    "_ _ __abcdef123456__", "123456789012", "a1b2c3d4e5f6g7", "line1\r\nline2\u2028line3", "c:/Users/me/x", "D:\\a\\b\\c", "1.5.6.7", ".5", "5.", "-", "+",
  ];
  const parts = [["a", "b"], ["x 12", "y /a/b"], [], [""], ["only"], ["https://x.y/1", "e@x.io", "3", "tok123456abc"], ["a\u0000b"]];
  const names = ["bash", "Shell", "sh", "exec", "run_command", "terminal", "node_exec", "powershell", "write_bash", "read_bash", "bash2", "composio_x", "browser_click", "web_search", "fetch", "fetch_url", "http_get", "mcp__server__tool", "a__b", "read_file", "", "Composio", "HTTPS", "xmcp"];
  const outputs = ["", "ok", "Interrupted before a result", "no longer running", "session abc not found", "SESSION\nnot found", "the harness died", "Harness", "nothing", "session x not found\nmore", "session  not found"];
  out("sentinel-words", {
    redact: texts.map((text) => ({ text, result: sentinel.redact(text) })),
    signature: parts.map((list) => ({ parts: list, result: sentinel.signature(...list) })).concat(texts.slice(0, 20).map((text) => ({ parts: [text, "k"], result: sentinel.signature(text, "k") }))),
    toolClass: names.flatMap((name) => outputs.map((output) => ({ name, output, result: sentinel.toolClass(name, output) }))),
  });
}

// ── stalls, the runtime's health, the disk ───────────────────────────────────────────────────────
{
  const items = (n, base) => Array.from({ length: n }, (_, at) => ({ label: `${base}${at}`, ms: 100 * (at + 1) + at }));
  const contexts = [
    {}, { turns: [], locks: [] }, { turns: [{ chat: "1a2b3c4d", harness: "claude", kind: "chat", ms: 1200 }], locks: ["workspace"] },
    { turns: Array.from({ length: 7 }, (_, at) => ({ chat: `c${at}`, harness: "codex", kind: "routine", ms: at * 10 })), locks: ["workspace", "chat 1a2b3c4d"] },
  ];
  const cases = [];
  for (const ms of [0, 2000.5, 12345.678, 86_400_000])
    for (const n of [0, 1, 6])
      for (const m of [0, 2, 9])
        contexts.forEach((context, ctx) => cases.push({ ms, n, m, ctx, line: stall.stallLine({ ms, before: items(n, "b"), during: items(m, "d"), context }) }));
  const errors = [{ code: "ENOSPC" }, { code: "EDQUOT" }, { code: "EIO" }, { code: "OTHER" }, { errno: -28 }, { errno: 28 }, { errno: -122 }, { errno: 122 }, { errno: -5 }, { errno: 5 }, { errno: "28" }, { errno: "x" }, { message: "No space left on device" },
    { message: "ENOSPC: no space left" }, { message: "EDQUOT x" }, { message: "Disk quota exceeded" }, { message: "quota exceeded for user" }, { message: "system error -28" }, { message: "system error -122" }, { message: "system error -280" },
    { message: "EIO" }, { message: "read error" }, {}, null, undefined, "no space left on device", { code: "ENOSPC", errno: -5 }, { code: 5 }, { code: "EIO", message: "quota" }, { errno: -122, message: "no space left" }, { message: "quota" }, { message: "My quotation" }, { message: "ENOSPCE" }]
    .map((error) => ({ error: error === undefined ? { missing: true } : error, full: disk.isDiskFull(error), write: disk.isWriteFailure(error), code: disk.failureCode(error) }));
  const problems = [];
  for (const code of ["ENOSPC", "EDQUOT", "EIO", "UNKNOWN", "EPERM"])
    for (const space of [null, { free: 0, total: 1 }, { free: Math.round(1.5 * 1024 ** 3), total: 500 * 1024 ** 3 }, { free: Math.round(9.96 * 1024 ** 3), total: 10 * 1024 ** 3 }, { free: 10 * 1024 ** 3, total: 1024 ** 4 }, { free: 123456789, total: 999999999999 }, { free: Math.round(0.05 * 1024 ** 3), total: 1024 ** 3 }])
      problems.push({ problem: { folder: "/data/x", code, space }, message: disk.describe({ folder: "/data/x", code, space }) });
  // A run of failures through the record, with listeners.
  const scenarios = [];
  const listeners = ["on", "on"];
  void listeners;
  for (let round = 0; round < 8; round++) {
    const steps = [];
    let at = 1_000_000;
    const roomy = {};
    for (let step = 0; step < 14; step++) {
      at += pick([0, 1000, 59 * 60_000, 60 * 60_000, 61 * 60_000, 5000, 3 * 60 * 60_000]);
      const folder = pick(["/a", "/b", "/c/d", "/e"]);
      const op = pick(["report", "report", "note", "problems", "bad"]);
      if (op === "report") steps.push({ op, at, error: pick([{ code: "ENOSPC" }, { code: "EDQUOT" }, { code: "EIO" }, { errno: -122 }, { message: "No space left" }, { code: "ENOENT" }]), path: pick([folder + "/file.json", folder + "/", folder, "", "/", "rel/file"]), from: pick(["", "state", "sentinel"]) });
      else if (op === "note") steps.push({ op, at, folder, code: pick(["ENOSPC", "EIO"]), from: pick(["", "worker"]) });
      else if (op === "bad") steps.push({ op: "note", at, folder: pick(["", null, 5]), code: pick(["ENOSPC", 5]), from: "" });
      else steps.push({ op, at });
    }
    const space = { "/a": { free: 5 * 1024 ** 3, total: 100 * 1024 ** 3 }, "/b": null, "/c/d": { free: 0, total: 100 }, "/e": { free: 77, total: 99 }, "/": { free: 3, total: 4 }, ".": { free: 6, total: 7 }, "/rel": { free: 1, total: 2 } };
    void roomy;
    const record = new disk.DiskHealth({ now: () => clock, space: (folder) => space[folder] ?? null });
    var clock = 0;
    const heard = [];
    record.onProblem((problem) => heard.push(problem));
    const results = steps.map((step) => {
      clock = step.at;
      if (step.op === "report") return { heard: heard.length, result: record.report(step.error, step.path, { from: step.from }) };
      if (step.op === "note") return { heard: heard.length, result: record.note({ folder: step.folder, code: step.code, from: step.from }) };
      return { heard: heard.length, result: record.problems() };
    });
    scenarios.push({ space, steps, results, heard });
  }
  out("health", {
    contexts,
    stall: cases,
    disk: { errors, problems, scenarios },
  });

  // perf
  const runs = [];
  for (let round = 0; round < 6; round++) {
    const interval = 60_000;
    let clock = 5_000_000;
    let hist = { max: 0, p50: 0, p99: 0 };
    let active = 0;
    let utilization = 0;
    const monitor = perf.createPerfMonitor({
      intervalMs: interval,
      now: () => clock,
      elu: (prev) => (prev ? { active, idle: 0, utilization } : { active: 0, idle: 0, utilization }),
      histogram: { get max() { return hist.max; }, percentile: (p) => (p === 50 ? hist.p50 : hist.p99), enable() {}, disable() {}, reset() {} },
      timers: { setInterval: () => 1, clearInterval() {} },
    });
    monitor.start();
    const steps = [];
    const count = pick([3, 8, 30]);
    for (let at = 0; at < count; at++) {
      const gap = pick([interval, interval, interval, interval + 100, interval + 1500, interval + 2500, interval + 20_000, interval + 90_000, interval - 100]);
      const late = Math.max(0, gap - interval);
      steps.push({ gap, p50: pick([0, 1e5, 2.5e6, 11e6]), p99: pick([0, 5e6, 40e6, 700e6]), max: pick([0, 3e6, 900e6, 1500e6, 8e9]), active: pick([0, late / 4, late, 7]), utilization: pick([0, 0.0123456, 0.5, 1]) });
    }
    const results = steps.map((step) => {
      clock += step.gap;
      hist = { max: step.max, p50: step.p50, p99: step.p99 };
      active = step.active;
      utilization = step.utilization;
      monitor.tick();
      return null;
    });
    void results;
    const checks = [];
    for (const maxBytes of [8192, 1500, 300, 60]) {
      clock += 1234;
      checks.push({ maxBytes, at: clock, health: monitor.health({ maxBytes }) });
    }
    runs.push({ start: 5_000_000, interval, steps, checks });
  }
  out("perf", runs);
}

// ── pruning, the pure parts ──────────────────────────────────────────────────────────────────────
{
  const options = [
    undefined, {}, null, [], 5, "x", { keepDays: 1 }, { keepDays: 3650 }, { keepDays: 0 }, { keepDays: 3651 }, { keepDays: 1.5 }, { keepDays: "7" }, { keepDays: null }, { keepDays: 30.0 }, { keepRuns: 0 }, { keepRuns: 100000 }, { keepRuns: -1 },
    { keepRuns: 100001 }, { keepRuns: 2.5 }, { keepRuns: "1" }, { mode: "trim" }, { mode: "delete" }, { mode: "purge" }, { mode: null }, { mode: 5 }, { dryRun: true }, { dryRun: false }, { dryRun: "yes" }, { dryRun: null }, { dryRun: 1 },
    { keepDays: 7, keepRuns: 50, mode: "delete", dryRun: true }, { extra: 1 },
  ];
  const defaultsList = [undefined, { auto: false, keepDays: 30, mode: "trim" }, { keepDays: 14, mode: "delete" }, { mode: "bogus" }, { keepDays: null, mode: null }];
  const parsed = [];
  for (const o of options) for (const d of defaultsList) parsed.push({ options: o === undefined ? { missing: true } : o, defaults: d === undefined ? { missing: true } : d, result: attempt(() => prune.parsePruneOptions(o, d)) });
  const step = (more = {}) => ({ id: "s", name: "bash", source: "tool", label: "npm test", status: "Done", started: 1, finished: 2, agentId: "a", botId: "b", background: false, ...more });
  const runs = [
    { id: "r", chatId: "c", time: 5, steps: [] }, { id: "r", chatId: "c", time: 5, steps: [step()] }, { id: "r", chatId: "c", time: 5, steps: [step({ input: "i", output: "o" })] },
    { id: "r", steps: [step({ progress: "p", more: true }), step({ id: "s2" }), step({ id: "s3", extra: null })] }, { id: "r", steps: "nope" }, { id: "r", reasoning: [] }, { id: "r", reasoning: [{ id: 1 }] },
    { id: "r", recovery: { a: 1 } }, { id: "r", recovery: null }, { id: "r", recovery: false }, { id: "r", agents: [{ id: "a", prompt: "p", result: "r", name: "n" }, { id: "b" }, null, "x", { id: "c", result: null }] },
    { id: "r", teamwork: [{ id: "t", reply: "text", steps: [step({ input: "x" }), step()] }, { id: "u" }, null, { id: "v", reply: null }, { id: "w", steps: [step()] }] },
    { id: "r", teamwork: [] }, { id: "r", teamwork: [null] }, { id: "r", teamwork: [{ id: "t" }] }, { id: "r", agents: [] }, { id: "r", agents: [{ id: "a" }] },
    { id: "r", chatId: "c", time: 1, finished: 9, status: "Completed", usage: { input: 1 }, todos: [{ id: "t" }], summary: "s", steps: [step({ output: "o".repeat(50) })], teamwork: [{ id: "t", reply: "r", steps: [step({ progress: "p" })] }], agents: [{ id: "a", prompt: "p" }], reasoning: [{ id: "x" }], recovery: "r", cards: [{ id: "c" }] },
    {}, { steps: [null, 5, "s", [], step({ input: "i" })] },
  ];
  const trimmed = runs.map((run) => {
    const result = prune.trimRun(run);
    return { run, result: result ?? null, steps: (run.steps ?? []).map?.((s) => prune.trimStep(s)) ?? null };
  });
  const nonRuns = [null, undefined, 5, "x", []].map((run) => ({ run: run === undefined ? { missing: true } : run, result: prune.trimRun(run) ?? null }));
  out("prune-pure", { parsed, trimmed, nonRuns });
}

// ── finding the latest release, over every way GitHub can answer ───────────────────────────────
{
  const tags = "https://github.com/promptclickrun/Botkins/releases/tag/";
  const listing = (names, junk = "") => names.map((name, at) => `${String(at).padStart(64, "a")}  ${name}`.replace("  ", at % 2 ? " *" : "  ")).join(junk || "\n");
  const names = ["Botkins-1.2.3-arm64.dmg", "Botkins-1.2.3.AppImage", "notes.txt"];
  const bodies = [
    JSON.stringify({ tag_name: "v1.2.3", assets: [{ name: "a.dmg" }] }), JSON.stringify({ tag_name: "v1.2.3", assets: [{ name: "a.dmg" }, { name: "b.zip" }] }), JSON.stringify({ tag_name: "v1.2.3" }), JSON.stringify({ tag_name: "v1.2.3", draft: true }), JSON.stringify({ tag_name: "v1.2.3", prerelease: true }),
    JSON.stringify({ tag_name: "v1.2.3-rc.1", assets: [] }), JSON.stringify({ tag_name: "nope" }), JSON.stringify({}), "", "nope", "[1]", "null", JSON.stringify({ tag_name: "3.0.0", assets: [{ name: "c" }] }), JSON.stringify({ tag_name: 5 }),
  ];
  const pages = [
    { status: 302, location: tags + "v1.2.3" }, { status: 302, location: tags + "v1.2.3-beta.1" }, { status: 302, location: tags + "v01.2.3" }, { status: 302, location: tags + "1.2.3" }, { status: 302, location: tags + "v1.2.3+b" },
    { status: 302, location: "https://evil.example/tag/v1.2.3" }, { status: 302, location: "" }, { status: 200, location: "" }, { status: 404, location: "" }, { status: 302, location: tags + "v1.2" }, { status: 302, location: tags + "v 1.2.3" },
    { status: 302, location: tags + "v2.0.0" },
  ];
  const sumsList = [
    { status: 200, text: listing(names.slice(0, 2)) }, { status: 200, text: "" }, { status: 200, text: listing(names, "\r\n") + "\r\n" }, { status: 200, text: "garbage\nxyz  a.txt\n" }, { status: 404, text: "" }, { status: 500, text: "" }, { status: 403, text: "" },
    { status: 200, text: listing(["x y.bin", "Ünï.zip"]) },
  ];
  const headStates = [{ status: 302 }, { status: 404 }, { status: 200 }, { status: 500 }, { status: 403 }, { status: 301 }, { throw: { name: "TimeoutError" } }];
  const cuts = [{ name: "AbortError" }, { code: "ECONNREFUSED" }, { code: "ENOTFOUND" }, { name: "TypeError" }, { code: "ETIMEDOUT" }];
  const cases = [];
  for (let at = 0; at < 64; at++) {
    const scenario = { api: random() < 0.15 ? { throw: pick(cuts) } : { status: pick([200, 200, 200, 403, 429, 401, 404, 500, 503]), body: pick(bodies) },
      page: random() < 0.1 ? { throw: pick(cuts) } : pick([pages[0], pages[0], pages[0], pages[3], ...pages]), sums: random() < 0.08 ? { throw: pick(cuts) } : pick([sumsList[0], sumsList[0], sumsList[0], ...sumsList]), heads: {} };
    for (const name of ["SHA256SUMS.asc", "latest-mac.yml", "Botkins-1.2.3-arm64-mac.zip", "Botkins-1.2.3-x64-mac.zip", "Botkins-1.2.3-universal-mac.zip", "Botkins-3.0.0-arm64-mac.zip", "Botkins-2.0.0-arm64-mac.zip"])
      scenario.heads[name] = random() < 0.06 ? pick(headStates) : pick([{ status: 302 }, { status: 302 }, { status: 404 }]);
    for (const [name, head] of Object.entries(scenario.heads)) if (head.status === 404) delete scenario.heads[name];
    const token = pick([undefined, "", "tkn"]);
    const mac = pick([false, true]);
    const seen = [];
    const fetcher = async (url, options = {}) => {
      seen.push(`${options.method ?? "GET"} ${url}`);
      const name = url.split("/").pop();
      const say = (spec, text) => {
        if (spec.throw) throw Object.assign(new Error("fetch failed"), spec.throw.code ? { cause: { code: spec.throw.code }, name: "TypeError" } : { name: spec.throw.name });
        return { status: spec.status, ok: spec.status >= 200 && spec.status < 300, headers: { get: (key) => (key === "location" && spec.location ? spec.location : null) }, json: async () => JSON.parse(text), text: async () => text };
      };
      if (url.startsWith("https://api.github.com/")) return say(scenario.api, scenario.api.body);
      if (url === "https://github.com/promptclickrun/Botkins/releases/latest") return say(scenario.page, "");
      if (name === "SHA256SUMS") return say(scenario.sums, scenario.sums.text);
      return say(scenario.heads[name] ?? { status: 404 }, "");
    };
    const result = await updates.latestRelease({ fetcher, token: token || undefined, mac }).then((release) => ({ ok: release }), (error) => ({ error: error.message }));
    cases.push({ scenario, token: token ?? null, mac, result });
  }
  out("release", cases);
}

// ── preview builds: which there is, what is offered, and what is said before going back ─────────
{
  const repo = "https://github.com/promptclickrun/Botkins";
  const versions = ["0.18.1-preview.1", "0.18.1-preview.0", "0.18.1-preview.01", "0.18.1-preview", "0.18.1-preview.10", "0.18.1-beta.1", "0.18.1", "v0.18.1-preview.1", "00.18.1-preview.1", "0.18.01-preview.1", "0.18-preview.1", "0.18.1-preview.1.2", "0.18.1-preview.1+b", " 0.18.1-preview.1", "0.18.1-preview.1\n", "0.18.1-preview.x", "", "x"];
  const names = versions.map((version) => ({ version, preview: updates.isPreview(version), url: updates.releaseUrl(version) }));
  const warnings = [];
  for (const opensBackTo of [null, "0.18.0", "0.18.1", "0.18.1-preview.1"])
    for (const to of ["0.17.99", "0.18.0", "0.18.1"])
      for (const backup of [undefined, null, "/data/before-preview/0.18.0-now"]) warnings.push({ from: "0.18.2-preview.3", to, opensBackTo, backup: backup ?? null, said: updates.goBackWarning("0.18.2-preview.3", to, { opensBackTo, backup }) ?? null });

  const sets = {
    mac: (version) => ["arm64", "universal"].map((one) => ["Botkins-" + version + "-" + one + "-mac.zip", "latest-mac.yml"]),
    terminal: (version) => [["botkins-terminal-" + version + "-linux-x64.tar.gz", "SHA256SUMS", "SHA256SUMS.asc"]],
    image: (version) => [["Botkins-" + version + ".AppImage", "SHA256SUMS"]],
    windows: (version) => [["Botkins-" + version + "-win.zip"]],
  };
  const all = (version) => ["Botkins-" + version + "-arm64-mac.zip", "Botkins-" + version + "-universal-mac.zip", "latest-mac.yml", "botkins-terminal-" + version + "-linux-x64.tar.gz", "SHA256SUMS", "SHA256SUMS.asc", "Botkins-" + version + ".AppImage", "Botkins-" + version + "-win.zip"];
  const tags = ["0.18.1-preview.1", "0.18.1-preview.2", "0.18.1-preview.10", "0.18.0-preview.4", "0.18.2-preview.1", "0.19.0-preview.1", "0.18.1", "0.18.0", "0.17.99", "0.18.1-rc.1", "0.18.1-preview.0", "nonsense", "0.18.3-preview.1", "0.18.3-preview.2"];
  const link = (version) => `<link rel="alternate" type="text/html" href="${repo}/releases/tag/v${version}"/>`;
  const cuts = [{ name: "TimeoutError" }, { code: "ECONNREFUSED" }, { code: "ENOTFOUND" }];
  const cases = [];
  for (let at = 0; at < 160; at++) {
    const listed = tags.filter(() => random() < 0.45);
    // What each release holds: usually everything, sometimes without this computer's files, its list, or anything.
    const holds = Object.fromEntries(listed.map((version) => {
      const held = all(version);
      const dice = random();
      if (dice < 0.25) return [version, held.filter((name) => !/mac|terminal|AppImage|win/.test(name) || random() < 0.3)];
      if (dice < 0.35) return [version, held.filter((name) => name !== "SHA256SUMS")];
      if (dice < 0.4) return [version, []];
      if (dice < 0.5) return [version, held.filter(() => random() < 0.7)];
      return [version, held];
    }));
    // What the signed list itself names: the Mac's own files are not in it.
    const inList = (version) => holds[version].filter((name) => !/mac|SHA256SUMS/.test(name));
    const feed = random() < 0.12 ? { throw: pick(cuts) } : random() < 0.12 ? pick([{ status: 500, text: "" }, { status: 404, text: "" }, { status: 200, text: "<html>Sign in to the network</html>" }])
      : { status: 200, text: '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' + listed.map(link).join("") + '<link href="https://example.com/releases/tag/v9.9.9-preview.1"/></feed>' };
    const api = random() < 0.15 ? { throw: pick(cuts) } : random() < 0.2 ? pick([{ status: 403, text: "" }, { status: 200, text: "nope" }, { status: 200, text: "{}" }, { status: 200, text: "" }])
      : { status: 200, text: JSON.stringify(listed.map((version) => ({ tag_name: "v" + version, draft: random() < 0.1, prerelease: version.includes("-"), ...(random() < 0.95 && { assets: holds[version].map((name) => ({ name })) }) }))) };
    const sums = Object.fromEntries(listed.map((version) => [version, random() < 0.03 ? { throw: pick(cuts) } : holds[version].includes("SHA256SUMS") ? { status: 200, text: inList(version).map((name, index) => String(index).padStart(64, "a") + "  " + name).join("\n") + "\n" } : { status: pick([404, 404, 404, 500]), text: "" }]));
    const head = random() < 0.05 ? pick([500, 403]) : 302;
    const kind = pick(Object.keys(sets)), after = pick(["0.17.99", "0.18.0", "0.18.1", "0.18.1-preview.2", "0.19.0"]), token = pick([null, null, null, "tkn"]);
    const fetcher = async (url) => {
      const say = (spec) => {
        if (spec.throw) throw Object.assign(new Error("fetch failed"), spec.throw.code ? { cause: { code: spec.throw.code }, name: "TypeError" } : { name: spec.throw.name });
        return { status: spec.status, ok: spec.status >= 200 && spec.status < 300, headers: { get: () => null }, json: async () => JSON.parse(spec.text), text: async () => spec.text ?? "" };
      };
      if (url === repo + "/releases.atom") return say(feed);
      if (url === "https://api.github.com/repos/promptclickrun/Botkins/releases?per_page=30") return say(api);
      const [, version, name] = /\/releases\/download\/v([^/]+)\/(.+)$/.exec(url) ?? [];
      if (name === "SHA256SUMS") return say(sums[version] ?? { status: 404 });
      return say({ status: holds[version]?.includes(name) ? head : 404 });
    };
    const result = await updates.previewRelease({ fetcher, token: token ?? undefined, after, files: sets[kind] }).then((found) => ({ ok: found }), () => ({ failed: true }));
    const stable = pick(["0.17.99", "0.18.0", "0.18.1"]), current = pick(["0.17.99", "0.18.0", "0.18.1-preview.2", "0.18.2-preview.1"]);
    const offer = await updates.withPreview({ stable: { version: stable, assets: ["a"] }, current, files: sets[kind], previews: (options) => updates.previewRelease({ ...options, fetcher, token: token ?? undefined }) });
    cases.push({ feed, api, sums, holds, head, kind, after, token, result, stable, current, offer });
  }
  out("preview", { names, warnings, cases });
}

// ── telemetry over time: the real class, a fake network and a fake clock ─────────────────────────
{
  const OBJECT = "11111111-1111-4111-8111-111111111111";
  const DEVICE = "22222222-2222-4222-9222-222222222222";
  const STEP = 5000;
  const settle = async () => { for (let at = 0; at < 6; at++) await new Promise((resolve) => setImmediate(resolve)); };
  const records = [
    ["app.opened", { coldStart: true }], ["app.opened", { coldStart: false, extra: null }], ["perf.launch", { ms: 1234 }], ["perf.launch", { ms: 0, extra: null }], ["perf.reconnect", { ms: 50, attempts: 2, outcome: "ok", route: "relay" }],
    ["perf.reconnect", { outcome: "failed", route: "direct", attempts: 7 }], ["session.ended", { durationMs: 9000 }],
  ];
  const features = ["chat_sent", "chat_created", "settings_opened", "feedback_sent", "phone_paired"];
  const codes = [{ code: "ENOENT" }, { code: "ECONNRESET" }, { name: "TypeError" }, { name: "AbortError" }, { code: "weird" }, {}];
  const stages = [undefined, "save", "turn", "bogus", "unhandled_rejection", 5];
  const turnCases = () => [
    [{ sessionProvider: "claude" }, { time: 1000, finished: 6000, status: "Completed", firstTokenMs: 800, steps: [{ name: "Bash", status: "Done" }, { name: "Botkins" }, { name: "Edit", status: "Failed" }], model: { harness: "codex" } }],
    [{ members: [1, 2] }, { time: 1000, finished: 500, status: "Failed", steps: [], taskId: "t" }], [{}, { time: 5, finished: 5, status: "Stopped", scheduleId: "s", firstTokenMs: 1.5 }], [undefined, { time: 5, finished: 9e9, status: "Interrupted", panelId: "p", steps: "x" }],
    [{ sessionProvider: "OpenCode" }, { time: 0, finished: 3, status: "Working", workflowRunId: "w", firstTokenMs: 0 }], [{}, { reaction: true, time: 1, finished: 2 }], [{}, { noOutput: true, time: 1, finished: 2 }], [{ sessionProvider: "weird-harness" }, { time: 1, finished: 7, status: "Completed", firstTokenMs: 1e12 }],
  ];
  const statuses = [202, 202, 202, 202, 500, 400, 413, 415, 503, 200, 429, "throw"];
  const flows = [];
  const variants = [
    {}, { source: "host" }, { env: { DO_NOT_TRACK: "1" } }, { env: { BOTKINS_TELEMETRY: "0" } }, { config: false }, { trial: true }, { saved: { enabled: false, offBy: "phone" } }, { saved: { enabled: false, offBy: "here" } }, { saved: { enabled: false } },
    { env: { BOTKINS_TELEMETRY_URL: "http://127.0.0.1:9/b" }, channel: "dev", version: "1.2.3-beta.1" }, { env: { BOTKINS_TELEMETRY_URL: "ftp://x" }, version: "nonsense", platform: "win32" }, { saved: { objectId: "bad", deviceId: OBJECT, enabled: true }, platform: "plan9" },
    {}, {}, { source: "host" }, {},
  ];
  for (const variant of variants) {
    const ops = [];
    const count = 8 + Math.floor(random() * 3);
    for (let at = 0; at < count; at++) {
      const kind = pick(["record", "record", "feature", "feature", "error", "turn", "turn", "flush", "wait", "wait", "wait", "enable", "burst", "flush"]);
      const status = pick(statuses);
      if (kind === "record") ops.push({ op: kind, event: pick(records), status });
      else if (kind === "feature") ops.push({ op: kind, feature: pick(features), status });
      else if (kind === "error") ops.push({ op: kind, error: pick(codes), stage: pick(stages), status });
      else if (kind === "turn") ops.push({ op: kind, turn: pick(turnCases()), status });
      else if (kind === "wait") ops.push({ op: kind, ms: pick([5000, 55_000, 60_000, 125_000, 600_000, 1_800_000]), status });
      else if (kind === "enable") ops.push({ op: kind, on: pick([true, false, true, false, "yes"]), by: pick(["here", "phone", undefined, "x"]) });
      else if (kind === "burst") ops.push({ op: kind, n: pick([49, 50, 51, 60]), status });
      else ops.push({ op: kind, status });
    }
    flows.push({ variant, ops });
  }
  const result = [];
  for (const flow of flows) {
    const dir = mkdtempSync(join(tmpdir(), "bk-care-telemetry-"));
    const saved = { objectId: OBJECT, deviceId: DEVICE, ...flow.variant.saved };
    writeFileSync(join(dir, "telemetry.json"), JSON.stringify(saved));
    let clock = 1_700_000_000_000;
    let status = 202;
    const timers = [];
    let nextTimer = 1;
    const fake = {
      setTimeout: (fn, ms) => { const handle = { id: nextTimer++, at: clock + ms, fn, unref() {} }; timers.push(handle); return handle; },
      clearTimeout: (handle) => { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
    };
    const sent = [];
    const t = new telemetry.Telemetry({
      dataDir: dir, source: flow.variant.source, version: flow.variant.version ?? "2.5.1", channel: flow.variant.channel, env: flow.variant.env ?? {}, config: () => (flow.variant.config === false ? { telemetry: { enabled: false } } : undefined), trial: flow.variant.trial, platform: flow.variant.platform ?? "darwin", now: () => clock, timers: fake,
      fetch: async (url, init) => {
        if (status === "throw") throw new Error("down");
        sent.push({ url, body: { ...JSON.parse(init.body), session: "S" } });
        return { status, ok: status >= 200 && status < 300 };
      },
    });
    const advance = async (ms) => {
      for (let done = 0; done < ms; done += STEP) {
        const step = Math.min(STEP, ms - done);
        clock += step;
        for (;;) {
          const due = timers.filter((handle) => handle.at <= clock).sort((a, b) => a.at - b.at || a.id - b.id)[0];
          if (!due) break;
          timers.splice(timers.indexOf(due), 1);
          due.fn();
          await settle();
        }
        await settle();
      }
    };
    const steps = [];
    for (const step of flow.ops) {
      status = step.status ?? status;
      const before = sent.length;
      let returned = null;
      if (step.op === "record") t.record(step.event[0], step.event[1]);
      else if (step.op === "feature") t.feature(step.feature);
      else if (step.op === "error") t.error(step.error, step.stage);
      else if (step.op === "turn") t.turn(step.turn[0], { ...step.turn[1] });
      else if (step.op === "flush") await t.flush();
      else if (step.op === "wait") await advance(step.ms);
      else if (step.op === "enable") returned = t.setEnabled(step.on, step.by === undefined ? {} : { by: step.by });
      else if (step.op === "burst") for (let at = 0; at < step.n; at++) t.feature("chat_sent");
      await settle();
      while (t.sending) await t.sending;
      await settle();
      steps.push({ sent: sent.slice(before).map((one) => ({ url: one.url, body: (({ context, ...body }) => { if (JSON.stringify(context) !== JSON.stringify(t.context)) throw new Error("context changed"); return { ...body, object: body.object === saved.objectId ? body.object : "NEW", events: body.events.map(({ t: _, ...event }) => event) }; })(one.body) })), waiting: t.queue.length, backoff: t.backoff, timer: t.timer != null, ...(step.op === "enable" && { returned: { ...returned, objectId: returned.objectId === saved.objectId ? returned.objectId : "NEW" } }) });
    }
    result.push({ variant: flow.variant, saved, status: (({ objectId, ...status }) => ({ ...status, objectId: objectId === saved.objectId ? objectId : "NEW" }))(t.status()), context: t.context, ops: flow.ops, steps, file: (({ objectId, ...file }) => ({ ...file, objectId: objectId === saved.objectId ? objectId : "NEW" }))(JSON.parse(readFileSync(join(dir, "telemetry.json"), "utf8"))) });
    rmSync(dir, { recursive: true, force: true });
  }
  out("telemetry-flows", result);
}

// ── pruning a whole workspace: the real Workspace and the real prune, over generated fixtures ────
{
  const { Workspace } = await load("workspace.mjs");
  const { computeWorkspaceStats } = prune;
  const { createHash } = await import("node:crypto");
  const { gunzipSync } = await import("node:zlib");
  const { readFileSync } = await import("node:fs");
  const DAY = 86_400_000;
  const NOW = Date.parse("2026-11-27T12:00:00Z");
  const canon = (value) => (Array.isArray(value) ? "[" + value.map(canon).join(",") + "]" : value && typeof value === "object" ? "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canon(value[key])).join(",") + "}" : JSON.stringify(value));
  const hash = (run) => [run.id, createHash("sha256").update(canon(JSON.parse(JSON.stringify(run)))).digest("hex").slice(0, 12)];
  const heavy = (id, chatId, ageDays, extra = {}) => {
    const time = NOW - ageDays * DAY;
    const steps = Array.from({ length: pick([0, 1, 2, 3]) }, (_, at) => ({
      id: `${id}-s${at}`, name: pick(["bash", "read", "Botkins"]), label: pick(["npm test", "README.md", undefined]), status: pick(["Done", "Failed", "Running"]), started: time + at * 10, finished: time + at * 10 + 5,
      ...(random() < 0.8 && { input: `{"c":"${id}"}`, output: "out " + id.repeat(3) }), ...(random() < 0.3 && { progress: "p" }), ...(random() < 0.2 && { agentId: "a", background: true }),
    }));
    return {
      id, chatId, title: "Run " + id, time, finished: time + 4000, status: pick(["Completed", "Completed", "Failed", "Stopped"]), summary: "Ran", usage: { input: 12, output: 3 },
      steps, ...(random() < 0.6 && { reasoning: [{ id: id + "-r", text: "thinking" }] }), ...(random() < 0.3 && { agents: [{ id: "a1", prompt: "do", result: "done", name: "helper" }] }),
      ...(random() < 0.3 && { teamwork: [{ id: "t1", reply: "text", steps: [{ id: "x", name: "bash", input: "i" }] }] }), ...(random() < 0.2 && { recovery: { note: "r" } }), ...extra,
    };
  };
  const fixtures = [];
  for (let at = 0; at < 2; at++) {
    const chats = ["c1", "c2", "c3", "c4", "c5", "c6"];
    const runs = [];
    for (let n = 0; n < 15; n++) runs.push(heavy(`r${n}`, chats[(n * 5 + at) % chats.length], [0.5, 2, 6, 10, 20, 35, 40, 60, 100, 200][(n * 7 + at * 3) % 10]));
    runs.sort((a, b) => b.time - a.time);
    const named = (id) => runs[Math.min(runs.length - 1, id)].id;
    if (at === 1) {
      runs[3].status = "Working"; delete runs[3].finished;
      runs[5].status = "Queued";
      runs[7].cards = [{ id: "card", widget: { revision: 2 } }];
      runs[8].cards = [{ id: "card", widget: { revision: 0 } }];
    }
    fixtures.push({
      chats: chats.map((id) => ({ id, botId: "b1", title: id, time: NOW, messages: [], ...(id === "c3" && at === 1 && { childWork: [{ id: "k", runId: named(11) }] }) })),
      runs,
      tasks: at === 1 ? [{ id: "task-1", title: "Job", status: "done", runId: named(9), chatId: "c2" }, { id: "task-2", title: "Open", status: "running", chatId: "c5" }] : [],
      workflowRuns: at === 1 ? [{ id: "wfr-1", workflowId: "wf", status: "running", steps: { n1: { nodeId: "n1", status: "completed", runId: named(12), chatId: "c6" }, n2: { nodeId: "n2", outputs: { runId: named(13) } } } }] : [],
      panels: at === 1 ? [{ id: "p1", lastCheck: { runId: named(14), time: NOW, status: "Completed" } }] : [],
      queues: at === 1 ? { c4: [{ id: "q1", text: "next" }] } : {},
    });
  }
  const optionsList = [
    { keepDays: 30, keepRuns: 3, mode: "trim", dryRun: true }, { keepDays: 30, keepRuns: 3, mode: "trim" }, { keepDays: 7, keepRuns: 0, mode: "delete" }, { keepDays: 1, keepRuns: 0, mode: "trim" },
    { keepDays: 365, keepRuns: 0, mode: "delete" }, { keepDays: 14, keepRuns: 2, mode: "delete", dryRun: true }, { keepDays: 3, keepRuns: 1, mode: "trim" },
  ];
  const quick = (stats) => ({ runCount: stats.runCount, chatCount: stats.chatCount, trimmedRuns: stats.trimmedRuns, oldestRunAt: stats.oldestRunAt, newestRunAt: stats.newestRunAt });
  const cases = [];
  for (const [at, fixture] of fixtures.entries()) {
    for (const options of optionsList) {
      const dir = mkdtempSync(join(tmpdir(), "bk-care-prune-"));
      const ws = new Workspace(dir, async () => ({ start: async () => {}, stop: async () => {}, listModels: async () => [], getAuthStatus: async () => ({ isAuthenticated: false }), createSession: async () => { throw new Error("unused"); }, resumeSession: async () => { throw new Error("unused"); } }), () => {});
      ws.state.chats = JSON.parse(JSON.stringify(fixture.chats));
      ws.state.runs = JSON.parse(JSON.stringify(fixture.runs));
      ws.state.tasks = JSON.parse(JSON.stringify(fixture.tasks));
      ws.state.workflowRuns = JSON.parse(JSON.stringify(fixture.workflowRuns));
      ws.state.panels = JSON.parse(JSON.stringify(fixture.panels));
      for (const [chat, queue] of Object.entries(fixture.queues)) ws.queues.set(chat, queue);
      ws.save(false);
      const before = quick(computeWorkspaceStats(ws));
      const result = await ws.pruneWorkspace(options, { now: NOW });
      let archive = null;
      if (result.archivePath && !options.dryRun) {
        const body = JSON.parse(gunzipSync(readFileSync(result.archivePath)).toString("utf8"));
        archive = { keys: Object.keys(body), version: body.version, mode: body.mode, count: body.count, runs: body.runs.map(hash) };
      }
      cases.push({
        fixture: at, options,
        result: { mode: result.mode, keepDays: result.keepDays, keepRuns: result.keepRuns, dryRun: result.dryRun, trimmedCount: result.trimmedCount, deletedCount: result.deletedCount, affectedCount: result.affectedCount, archived: result.archivePath != null, ...(options.dryRun && { savedBytes: result.savedBytes }) },
        archive, after: ws.state.runs.map(hash), stats: { before, after: quick(computeWorkspaceStats(ws)) },
      });
      await ws.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  out("prune-parity", { fixtures, cases });
}

console.log("golden written to", join(here, "golden"));
void pathToFileURL;
