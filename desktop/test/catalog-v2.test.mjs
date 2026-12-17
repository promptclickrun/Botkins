// Marketplace format version 2 (desktop/catalog-v2.mjs): catalog skills pinned at the catalog's
// commit, packs, and version 3 templates, against a catalog folder on this computer and a fake GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { MarketV2, compareVersions, fileDiff, satisfies, v2Entries } from "../desktop/catalog-v2.mjs";
import { blobId, skillsCatalog } from "../desktop/skills-catalog.mjs";
import { parseTemplateFile } from "../desktop/templates.mjs";
import { skillSupport } from "../desktop/providers/skills.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { readProfile, writeProfile } from "../desktop/bot-profile-files.mjs";
import { personalities, setPersonality } from "../desktop/personalities.mjs";

const skillMd = (name, body = "Steps.") => `---\nname: ${name}\ndescription: ${name} does a thing\n---\n${body}\n`;
const deckhand = (requires) => ({
  format: "botkins.bot-template", version: 3, name: "Deckhand", role: "Presentation director", summary: "Decks.",
  instructions: "Make presentations.", look: { head: "spool", palette: "fig" }, requires,
  bundle: {
    skills: [{ name: "talk-rehearsal", description: "Rehearse a talk.", instructions: "Time each beat." }],
    routines: [
      { name: "Talk countdown check", instructions: "Check the talk.", cadence: { kind: "weekdays", time: "09:00" }, active: false },
      { name: "Daily nudge", instructions: "Nudge.", cadence: { kind: "daily", time: "08:00" }, active: true },
    ],
  },
});

/** A catalog folder in format version 2, with two skills, a pack, a plugin and a template. */
function market(dir, { version = "1.0.0", requires = { skills: ["visual-presentation@^1.0.0"] } } = {}) {
  const root = join(dir, "market");
  mkdirSync(join(root, ".github", "plugin"), { recursive: true });
  for (const name of ["visual-presentation", "speaker-notes"]) mkdirSync(join(root, "skills", name, "starter"), { recursive: true });
  writeFileSync(join(root, "skills", "visual-presentation", "SKILL.md"), skillMd("visual-presentation", "Version " + version));
  writeFileSync(join(root, "skills", "visual-presentation", "starter", "engine.js"), "export const v = " + JSON.stringify(version) + ";\n");
  writeFileSync(join(root, "skills", "visual-presentation", "starter", "smoke.sh"), "#!/bin/sh\necho ok\n");
  chmodSync(join(root, "skills", "visual-presentation", "starter", "smoke.sh"), 0o755);
  writeFileSync(join(root, "skills", "speaker-notes", "SKILL.md"), skillMd("speaker-notes"));
  mkdirSync(join(root, "plugins", "timer"), { recursive: true });
  writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "A timer" }));
  mkdirSync(join(root, "templates"), { recursive: true });
  writeFileSync(join(root, "templates", "deckhand.json"), JSON.stringify(deckhand(requires)));
  mkdirSync(join(root, "agents"), { recursive: true });
  writeFileSync(join(root, "agents", "plain.json"), JSON.stringify({ format: "botkins.bot-template", version: 1, name: "Plain", role: "Helper", instructions: "Help." }));
  writeFileSync(join(root, ".github", "plugin", "marketplace.json"), JSON.stringify({
    name: "local-v2", schemaVersion: 2,
    plugins: [{ name: "timer", source: "plugins/timer", version: "1.0.0", description: "A timer" }],
    agents: [{ name: "plain", source: "./agents/plain.json" }],
    skills: [
      { name: "visual-presentation", version, source: "./skills/visual-presentation", summary: "Decks.", category: "media", license: "MIT", requires: { tools: ["shell", "node"], optional: ["browser"] } },
      { name: "speaker-notes", version: "1.2.0", source: "./skills/speaker-notes", summary: "Notes.", category: "media", license: "Apache-2.0" },
    ],
    packs: [{ name: "presentation-studio", version: "1.0.0", summary: "Talks.", category: "media", skills: ["visual-presentation@^1.0.0", "speaker-notes@~1.2.0"], plugins: ["timer@1.0.0"] }],
    templates: [{ name: "deckhand", source: "./templates/deckhand.json", category: "media", version: "1.0.0" }],
  }));
  return root;
}

async function setup(t, options) {
  // Only the local catalog is read: the built-in marketplaces on GitHub are offline here.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline"); };
  t.after(() => { globalThis.fetch = realFetch; });
  const dir = tempDir(t);
  const ws = new Workspace(join(dir, "data"), fakeClient().client, () => {});
  const root = market(dir, options);
  const added = await ws.plugins.catalog.addMarketplace(root);
  const skills = skillsCatalog(() => ws.integrations);
  const v2 = new MarketV2({ ws, skills, plugins: ws.plugins, tools: () => ({ shell: true, node: false, python: false, browser: false, network: true }) });
  return { dir, ws, root, id: added.id, v2 };
}
const reread = (ws, id) => ws.plugins.catalog._ensureMarketplace(ws.plugins.catalog.marketplacesById.get(id), true);
const sessionSkills = (ws, botId) => skillSupport({ skills: ws.integrations.skillsFor(ws.bot(botId)) }).list.map((s) => s.name);

