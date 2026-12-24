// Writes tests/golden/*.json from the real modules of the JavaScript host. Run it with Node 24:
//   node rust/crates/bk-control/tests/generate.mjs
// The Rust tests (tests/golden.rs) rebuild every input, run this crate over it and need the same
// answer. A grid of cases is kept as { count, hash, samples }: the hash is FNV-1a (64 bits) over the
// answers as compact JSON, one to a line, and the samples are the first few answers in full, so that a
// difference can be seen. Nothing here touches the network, the person's Botkins folder or a credential.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const terminal = join(here, "../../../../desktop/desktop/terminal");
const load = (file) => import(pathToFileURL(join(terminal, file)).href);
const out = (name, data) => {
  mkdirSync(join(here, "golden"), { recursive: true });
  writeFileSync(join(here, "golden", name + ".json"), JSON.stringify(data));
};
const same = (value) => JSON.parse(JSON.stringify(value));

/** FNV-1a over the UTF-8 bytes, 64 bits, as 16 hex digits. The Rust test has the same few lines. */
function fnv64(text) {
  const mask = (1n << 64n) - 1n;
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(text, "utf8")) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & mask;
  return hash.toString(16).padStart(16, "0");
}

/** The answers of a grid: how many, their hash, and the first few. `lines` are what the hash is over. */
function grid(answers, samples = 6) {
  const lines = answers.map((answer) => JSON.stringify(answer));
  return { count: lines.length, hash: fnv64(lines.join("\n")), samples: answers.slice(0, samples) };
}

// ── coverage.mjs: the lines that a change leaves in the log ───────────────────────────────────
// A fixture is a JSON value, or `{ k: "<kind>" }` for an object that has every property that
// coverage.mjs reads, filled one way, or `{ r: ["x", 81] }` for a repeated text.
const KINDS = {
  str: (p) => "v-" + p,
  num: () => 3,
  true: () => true,
  empty: () => "",
  nested: (p) => ({ id: "i-" + p, name: "n-" + p, title: "t-" + p, number: 4 }),
  arr: (p) => ["a-" + p, "b"],
  mixed: (p, i) => (i % 3 === 0 ? "s-" + p : i % 3 === 1 ? i : i % 2 === 0),
};
const build = (recipe, props) => {
  if (recipe !== null && typeof recipe === "object" && !Array.isArray(recipe)) {
    if ("k" in recipe) return Object.fromEntries(props.map((prop, index) => [prop, KINDS[recipe.k](prop, index)]));
    if ("r" in recipe) return recipe.r[0].repeat(recipe.r[1]);
  }
  return recipe;
};

async function coverage() {
  const { CHANGES } = await load("coverage.mjs");
  const { dispatcher } = await load("control.mjs");
  const source = readFileSync(join(terminal, "coverage.mjs"), "utf8").split("\n").slice(690, 1175).join("\n");
  const props = [...new Set([...source.matchAll(/\??\.([A-Za-z_]\w*)/g)].map((match) => match[1]))].sort();
  const kitchen = Object.keys(KINDS).map((k) => ({ k }));
  const poolRecipes = [null, "x", "a b", "", 5, true, {}, ...kitchen, ["x", "y"], { r: ["x", 81] }, "bad\u0007name", "tab\tin", "caf\u00e9", { r: ["\ud83d\ude00", 20] }, { r: ["x", 80] }];
  const valueRecipes = ["FAIL", null, "ok", 7, [], {}, ...kitchen, { number: 12 }, { number: 1.5 }, { enabled: true }, { enabled: false }, { name: "N" }, { id: "i1" }];
  const pool = poolRecipes.map((recipe) => same(build(recipe, props)));
  const values = valueRecipes.map((recipe) => same(build(recipe, props)));
  // Every call with no argument, with one, and with two of the pool.
  const argsList = [[]];
  for (let first = 0; first < pool.length; first++) argsList.push([first]);
  for (let first = 0; first < pool.length; first++) for (let second = 0; second < pool.length; second++) argsList.push([first, second]);
  const methods = {};
  for (const method of Object.keys(CHANGES)) {
    if (process.env.ONLY_METHODS && !process.env.ONLY_METHODS.split(",").includes(method)) continue;
    const lines = [];
    let current;
    const api = {
      [method]: async () => {
        if (current === "FAIL") throw new Error("failed");
        return current;
      },
    };
    const run = dispatcher(api, { log: (line) => lines.push(line) });
    let text = "";
    let throws = 0;
    const throwingValues = new Set();
    const samples = [];
    const seen = new Set();
    for (let a = 0; a < argsList.length; a++) {
      for (let v = 0; v < values.length; v++) {
        current = values[v];
        lines.length = 0;
        try {
          await run(method, structuredClone(argsList[a].map((index) => pool[index])), {}).catch((error) => {
            if (!(error instanceof Error) || error.message !== "failed") throw error;
          });
        } catch {
          // `said` throws for an argument that has the wrong shape (`args[0].name` of null): the JavaScript host answers an error then.
          throws++;
          throwingValues.add(v);
          continue;
        }
        const line = lines[0] ?? "-";
        text += a + ":" + v + ":" + line + "\n";
        if (line !== "-" && !seen.has(line) && samples.length < 4) {
          seen.add(line);
          samples.push([a, v, line]);
        }
      }
    }
    methods[method] = { hash: fnv64(text), throws, throwingValues: [...throwingValues], samples };
  }
  out("coverage", { props, pool: poolRecipes, values: valueRecipes, methods });
}

