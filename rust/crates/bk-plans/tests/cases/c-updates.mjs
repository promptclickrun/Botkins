import { load, run, runAsync, write } from "../lib.mjs";

const updates = await load("providers/cli-updates.mjs");
const own = await (await import("../lib.mjs")).privates("providers/cli-updates.mjs", ["plainUpdateError"]);

const commands = ["npm install -g @openai/codex", "npm i -g @openai/codex@latest", "npm install --global opencode-ai", "  npm   install   -g   '@github/copilot@1.2.3'  ", "npm install -g \"foo@1\"", "npm install -g foo bar", "npm install -g foo; rm -rf x", "npm install foo", "npm install -g", "brew install foo", "", "npm i -g @scope/name@next", "npm i -g name@", "npm i -g @a", "NPM install -g x", 5, null, undefined];
write("updates-npm-command", commands.map((c) => ({ i: c === undefined ? { undefined: true } : c, o: run(() => updates.npmPackageFromCommand(c)) })));

const plain = [];
for (const error of ["EACCES: permission denied", "eperm", "Permission Denied, mkdir", "spawn npm ENOENT", "spawn /usr/local/bin/npm ENOENT", "ENOENT brew", "spawn brew ENOENT", "ENOENT something", "getaddrinfo ENOTFOUND registry", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "Network is down", "fetch failed", "boom", "", "   ", "x".repeat(400), "enpmx ENOENT", "ENOENT npm_thing", "ENOENT in the npm-cache"])
  for (const target of ["", "/usr/local"]) plain.push({ i: { error, target }, o: run(() => own.plainUpdateError("Codex", target, new Error(error))) });
plain.push({ i: { error: "string", target: "" }, o: run(() => own.plainUpdateError("Codex", "", "string")) });
write("updates-plain", plain);

const copies = [
  { binarySource: "bundled", binaryPath: "/Applications/X.app/Contents/Resources/codex" },
  { binarySource: "bundled", binaryPath: null },
  { binarySource: "unknown", binaryPath: null },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "/opt/p", npmPackage: "@openai/codex" },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "/opt/p", npmPackage: "other-thing" },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "/opt/p", npmPackage: "" },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "/opt/p", npmPackage: "bad pkg!" },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "", npmPackage: "@openai/codex" },
  { binarySource: "npm", binaryPath: "/opt/p/bin/codex", npmPrefix: "/opt/p", npmPackage: "Mixed.Case_pkg-1" },
  { binarySource: "homebrew", binaryPath: "/b/codex", homebrewFormula: "codex" },
  { binarySource: "homebrew", binaryPath: "/b/codex", homebrewFormula: "opencode@2+x" },
  { binarySource: "homebrew", binaryPath: "/b/codex", homebrewFormula: "bad formula" },
  { binarySource: "homebrew", binaryPath: "/b/codex", homebrewFormula: null },
  { binarySource: "native", binaryPath: "/usr/local/bin/opencode" },
  { binarySource: "native", binaryPath: null },
];
const metas = [
  undefined, null, {}, { install: null },
  { install: { npmPackage: "@openai/codex" } },
  { install: { command: "npm install -g @openai/codex@latest" } },
  { install: { channel: { kind: "npm", package: "@openai/codex" } } },
  { install: { channel: { kind: "text", url: "https://x" }, command: "curl x | sh" } },
  { install: { npmPackage: "@openai/codex", channel: { kind: "npm", package: "different" } } },
  { install: { selfUpdateArgs: ["upgrade"] } },
  { install: { selfUpdateArgs: [] } },
  { install: { selfUpdateArgs: ["update", "--yes"], command: "curl -fsSL x | bash" } },
  { install: { npmPackage: "opencode-ai", selfUpdateArgs: ["upgrade"] } },
];
const plans = [];
for (const copy of copies) for (const meta of metas) plans.push({ i: { copy, meta: meta ?? { undefined: true } }, o: run(() => updates.buildUpdatePlan(copy, meta)) });
write("updates-plan", plans);

