// What the JavaScript host answers, for tests/golden.rs.
//   node tests/generate.mjs        writes tests/golden/compute.json
// The real modules of desktop/desktop/compute are imported by relative path and run on made-up inputs;
// their answers, refusals included, are kept word for word. Needs Node 24 (node:sqlite).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop/compute");
const { classify, budget, nodeArgs, environment } = await import(join(desk, "runner.mjs"));
const { Compute, capacity, select, key } = await import(join(desk, "host.mjs"));
const { effective, isolation, linuxRecord, sameProcess, tree } = await import(join(desk, "system.mjs"));

const run = (fn) => {
  try {
    return { ok: fn() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const golden = {};

// --- runner.mjs ---
const commands = [
  "cd desktop && node --import tsx --test *.ts", "echo npm test", "npm ci", "cargo build", "npm test", "npm run test", "npm run-script test", "npm t", "npm run build", "npm run  build",
  "pnpm lint", "yarn typecheck", "bun test", "npx vitest", "npx jest --watch", "cargo test", "cargo check", "cargo clippy", "cargo run", "go test ./...", "go build", "go install", "swift build", "swift test",
  "uv sync", "uv pip install x", "pip install x", "pip3 install x", "python -m pytest", "python3 -m pytest -x", "python -m pip install x", "python script.py", "deno test", "deno task build",
  "make", "make test", "gmake all", "ninja", "cmake --build .", "xcodebuild test", "gradle build", "gradlew test", "gradlew", "mvn package", "tsc", "tsc --noEmit", "vite build", "webpack", "rustc x.rs",
  "pytest", "jest", "vitest run", "playwright test", "FOO=bar make", "FOO=bar BAZ=1 cargo test", "env FOO=bar npm test", "exec npm test", "nice npm test", "nice -n 10 npm test", "nice -n x npm test",
  "env nice -n 5 FOO=1 make", "a && b && cargo build", "ls | npm test", "ls; npm ci", "ls\nnpm ci", "false || make", "echo hi", "", "   ", "node", "node a.js", "node --test", "node --test a.test.mjs",
  "node --test --test-concurrency=2 a.mjs", "node --test --test-concurrency 3 a.mjs", "node --test-concurrency=4 --test a.mjs", "node --test --test-concurrency=0 a", "node --test --test-concurrency=-1 a",
  "node --test --test-concurrency=1.5 a", "node --test --test-concurrency=x a", "node --test --test-concurrency", "node --import tsx --test a", "node --require x --test a", "node -r x --test a", "node --loader x --test a",
  "node --experimental-loader x --test a", "node --conditions dev --test a", "node -e 'x' --test", "node -p x --test", "node -- --test", "node a.js --test", "node - --test", "node --eval x --test", "node --print x --test",
  "node --no-warnings --test", "node --input-type=module --test", "/usr/bin/node --test", "./node_modules/.bin/vitest", "C:\\tools\\node.exe --test", "node.exe --test", "node.cmd --test", "npm.cmd test", "/usr/local/bin/npm test",
  "npm test -- --watch", "npm run test:unit", "npm run testing", "npm run tests", "npm run lint:fix", "npm run build:prod", "npm run builder", "npm install", "npm i", "npm in", "npm add x", "npm update", "npm uninstall x",
  "yarn", "yarn install", "pnpm i", "pnpm add -D x", "bun install", "bun run build", "bun run test", "npm run-script  test", "npm  test", "npm\ttest", "npm\u00a0test", "cargo   test", "cargo build --release",
  "cargo release", "cargo package", "cargo compile", "go compile", "pip install", "pip3 add", "pip check", "python -m pip install -r r.txt", "python -m  pytest", "python -m pytestx", "python -m pytest-x",
  "x".repeat(40000) + " && npm test", "echo " + "y".repeat(32760) + " && npm test", "echo " + "y".repeat(32770) + " && npm test", "a=1 b=2 c=3 npm test", "A_B=1 npm test", "1=2 npm test", "FOO= npm test", "FOO='a b' npm test",
  "npm test || npm ci", "npm ci && npm test", "echo a; echo b\nnpm run build", "( npm test )", "sudo npm test", "time npm test", "bash -c 'npm test'", "sh -c 'cargo build'", "if true; then npm test; fi", "! npm test",
];
golden.classify = commands.map((command) => ({ command, answer: classify(command) }));
const argvs = [["node", "--test"], ["node", "--test", "--test-concurrency=3"], ["npm", "test"], ["cargo", "build"], ["/usr/bin/make"], ["ls"], ["node", "a.js"], ["python3", "-m", "pytest"], ["npm", "run", "build"], ["pnpm", "ci"], [""], ["tsc"], ["C:\\x\\yarn.cmd", "test"], ["./pytest"], ["npm", "ci --foo"], ["go", "test"]];
golden.classifyArgv = argvs.map((command) => ({ command, answer: run(() => classify(command)) }));
golden.classifyArgv.push({ command: [], answer: { error: "an empty vector is refused by the JavaScript (a TypeError); the Rust says unknown" } });

const argLists = [
  ["--import", "tsx", "--test", "x"], ["--test", "--test-concurrency=1"], ["--test", "--test-concurrency", "7"], ["file.js", "--test"], ["--test", "a"], ["--test", "--test-concurrency=7"], ["--test", "--test-concurrency=2"],
  ["--test", "--test-concurrency", "2"], ["--test", "--test-concurrency"], ["--test", "--test-concurrency", "x"], ["--test", "--test-concurrency=x"], ["--test", "--test-concurrency="], ["--test", "--test-concurrency=3", "--test-concurrency=9"],
  ["--test", "--", "--test-concurrency=9"], ["--test", "a", "--test-concurrency=9"], ["--test-isolation=none", "--test"], ["--test", "--test-isolation=none"], ["--test", "--test-isolation=process"], [], ["--test-concurrency=5", "--test"],
  ["--test-concurrency", "5", "--test"], ["--import", "--test", "x"], ["-r", "--test"], ["--require", "a", "--test", "b"], ["-e", "--test"], ["--test", "--test-concurrency", "7", "--test-concurrency=8"], ["--test", "--test-concurrency=0"],
  ["--test", "--test-concurrency=2.5"], ["--test", "--test-concurrency=1e2"], ["--test", "--test-concurrency=0x10"], ["--test", "--test-concurrency= 9"],
];
golden.budget = [];
for (const args of argLists) for (const workers of [1, 2, 3, 8, 0, Number.NaN, 1.5]) {
  const out = budget(args, workers);
  golden.budget.push({ args, workers: Number.isNaN(workers) ? "NaN" : workers, answer: out === args ? null : out, explicit: classify(["node", ...args]).requested ?? null });
}
const baseEnvs = [
  {}, { PATH: "/usr/bin" }, { CARGO_BUILD_JOBS: "9" }, { CARGO_BUILD_JOBS: "1" }, { CARGO_BUILD_JOBS: "" }, { CARGO_BUILD_JOBS: "abc" }, { GOMAXPROCS: "0" }, { MAKEFLAGS: "-j9" }, { MAKEFLAGS: "" },
  { OMP_NUM_THREADS: "8", MKL_NUM_THREADS: "" }, { BOTKINS_WORKERS: "5" }, { BOTKINS_WORKERS: "2", RAYON_NUM_THREADS: "2" }, { npm_config_jobs: "10", UV_CONCURRENT_BUILDS: "3" }, { CMAKE_BUILD_PARALLEL_LEVEL: " 4 " },
  { RAYON_NUM_THREADS: "1.5" }, { RAYON_NUM_THREADS: "0x10" }, { OPENBLAS_NUM_THREADS: "4", PATH: "/x" },
];
golden.environment = [];
for (const base of baseEnvs) for (const workers of [0, 1, 2, 7, 8]) golden.environment.push({ base, workers, answer: environment(base, workers) });
const progress = "file:///x/compute/file-progress.mjs";
golden.nodeArgs = [];
for (const args of [["--test", "a"], ["a.js"], ["--test", "--test-concurrency=9", "a"], ["--import", "x", "--test"], ["--test", "--test-isolation=none"]]) {
  for (const env of [{ BOTKINS_WORKERS: "2" }, { BOTKINS_WORKERS: "2", BOTKINS_PROGRESS_DIR: "/p" }, { BOTKINS_WORKERS: "1", BOTKINS_PROGRESS_DIR: "" }, { BOTKINS_WORKERS: "0" }, {}, { BOTKINS_WORKERS: "x" }, { BOTKINS_WORKERS: "3", CARGO_BUILD_JOBS: "8" }]) {
    const before = { ...env };
    const out = nodeArgs([...args], env);
    golden.nodeArgs.push({ args, env: before, out: out.map((arg) => (arg.endsWith("file-progress.mjs") ? progress : arg)), after: env });
  }
}

// --- host.mjs pure parts ---
const idle = { cores: 8, runnable: 1, pressure: 0, lag: 0 };
const samples = [
  idle, { ...idle, runnable: 40 }, { ...idle, pressure: 95 }, { ...idle, lag: 400 }, { ...idle, cores: 1, pressure: 95 }, { cores: 1 }, { cores: 2 }, { cores: 4, load1: 8 }, { cores: 4, load1: 2, runnable: null },
  { cores: 4, runnable: 0, load1: 9 }, { cores: 16, pressure: null, runnable: null, load1: null }, { cores: 8, pressure: 35 }, { cores: 8, lag: 60 }, { cores: 8, lag: 59 }, { cores: 3, runnable: 3.5 },
  { cores: 64, runnable: 3, pressure: 70, lag: 10 }, { cores: 2, runnable: 100 }, { cores: 1, load1: 100 },
];
golden.capacity = samples.map((sample) => ({ sample, answer: capacity(sample) }));
golden.key = [["a"], ["one"], [""], [null], [undefined], [0], [1], ["x".repeat(100)], ["é😀"], [true], [false]].map(([value]) => ({ value: value === undefined ? "@@undefined" : value, answer: key(value) }));
const row = (owner, created, interactive = false, extra = {}) => ({ id: owner + created, owner, created, interactive, state: "queued", kind: "test", ...extra });
const queues = [
  { rows: [row("a", 10), row("b", 11), row("a", 12, true)], now: 15, last: "a" },
  { rows: [row("a", 10), row("b", 11), row("a", 12, true)], now: 15, last: undefined },
  { rows: [row("a", 10), row("b", 11), row("a", 12, true), row("c", 50000, true)], now: 50001, last: "a" },
  { rows: [row("a", 10), row("b", 11)], now: 40000, last: "b" },
  { rows: [row("a", 10, false, { cancel: true }), row("b", 11)], now: 12, last: "b" },
  { rows: [row("a", 10, false, { kind: "unknown" }), row("b", 11, false, { kind: "build" })], now: 12, last: "b" },
  { rows: [row("a", 10, false, { state: "running" })], now: 12, last: "b" },
  { rows: [], now: 12, last: "b" },
  { rows: [row("a", 10, true), row("b", 10, true)], now: 12, last: "a" },
  { rows: [row("a", 10, true), row("b", 10, false)], now: 12, last: "b" },
  { rows: [row("a", 10, false), row("b", 10, true)], now: 12, last: "b" },
  { rows: [row("a", 10, false), row("a", 9, false), row("a", 11, true)], now: 12, last: "a" },
  { rows: [row("a", 10), row("b", 10)], now: 30010, last: "a" },
  { rows: [row("a", 10), row("b", 10)], now: 30009, last: "a" },
];
golden.select = queues.map(({ rows, now, last }) => ({ rows, now, last: last ?? null, answer: select(rows, now, last)?.id ?? null }));

// --- system.mjs pure parts ---
const quotaSets = [[], ["max 100000"], ["250000 100000"], ["max 100000", "250000 100000"], ["20000 100000"], ["", "max"], ["100000 0"], ["-1 100000"], ["50000 100000", "max 100000", "800000 100000"], ["x y"], ["400000 100000", "300000 100000"], ["150000 100000"], ["1 1"]];
golden.effective = [];
for (const quotas of quotaSets) for (const affinity of [1, 2, 4, 8, 64]) golden.effective.push({ affinity, quotas, answer: effective(affinity, quotas) });
golden.isolation = [];
for (const linux of [true, false]) for (const v2 of [true, false]) for (const writable of [true, false]) golden.isolation.push({ linux, v2, writable, answer: isolation({ linux, v2, writable }) });
const stats = [
  "75 (private ) name) R 5 45 45 0 0 0 0 0 0 0 50 25 0 0 0 0 1 0 888 512 12", "75 (private ) name) Z 5 45 45 0 0 0 0 0 0 0 50 25 0 0 0 0 1 0 888 512 12", "75 (x) X 5 45 45 0 0 0 0 0 0 0 50 25 0 0 0 0 1 0 888 512 12",
  "1 (init) S 0 1 1 0 -1 4194560 100 0 0 0 1 2 3 4 20 0 1 0 5 1000 20", "12 (a b) S 1 12 12 0 0 0 0 0 0 0 7 3 0 0 20 0 1 0 99 4096 7", "12 S 1 12 12 0 0 0 0 0 0 0 7 3 0 0 20 0 1 0 99 4096 7", "12 (x) S 1 12", "", ")", "(", "9 (a) R",
  "300 (node) S 299 299 299 0 -1 4194304 5000 0 0 0 1234 567 0 0 20 0 11 0 123456 1234567890 54321 18446744073709551615",
];
golden.linuxRecord = [];
for (const text of stats) for (const [boot, ticks, page] of [["boot", 100, 4096], ["b/1", 250, 16384]]) golden.linuxRecord.push({ stat: text, boot, ticks, page, answer: run(() => linuxRecord(text, boot, ticks, page)) });
golden.sameProcess = [
  [{ pid: 77, birth: "a" }, { pid: 77, birth: "b" }], [{ pid: 77 }, { pid: 77 }], [{ pid: 77, birth: "a" }, { pid: 77, birth: "a" }], [{ pid: 0, birth: "a" }, { pid: 0, birth: "a" }], [{ pid: -1, birth: "a" }, { pid: -1, birth: "a" }],
  [null, { pid: 1, birth: "a" }], [{ pid: 1, birth: "a" }, null], [{ pid: 1, birth: "" }, { pid: 1, birth: "" }], [{ pid: 1, birth: "a" }, { pid: 2, birth: "a" }],
].map(([a, b]) => ({ a, b, answer: sameProcess(a, b) }));
const proc = (pid, parent, birth = "b") => ({ pid, parent, birth });
golden.tree = [
  { rows: [proc(1, 0), proc(2, 1), proc(3, 2), proc(4, 0), proc(5, 4)], leader: { pid: 1, birth: "b" }, prior: [] },
  { rows: [proc(1, 0), proc(2, 1), proc(3, 2), proc(4, 0), proc(5, 4)], leader: { pid: 1, birth: "b" }, prior: [proc(4, 0)] },
  { rows: [proc(1, 0), proc(2, 1), proc(3, 2), proc(4, 0), proc(5, 4)], leader: { pid: 1, birth: "x" }, prior: [] },
  { rows: [proc(1, 0), proc(2, 99), proc(3, 2)], leader: { pid: 1, birth: "b" }, prior: [{ pid: 2, birth: "b" }] },
  { rows: [], leader: { pid: 1, birth: "b" }, prior: [] },
  { rows: [proc(2, 1), proc(3, 2), proc(1, 3)], leader: { pid: 1, birth: "b" }, prior: [] },
].map((item) => ({ ...item, answer: tree(item.rows, item.leader, item.prior).map((p) => p.pid) }));

// --- the leases, run as a list of operations on real Computes in one folder ---
// A sample has the shape that `load()` gives: a measure that can't be read is null.
const cores = (n, extra = {}) => ({ cores: n, pressure: 0, runnable: 1, load1: null, ...extra });
const test = (bot, extra = {}) => ({ bot, run: bot, kind: "test", ...extra });
const scenarios = {
  share: [
    { op: "open", name: "a", sample: cores(8) }, { op: "open", name: "b", sample: cores(8) },
    { op: "acquire", name: "a", as: "x", request: test("one", { cwd: "/w/one", prompt: "private words", chat: "c1", project: "p1", tool: "t1", interactive: true }) },
    { op: "acquire", name: "b", as: "y", request: test("two", { cwd: "/w/two" }) },
    { op: "view", name: "a" }, { op: "job", as: "x" },
    { op: "acquire", name: "a", as: "z", request: test("three"), wait: false }, { op: "until", name: "b", queued: 1 }, { op: "view", name: "b" },
    { op: "acquire", name: "a", as: "light", request: { kind: "unknown", bot: "l" } }, { op: "finish", as: "light" },
    { op: "finish", as: "x" }, { op: "result", as: "z" }, { op: "finish", as: "y" }, { op: "finish", as: "z" }, { op: "view", name: "a" },
  ],
  sizes: [
    { op: "open", name: "a", sample: cores(8) },
    { op: "acquire", name: "a", as: "r", request: test("r", { requested: 1 }) }, { op: "finish", as: "r" },
    { op: "acquire", name: "a", as: "e", request: test("e", { exclusive: true }) }, { op: "finish", as: "e" },
    { op: "acquire", name: "a", as: "f", request: test("f") }, { op: "acquire", name: "a", as: "g", request: test("g", { exclusive: true }), wait: false }, { op: "until", name: "a", queued: 1 },
    { op: "finish", as: "f" }, { op: "result", as: "g" }, { op: "finish", as: "g" },
    { op: "open", name: "tiny", sample: cores(1, { pressure: 95 }) },
    { op: "acquire", name: "tiny", as: "t", request: test("t") }, { op: "finish", as: "t" },
    { op: "open", name: "busy", sample: cores(8) }, { op: "pressure", name: "busy", busy: true }, { op: "acquire", name: "busy", as: "u", request: test("u") }, { op: "view", name: "busy" }, { op: "finish", as: "u" },
    { op: "pressure", name: "busy", busy: false }, { op: "view", name: "busy" },
  ],
  order: [
    { op: "open", name: "a", sample: cores(2) },
    { op: "acquire", name: "a", as: "held", request: test("held") },
    { op: "acquire", name: "a", as: "q1", request: test("one"), wait: false }, { op: "until", name: "a", queued: 1 },
    { op: "acquire", name: "a", as: "q2", request: test("two", { interactive: true }), wait: false }, { op: "until", name: "a", queued: 2 },
    { op: "acquire", name: "a", as: "q3", request: test("held"), wait: false }, { op: "until", name: "a", queued: 3 },
    { op: "finish", as: "held" }, { op: "result", as: "q2" }, { op: "finish", as: "q2" }, { op: "result", as: "q1" }, { op: "finish", as: "q1" }, { op: "result", as: "q3" }, { op: "finish", as: "q3" },
    { op: "view", name: "a" },
  ],
  cancel: [
    { op: "open", name: "a", sample: cores(2) },
    { op: "acquire", name: "a", as: "held", request: test("h", { token: "session-1" }) },
    { op: "acquire", name: "a", as: "w", request: test("w", { token: "session-2" }), wait: false }, { op: "until", name: "a", queued: 1 },
    { op: "cancelRun", name: "a", run: "w" }, { op: "result", as: "w" },
    { op: "job", as: "held" }, { op: "cancelRun", name: "a", run: "h" }, { op: "job", as: "held" }, { op: "cancelled", as: "held" },
    { op: "finish", as: "held" }, { op: "acquire", name: "a", as: "again", request: test("w") },
    { op: "acquire", name: "a", as: "s", request: test("s", { token: "session-3" }) }, { op: "cancelSession", name: "a", token: "session-3" }, { op: "cancelled", as: "s" },
    { op: "acquire", name: "a", as: "late", request: test("late", { token: "session-3" }) },
    { op: "finish", as: "s" }, { op: "owns", name: "a", run: "s", tool: "t" },
    { op: "acquire", name: "a", as: "bg", request: test("bg", { background: true, tool: "svc" }) }, { op: "update", as: "bg", changes: { state: "detached" } }, { op: "cancelRun", name: "a", run: "bg" }, { op: "cancelled", as: "bg" },
    { op: "owns", name: "a", run: "bg", tool: "svc" }, { op: "owns", name: "a", run: "bg", tool: "other" }, { op: "owns", name: "a", run: "", tool: "svc" },
    { op: "view", name: "a" },
  ],
  claims: [
    { op: "open", name: "a", sample: cores(8) },
    { op: "note", name: "a", token: "tok", tool: "call-1", command: "npm test", background: false },
    { op: "note", name: "a", token: "tok", tool: "call-2", command: "npm test", background: true },
    { op: "note", name: "a", token: "tok", tool: "call-3", command: "make", background: false },
    { op: "note", name: "a", token: "other", tool: "call-4", command: "make", background: false },
    { op: "claim", name: "a", token: "tok", command: "npm test" }, { op: "claim", name: "a", token: "tok", command: "npm test" }, { op: "claim", name: "a", token: "tok", command: "npm test" },
    { op: "claim", name: "a", token: "tok", command: "make " }, { op: "claim", name: "a", token: "other", command: "make" }, { op: "claim", name: "a", token: "tok", command: "make" },
    { op: "note", name: "a", token: "tok", tool: "call-5" }, { op: "claim", name: "a", token: "tok", command: "undefined" },
    { op: "acquire", name: "a", as: "c", request: test("c", { claim: { tool: key("call-1"), background: true } }) }, { op: "job", as: "c" }, { op: "finish", as: "c" },
  ],
  recovery: [
    { op: "open", name: "a", sample: cores(1) },
    { op: "acquire", name: "a", as: "old", request: test("a") }, { op: "update", as: "old", changes: { supervisor: "@wrong" } },
    { op: "close", name: "a" }, { op: "open", name: "b", sample: cores(1) }, { op: "recover", name: "b" }, { op: "view", name: "b" },
    { op: "acquire", name: "b", as: "next", request: test("b") }, { op: "finish", as: "next" },
    { op: "acquire", name: "b", as: "bg", request: test("bg", { background: true }) }, { op: "update", as: "bg", changes: { supervisor: "@wrong", root: { pid: "@self", birth: "@birth" } } }, { op: "recover", name: "b" }, { op: "view", name: "b" },
    { op: "update", as: "bg", changes: { orphan: false, supervisor: "@wrong", root: { pid: 1, birth: "nothing" }, descendantsSeen: [], state: "running" } }, { op: "recover", name: "b" }, { op: "view", name: "b" },
    { op: "acquire", name: "b", as: "q", request: { kind: "unknown", bot: "q" } }, { op: "update", as: "q", changes: { state: "queued", supervisor: "@wrong" } }, { op: "recover", name: "b" },
    { op: "job", as: "q" },
  ],
  limits: [
    { op: "open", name: "a", sample: cores(8) },
    ...Array.from({ length: 70 }, (_, i) => [{ op: "acquire", name: "a", as: "j" + i, request: { kind: "unknown", bot: "b" + i } }, { op: "finish", as: "j" + i }]).flat(),
    { op: "count", name: "a" },
    ...Array.from({ length: 130 }, (_, i) => ({ op: "note", name: "a", token: "t", tool: "x" + i, command: "c", background: false })), { op: "calls", name: "a" },
    ...Array.from({ length: 130 }, (_, i) => ({ op: "cancelRun", name: "a", run: "r" + i })), { op: "stoppedCount", name: "a" },
  ],
};
golden.scenarios = {};
for (const [name, ops] of Object.entries(scenarios)) {
  if (process.env.ONLY && process.env.ONLY !== name) continue;
  if (process.env.TRACE) console.error('scenario', name);
  golden.scenarios[name] = { ops, steps: await play(ops) };
}

async function play(ops) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-compute-gen-"));
  const hosts = new Map();
  const leases = new Map();
  const pending = new Map();
  const ids = new Map();
  const id = (value) => (value == null ? value : ids.get(value) ?? (ids.set(value, "#" + (ids.size + 1)), ids.get(value)));
  const clean = (job) => {
    const { created, started, ended, heartbeat, elapsed, supervisor, host, root, ...rest } = job;
    return { ...rest, ...(root && { root: "<process>" }), id: id(job.id), ...(job.host && { host: "<host>" }), ...(supervisor !== undefined && { supervisor: supervisor ? "<supervisor>" : null }), ...(created && { created: "<t>" }), ...(started && { started: "<t>" }), ...(ended && { ended: "<t>" }), ...(heartbeat && { heartbeat: "<t>" }), ...(elapsed !== undefined && { elapsed: "<t>" }) };
  };
  const cleanView = (view) => ({ ...view, jobs: view.jobs.map(clean) });
  const out = [];
  const queued = (host) => host.view().jobs.filter((j) => j.state === "queued").length;
  try {
    for (const step of ops) {
      const host = hosts.get(step.name);
      switch (step.op) {
        case "open": hosts.set(step.name, new Compute(dir, { sample: () => step.sample })); out.push(null); break;
        case "close": host.close(); out.push(null); break;
        case "acquire": {
          const promise = host.acquire({ ...step.request });
          if (step.wait === false) { pending.set(step.as, promise.then((lease) => (leases.set(step.as, lease), lease), (e) => { throw e; })); pending.get(step.as).catch(() => {}); out.push(null); break; }
          const lease = await promise.catch((e) => ({ error: e.message }));
          if (lease.error) { out.push({ error: lease.error }); break; }
          leases.set(step.as, lease);
          out.push({ workers: lease.workers, background: lease.background });
          break;
        }
        case "until": {
          for (let i = 0; i < 400 && queued(host) !== step.queued; i++) await delay(25);
          out.push(queued(host));
          break;
        }
        case "result": out.push(await pending.get(step.as).then((lease) => ({ workers: lease.workers }), (e) => ({ error: e.message }))); break;
        case "finish": leases.get(step.as).finish(step.uncertain); out.push(null); break;
        case "update": {
          const changes = JSON.parse(JSON.stringify(step.changes ?? {}));
          if (changes.supervisor === "@wrong") changes.supervisor = { pid: process.pid, birth: "wrong" };
          if (changes.root?.pid === "@self") changes.root = { pid: process.pid, birth: changes.root.birth === "@birth" ? (await (await import(join(desk, "system.mjs"))).identity()).birth : changes.root.birth };
          leases.get(step.as).update(changes);
          out.push(null);
          break;
        }
        case "job": out.push(clean([...hosts.values()].at(-1).read(leases.get(step.as).id))); break;
        case "cancelled": out.push(leases.get(step.as).cancelled()); break;
        case "view": out.push(cleanView(host.view())); break;
        case "recover": await host.recover(); out.push(null); break;
        case "cancelRun": host.cancelRun(step.run); out.push(null); break;
        case "cancelSession": host.cancelSession(step.token); out.push(null); break;
        case "owns": out.push(host.owns(step.run, step.tool)); break;
        case "pressure": host.pressure(step.busy); out.push(null); break;
        case "note": host.note(step.token, step.tool, step.command, step.background); out.push(null); break;
        case "claim": { const row = host.claim(step.token, step.command); out.push(row ? { tool: row.tool, background: row.background } : null); break; }
        case "count": out.push(host.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n); break;
        case "calls": out.push(host.db.prepare("SELECT COUNT(*) AS n FROM calls").get().n); break;
        case "stoppedCount": out.push(host.db.prepare("SELECT COUNT(*) AS n FROM stopped").get().n); break;
        default: throw new Error("unknown op " + step.op);
      }
    }
  } finally {
    for (const host of hosts.values()) try { host.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

mkdirSync(join(here, "golden"), { recursive: true });
writeFileSync(join(here, "golden", "compute.json"), JSON.stringify(golden) + "\n");
console.log("wrote golden/compute.json", Object.entries(golden).map(([k, v]) => k + ":" + (Array.isArray(v) ? v.length : Object.keys(v).length)).join(" "));
