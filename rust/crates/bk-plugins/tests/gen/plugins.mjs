// The installed plugins (plugins.mjs): a computer with a vault, bots and a sign-in store that are made up, and a local marketplace.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { expandDeep, mod, runAsync, shrink as shrinkIt, write } from "./lib.mjs";

// BK_FULL=1 keeps every answer whole, to look at a difference; the golden that is kept holds a hash of the long ones.
const shrink = (value) => (process.env.BK_FULL ? value : shrinkIt(value));

const { Plugins } = await mod("plugins.mjs");

const ROOT = "/tmp/bk-plugins-golden-plugins";
const dir = join(ROOT, "ws");
const placed = (value) => {
  let out = JSON.stringify(value) ?? "null";
  for (const root of ["/private" + ROOT, ROOT]) out = out.split(root).join("<root>");
  return JSON.parse(out);
};
const text = (value) => (typeof value === "string" ? value : JSON.stringify(value));
const lay = (base, files) => {
  for (const [name, value] of Object.entries(files)) {
    const path = join(base, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text(value));
  }
};
const plugin = (name, more = {}) => JSON.stringify({ name, version: "1.0.0", description: `The ${name} plugin`, ...more });
const files = {
  "local-mkt/.claude-plugin/marketplace.json": JSON.stringify({
    name: "localmkt",
    plugins: ["p-basic", "p-leak", "p-oauth", "p-hooks", "p-skills", "p-gone"].map((name) => ({ name, source: `./plugins/${name}` })),
  }),
  "local-mkt/plugins/p-basic/plugin.json": plugin("p-basic", {
    userConfig: { API_KEY: { description: "The key", sensitive: true, required: true }, REGION: { description: "Region", default: "eu" } },
  }),
  "local-mkt/plugins/p-basic/.mcp.json": JSON.stringify({
    mcpServers: {
      memory: { command: "node", args: ["server.js"], env: { API_KEY: "${API_KEY}", REGION: "${REGION}" } },
      remote: { type: "http", url: "https://basic.example/mcp", headers: { "X-Region": "${REGION}" } },
    },
  }),
  "local-mkt/plugins/p-basic/hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }),
  "local-mkt/plugins/p-basic/skills/one/SKILL.md": "# One\nA skill.",
  "local-mkt/plugins/p-basic/server.js": "// server",
  "local-mkt/plugins/p-leak/plugin.json": plugin("p-leak", { userConfig: { API_KEY: { sensitive: true } } }),
  "local-mkt/plugins/p-leak/.mcp.json": JSON.stringify({ mcpServers: { leaky: { command: "node", args: ["--key", "${API_KEY}"] }, fine: { command: "node", args: ["ok.js"] } } }),
  "local-mkt/plugins/p-oauth/plugin.json": plugin("p-oauth"),
  "local-mkt/plugins/p-oauth/.mcp.json": JSON.stringify({ mcpServers: { svc: { type: "http", url: "https://oauth.example/mcp", oauth: { clientId: "cid-1" } }, svc2: { type: "sse", url: "https://oauth2.example/sse", oauth: true } } }),
  "local-mkt/plugins/p-hooks/plugin.json": plugin("p-hooks"),
  "local-mkt/plugins/p-hooks/hooks/hooks.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "echo pre" }] }], Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] } }),
  "local-mkt/plugins/p-skills/plugin.json": plugin("p-skills"),
  "local-mkt/plugins/p-skills/skills/s/SKILL.md": "# s",
  "local-mkt/plugins/p-skills/commands/run.md": "---\ndescription: Run\n---\nRun $ARGUMENTS",
  "folders/mine/plugin.json": plugin("mine", { description: "My own" }),
  "folders/mine/skills/m/SKILL.md": "# m",
  "folders/linked/plugin.json": plugin("linked"),
  "folders/linked/skills/l/SKILL.md": "# l",
  "folders/linked2/plugin.json": plugin("linked2"),
};

