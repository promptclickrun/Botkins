// The skills a marketplace lists (skills-catalog.mjs): preview with pinned files, and install, with a network that answers from a table.
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expandDeep, mod, runAsync, shrink as shrinkIt, write } from "./lib.mjs";

const { skillsCatalog, blobId } = await mod("skills-catalog.mjs");
const shrink = (value) => (process.env.BK_FULL ? value : shrinkIt(value));

const ROOT = "/tmp/bk-plugins-golden-skillscat";
const placed = (value) => {
  let out = JSON.stringify(value) ?? "null";
  for (const root of ["/private" + ROOT, ROOT]) out = out.split(root).join("<root>");
  return JSON.parse(out);
};
const sha8 = (bytes) => blobId(bytes).slice(0, 8);

// ── the repositories ──
const skillMd = (name, more = "") => `---\nname: ${name}\ndescription: The ${name} skill\n---\nDo the ${name} things.${more}\n`;
const tree = (files, extra = []) => ({
  tree: Object.entries(files).map(([path, spec]) => {
    const bytes = Buffer.from(spec.content);
    return { path, type: "blob", mode: spec.mode ?? "100644", size: spec.size ?? bytes.length, sha: spec.sha ?? blobId(bytes) };
  }).concat(extra),
});
const net = {};
const gh = (repo) => `https://api.github.com/repos/${repo}/git/`;
const AT = "c".repeat(40);
const repo = (name, files, extra = []) => {
  net[gh(name) + `trees/${AT}?recursive=1`] = { body: tree(files, extra) };
  for (const spec of Object.values(files)) net[gh(name) + "blobs/" + (spec.sha ?? blobId(Buffer.from(spec.content)))] = { body: Buffer.from(spec.content) };
};
const wire = (set) => Object.fromEntries(Object.entries(set).map(([url, entry]) => [url, entry.status ? { status: entry.status } : Buffer.isBuffer(entry.body) ? { text: entry.body.length > 1000 ? `@@repeat:${entry.body.toString()[0]}:${entry.body.length}` : entry.body.toString() } : { body: entry.body }]));

// The catalog of a marketplace, in GitHub and on this computer.
repo("o/cat", {
  "skills/gone/SKILL.md": { content: skillMd("gone") },
  "skills/hub/SKILL.md": { content: skillMd("hub") },
  "skills/hub/extra/x.md": { content: "x" },
  "skills/hub/run.sh": { content: "#!/bin/sh\n", mode: "100755" },
  "skills/mismatch/SKILL.md": { content: skillMd("other-name") },
  "skills/sub/SKILL.md": { content: skillMd("sub") },
  "skills/sub/mod": { content: "", mode: "160000" },
  "skills/huge/SKILL.md": { content: "x", size: 300000 },
  "skills/sizeless/SKILL.md": { content: skillMd("sizeless"), size: 1.5 },
  "skills/linked/SKILL.md": { content: skillMd("linked") },
  "skills/linked/odd": { content: "x", mode: "120000" },
  "skills/odd/SKILL.md": { content: skillMd("odd") },
  "skills/odd/odd.bin": { content: "x", mode: "100664" },
  "skills/count/SKILL.md": { content: skillMd("count") },
  "skills/count/a.bin": { content: "x", size: 7000000 },
  "skills/count/b.bin": { content: "x", size: 7000000 },
  "skills/liar/SKILL.md": { content: skillMd("liar") },
  "skills/swapped/SKILL.md": { content: skillMd("swapped") },
  "skills/swapped/ref.md": { content: "as reviewed" },
}, [{ path: "skills/sub/mod", type: "commit", mode: "160000", sha: "d".repeat(40), size: 0 }]);
// (the submodule row above is a "commit"; replace the blob row that the helper made for it)
net[gh("o/cat") + `trees/${AT}?recursive=1`].body.tree = net[gh("o/cat") + `trees/${AT}?recursive=1`].body.tree.filter((row) => !(row.path === "skills/sub/mod" && row.type === "blob"));
net[gh("o/cat") + "blobs/" + blobId(Buffer.from(skillMd("liar")))] = { body: Buffer.from(skillMd("liar") + "much more than was said") };
net[gh("o/cat") + "blobs/" + blobId(Buffer.from("as reviewed"))] = { body: Buffer.from("as swapped!") };
net[gh("big/skills") + `trees/${AT}?recursive=1`] = { body: { truncated: true, tree: [] } };
net[gh("none/skills") + `trees/${AT}?recursive=1`] = { body: { tree: "no" } };
net[gh("null/skills") + `trees/${AT}?recursive=1`] = { body: "null" };
net[gh("bad/skills") + `trees/${AT}?recursive=1`] = { body: "{ nope" };
net[gh("gone/skills") + `trees/${AT}?recursive=1`] = { status: 404 };

