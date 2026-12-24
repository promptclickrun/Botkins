// `marketplace`: recipes, the listings, the whole review before a yes, and what each kind installs.
const D = "\u001b[2J\u0007\u202e";
const refuse = { $error: { message: "The service says no.", code: "REFUSED" } };
const dirtied = (value) => JSON.parse(JSON.stringify(value), (key, item) => (typeof item === "string" && !["id", "kind", "status", "token", "reviewToken", "sha256", "next"].includes(key) ? item + D : item));
const recipe = { id: "acme/card", title: "A card with a very long title that goes on and on past the sixty characters kept", version: "1.2.0", author: { name: "Ann", id: "a" }, license: "MIT", minCatalogVersion: 3, tags: ["a", "b"], sha256: "a".repeat(64), bytes: 42, reviewToken: "tok", fallbackText: "Shows a card", description: "d" };
const rows = [recipe, { ...recipe, id: "acme/two", author: "Bob", updateRequired: true }, { ...recipe, id: "acme/three", author: { id: "c" }, delisted: true }, { ...recipe, id: "acme/four", author: undefined, installed: true }, { ...recipe, id: "acme/five", installed: true, updateAvailable: true }];
const list = (name, reply, argv = []) => ({ name: "marketplace recipes list " + name, argv: ["marketplace", "recipes", "list", ...argv], replies: { "market.recipeList": reply } });
const cases = [
  list("rows", { recipes: rows }),
  list("rows json", { recipes: rows }, ["--json"]),
  list("refresh", { recipes: [] }, ["--refresh"]),
  list("empty", {}),
  list("error", { recipes: [], error: "offline" + D }),
  list("dirty", { recipes: dirtied(rows) }),
  list("refused", refuse),
];
const preview = (name, reply, argv = ["acme/card"]) => ({ name: "marketplace recipes preview " + name, argv: ["marketplace", "recipes", "preview", ...argv], replies: { "market.recipePreview": reply } });
cases.push(
  preview("full", recipe),
  preview("json", recipe, ["acme/card", "--json"]),
  preview("version", recipe, ["acme/card", "--version", "1.0.0"]),
  preview("needs update", { ...recipe, updateRequired: true, compatibility: { reason: "Newer host." }, tags: [], fallbackText: "" }),
  preview("needs update quiet", { ...recipe, updateRequired: true, fallbackText: undefined, description: undefined }),
  preview("dirty", dirtied(recipe)),
  preview("refused", refuse),
  preview("usage", recipe, []),
);
const install = (name, reply, argv = [], extra = {}) => ({ name: "marketplace recipes install " + name, argv: ["marketplace", "recipes", "install", "acme/card", ...argv], replies: { "market.recipePreview": reply, "market.recipeInstall": { id: "acme/card", version: "1.2.0", sha256: "a".repeat(64), status: "installed" }, ...extra } });
cases.push(
  install("cannot ask", recipe),
  install("cannot ask json", recipe, ["--json"]),
  install("yes alone", recipe, ["--yes"]),
  install("yes", recipe, ["--yes", "--digest", " " + "A".repeat(64) + " "]),
  install("yes changed", recipe, ["--yes", "--digest", "b".repeat(64)]),
  install("yes updated", recipe, ["--yes", "--digest", "a".repeat(64)], { "market.recipeInstall": { id: "acme/card", version: "2", sha256: "a".repeat(64), status: "updated" } }),
  install("yes unchanged", recipe, ["--yes", "--digest", "a".repeat(64)], { "market.recipeInstall": { id: "acme/card", version: "2", unchanged: true } }),
  install("yes json", recipe, ["--yes", "--digest", "a".repeat(64), "--json"]),
  install("yes version", recipe, ["--yes", "--digest", "a".repeat(64), "--version", "1.2.0"]),
  install("needs update", { ...recipe, updateRequired: true, compatibility: { reason: "Newer host." } }),
  install("no token", { ...recipe, reviewToken: undefined }, ["--yes", "--digest", "a".repeat(64)]),
  install("dirty", dirtied(recipe), ["--yes", "--digest", "a".repeat(64)], { "market.recipeInstall": dirtied({ id: "x", version: "1", sha256: "a".repeat(64) }) }),
  install("refused", recipe, ["--yes", "--digest", "a".repeat(64)], { "market.recipeInstall": refuse }),
  { name: "marketplace recipes install usage", argv: ["marketplace", "recipes", "install"] },
);
const gone = (name, reply, argv = []) => ({ name: "marketplace recipes uninstall " + name, argv: ["marketplace", "recipes", "uninstall", "acme/card", ...argv], replies: { "market.recipeUninstall": reply } });
cases.push(
  gone("cannot ask", { removed: true, id: "acme/card" }),
  gone("yes", { removed: true, id: "acme/card" }, ["--yes"]),
  gone("not there", { removed: false, id: "acme/card" }, ["--yes"]),
  gone("json", { removed: true, id: "acme/card" }, ["--yes", "--json"]),
  gone("dirty", { removed: true, id: "acme/card" + D }, ["--yes"]),
  gone("refused", refuse, ["--yes"]),
  { name: "marketplace recipes uninstall usage", argv: ["marketplace", "recipes", "uninstall"] },
);

