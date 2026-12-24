// The wiki, run on the real JavaScript: one script of changes and questions on a fresh wiki, what each answered,
// and every file the wiki holds at the end.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { FIXED_NOW, here, R, rec } from "./lib.mjs";
import { Wiki } from "../../../../../desktop/desktop/wiki.mjs";

/** Takes out the folders that hold nothing: git doesn't keep them, so a checkout wouldn't have them. */
function withoutEmpty(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) withoutEmpty(join(folder, entry.name));
  if (!readdirSync(folder).length) rmSync(folder, { recursive: true });
}

export const PROJECTS = [
  { id: "p-portal", name: "Portal rebuild", description: "New   portal for the site." },
  { id: "p-billing", name: "Billing" },
  { id: "p-acme", name: "Acme" },
];

// One script, replayed by the Rust test. "@current" is the page's present base; "@stale" is not any base.
export const SCRIPT = [
  ["tree"],
  ["page", "WIKI.md"], ["page", "index.md"], ["page", "log.md"], ["page", "nothing.md"], ["page", ".trash/x.md"], ["page", null],
  ["create", { folder: "goals", title: "Acme Corp" }], ["create", { folder: "goals", title: "Acme Corp" }], ["create", { folder: "", title: "Glossary" }],
  ["create", { folder: "goals", title: "Cut churn" }], ["create", { folder: "goals", title: " " }], ["create", { folder: "../x", title: "A" }], ["create", { title: "x".repeat(121) }],
  ["create", { folder: "people", title: "Jo   Lee" }, { by: "Pip", extra: "- Likes email" }], ["create", { folder: "meetings", title: "Q1 / planning: \"kickoff\"" }], ["create", { folder: "projects", title: "$& weird $1 title" }],
  ["page", "goals/acme-corp.md"],
  ["write", "goals/acme-corp.md", "# Acme Corporation\n\nMakes anvils. **Renewal** is in [March](https://example.com).\n\n## Goals\n"],
  ["page", "goals/acme-corp.md"],
  ["write", "notes/untitled-thing.md", "No heading here.\n"], ["page", "notes/untitled-thing.md"],
  ["write", "topics/acme.md", "# Acme\n\nA topic. Makes anvils in Ohio.\n"],
  ["write", "people/jo.md", "# Jo\n\nBuyer at [Acme](../topics/acme.md).\n"],
  ["write", "goals/cut-churn.md", "# Cut churn\n\nFor [Acme](topics/acme.md) and [Jo](/people/jo.md#notes). See [the site](https://acme.example) and ![logo](topics/acme.md).\n"],
  ["write", "projects/portal.md", "# Portal\n\nServes [[Cut churn]] for [[topics/acme|the topic]]. Owner: [[Sam Lee]].\n\n```\n[[Not a link]] [x](topics/acme.md)\n```\n"],
  ["write", "people/sam.md", "# Sam\n\nWorks with [Jo](jo.md) and [Jo again](people/jo.md).\n"],
  ["write", "glossary.md", "# Glossary\n\nSee [Acme](topics/acme.md).\n"],
  ["text", "projects/portal.md"], ["text", "goals/cut-churn.md"], ["text", "people/sam.md"],
  ["page", "goals/cut-churn.md"], ["page", "people/jo.md"], ["page", "topics/acme.md"], ["page", "projects/portal.md"],
  ["write", "topics/_template.md", "# {{title}}\n\nSee [Acme](topics/acme.md).\n"], ["page", "topics/acme.md"],
  ["write", "meetings/2026-03-14-renewal.md", "# Renewal call\n\nAcme wants a three-year renewal.\n"], ["write", "topics/zenith.md", "# Zenith\n\nMakes rockets.\n"],
  ["search", "acme"], ["search", "ACME renewal"], ["search", "submarine"], ["search", "Account owner"], ["search", "  "], ["search", "anvils", 1], ["search", "makes"], ["search", null],
  ["write", "goals/a.md", "# A\n\nOne.\n"],
  ["write", "goals/a.md", "# A\n\nTwo, by a bot.\n", { by: "Pip", note: "raised the target" }],
  ["write", "goals/a.md", "# A\n\nMine.\n", { base: "@stale" }],
  ["write", "goals/a.md", "# A\n\nMine.\n", { base: "@current" }],
  ["history", "goals/a.md"], ["version", "goals/a.md", 1], ["version", "goals/a.md", "../../x"], ["version", "goals/a.md", "1234567890123-nope"], ["restore", "goals/a.md", 1], ["history", "goals/a.md"], ["write", "goals/a.md", "# A\n\nOne.\n"], ["history", "nope/none.md"],
  ...Array.from({ length: 24 }, (_, n) => ["write", "goals/a.md", `# A\n\nEdit ${n}.\n`]), ["history", "goals/a.md"], ["page", "goals/a.md"],
  ["write", "topics/zenith.md", "# Zenith\n\nMakes rockets and [Acme](acme.md).\r\nSecond line.\r\n", { by: "Pip", note: "added  the\nsize " + "x".repeat(300) }],
  ["write", "a.md", "   "], ["write", "a.md", R("", "x", 200001)], ["write", "index.md", "# Mine\n"], ["write", "log.md", "# Mine\n"], ["write", "a.md", null], ["write", "../a.md", "x"], ["write", "WIKI.md", "# Our rules\n\nOurs.\n"],
  ["edit", "topics/acme.md", "Ohio", "Texas"], ["edit", "topics/acme.md", "e", "E"], ["edit", "topics/acme.md", "not there", "x"], ["edit", "topics/acme.md", "", "x"], ["edit", "topics/acme.md", "Texas", "Texas $& and $1"], ["edit", "nope.md", "a", "b"],
  ["createFolder", { parent: "", name: "Key Accounts" }], ["createFolder", { parent: "", name: "key accounts" }], ["createFolder", { parent: "", name: "!!!" }], ["createFolder", { parent: "goals", name: "Q3 Plans" }], ["createFolder", { parent: "a/b/c/d/e", name: "deep" }], ["createFolder", { name: 5 }],
  ["move", "topics/acme.md", "topics/acme-corp"], ["text", "projects/portal.md"], ["text", "people/jo.md"], ["history", "topics/acme-corp.md"],
  ["move", "projects", "work/projects"], ["text", "topics/acme-corp.md"], ["text", "work/projects/portal.md"], ["page", "work/projects/portal.md"],
  ["move", "topics/acme-corp.md", "people/jo.md"], ["move", "work", "work/inner"], ["move", "WIKI.md", "guide.md"], ["move", "nope.md", "x.md"], ["move", "glossary.md", null], ["move", "goals/a.md", "goals/Q3 Plans/a"], ["move", "goals/cut-churn.md", "goals/cut-churn.md"],
  ["remove", "topics/zenith.md"], ["remove", "key-accounts"], ["remove", "WIKI.md"], ["remove", "index.md"], ["remove", "nothing/here.md"], ["remove", "people"], ["text", "index.md"], ["text", "log.md"],
  ["createFor", { kind: "project", id: "p-portal" }], ["createFor", { kind: "project", id: "p-billing" }], ["createFor", { kind: "project", id: "gone" }], ["createFor", { kind: "person", id: "x" }], ["createFor", {}],
  ["page", "projects/portal-rebuild.md"], ["page", "projects/billing.md"], ["create", { folder: "goals", title: "Portal rebuild" }], ["page", "goals/portal-rebuild.md"],
  ["write", "projects/acme.md", "# Acme\n\nMakes anvils.\n"], ["write", "goals/acme-growth.md", "# Acme growth\n\nFor [Acme](projects/acme.md): more anvils.\n"], ["projectPages", "p-acme", ""], ["projectPages", "p-acme", "growth"], ["projectPages", "p-billing", ""],
  ["tree"],
  ["exportPlan", {}], ["exportPlan", { scope: "all" }], ["exportPlan", { scope: "folder", path: "goals" }], ["exportPlan", { scope: "page", path: "goals/acme-growth.md" }], ["exportPlan", { scope: "page", path: "nope.md" }], ["exportPlan", { scope: "bogus" }],
  ["exportPages", ["goals/acme-growth.md", "projects/acme.md"]], ["exportPages", ["goals"]], ["exportPages", []], ["exportPages", "x"], ["exportPages", ["nope.md"]],
  ["exportFiles", { paths: ["goals/acme-growth.md"], title: "My wiki" }], ["exportFiles", { paths: ["goals"], title: "Goals" }], ["exportFiles", { everything: true }], ["exportFiles", { paths: [] }],
  ["catalog"],
  // Settings between --- lines at the top of a page: not its text, but they may hold its summary.
  ...[
    "", "summary: What our words mean\n", 'summary: "Quoted  words"\n', "summary: 'Single'\n", "summary: \"open quote'\n", 'summary: "\n', 'summary: ""\n', "summary:\n", "summary:   \t\n", "summary: >\n  Folded words\n", "summary: |-2\n  Kept\n", 'summary: ">"\n', "summary: > said so\n",
    "summary:\u00a0odd space\nsummary: the second one\n", "summary:\t tabbed \t\n", " summary: indented\n", "Summary: capital\n", "summary: " + "long words ".repeat(40) + "\n", "summary: **bold** [link](x.md)\n", "summary: one\u2028two\n", "list:\n  - a\nsummary: after a list\n",
  ].flatMap((settings, n) => [["write", `notes/s${n}.md`, "---\ntitle: Settings\n" + settings + "---\n\n# Page " + n + "\n\nIts first line.\n"], ["page", `notes/s${n}.md`]]),
  ...[
    "---\r\nsummary: From Windows\r\n---\r\n# W\r\n\r\nText.\r\n", "\ufeff---\nsummary: With a mark\n---\nText.\n", "---\nsummary: No end\n\nText.\n", "---\n---\nText.\n", "---\n\n---\nText.\n", "---\nsummary: Alone\n---", "---\nsummary: Spaces after\n---  \t\nText.\n", "---\nsummary: Not the end\n---x\nText.\n",
    "\n---\nsummary: Too late\n---\nText.\n", "--- \nsummary: Not a line\n---\nText.\n", "---\nsummary: First\n---\n---\nsummary: Second\n---\nText.\n", "---\n```\nsummary: In a fence\n---\n```\nText.\n",
  ].flatMap((content, n) => [["write", `notes/t${n}.md`, content], ["page", `notes/t${n}.md`]]),
  ["search", "settings"], ["search", "folded"], ["page", "index.md"],
];