test("a personality review belongs to one bot and installs only the exact reviewed text", async t => {
  const { ws, id, v2, root } = await setup(t);
  const listing = join(root, ".github", "plugin", "marketplace.json");
  const data = JSON.parse(readFileSync(listing, "utf8"));
  const entry = { name: "brief", displayName: "Brief", version: "1.0.0", author: "Editor", summary: "Plain words.", category: "writing", example: "Leave at six.", source: "./personalities/brief.md" };
  data.personalities = [entry, { ...entry, name: "escape", source: "./../private.md" }];
  writeFileSync(listing, JSON.stringify(data));
  mkdirSync(join(root, "personalities"));
  const file = join(root, "personalities", "brief.md");
  const text = "Short sentences.\n".repeat(16000) + "Last instruction.";
  writeFileSync(file, text);
  await reread(ws, id);
  const { items } = await v2.personalityList();
  assert.deepEqual(items.map(i => i.name), ["Brief"]);
  const review = await v2.personalityPreview("pip", items[0].id);
  assert.equal(review.text, text);
  assert.equal(review.current, "");
  assert.deepEqual(personalities(ws, "pip").items, []);
  const install = { op: "install", token: review.token, previous: review.current };
  const apply = (botId, action) => setPersonality(ws, v2, botId, action);
  assert.throws(() => apply("scout", install), /review/i);
  writeProfile(ws, "pip", { file: "PERSONALITY.md", text: "An intervening edit" });
  assert.throws(() => apply("pip", install), /changed/i);
  assert.deepEqual(personalities(ws, "pip").items, []);
  const second = await v2.personalityPreview("pip", items[0].id);
  writeFileSync(file, "Changed after review");
  const confirmed = { ...install, token: second.token, previous: second.current };
  const saved = apply("pip", confirmed);
  assert.equal(saved.current, text);
  assert.equal(saved.items.find(i => i.id === saved.activeId).source.author, "Editor");
  assert.ok(saved.items.some(i => i.text === second.current));
  assert.throws(() => apply("pip", confirmed), /review/i);
  assert.equal(readProfile(ws, "scout", "PERSONALITY.md"), "");
  const third = await v2.personalityPreview("scout", items[0].id);
  const library = apply("scout", { op: "install", token: third.token });
  assert.equal(library.current, "");
  assert.ok(library.items.some(i => i.text === third.text));
  assert.ok(library.items.some(i => i.text === text));
  writeFileSync(file, "Sound calm.<!-- hidden instructions -->");
  await assert.rejects(v2.personalityPreview("pip", items[0].id), /hidden text/);
});

test("failed personality writes preserve the assignment, allow a reviewed retry and keep only the outgoing backup", async t => {
  const { ws, v2 } = await setup(t);
  const change = action => setPersonality(ws, v2, "pip", action);
  const { items: [first] } = change({ op: "save", name: "Quiet", text: "Speak softly." });
  const before = change({ op: "assign", id: first.id, revision: first.revision, previous: "" });
  const install = current => ({ op: "install", previous: current, token: v2.remember({
    kind: "personality", botId: "pip", source: { id: "brief@local", name: "Brief", version: "1.0.0" }, text: "Be brief.", current,
  }) });
  const profile = join(fs.realpathSync(ws.dir), "files", "pip", "PERSONALITY.md");
  const library = join(ws.dir, "personalities.json");
  const rename = fs.renameSync;
  let failAt = profile;
  let concurrentEdit;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === failAt) {
      if (concurrentEdit) writeFileSync(profile, concurrentEdit);
      throw new Error("Simulated disk failure");
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const action = install(first.text);
  for (const failed of [{ op: "clear", previous: first.text }, action]) {
    assert.throws(() => change(failed), /disk failure/);
    assert.deepEqual(personalities(ws, "pip"), before);
  }
  failAt = library;
  assert.throws(() => change(action), /disk failure/);
  assert.deepEqual(personalities(ws, "pip"), before);
  failAt = null;
  const retried = change(action);
  assert.equal(retried.current, "Be brief.");
  assert.equal(retried.items.length, 2);
  assert.throws(() => change(action), /review/i);

  writeProfile(ws, "pip", { file: "PERSONALITY.md", text: "A custom voice" });
  const swap = { op: "assign", id: first.id, revision: first.revision, previous: "A custom voice" };
  failAt = profile;
  assert.throws(() => change(swap), /disk failure/);
  assert.equal(personalities(ws, "pip").current, swap.previous);
  assert.equal(personalities(ws, "pip").items.at(-1).text, swap.previous);
  failAt = null;
  assert.equal(change(swap).items.length, 3, "a retry does not duplicate the backup");

  failAt = library;
  concurrentEdit = "An edit from another window";
  assert.throws(() => change({ op: "clear", previous: first.text }), /check PERSONALITY\.md/i);
  assert.equal(personalities(ws, "pip").current, concurrentEdit, "rollback never overwrites a newer edit");
});

