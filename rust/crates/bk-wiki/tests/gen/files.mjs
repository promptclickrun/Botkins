// What a folder's listing and a find by name answer, and the pure ranking behind them.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { recAsync, rec } from "./lib.mjs";
import { WorkspaceFiles } from "../../../../../desktop/desktop/workspace-files.mjs";
import { byFolderThenName, firstAfter, foldersOf, nameScore, rankFound } from "../../../../../desktop/desktop/link/workspace-paths.mjs";

export const FIND = [["", "a.ts"], ["zzz", "src/app.ts"], ["app.ts", "src/app.ts"], ["app", "src/application.ts"], ["APP", "src/App.tsx"], ["src/app", "src/app.ts"], ["apts", "src/app.ts"], [" a p p ", "x/app"], ["./app", "app"], ["a/b", "a/b/c.ts"], ["ts", "a.ts"], ["é", "dir/École.txt"], ["aa", "a/a/a.txt"], ["x", ""], [null, "a"], ["a", null], ["app", "lib/app/main.ts"], ["app", "src/a-p-p.ts"]];
export const RANK = [
  ["app", [["src/app.ts", "file"], ["src/application.ts", "file"], ["src/myapp.ts", "file"], ["lib/app/main.ts", "file"], ["src/a-p-p.ts", "file"]], 10],
  ["app.ts", [["src/app.ts", "file"], ["src/application.ts", "file"]], 10],
  ["app", Array.from({ length: 30 }, (_, i) => ["f/app" + i + ".ts", "file"]), 5],
  ["x", [["a/x", "folder"], ["b/x", "file"], ["x", "file"], ["xx/y", "folder"]], 50],
  ["", [["a", "file"]], 5], ["a", [], 5],
];