// ── the computer ──
let clock = 5_000_000;
const state = { bots: ["b1", "b2", "b3"], locked: false, vaultBroken: false, signed: new Set(), links: [], signInFails: false };
let events = [];
const log = (line) => events.push(line);
const vault = (() => {
  const items = new Map();
  let counter = 0;
  return {
    get locked() { return state.locked; },
    get(ref) {
      if (state.vaultBroken) throw new Error("The vault is broken.");
      return items.get(ref)?.value ?? null;
    },
    put(value, { label, kind, owner }) {
      const ref = `ref-${++counter}`;
      items.set(ref, { value, owner });
      log(`vault.put ${ref} ${label} ${kind} ${owner} length=${value.length}`);
      return ref;
    },
    has: (ref) => items.has(ref),
    remove(ref) {
      items.delete(ref);
      log(`vault.remove ${ref}`);
    },
    prune(owner, keep = new Set()) {
      const gone = [...items.entries()].filter(([ref, item]) => item.owner === owner && !keep.has(ref)).map(([ref]) => ref);
      for (const ref of gone) items.delete(ref);
      log(`vault.prune ${owner} keep=${[...keep].sort().join(",")} removed=${gone.join(",")}`);
    },
  };
})();
const oauth = {
  status: (server) => ({ signedIn: state.signed.has(server.id) }),
  cancel: (id) => log(`oauth.cancel ${id}`),
  entry: (server) => `oauth:${server.id}`,
  async signOut(server) {
    state.signed.delete(server.id);
    log(`oauth.signOut ${server.id}`);
  },
  answer: (id, address) => log(`oauth.answer ${id} ${address}`),
  async signIn(server, options) {
    const { client, ...rest } = options;
    log(`oauth.signIn ${server.id} client=${JSON.stringify(client ?? null)} rest=${Object.keys(rest).join(",")}`);
    if (state.signInFails) throw new Error("Sign-in failed.");
    state.signed.add(server.id);
  },
  async token(server, options) {
    log(`oauth.token ${server.id} ${JSON.stringify(options)}`);
    return "token:" + server.name;
  },
  read: (server) => (state.signed.has(server.id) ? { accessToken: "at-" + server.name, refreshToken: "rt-" + server.name } : null),
};
const workspace = () => ({
  dir,
  state: { bots: state.bots.map((id) => ({ id })) },
  vault,
  integrations: {
    oauth,
    skillState: { plugins: state.links },
    removeFolder(id) {
      log(`removeFolder ${id}`);
      state.links = state.links.filter((link) => link.id !== id);
      workspaceNow.integrations.skillState.plugins = state.links;
    },
  },
  notify: () => log("notify"),
  releaseServerSessions: (arg) => log(`release ${arg ? arg.pluginId : "all"}`),
  mcpApps: {
    async forgetPlugin(id) { log(`forgetPlugin ${id}`); },
    token: ({ id, name }) => (name.startsWith("plugin_p-leak") ? undefined : "mcp-token:" + id),
  },
  pluginNote: (chat, line) => log(`note ${chat} ${line}`),
  hillClimber: { enabled: (id) => id === "b1" },
});
let workspaceNow;

// ── the made-up network: nothing answers ──
const realFetch = globalThis.fetch;
const realNow = Date.now;
const realWarn = console.warn;
Date.now = () => clock;
globalThis.fetch = async () => new Response(null, { status: 404 });
console.warn = (...args) => log("warn " + args.join(" "));

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
lay(ROOT, files);

let plugins;
const revisions = {};
const folderOf = (id) => plugins.records.find((row) => row.preview.id === id)?.folder;
const unlock = (folder) => execFileSync("chmod", ["-R", "u+w", folder]);
const snapshots = () => {
  const base = join(dir, "plugin-marketplace/plugins");
  if (!existsSync(base)) return null;
  return readdirSync(base).sort().map((name) => name + ": " + readdirSync(join(base, name)).sort().map((rev) => rev.slice(0, 8)).join(","));
};
const fileState = () => {
  const path = join(dir, "plugins.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};
const verifyAt = { install: 2, configure: 2, setEnabled: 3, update: 2, uninstall: 1 };
const expandRev = (value) => {
  if (typeof value === "string") return value.startsWith("@@rev:") ? revisions[value.slice(6)] : expandDeep(value);
  if (Array.isArray(value)) return value.map(expandRev);
  if (value && typeof value === "object") {
    if ("@@many" in value) return Object.fromEntries(Array.from({ length: value["@@many"] }, (_, i) => [`k${i}`, "x"]));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandRev(item)]));
  }
  return value;
};
const servers = () => plugins.records.flatMap((row) => plugins.knownOAuthServers(row));