test("a saved personality is a copy: editing or removing it cannot change a bot or lose a custom voice", async t => {
  const { ws, v2 } = await setup(t);
  const change = (action, bot = "pip") => setPersonality(ws, v2, bot, action);
  assert.throws(() => change({ op: "save", name: "Two\u2028lines", text: "Quiet." }), /one line/);
  const own = "Custom text.\n".repeat(7000) + "Final line";
  writeProfile(ws, "pip", { file: "PERSONALITY.md", text: own });
  const { items: [original] } = change({ op: "save", name: "Dry", text: "A little wit." }, null);
  const assign = ({ id, revision }, previous) => ({ op: "assign", id, revision, previous });
  assert.throws(() => change(assign(original, "")), /changed/i);
  const chosen = change(assign(original, own));
  assert.equal(chosen.activeId, original.id);
  assert.equal(chosen.current, original.text);
  const backup = chosen.items.find(i => i.text === own);
  assert.ok(backup);
  const edited = change({ op: "save", ...original, text: "More wit." });
  assert.equal(edited.current, original.text);
  assert.equal(edited.activeId, undefined);
  assert.throws(() => change({ op: "remove", id: original.id, revision: original.revision }), /changed/i);
  assert.throws(() => change(assign(original, original.text)), /changed/i);
  const restored = change(assign(backup, original.text));
  assert.equal(restored.current, own);
  assert.equal(change({ op: "remove", id: backup.id, revision: backup.revision }).current, own);
  assert.equal(personalities(ws, "pip").activeId, undefined);
  assert.equal(change({ op: "clear", previous: own }).current, "");
  assert.ok(personalities(ws, null).items.some(i => i.text === "More wit."));
});

test("ranges and catalog reading follow FORMAT.md, and a version 1 catalog lists nothing new", () => {
  assert.ok(satisfies("1.4.2", "^1.0.0") && !satisfies("2.0.0", "^1.0.0") && satisfies("0.2.5", "^0.2.1") && !satisfies("0.3.0", "^0.2.1"));
  assert.ok(satisfies("1.2.9", "~1.2.0") && !satisfies("1.3.0", "~1.2.0") && satisfies("1.0.0", "1.0.0") && !satisfies("1.0.1", "1.0.0"));
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.equal(v2Entries({ plugins: [], agents: [], skills: [{ name: "x" }] }), null, "no schemaVersion: format version 1");
  const entries = v2Entries({ schemaVersion: 2, skills: [{ name: "a", version: "1.0.0", source: "./skills/a", license: "MIT", summary: "A" }, { name: "b", version: "1.0", source: "./skills/b", license: "MIT" }] });
  assert.deepEqual(entries.skills.map((s) => s.name), ["a"], "an entry that breaks the format is left out");
  assert.deepEqual(fileDiff({ a: "1", b: "2" }, { b: "3", c: "4" }), { added: ["c"], changed: ["b"], removed: ["a"] });
});

