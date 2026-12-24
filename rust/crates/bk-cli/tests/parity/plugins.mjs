// `plugins`: the look before a decision, the yes it needs, what an update changes, settings, bots and sign-ins.
const D = "\u001b[2J\u0007\u202e";
const hook = { what: "hook", when: "PreToolUse", command: "./check.sh $(date)", timeoutSec: 1, env: [{ name: "A", value: "$(id); x" }], cwd: "sub dir", envNotSet: ["HOME", { name: "PATH", why: "Botkins sets it" }, { name: "X" }] };
const tool = { what: "tool", name: "local", command: "node", args: ["a b", "--x=$y", "it's", "", "plain"], cwd: "/abs" };
const reach = { name: "web", url: "https://x.test/mcp", type: "sse", headers: ["X-Key", { name: "Authorization", value: "Bearer ${KEY}" }, null], oauthClientId: "abc" };
const config = [
  { key: "KEY", label: "Api key", required: true, secret: true, sentTo: [{ header: "Authorization", tool: "web", url: "https://x.test/mcp" }] },
  { key: "API_URL", set: true, default: "https://api", sentTo: [{ env: "URL", hook: "PreToolUse" }, { env: "U2", tool: "local" }] },
  { key: "UNUSED" },
];
const contents = {
  skills: [{ name: "s" }],
  agents: [],
  commands: [{ name: "c" }, { name: "d" }],
  mcpServers: [{ name: "local", kind: "local" }, { name: "web", kind: "remote", url: "https://x.test/mcp", type: "http", headers: [{ name: "Authorization", value: "Bearer ${KEY}" }] }],
  hooks: [{ event: "PreToolUse", command: "./check.sh $(date)", timeoutSec: 1, env: [{ name: "A", value: "$(id); x" }] }],
  notRun: { items: [{ what: "agent", name: "a", why: "not supported" }], count: 3 },
  otherFiles: { count: 14, bytes: 2000, files: [{ path: "a.json", config: true }, { path: "conf/", files: 1, config: true }, { path: "big/", files: 7, config: true }, { path: "readme", config: false }] },
};
const plugin = { id: "tidy@acme", name: "Tidy", version: "1.2.0", description: "Cleans up", contents, runs: [hook, tool], reaches: [reach], config, status: "broken", detail: "something", warnings: ["careful", "twice"], revision: "rev-1" };
const installed = { ...plugin, id: "tidy@acme", installed: true, enabled: true, bots: ["b1", "b2"], botNames: ["Ada", "Eve"], revision: "rev-0" };
const quiet = { id: "q@acme", name: "Quiet", contents: {}, runs: [], reaches: [], config: [], revision: "q-1" };
const bare = { id: "x y;$(z)@acme", runs: [hook], revision: "r" };
const dirtyPlugin = JSON.parse(JSON.stringify(plugin), (key, value) => (typeof value === "string" && !["id", "kind", "what", "type"].includes(key) ? value + D : value));

const gone = { $error: { message: "No plugin has that name.", code: "NOT_FOUND" } };
const refuse = { $error: { message: "The service says no.", code: "REFUSED" } };
const look = (value) => ({ "plugins.get": gone, "plugins.preview": value });
const have = (value, preview = plugin) => ({ "plugins.get": value, "plugins.preview": preview });
const target = { "install.targets": (args) => (args[0].bots ?? ["caller-id"]).map((bot) => "id-" + bot) };
const install = (preview, extra = {}) => ({ "plugins.get": gone, "plugins.preview": preview, ...target, "plugins.install": (args) => ({ ...preview, installed: true, name: preview.name, seen: args }), ...extra });
const bot = ["--bot", "Ada"];
const show = (name, argv, replies, more) => ({ name: "plugins show " + name, argv: ["plugins", "show", ...argv], replies, ...more });