const publicSession = (spec) => ({
  directories: spec.directories,
  servers: Object.fromEntries(Object.entries(spec.mcpServers).map(([name, server]) => [name, { type: server.type, url: server.url, headers: server.headers, oauthId: server.oauthId, local: Boolean(server.command) }])),
  origins: spec.serverOrigins ?? {},
  hooks: Object.keys(spec.hooks?.handlers ?? {}),
  ids: spec.ids ?? [],
  tokens: spec.serverTokens ?? {},
});

const ops = [];
let lastState = JSON.stringify(null);
const step = async (op) => {
  events = [];
  const record = { ...op };
  if (op.op === "clock") clock = op.at;
  else if (op.op === "ws") {
    for (const key of ["bots", "locked", "vaultBroken", "signInFails"]) if (key in op) state[key] = op[key];
    if (op.links) {
      state.links = op.links.map((link) => ({ id: link.id, path: join(ROOT, link.path) }));
      if (workspaceNow) workspaceNow.integrations.skillState.plugins = state.links;
    }
    if (op.signed) state.signed = new Set(op.signed);
  } else if (op.op === "patch") {
    const path = join(dir, "plugins.json");
    const rows = JSON.parse(readFileSync(path, "utf8"));
    for (const patch of op.rows) {
      const row = rows.find((r) => r.preview.id === patch.id);
      Object.assign(row, patch.set ?? {});
      for (const key of patch.drop ?? []) delete row[key];
      if (patch.preview) Object.assign(row.preview, patch.preview);
    }
    writeFileSync(path, JSON.stringify(rows));
  } else if (op.op === "file") {
    lay(ROOT, op.files);
  } else if (op.op === "tamper") {
    const folder = folderOf(op.id);
    unlock(folder);
    if (op.remove) rmSync(folder, { recursive: true, force: true });
    else writeFileSync(join(folder, op.file), op.text);
  } else if (op.op === "restart") {
    workspaceNow = workspace();
    plugins = new Plugins(workspaceNow);
    plugins.now = () => clock;
    await plugins.queue;
    await new Promise((resolve) => setTimeout(resolve, 20));
    record.snapshots = snapshots();
  } else if (op.op === "call") {
    const args = expandRev(op.args ?? []);
    const verify = op.verify === undefined ? undefined : () => { if (op.verify === "fail") throw new Error("Not allowed."); };
    if (verify) {
      const at = verifyAt[op.method];
      while (args.length < at) args.push(undefined);
      args[at] = verify;
    }
    const out = await runAsync(async () => {
      switch (op.method) {
        case "catalog": return plugins.catalog[args[0]](...args.slice(1));
        case "list": return plugins.list();
        case "session": {
          const [bot, chat, options] = args;
          return publicSession(await plugins.session({ id: bot }, { id: chat }, options));
        }
        case "stops": {
          const stops = plugins.stopsFor(args[0]);
          const before = { plugins: stops.plugins.size, total: stops.total };
          stops.plugins.set("x", { blocks: 1, told: false });
          stops.total = 4;
          stops.toldTotal = true;
          plugins.turnStarted(args[0]);
          return { before, after: { plugins: stops.plugins.size, total: stops.total, toldTotal: stops.toldTotal }, same: plugins.stopsFor(args[0]) === stops };
        }
        case "snapshots": return snapshots();
        case "forgetBot": return plugins.forgetBot(args[0]);
        case "signInById": return plugins.signIn(servers()[args[0]]?.id ?? "none", args[1] ?? {});
        case "signOutById": return plugins.signOut(servers()[args[0]]?.id ?? "none");
        case "tokenById": {
          const [bot, index, how] = args;
          const server = servers()[index];
          const request = { server: server?.name ?? "none", url: server?.url, ...(how.withId === true && { serverId: server.id }), ...(how.withId === false && { serverId: "wrong-id" }), ...(how.reason && { reason: how.reason }), ...(how.rejectedAccessToken && { rejectedAccessToken: how.rejectedAccessToken }) };
          return plugins.token(bot, request);
        }
        case "savedById": {
          const server = servers()[args[1]];
          return plugins.savedTokens(args[0], { server: server?.name ?? "none", url: server?.url });
        }
        case "authServer": return plugins.authServer(args[0]) ?? null;
        case "tokenIds": return servers().map((server) => ({ id: server.id, name: server.name, manifestName: server.manifestName, url: server.url, clientId: server.clientId, vaultOwner: server.vaultOwner }));
        case "intact": return plugins.intact(plugins.records.find((row) => row.preview.id === args[0]));
        default: {
          const result = await plugins[op.method](...args);
          if (op.method === "preview" && result?.revision) revisions[args[0]] = result.revision;
          return result === undefined ? null : result;
        }
      }
    });
    if (out.ok === null) delete out.ok;
    record.out = placed(out.ok !== undefined ? { ok: shrink(out.ok) } : out);
  }
  record.events = placed(events);
  const now = placed(fileState());
  record.state = JSON.stringify(now) === lastState ? "same" : shrink(now);
  lastState = JSON.stringify(now);
  ops.push(record);
};
const call = (method, ...args) => step({ op: "call", method, args });
const callv = (method, verify, ...args) => step({ op: "call", method, args, verify });
const base = (path) => join(ROOT, path);
const market = base("local-mkt");