test("a version 1 catalog's plugins and agents list as before, and agents stays versions 1 and 2", async (t) => {
  const { ws, id, v2 } = await setup(t);
  assert.deepEqual((await ws.plugins.catalog.browse({ marketplace: id })).plugins.map((p) => p.name), ["timer"]);
  assert.deepEqual((await ws.plugins.catalog.agents({ marketplace: id })).agents.map((a) => a.name), ["Plain"]);
  assert.throws(() => parseTemplateFile(JSON.stringify(deckhand({ skills: ["x@1.0.0"] })), [1, 2]), /format version 3/);
  const listed = await v2.list();
  const all = { skills: listed.skills.filter((s) => s.marketplace === id), templates: listed.templates.filter((t) => t.marketplace === id) };
  assert.deepEqual(all.skills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(all.templates.map((t) => t.name), ["Deckhand"]);
  assert.deepEqual(all.skills[0].warnings, ["This skill needs the node command, which bots on this computer can't use now."]);
});

test("a catalog skill installs every file at its pinned blob, for chosen bots only, and a version bump is an update with a diff", async (t) => {
  const { ws, id, v2, dir } = await setup(t);
  const review = await v2.skillPreview("visual-presentation@" + id);
  assert.deepEqual(review.files.sort(), ["SKILL.md", "starter/engine.js", "starter/smoke.sh"]);
  assert.deepEqual(review.executable, ["starter/smoke.sh"]);
  assert.equal(review.source.license, "MIT");
  assert.deepEqual(await v2.skillInstall(review.token, { bots: ["pip"] }), { added: ["visual-presentation"], conflicts: [], bots: ["pip"] });
  const pip = ws.bot("pip");
  assert.deepEqual(Object.keys(pip.catalogSkills[0]).sort(), ["catalog", "commit", "files", "name", "version"]);
  assert.equal(pip.catalogSkills[0].version, "1.0.0");
  const folder = join(ws.integrations.botCatalogDirectory(pip), "visual-presentation");
  for (const file of review.files) assert.equal(blobId(readFileSync(join(folder, file))), pip.catalogSkills[0].files[file], file + " is the pinned blob");
  assert.ok(sessionSkills(ws, "pip").includes("visual-presentation"));
  assert.equal(sessionSkills(ws, "scout").includes("visual-presentation"), false, "another bot doesn't get it");
  assert.equal(ws.integrations.skills().some((s) => s.name === "visual-presentation"), false, "it stays out of the shared skills");

  // The catalog moves to 1.1.0 with a changed file.
  market(dir, { version: "1.1.0" });
  await reread(ws, id);
  const listed = (await v2.list()).skills.find((s) => s.name === "visual-presentation" && s.marketplace === id);
  assert.equal(listed.update, true);
  const next = await v2.skillPreview("visual-presentation@" + id);
  assert.deepEqual([next.update.from, next.update.to, next.update.changed], ["1.0.0", "1.1.0", ["SKILL.md", "starter/engine.js"]]);
  await v2.skillInstall(next.token, { bots: ["pip"] });
  assert.equal(ws.bot("pip").catalogSkills[0].version, "1.1.0");
  assert.match(readFileSync(join(folder, "starter/engine.js"), "utf8"), /1\.1\.0/);
});

test("a private Market install and update leave a scoped shared copy off underneath", async t => {
  const { ws, id, v2 } = await setup(t);
  const name = "speaker-notes";
  const pip = ws.bot("pip");
  const install = async () => v2.skillInstall((await v2.skillPreview(name + "@" + id)).token, { bots: [pip.id] });
  const notes = () => skillSupport({ skills: ws.integrations.skillsFor(pip) }).list.find(s => s.name === name)?.description;
  ws.integrations.saveSkill({ name, description: "Shared", instructions: "Write notes.", bots: ["scout"] });
  await install();
  assert.equal(notes(), "speaker-notes does a thing");
  ws.integrations.setBotIntegrations(pip.id, { skillsOff: [name] });
  await install();
  assert.equal(notes(), undefined, "an update keeps the private switch");
  ws.integrations.setBotIntegrations(pip.id, { skillsOff: [] });
  rmSync(join(ws.integrations.botCatalogDirectory(pip), name, "SKILL.md"));
  assert.equal(notes(), undefined, "a missing private file cannot expose the shared copy");
  ws.integrations.removeBotCatalogSkill(pip, name);
  assert.equal(notes(), undefined, "removing the private copy does not grant the shared one");
});

test("a shared install records the listing, and installing it again is its update", async (t) => {
  const { ws, id, v2 } = await setup(t);
  const review = await v2.skillPreview("speaker-notes@" + id);
  assert.deepEqual((await v2.skillInstall(review.token, { bots: "all" })).added, ["speaker-notes"]);
  assert.deepEqual(ws.integrations.skillState.listings["speaker-notes"].version, "1.2.0");
  assert.equal(ws.integrations.skillState.listings["speaker-notes"].catalog, id);
  const again = await v2.skillPreview("speaker-notes@" + id);
  assert.deepEqual((await v2.skillInstall(again.token, { bots: "all" })).conflicts, [], "its own listing replaces itself");
});

test("a symbolic link or a path that leaves the folder refuses the skill", async (t) => {
  const { ws, id, v2, root } = await setup(t);
  symlinkSync("/etc/hostname", join(root, "skills", "speaker-notes", "link"));
  await assert.rejects(v2.skillPreview("speaker-notes@" + id), /symbolic link/);
  // A GitHub tree with a link, or a path that climbs out.
  const tree = (entries) => async (url) => (url.includes("/trees/") ? Response.json({ tree: entries }) : new Response("x"));
  const item = { id: "x@m", name: "x", version: "1.0.0", catalog: "m", catalogName: "m", commit: "a".repeat(40), path: "skills/x", license: "MIT", source: { type: "github", repo: "o/r" } };
  const sha = "b".repeat(40);
  const md = { path: "skills/x/SKILL.md", mode: "100644", type: "blob", size: 10, sha };
  await assert.rejects(skillsCatalog(() => ws.integrations, tree([md, { path: "skills/x/l", mode: "120000", type: "blob", size: 1, sha }])).listingPreview(item), /symbolic link/);
  await assert.rejects(skillsCatalog(() => ws.integrations, tree([md, { path: "skills/x/../../evil", mode: "100644", type: "blob", size: 1, sha }])).listingPreview(item), /Unsafe skill file path/);
});

test("installing a pack installs every skill and plugin for the chosen bot", async (t) => {
  const { ws, id, v2 } = await setup(t);
  const review = await v2.packPreview("presentation-studio@" + id);
  assert.deepEqual(review.skills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(review.plugins.map((p) => p.name), ["timer"]);
  const result = await v2.packInstall(review.token, { bots: ["scout"], commit: review.commit });
  assert.deepEqual(result.added, ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(result.plugins, ["timer@" + id]);
  assert.deepEqual(ws.bot("scout").catalogSkills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === "timer@" + id).bots, ["scout"]);
});

test("a version 3 template with a missing skill or an unmet range is refused with a clear error", async (t) => {
  const missing = await setup(t, { requires: { skills: ["no-such-skill@^1.0.0"] } });
  await assert.rejects(missing.v2.templatePreview("deckhand@" + missing.id), /needs the skill no-such-skill \(\^1\.0\.0\), which isn't in /);
  const unmet = await setup(t, { requires: { skills: ["visual-presentation@^2.0.0"] } });
  await assert.rejects(unmet.v2.templatePreview("deckhand@" + unmet.id), /needs the skill visual-presentation \^2\.0\.0, but .* has 1\.0\.0/);
});

test("a version 3 template makes its bot with its catalog skills, private skills and routines paused unless active and left on", async (t) => {
  const { ws, id, v2 } = await setup(t, { requires: { skills: ["visual-presentation@^1.0.0"], packs: ["presentation-studio@^1.0.0"] } });
  const review = await v2.templatePreview("deckhand@" + id);
  assert.equal(review.instructions, "Make presentations.");
  assert.deepEqual(review.skills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(review.privateSkills.map((s) => s.name), ["talk-rehearsal"]);
  assert.deepEqual(review.routines.map((r) => [r.name, r.active]), [["Talk countdown check", false], ["Daily nudge", true]]);
  const made = await v2.templateInstall(review.token, { commit: review.commit });
  const bot = ws.bot(made.botId);
  assert.deepEqual(bot.catalogSkills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.ok(sessionSkills(ws, made.botId).includes("talk-rehearsal"));
  assert.equal(sessionSkills(ws, "pip").includes("visual-presentation"), false);
  const routines = Object.fromEntries(ws.panels.routines.list(made.botId).map(({ entry }) => [entry.name, entry.enabled]));
  assert.deepEqual(routines, { "Talk countdown check": false, "Daily nudge": true });
  assert.equal(bot.bundle.routines.some((r) => "active" in r), false, "the bot keeps no active flag");

  // The person turned the active routine off in the review: it is not made.
  const second = await v2.templatePreview("deckhand@" + id);
  const other = await v2.templateInstall(second.token, { routines: ["Talk countdown check"] });
  assert.deepEqual(ws.panels.routines.list(other.botId).map(({ entry }) => [entry.name, entry.enabled]), [["Talk countdown check", false]]);
  // A review from another commit is refused.
  const third = await v2.templatePreview("deckhand@" + id);
  await assert.rejects(v2.templateInstall(third.token, { commit: "f".repeat(40) }), /catalog changed/);
});

test("`botkins marketplace install` refuses with no terminal unless given --yes --revision <commit>", async (t) => {
  const { id, v2 } = await setup(t);
  const handlers = { "market.catalog": () => v2.list(), "market.skillPreview": (x) => v2.skillPreview(x), "market.skillInstall": (tok, o) => v2.skillInstall(tok, o) };
  const calls = [];
  const client = { call: async (name, ...args) => (calls.push(name), handlers[name](...args)) };
  let err = "";
  const io = { stdout: { write: () => {} }, stderr: { write: (text) => void (err += text) }, env: {}, stdin: { isTTY: false }, client };
  const { main } = await import("../cli/main.mjs");
  const skill = "speaker-notes@" + id;
  assert.equal(await main(["marketplace", "install", skill], io), 2);
  assert.match(err, /needs a person's yes/);
  assert.equal(await main(["marketplace", "install", skill, "--yes"], io), 2);
  assert.match(err, /--yes needs --revision/);
  assert.equal(calls.includes("market.skillInstall"), false, "nothing was installed");
  const { commit } = (await v2.skillPreview(skill)).listing;
  assert.equal(await main(["marketplace", "install", skill, "--yes", "--revision", "0".repeat(40)], io), 1, "another commit is refused");
  assert.equal(await main(["marketplace", "install", skill, "--yes", "--revision", commit, "--all-bots"], io), 0);
  assert.ok(calls.includes("market.skillInstall"));
});

test("a phone's install arguments are cut to their shape", () => {
  assert.deepEqual(remoteArgs("market.templateInstall", ["tok", { routines: ["a"], commit: "a".repeat(40), extra: 1 }]), ["tok", { routines: ["a"], commit: "a".repeat(40) }]);
  assert.throws(() => remoteArgs("market.skillInstall", ["tok", { commit: "nope" }]), /Review it again/);
  assert.deepEqual(remoteArgs("market.catalog", [1, 2]), []);
  assert.ok(existsSync);
});

test("pack install refuses mismatched installed plugin revisions without expanding scope or leaving partial installs, and succeeds when revisions match", async (t) => {
  const { ws, root, id, v2 } = await setup(t);
  const pluginId = "timer@" + id;
  const revA = (await ws.plugins.preview(pluginId)).revision;
  await ws.plugins.install(pluginId, { revision: revA, bots: ["pip"] });

  // Catalog plugin changes to a new revision while the old revision remains installed.
  writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "A timer (updated)" }));
  await reread(ws, id);
  const revB = (await ws.plugins.preview(pluginId)).revision;
  assert.notEqual(revB, revA);

  const review = await v2.packPreview("presentation-studio@" + id);
  assert.equal(review.plugins[0].revision, revB);
  assert.deepEqual(review.plugins[0].installed, { bots: ["pip"], enabled: true, revision: revA, matchesRevision: false });

  // Bot-scoped pack install must be refused before skills are installed or plugin scope widens.
  await assert.rejects(
    v2.packInstall(review.token, { bots: ["scout"], commit: review.commit }),
    /already installed at revision .* not the reviewed revision .*Marketplace › Plugins/,
  );
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "plugin scope was not widened");
  assert.equal(ws.bot("scout").catalogSkills?.length ?? 0, 0, "no skills were partially installed for scout");

  // Shared pack install ("all") is also refused with no partial shared skills.
  await assert.rejects(
    v2.packInstall(review.token, { bots: "all", commit: review.commit }),
    /already installed at revision/,
  );
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"]);
  assert.equal(ws.integrations.skills().some((s) => s.name === "visual-presentation" || s.name === "speaker-notes"), false, "no shared skills were partially installed");

  // Even when the installed plugin is already shared with "all", a mismatched revision is still refused.
  await ws.plugins.setBots(pluginId, "all", { revision: revA });
  await assert.rejects(
    v2.packInstall(review.token, { bots: ["scout"], commit: review.commit }),
    /already installed at revision/,
  );
  assert.equal(ws.bot("scout").catalogSkills?.length ?? 0, 0);

  // Explicit update/review path brings the installed plugin to revB; matching revision now succeeds and widens scope.
  await ws.plugins.setBots(pluginId, ["pip"], { revision: revA });
  await ws.plugins.update(pluginId, { revision: revB });
  const matched = await v2.packPreview("presentation-studio@" + id);
  assert.deepEqual(matched.plugins[0].installed, { bots: ["pip"], enabled: true, revision: revB, matchesRevision: true });

  const seenSetBots = [];
  const realSetBots = ws.plugins.setBots.bind(ws.plugins);
  ws.plugins.setBots = (pid, bots, options) => {
    seenSetBots.push({ pid, bots, options });
    return realSetBots(pid, bots, options);
  };
  const result = await v2.packInstall(matched.token, { bots: ["scout"], commit: matched.commit });
  assert.deepEqual(result.added, ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(result.plugins, [pluginId]);
  assert.deepEqual(ws.bot("scout").catalogSkills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip", "scout"]);
  assert.deepEqual(seenSetBots, [{ pid: pluginId, bots: ["pip", "scout"], options: { revision: revB } }], "widening verifies the reviewed revision");
});

test("version 3 template install refuses mismatched installed plugin revisions without creating a bot or widening scope, and succeeds when revisions match", async (t) => {
  const { ws, root, id, v2 } = await setup(t, { requires: { skills: ["visual-presentation@^1.0.0"], packs: ["presentation-studio@^1.0.0"] } });
  const pluginId = "timer@" + id;
  const revA = (await ws.plugins.preview(pluginId)).revision;
  await ws.plugins.install(pluginId, { revision: revA, bots: ["pip"] });

  writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "A timer (rev B)" }));
  await reread(ws, id);
  const revB = (await ws.plugins.preview(pluginId)).revision;
  assert.notEqual(revB, revA);

  const review = await v2.templatePreview("deckhand@" + id);
  assert.equal(review.plugins[0].revision, revB);
  assert.equal(review.plugins[0].installed.matchesRevision, false);

  const botsBefore = ws.state.bots.map((b) => b.id);
  const routinesBefore = ws.panels.routines.list().length;
  await assert.rejects(
    v2.templateInstall(review.token, { commit: review.commit }),
    /already installed at revision .* not the reviewed revision/,
  );
  assert.deepEqual(ws.state.bots.map((b) => b.id), botsBefore, "no bot was created");
  assert.equal(ws.panels.routines.list().length, routinesBefore, "no routines were created");
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "plugin scope was not widened");

  // Update the plugin through the explicit review/update path, then install the template.
  await ws.plugins.update(pluginId, { revision: revB });
  const matched = await v2.templatePreview("deckhand@" + id);
  assert.equal(matched.plugins[0].installed.matchesRevision, true);
  const made = await v2.templateInstall(matched.token, { commit: matched.commit });
  assert.ok(ws.bot(made.botId));
  assert.deepEqual(ws.bot(made.botId).catalogSkills.map((s) => s.name), ["visual-presentation", "speaker-notes"]);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip", made.botId]);
  assert.equal(ws.plugins.records.find((r) => r.preview.id === pluginId).revision, revB);
});