const localFiles = {
  "cat/skills/local-skill/SKILL.md": skillMd("local-skill"),
  "cat/skills/local-skill/docs/guide.md": "guide",
  "cat/skills/local-skill/bin/run.sh": "#!/bin/sh\n",
  "cat/skills/local-skill/.git/config": "ignored",
  "cat/skills/with-link/SKILL.md": skillMd("with-link"),
  "cat/skills/mismatch-local/SKILL.md": skillMd("another"),
  "cat/skills/big-local/SKILL.md": skillMd("big-local"),
  "cat/skills/big-local/data.bin": "@@repeat:x:20",
  "cat/outside.txt": "outside",
};
const exec = ["cat/skills/local-skill/bin/run.sh"];
const links = { "cat/skills/with-link/alias.md": "../../outside.txt", "cat/skills/linkdir": "skills" };

// ── the computer ──
let clock = 9_000_000;
const realNow = Date.now;
Date.now = () => clock;
let calls = [];
const request = async (url, { headers } = {}) => {
  calls.push(`${url} [${headers?.Accept === "application/json" ? "json" : "raw"}]`);
  const entry = net[url];
  if (!entry) return { ok: false, status: 404, body: (async function* () {})() };
  if (entry.status) return { ok: false, status: entry.status, body: (async function* () {})() };
  const body = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body));
  return { ok: true, status: 200, body: (async function* () { if (body.length) yield body; })() };
};
let events = [];
const log = (line) => events.push(line);
const state = { bots: ["b1", "b2"], skills: ["existing-skill"], checkFails: null };
const listings = {};
const listFiles = (files) => [...files.entries()].map(([path, bytes]) => `${path}:${sha8(bytes)}`).join(",");
const integrations = {
  get ws() { return { state: { bots: state.bots.map((id) => ({ id })) }, bot: (id) => ({ id }) }; },
  skillState: { listings },
  skills: () => state.skills.map((name) => ({ name })),
  checkBotCatalogSkill(bot, files, meta) {
    log(`check ${bot.id} ${listFiles(files)} ${JSON.stringify(meta)}`);
    if (state.checkFails) throw new Error(state.checkFails);
  },
  installBotCatalogSkill(bot, files, executable, meta) {
    log(`installBot ${bot.id} ${listFiles(files)} exec=${[...executable].sort().join(",")} ${JSON.stringify(meta)}`);
  },
  changed: () => log("changed"),
  importSkillFolders(folders, replace, enable, standalone, bots) {
    const treeOf = (dir, prefix = "") => readdirSync(dir).sort().flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? treeOf(full, prefix + name + "/") : [`${prefix}${name}:${sha8(readFileSync(full))}:${(statSync(full).mode & 0o111) ? "x" : "-"}`];
    });
    const shown = folders.map((folder) => `${basename(dirname(folder))}/${basename(folder)}[${treeOf(folder).join(",")}]`);
    log(`import ${shown.join(" ")} replace=${JSON.stringify(replace)} enable=${enable} standalone=${[...standalone].map((f) => basename(dirname(f)) + "/" + basename(f)).sort().join(",")} bots=${JSON.stringify(bots)}`);
    return { added: folders.map((folder) => basename(folder)), conflicts: [] };
  },
};
const catalog = skillsCatalog(() => integrations, request);

rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
const lay = (files) => {
  for (const [name, value] of Object.entries(files)) {
    const path = join(ROOT, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, expandDeep(value));
    if (exec.includes(name)) chmodSync(path, 0o755);
  }
};
lay(localFiles);
for (const [name, target] of Object.entries(links)) symlinkSync(target, join(ROOT, name));
const treeUp = (path) => {
  rmSync(path, { recursive: true, force: true });
};

const tokens = [];
const withTokens = (value) => {
  let text = JSON.stringify(value) ?? "null";
  text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (token) => {
    if (!tokens.includes(token)) tokens.push(token);
    return "#tok" + tokens.indexOf(token);
  });
  return JSON.parse(text);
};
const expandArgs = (value) => (typeof value === "string" ? (value === "@@token" ? tokens[tokens.length - 1] : expandDeep(value)) : Array.isArray(value) ? value.map(expandArgs) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandArgs(item)])) : value);
const ops = [];
const step = async (op) => {
  events = [];
  calls = [];
  const record = { ...op };
  if (op.op === "clock") clock = op.at;
  else if (op.op === "state") {
    for (const key of ["bots", "skills", "checkFails"]) if (key in op) state[key] = op[key];
    for (const [name, meta] of Object.entries(op.listings ?? {})) listings[name] = meta;
  } else if (op.op === "file") lay(op.files);
  else if (op.op === "remove") treeUp(join(ROOT, op.path));
  else if (op.op === "net") for (const [url, entry] of Object.entries(op.set)) net[url] = entry.text !== undefined ? { body: Buffer.from(expandDeep(entry.text)) } : entry;
  else if (op.op === "call") {
    const args = expandArgs(op.args ?? []);
    const out = await runAsync(async () => {
      if (op.method === "prepare") {
        const plan = await catalog.prepare(...args);
        return { name: plan.name, conflicts: plan.conflicts };
      }
      return catalog[op.method](...args);
    });
    record.out = withTokens(placed(out.ok !== undefined ? { ok: shrink(out.ok) } : out));
    if (out.ok === undefined) record.out = withTokens(placed(out));
  }
  record.calls = [...calls];
  record.events = placed(events);
  ops.push(record);
};
const call = (method, ...args) => step({ op: "call", method, args });
const local = (more = {}) => ({ id: "cat/local-skill", name: "local-skill", catalog: "localcat", catalogName: "localcat", version: "1.0.0", commit: "e".repeat(40), path: "skills/local-skill", license: "MIT", source: { type: "local", root: join(ROOT, "cat") }, ...more });
const github = (more = {}) => ({ id: "cat/hub", name: "hub", catalog: "ghcat", catalogName: "ghcat", version: "2.0.0", commit: "c".repeat(40), path: "skills/hub", license: "Apache-2.0", author: "Hub Author", source: { type: "github", repo: "o/cat" }, ...more });