async function keys() {
  const { CHANGES, READS, LOGS_ITSELF, MORE_READS } = await load("coverage.mjs");
  out("coverage-keys", { changes: Object.keys(CHANGES), reads: [...READS, ...Object.values(MORE_READS).flat()].sort(), logsItself: [...LOGS_ITSELF] });
}

// ── config.mjs ────────────────────────────────────────────────────────────────────────────────
async function config() {
  const c = await load("config.mjs");
  const keys = Object.keys(c.SETTINGS);
  const probeRecipes = [true, false, 0, 1, 5, 99, 100, 65535, 65536, -1, 1.5, "x", "", "server.example.com", "a b", "host:80", "https://relay.example.com", "http://relay.example.com", "claude", "Bad_Id", "line\nbreak", "file", "systemd", "debug", "warn", null, {}, [], ["a"], ["a", "b b"], ["server.example.com"], ["claude", "codex"], { r: ["x", 61] }, { r: ["x", 1025] }];
  const probes = probeRecipes.map((recipe) => same(build(recipe, [])));
  const tryIt = (work) => {
    try {
      return { ok: work() ?? null };
    } catch (error) {
      return { error: error.message };
    }
  };
  const nest = (key, value) => {
    const object = {};
    let at = object;
    const steps = key.split(".");
    for (const step of steps.slice(0, -1)) at = at[step] = {};
    at[steps.at(-1)] = value;
    return object;
  };
  const inputs = [{}, null, [], "text", 5, c.defaults(), { name: "Studio", link: { port: 5000 } }, { link: { enabled: false }, relay: {} }, { unknown: 1 }, { link: { nothing: 1 } }, { link: 5 }, { relay: { enabled: true, url: "https://relay.example.org" } }];
  for (const key of keys) for (const value of probes) inputs.push(nest(key, value));
  const validate = inputs.map((input) => {
    const { config: result, problems } = c.validate(input);
    return { problems, config: result };
  });
  const raws = ["true", "on", "YES", "1", "0", "off", "No", "false", "12", "-5", "1.5", "[1,2]", "[\"a\",\"b\"]", "a, b ,c", "", "  ", "null", "none", "NONE", " x ", "https://relay.example.com", true, false, 5, null, ["a"], { a: 1 }];
  const parse = [];
  for (const key of ["nothing", ...keys]) for (const raw of raws) parse.push(tryIt(() => c.parseValue(key, raw)));
  // A value that is not JSON: its message is the JavaScript engine's own, so it is kept apart.
  const badJson = ["[", "[1,", "[bad", "[1 2]"].map((raw) => ({ raw, ...tryIt(() => c.parseValue("providers.only", raw)) }));
  const withSetting = [];
  for (const key of ["nothing", ...keys]) for (const value of probes) withSetting.push(tryIt(() => c.withSetting(c.defaults(), key, value)));
  const configs = [c.defaults(), c.validate({ name: "A" }).config, c.validate({ link: { port: 1 }, logs: { level: "debug" } }).config, c.validate({ providers: { only: ["claude"] } }).config];
  const changed = [];
  for (const a of configs) for (const b of configs) changed.push(c.changed(a, b));
  const describe = keys.map((key) => ({ key, default: c.SETTINGS[key].default, about: c.SETTINGS[key].about, restart: c.SETTINGS[key].restart === true }));
  const read = ["name", "link.port", "link", "relay.url", "nothing", "a.b.c"].map((key) => c.read(c.defaults(), key) ?? null);
  out("config", { validate: grid(validate), parse: grid(parse), badJson, withSetting: grid(withSetting), changed: grid(changed), describe, read });
}