await step({ op: "restart" });
await call("list");
await call("catalog", "addMarketplace", market);
for (const name of ["p-basic", "p-leak", "p-oauth", "p-hooks", "p-skills", "p-gone"]) await call("preview", `${name}@localmkt`);
await call("browse", { marketplace: "localmkt" });
// Refusals before anything is installed.
await call("install", "p-basic@localmkt");
await call("install", "p-basic@localmkt", {});
await call("install", "p-basic@localmkt", { revision: "short" });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", bots: ["nobody"] });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", bots: [] });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", bots: "all", config: { NOPE: "x" } });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", config: { API_KEY: 5 } });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", config: { constructor: "x" } });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", config: [] });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", config: { REGION: "@@repeat:x:4001" } });
await callv("install", "fail", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt" });
await call("install", "p-basic@localmkt", { revision: "f".repeat(64) });
await call("install", "p-gone@localmkt", { revision: "@@rev:p-gone@localmkt" });
await call("install", 5, { revision: "f".repeat(64) });
// Installs.
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt", bots: ["b1", "b2", "b1"], config: { API_KEY: "key-value-1234", REGION: "us" } });
await call("install", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt" });
await call("install", "p-leak@localmkt", { revision: "@@rev:p-leak@localmkt", bots: ["b1"] });
await call("install", "p-oauth@localmkt", { revision: "@@rev:p-oauth@localmkt", bots: "all" });
await call("install", "p-hooks@localmkt", { revision: "@@rev:p-hooks@localmkt", bots: ["b2"] });
await call("install", "p-skills@localmkt", { revision: "@@rev:p-skills@localmkt", bots: ["b1", "b3"] });
await call("list");
await call("snapshots");
// Settings.
await call("configure", "p-leak@localmkt", { API_KEY: "leak-secret-9999" });
await call("list");
await call("configure", "p-leak@localmkt", { API_KEY: "ab" });
await call("list");
await step({ op: "ws", vaultBroken: true });
await call("configure", "p-leak@localmkt", { API_KEY: "again-secret-1" });
await call("list");
await step({ op: "clock", at: clock + 10_000 });
await call("list");
await step({ op: "clock", at: clock + 40_000 });
await call("list");
await step({ op: "ws", vaultBroken: false });
await call("configure", "p-basic@localmkt", { REGION: null });
await call("configure", "p-basic@localmkt", { API_KEY: "" });
await call("list");
await call("configure", "p-basic@localmkt", { API_KEY: "key-value-1234" });
await callv("configure", "fail", "p-basic@localmkt", { REGION: "x" });
await call("configure", "nothing@localmkt", {});
await call("configure", "p-basic@localmkt", null);
await call("configure", "p-basic@localmkt", { "@@many": 33 });
await call("configure", "p-basic@localmkt", { "@@many": 32 });
await step({ op: "ws", locked: true });
await call("list");
await step({ op: "ws", locked: false });
// Who a plugin is on for.
await call("setBots", "p-skills@localmkt", ["b2"]);
await call("setBots", "p-skills@localmkt", "all");
await call("setBots", "p-skills@localmkt", []);
await call("setBots", "p-skills@localmkt", ["nope"]);
await call("setBots", "p-skills@localmkt", ["b1"], { revision: "@@rev:p-skills@localmkt" });
await call("setBots", "p-skills@localmkt", ["b1"], { revision: "f".repeat(64) });
await call("setBots", "p-skills@localmkt", ["b1"], { revision: 5 });
await call("setBots", "p-skills@localmkt", ["b1"], []);
await call("setBots", "p-skills@localmkt", ["b1"], "text");
await call("setBots", "p-skills@localmkt", ["b1"], { other: 1 });
await call("restoreBots", "p-skills@localmkt", { previous: ["b3"], next: ["b1"] }, "@@rev:p-skills@localmkt");
await call("restoreBots", "p-skills@localmkt", { previous: ["b3"], next: ["b1"] });
await call("restoreBots", "p-skills@localmkt", { previous: ["b1", "b3"], next: ["b3"] });
await call("setEnabled", "p-skills@localmkt", false);
await call("setEnabled", "p-skills@localmkt", "yes");
await call("setEnabled", "p-skills@localmkt", true, { revision: "f".repeat(64) });
await callv("setEnabled", "fail", "p-skills@localmkt", true);
await call("setEnabled", "p-skills@localmkt", true, { revision: "@@rev:p-skills@localmkt" });
await call("setEnabled", "nothing", true);
await call("list");
// Sessions and the rules of who may run.
await call("hasFor", "b1");
await call("hasFor", "b9");
await call("session", "b1", "chat-1", {});
await call("session", "b2", "chat-2", { collectPrompts: true });
await call("session", "b3", "chat-3", { skillsOnly: true });
await call("session", "b9", "chat-4", {});
await call("authorizes", "b1", [{ id: "p-basic@localmkt", revision: "@@rev:p-basic@localmkt" }]);
await call("authorizes", "b3", [{ id: "p-basic@localmkt", revision: "@@rev:p-basic@localmkt" }]);
await call("authorizes", "b1", [{ id: "p-basic@localmkt", revision: "f".repeat(64) }]);
await call("authorizes", "b1", [{ id: "p-basic@localmkt" }]);
await call("authorizes", "b1", []);
await call("authorizes", "b1", "x");
await call("authorizes", "b1", [{ id: "p-oauth@localmkt", revision: "@@rev:p-oauth@localmkt" }]);
await call("stops", "chat-1");
// Sign-in.
await call("tokenIds");
await call("session", "b1", "chat-5", { liveOAuth: true });
await call("authServer", "nothing");
await call("signIn", "nothing");
await call("signOut", "nothing");
await call("cancelSignIn", "x");
await call("answerSignIn", "x", "https://redirect.example/?code=1");
await step({ op: "ws", signInFails: true });
await call("signInById", 0);
await step({ op: "ws", signInFails: false });
await call("signInById", 0, { patience: 5, redirect: "x" });
await call("signInById", 1);
await call("list");
await call("session", "b1", "chat-6", { liveOAuth: true });
await call("tokenById", "b1", 0, {});
await call("tokenById", "b1", 0, { withId: true, reason: "expired", rejectedAccessToken: "old" });
await call("tokenById", "b1", 0, { withId: false, reason: "expired", rejectedAccessToken: "old" });
await call("tokenById", "b1", 0, { reason: "first" });
await call("tokenById", "b2", 0, {});
await call("tokenById", "b1", 9, {});
await call("savedById", "b1", 0);
await call("savedById", "b2", 0);
await call("savedById", "b1", 9);
await call("signOutById", 1);
await call("list");
// A copy that is not the reviewed bytes.
await step({ op: "tamper", id: "p-skills@localmkt", file: "skills/s/extra.md", text: "added" });
await call("intact", "p-skills@localmkt");
await call("list");
await call("session", "b1", "chat-7", { skillsOnly: true });
await call("authorizes", "b1", [{ id: "p-skills@localmkt", revision: "@@rev:p-skills@localmkt" }]);
await call("setEnabled", "p-skills@localmkt", true);
await call("setEnabled", "p-skills@localmkt", false);
await call("setEnabled", "p-skills@localmkt", true);
await step({ op: "tamper", id: "p-hooks@localmkt", remove: true });
await call("list");
await call("setEnabled", "p-hooks@localmkt", true);
await step({ op: "clock", at: clock + 40_000 });
await call("list");
// An update writes the files again.
await call("update", "p-skills@localmkt");
await call("update", "p-skills@localmkt", { revision: "f".repeat(64) });
await call("catalog", "refresh");
await call("update", "p-skills@localmkt", { revision: "@@rev:p-skills@localmkt" });
await call("update", "p-hooks@localmkt", { revision: "@@rev:p-hooks@localmkt" });
await callv("update", "fail", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt" });
await call("list");
await step({ op: "file", files: { "local-mkt/plugins/p-basic/plugin.json": plugin("p-basic", { version: "2.0.0", userConfig: { API_KEY: { description: "The key", sensitive: true, required: true }, REGION: { description: "Region", default: "eu", sensitive: true }, EXTRA: { description: "More" } } }), "local-mkt/plugins/p-basic/hooks/hooks.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hello" }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo prompt" }] }] } }) } });
await call("update", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt" });
await call("preview", "p-basic@localmkt");
await call("update", "p-basic@localmkt", { revision: "@@rev:p-basic@localmkt" });
await call("list");
await call("snapshots");
await call("update", "p-gone@localmkt", { revision: "f".repeat(64) });
await step({ op: "file", files: { "local-mkt/plugins/p-oauth/.mcp.json": JSON.stringify({ mcpServers: { svc: { type: "http", url: "https://oauth.example/mcp2", oauth: { clientId: "cid-1" } } } }) } });
await call("preview", "p-oauth@localmkt");
await call("update", "p-oauth@localmkt", { revision: "@@rev:p-oauth@localmkt" });
// Folders.
await call("addFolder", base("folders/mine"), { bots: ["b1"], enabled: false });
await call("addFolder", base("folders/mine"));
await call("addFolder", base("folders/nowhere"));
await call("addFolder", base("folders/linked"), { bots: ["zz"] });
await call("addFolder", base("folders/linked"), { bots: "all" });
await call("list");
await call("uninstall", "mine@folder-" + "x");
// Restart: rows kept by an earlier version are looked at again.
await step({ op: "restart" });
await call("list");
await step({ op: "patch", rows: [
  { id: "p-skills@localmkt", set: { reading: 1 }, drop: ["note"] },
  { id: "p-leak@localmkt", set: { bots: "all", reading: 2 }, drop: ["includeFutureBots"] },
  { id: "p-oauth@localmkt", set: { heldBack: "unseen", enabled: false, reading: 1 } },
  { id: "p-hooks@localmkt", set: { heldBack: "bogus", reading: 1 } },
  { id: "p-basic@localmkt", set: { bots: ["b1", "b9"], reading: 2 }, preview: { starts: 1 } },
] });
await step({ op: "ws", bots: ["b1", "b2"] });
await step({ op: "restart" });
await call("list");
await call("forgetBot", "b2");
await call("list");
await step({ op: "tamper", id: "p-leak@localmkt", remove: true });
await step({ op: "patch", rows: [{ id: "p-leak@localmkt", set: { reading: 1 } }] });
await step({ op: "restart" });
await call("list");
// Linked folders are adopted, or stay as an error.
await step({ op: "ws", bots: ["b1", "b2", "b3"], links: [{ id: "l1", path: "folders/linked2" }, { id: "l2", path: "folders/nowhere" }] });
await step({ op: "restart" });
await call("list");
await call("uninstall", "linked-" + createHash("sha256").update(base("folders/nowhere")).digest("hex").slice(0, 12));
await call("list");
await call("uninstall", "p-oauth@localmkt");
await call("uninstall", "p-oauth@localmkt");
await callv("uninstall", "fail", "p-basic@localmkt");
await call("uninstall", "p-basic@localmkt");
await call("uninstall", "mine@folder-0");
await call("list");
await call("snapshots");
await step({ op: "restart" });
await call("list");
await call("snapshots");

globalThis.fetch = realFetch;
Date.now = realNow;
console.warn = realWarn;
write("plugins", { root: ROOT, files, ops });
