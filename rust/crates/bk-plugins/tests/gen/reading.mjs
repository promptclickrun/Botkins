import { asFiles, keptFiles, mod, run, write } from "./lib.mjs";

const R = await mod("plugin-reading.mjs");
const S = await mod("shown-text.mjs");
const reader = (files) => R.filesReader(new Map(Object.entries(files).map(([name, text]) => [name, { bytes: Buffer.from(text) }])));
const manifest = (more = {}) => ({ name: "fixture", version: "1.0.0", ...more });
const lines = (n, make) => Array.from({ length: n }, (_, i) => make(i));

const fixtures = {
  empty: {},
  nomanifest: { "README.md": "x" },
  badmanifest: { "plugin.json": "[1,2]" },
  notjson: { "plugin.json": "{nope" },
  bom: { "plugin.json": "\ufeff" + JSON.stringify(manifest()) },
  ordinary: {
    "plugin.json": manifest({ userConfig: { API_KEY: { sensitive: true } } }),
    ".mcp.json": { mcpServers: { web: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${API_KEY}", "X-Plain": "yes", "X-Num": 5 } }, local: { command: "node", args: ["server.js", 5, true, 1.5], env: { TOKEN: "${API_KEY}", NODE_ENV: "production", NODE_OPTIONS: "--require x", HOME: "/x", "bad name": "x", N: 5 }, cwd: "server/bin" } } },
    "hooks.json": { hooks: { sessionStart: [{ command: "echo ${PLUGIN_ROOT} ${API_KEY}", env: { A: "${PLUGIN_DATA}", LD_PRELOAD: "x" }, timeoutSec: 3 }], PreToolUse: [{ matcher: "*", hooks: [{ command: "check" }] }], stop: "echo stop" } },
  },
  sdk: { "plugin.json": manifest({ mcpServers: { a: { type: "sse", url: "HTTPS://x.test/sse", oauth: true }, b: { serverUrl: "http://x.test", authentication: { oauth: { clientId: "id1" } } }, c: { type: "local", command: "x", workingDirectory: "/abs" }, d: { type: "streamable-http", url: "https://y", oauthClientId: "cid" }, e: { type: "weird" }, f: {}, g: { url: "ftp://nope" }, h: { command: "" } } }) },
  declaredFile: { "plugin.json": manifest({ mcpServers: "cfg/tools.json", hooks: "cfg/h.json" }), "cfg/tools.json": { servers: { one: { command: "one" } } }, "cfg/h.json": { hooks: { sessionEnd: [{ bash: "bye" }] } } },
  declaredBad: { "plugin.json": manifest({ mcpServers: "../tools.json", hooks: "/abs/h.json" }), "../tools.json": { x: { command: "x" } } },
  mcpFiles: { "plugin.json": manifest(), ".mcp.json": { a: { command: "a" } }, "mcp.json": { mcpServers: { a: { command: "later" }, b: { command: "b" } } }, ".claude-plugin/mcp.json": { servers: { c: { command: "c" } } } },
  numericNames: { "plugin.json": manifest({ mcpServers: { b: { command: "b" }, "10": { command: "ten" }, "2": { command: "two" }, a: { url: "https://a", headers: { z: "1", "7": "seven", "3": "three" } } } }) },
  duplicates: { "plugin.json": manifest(), ".mcp.json": { x: { command: "first" }, y: { command: "y" } }, "mcp.json": { x: { command: "second" } } },
  longThings: { "plugin.json": manifest(), ".mcp.json": { a: { command: "x".repeat(2001) }, b: { command: "b", args: lines(201, () => "a") }, c: { command: "c", args: ["x".repeat(4001)] }, d: { command: "d", args: [null] }, e: { command: "e", cwd: "../out" }, f: { command: "f", cwd: "x".repeat(2001) }, g: { command: "g", env: { V: "x".repeat(4001) } }, h: { command: "h", env: { ["N".repeat(201)]: "1" } }, i: { url: "https://i/" + "x".repeat(4000) }, j: { url: "https://j", headers: { H: "x".repeat(4001) } }, [`k${"n".repeat(200)}`]: { command: "k" }, l: { command: "l", cwd: "./" }, m: { command: "m", cwd: "C:\\win" }, n: { command: "n", cwd: "sub/./dir/" }, o: { command: "o\u0000x" } } },
  hookShapes: { "plugin.json": manifest({ hooks: { sessionStart: [{ command: "a" }, { bash: "b" }, { type: "command", cmd: "c" }, "plain text", { powershell: "p", linux: "l" }, { windows: "w" }, { command: "" }, { nothing: true }, 5, null, [{ command: "nested" }], { hooks: [{ command: "inner" }, { commands: [{ command: "deep" }] }] }, { hooks: { command: "objhooks" } }, { commands: "textcmd" }, { command: "x".repeat(4001) }], userpromptsubmit: [{ command: "alias" }], "user-prompt-submit": [{ command: "alias2" }], Stop: [{ command: "stop" }], agent_stop: [{ command: "agent" }], unknownEvent: [{ command: "u" }], PreToolUse: [{ matcher: "Bash", command: "m" }, { matcher: "*", command: "all" }, { match: "", command: "all2" }, { matcher: 5, command: "num" }, { matcher: " * ", command: "padded" }, { hooks: [{ matcher: "x", command: "inner" }] }], sessionEnd: [{ command: "e", timeoutSec: 0.001 }, { command: "f", timeoutSec: 99 }, { command: "g", timeoutSec: "7" }, { command: "h", timeoutSec: "x" }, { command: "i", timeoutSec: 0 }, { command: "j", timeoutSec: -4 }, { command: "k", timeoutSec: 0.3 }, { command: "l", timeoutSec: true }], postToolUse: { matcher: "Edit", hooks: [] }, postToolUseFailure: [{ command: "z", env: { ["N".repeat(201)]: "v" } }], errorOccurred: [{ command: "q", env: { PATH: "x", GIT_DIR: "y", NODE_ENV: "z", Fine: "ok" } }] } }) },
  hookSpellings: { "plugin.json": manifest({ hooks: { stop: [{ command: "one" }], agentStop: [{ command: "two" }], Stop: [{ command: "three" }] } }) },
  hookWrapped: { "plugin.json": manifest({ hooks: { hooks: { sessionStart: [{ command: "wrapped" }] } } }) },
  hookFiles: { "plugin.json": manifest(), "hooks.json": { notHooks: 1 }, "hooks/hooks.json": { hooks: { sessionStart: [{ command: "second file" }] } }, ".claude-plugin/hooks.json": { hooks: { sessionEnd: [{ command: "third" }] } } },
  hookDeep: { "plugin.json": manifest({ hooks: { sessionStart: [{ hooks: [{ hooks: [{ matcher: "x", command: "hidden" }] }] }, { matcher: "*", hooks: [{ command: "star" }] }] } }) },
  lsp: { "plugin.json": manifest(), "lsp.json": { lspServers: { zeta: {}, alpha: {}, ["x".repeat(201)]: {} } } },
  lspPlain: { "plugin.json": manifest(), ".lsp.json": { b: {}, a: {} } },
  lspBad: { "plugin.json": manifest(), "lsp.json": "nope", ".lsp.json": { a: {} } },
  manyNotRun: { "plugin.json": manifest({ hooks: Object.fromEntries(lines(30, (i) => ["Bogus" + i, [{ command: "x" }]])) }), ".mcp.json": Object.fromEntries(lines(30, (i) => ["t" + i, { type: "weird" }])) },
  hugeManifest: { "plugin.json": { pad: ['{"name":"fixture","version":"1.0.0","pad":"', "x", 1_000_001, '"}'] } },
  limitManifest: { "plugin.json": { pad: ['{"name":"fixture","pad":"', "x", 999_960, '"}'] } },
};
// Over the 2,000-row limit of what is not run.
fixtures.rows = { "plugin.json": { list: ['{"name":"fixture","hooks":{', '"Bogus{i}":[{"command":"x"}]', 2005, "}}"] } };

const read = fixtures;
const names = ["a", "NODE_ENV", "node_options", "NPM_CONFIG_X", "PYTHON", "PYTHONUNBUFFERED", "pythonpath", "HOME", "home", "path", "BASH_ENV", "bash_env", "LESSOPEN", "less", "XDG_DATA", "_JAVA_OPTIONS", "JAVA_HOME", "PHPSESSID", "PHP_INI", "PHPRC", "ENV", "env", "Shell", "1x", "", "a-b", "a b", "a".repeat(128), "a".repeat(129), "NO_COLOR", "FORCE_COLOR", "LUA_PATH", "GIT_DIR", "GITHUB_TOKEN", "OPENSSL_CONF", "ldx", "LD_PRELOAD", "dyld_insert", "MAKEFLAGS", "ELECTRON_RUN_AS_NODE", "pythondontwritebytecode", "ünï", "kubeconfig", "Browser", "PUPPETEER_EXECUTABLE_PATH", "GOFLAGS", "TMPDIR", "tmpdir", "PluginRoot", "plugin_root", "CLAUDE_PLUGIN_DATA"];
const values = [undefined, "text", 5, null, true, { a: 1 }, ["x"]];
const nameCases = names.flatMap((name) => [{ name, value: undefined }, { name, value: "v" }, { name, value: 5 }]);

const paths = ["a/b", "a//b", "./a", "a/./b/", "../a", "a/../b", "/abs", "C:/x", "c:x", "a\\b", "", ".", "./", "x\u0000y", "a/b/../..", "é/ü", "a".repeat(1000), "a".repeat(1001), "...", "a/..b", ".hidden/x"];
const config = ["package.json", "PACKAGE.JSON", "a/b/.npmrc", "node_modules/x.js", "src/Node_Modules/x", "a/.venv/b", "Makefile", "src/main.rs", "x/.cargo/config.toml", "deno.jsonc", "readme.md", "a/vendor", "a/vendor/b", ".env", "x.env", "Gemfile", "a/b/c/pyproject.toml"];
const handed = [["skills/a/SKILL.md", 10], ["skills/SKILL.md", 10], ["skills", 5], ["agents/a.md", 1], ["agents/a.MD", 1], ["agents/a.txt", 1], ["commands/x/y.txt", 1], ["commands/.hidden/y", 1], ["skills/node_modules/x", 1], ["skills/a//b", 1], ["skills/a/b/c/d/e/f/g/h/i", 1], ["skills/a/b/c/d/e/f/g/h/i/j", 1], ["other/a", 1], ["skills/a", 1_000_000], ["skills/a", 1_000_001], ["skills/a", "x"], ["skills/a", null], ["skills/a", "12"], ["skills/.git/x", 1], ["Skills/a", 1]];

const shownTexts = ["plain", "tab\there", "line\nbreak", "\u202eevil\u202c", "zero\u200bwidth", "emoji 👩‍👩‍👧 flag 🇩🇪 heart ❤️", "\u0000\u001f\u007f\u009f", "soft\u00adhyphen", "fill\u3164\u115f\u1160\uffa0", "var\ufe0f\ufe00\u{e0100}", "tag\u{e0001}\u{e0020}\u{e007f}", "\u2028\u2029", "\u034f", "\u180e", "\u061c", "bom\ufeff", "日本語 é", "\u{e0000}", "a\u0085b", "\u200c\u200d", "\u2060\u2064\u2066\u2069"];

write("reading", {
  fixtures: Object.entries(fixtures).map(([name, files]) => {
    const text = asFiles(files);
    const summary = name === "rows";
    const starts = R.pluginStarts(reader(text));
    if (starts.manifest?.pad) starts.manifest.pad = "length " + starts.manifest.pad.length;
    if (name === "rows") starts.manifest = { ...starts.manifest, hooks: "many" };
    const described = R.describeStarts(starts);
    const sentTo = Object.fromEntries(described.sentTo);
    return {
      name,
      files: keptFiles(files),
      summary,
      starts: summary ? { ...starts, notRun: [...starts.notRun.slice(0, 2), ...starts.notRun.slice(-2)], count: starts.notRun.length } : starts,
      described: summary ? { ...described, notRun: { ...described.notRun, items: described.notRun.items.slice(0, 2) } , sentTo } : { ...described, sentTo },
      warnings: R.startWarnings(described.mcpServers, described.hooks, ["Other warning."], described.notRun ?? []),
      lsp: R.lspNames(reader(text)),
      runs: R.pluginRuns({ hooks: described.hooks, mcpServers: described.mcpServers }),
    };
  }),
  names: nameCases.map(({ name, value }) => ({ name, value: value === undefined ? { absent: true } : { value }, why: R.whyNotSet(name, value), plain: R.envName(name) })),
  paths: paths.map((path) => ({ path, declared: R.declaredPath(path) })),
  config: config.map((path) => ({ path, config: R.configFile(path), folder: R.dependencyFolder(path) })),
  handed: handed.map(([path, bytes]) => ({ path, bytes, handed: R.handedOn(path, bytes) })),
  constants: { events: R.EVENTS, limits: R.LIMITS, builtIn: R.BUILT_IN_VALUES, reserved: [...R.RESERVED], notSet: R.NAMES_NOT_SET, manifests: R.MANIFESTS, starts: R.STARTS, rows: [R.PLAN_NOT_RUN_ROWS, R.SHOWN_NOT_RUN_ROWS] },
  warnings: [
    [[], [], [], []],
    [[{ kind: "local" }], [{ event: "a" }], ["x", "Runs a local MCP server on your computer."], { count: 2, items: [] }],
    [[{ kind: "remote", envNotSet: [{}] }], [], [], [{ what: "tool" }]],
    [[], [{ envNotSet: [1] }], ["keep"], { count: 0, items: [{}] }],
    [[], [], [], { count: 0, items: [] }],
    [[], [], [], "junk"],
  ].map(([mcp, hooks, others, notRun]) => ({ mcp, hooks, others, notRun, out: R.startWarnings(mcp, hooks, others, notRun) })),
  shown: shownTexts.map((text) => ({ text, shown: S.shownText(text), has: S.hasUnshown(text), plain: S.plainText(text), hasPlain: S.hasUnplain(text) })),
});