const cases = [
  show("new", ["tidy@acme"], look(plugin)),
  show("new json", ["tidy@acme", "--json"], look(plugin)),
  show("quiet", ["q@acme"], look(quiet)),
  show("empty", ["q@acme"], look({ id: "q@acme", runs: [] })),
  show("dirty", ["tidy@acme"], look(dirtyPlugin)),
  show("odd id", ["x@acme"], look(bare)),
  show("installed changed", ["tidy"], have(installed, { ...plugin, revision: "rev-2" })),
  show("installed same", ["tidy"], have({ ...installed, enabled: false, bots: "all", botNames: undefined }, { ...plugin, revision: "rev-0" })),
  show("installed count only", ["tidy"], have({ ...installed, botNames: undefined }, { ...plugin, revision: "rev-0" })),
  show("installed no bot", ["tidy"], have({ ...installed, botNames: [] }, { ...plugin, revision: "rev-0" })),
  show("installed source error", ["tidy"], have(installed, refuse)),
  show("installed json", ["tidy", "--json"], have(installed, { ...plugin, revision: "rev-2" })),
  show("installed odd id", ["t"], have({ ...installed, id: "a;b\u0007" }, { ...plugin, revision: "rev-2" })),
  show("not found", ["nope"], { "plugins.get": gone, "plugins.preview": refuse }),
  show("not in market", ["nope@acme"], { "plugins.get": gone, "plugins.preview": refuse }),
  show("refused", ["tidy"], { "plugins.get": refuse }),
  show("usage", [], {}),
  show("two", ["a", "b"], {}),

  { name: "plugins install quiet", argv: ["plugins", "install", "q@acme", ...bot], replies: install(quiet) },
  { name: "plugins install quiet json", argv: ["plugins", "install", "q@acme", ...bot, "--json"], replies: install(quiet) },
  { name: "plugins install all bots", argv: ["plugins", "install", "q@acme", "--all-bots"], replies: install(quiet) },
  { name: "plugins install caller", argv: ["plugins", "install", "q@acme"], env: { BOTKINS_BOT_ID: "me" }, replies: install(quiet) },
  { name: "plugins install no bots", argv: ["plugins", "install", "q@acme"], replies: install(quiet) },
  { name: "plugins install both", argv: ["plugins", "install", "q@acme", "--all-bots", ...bot], replies: install(quiet) },
  { name: "plugins install needs settings", argv: ["plugins", "install", "q@acme", ...bot], replies: install({ ...quiet, config: [{ key: "A", required: true }, { key: "B", required: true, set: true }] }) },
  { name: "plugins install there", argv: ["plugins", "install", "tidy@acme", ...bot], replies: { "plugins.get": installed } },
  { name: "plugins install cannot ask", argv: ["plugins", "install", "tidy@acme", ...bot], replies: install(plugin) },
  { name: "plugins install cannot ask all", argv: ["plugins", "install", "tidy@acme", "--all-bots"], replies: install(plugin) },
  { name: "plugins install cannot ask odd", argv: ["plugins", "install", "tidy@acme", "--bot", "A\u0007da", "--bot", "it's"], replies: install({ ...plugin, id: "x;\u0007y" }) },
  { name: "plugins install yes alone", argv: ["plugins", "install", "tidy@acme", ...bot, "--yes"], replies: install(plugin) },
  { name: "plugins install yes wrong", argv: ["plugins", "install", "tidy@acme", ...bot, "--yes", "--revision", "old"], replies: install(plugin) },
  { name: "plugins install yes", argv: ["plugins", "install", "tidy@acme", ...bot, "--yes", "--revision", "rev-1"], replies: install(plugin) },
  { name: "plugins install yes dirty", argv: ["plugins", "install", "tidy@acme", ...bot, "--yes", "--revision", "rev-1" + D], replies: install(dirtyPlugin) },
  { name: "plugins install refused", argv: ["plugins", "install", "q@acme", ...bot], replies: install(quiet, { "plugins.install": refuse }) },
  { name: "plugins install preview refused", argv: ["plugins", "install", "q@acme", ...bot], replies: { "plugins.get": gone, "plugins.preview": refuse } },
  { name: "plugins install targets refused", argv: ["plugins", "install", "q@acme", ...bot], replies: install(quiet, { "install.targets": refuse }) },
  { name: "plugins install settings", argv: ["plugins", "install", "tidy@acme", ...bot, "--settings", "s.json", "--yes", "--revision", "rev-1"], files: { "s.json": '{"KEY":"sk-secret","API_URL":"https://me","OTHER":1}' }, replies: install(plugin) },
  { name: "plugins install header only", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "s.json"], files: { "s.json": '{"KEY":"sk-secret"}' }, replies: install({ ...quiet, config }) },
  { name: "plugins install header yes", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "s.json", "--yes", "--revision", "q-1"], files: { "s.json": '{"KEY":"sk-secret"}' }, replies: install({ ...quiet, config }) },
  { name: "plugins install env only", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "s.json"], files: { "s.json": '{"API_URL":"https://me","KEY":null}' }, replies: install({ ...quiet, config }) },
  { name: "plugins install stdin settings quiet", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "-"], stdin: '{"A":"v"}', replies: install(quiet) },
  { name: "plugins install stdin asks", argv: ["plugins", "install", "tidy@acme", ...bot, "--settings", "-"], stdin: '{"KEY":"v"}', replies: install(plugin) },
  { name: "plugins install stdin yes", argv: ["plugins", "install", "tidy@acme", ...bot, "--settings", "-", "--yes", "--revision", "rev-1"], stdin: '{"KEY":"v"}', replies: install(plugin) },
  { name: "plugins install settings missing", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "nope.json"], replies: install(quiet) },
  { name: "plugins install settings bad", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "s.json"], files: { "s.json": "not json" }, replies: install(quiet) },
  { name: "plugins install settings array", argv: ["plugins", "install", "q@acme", ...bot, "--settings", "s.json"], files: { "s.json": "[1]" }, replies: install(quiet) },
  { name: "plugins install usage", argv: ["plugins", "install"] },
];