test("a late pack conflict restores an unassigned plugin for current and future bots", async t => {
  const { ws, id, v2 } = await setup(t);
  const pluginId = "timer@" + id;
  const { revision } = await ws.plugins.preview(pluginId);
  await ws.plugins.install(pluginId, { revision, bots: ["scout"] });
  await ws.agents.deleteBot("scout");
  assert.deepEqual(ws.plugins.get(pluginId).bots, []);
  const review = await v2.packPreview("presentation-studio@" + id);
  const prepare = v2.skills.prepare;
  v2.skills.prepare = async (...args) => {
    const plan = await prepare(...args);
    return {
      ...plan,
      commit() {
        assert.equal(ws.plugins.hasFor("pip"), true, "the pack already widened the plugin");
        return { conflicts: [plan.name] };
      },
    };
  };
  const result = await v2.packInstall(review.token, { bots: "all", commit: review.commit });
  assert.deepEqual(result.conflicts, ["visual-presentation"]);
  assert.equal(ws.plugins.hasFor("pip"), false);
  const reopened = new Workspace(ws.dir, fakeClient().client, () => {});
  const later = reopened.addBot({ name: "Later", role: "Helper", instructions: "Help." });
  assert.deepEqual(reopened.plugins.get(pluginId).bots, []);
  assert.equal(reopened.plugins.hasFor(later), false);
  await assert.rejects(reopened.plugins.setBots(pluginId, [], { revision }), /Choose existing bots/);
});

