// The plugin catalog (plugin-catalog.mjs, catalog-v2.mjs) and the words V8 uses for a text that is not JSON.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expandDeep, mod, random, run, runAsync, shrink, write } from "./lib.mjs";

const jsonErrors = [];
{
  const fixed = ["", " ", "[", "[1", "[1,", "[1 2", "{", '{"a"', '{"a":', '{"a":1', '{"a":1,', '{"a":1 "b"', "{a:1}", '{"a":1,}', "[1,]", "tru", "true x", "nul", "undefined", "NaN", "Infinity", "-", "-x", "1.", "1.x", "1e", "1e+", "01", "1 2", '"abc', '"a\nb"', '"a\\x"', '"a\\u12"', '"a\\u12G4"', '"a\\u12', '"a\\', "'a'", "x", "[x]", "\u{feff}{}", '{"a":1}\n}', '{\n"a":\n x}', '{"a":1}\r\n{', "[1,\r\n 2,\n x]", "abcdefghijklmnopqrstuvwxyz", "0123456789012345678x", '{"abcdefghijklmnopqrstuvwxyz":x}', '{"a":"b"}  garbage after it is long enough', 'garbage at start {"a":"b"} long enough text', '{"a":"b","c":[1,2,3],"d":{"e":x}}', "[1,2,3] [4]", '{"a" 1}', "{'a':1}", "[1;2]", '"\t"', "\u0000", "nulll", '{"a":1}{', "<html>", "<!DOCTYPE html><html>", "[,]", "{,}", '{"a":,}', "[1 ,, 2]", '"a" "b"', '1 "b"', '{"a":1} 2', "[1]]", "trux", "tr\"", "fals", "[1,\n2,\n3,\n4,\n", "\r\r\n\n[", '{"é":x}', '[éx]', '{"a":"éééééééééééé","b":x}', "-\n", "1.5e", "[-]", '{"a":-}', "\u2028[", "\ufeff", "[\"a\"\"b\"]", "[1}", "{]", "{\"a\":1]", "]", "}", ":", ","];
  const bases = ['{"name":"market","plugins":[{"name":"a","source":"./a","version":"1.0.0"},{"name":"b","source":{"source":"github","repo":"o/r"}}]}', '[1,2,{"a":[true,false,null,"x\\n",-1.5e+3]}]'];
  const next = random(20260101);
  const seen = new Set(fixed);
  const all = [...fixed];
  for (let n = 0; n < 4000 && all.length < fixed.length + 70; n++) {
    const base = bases[Math.floor(next() * bases.length)];
    const at = Math.floor(next() * base.length);
    const kind = Math.floor(next() * 3);
    const junk = ['x', ',', '}', ']', '"', ' ', '\n', ':', '1', '-', '\\', '[', '{', '.'][Math.floor(next() * 14)];
    const text = kind === 0 ? base.slice(0, at) : kind === 1 ? base.slice(0, at) + junk + base.slice(at + 1) : base.slice(0, at) + junk + base.slice(at);
    if (seen.has(text)) continue;
    seen.add(text);
    all.push(text);
  }
  for (const text of all) {
    try {
      JSON.parse(text);
    } catch (error) {
      jsonErrors.push({ text, message: error.message });
    }
  }
}

const { default: PluginCatalog, inspectPlugin, verifySnapshot, snapshotStamp } = await mod("plugin-catalog.mjs");
const { parseTemplateFile } = await mod("templates.mjs");

const ROOT = "/tmp/bk-plugins-golden-catalog";
const text = (value) => (typeof value === "string" ? value : value?.pad ? value.pad[0] + value.pad[1].repeat(value.pad[2]) + value.pad[3] : JSON.stringify(value));
const fresh = (dir) => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
};
/** Writes a folder of files (name → text or JSON), the names in `exec` executable, the `links` as links. */
const lay = (dir, files, { exec = [], links = {} } = {}) => {
  for (const [name, value] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text(value));
    if (exec.includes(name)) chmodSync(path, 0o755);
  }
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
  }
};
const real = (path) => path;
/** What is said of a folder is said of its place: the place is written as <root>. */
const placed = (value, roots) => {
  let out = JSON.stringify(value);
  for (const root of [...roots].sort((a, b) => b.length - a.length)) out = out.split(root).join("<root>").split(JSON.stringify(root).slice(1, -1)).join("<root>");
  return JSON.parse(out);
};

