// Writes the golden vectors the Rust tests replay: what the real modules of desktop/desktop answer for a list of inputs.
// Run from anywhere: /opt/homebrew/opt/node@24/bin/node rust/crates/bk-connects/tests/generate.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop/desktop");
const load = (name) => import(pathToFileURL(join(desktop, name)).href);
const composio = await load("composio.mjs");
const catalogs = await load("mcp-catalog.mjs");
const market = await load("catalog-v2.mjs");
const out = join(here, "golden");
mkdirSync(out, { recursive: true });
const write = (name, cases) => writeFileSync(join(out, name + ".json"), JSON.stringify(cases));

const attempt = (work) => {
  try {
    return { ok: work() };
  } catch (error) {
    return { error: String(error?.message ?? error) };
  }
};
const clean = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

// ── parseCatalog ──
const toolkit = (extra = {}) => ({ slug: "gmail", name: "Gmail", description: "Mail", logo: "https://x.test/g.png", categories: ["communication"], noAuth: false, ...extra });
const categories = [{ id: "communication", name: "Communication" }, { id: "dev", name: "Developer tools" }];
const catalogRaw = [
  { schemaVersion: 1, revision: "r1", categories, toolkits: [toolkit(), toolkit({ slug: "github", name: "GitHub", categories: ["dev", "dev", "missing"], noAuth: true }), toolkit({ slug: "slack", name: "Slack", categories: ["communication"] })] },
  { schemaVersion: 1, categories, toolkits: [toolkit({ logo: "http://x.test/g.png" }), toolkit({ slug: "Bad Slug" }), toolkit({ name: "" }), toolkit({ slug: "gmail" }), null, "x", toolkit({ slug: "b".repeat(70) })] },
  { schemaVersion: 1, categories: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "A" }, { id: "x".repeat(65), name: "N" }, { id: "d", name: "n".repeat(81) }, null], toolkits: [toolkit({ slug: "one", categories: ["a", "b"] }), toolkit({ slug: "two", categories: ["b", "c"] }), toolkit({ slug: "three", categories: ["c"] })] },
  { schemaVersion: 1, categories, toolkits: [toolkit({ description: "é".repeat(300) }), toolkit({ slug: "emoji", description: "😀".repeat(200) })] },
  { schemaVersion: 1, categories, toolkits: [] },
  { schemaVersion: 1, categories, toolkits: [null] },
  { schemaVersion: 2, categories, toolkits: [toolkit()] },
  { schemaVersion: 1, categories: "no", toolkits: [toolkit()] },
  { schemaVersion: 1, categories, toolkits: {} },
  null,
  "text",
  [],
  { schemaVersion: 1, revision: 5, categories, toolkits: [toolkit({ name: 7 }), toolkit({ slug: "ok_1", description: 4 })] },
];
write("parse_catalog", catalogRaw.map((raw) => ({ raw: clean(raw), ...attempt(() => clean(composio.parseCatalog(raw))) })));

// ── payloadOf ──
const text = (body) => ({ content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }] });
const payloads = [
  { structuredContent: { successful: true, data: { a: 1 } } },
  { structuredContent: { successful: true } },
  { structuredContent: { successful: true, data: "text" } },
  { structuredContent: { successful: false, error: "Nope" } },
  { structuredContent: { successful: false, error: "n".repeat(160) } },
  { structuredContent: { successful: false, error: 5 } },
  { structuredContent: [1], ...text({ successful: true, data: { fromText: true } }) },
  { structuredContent: "x", ...text({ data: { a: 2 } }) },
  text({ successful: true, data: { results: {} } }),
  text("not json"),
  text("null"),
  text("[]"),
  text("5"),
  text(""),
  { content: [{ type: "image" }, { type: "text", text: JSON.stringify({ data: { a: 3 } }) }] },
  { content: [{ type: "text", text: 4 }, { type: "text", text: JSON.stringify({ data: { b: 3 } }) }] },
  { isError: true, ...text({ data: { a: 1 } }) },
  { isError: true, ...text({ error: "short" }) },
  { isError: true, ...text({ successful: false }) },
  { content: [] },
  {},
  { structuredContent: { successful: true, data: null } },
];
write("payload_of", payloads.map((result) => ({ result, ...attempt(() => clean(composio.payloadOf(result))) })));