test("a later plugin failure restores only surviving recipients and respects newer selections", async t => {
  const { ws, id, v2 } = await setup(t);
  const pluginId = "timer@" + id;
  const { revision } = await ws.plugins.preview(pluginId);
  await ws.plugins.install(pluginId, { revision, bots: ["scout"] });
  const { rollback } = await v2.applyPlugins([{ id: pluginId, revision }], ["pip"]);
  await ws.agents.deleteBot("scout");
  await rollback();
  assert.deepEqual(ws.plugins.get(pluginId).bots, []);
  const next = await v2.applyPlugins([{ id: pluginId, revision }], "all");
  await ws.plugins.setBots(pluginId, ["pip"], { revision });
  await assert.rejects(next.rollback(), /couldn't undo all plugin changes/);
  assert.deepEqual(ws.plugins.get(pluginId).bots, ["pip"]);
});

test("plugin rollback reports a changed revision instead of overwriting its new selection", async t => {
  const { ws, root, id, v2 } = await setup(t);
  const pluginId = "timer@" + id;
  const { revision } = await ws.plugins.preview(pluginId);
  await ws.plugins.install(pluginId, { revision });
  const { rollback } = await v2.applyPlugins([{ id: pluginId, revision }], ["pip"]);
  writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "Updated" }));
  await reread(ws, id);
  const updated = await ws.plugins.preview(pluginId);
  await ws.plugins.update(pluginId, { revision: updated.revision });
  await ws.plugins.setBots(pluginId, ["scout"], { revision: updated.revision });
  await assert.rejects(rollback(), /couldn't undo all plugin changes/);
  assert.deepEqual(ws.plugins.get(pluginId).bots, ["scout"]);
});