// ── inspectPlugin: a plugin folder read, checked and described ──
const plugin = (more = {}, extra = {}) => ({ "plugin.json": { name: "sample", version: "1.2.3", description: "A sample", author: { name: "Someone" }, keywords: ["a", "b"], homepage: "https://example.com/home", ...more }, ...extra });
const inspectFixtures = {
  minimal: plugin(),
  declared: plugin({
    userConfig: { apiKey: { description: "The key", required: true }, region_name: { title: "Region", default: "eu" }, plain: "text", "MY-TOKEN": { sensitive: false }, 7: { label: "Seven" }, "": { label: "no key" }, secretDefault: { secret: true, default: "x" }, nulls: { default: null }, num: { default: 5, description: 7 }, odd: [1, 2] },
  }, { ".mcp.json": { mcpServers: { web: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${apiKey}", "X-Region": "${region_name}" } }, local: { command: "node", args: ["server.js", "${undeclared_value}"], env: { K: "${apiKey}" } } } }, "hooks.json": { hooks: { sessionStart: [{ command: "echo ${apiKey}", env: { R: "${region_name}" } }] } } }),
  arrayConfig: plugin({ settings: [{ key: "alpha", label: "Alpha" }, { name: "beta_token", required: true }, { key: 5 }, null, { name: "alpha", title: "Again" }] }),
  stringConfig: plugin({ userConfig: "ab" }),
  truthyOther: plugin({ userConfig: 5 }),
  longNames: plugin({ name: "x".repeat(201) }),
  badName: plugin({ name: "bad name" }),
  dashName: plugin({ name: "-x" }),
  trimmedName: plugin({ name: "  spaced  " }),
  noName: plugin({ name: " " }),
  noManifest: { "README.md": "x" },
  manifestArray: { "plugin.json": "[1]" },
  manifestJunk: { "plugin.json": "{nope" },
  messages: plugin({ postInstallMessage: "Read the docs" }),
  oldMessage: plugin({ postInstall: "old words", postInstallMessage: null }),
  extensions: plugin({ extensions: { "com.github.awesome-copilot": { skills: ["a", "b/"], agents: "x.md", other: ["z"] }, "some.other": { skills: ["q"] }, "third": 1 } }),
  extensionList: plugin({ extensions: ["a", "b"] }),
  content: plugin({}, { "skills/one/SKILL.md": "# one", "skills/one/notes.txt": "n", "skills/.hidden/SKILL.md": "x", "agents/a.md": "agent", "agents/a.txt": "no", "commands/run.md": "cmd", "skills/package.json": "{}", "scripts/build.sh": "echo", "node_modules/pkg/index.js": "x", "node_modules/pkg/two.js": "yy", "vendor/a/b.rb": "z", "big.bin": { pad: ["", "x", 1_000_001, ""] }, "skills/big/SKILL.md": { pad: ["", "y", 1_000_001, ""] } }),
  otherRows: plugin({}, Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`files/f${String(i).padStart(2, "0")}.txt`, "x"]).concat([["Makefile", "all:"], [".npmrc", "x=y"], ["z/.cargo/config.toml", "c"]]))),
  lsp: plugin({}, { "lsp.json": { lspServers: { ts: {}, py: {} } } }),
  caseClash: plugin({}, { "Docs/readme.md": "a", "docs/Readme.md": "b" }),
  accentClash: plugin({}, { "caf\u00e9.md": "a", "cafe\u0301.md": "b" }),
  gitInside: plugin({}, { ".git/config": "x", "src/a.js": "y" }),
  gitDeep: plugin({}, { "src/.GIT/x": "y" }),
  unsafeName: plugin({}, { "a b/c.txt": "ok", "bad\\name.txt": "x" }),
  warnings: plugin({}, { ".mcp.json": { mcpServers: { a: { command: "x" }, b: { type: "sse", url: "https://a.test/sse" } } }, "hooks.json": { hooks: { SessionStart: [{ command: "run" }], Bogus: [{ command: "never" }] } } }),
  longCommand: plugin({}, { ".mcp.json": { mcpServers: { a: { command: "x".repeat(2001) } } } }),
  linkInside: plugin({}, { "real.txt": "r" }),
  tooMany: plugin({}, Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`m/${i}.txt`, "x"]))),
  executable: plugin({}, { "bin/run.sh": "#!/bin/sh" }),
};
const inspectLinks = { linkInside: { "alias.txt": "real.txt" } };
const inspectExec = { executable: ["bin/run.sh"] };
const inspectRoot = join(ROOT, "inspect");
fresh(inspectRoot);
const inspectCases = [];
for (const [name, files] of Object.entries(inspectFixtures)) {
  const dir = join(inspectRoot, name);
  lay(dir, files, { exec: inspectExec[name], links: inspectLinks[name] });
  const out = run(() => inspectPlugin(dir));
  inspectCases.push({ name, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v?.pad ? v : text(v)])), exec: inspectExec[name], links: inspectLinks[name], out: placed(out, [dir, "/private" + dir]) });
}
const inspectKept = inspectCases.map((c) => (c.name === "tooMany" ? { ...c, files: { "plugin.json": c.files["plugin.json"], "@@many": 1001 } } : c));


// ── PluginCatalog: marketplaces, browsing, review and keeping, with a network that answers from a table ──
const { bundledTemplates } = await mod("agent-templates-first-party.mjs");
const { templateFields } = await mod("templates.mjs");
// The templates that come with the app are checked by templateFields; the Rust tests answer that
// call by keeping the fields a template is made of, which is the same for each of them.
for (const entry of bundledTemplates()) {
  const given = { ...entry.template, instructions: entry.instructions };
  const checked = templateFields(given);
  const kept = Object.fromEntries(["name", "role", "summary", "instructions", "look", "bundle", "requires"].filter((key) => given[key] !== undefined && (key !== "summary" || given.summary)).map((key) => [key, given[key]]));
  if (JSON.stringify({ ...kept, summary: checked.summary }) !== JSON.stringify(checked) && JSON.stringify(kept) !== JSON.stringify(checked)) throw new Error("templateFields changes " + entry.name);
}