// ── httpsUrl ──
const urls = ["https://a.test/x?y=1", "http://a.test", "HTTPS://A.TEST/Path", "ftp://x", "not a url", "", "https://" + "a".repeat(4100), "https:/a.test", "javascript:alert(1)", " https://a.test", "https://a.test ", 5, null, undefined, {}, "https://[::1]/", "https://user:pw@a.test/", "https://a.test/\u00e9"];
write("https_url", urls.map((url) => ({ url: url === undefined ? null : url, ok: composio.httpsUrl(url) })));

// ── connectionResults ──
const account = (extra) => ({ id: "ca_1", status: "ACTIVE", user_info: { email: "a@b.test" }, ...extra });
const results = [
  { results: { gmail: { status: "active", redirect_url: "https://sign.in/x", accounts: [account()] } } },
  { results: { Gmail: { status: "INITIATED", redirectUrl: "https://sign.in/x", connected_account_id: "ca_9", accounts: [account({ id: "ca_2", status: "pending" })] } } },
  { results: { gmail: { status: "initializing", accounts: [account({ id: "ca_2", status: "pending" }), account({ id: "ca_3", status: "pending" })] } } },
  { results: { gmail: { status: "failed", error_message: "  Bad things  ", error: "other" } } },
  { results: { gmail: { status: "expired", error: "e".repeat(300) } } },
  { results: { gmail: { status: "weird" } } },
  { results: { gmail: { status: null }, slack: {} } },
  { results: { gmail: { redirect_url: "http://insecure.test" } } },
  { results: { "bad slug": { status: "active" }, ok_1: { status: "active" }, "": { status: "active" } } },
  { results: [{ toolkit: "gmail", status: "active" }, { name: "Slack", status: "pending" }, { status: "active" }, null, "x", { toolkit: "gmail", status: "failed" }] },
  { results: { gmail: { accounts: [{ id: "x".repeat(201) }, { account_id: "ca_a", alias: "work" }, { id: "ca_b", user_info: { email: "" }, alias: "al" }, { id: "ca_c", user_info: { email: "é".repeat(130) } }, null, 5, { id: 5 }] } } },
  { results: { gmail: { connected_account_id: "x".repeat(201), accounts: [account({ status: "pending" })] } } },
  { results: { gmail: { connected_account_id: "", accounts: [account({ status: "pending" })] } } },
  { results: { gmail: { error_message: "   ", error: "second" } } },
  { results: { gmail: { error_message: 5, error: "  third  " } } },
  { results: { constructor: { status: "active" }, __proto__: { status: "active" }, toString: { status: "active" } } },
  JSON.parse('{"results":{"__proto__":{"status":"active"},"constructor":{"status":"active"},"hasownproperty":{"status":"active"}}}'),
  { results: null },
  { results: "x" },
  {},
  null,
  "x",
];
write("connection_results", results.map((data) => ({ data: clean(data), ok: clean(composio.connectionResults(data)) })));