// ── logs.mjs: what is hidden ───────────────────────────────────────────────────────────────────
async function logs() {
  const { scrub } = await load("logs.mjs");
  const lines = [
    "plain line with nothing to hide", "", "botkins://pair?v=1&s=abc&k=KEYKEYKEY&c=23456789ABCD", "see BOTKINS://x and more", "Authorization: Bearer abcdef0123456789", "authorization=Basic dXNlcjpwYXNz", "Authorization: abc",
    "bearer abcdefgh12345678 trailing", "Bearer short", "token=abcd1234", "\"api_key\": \"sk-test-1234\"", "{\"password\":\"hunter22\"}", "(secret: abcdefghij)", "?access-key=AKIAABCDEFGHIJKLMNOP&x=1", "cookie=a1b2c3d4; other=1",
    "session_id=abcd", "token=abc", "mytoken=abcdef", "x.token.y = 12345", "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWX tail", "sk-short", "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ", "github_pat_ABCDEFGHIJKLMNOPQRSTUVWX", "xoxb-1234567890-abcdefghij", "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ0123456",
    "AKIAABCDEFGHIJKLMNOP", "AKIAABCDEFGHIJKLMNOPQ", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r", "https://user:pa55word@example.com/path", "postgres://admin:s3cret@db:5432/x", "https://example.com/no/secret@here", "bk1.ABCDEFGHIJKLMNOPQRSTUVWXYZ0123==",
    "two: sk-aaaaaaaaaaaaaaaaaaaa and token=zzzzzzzz", "PASSWORD: \"Sup3rSecret\"", "private_key = abcdefgh", "unicode caf\u00e9 token=caf\u00e9caf\u00e9", "\u0661\u0662\u0663 password=\u0661\u0662\u0663\u0664\u0665", "tokens=abcdefgh", "TOKEN=ABCDEFGH", "a\tpassword=abcd\nnext line token=wxyz1234",
  ];
  out("scrub", lines.map((line) => ({ line, scrubbed: scrub(line) })));
}

// ── identity.mjs and link/methods.mjs ──────────────────────────────────────────────────────────
async function identity() {
  const i = await load("identity.mjs");
  const { agentFrom } = await import(pathToFileURL(join(terminal, "../link/methods.mjs")).href);
  const tryIt = (work) => {
    try {
      return { ok: work() ?? null };
    } catch (error) {
      return { error: error.message, code: error.code };
    }
  };
  // `undefined` is the one fixture that JSON has no word for: it is the string "\u0000undefined".
  const UNDEFINED = "\u0000undefined";
  const unwrap = (value) => (value === UNDEFINED ? undefined : value);
  const valueRecipes = [UNDEFINED, null, "", "  ", "Scout", "  padded  ", 5, true, {}, ["a"], "a[b", "a<b", "a>b", "a]b", { r: ["x", 60] }, { r: ["x", 61] }, { r: ["y", 80] }, { r: ["y", 81] }, { r: ["z", 240] }, { r: ["z", 241] }, "\u0007bell", "tab\there", "right\u202eleft", "zero\u200bwidth", "caf\u00e9", "\ud83d\ude00", { r: ["\ud83d\ude00", 8] }, { r: ["\ud83d\ude00", 9] }, "line\nbreak", "\u00a0", "a\u2028b"];
  const values = valueRecipes.map((recipe) => build(recipe, []));
  const fields = [];
  for (const field of ["name", "role", "about", "source", "emoji", "hostName", "other"]) for (const value of values) fields.push(tryIt(() => i.identityField(field, unwrap(value))));
  const agentId = "agent_0123456789abcdef0123456789abcdef";
  const identities = [null, {}, { agentId }, { agentId, name: "Scout" }, { agentId: "agent_x", name: "Scout" }, { agentId, name: "Scout", role: "R", about: "A", source: "S", emoji: "E" }, { agentId, name: "Scout", role: "", about: null }];
  const hosts = [UNDEFINED, null, "", "Mac Studio", "bad[host", { r: ["h", 61] }, " spaced "].map((recipe) => build(recipe, []));
  const from = [];
  for (const known of identities) for (const host of hosts) from.push(i.externalAgentFrom(known, unwrap(host)) ?? null);
  const state = { bots: [{ id: "bot_1" }], team: { members: [{ id: "mem_1" }], people: [{ id: "per_1" }] } };
  const raws = [
    null, [], "x", {}, { kind: "agent" }, { kind: "agent", agentId }, { kind: "agent", agentId, name: "Scout" }, { kind: "agent", agentId, name: "Scout", via: "external" },
    { kind: "agent", agentId, name: "Scout", role: "R", about: "A", source: "S", emoji: "E", hostName: "H", via: "external" }, { kind: "agent", agentId, name: "Scout", extra: 1 },
    { kind: "agent", agentId: "bot_1", name: "Scout" }, { kind: "agent", agentId: "agent_00000000000000000000000000000000", name: "Scout" }, { kind: "agent", agentId, name: "  Scout  ", role: "  " },
    { kind: "agent", agentId, name: "S".repeat(61) }, { kind: "agent", agentId, name: "Scout", role: 5 }, { kind: "agent", agentId, name: "Sc[out" }, { kind: "agent", agentId, name: "Scout", about: null }, { kind: "bot", agentId, name: "Scout" },
  ];
  const taken = [state, { bots: [], team: {} }, { bots: [{ id: agentId }] }, { team: { members: [{ id: agentId }] } }, { team: { people: [{ id: agentId }] } }, null];
  const agent = [];
  for (const raw of raws) for (const around of taken) agent.push(agentFrom(raw, around ?? undefined) ?? null);
  out("identity", { fields: grid(fields, 10), from: grid(from, 4), agent: grid(agent, 4) });
}