const scenarioRoot = join(ROOT, "scenario");
const sha1 = "1".repeat(40);
const sha2 = "2".repeat(40);
const sha3 = "3".repeat(40);
const tpl = (name, more = {}) => JSON.stringify({ format: "botkins.bot-template", version: 1, name, role: "Helper role", summary: "Does the helping", instructions: "Be helpful and kind.", ...more });
const tpl3 = (name, more = {}) => JSON.stringify({ format: "botkins.bot-template", version: 3, name, role: "Role three", instructions: "Three instructions.", requires: { skills: ["x-skill@^1.0.0"], plugins: ["gh-a@^1.0.0"] }, ...more });
const pluginJson = (name, more = {}) => JSON.stringify({ name, version: "1.0.0", description: `The ${name} plugin`, ...more });
const catalogOf = (more = {}) => JSON.stringify({
  name: "gh-market", schemaVersion: 2,
  plugins: [
    { name: "gh-a", source: "plugins/gh-a", version: "1.0.0", description: "From the repo", keywords: ["alpha", "beta"] },
    { name: "gh-ext", source: "./plugins/gh-ext", description: "Uses extensions" },
    { name: "obj", source: { source: "github", repo: "x/y", ref: "v1", path: "sub" }, author: "Obj Author", homepage: "https://obj.example" },
    { name: "urlp", source: "https://example.com/plugins/urlp/plugin.json" },
    { name: "badsrc", source: "http://insecure.example/x" },
    { name: "bad name", source: "x" },
    { name: "nosrc" },
    { name: "short", source: "o/m#dev" },
    { name: "escape", source: "../outside" },
  ],
  agents: [
    { name: "helper", source: "agents/helper.json", category: "dev", keywords: ["a", " b ", ""], version: "1.0.0", author: { name: "Me" } },
    { name: "gone", source: "agents/gone.json", category: "mystery" },
    { name: "helper", source: "agents/helper2.json" },
    { name: "Bad_Name", source: "agents/x.json" },
    { name: "wild", source: "../x.json" },
  ],
  skills: [{ name: "x-skill", version: "1.0.0", summary: "A skill", source: "./skills/x-skill", license: "MIT", requires: { tools: ["shell", "bogus"], optional: ["network", "shell"] } }, { name: "nolicense", version: "1.0.0", source: "skills/nolicense" }],
  packs: [{ name: "pk", version: "1.0.0", skills: ["x-skill@^1.0.0", "bad"], plugins: ["gh-a@~1.0.0"] }, { name: "empty", version: "1.0.0" }],
  templates: [{ name: "t1", version: "1.0.0", source: "templates/t1.json", category: "work" }, { name: "t2", version: "1.0.0", source: "templates/t2.json" }, { name: "t3", version: "1.0.0", source: "other/t3.json" }],
  personalities: [{ name: "kind", version: "1.0.0", category: "life", author: "Me", summary: "Warm", displayName: "Kind", example: "Hello there", source: "./personalities/kind.md" }, { name: "bad", version: "1.0.0", source: "./personalities/bad.md" }],
  hooks: [{ name: "hk", version: "1.0.0", source: "hooks/hk.json", license: "MIT" }],
  ...more,
});
const repoA = {
  ".claude-plugin/marketplace.json": catalogOf(),
  "plugins/gh-a/plugin.json": pluginJson("gh-a", { author: "Gh Author" }),
  "plugins/gh-a/skills/one/SKILL.md": "# One\nA skill.",
  "plugins/gh-a/.mcp.json": JSON.stringify({ mcpServers: { web: { type: "http", url: "https://gh.example/mcp" } } }),
  "plugins/gh-ext/plugin.json": pluginJson("gh-ext", { extensions: { "com.github.awesome-copilot": { skills: ["shared/skills/"], agents: ["agents/bot.md"] }, "other.ext": {} } }),
  "plugins/gh-ext/own.txt": "own",
  "shared/skills/s1/SKILL.md": "# S1",
  "shared/skills/s2/SKILL.md": "# S2",
  "agents/bot.agent.md": "# Bot",
  "agents/helper.json": tpl("Helper"),
  "agents/helper2.json": tpl("Helper two"),
  "templates/t1.json": tpl3("Template one"),
  "skills/x-skill/SKILL.md": "# x",
  "skills/x-skill/extra/info.txt": "info",
  "README.md": "readme",
};
const repoXY = { "sub/plugin.json": pluginJson("obj", { description: "From x/y" }), "sub/run.sh": "#!/bin/sh\n", "other/file.txt": "no" };
const modes = { "sub/run.sh": "100755", "plugins/gh-a/skills/one/SKILL.md": "100644" };
const github = (net, repo, ref, sha, files) => {
  const [owner, name] = repo.split("/");
  net[`https://api.github.com/repos/${owner}/${name}/commits/${ref}`] = { body: { sha } };
  net[`https://api.github.com/repos/${owner}/${name}/git/trees/${sha}?recursive=1`] = { body: { tree: Object.keys(files).sort().map((path) => ({ path, type: "blob", mode: modes[path] ?? "100644" })).concat([{ path: "plugins", type: "tree" }]) } };
  for (const [path, body] of Object.entries(files)) {
    net[`https://raw.githubusercontent.com/${owner}/${name}/${sha}/${path}`] = { body };
    net[`https://raw.githubusercontent.com/${owner}/${name}/${ref}/${path}`] = { body };
  }
};
const urlCatalog = (more = {}) => JSON.stringify({ name: "urlmkt", displayName: "URL Market", plugins: [{ name: "rel", source: "p/rel.json", description: "One file" }], agents: [{ name: "ua", source: "a/ua.json", category: "writing" }], ...more });
const network = {};
const repos = [{ repo: "o/m", ref: "main", sha: sha1, files: repoA, modes }, { repo: "x/y", ref: "v1", sha: sha2, files: repoXY, modes }];
for (const one of repos) github(network, one.repo, one.ref, one.sha, one.files);
const urls = {
  "https://example.com/plugins/urlp/plugin.json": { body: pluginJson("urlp") },
  "https://example.com/cat/marketplace.json": { body: urlCatalog(), etag: '"v1"' },
  "https://example.com/cat/p/rel.json": { body: pluginJson("rel", { userConfig: { TOKEN: {} } }) },
  "https://example.com/cat/a/ua.json": { body: tpl("Url agent") },
};
Object.assign(network, urls);
const localFiles = {
  "local-mkt/.claude-plugin/marketplace.json": JSON.stringify({ name: "localmkt", schemaVersion: 2, plugins: [{ name: "loc-a", source: "./plugins/loc-a", description: "Local one", keywords: ["x"] }, { name: "loc-b", source: "plugins/loc-b" }, { name: "loc-gone", source: "plugins/gone" }], agents: [{ name: "la", source: "agents/la.json", category: "home" }, { name: "lbad", source: "agents/lbad.json" }], skills: [{ name: "l-skill", version: "0.2.0", summary: "Local skill", source: "skills/l-skill", license: "Apache-2.0 OR MIT" }], templates: [{ name: "lt", version: "1.0.0", source: "templates/lt.json" }] }),
  "local-mkt/plugins/loc-a/plugin.json": pluginJson("loc-a"),
  "local-mkt/plugins/loc-a/skills/s/SKILL.md": "# s",
  "local-mkt/plugins/loc-b/plugin.json": pluginJson("loc-b", { version: "2.0.0" }),
  "local-mkt/agents/la.json": tpl("Local agent"),
  "local-mkt/agents/lbad.json": "{ not json",
  "local-mkt/skills/l-skill/SKILL.md": "# l",
  "local-mkt/templates/lt.json": tpl3("Local template", { requires: undefined }),
  "mine/plugin.json": pluginJson("mine", { description: "My own", keywords: ["k"] }),
  "mine/skills/m/SKILL.md": "# m",
  "mine/bin/tool.sh": "#!/bin/sh\n",
  "empty-mkt/readme.txt": "no catalog here",
  "plain-file": "x",
};
const localExec = ["mine/bin/tool.sh"];

