// The file explorer's plain logic (src/shared/fileTree.ts), shared with the phone: rows for the list
// from the folder at the top, the folders read so far and what is open; the path bar and the folder
// above; the keyboard; what is remembered per chat; find results; the words of a cut file.
import test from "node:test";
import assert from "node:assert/strict";
import { codeLanguage, crumbs, cutNote, findRows, flattenTree, foldCrumbs, matchRanges, middleEllipsis, parentOf, restoreView, savedView, scopedFileId, toggleExpanded, treeKeyMove } from "../src/shared/fileTree.ts";

const TOP = "/Users/me/app";
const file = (path, more = {}) => ({ name: path.split("/").pop(), path, kind: "file", size: 1, mtime: 1, ...more });
const folder = (path, more = {}) => ({ name: path.split("/").pop(), path, kind: "folder", size: null, mtime: 1, ...more });
const ready = (entries, omitted = 0) => ({ status: "ready", entries, omitted });
const names = (rows) => rows.map((r) => (r.type === "note" ? "note:" + r.text : "  ".repeat(r.depth) + r.name + (r.loading ? " …" : "")));

test("the top folder's entries come first; an open folder shows what it holds once it is read", () => {
  const folders = { [TOP]: ready([folder(TOP + "/src"), folder(TOP + "/dist", { ignored: true }), file(TOP + "/.env", { hidden: true }), file(TOP + "/README.md")]) };
  let expanded = new Set();
  assert.deepEqual(names(flattenTree({ top: TOP, folders, expanded })), ["src", "dist", ".env", "README.md"]);
  expanded = toggleExpanded(expanded, TOP + "/src");
  assert.deepEqual(names(flattenTree({ top: TOP, folders: { ...folders, [TOP + "/src"]: { status: "loading" } }, expanded })), ["src …", "dist", ".env", "README.md"]);
  const read = { ...folders, [TOP + "/src"]: ready([folder(TOP + "/src/ui"), file(TOP + "/src/main.ts")], 3) };
  const rows = flattenTree({ top: TOP, folders: read, expanded });
  assert.deepEqual(names(rows), ["src", "  ui", "  main.ts", "note:3 more not shown", "dist", ".env", "README.md"]);
  assert.equal(rows[0].expanded, true);
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, "keys are unique");
  // A folder that could not be read says so under it, in its own words; an empty one says it is empty.
  const refused = flattenTree({ top: TOP, folders: { ...folders, [TOP + "/src"]: { status: "error", error: "Botkins can't open “src”: the computer doesn't allow it." } }, expanded });
  assert.deepEqual(names(refused).slice(0, 2), ["src", "note:Botkins can't open “src”: the computer doesn't allow it."]);
  assert.equal(refused[1].tone, "error");
  assert.deepEqual(names(flattenTree({ top: TOP, folders: { ...folders, [TOP + "/src"]: ready([]) }, expanded })).slice(0, 2), ["src", "note:Empty folder"]);
  // The top itself not read yet: nothing; not readable: its own note at the top.
  assert.deepEqual(flattenTree({ top: TOP, folders: {}, expanded }), []);
  assert.deepEqual(names(flattenTree({ top: TOP, folders: { [TOP]: { status: "error", error: "That folder can't be read." } }, expanded })), ["note:That folder can't be read."]);
});

test("the path bar runs from the top of the disk, and the folder above stops there", () => {
  assert.deepEqual(crumbs("/Users/me/app"), [{ name: "/", path: "/" }, { name: "Users", path: "/Users" }, { name: "me", path: "/Users/me" }, { name: "app", path: "/Users/me/app" }]);
  assert.deepEqual(crumbs("/"), [{ name: "/", path: "/" }]);
  assert.deepEqual(crumbs("C:\\Users\\me"), [{ name: "C:", path: "C:\\" }, { name: "Users", path: "C:\\Users" }, { name: "me", path: "C:\\Users\\me" }]);
  assert.equal(parentOf("/Users/me/app"), "/Users/me");
  assert.equal(parentOf("/Users"), "/");
  assert.equal(parentOf("/"), null);
  assert.equal(parentOf("C:\\Users"), "C:\\");
  assert.equal(parentOf("C:\\"), null);
  // A long path keeps its first and last folders, with the middle folded.
  const long = crumbs("/a/b/c/d/e/f/g");
  assert.deepEqual(foldCrumbs(long, 4).map((c) => ("hidden" in c ? "…" + c.hidden.length : c.name)), ["/", "…5", "f", "g"]);
  assert.deepEqual(foldCrumbs(crumbs("/a/b"), 4).map((c) => c.name), ["/", "a", "b"]);
});