// Updates: each pair is what is installed and what the source is now.
const updated = (before, preview, extra = {}) => ({ "plugins.get": before, "plugins.preview": preview, "plugins.update": (args) => ({ ...preview, seen: args }), ...extra });
const was = { ...installed, revision: "rev-0" };
const moved = [
  { key: "KEY", label: "Api key", required: true, secret: true, sentTo: [{ header: "X-Other", tool: "web", url: "https://y.test" }] },
  { key: "API_URL", set: true, default: "https://other", sentTo: [{ env: "URL", hook: "PreToolUse" }, { env: "U2", tool: "local" }] },
  { key: "NEW", required: true },
];
const next = {
  ...plugin,
  revision: "rev-2",
  runs: [{ ...hook, command: "./other.sh", timeoutSec: 2 }, tool],
  reaches: [{ ...reach, url: "https://y.test" }],
  config: moved,
  contents: {
    ...contents,
    mcpServers: [{ name: "local", kind: "local", extra: 1 }, { name: "web", kind: "remote", url: "https://y.test", type: "http", headers: [{ name: "Authorization", value: "Token" }], oauth: {}, oauthClientId: "z" }],
    hooks: [{ event: "Stop", command: "a" }, { event: "PreToolUse", command: "./other.sh", timeoutSec: 2, env: [] }, { event: "Stop", command: "a" }],
    notRun: [{ what: "command", name: "n", why: "no" }],
    otherFiles: { count: 1, bytes: 1, files: [{ path: "new.json", config: true }] },
  },
};
const update = (name, before, preview, argv = [], extra) => ({ name: "plugins update " + name, argv: ["plugins", "update", "tidy", ...argv], replies: updated(before, preview, extra) });
const hooks = (list) => ({ ...quiet, installed: true, bots: "all", contents: { hooks: list }, revision: "rev-0" });
const later = (list) => ({ ...quiet, contents: { hooks: list }, revision: "rev-1" });
const h = (event, command, timeoutSec) => ({ event, command, ...(timeoutSec && { timeoutSec }) });
cases.push(
  update("changed cannot ask", was, next),
  update("changed yes", was, next, ["--yes", "--revision", "rev-2"]),
  update("changed json", was, next, ["--yes", "--revision", "rev-2", "--json"]),
  update("changed yes alone", was, next, ["--yes"]),
  update("installed revision", was, next, ["--revision", "rev-0"]),
  update("stale revision", was, next, ["--revision", "rev-9"]),
  update("up to date", was, { ...plugin, revision: "rev-0" }),
  update("up to date json", was, { ...plugin, revision: "rev-0" }, ["--json"]),
  update("repair", { ...was, repair: "update", detail: "files changed" }, { ...plugin, revision: "rev-0" }),
  update("repair yes", { ...was, repair: "update" }, { ...plugin, revision: "rev-0" }, ["--yes", "--revision", "rev-0"]),
  update("repair quiet", { ...quiet, installed: true, bots: [], repair: "update", revision: "rev-0" }, { ...quiet, revision: "rev-0" }),
  update("nothing runs", hooks([]), { ...later([]) }),
  update("same runs", { ...installed, runs: [hook], reaches: [], config: [], contents: {} }, { ...plugin, runs: [hook], reaches: [], config: [], contents: {} }, ["--yes", "--revision", "rev-1"]),
  update("hooks more", hooks([h("Stop", "a")]), later([h("Stop", "a"), h("Stop", "a"), h("Stop", "b", 5)])),
  update("hooks fewer", hooks([h("Stop", "a"), h("Stop", "a"), h("Stop", "b", 1)]), later([h("Stop", "a")])),
  update("hooks order", hooks([h("Stop", "a"), h("Stop", "b")]), later([h("Stop", "b"), h("Stop", "a")])),
  update("hooks limit", hooks([h("Stop", "a", 1)]), later([h("Stop", "a", 2)])),
  update("not run count", { ...quiet, installed: true, contents: { notRun: { items: [], count: 2 } }, revision: "rev-0" }, { ...quiet, contents: { notRun: { items: [], count: 5 } }, revision: "rev-1" }),
  update("files unknown", { ...quiet, installed: true, revision: "rev-0" }, { ...quiet, contents: { otherFiles: { count: 2, bytes: 3, files: [] } }, revision: "rev-1" }),
  update("needs settings", { ...quiet, installed: true, revision: "rev-0" }, { ...quiet, config: [{ key: "Z", required: true }], revision: "rev-1" }),
  update("dirty", was, { ...dirtyPlugin, revision: "rev-2" }, ["--yes", "--revision", "rev-2"]),
  update("refused", was, next, ["--yes", "--revision", "rev-2"], { "plugins.update": refuse }),
  { name: "plugins update not found", argv: ["plugins", "update", "tidy"], replies: { "plugins.get": gone } },
  { name: "plugins update usage", argv: ["plugins", "update"] },
);