await step({ op: "net", set: wire(net) });
// Marketplace listings.
await call("listingPreview", github());
await call("listingPreview", github({ name: "gone", path: "skills/gone", id: "cat/gone" }));
await call("listingPreview", github({ name: "mismatch", path: "skills/mismatch", id: "cat/mismatch" }));
await call("listingPreview", github({ name: "sub", path: "skills/sub", id: "cat/sub" }));
await call("listingPreview", github({ name: "absent", path: "skills/absent", id: "cat/absent" }));
await call("listingPreview", github({ author: undefined, license: undefined }));
await call("listingPreview", github({ commit: "d".repeat(40) }));
for (const name of ["huge", "sizeless", "linked", "odd", "count", "liar"]) await call("listingPreview", github({ name, path: "skills/" + name, id: "cat/" + name }));
for (const source of ["big/skills", "none/skills", "null/skills", "bad/skills", "gone/skills", "no-such/skills"]) await call("listingPreview", github({ source: { type: "github", repo: source } }));
// A file that isn't the reviewed one refuses the install.
await call("listingPreview", github({ name: "swapped", path: "skills/swapped", id: "cat/swapped" }));
await call("install", "@@token", [], { bots: "all" });
await call("listingPreview", local());
await call("listingPreview", local({ name: "mismatch-local", path: "skills/mismatch-local" }));
await call("listingPreview", local({ name: "with-link", path: "skills/with-link" }));
await call("listingPreview", local({ name: "linkdir", path: "linkdir/local-skill" }));
await call("listingPreview", local({ name: "nowhere", path: "skills/nowhere" }));
await call("listingPreview", local({ name: "big-local", path: "skills/big-local" }));
await call("listingPreview", local({ path: "skills/../skills/local-skill" }));
await call("listingPreview", local({ source: { type: "local", root: join(ROOT, "nothing") } }));
// Installs.
await call("install", "no-such-token");
await call("install", "no-such-token", [], { bots: "all" });
await call("listingPreview", local());
await call("install", "@@token");
await call("install", "@@token", [], {});
await call("install", "@@token", [], { bots: [] });
await call("install", "@@token", [], { bots: ["b1", "b9"] });
await call("install", "@@token", [], { bots: [" "] });
await call("install", "@@token", [], { bots: [5] });
await call("install", "@@token", "x", { bots: "all" });
await call("install", "@@token", [5], { bots: "all" });
await call("install", "@@token", null, { bots: "all" });
await call("install", "@@token", [], { bots: "all" });
await call("install", "@@token", ["x"], { bots: ["b1", "b2", "b1"] });
await call("prepare", "@@token", [], { bots: "all" });
await call("install", "@@token", { a: 1 }, { bots: "all" });
await call("install", "@@token", "@@repeat:a:25", { bots: "all" });
// Listings from a catalog folder on this computer.
await step({ op: "state", listings: { "local-skill": {} } });
await call("listingPreview", local());
await call("install", "@@token", [], { bots: "all" });
await step({ op: "file", files: { "cat/skills/local-skill/docs/guide.md": "changed after the review" } });
await call("install", "@@token", [], { bots: "all" });
await call("listingPreview", local());
await step({ op: "state", skills: ["existing-skill", "local-skill"] });
await call("prepare", "@@token", [], { bots: "all" });
await call("install", "@@token", [], { bots: "all" });
await call("install", "@@token", ["local-skill"], { bots: "all" });
await step({ op: "state", skills: ["existing-skill", "Local Skill"] });
await call("install", "@@token", [], { bots: "all" });
await step({ op: "state", skills: ["existing-skill"], listings: { "local-skill": { catalog: "localcat", name: "local-skill" } } });
await call("install", "@@token", [], { bots: "all" });
await call("listingPreview", local({ catalog: undefined }));
await call("install", "@@token", [], { bots: "all" });
await step({ op: "state", listings: { "local-skill": { catalog: "other" } } });
await call("listingPreview", local());
await call("install", "@@token", [], { bots: "all" });
await call("install", "@@token", [], { bots: ["b1"] });
await step({ op: "state", checkFails: "This bot already has that skill." });
await call("install", "@@token", [], { bots: ["b1", "b2"] });
await step({ op: "state", checkFails: null });
await call("listingPreview", github());
await call("install", "@@token", [], { bots: ["b2"] });
await call("install", "@@token", [], { bots: "all" });
await call("listingPreview", github({ source: { type: "github", repo: "o/cat" }, author: undefined }));
await call("install", "@@token", "x", { bots: "all" });
await step({ op: "clock", at: clock + 11 * 60_000 });
await call("install", "@@token", [], { bots: "all" });

Date.now = realNow;
write("skillscatalog", { root: ROOT, files: localFiles, exec, links, ops });