test("the keyboard moves, opens and closes as a tree does", () => {
  const folders = { [TOP]: ready([folder(TOP + "/src"), file(TOP + "/z.md")]), [TOP + "/src"]: ready([file(TOP + "/src/a.ts")]) };
  const closed = flattenTree({ top: TOP, folders, expanded: new Set() });
  const [src, z] = closed;
  assert.deepEqual(treeKeyMove(closed, src.key, "ArrowDown"), { focus: z.key });
  assert.deepEqual(treeKeyMove(closed, z.key, "ArrowDown"), {}, "the last row stays");
  assert.deepEqual(treeKeyMove(closed, z.key, "ArrowUp"), { focus: src.key });
  assert.deepEqual(treeKeyMove(closed, src.key, "ArrowRight"), { expand: src.key });
  assert.deepEqual(treeKeyMove(closed, src.key, "Enter"), { expand: src.key });
  assert.deepEqual(treeKeyMove(closed, z.key, "Enter"), { open: z.key });
  assert.deepEqual(treeKeyMove(closed, z.key, "Home"), { focus: src.key });
  assert.deepEqual(treeKeyMove(closed, src.key, "End"), { focus: z.key });
  assert.deepEqual(treeKeyMove(closed, undefined, "ArrowDown"), { focus: src.key }, "nothing focused: the first row");
  const open = flattenTree({ top: TOP, folders, expanded: new Set([src.key]) });
  const a = open.find((r) => r.name === "a.ts");
  assert.deepEqual(treeKeyMove(open, src.key, "ArrowRight"), { focus: a.key }, "an open folder: into it");
  assert.deepEqual(treeKeyMove(open, src.key, "ArrowLeft"), { collapse: src.key });
  assert.deepEqual(treeKeyMove(open, a.key, "ArrowLeft"), { focus: src.key }, "a file: up to its folder");
  assert.deepEqual(treeKeyMove(open, a.key, "x"), {});
});

test("where the tree was and what was open are remembered per chat, as a short checked list", () => {
  const view = savedView(TOP, new Set([TOP + "/src", TOP + "/src/ui"]));
  assert.deepEqual(view, { top: TOP, expanded: [TOP + "/src", TOP + "/src/ui"] });
  const back = restoreView(JSON.parse(JSON.stringify(view)));
  assert.equal(back.top, TOP);
  assert.deepEqual([...back.expanded], [TOP + "/src", TOP + "/src/ui"]);
  assert.deepEqual(restoreView("nonsense"), { top: undefined, expanded: new Set() });
  assert.deepEqual(restoreView({ top: "/a/../etc", expanded: [7, "relative", "/x/../y", "C:\\ok"] }), { top: undefined, expanded: new Set(["C:\\ok"]) });
  assert.equal(savedView(TOP, new Set(Array.from({ length: 500 }, (_, i) => TOP + "/d" + i))).expanded.length, 200, "at most 200 open folders are kept");
});

test("find results are a flat list with each one's folder beside it, under the folder searched", () => {
  const rows = findRows({ path: TOP, items: [{ name: "Button.tsx", path: TOP + "/src/ui/Button.tsx", kind: "file" }, { name: "a.ts", path: TOP + "/a.ts", kind: "file" }] });
  assert.deepEqual(rows.map((r) => [r.name, r.folder]), [["Button.tsx", "src/ui"], ["a.ts", ""]]);
  assert.deepEqual(findRows({ path: "C:\\x", items: [{ name: "b.ts", path: "C:\\x\\y\\b.ts", kind: "file" }] }).map((r) => r.folder), ["y"]);
  assert.deepEqual(findRows({ path: "/", items: [{ name: "b.ts", path: "/etc/b.ts", kind: "file" }] }).map((r) => r.folder), ["etc"]);
  assert.deepEqual(matchRanges("btn", "Button.tsx"), [[0, 1], [2, 3], [5, 6]]);
  assert.deepEqual(matchRanges("utt", "Button.tsx"), [[1, 4]]);
  assert.deepEqual(matchRanges("zz", "Button.tsx"), []);
});

test("a chat of another computer reads its files from there; names cut in the middle; code gets its language; a cut file says how much shows", () => {
  assert.equal(scopedFileId("c1", "/x/a.ts"), "/x/a.ts");
  assert.equal(scopedFileId("rh~host%20b~c1", "/x/a.ts"), "rh~host%20b~/x/a.ts");
  const cut = middleEllipsis("a-really-long-component-name.test.tsx", 20);
  assert.equal(cut.length, 20);
  assert.ok(cut.endsWith(".test.tsx") && cut.includes("…"));
  assert.equal(middleEllipsis("short.ts", 20), "short.ts");
  assert.equal(codeLanguage("main.ts"), "typescript");
  assert.equal(codeLanguage("x.mjs"), "javascript");
  assert.equal(codeLanguage("Dockerfile"), "dockerfile");
  assert.equal(codeLanguage("a.toml"), "ini");
  assert.equal(codeLanguage("notes.txt"), undefined);
  assert.equal(cutNote(1000, 1000), null);
  assert.equal(cutNote(64 * 1024, 3 * 1024 * 1024), "Showing the first 64 KB of 3 MB.");
  assert.equal(cutNote(64 * 1024, null), null);
});
