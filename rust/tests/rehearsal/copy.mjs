// The copy a rehearsal runs on: the database by SQLite's own backup, the few folders the workspace
// reads, and nothing that lets it reach outside. Keys, sign-ins, pairings and provider folders are
// not copied at all. Routines, workflows, triggers, channels, outside tool servers, queued messages
// and work that was under way are switched off in the copy before any host opens it.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

/** Every model choice of the copy points here: a stand-in on this computer (standins.mjs). */
export const STAND_IN = { provider: "openai-api", model: "botkins-test-model" };

/** What is copied from `data/`. Everything else stays behind. */
export const COPIED = [
  "memory",
  "wiki",
  "skills",
  ".agent-skills",
  ".agent-learned-skills",
  "frames",
  "chat-plans",
  "goals",
  "hill-climber",
  "generated-avatars",
  "a2ui-recipes",
  "personalities.json",
  "artifacts.json",
  "upkeep/state.json",
];

/** Never in a copy: saved keys, sign-ins and pairings. A copy that has one of these is refused. */
export const NEVER = [
  "vault.json",
  "vault.key",
  "host.key",
  "keystore.json",
  "host",
  "link",
  "remote-hosts.json",
  "guest-links.json",
  "profile.json",
  "agent-identity.json",
  "browser-profile",
  "copilot",
  "codex",
  "claude",
  "opencode",
  "pi",
  "omp",
  "harness",
  "keyed",
  "people",
  "mcp-apps.json",
  "plugins.json",
  "external-principals.db",
  "external-inbox.db",
  "routine-state",
];

/** The data folder as it is named: the root that holds `data/`, or `data/` itself. */
export function dataRoot(given) {
  if (existsSync(join(given, "data", "workspace.db"))) return given;
  if (existsSync(join(given, "workspace.db"))) return dirname(given);
  throw new Error("No workspace.db under " + given + ". Name Botkins' data folder with --data.");
}

/** The engine programs the data folder already has, so that the copy downloads nothing. */
function engines(data) {
  for (const which of ["next", "default"]) {
    const bin = join(data, "botkins-harness", which, "bin");
    if (existsSync(bin)) return { which, versions: readdirSync(bin).filter((v) => existsSync(join(bin, v, "opencode"))) };
  }
  return { which: "default", versions: [] };
}

/** A file in a copied folder that may hold a key, a token or a sign-in: it stays behind. */
const SECRET = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.netrc|\.npmrc|\.git-credentials|\.git\/config|[^/]*\.(pem|key|p12|pfx))$/i;
const plain = (path) => !lstatSync(path).isSymbolicLink() && !SECRET.test(path);

export async function copyData(from, to, { log = () => {} } = {}) {
  const [live, data] = [join(dataRoot(from), "data"), join(to, "data")];
  mkdirSync(data, { recursive: true, mode: 0o700 });
  // SQLite's backup reads one moment of a database that is in use. All pages in one step: a step at
  // a time would start over at every write of a busy host.
  let started = Date.now();
  const source = new DatabaseSync(join(live, "workspace.db"), { readOnly: true });
  try {
    await backup(source, join(data, "workspace.db"), { rate: 2 ** 31 - 1 });
  } finally {
    source.close();
  }
  const backupMs = Date.now() - started;
  log("database backed up in " + backupMs + " ms");
  started = Date.now();
  for (const name of COPIED) {
    const at = join(live, name);
    if (!existsSync(at) || !plain(at)) continue;
    mkdirSync(dirname(join(data, name)), { recursive: true });
    cpSync(at, join(data, name), { recursive: true, filter: plain });
  }
  // Of a bot's own folder only its profile files: the rest is its work (checkouts, downloads).
  const files = join(live, "files");
  if (existsSync(files))
    for (const bot of readdirSync(files, { withFileTypes: true }).filter((one) => one.isDirectory())) {
      mkdirSync(join(data, "files", bot.name), { recursive: true });
      for (const file of readdirSync(join(files, bot.name), { withFileTypes: true }))
        if (file.isFile() && file.name.endsWith(".md")) cpSync(join(files, bot.name, file.name), join(data, "files", bot.name, file.name));
    }
  const engine = engines(live);
  for (const version of engine.versions) {
    const target = join(data, "botkins-harness", engine.which, "bin", version);
    mkdirSync(target, { recursive: true });
    cpSync(join(live, "botkins-harness", engine.which, "bin", version, "opencode"), join(target, "opencode"));
  }
  return { backupMs, filesMs: Date.now() - started, engines: engine.versions };
}

const parse = (text) => JSON.parse(text);