export const READ = [
  ["tree"], ["page", "goals/acme-growth.md"], ["page", "work/projects/portal.md"], ["page", "goals/q3-plans/a.md"], ["page", "WIKI.md"], ["page", "index.md"], ["history", "goals/Q3 Plans/a.md"], ["history", "goals/a.md"], ["search", "anvils"], ["search", "acme"],
  ["catalog"], ["text", "index.md"], ["text", "log.md"], ["exportFiles", { everything: true }], ["exportPlan", { scope: "all" }], ["exportPages", ["goals"]], ["projectPages", "p-acme", ""],
];

const norm = (value) => {
  if (typeof value === "string") return value.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "<day>").replace(/\b\d{2}:\d{2}\b/g, "<time>");
  if (Array.isArray(value)) return value.map(norm);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "updatedAt" && k !== "revision").map(([k, v]) => [k, norm(v)]));
  return value;
};

function walk(root, dir = root, out = {}) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(root, path, out);
    else out[relative(root, path).split("\\").join("/")] = readFileSync(path, "utf8");
  }
  return out;
}

export function run() {
  const dir = mkdtempSync(join(tmpdir(), "wiki-gen-"));
  const ws = { dir, state: { projects: PROJECTS, bots: [], chats: [] }, notify() {} };
  const wiki = new Wiki(ws);
  const answerOn = (wiki, step) => {
    const [op, a, b, c] = step;
    const at = (n) => (typeof n === "number" ? wiki.history(a)[n]?.id : n);
    switch (op) {
      case "tree": return wiki.tree();
      case "page": return wiki.page(a ?? undefined);
      case "text": return wiki.text(a);
      case "create": return wiki.create(a, b);
      case "createFor": return wiki.createFor(a);
      case "createFolder": return wiki.createFolder(a);
      case "write": return wiki.write(a, b ?? undefined, { ...c, base: c?.base === "@current" ? wiki.page(a).base : c?.base === "@stale" ? "0000000000000000" : c?.base });
      case "edit": return wiki.edit(a, b, c);
      case "move": return wiki.move(a, b ?? undefined);
      case "remove": return wiki.remove(a);
      case "search": return wiki.search(a ?? undefined, b ? { limit: b } : undefined);
      case "history": return wiki.history(a);
      case "version": return wiki.version(a, at(b));
      case "restore": return wiki.restore(a, at(b));
      case "projectPages": return wiki.projectPages(PROJECTS.find((p) => p.id === a), b);
      case "exportPlan": return wiki.exportPlan(a);
      case "exportPages": return wiki.exportPages(a);
      case "exportFiles": return wiki.exportFiles(b ? { ...a, ...b } : a).map(({ time, ...file }) => file);
      case "catalog": return wiki.catalog();
      default: throw new Error("unknown step " + op);
    }
  };
  // Each step is one case: its input is the step, its output what the JavaScript answered.
  rec("wiki", "script", SCRIPT, (step) => norm(answerOn(wiki, step)));
  rec("wiki", "files", [0], () => norm(walk(join(dir, "wiki"))));
  // The wiki the script left, kept as it is, and what a new JavaScript wiki reads in it.
  rmSync(join(here, "golden/wiki-js"), { recursive: true, force: true });
  cpSync(join(dir, "wiki"), join(here, "golden/wiki-js"), { recursive: true });
  withoutEmpty(join(here, "golden/wiki-js"));
  const fresh = new Wiki({ ...ws, dir: mkdtempSync(join(tmpdir(), "wiki-read-")) });
  rmSync(join(fresh.root), { recursive: true, force: true });
  cpSync(join(here, "golden/wiki-js"), fresh.root, { recursive: true });
  const reader = new Wiki({ ...ws, dir: join(fresh.root, "..") });
  rec("wiki", "read", READ, (step) => norm(answerOn(reader, step)));
}