// ── versions ──
const versions = ["0.0.0", "0.0.1", "0.1.0", "1.0.0", "1.2.3", "1.10.0", "1.9.9", "2.0.0", "10.0.0", "0.10.2", "0.2.10"];
const compare = [];
for (const a of versions) for (const b of versions) compare.push({ a, b, sign: Math.sign(market.compareVersions(a, b)) });
write("compare_versions", compare);
const ranges = ["^1.2.3", "~1.2.3", "1.2.3", "^0.2.3", "~0.2.3", "^0.0.3", "~0.0.3", "^0.0.0", "1.2", "^1.2", ">=1.0.0", "", null, undefined, "^01.2.3", "^1.2.3-beta", " ^1.2.3", "1.2.3 "];
const sat = [];
for (const version of [...versions, "1.2.4", "1.3.0", "0.2.9", "0.3.0", "0.0.4", "01.2.3", "1.2", "", null, undefined, "1.2.3-beta"]) for (const range of ranges) sat.push({ version: version ?? null, range: range ?? null, ok: market.satisfies(version, range) });
write("satisfies", sat);
const refs = ["a@^1.0.0", "my-skill@~0.1.0", "x@1.2.3", "bad", "@1.0.0", "a@", "a@^1", "A@1.0.0", "a_b@1.0.0", "a@1.0.0@2.0.0", " a@1.0.0", "a@1.0.0 ", "a-@1.0.0", "-a@1.0.0", "a".repeat(80) + "@1.0.0", "a".repeat(64) + "@1.0.0", "é@1.0.0", "a.b@1.0.0", 5, null, undefined, {}, ["a@1.0.0"], "a@^0.0.0", "a@~1.2.3"];
write("reference", refs.map((text) => ({ text: text === undefined ? null : text, ok: clean(market.reference(text)) })));