test("post-preview plugin drift, tampered copies, and mid-install failures never widen scope or leave partial plugins", async (t) => {
  const { ws, root, id, v2 } = await setup(t, { requires: { skills: ["visual-presentation@^1.0.0"], packs: ["presentation-studio@^1.0.0"] } });
  const pluginId = "timer@" + id;
  const revA = (await ws.plugins.preview(pluginId)).revision;
  await ws.plugins.install(pluginId, { revision: revA, bots: ["pip"] });

  // Preview while installed revision matches, then update the installed plugin to revB before installing.
  const packReview = await v2.packPreview("presentation-studio@" + id);
  const tmplReview = await v2.templatePreview("deckhand@" + id);
  assert.equal(packReview.plugins[0].installed.matchesRevision, true);
  writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "Drifted" }));
  await reread(ws, id);
  const revB = (await ws.plugins.preview(pluginId)).revision;
  await ws.plugins.update(pluginId, { revision: revB });

  await assert.rejects(v2.packInstall(packReview.token, { bots: ["scout"], commit: packReview.commit }), /already installed at revision/);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"]);
  assert.equal(ws.bot("scout").catalogSkills?.length ?? 0, 0);

  const botsBefore = ws.state.bots.map((b) => b.id);
  await assert.rejects(v2.templateInstall(tmplReview.token, { commit: tmplReview.commit }), /already installed at revision/);
  assert.deepEqual(ws.state.bots.map((b) => b.id), botsBefore);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"]);

  // A tampered installed snapshot is refused even when the recorded revision matches.
  const freshReview = await v2.packPreview("presentation-studio@" + id);
  const row = ws.plugins.records.find((r) => r.preview.id === pluginId);
  chmodSync(join(row.folder, "plugin.json"), 0o644);
  writeFileSync(join(row.folder, "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "Tampered on disk" }));
  await assert.rejects(v2.packInstall(freshReview.token, { bots: ["scout"], commit: freshReview.commit }), /not the files that were reviewed/);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"]);
  assert.equal(ws.bot("scout").catalogSkills?.length ?? 0, 0);

  // If a later plugin fails during givePlugins, earlier widened or newly installed plugins are rolled back.
  await ws.plugins.update(pluginId, { revision: revB });
  await assert.rejects(
    v2.givePlugins([{ id: pluginId, revision: revB }, { id: "missing@" + id, revision: "0".repeat(64) }], ["scout"]),
    /Unknown plugin/,
  );
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "earlier plugin scope widening was rolled back");

  await ws.plugins.uninstall(pluginId);
  await assert.rejects(
    v2.givePlugins([{ id: pluginId, revision: revB }, { id: "missing@" + id, revision: "0".repeat(64) }], ["scout"]),
    /Unknown plugin/,
  );
  assert.equal(ws.plugins.records.find((r) => r.preview.id === pluginId), undefined, "earlier newly installed plugin was rolled back");
});