/** Switches off, in the copy, everything that would act by itself or reach outside. */
export function scrub(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
  const read = (key) => {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return row ? parse(row.value) : undefined;
  };
  const write = (key, value) => db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify(value), key);
  const drop = (key) => db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  const model = (was) => ({ ...STAND_IN, ...(was?.reasoningEffort && { reasoningEffort: was.reasoningEffort }) });

  const settings = read("settings") ?? {};
  for (const [key, value] of Object.entries(settings)) if (/(^m|M)odel$/.test(key) && value && typeof value === "object") settings[key] = model(value);
  delete settings.decisionModel;
  delete settings.claudeArtifactModel;
  // Voice settings can name an address of the person's own: the stand-in is at the provider's.
  delete settings.voice;
  Object.assign(settings, {
    model: model(settings.model),
    providers: Object.fromEntries([...Object.keys(settings.providers ?? {}), STAND_IN.provider].map((id) => [id, { enabled: id === STAND_IN.provider }])),
    router: { ...(settings.router ?? {}), enabled: false },
    proactive: { enabled: false, bots: {} },
    notifications: { ...(settings.notifications ?? {}), reminders: false },
    nativeBrowser: false,
    computerUse: false,
    realtimeComputerUse: false,
    deviceSimulators: false,
    backgroundSync: {},
    macTools: {},
    aiSharing: "allow",
    onboarded: true,
  });
  if (db.prepare("SELECT 1 FROM kv WHERE key = 'settings'").get()) write("settings", settings);
  else db.prepare("INSERT INTO kv (key, value) VALUES ('settings', ?)").run(JSON.stringify(settings));

  const servers = read("mcpServers");
  if (servers)
    write(
      "mcpServers",
      servers.map((server) => ({
        ...server,
        enabled: false,
        ...(server.url && { url: "http://127.0.0.1:9/removed" }),
        ...(server.command && { command: "/bin/false", args: [] }),
        env: {},
        headers: {},
        oauth: {},
      })),
    );
  if (read("channels")) write("channels", []);
  for (const key of ["githubAgent", "hostDispatch", "outgoingDispatches", "pendingMessages", "claudeArtifacts", "proactive"]) drop(key);
  db.exec("DELETE FROM kv WHERE key LIKE 'workflowGithub%' OR key LIKE 'workflowWebhook%'");

  db.exec("UPDATE routines SET enabled = 0, next_at = NULL, data = json_remove(json_set(data, '$.enabled', json('false')), '$.nextAt')");
  db.exec("UPDATE workflows SET enabled = 0, data = json_set(data, '$.enabled', json('false'))");
  db.exec("UPDATE workflow_runs SET status = 'failed', data = json_set(data, '$.status', 'failed') WHERE status NOT IN ('completed', 'failed', 'cancelled')");
  db.exec("UPDATE panels SET data = json_set(data, '$.routine.enabled', json('false')) WHERE json_type(data, '$.routine') = 'object'");
  db.exec("UPDATE tasks SET status = 'later', data = json_set(data, '$.status', 'later') WHERE status IN ('ready', 'working')");
  db.prepare("UPDATE runs SET status = 'Stopped', finished_at = ?1, data = json_set(data, '$.status', 'Stopped', '$.finishedAt', ?1) WHERE status = 'Working'").run(Date.now());

  const rewrite = (table, change) => {
    const update = db.prepare("UPDATE " + table + " SET data = ? WHERE id = ?");
    for (const row of db.prepare("SELECT id, data FROM " + table).all()) {
      const record = parse(row.data);
      if (change(record)) update.run(JSON.stringify(record), row.id);
    }
  };
  const repoint = (...fields) => (record) => {
    let changed = false;
    for (const field of fields)
      if (record[field] !== undefined) {
        record[field] = model(record[field]);
        changed = true;
      }
    return changed;
  };
  const forget = (...fields) => (record) => fields.map((field) => record[field] !== undefined && delete record[field]).some(Boolean);
  // A bot's own live voice needs a key or a sign-in the copy doesn't have: it takes the shared one.
  rewrite("bots", (bot) => [repoint("model")(bot), forget("backupModel")(bot), bot.voice?.live && delete bot.voice.live].some(Boolean));
  rewrite("chats", (chat) => [repoint("model", "botModel")(chat), forget("channel")(chat)].some(Boolean));
  rewrite("tasks", repoint("model"));
  rewrite("projects", forget("channel", "repo"));
  db.exec("COMMIT");
  db.close();
}

/** What is left switched on, and what a copy must not hold. Everything must be zero. */
export function proofOfOff(root) {
  const data = join(root, "data");
  const db = new DatabaseSync(join(data, "workspace.db"), { readOnly: true });
  const count = (sql) => db.prepare(sql).get().n;
  const kv = (key) => {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    return row ? parse(row.value) : undefined;
  };
  const off = {
    routinesOn: count("SELECT count(*) n FROM routines WHERE enabled != 0 OR next_at IS NOT NULL"),
    workflowsOn: count("SELECT count(*) n FROM workflows WHERE enabled != 0"),
    panelSchedulesOn: count("SELECT count(*) n FROM panels WHERE json_extract(data, '$.routine.enabled') = 1"),
    tasksToStart: count("SELECT count(*) n FROM tasks WHERE status IN ('ready', 'working')"),
    turnsUnderWay: count("SELECT count(*) n FROM runs WHERE status = 'Working'"),
    queuedMessages: Object.keys(kv("pendingMessages") ?? {}).length,
    channels: (kv("channels") ?? []).length,
    toolServersOn: (kv("mcpServers") ?? []).filter((server) => server.enabled !== false).length,
    proactiveOn: kv("settings")?.proactive?.enabled ? 1 : 0,
    keysAndSignIns: NEVER.filter((name) => existsSync(join(data, name))).length,
  };
  db.close();
  return off;
}

/** What the live data holds, by size only. */
export function sizes(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const count = (table) => db.prepare("SELECT count(*) n FROM " + table).get().n;
  const out = { bots: count("bots"), chats: count("chats"), messages: count("messages"), turns: count("runs"), steps: count("run_steps"), tasks: count("tasks") };
  db.close();
  return out;
}

/** Writes the host's settings for the copy: nothing announced, no update or telemetry. */
export function writeConfig(root) {
  writeFileSync(join(root, "config.json"), JSON.stringify({ link: { announce: false }, updates: { check: false }, telemetry: { enabled: false }, relay: { enabled: false } }), { mode: 0o600 });
}