const off = { ...installed, enabled: false };
const enable = (name, value, argv = [], extra = {}) => ({ name: "plugins enable " + name, argv: ["plugins", "enable", "tidy", ...argv], replies: { "plugins.get": value, "plugins.setEnabled": (args) => ({ ...value, enabled: true, seen: args }), ...extra } });
cases.push(
  enable("cannot ask", off),
  enable("yes", off, ["--yes", "--revision", "rev-0"]),
  enable("yes alone", off, ["--yes"]),
  enable("yes stale", off, ["--yes", "--revision", "rev-9"]),
  enable("already on", installed),
  enable("quiet", { ...quiet, enabled: false }),
  enable("json", { ...quiet, enabled: false }, ["--json"]),
  enable("dirty", { ...dirtyPlugin, enabled: false, revision: "rev-1" }, ["--yes", "--revision", "rev-1"]),
  enable("refused", { ...quiet, enabled: false }, [], { "plugins.setEnabled": refuse }),
  enable("not found", gone),
  { name: "plugins enable usage", argv: ["plugins", "enable"] },
);

const plain = { ...quiet, installed: true, bots: "all", config: [{ key: "API_URL", sentTo: [{ env: "URL", tool: "local" }] }, { key: "NEED", required: true }] };
const header = { ...installed, config };
const configure = (name, value, argv = [], more = {}, extra = {}) => ({ name: "plugins configure " + name, argv: ["plugins", "configure", "tidy", ...argv], replies: { "plugins.get": value, "plugins.configure": {}, ...extra }, ...more });
const file = (content) => ({ files: { "s.json": content } });
cases.push(
  configure("none", quiet),
  configure("none json", quiet, ["--json"]),
  configure("cannot ask", header),
  configure("file env", plain, ["--settings", "s.json"], file('{"API_URL":"https://me"}')),
  configure("file env json", plain, ["--settings", "s.json", "--json"], file('{"API_URL":"https://me"}')),
  configure("file empty", plain, ["--settings", "s.json"], file("{}")),
  configure("file other", plain, ["--settings", "s.json"], file('{"NOPE":"v"}')),
  configure("unset", header, ["--unset", "KEY", "--unset", "API_URL"]),
  configure("header cannot ask", header, ["--settings", "s.json"], file('{"KEY":"sk-secret"}')),
  configure("header odd cannot ask", { ...header, id: "a b\u0007" }, ["--settings", "s.json", "--unset", "x\u0007"], file('{"KEY":"sk-secret"}')),
  configure("header yes", header, ["--settings", "s.json", "--yes", "--revision", "rev-0"], file('{"KEY":"sk-secret"}')),
  configure("header yes alone", header, ["--settings", "s.json", "--yes"], file('{"KEY":"sk-secret"}')),
  configure("header stale", header, ["--settings", "s.json", "--yes", "--revision", "rev-9"], file('{"KEY":"sk-secret"}')),
  configure("stdin asks", header, ["--settings", "-"], { stdin: '{"KEY":"v"}' }),
  configure("stdin plain", plain, ["--settings", "-"], { stdin: '{"API_URL":"v"}' }),
  configure("stdin yes", header, ["--settings", "-", "--yes", "--revision", "rev-0"], { stdin: '{"KEY":"v"}' }),
  configure("stdin bad", plain, ["--settings", "-"], { stdin: "[" }),
  configure("refused", plain, ["--settings", "s.json"], file('{"API_URL":"v"}'), { "plugins.configure": refuse }),
  configure("dirty", { ...dirtyPlugin, revision: "rev-1" }, ["--unset", "KEY" + D]),
  { name: "plugins configure usage", argv: ["plugins", "configure"] },
);