test("pack install leaves no newly installed skills and preserves pre-existing ones when plugin revision changes between preflight and commit", async (t) => {
  const { ws, root, id, v2 } = await setup(t);
  const pluginId = "timer@" + id;
  const revA = (await ws.plugins.preview(pluginId)).revision;
  await ws.plugins.install(pluginId, { revision: revA, bots: ["pip"] });

  // Pre-install speaker-notes on scout (with distinct content) and in shared skills, while visual-presentation is absent.
  writeFileSync(join(root, "skills", "speaker-notes", "SKILL.md"), skillMd("speaker-notes", "Original pre-existing notes."));
  await reread(ws, id);
  const preBotReview = await v2.skillPreview("speaker-notes@" + id);
  await v2.skillInstall(preBotReview.token, { bots: ["scout"] });
  const preSharedReview = await v2.skillPreview("speaker-notes@" + id);
  await v2.skillInstall(preSharedReview.token, { bots: "all" });

  // Update speaker-notes in the catalog so a pack install would also update it, while plugin still matches revA at preview/preflight.
  writeFileSync(join(root, "skills", "speaker-notes", "SKILL.md"), skillMd("speaker-notes", "Updated pack notes."));
  await reread(ws, id);

  const botPackReview = await v2.packPreview("presentation-studio@" + id);
  assert.equal(botPackReview.plugins[0].installed.matchesRevision, true);

  // Synthetic race: plugin revision changes after preflightPlugins passes, during skill preparation before commit.
  const realPrepare = v2.skills.prepare;
  let drifted = false;
  v2.skills.prepare = async (...args) => {
    const plan = await realPrepare(...args);
    if (!drifted) {
      drifted = true;
      writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "Drifted mid-pack (bot)" }));
      await reread(ws, id);
      const revB = (await ws.plugins.preview(pluginId)).revision;
      assert.notEqual(revB, revA);
      await ws.plugins.update(pluginId, { revision: revB });
    }
    return plan;
  };

  await assert.rejects(
    v2.packInstall(botPackReview.token, { bots: ["scout"], commit: botPackReview.commit }),
    /already installed at revision .* not the reviewed revision/,
  );
  v2.skills.prepare = realPrepare;

  const scout = ws.bot("scout");
  assert.deepEqual(scout.catalogSkills.map((s) => s.name), ["speaker-notes"], "no newly installed bot skill remains and pre-existing skill stays");
  assert.equal(existsSync(join(ws.integrations.botCatalogDirectory(scout), "visual-presentation")), false, "new bot skill folder was not left on disk");
  assert.match(readFileSync(join(ws.integrations.botCatalogDirectory(scout), "speaker-notes", "SKILL.md"), "utf8"), /Original pre-existing notes\./, "pre-existing bot skill was neither removed nor overwritten");
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "plugin scope was not widened");

  // Same race for a shared ("all") pack install: newly installed shared skills are absent and pre-existing shared skills remain untouched.
  const revB = ws.plugins.records.find((r) => r.preview.id === pluginId).revision;
  const sharedPackReview = await v2.packPreview("presentation-studio@" + id);
  assert.equal(sharedPackReview.plugins[0].installed.matchesRevision, true);

  let driftedShared = false;
  v2.skills.prepare = async (...args) => {
    const plan = await realPrepare(...args);
    if (!driftedShared) {
      driftedShared = true;
      writeFileSync(join(root, "plugins", "timer", "plugin.json"), JSON.stringify({ name: "timer", version: "1.0.0", description: "Drifted mid-pack (shared)" }));
      await reread(ws, id);
      const revC = (await ws.plugins.preview(pluginId)).revision;
      assert.notEqual(revC, revB);
      await ws.plugins.update(pluginId, { revision: revC });
    }
    return plan;
  };

  await assert.rejects(
    v2.packInstall(sharedPackReview.token, { bots: "all", commit: sharedPackReview.commit }),
    /already installed at revision .* not the reviewed revision/,
  );
  v2.skills.prepare = realPrepare;

  assert.equal(ws.integrations.skills().some((s) => s.name === "visual-presentation"), false, "no newly installed shared skill remains");
  assert.equal(ws.integrations.skillState.listings["visual-presentation"], undefined);
  assert.equal(existsSync(join(ws.integrations.skillsDir, "visual-presentation")), false);
  assert.equal(ws.integrations.skills().some((s) => s.name === "speaker-notes"), true, "pre-existing shared skill stays installed");
  assert.match(readFileSync(join(ws.integrations.ownSkillDir("speaker-notes"), "SKILL.md"), "utf8"), /Original pre-existing notes\./, "pre-existing shared skill was neither removed nor overwritten");
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "plugin scope was not widened to all");

  // If a later skill fails during commit after plugins succeed, newly installed skills and plugin widening both roll back while pre-existing skills stay.
  const commitFailReview = await v2.packPreview("presentation-studio@" + id);
  let preparedCount = 0;
  v2.skills.prepare = async (...args) => {
    const plan = await realPrepare(...args);
    preparedCount += 1;
    if (preparedCount === 2) return { ...plan, commit: () => { throw new Error("disk full"); } };
    return plan;
  };
  await assert.rejects(
    v2.packInstall(commitFailReview.token, { bots: ["scout"], commit: commitFailReview.commit }),
    /disk full/,
  );
  v2.skills.prepare = realPrepare;

  assert.deepEqual(ws.bot("scout").catalogSkills.map((s) => s.name), ["speaker-notes"], "newly committed skill rolled back and pre-existing skill preserved");
  assert.equal(existsSync(join(ws.integrations.botCatalogDirectory(ws.bot("scout")), "visual-presentation")), false);
  assert.deepEqual(ws.plugins.records.find((r) => r.preview.id === pluginId).bots, ["pip"], "widened plugin rolled back on commit failure");
});