const skill = { name: "writer", source: { version: "1.0", license: "MIT" }, files: [1, 2], size: 100, executable: ["run.sh", "x"], listing: { marketplaceName: "Main", commit: "c1", requires: { tools: ["git", "node"], optional: ["jq"] }, warnings: ["careful", "w2"] }, update: { from: "0.9", added: [1], changed: [1, 2], removed: [] }, text: "# Writer\n\nWrites.\n", token: "tk" };
const quietSkill = { name: "s", source: { version: "1", license: "none" }, files: [], size: 0, executable: [], listing: { marketplaceName: "Main", commit: "c1", requires: { tools: [], optional: [] }, warnings: [] }, text: "", token: "tk" };
const plugins = [
  { name: "p", version: "1", installed: { matchesRevision: false }, contents: { mcpServers: [{ name: "w", kind: "remote", url: "https://x.test" }, { name: "l", command: "node", args: ["a", "b c"] }, { name: "m", command: "x" }], hooks: [{ event: "Stop", command: "a" }, { when: "Pre", command: "b" }] } },
  { name: "q", installed: {} },
  { name: "r" },
];
const pack = { name: "Writing", version: "2", marketplaceName: "Main", commit: "c2", summary: "Writes things", skills: [skill, quietSkill], plugins, token: "tk" };
const template = { name: "Editor", version: "1", marketplaceName: "Main", commit: "c3", role: "Edits", summary: "An editor", instructions: "Be kind.\nBe brief.", skills: [quietSkill], privateSkills: [{ name: "ps", description: "d", instructions: "i1\ni2" }], plugins, routines: [{ name: "Daily", cadence: { kind: "daily", time: "09:00" }, active: true, instructions: "go" }, { name: "Weekly", cadence: { kind: "weekly", days: [1, 3], time: "10:00" }, instructions: "go\nnow" }], token: "tk" };
const bareTemplate = { name: "T", version: "1", marketplaceName: "M", commit: "c3", role: "R", instructions: "", skills: [], privateSkills: [], plugins: [], routines: [], token: "tk" };
const catalog = { skills: [{ id: "writer@m", version: "1.0", summary: "Writes", installed: true, update: true }, { id: "s@m", version: "1", summary: "x".repeat(90), installed: true }, { id: "t@m", version: "1" }], packs: [{ id: "pack@m", version: "2", summary: "A pack" }], templates: [{ id: "tpl@m", role: "Edits" }, { id: "tpl2@m", version: "3", summary: "S" }] };
const empty = { skills: [], packs: [], templates: [] };
const replies = (extra = {}) => ({ "market.catalog": catalog, "market.skillPreview": skill, "market.packPreview": pack, "market.templatePreview": template, "market.skillInstall": { added: ["writer"] }, "market.packInstall": { added: ["writer", "s"], plugins: ["p"] }, "market.templateInstall": { botId: "b9" }, "install.targets": (args) => args[0].bots ?? ["me"], ...extra });
const m = (name, argv, extra, more) => ({ name: "marketplace " + name, argv: ["marketplace", ...argv], replies: replies(extra), ...more });
cases.push(
  m("list", ["list"]),
  m("list json", ["list", "--json"]),
  m("list empty", ["list"], { "market.catalog": empty }),
  m("list dirty", ["list"], { "market.catalog": dirtied(catalog) }),
  m("list refused", ["list"], { "market.catalog": refuse }),
  m("list words", ["list", "extra"]),
  m("show skill", ["show", "writer@m"]),
  m("show skill json", ["show", "writer@m", "--json"]),
  m("show quiet skill", ["show", "t@m"], { "market.skillPreview": quietSkill }),
  m("show pack", ["show", "pack@m"]),
  m("show template", ["show", "tpl@m"]),
  m("show bare template", ["show", "tpl@m"], { "market.templatePreview": bareTemplate }),
  m("show dirty skill", ["show", "writer@m"], { "market.skillPreview": dirtied(skill) }),
  m("show dirty pack", ["show", "pack@m"], { "market.packPreview": dirtied(pack) }),
  m("show dirty template", ["show", "tpl@m"], { "market.templatePreview": dirtied(template) }),
  m("show unknown", ["show", "nope@m"]),
  m("show unknown dirty", ["show", "nope\u0007"]),
  m("show refused", ["show", "writer@m"], { "market.skillPreview": refuse }),
  m("show usage", ["show"]),
  m("install cannot ask", ["install", "writer@m"]),
  m("install cannot ask json", ["install", "writer@m", "--json"]),
  m("install yes alone", ["install", "writer@m", "--yes"]),
  m("install skill", ["install", "writer@m", "--yes", "--revision", "c1", "--bot", "Ada"]),
  m("install skill no bots", ["install", "writer@m", "--yes", "--revision", "c1"]),
  m("install skill all", ["install", "writer@m", "--yes", "--revision", "c1", "--all-bots"]),
  m("install skill conflict", ["install", "writer@m", "--yes", "--revision", "c1", "--bot", "Ada"], { "market.skillInstall": { conflicts: ["writer", "x"] } }),
  m("install skill stale", ["install", "writer@m", "--yes", "--revision", "old", "--bot", "Ada"]),
  m("install pack", ["install", "pack@m", "--yes", "--revision", "c2", "--bot", "Ada", "--bot", "Eve"]),
  m("install pack conflict", ["install", "pack@m", "--yes", "--revision", "c2", "--bot", "Ada"], { "market.packInstall": { conflicts: ["writer"] } }),
  m("install template", ["install", "tpl@m", "--yes", "--revision", "c3"]),
  m("install template json", ["install", "tpl@m", "--yes", "--revision", "c3", "--json"]),
  m("install template routines", ["install", "tpl@m", "--yes", "--revision", "c3", "--routine", "Daily", "--routine", "Weekly"]),
  m("install template no routines", ["install", "tpl@m", "--yes", "--revision", "c3", "--no-routines", "--routine", "Daily"]),
  m("install template bots", ["install", "tpl@m", "--yes", "--revision", "c3", "--bot", "Ada"]),
  m("install dirty", ["install", "writer@m", "--yes", "--revision", "c1", "--bot", "Ada"], { "market.skillPreview": dirtied(skill), "market.skillInstall": dirtied({ added: ["writer"] }) }),
  m("install refused", ["install", "writer@m", "--yes", "--revision", "c1", "--bot", "Ada"], { "market.skillInstall": refuse }),
  m("install usage", ["install"]),
);
export default cases;