const person = (args) => ({ id: "id-" + args[0], name: args[0] });
const bots = (name, value, argv, extra = {}) => ({ name: "plugins bots " + name, argv: ["plugins", "bots", "tidy", ...argv], replies: { "plugins.get": value, "bots.get": person, "plugins.setBots": (args) => ({ ...value, bots: args[1], seen: args }), ...extra } });
cases.push(
  bots("usage none", installed, []),
  bots("usage both", installed, ["--all", "--bot", "Ada"]),
  bots("wider cannot ask", installed, ["--all"]),
  bots("wider bot cannot ask", installed, ["--bot", "Ada", "--bot", "it's"]),
  bots("wider yes", installed, ["--all", "--yes", "--revision", "rev-0"]),
  bots("narrower", { ...installed, bots: ["id-Ada", "id-Eve"] }, ["--bot", "Ada"]),
  bots("narrower two", { ...installed, bots: "all", botNames: "all" }, ["--bot", "Ada", "--bot", "Eve"]),
  bots("off", { ...installed, enabled: false }, ["--all"]),
  bots("quiet json", { ...quiet, installed: true, bots: [] }, ["--all", "--json"]),
  bots("none left", { ...installed, bots: ["id-Ada"] }, ["--bot", "Ada"], { "plugins.setBots": { ...installed, bots: [] } }),
  bots("refused", installed, ["--bot", "Ada"], { "bots.get": refuse }),
  bots("dirty", { ...dirtyPlugin, installed: true, bots: [], botNames: [], revision: "rev-1" }, ["--all", "--yes", "--revision", "rev-1"]),
  { name: "plugins bots no id", argv: ["plugins", "bots", "--all"] },
);

const folder = (name, value, argv = [], extra = {}) => ({ name: "plugins add-folder " + name, argv: ["plugins", "add-folder", "/p/tidy", "--bot", "Ada", ...argv], replies: { ...target, "plugins.addFolder": (args) => ({ id: value.id, seen: args }), "plugins.get": value, ...extra } });
cases.push(
  folder("on", { ...quiet, enabled: true }),
  folder("on json", { ...quiet, enabled: true }, ["--json"]),
  folder("off", off),
  folder("off json", off, ["--json"]),
  folder("dirty", { ...dirtyPlugin, enabled: false }),
  folder("refused", off, [], { "plugins.addFolder": refuse }),
  { name: "plugins add-folder usage", argv: ["plugins", "add-folder"] },
);