export async function run() {
  rec("files", "nameScore", FIND, ([query, path]) => nameScore(query ?? undefined, path ?? undefined));
  rec("files", "rankFound", RANK, ([query, list, limit]) => rankFound(query, list.map(([path, kind]) => ({ path, kind })), limit));
  rec("files", "foldersOf", [["a/b/c.ts", "a/d.ts", "x.ts", "/abs/p.ts", "a/b/e.ts", "é/ü/x"], [], ["/a/b"], ["a//b"]], (paths) => [...foldersOf(paths)]);
  const rows = [["folder", "Zed"], ["folder", "alpha"], ["file", "b"], ["file", "a10"], ["file", "a2"], ["file", "A1"], ["file", "a01"], ["file", "é"], ["file", "e"], ["file", "_x"], ["file", ".hidden"], ["file", "1"], ["file", "10"], ["file", "9"], ["file", "x y"], ["file", "x-y"], ["file", "Äb"], ["file", "ab"], ["file", "B"], ["folder", "10"], ["folder", "2"], ["file", "(x)"], ["file", "~x"], ["file", "#x"], ["file", "a1"]];
  rec("files", "order", [rows], (list) => list.map(([kind, name]) => ({ kind, name })).sort(byFolderThenName).map((row) => row.name));
  rec("files", "firstAfter", [["file", "b"], ["folder", "alpha"], ["file", "zzz"], ["folder", "zzz"], ["file", "a2"], ["file", ""]].map((after) => ({ after })), ({ after }) => {
    const sorted = rows.map(([kind, name]) => ({ kind, name })).sort(byFolderThenName);
    return firstAfter(sorted, { kind: after[0], name: after[1] });
  });

  const D = realpathSync(mkdtempSync(join(tmpdir(), "bk-wiki-files-")));
  const put = (path, text = "x") => { mkdirSync(dirname(join(D, path)), { recursive: true }); writeFileSync(join(D, path), text); };
  for (const path of ["b-dir/in.txt", "A-dir/in.txt", "a2.txt", "a10.txt", "a01.txt", ".hidden", "readme.md", "src/button.tsx", "src/ButtonGroup.tsx", "node_modules/button/index.js", ".dot/button.txt", "docs/readme.md", "ünï/çode.txt", "a b.txt"]) put(path, "x".repeat(path.length));
  mkdirSync(join(D, "empty"), { recursive: true });
  symlinkSync(D, join(D, "src", "loop"));
  symlinkSync(join(D, "docs"), join(D, "link-to-docs"));
  symlinkSync(join(D, "nowhere"), join(D, "broken"));
  for (let i = 0; i < 12; i++) put("many/f" + String(i).padStart(2, "0") + ".bin", "y".repeat(i));
  const here = (value) => (typeof value === "string" ? value.replaceAll("{D}", D) : value);
  // In each text rather than in the JSON, where a Windows path's `\` is written twice. A path inside the folder is kept with `/`.
  const masked = (text) => {
    const out = text.replaceAll(D, "{D}").replaceAll(basename(D), "{N}").replaceAll(dirname(D), "{T}");
    return out.startsWith("{D}") ? out.split(sep).join("/") : out;
  };
  const hide = (value) => JSON.parse(JSON.stringify(value ?? null), (_, item) => (typeof item === "string" ? masked(item) : item));
  const wipe = (value) => {
    if (Array.isArray(value)) return value.map(wipe);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => !["modified", "mtime"].includes(k)).map(([k, v]) => [k, wipe(v)]));
    return value;
  };
  const files = new WorkspaceFiles({ places: () => ({ start: D, places: [] }), git: join(D, "no-such-git"), home: D });
  const fix = (query) => ({ ...query, ...(query.path && { path: here(query.path) }) });
  await recAsync("files", "list", [
    { chatId: "c", path: "{D}" }, { chatId: "c", path: "{D}", limit: 3 }, { chatId: "c", path: "{D}", offset: 3, limit: 3 }, { chatId: "c", path: "{D}", after: { kind: "folder", name: "b-dir" }, limit: 2 },
    { chatId: "c", path: "{D}", after: { kind: "file", name: "a2.txt" }, limit: 4 }, { chatId: "c", path: "{D}/many", limit: 5 }, { chatId: "c", path: "{D}/many", offset: 5, limit: 5 }, { chatId: "c", path: "{D}/many", offset: 10, limit: 5 },
    { chatId: "c", path: "{D}/src" }, { chatId: "c", path: "{D}/link-to-docs" }, { chatId: "c", path: "{D}/empty" }, { chatId: "c", path: "{D}/docs/readme.md" }, { chatId: "c", path: "{D}/nope" }, { chatId: "c", path: "{D}/ünï" },
    { chatId: "c", path: "relative/x" }, { chatId: "c", path: "{D}/../x" }, { chatId: "c", path: "a\u0000b" }, { chatId: "c", path: 7 }, { chatId: "c" }, { chatId: "c", path: "{D}", limit: 0 }, { chatId: "c", path: "{D}", limit: 5000 },
  ], async (query) => hide(wipe(await files.list(fix(query)))));
  await recAsync("files", "find", [
    { chatId: "c", path: "{D}", query: "button" }, { chatId: "c", path: "{D}", query: "readme" }, { chatId: "c", path: "{D}", query: "docs" }, { chatId: "c", path: "{D}", query: "a/b" }, { chatId: "c", path: "{D}", query: "t", limit: 1 },
    { chatId: "c", path: "{D}", query: "  " }, { chatId: "c", path: "{D}", query: "" }, { chatId: "c", path: "{D}", query: "x".repeat(201) }, { chatId: "c", path: "{D}/docs", query: "read" }, { chatId: "c", path: "{D}", query: "f0", limit: 3 },
    { chatId: "c", path: "{D}", query: "çode" }, { chatId: "c", path: "{D}", query: "zzzzzz" }, { chatId: "c", path: "{D}", query: "b", limit: 500 }, { chatId: "c", path: "{D}/nope", query: "b" }, { chatId: "c", path: "x", query: "b" }, { chatId: "c", path: "{D}", query: 5 },
  ], async (query) => hide(wipe(await files.find(fix(query)))));
}