// What the templates make of each file: asked of the real function, answered from the golden by the Rust tests.
const templateTexts = new Set();
for (const entry of Object.values(network)) if (typeof entry.body === "string" && entry.body.includes("botkins.bot-template")) templateTexts.add(entry.body);
for (const body of Object.values(localFiles)) if (body.includes("botkins.bot-template")) templateTexts.add(body);
const parsed = [...templateTexts].flatMap((body) => [[1, 2], [3]].map((versions) => ({ text: body, versions, out: run(() => parseTemplateFile(body, versions)) })));
parsed.push({ text: "{ not json", versions: [1, 2], out: run(() => parseTemplateFile("{ not json", [1, 2])) });
parsed.push({ text: "{ not json", versions: [3], out: run(() => parseTemplateFile("{ not json", [3])) });

const realFetch = globalThis.fetch;
const realNow = Date.now;
let clock = 1_000_000;
Date.now = () => clock;
const net = {};
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  const entry = net[url];
  await new Promise((resolve) => setTimeout(resolve, 2));
  calls.push(url + (init.headers?.["If-None-Match"] ? ` [if-none-match ${init.headers["If-None-Match"]}]` : "") + (String(init.headers?.Accept).includes("json") ? " [json]" : " [bytes]"));
  if (!entry) return new Response(null, { status: 404 });
  if (entry.status) return new Response(null, { status: entry.status, headers: entry.location ? { location: entry.location } : {} });
  const body = text(entry.body);
  if (entry.etag && init.headers?.["If-None-Match"] === entry.etag) return new Response(null, { status: 304, headers: { etag: entry.etag } });
  return new Response(body, { status: 200, headers: { "content-length": String(Buffer.byteLength(body)), ...(entry.etag ? { etag: entry.etag } : {}) } });
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const dirOf = join(scenarioRoot, "catalog");
fresh(scenarioRoot);
lay(scenarioRoot, localFiles, { exec: localExec });
let catalog = new PluginCatalog(dirOf);
const roots = [scenarioRoot, "/private" + scenarioRoot];
const tree = (folder) => {
  const out = {};
  const visit = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isDirectory()) {
        out[prefix + name + "/"] = (info.mode & 0o777).toString(8);
        visit(path, prefix + name + "/");
      } else out[prefix + name] = (info.mode & 0o777).toString(8);
    }
  };
  visit(folder, "");
  return out;
};
const keptState = () => {
  const path = join(dirOf, "catalog.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
};
const ops = [];
let lastState = JSON.stringify(null);
const revisions = {};
// `settles`: what the call leaves to be read in the background is kept once it has been read.
const step = async (op, { settles = false } = {}) => {
  calls = [];
  const record = { ...op };
  if (op.op === "clock") clock = op.at;
  else if (op.op === "net") {
    if (op.all) Object.assign(net, network);
    for (const [url, spec] of Object.entries(op.set ?? {})) net[url] = spec;
  }
  else if (op.op === "catalog") catalog = new PluginCatalog(dirOf);
  // What an older app left behind, and the app started again.
  else if (op.op === "saved") {
    writeFileSync(join(dirOf, "catalog.json"), JSON.stringify(op.state));
    catalog = new PluginCatalog(dirOf);
  }
  else if (op.op === "settle") await sleep(200);
  else if (op.op === "call") {
    const args = op.args.map((arg) => expandDeep(arg));
    const out = await runAsync(async () => {
      const result = await catalog[op.method](...args);
      if (op.method === "materialize" || op.method === "addFolder") return { ...result, snapshot: tree(result.folder) };
      return result;
    });
    if (out.ok?.revision && op.method === "preview") revisions[args[0]] = out.ok.revision;
    record.out = placed(out.ok && JSON.stringify(out.ok).length > 6000 ? { ok: shrink(out.ok) } : out, roots);
  } else if (op.op === "v2") {
    const out = await runAsync(async () => {
      const rec = await catalog.v2Record(op.id);
      const index = Object.fromEntries(catalog.pluginIndex(rec));
      const templates = await catalog.v2Templates(rec);
      const result = { v2: rec._v2 ? { commit: rec._v2.commit, counts: Object.fromEntries(Object.entries(rec._v2).filter(([key]) => key !== "commit").map(([key, list]) => [key, list.length])) } : null, v2Error: rec._v2Error, index, templates };
      for (const path of op.files ?? []) {
        const read = await runAsync(async () => (await catalog.v2File(rec, path)).toString("utf8"));
        result["file " + path] = read.ok ?? read.error;
      }
      if (op.templateFile) result.templateFile = await runAsync(() => catalog.v2TemplateFile(rec, rec._v2.templates.find((t) => t.name === op.templateFile)));
      return result;
    });
    record.out = placed(out, roots);
  }
  if (settles) await sleep(200);
  record.calls = [...calls].sort();
  const now = placed(keptState(), roots);
  record.state = JSON.stringify(now) === lastState ? "same" : now;
  lastState = JSON.stringify(now);
  ops.push(record);
};
const call = (method, ...args) => step({ op: "call", method, args });
const base = (path) => join(scenarioRoot, path);

await call("marketplaces");
await step({ op: "net", all: true });
await call("addMarketplace", "o/m#main");
await call("addMarketplace", "https://example.com/cat/marketplace.json");
await call("addMarketplace", base("local-mkt"));
await call("addMarketplace", "o/m#main");
await call("addMarketplace", "ftp://example.com/x");
await call("addMarketplace", "relative/path");
await call("addMarketplace", base("missing"));
await call("addMarketplace", base("empty-mkt"));
await call("addMarketplace", base("plain-file"));
await call("addMarketplace", "o/m#a..b");
await call("addMarketplace", "");
await call("addMarketplace", 5);
await call("marketplaces");
await call("browse");
await call("browse", { query: "gh" });
await call("browse", "LOC");
await call("browse", { marketplace: "localmkt", cursor: "1" });
await call("browse", { cursor: "abc" });
await call("browse", { cursor: "-3" });
await call("browse", { query: "x\u0000" });
await call("browse", { query: 5 });
await call("browse", { marketplace: 5 });
for (const id of ["gh-a@gh-market", "gh-ext@gh-market", "obj@gh-market", "urlp@gh-market", "short@gh-market", "badsrc@gh-market", "nosrc@gh-market", "escape@gh-market", "bad name@gh-market", "x", "a@nope", "loc-a@localmkt", "loc-b@localmkt", "loc-gone@localmkt", "rel@urlmkt", 5]) await call("preview", id);
await call("materialize", "gh-a@gh-market");
await call("materialize", "gh-a@gh-market", revisions["gh-a@gh-market"]);
await call("materialize", "gh-a@gh-market", "f".repeat(64));
await call("materialize", "gh-a@gh-market", "short");
await call("materialize", "loc-a@localmkt", revisions["loc-a@localmkt"]);
await call("agents", { marketplace: "gh-market" });
await call("agents", { query: "help" });
await call("agents", { category: "dev" });
await call("agents", { query: "x".repeat(201) });
await call("agents", "text");
await call("agents", {});
await call("agentTemplate", "helper@gh-market");
await call("agentTemplate", "gone@gh-market");
await call("agentTemplate", "la@localmkt");
await call("agentTemplate", "ua@urlmkt");
await call("agentTemplate", bundledTemplates()[0].name + "@botkins-app");
await call("agentTemplate", "nothing@botkins-app");
await call("agentTemplate", "x@nope");
await call("agentTemplate", "noat");
await step({ op: "v2", id: "gh-market", files: ["skills/x-skill/SKILL.md", "skills/missing.md", "../up", "x".repeat(10)], templateFile: "t1" });
await step({ op: "v2", id: "localmkt", files: ["skills/l-skill/SKILL.md"], templateFile: "lt" });
await step({ op: "v2", id: "urlmkt" });
await step({ op: "v2", id: "nope" });
await call("addFolder", base("mine"));
await call("addFolder", base("mine"));
await call("addFolder", base("plain-file"));
await call("addFolder", "relative");
await call("addFolder", dirOf);
await call("browse", { marketplace: "folder" });
await call("preview", "mine@folder-" + createHash("sha256").update(realpathOf(base("mine"))).digest("hex").slice(0, 12));
await call("forgetFolder", "mine@folder-" + createHash("sha256").update(realpathOf(base("mine"))).digest("hex").slice(0, 12));
await call("forgetFolder", "unknown");
await step({ op: "clock", at: clock + 2 * 3600_000 });
await step({ op: "call", method: "marketplaces", args: [] }, { settles: true });
await step({ op: "settle" });
await call("marketplaces");
await step({ op: "net", set: { "https://example.com/cat/marketplace.json": { body: urlCatalog({ plugins: [{ name: "rel", source: "p/rel.json" }, { name: "more", source: "p/more.json" }] }), etag: '"v2"' } } });
await step({ op: "clock", at: clock + 2 * 3600_000 });
await step({ op: "call", method: "marketplaces", args: [] }, { settles: true });
await step({ op: "settle" });
await step({ op: "catalog" });
await call("marketplaces");
await call("browse", { marketplace: "urlmkt" });
await step({ op: "clock", at: clock + 5000 });
await call("refresh");
await step({ op: "clock", at: clock + 20_000 });
await call("refresh");
await call("pruneSnapshots", []);
await call("removeMarketplace", "botkins");
await call("removeMarketplace", "localmkt");
await call("removeMarketplace", "localmkt");
await call("removeMarketplace", 5);
await step({ op: "call", method: "warm", args: [] }, { settles: true });
await step({ op: "settle" });
await call("marketplaces");

// ── The official Claude and Codex catalogs: their source formats, manifests and renamed repositories ──
const pinned = (digit) => digit.repeat(40);
const [sha4, sha5, sha6, sha7] = ["4", "5", "6", "7"].map(pinned);
const RAW = "https://raw.githubusercontent.com/";
const API = "https://api.github.com/";
const claudeUrl = RAW + "anthropics/claude-plugins-official/HEAD/.claude-plugin/marketplace.json";
const codexUrl = RAW + "openai/plugins/HEAD/.agents/plugins/marketplace.json";
const local = (path) => ({ source: "local", path });
const claudeCatalog = JSON.stringify({ name: "claude-plugins-official", plugins: [
  { name: "beside", source: "./plugins/beside", description: "In the repository" },
  { name: "by-url", source: { source: "url", url: "https://github.com/acme/tool.git", sha: sha4 }, description: "A repository of its own" },
  { name: "in-subdir", source: { source: "git-subdir", url: "acme/mono", path: "plugins/in-subdir", ref: "v2" } },
  { name: "slashed", source: { source: "url", url: "https://github.com/acme/tool/" } },
  { name: "elsewhere", source: { source: "url", url: "https://gitlab.com/a/b.git" } },
  { name: "shouting", source: { source: "url", url: "HTTPS://GITHUB.COM/acme/tool" } },
  { name: "no-url", source: { source: "git-subdir", path: "x" } },
  { name: "command", source: { source: "command", command: "run" } },
  { name: "listed", source: ["acme/tool"] },
  { name: "bad-repo", source: { source: "github", repo: "not a repo" } },
  { name: "bad-ref", source: { source: "url", url: "acme/tool", ref: 5 } },
  { name: "dotted-ref", source: { source: "url", url: "acme/tool", ref: "a..b" } },
  { name: "renamed", source: { source: "github", repo: "old/name" } },
  { name: "odd", source: "./plugins/beside", description: { toString: 1 }, version: false, license: 5, author: { name: {} }, keywords: [{ toString: 1 }, "kept", 3, true, null] },
] });
const codexCatalog = JSON.stringify({ name: "openai-curated", plugins: [
  { name: "cx-a", source: local("./plugins/cx-a"), policy: {} },
  { name: "cx-d", source: local("plugins/cx-d"), description: "Its own words" },
  { name: "cx-gone", source: local("./plugins/cx-gone") },
  { name: "cx-junk", source: local("./plugins/cx-junk") },
  { name: "cx-big", source: local("./plugins/cx-big") },
  { name: "cx-bare", source: local("./plugins/cx-bare") },
  { name: "cx-late", source: local("./plugins/cx-late") },
  { name: "cx-out", source: local("../outside") },
  { name: "cx-web", source: local("https://example.com/cat/plugin.json") },
] });
const manifestOf = (name) => RAW + "openai/plugins/HEAD/plugins/" + name + "/.codex-plugin/plugin.json";
const cxA = JSON.stringify({ name: "cx-a", version: "1.0.0", apps: "./.app.json", description: "d".repeat(1100), author: { name: "A".repeat(100) }, keywords: [" one ", "", 5, "two".repeat(30), "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"] });
const cxD = JSON.stringify({ name: "cx-d", description: "From the manifest" });
const official = {
  [claudeUrl]: { body: claudeCatalog },
  [codexUrl]: { body: codexCatalog, etag: '"c1"' },
  [manifestOf("cx-a")]: { body: cxA },
  [manifestOf("cx-junk")]: { body: "{nope" },
  [manifestOf("cx-big")]: { body: { pad: ['{"description":"', "y", 300000, '"}'] } },
  [manifestOf("cx-bare")]: { body: '{"name":"cx-bare"}' },
  [manifestOf("cx-late")]: { status: 429 },
};
github(official, "acme/tool", sha4, sha4, { "plugin.json": pluginJson("by-url"), "skills/s/SKILL.md": "# s" });
github(official, "acme/mono", "v2", sha5, { "plugins/in-subdir/.claude-plugin/plugin.json": pluginJson("in-subdir"), "other/file.txt": "no" });
github(official, "openai/plugins", "HEAD", sha7, { "plugins/cx-a/.codex-plugin/plugin.json": cxA, "plugins/cx-a/.app.json": "{}", "plugins/cx-d/.codex-plugin/plugin.json": cxD, "plugins/cx-d/skills/s/SKILL.md": "# s" });

await step({ op: "net", set: official });
await step({ op: "clock", at: clock + 20_000 });
await call("refresh");
await call("browse", { marketplace: "claude-plugins-official" });
await call("browse", { marketplace: "openai-curated" });
await step({ op: "net", set: { [manifestOf("cx-late")]: { body: '{"description":"In the end"}' } } });
for (let round = 0; round < 2; round++) {
  await step({ op: "clock", at: clock + 2 * 3600_000 });
  await step({ op: "call", method: "marketplaces", args: [] }, { settles: true });
  await step({ op: "settle" });
}
await call("browse", { marketplace: "openai-curated" });
for (const id of ["by-url@claude-plugins-official", "in-subdir@claude-plugins-official", "cx-a@openai-curated", "cx-d@openai-curated", "cx-web@openai-curated", "cx-out@openai-curated", "bad-ref@claude-plugins-official", "dotted-ref@claude-plugins-official", "elsewhere@claude-plugins-official", "listed@claude-plugins-official"]) await call("preview", id);

// A repository that was renamed: the API points at its number. Any other redirect is refused.
const byName = API + "repos/old/name/";
const byNumber = API + "repositories/42/";
const treePath = "git/trees/" + sha6 + "?recursive=1";
const moved = (location, status = 301) => ({ status, location });
const renamed = {
  [byName + "commits/HEAD"]: moved(byNumber + "commits/HEAD"),
  [byNumber + "commits/HEAD"]: { body: { sha: sha6 } },
  [byName + treePath]: moved(byNumber + treePath),
  [byNumber + treePath]: { body: { tree: [{ path: "plugin.json", type: "blob", mode: "100644" }] } },
  [RAW + "old/name/" + sha6 + "/plugin.json"]: { body: pluginJson("renamed") },
};
await step({ op: "net", set: renamed });
await call("preview", "renamed@claude-plugins-official");
for (const answer of [
  moved("/repositories/42/" + treePath),
  moved(byNumber + treePath, 302),
  moved(byNumber + treePath, 307),
  moved(byNumber + treePath, 308),
  moved(byNumber + treePath, 303),
  moved("https://elsewhere.example/repositories/42/" + treePath),
  moved("http://api.github.com/repositories/42/" + treePath),
  moved("https://someone@api.github.com/repositories/42/" + treePath),
  moved(byNumber + "git/trees/" + sha7 + "?recursive=1"),
  moved(byNumber + "git/trees/" + sha6),
  moved(API + "repos/new/name/" + treePath),
  moved(API + "repositories/four/" + treePath),
  { status: 301 },
  moved("https://[", 301),
]) {
  await step({ op: "net", set: { [byName + treePath]: answer } });
  await call("preview", "renamed@claude-plugins-official");
}
await step({ op: "net", set: { [byName + treePath]: moved(byNumber + treePath), [byNumber + treePath]: moved(byNumber + treePath) } });
await call("preview", "renamed@claude-plugins-official");

// A catalog someone added before it came with the app becomes the built-in one, when it is the same repository.
const older = (id, name, source, more = {}) => ({ id, name, source, builtIn: false, updatedAt: clock, entries: [], ...more });
await step({ op: "saved", state: { version: 1, marketplaces: [
  older("claude-plugins-official", "Mine", " https://GitHub.com/Anthropics/Claude-Plugins-Official.git/ ", { count: 1, entries: [{ name: "kept", source: "./kept" }] }),
  older("openai-curated", "A fork", "someone/plugins"),
  older("copilot-plugins", "Typed", "github/copilot-plugins/tree/main"),
  older("awesome-copilot", "A branch", "github/awesome-copilot#dev"),
  older("botkins", "Saved name", "o/other", { builtIn: true }),
  older("long-gone", "No longer built in", "a/b", { builtIn: true }),
], folders: [] } });
await call("marketplaces");

globalThis.fetch = realFetch;
Date.now = realNow;
function realpathOf(path) {
  return realpathSync(path);
}

// ── catalog-v2.mjs: listings, versions and references ──
const V2 = await mod("catalog-v2.mjs");
const entry = (more = {}) => ({ name: "thing", version: "1.0.0", summary: " A thing ", ...more });
const v2Inputs = [
  null, 5, [], {}, { schemaVersion: 1 }, { schemaVersion: 2 }, { schemaVersion: "2" }, { schemaVersion: 2.5 }, { schemaVersion: 3, skills: "no" },
  { schemaVersion: 2, skills: [entry({ source: "./skills/thing", license: "MIT" }), entry({ name: "two", source: "skills/two", license: "MIT AND Apache-2.0", preview: "./skills/two/p.PNG", requires: { tools: ["shell", "shell", "x"], optional: ["shell", "browser"] } }), entry({ name: "thing", source: "skills/thing", license: "MIT" }), entry({ name: "nolic", source: "skills/nolic" }), entry({ name: "badlic", source: "skills/badlic", license: "not a licence!" }), entry({ name: "wrongsrc", source: "skills/other", license: "MIT" }), entry({ name: "prev", source: "skills/prev", license: "MIT", preview: "skills/prev/../x.png" }), entry({ name: "prev2", source: "skills/prev2", license: "MIT", preview: "skills/prev2/a.gif" }), entry({ name: "Upper", source: "skills/Upper", license: "MIT" }), entry({ name: "nover", version: "1.0", source: "skills/nover", license: "MIT" }), entry({ name: "ctl", summary: "badtext", source: "skills/ctl", license: "MIT" }), entry({ name: 12, source: "skills/12", license: "MIT" }), "text", null] },
  { schemaVersion: 2, packs: [entry({ name: "p1", skills: ["a@^1.0.0", "bad", 5, "b@~0.2.3"], plugins: ["c@1.2.3"] }), entry({ name: "p2" }), entry({ name: "p3", skills: Array.from({ length: 70 }, (_, i) => `s${i}@1.0.0`) })] },
  { schemaVersion: 2, templates: [entry({ name: "t1", source: "templates/t1.json", category: " Work " }), entry({ name: "t2", source: "./templates/t2.json", category: "mystery", keywords: ["a", " ", "b".repeat(50), "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"], author: { name: "Au" } }), entry({ name: "t3", source: "other/t3.json" })] },
  { schemaVersion: 2, personalities: [entry({ name: "kind", category: "life", author: "Me", summary: "Warm", displayName: "Kind", example: "Hello", source: "./personalities/kind.md" }), entry({ name: "pad", category: "life", author: "Me", summary: "Warm", displayName: " Kind", example: "Hello", source: "./personalities/pad.md" }), entry({ name: "cat", category: "nothing", author: "Me", summary: "Warm", displayName: "Kind", example: "Hello", source: "./personalities/cat.md" }), entry({ name: "long", category: "life", author: "Me", summary: "Warm", displayName: "K".repeat(49), example: "Hello", source: "./personalities/long.md" }), entry({ name: "inv", category: "life", author: "Me", summary: "Warm", displayName: "Ki​nd", example: "Hello", source: "./personalities/inv.md" }), entry({ name: "noauthor", category: "life", summary: "Warm", displayName: "Kind", example: "Hello", source: "./personalities/noauthor.md" })] },
  { schemaVersion: 2, hooks: [entry({ name: "hk", source: "hooks/hk.json", license: "MIT" }), entry({ name: "hk2", source: "./hooks/hk2.json", license: "bad licence!" }), entry({ name: "hk3", source: "hooks/other.json" })] },
  { schemaVersion: 2, skills: Array.from({ length: 205 }, (_, i) => entry({ name: `s${i}`, source: `skills/s${i}`, license: "MIT" })) },
];
const versions = ["0.0.0", "1.0.0", "1.2.3", "1.10.0", "2.0.0", "0.2.3", "0.2.9", "0.3.0", "1.2", "x", "", "01.0.0", "10.20.30", undefined, null, 5];
const ranges = ["1.2.3", "^1.0.0", "^1.2.3", "~1.2.3", "~1.2.0", "^0.2.3", "^0.0.3", "^0.0.0", "~0.2.3", "^1", "1.x", "", "^^1.0.0", "01.0.0", undefined, null, "^1.0.0 ", "> 1.0.0", "١.0.0"];
const refs = ["a@^1.0.0", "a-b@1.2.3", "a@~1.0", "A@1.0.0", "a@1.0.0 ", "@1.0.0", "a@", "a", "x".repeat(65) + "@1.0.0", "a@^01.0.0", 5, null, undefined];
const index = (entries) => new Map(entries.map((e) => [e.name, e]));
const resolveCases = [
  [["a@^1.0.0"], [{ name: "a", version: "1.4.0" }], "skill", "cat"],
  [["a@^2.0.0"], [{ name: "a", version: "1.4.0" }], "skill", "cat"],
  [["a@^1.0.0"], [], "plugin", "cat"],
  [["bad"], [{ name: "a", version: "1.0.0" }], "pack", "cat"],
  [["a@1.0.0", "b@~0.1.0"], [{ name: "a" }, { name: "b", version: "0.1.9" }], "skill", "cat"],
  [undefined, [], "skill", "cat"],
];
const v2 = V2.v2Entries(v2Inputs[11]);
const listing = { skills: [{ name: "s1", version: "1.0.0" }, { name: "s2", version: "2.1.0" }], packs: [{ name: "pk", version: "1.0.0", skills: ["s1@^1.0.0"], plugins: ["pl@^1.0.0"] }, { name: "pk2", version: "1.0.0", skills: ["s2@^2.0.0", "s1@1.0.0"], plugins: ["pl2@~0.1.0", "pl@1.0.0"] }] };
const pluginsIndex = index([{ name: "pl", version: "1.2.0" }, { name: "pl2", version: "0.1.5" }, { name: "plx" }]);
const requiresCases = [{ skills: ["s1@^1.0.0"], plugins: ["pl@^1.0.0"], packs: ["pk@^1.0.0"] }, { packs: ["pk2@1.0.0", "pk@1.0.0"] }, {}, { skills: ["s9@1.0.0"] }, { plugins: ["pl@^2.0.0"] }, { packs: ["pk@^2.0.0"] }, { skills: ["s2@^1.0.0"] }];
const v2golden = {
  entries: v2Inputs.map((value) => ({ value: value, out: run(() => V2.v2Entries(value)) })).map((c) => ({ ...c, value: c.value?.skills?.length === 205 ? { schemaVersion: 2, skills: { "@@each": { item: { name: "s{i}", version: "1.0.0", summary: " A thing ", source: "skills/s{i}", license: "MIT" }, count: 205 } } } : c.value, out: c.value?.skills?.length === 205 ? shrink(c.out) : c.out })),
  compare: versions.filter((v) => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v)).flatMap((a) => ["1.2.3", "1.10.0", "0.2.3", "1.2.3"].map((b) => ({ a, b, out: Math.sign(V2.compareVersions(a, b)) }))),
  satisfies: versions.flatMap((version) => ranges.map((range) => ({ version, range, out: V2.satisfies(version, range) }))),
  reference: refs.map((text) => ({ text, out: V2.reference(text) })),
  resolveRefs: resolveCases.map(([list, entries, kind, name]) => ({ list, entries, kind, name, out: run(() => V2.resolveRefs(list, index(entries), kind, name).map((r) => ({ ...r }))) })),
  resolveRequires: requiresCases.map((requires) => ({ requires, out: run(() => V2.resolveRequires(requires, listing, pluginsIndex, "cat")) })),
  listing,
  plugins: [...pluginsIndex.values()],
};
for (const c of v2golden.compare) if (c.a === undefined) delete c.a;
const dropUndefined = (value) => JSON.parse(JSON.stringify(value, (key, item) => (item === undefined ? { undef: true } : item)));

write("catalog", { jsonErrors, inspect: inspectKept, v2: dropUndefined(v2golden), scenario: { root: scenarioRoot, files: localFiles, exec: localExec, repos, urls, parse: parsed, ops } });