// ── v2Entries ──
const skill = (extra = {}) => ({ name: "pdf-fill", version: "1.2.0", summary: "Fills forms", source: "./skills/pdf-fill", license: "MIT", category: "work", keywords: ["pdf", " forms ", ""], author: "Ann", requires: { tools: ["shell", "node", "shell", "bogus"], optional: ["node", "browser", "x"] }, preview: "skills/pdf-fill/preview.png", ...extra });
const pack = (extra = {}) => ({ name: "office", version: "1.0.0", summary: "Office", skills: ["pdf-fill@^1.0.0", "bad"], plugins: ["calendar@~0.2.0"], ...extra });
const template = (extra = {}) => ({ name: "helper", version: "1.0.0", summary: "A helper", source: "templates/helper.json", ...extra });
const personality = (extra = {}) => ({ name: "calm", version: "1.0.0", summary: "Calm and clear", author: "Bo", category: "work", displayName: "Calm", example: "Hello there", source: "./personalities/calm.md", ...extra });
const hook = (extra = {}) => ({ name: "notify", version: "0.1.0", summary: "Tells me", source: "hooks/notify.json", license: "Apache-2.0", ...extra });
const v2s = [
  { schemaVersion: 2, skills: [skill()], packs: [pack()], templates: [template()], personalities: [personality()], hooks: [hook()] },
  { schemaVersion: 2, skills: [skill(), skill({ version: "2.0.0" }), skill({ name: "other", source: "skills/other", preview: "skills/other/a/../b.png" })] },
  { schemaVersion: 2, skills: [skill({ license: "MIT OR Apache-2.0" }), skill({ name: "b", source: "skills/b", license: "not valid!" }), skill({ name: "c", source: "skills/c", license: undefined })] },
  { schemaVersion: 2, skills: [skill({ source: "skills/other" }), skill({ name: "BAD", source: "skills/BAD" }), skill({ version: "1.2" }), skill({ name: "d", source: "skills/d", preview: "skills/d/pic.gif" }), skill({ name: "e", source: "skills/e", preview: "./skills/e/pic.JPG" })] },
  { schemaVersion: 3, skills: [skill({ category: "Nonsense" }), skill({ name: "f", source: "skills/f", category: "  " }), skill({ name: "g", source: "skills/g", author: { name: "Cy" } }), skill({ name: "h", source: "skills/h", keywords: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n"] })] },
  { schemaVersion: 2, packs: [pack({ skills: [], plugins: [] }), pack({ name: "p2", skills: [], plugins: ["x@1.0.0"] }), pack({ name: "p3", skills: ["bad"], plugins: [] }), pack({ name: "p4", skills: "no" })] },
  { schemaVersion: 2, templates: [template({ source: "templates/other.json" }), template({ name: "t2", source: "./templates/t2.json" }), template({ name: "t3", source: "templates/t3.json", summary: 5 })] },
  { schemaVersion: 2, personalities: [personality({ example: "x".repeat(281) }), personality({ name: "p2", source: "./personalities/p2.md", author: " Bo" }), personality({ name: "p3", source: "./personalities/p3.md", displayName: "a\u200bb" }), personality({ name: "p4", source: "./personalities/p4.md", category: "zzz" }), personality({ name: "p5", source: "./personalities/p5.md", summary: "" })] },
  { schemaVersion: 2, hooks: [hook({ license: "no good!" }), hook({ name: "h2", source: "./hooks/h2.json", license: undefined }), hook({ name: "h3", source: "hooks/other.json" })] },
  { schemaVersion: 1, skills: [skill()] },
  { schemaVersion: 2.5, skills: [skill()] },
  { schemaVersion: "2", skills: [skill()] },
  { skills: [skill()] },
  { schemaVersion: 2 },
  { schemaVersion: 2, skills: "no", packs: null },
  null,
  [],
  { schemaVersion: 2, skills: Array.from({ length: 205 }, (_, i) => skill({ name: "s" + i, source: "skills/s" + i, preview: undefined })) },
  { schemaVersion: 2, skills: [null, 5, "x", [], skill({ summary: "line\u0007" }), skill({ name: "s9", source: "skills/s9", summary: "  tidy  " })] },
];
write("v2_entries", v2s.map((value) => ({ value: clean(value), ok: clean(market.v2Entries(value)) })));

// ── resolveRefs / resolveRequires ──
const index = { a: { name: "a", version: "1.2.0" }, b: { name: "b" }, c: { name: "c", version: "0.3.1" } };
const asMap = (object) => new Map(Object.entries(object));
const refLists = [
  ["a@^1.0.0"], ["a@~1.2.0", "b@^9.0.0"], ["a@^2.0.0"], ["z@1.0.0"], ["bad"], [], null, undefined, ["c@^0.3.0", "a@1.2.0"], ["c@^0.4.0"], [5],
];
write(
  "resolve_refs",
  refLists.flatMap((list) =>
    ["skill", "plugin"].map((kind) => ({ list: list ?? null, kind, index, catalog: "Main", ...attempt(() => clean(market.resolveRefs(list, asMap(index), kind, "Main").map(({ name, range, entry }) => [name, range, entry]))) })),
  ),
);
const v2 = { skills: [{ name: "a", version: "1.2.0" }, { name: "b", version: "1.0.0" }, { name: "c", version: "0.3.1" }], packs: [{ name: "office", version: "1.0.0", skills: ["a@^1.0.0", "c@^0.3.0"], plugins: ["p@^1.0.0"] }, { name: "empty", version: "1.0.0", skills: [], plugins: [] }] };
const plugins = { p: { name: "p", version: "1.4.0" }, q: { name: "q" } };
const requireCases = [
  {}, { skills: ["a@^1.0.0"] }, { skills: ["a@^1.0.0", "b@1.0.0", "a@1.2.0"], plugins: ["p@^1.0.0", "q@^3.0.0"] }, { packs: ["office@1.0.0"] }, { packs: ["office@1.0.0"], skills: ["b@1.0.0"], plugins: ["q@1.0.0"] },
  { packs: ["office@^2.0.0"] }, { packs: ["nope@1.0.0"] }, { skills: ["a@^5.0.0"] }, { plugins: ["p@^2.0.0"] }, { skills: ["x"] }, { packs: ["empty@1.0.0", "office@^1.0.0"] },
];
write("resolve_requires", requireCases.map((requires) => ({ requires, v2, plugins, catalog: "Main", ...attempt(() => clean(((r) => ({ skills: r.skills, plugins: r.plugins, packs: r.packs }))(market.resolveRequires(requires, { skills: v2.skills, packs: v2.packs }, asMap(plugins), "Main")))) })));

// ── toolWarnings, fileDiff ──
const heres = [{ shell: true, node: false, python: false, browser: false, network: true }, { shell: true, node: true, python: true, browser: true, network: true }, { shell: false }, {}];
const needs = [{ tools: ["shell", "node", "python", "browser", "network"] }, { tools: [] }, {}, undefined, null, { tools: ["bogus"] }, { tools: ["node", "node"] }];
write("tool_warnings", heres.flatMap((here) => needs.map((requires) => ({ requires: requires ?? null, here, ok: attempt(() => clean(market.toolWarnings(requires, here))) }))));
const folders = [
  [{}, {}], [{ "a.md": "1" }, {}], [{}, { "a.md": "1" }], [{ "a.md": "1", "b.md": "2" }, { "a.md": "1", "b.md": "3", "c.md": "4" }], [{ "z": "1", "é": "1", "a": "1", "B": "1", "😀": "1", "\uffff": "1" }, { "m": "1" }],
  [{ "z": "1", "é": "1", "a": "1", "B": "1", "😀": "1", "\uffff": "1" }, { "z": "2", "é": "2", "a": "2", "B": "2", "😀": "2", "\uffff": "2", "\u{10000}": "2" }], [{ constructor: "1" }, { constructor: "2", toString: "1" }],
];
write("file_diff", folders.map(([before, after]) => ({ before, after, ok: clean(market.fileDiff(before, after)) })));

// ── The apps table ──
write("catalog_table", [clean(catalogs.CATALOG)]);
write("categories", [clean(catalogs.CATEGORIES)]);
const entries = catalogs.CATALOG;
const stdio = entries.filter((entry) => entry.transport === "stdio");
write("command_line", stdio.map((entry) => ({ id: entry.id, ok: catalogs.commandLine(entry) })));
write("public_entry", entries.map((entry) => ({ id: entry.id, ok: clean(catalogs.publicEntry(entry)) })));
const servers = [];
for (const entry of entries) {
  if (entry.transport === "stdio") {
    servers.push({ id: "s-" + entry.id, name: entry.id, type: "stdio", command: "npx", args: ["-y", entry.package + "@" + entry.version] });
    servers.push({ id: "t-" + entry.id, name: entry.id + "-2", type: "stdio", command: "npx", args: ["--quiet", entry.package] });
    servers.push({ id: "u-" + entry.id, name: entry.id + "-3", type: "stdio", command: "node", args: [entry.package] });
  } else if (entry.url) {
    servers.push({ id: "s-" + entry.id, name: entry.id, type: "http", url: entry.url });
    servers.push({ id: "t-" + entry.id, name: entry.id + "-2", type: "http", url: entry.url.toUpperCase() + "/" });
    servers.push({ id: "p-" + entry.id, name: entry.id + "-3", type: "http", url: entry.url, person: "m1" });
    servers.push({ id: "a-" + entry.id, name: entry.id + "-4", type: "http", url: "https://elsewhere.test/mcp", app: entry.id, person: "m1" });
  }
}
servers.push({ id: "x1", name: "mine", type: "http", url: "not a url" }, { id: "x2", name: "mine2", type: "stdio", command: "npx", args: [] }, { id: "x3", name: "mine3", type: "stdio", command: "npx", args: ["-y", "@scope/pkg@1.0.0"] }, { id: "x4", name: "mine4", type: "sse", url: "https://nowhere.test/sse", app: "gone" });
write("servers", [servers]);
write("server_for", entries.flatMap((entry) => [servers, servers.slice(0, 2), []].map((list, at) => ({ id: entry.id, list: at, ok: (() => { const found = catalogs.serverFor(entry, list); return found ? list.indexOf(found) : null; })() }))));
write("app_of", servers.map((server) => ({ id: server.id, ok: catalogs.appOf(server) ?? null })));
console.log("done");