// A made-up computer: links, files and their text.
const fsOf = (computer) => ({
  realpathSync: (file) => {
    if (computer.links?.[file]) return computer.links[file];
    if (computer.fail?.includes(file)) throw new Error("ENOENT");
    return file;
  },
  existsSync: (file) => file in (computer.files ?? {}),
  readFileSync: (file) => {
    const text = computer.files?.[file];
    if (text === undefined || text === null) throw new Error("ENOENT");
    return text;
  },
});
const computers = [
  { binary: "/opt/homebrew/bin/codex", links: { "/opt/homebrew/bin/codex": "/opt/homebrew/Cellar/codex/0.4.0/bin/codex" } },
  { binary: "/usr/local/bin/codex", links: { "/usr/local/bin/codex": "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" }, files: { "/usr/local/lib/node_modules/@openai/codex/package.json": JSON.stringify({ name: "@openai/codex", version: "v0.4.1" }) } },
  { binary: "/usr/local/bin/codex", links: { "/usr/local/bin/codex": "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" }, files: { "/usr/local/lib/node_modules/@openai/codex/package.json": "not json" } },
  { binary: "/usr/local/bin/codex", links: { "/usr/local/bin/codex": "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" } },
  { binary: "/usr/local/bin/codex", links: { "/usr/local/bin/codex": "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" }, files: { "/usr/local/lib/node_modules/@openai/codex/package.json": JSON.stringify({ name: "  renamed  ", version: 5 }) } },
  { binary: "/home/me/.npm/node_modules/pkg/bin/x", files: { "/home/me/.npm/node_modules/pkg/package.json": JSON.stringify({ version: "1.2.3-rc.1" }) } },
  { binary: "/node_modules/pkg/bin/x" },
  { binary: "/home/me/lib/node_modules/@scope/name", files: {} },
  { binary: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd", files: { "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd": "@ECHO off\r\n\"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*", "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\package.json": JSON.stringify({ name: "@openai/codex", version: "0.9.0" }) } },
  { binary: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd", pkg: "@openai/codex", files: { "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\package.json": "{" } },
  { binary: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd", pkg: "@openai/codex", files: {} },
  { binary: "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.ps1", pkg: "x", files: { "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.ps1": "# nothing" } },
  { binary: "/shim.cmd", pkg: "x", files: { "/node_modules/x/package.json": "{}" } },
  { binary: "/usr/local/bin/opencode" },
  { binary: "/Applications/Botkins.app/Contents/Resources/bin/codex" },
  { binary: "C:\\Program Files\\WindowsApps\\X\\codex.exe" },
  { binary: "/x/node_modules/@anthropic-ai/claude-agent-sdk-darwin/claude" },
  { binary: "/a/resources/codex" },
  { binary: "/usr/local/bin/codex", links: { "/usr/local/bin/codex": "/Applications/Z.app/Contents/MacOS/codex" } },
  { binary: "/usr/local/bin/codex", fail: ["/usr/local/bin/codex"] },
  { binary: "/b/Cellar/ab/1/bin/x" },
  { binary: "", pkg: "" },
  { binary: null },
  { binary: 5 },
  { binary: "/opt/x/bin/tool", bundled: true },
  { binary: "", bundled: true },
  { binary: "/x/node_modules/@a/b/c.js", files: { "/x/node_modules/@a/b/package.json": JSON.stringify({ name: "@a/b" }) } },
  { binary: "/x/lib/node_modules/@a/b", files: { "/x/lib/node_modules/@a/b/package.json": JSON.stringify({ name: "@a/b", version: "2.0.0+build" }) } },
  { binary: "/lib/node_modules/p/bin/x" },
];
write("updates-copy", computers.map((computer) => ({ i: computer, o: run(() => updates.detectBinaryCopy(computer.binary, { bundled: computer.bundled ?? false, declaredPackage: computer.pkg ?? "", fsOps: fsOf(computer) })) })));

// Version look-ups with a made-up web: a route answers its URL, anything else fails.
const fetchOf = (routes, log) => async (url, options = {}) => {
  log.push({ url, manual: options.redirect === "manual", accept: options.headers?.Accept ?? null, agent: options.headers?.["User-Agent"] ?? null });
  const route = routes[url];
  if (!route || route.fail) throw new Error("offline");
  return { ok: route.ok !== false, headers: { get: (name) => (name.toLowerCase() === "location" ? (route.location ?? null) : null) }, json: async () => JSON.parse(route.body), text: async () => route.body };
};
const npm = (extra = {}) => ({ kind: "npm", package: "@openai/codex", ...extra });
const tags = (o) => JSON.stringify(o);
const lookups = [
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({ latest: "0.5.0" }) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({ "dist-tags": { latest: "v1.0.0-rc.1" } }) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({ version: "3.2.1" }) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({ latest: "" , version: "3.2.1" }) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({ latest: 5, version: "3.2.1" }) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: tags({}) } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { body: "not json" } }],
  [npm(), { "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags": { ok: false, body: tags({ latest: "1.0.0" }) } }],
  [npm(), {}],
  [npm({ registry: "https://mirror.example/npm///" }), { "https://mirror.example/npm/-/package/@openai%2Fcodex/dist-tags": { body: tags({ latest: "2.0.0" }) } }],
  [npm({ package: " opencode-ai " }), { "https://registry.npmjs.org/-/package/opencode-ai/dist-tags": { body: tags({ latest: "1.4.2" }) } }],
  [npm({ package: "a b/c" }), { "https://registry.npmjs.org/-/package/a%20b%2Fc/dist-tags": { body: tags({ latest: "1.4.2" }) } }],
  [npm({ package: "" }), {}],
  [{ kind: "npm" }, {}],
  [{ kind: "github-release", repo: "owner/name" }, { "https://github.com/owner/name/releases/latest": { ok: false, location: "https://github.com/owner/name/releases/tag/v1.2.3" } }],
  [{ kind: "github-release", repo: "/owner/name/" }, { "https://github.com/owner/name/releases/latest": { ok: false, location: "/owner/name/releases/tag/rust-v0.9.1%2Bx?x=1" } }],
  [{ kind: "github-release", repo: "owner/name" }, { "https://github.com/owner/name/releases/latest": { ok: false, location: "https://github.com/owner/name/releases" }, "https://api.github.com/repos/owner/name/releases/latest": { body: tags({ tag_name: "v2.0.0" }) } }],
  [{ kind: "github-release", repo: "owner/name" }, { "https://api.github.com/repos/owner/name/releases/latest": { body: tags({ name: "Release 3.1.0" }) } }],
  [{ kind: "github-release", repo: "owner/name" }, { "https://api.github.com/repos/owner/name/releases/latest": { body: tags({ tag_name: "", name: "Release 3.1.0" }) } }],
  [{ kind: "github-release", repo: "owner/name" }, { "https://api.github.com/repos/owner/name/releases/latest": { ok: false, body: "{}" } }],
  [{ kind: "github-release", repo: "owner/name" }, { "https://github.com/owner/name/releases/latest": { location: "https://github.com/owner/name/releases/tag/nightly" }, "https://api.github.com/repos/owner/name/releases/latest": { body: tags({ tag_name: "1.1.1" }) } }],
  [{ kind: "github-release", repo: "" }, {}],
  [{ kind: "text", url: "https://x.example/version.txt" }, { "https://x.example/version.txt": { body: "claude 2.5.1\n" } }],
  [{ kind: "text", url: " https://x.example/version.txt " }, { "https://x.example/version.txt": { body: "latest: v9.9.9-beta.2" } }],
  [{ kind: "text", url: "https://x.example/version.txt" }, { "https://x.example/version.txt": { ok: false, body: "1.0.0" } }],
  [{ kind: "text", url: "https://x.example/version.txt" }, { "https://x.example/version.txt": { body: "nothing here" } }],
  [{ kind: "text", url: "" }, {}],
  [{ kind: "other" }, {}],
  [null, {}],
  ["x", {}],
];
const looked = [];
for (const [channel, routes] of lookups) {
  const log = [];
  const o = await runAsync(async () => (await updates.fetchLatestVersion(channel, { fetchImpl: fetchOf(routes, log) })) ?? null);
  looked.push({ i: { channel, routes }, o, urls: log });
}
write("updates-fetch", looked);

const keys = [npm(), npm({ registry: "https://m.example" }), { kind: "github-release", repo: "o/n" }, { kind: "text", url: "https://x" }, { kind: "npm" }, { kind: "other" }, null, {}];
write("updates-keys", keys.map((channel) => ({ i: channel, o: run(() => updates.channelKey(channel)) })));