const page = { next: 2, events: [{ type: "open", url: "https://login.test/a", back: "http://127.0.0.1:5000", host: "login.test" }] };
const reads = { $seq: [{ next: 1, events: [] }, page] };
const signing = (name, argv, replies, more) => ({ name: "plugins sign-in " + name, argv: ["plugins", "sign-in", ...argv], replies, ...more });
const started = { id: "s1", plugin: "tidy@acme", tool: "web", name: "web", url: "https://login.test/authorize?x=1", host: "login.test", redirect: "http://127.0.0.1:5000/callback", expiresAt: 1795000000000 };
cases.push(
  signing("usage", [], {}),
  signing("two steps", ["tidy", "--start", "--finish"], {}),
  signing("cancel", ["tidy", "--cancel"], { "plugins.signIn.end": { cancelled: true, name: "web" } }),
  signing("cancel done", ["tidy", "--cancel", "--tool", "web"], { "plugins.signIn.end": { finished: true, name: "web" } }),
  signing("cancel none", ["tidy", "--cancel", "--json"], { "plugins.signIn.end": { name: "web" + D } }),
  signing("start", ["tidy", "--start"], { "plugins.signIn": { ...started, session: "s", minutes: 10 }, "tools.signIn.read": reads }),
  signing("start json", ["tidy", "--start", "--json"], { "plugins.signIn": { ...started, session: "s", minutes: 10 }, "tools.signIn.read": reads }),
  signing("start again", ["tidy", "--start", "--tool", "w;b"], { "plugins.signIn": { session: "s", plugin: "a;b\u0007", tool: "w;b", name: "web" + D, minutes: 1, already: true }, "tools.signIn.read": page }),
  signing("start code", ["tidy", "--start"], { "plugins.signIn": { session: "s", plugin: "tidy@acme", tool: "web", name: "web", minutes: 2 }, "tools.signIn.read": { next: 1, events: [{ type: "code", url: "https://login.test/device" + D, code: "AB-CD" + D, host: "login.test" }] } }),
  signing("start ended", ["tidy", "--start"], { "plugins.signIn": { session: "s", name: "web" }, "tools.signIn.read": { next: 1, events: [], done: true, error: "It broke." + D } }),
  signing("start ended quiet", ["tidy", "--start"], { "plugins.signIn": { session: "s", name: "web" }, "tools.signIn.read": { next: 1, events: [], done: true } }),
  signing("start refused", ["tidy", "--start"], { "plugins.signIn": refuse }),
  signing("plain cannot ask", ["tidy"], { "plugins.signIn": { ...started, session: "s", minutes: 10 }, "tools.signIn.read": reads }),
  signing("finish", ["tidy", "--finish"], { "plugins.signIn.answer": { name: "web", account: "a@b.test", tools: 2 } }, { stdin: "http://127.0.0.1:5000/callback?code=abc\n" }),
  signing("finish empty", ["tidy", "--finish"], {}, { stdin: "" }),
  signing("finish bad", ["tidy", "--finish"], { "plugins.signIn.answer": { $error: { message: "Another address.", code: "BAD_ADDRESS" } } }, { stdin: "x" }),
  signing("finish answered", ["tidy;x", "--finish"], { "plugins.signIn.answer": { $error: { message: "Answered already.", code: "ANSWERED" } } }, { stdin: "x" }),
  signing("finish refused", ["tidy", "--finish"], { "plugins.signIn.answer": refuse }, { stdin: "x" }),
);

const out = (name, value, argv = [], extra = {}) => ({ name: "plugins sign-out " + name, argv: ["plugins", "sign-out", "tidy", ...argv], replies: { "plugins.get": installed, "plugins.signOut": value, ...extra } });
cases.push(
  out("cannot ask", {}),
  out("yes", { ...installed, tools: 2, signedOut: 1 }, ["--yes"]),
  out("short", { ...installed, tools: 1, signedOut: 2 }, ["-y"]),
  out("none signed in", { ...installed, tools: 1, signedOut: 0 }, ["--yes"]),
  out("no tools", { ...installed, tools: 0 }, ["--yes"]),
  out("json", { ...installed, tools: 0 }, ["--yes", "--json"]),
  out("dirty", { ...dirtyPlugin, tools: 1, signedOut: 1 }, ["--yes"], { "plugins.get": dirtyPlugin }),
  out("refused", refuse, ["--yes"]),
  { name: "plugins sign-out usage", argv: ["plugins", "sign-out"] },
);

export default cases;