// ── paths.mjs and the pairing code's QR ────────────────────────────────────────────────────────
async function paths() {
  const p = await load("paths.mjs");
  const cases = [];
  for (const platform of ["linux", "darwin"]) for (const root of [null, "/srv/botkins", "/a/../b", "/a//b/"]) for (const socket of [null, "/tmp/x.sock", "/tmp/../s.sock"]) for (const env of [{}, { BOTKINS_DATA_DIR: "/env/dir" }, { BOTKINS_SOCKET: "/env/s.sock" }, { XDG_DATA_HOME: "/xdg" }, { BOTKINS_DATA_DIR: "", BOTKINS_SOCKET: "" }]) for (const uid of [0, 1000]) for (const record of [null, { dataDir: "/opt/botkins-data" }]) for (const owns of [false, true]) for (const exists of [false, true]) {
    cases.push(p.terminalPaths({ root: root ?? undefined, socket: socket ?? undefined, env, platform, home: "/home/ada", uid, owns: () => owns, record: () => record, exists: () => exists }));
  }
  out("paths", grid(cases));
}

async function qr() {
  const { qrText } = await import(pathToFileURL(join(terminal, "../link/qr.mjs")).href);
  const urls = ["botkins://pair?v=1&s=test&k=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&c=23456789ABCD&h=127.0.0.1%3A1&n=Test", "https://relay.example.com/p/ABCD", "a"];
  out("qr", urls.map((url) => ({ url, text: qrText(url) })));
}

async function jsonErrors() {
  const cases = ["", " ", "[", "[1", "[1,", "[1,]", "[,", "{", "{ ", "{\"a\"", "{\"a\":", "{\"a\":1", "{\"a\":1,", "{\"a\":1,}", "{a:1}", "{\"a\" 1}", "{1:1}", "[1 2]", "[1;2]", "tru", "trux", "nul", "nulx", "falsy", "undefined", "NaN", "Infinity", "-", "-a", "1.", "1.a", "1e", "1e+", "1ea", "01", "00", "-01", "\"abc", "\"a\nb\"", "\"a\\qb\"", "\"a\\u12\"", "\"a\\u12G4\"", "\"\\", "[1] x", "{} {}", "1 2", "\"a\" \"b\"", "x", "xyz abc def ghi jkl mno pqr", "[1, 2, 3, bad, 5, 6, 7, 8, 9, 10]", "{\"method\":\"a\",\"args\":[1,2,3,}", "abcdefghijklmnopqrstuvwxyz", "[1,2,3,4,5,6,7,8,9,10,11,12,x]", "\u00e9", "[\"\u00e9\" x]", "\ud83d\ude00", "[\ud83d\ude00 1]", "{\"a\":\ud83d\ude00}", "\n\n  [1,\n 2 x]", "{\"a\":1 \"b\":2}", "[tru]", "[nul,1]", "{\"a\":tr}", "}", "]", ",", ":", "[}", "{]", "[1}", "{\"a\":1]", "\"\u0001\"", "+1", ".5", "0x10", "1_000", "[\"a\",]", "{\"a\":[1,2,}", "{\"a\":{\"b\":}}", "{\"a\":\"b\" \"c\":1}", "\"a\":1", "[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20", "{\"aaaaaaaaaaaaaaaaaaaaaaaa\": \"bbbbbbbbbbbbbbbbbbbbbbbbbbbbb\" x}", "\t\r\n [", "[1,\r\n2 3]"];
  out("json-errors", cases.map((text) => { try { JSON.parse(text); return { text, message: null }; } catch (error) { return { text, message: error.message.toWellFormed() }; } }));  // a half of a pair cannot be kept in a JSON file; Rust shows it as U+FFFD too
}

// ── control-spaces.mjs and control-projects.mjs: how spaces, panels, cards and tasks are shown ────
// The real calls, over one made-up workspace whose space, pipeline and task rules are the app's own
// classes. The Rust test fills a workspace with the same records and needs the same answers, with
// their fields in the same order.
async function views() {
  const host = join(terminal, "..");
  const [{ spacesApi }, { projectsApi }, { Spaces }, { Tasks }, { Pipelines }] = await Promise.all(
    ["terminal/control-spaces.mjs", "terminal/control-projects.mjs", "spaces.mjs", "tasks.mjs", "pipelines.mjs"].map((file) => import(pathToFileURL(join(host, file)).href)),
  );
  const actor = (kind, id) => ({ kind, id });
  const state = {
    bots: [{ id: "b_ada", name: "Ada" }, { id: "b_bo", name: "Bo" }],
    chats: [],
    projects: [{ id: "pr_1", name: "Alpha", todos: [], folders: [] }],
    workflows: [{ id: "pl_1", name: "Line", mode: "pipeline", stages: [{ id: "s1", name: "Write", bot: "b_ada" }, { id: "s2", name: "Check", bot: "b_bo" }] }],
    tasks: [
      { id: "t_big", kind: "epic", title: "Big", status: "working", priority: "normal", createdBy: "person", createdAt: 1000, updatedAt: 2000 },
      {
        id: "t_a", title: "Draft", body: "Words", parentId: "t_big", botId: "b_ada", assignee: actor("bot", "b_ada"), status: "review", priority: "high", createdBy: "b_bo", review: "person",
        orchestrator: actor("person", "m_sam"), reviewers: [actor("person", "m_sam"), actor("bot", "b_bo")], reviewRule: "all", reviewDecisions: { "person:m_sam": { decision: "approved", at: 5000 } },
        targetDate: "2027-01-31", projectId: "pr_1", dependsOn: ["t_b", "t_gone", "t_c"], problem: "Slow", attachments: [{ name: "a.txt" }], result: "Done in part", chatId: "c_1", orchestrationChatId: "c_2",
        reviewChatId: "c_3", updates: [{ id: "u1", text: "more", at: 6000 }], seenUpdateId: "u1", history: [{ at: 3000, by: "person", to: "review" }], createdAt: 1100, updatedAt: 2100,
      },
      {
        id: "t_b", title: "Ship", parentId: "t_big", status: "done", priority: "low", createdBy: "person", projectId: "pr_1", pipelineId: "pl_1", stageId: "s2", gate: { kind: "review", reason: "look", waitingOn: [actor("person", "owner"), actor("bot", "b_ada")] },
        stageHistory: [{ stageId: "s1", enteredAt: 1000000, exitedAt: 2000000, by: "b_ada" }, { stageId: "s2", enteredAt: 2000000 }], verifier: actor("bot", "b_bo"), shipBypassRules: true, branch: "feat/x", threadChatId: "c_4",
        prUrl: "https://example.com/pr/1", mergeCommit: "abc", mergedSha: "def", createdAt: 1200, updatedAt: 2200,
      },
      { id: "t_c", title: "Old", status: "blocked", priority: "urgent", createdBy: "b_gone", botId: "b_gone", orchestratorBotId: "b_bo", reviewerBotId: "b_gone", shipBypassRules: false, createdAt: 1300, updatedAt: 2300 },
      { id: "t_d", title: "Away", status: "archived", priority: "normal", createdBy: "person", parentId: "t_big", pipelineId: "pl_gone", stageId: "s9", gate: { kind: "ask", waitingOn: [] }, createdAt: 1400, updatedAt: 2400 },
    ],
    spaces: [
      { id: "s_today", name: "Today", builtin: "today", rev: 3, createdAt: 1000, updatedAt: 2000 },
      { id: "s_sam", name: "Sam's", createdBy: "m_sam", projectId: "pr_1", createdAt: 1000 },
    ],
    panels: [
      {
        id: "p_news", key: "news", title: "News", spaceId: "s_today", botId: "b_ada", size: "small", projectId: "pr_1", revision: 4, updatedAt: 9000, state: { a: 1 }, stateRev: 2,
        blocks: [{ type: "html", html: "<p>x</p>" }, { type: "text", text: "y" }], notes: [{ id: "pn_one", name: "Sam", text: "keep", at: 100 }, { id: "pn_two", name: "Owner", text: "go", at: 200 }],
        last: { name: "Sam", label: "moved", at: 300 }, asks: [{ id: "ask_1" }], chatId: "c_1", refreshChatId: "c_2", routine: { cron: "*/5 * * * *", timezone: "UTC", enabled: true, nextAt: 400000, prompt: "Look", setBy: "m_sam" },
      },
      { id: "p_bare", key: "bare", title: "Bare", spaceId: "s_sam", botId: "b_gone", createdBy: "m_sam", hidden: true, routine: { cron: "0 9 * * 1-5", timezone: "UTC", enabled: false, nextAt: 400000, prompt: "Again" } },
    ],
    board: [
      { id: "c_feed", kind: "feed", title: "A story", body: "Text", links: [{ url: "https://example.com" }], status: "open", read: 1, botId: "b_ada", source: "routine", spaceId: "s_today", snoozedUntil: 4102444800000, deadlineAt: 5000, expiresAt: 6000, linkedRoutineIds: [], progressCount: 0, createdAt: 1, updatedAt: 2 },
      { id: "c_goal", kind: "goal", title: "Fit", category: "health", status: "done", answer: "yes", rating: "up", reason: "Already knew", retiredAt: 7000, retiredReason: "old", provenance: { from: "idea" }, parentGoalId: "c_feed", linkedRoutineIds: ["r1"], lastProgressAt: 8000, subgoalCount: 2, latestBrief: "Going well", botId: "b_bo", spaceId: "s_sam", createdAt: 3 },
    ],
  };
  const team = { members: [{ id: "m_sam", name: "Sam" }] };
  const workspace = { state, active: new Set(), teamOf: () => team, bot: (id) => state.bots.find((entry) => entry.id === id) };
  const of = (Class) => Object.assign(Object.create(Class.prototype), { ws: workspace });
  Object.assign(workspace, { spaces: of(Spaces), tasks: of(Tasks), pipelines: of(Pipelines) });
  const bot = (ref) => state.bots.find((entry) => entry.id === ref || entry.name === ref);
  const api = { ...projectsApi({ workspace, handlers: {}, bot, sentFrom: () => null }), ...spacesApi({ workspace, handlers: {}, bot }) };
  const calls = [
    ["space.list"], ["panel.list"], ["panel.list", { space: "Today" }], ["panel.list", { bot: "Bo" }], ["panel.get", "News"], ["panel.get", "bare"], ["card.list"], ["card.list", { kind: "goal", status: "done" }], ["card.get", "A story"],
    ["tasks.list"], ["tasks.list", { status: "done" }], ["tasks.list", { assignee: "Ada" }], ["tasks.list", { kind: "epic" }], ["tasks.list", { project: "Alpha" }], ["tasks.list", { parent: "Big" }], ["tasks.list", { bot: "Ada" }],
    ["tasks.get", "Draft"], ["tasks.get", "Ship"], ["tasks.get", "Old"], ["tasks.get", "Away"], ["tasks.inbox"], ["tasks.inbox", { person: "Sam" }], ["tasks.inbox", { project: "Alpha" }], ["tasks.filters"],
    ["tasks.filterApply", "Assigned to me"], ["tasks.filterApply", "Waiting on review"], ["tasks.filterApply", "Unassigned"], ["tasks.filterApply", "High and urgent"], ["tasks.filterApply", "No such"],
  ];
  const answers = [];
  for (const [method, ...args] of calls) {
    let answer;
    try {
      answer = { value: same(await api[method](args)) };
    } catch (error) {
      answer = { error: error.message };
    }
    answers.push({ method, args, ...answer });
  }
  out("views", { state: same(state), team, answers });
}

// `node generate.mjs config qr` writes only those parts; with nothing named it writes them all.
const sections = { coverage, keys, config, jsonErrors, logs, identity, paths, qr, views };
const only = process.argv.slice(2);
for (const [name, write] of Object.entries(sections)) if (!only.length || only.includes(name)) await write();
