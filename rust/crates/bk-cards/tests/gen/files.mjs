import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactMedia } from "../../../../../desktop/desktop/artifact-media.mjs";
import { absoluteFilePath, fileDetails, nameKind } from "../../../../../desktop/desktop/artifact-files.mjs";
import { safeFileName } from "../../../../../desktop/desktop/artifact-download.mjs";
import { safeName } from "../../../../../desktop/desktop/link/uploads.mjs";
import { byFolderThenName } from "../../../../../desktop/desktop/link/workspace-paths.mjs";
import { rec, recAsync, desktop } from "./lib.mjs";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// `destinations` is not exported; a copy of the module in a temporary folder, with its imports made absolute, shows it.
const source = readFileSync(join(desktop, "artifact-events.mjs"), "utf8").replaceAll(/from "\.\//g, `from "${pathToFileURL(desktop).href}/`) + "\nexport { destinations as destinationsForTest };\n";
const copy = join(realpathSync(mkdtempSync(join(tmpdir(), "bk-cards-events-"))), "artifact-events-copy.mjs");
writeFileSync(copy, source);
const { destinationsForTest, normalizeMedia } = await import(pathToFileURL(copy).href);

const D = realpathSync(mkdtempSync(join(tmpdir(), "bk-cards-files-")));
const put = (path, text = "x") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
put(join(D, "files/chart.png"));
put(join(D, "files/sub/a b.png"));
put(join(D, "files/notes.txt"));
put(join(D, "files/clip.MP4"));
put(join(D, "outside.png"));
mkdirSync(join(D, "files/dir"), { recursive: true });
symlinkSync(join(D, "outside.png"), join(D, "files/link.png"));
const folder = join(D, "files");
const fill = (value) => (typeof value === "string" ? value.replaceAll("{D}", D) : value);
// In JSON a `\` of a Windows path is written twice.
const hide = (value) => JSON.parse(JSON.stringify(value ?? null).replaceAll(JSON.stringify(D).slice(1, -1), "{D}")) ?? undefined;

const texts = [
  "MEDIA: chart.png", "MEDIA:chart.png", "media: chart.png", "**MEDIA:** chart.png", "**media:** chart.png", "**MEDIA: chart.png", "__MEDIA:__ chart.png", "- MEDIA: chart.png",
  "1. MEDIA: chart.png and more", "> media: chart.png.", "`MEDIA: chart.png`", "`MEDIA:chart.png`.", "see `MEDIA: chart.png` now",
  "MEDIA: sub/a b.png", "MEDIA: \"sub/a b.png\"", "MEDIA: 'sub/a b.png' ok", "MEDIA: `sub/a b.png`", "look MEDIA:chart.png, then MEDIA:notes.txt.",
  "MEDIA: {D}/outside.png", "MEDIA: {D}/files/chart.png).", "MEDIA: ../outside.png", "MEDIA: nothere.png", "MEDIA: dir", "MEDIA: link.png", "MEDIA: https://x/y.png",
  "![chart](chart.png)", "![chart](<sub/a b.png>)", "![t](chart.png \"title\")", "![w](https://x/y.png)", "![o]({D}/outside.png)", "![](chart.png) and ![](notes.txt)",
  "```\nMEDIA: chart.png\n```\nMEDIA: chart.png", "~~~\n![a](chart.png)\n~~~", "  ```js\nMEDIA: chart.png\n  ```\nMEDIA: notes.txt",
  "MEDIA: {D}/files/sub/a b.png", "MEDIA: \"{D}/files/sub/a b.png\" caption", "xMEDIA:chart.png", "(MEDIA:chart.png)", "[MEDIA: chart.png]", "“MEDIA:chart.png”", "MEDIA:  chart.png",
  "- **MEDIA:** `chart.png`", "* media: \"chart.png\" tail", "MEDIA: clip.MP4", "line1\nMEDIA: chart.png\nline3\n![x](notes.txt)", "MEDIA: chart.png\r\nMEDIA: notes.txt\r\n",
  "plain text", "", "MEDIA:", "MEDIA: ", "`MEDIA: nothere.png`", "**MEDIA: chart.png**", "Mixed: MEDIA:chart.png and `MEDIA: notes.txt` and ![i](sub/a b.png)",
];
rec("files", "media", texts, (text) => hide(normalizeMedia(fill(text), folder)));

const names = ["a.PNG", "x.mp3", "x.m4v", "clip.MP4", "doc.pdf", "run.log", "main.rs", "types.ts", "a.tsx", "data.jsonl", "noext", "pdf", ".png", ".hidden", "a.", "a..png", "archive.tar.gz", "x.svg", "x.heic", "x.webp", "x.MD", "p.patch", "ño.jpg", "dir/x.png", "a\\b.png", "x.weirdext", "x.tsv", "x.csv", "x.json", "x.xml", "x.docx", "x.opus", "x.ogg", "x.aac", "x.wav", "x.flac", "x.zip", "x.ico", "x.toml", "x.ini", "x.diff", "x.swift", "x.kt", "x.go", "x.jsx"];
rec("files", "kinds", names, (name) => nameKind(name));
rec("files", "folderKind", ["x"], (name) => nameKind(name, true));

const args = [
  ["write_file", { path: "a.txt" }], ["Write", { file_path: "/x/y.md" }], ["Edit", { file_path: "b.ts", old_string: "a" }], ["read_file", { path: "a.txt" }],
  ["str_replace_editor", { command: "view", path: "a" }], ["str_replace_editor", { command: "create", path: "a" }], ["str_replace_based_edit_tool", { command: "undo_edit", path: "a" }],
  ["MultiEdit", { file_path: "m.ts" }], ["edit_file", { filename: "e.txt" }], ["writeFile", { destination: "/d/e" }], ["mkdir", { path: "newdir" }], ["create_directory", { path: "x" }],
  ["NotebookEdit", { notebook_path: "n.ipynb" }], ["apply_patch", { patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** Update File: b.txt\n*** Move to: c.txt\n*** Delete File: d.txt\n*** End Patch" }],
  ["apply_patch", "*** Add File: s.txt\r\n*** Update File: t.txt  \r\n"], ["apply_patch", { input: "*** Add File: i.txt" }], ["apply_patch", { patchText: "*** Update File: p.txt", patch: "*** Add File: no.txt" }],
  ["edit", { changes: [{ kind: "add", path: "c1" }, { kind: "delete", path: "c2" }, { path: "c3" }, { kind: "update" }] }], ["write", { path: "a", file_path: "a", filePath: "b" }],
  ["bash", { command: "echo hi > out.txt", path: "out.txt" }], ["write", null], ["write", {}], ["write", { path: 3, file_path: "" }], ["Run", { path: "x" }], ["", { path: "x" }], ["codex_write", { path: "x" }], ["fs.writeFile", { path: "w" }], ["create_file", { path: "cf" }],
];
rec("files", "destinations", args, ([name, input]) => destinationsForTest(name, input));

const raws = ["/a/b", "/a//b/./c/", "/a/../b", "..", "a/b", "//x/y", "\\\\x\\y", "/a\nb", "/a\rb", "/a\u0000b", "/" + "a".repeat(5000), "/" + "a".repeat(4095), "/é/ü", "/a/b/..c", "/a/..b/c", "/a/b/", "/", "", "C:\\a", "/a\\..\\b", "/a/b\\c", " /a", "~", "~x", 7, null];
rec("files", "absolute", raws, (raw) => { const out = absoluteFilePath(raw); return out === null ? null : out; });

const file = (path) => { const d = fileDetails(path); return d ? { name: d.name, kind: d.kind, mime: d.mime, size: d.size, path: d.path, hasVersion: Boolean(d.version), links: d.links } : null; };
rec("files", "details", ["{D}/files/chart.png", "{D}/files/dir", "{D}/files/link.png", "{D}/files/nothere", "{D}/files/sub/../chart.png", "{D}/files/clip.MP4", "{D}/files/notes.txt", "{D}/files/sub", "relative.png"], (path) => hide(file(fill(path))));

rec("files", "safeFileName", ["a.txt", "../../etc/passwd", "C:\\x\\y.png", "a<b>c:d\"e|f?g*h", "  ..hidden.  ", "...", "", null, undefined, "x".repeat(300), "dir/", "tab\tname", "ñ.txt", "nul"], (name) => safeFileName(name));
rec("files", "safeName", ["a.txt", "../../etc/passwd", "C:\\x\\y.png", "a<b>c:d\"e|f?g*h", "  ..hidden.  ", "...", "", "con.txt", "COM1", "lpt9.x", "aux", "x".repeat(200) + ".png", "é".normalize("NFD") + ".txt", "tab\tname\u007f", "a b ", "ü".repeat(130) + ".md", "dir/", "x.".repeat(100)], (name) => safeName(name));

const order = [["file", "b"], ["file", "a10"], ["file", "a2"], ["folder", "Zed"], ["folder", "alpha"], ["file", "A1"], ["file", "a01"], ["file", "a1"], ["file", "é"], ["file", "e"], ["file", "f"], ["file", "_x"], ["file", "-x"], ["file", ".hidden"], ["file", "1"], ["file", "10"], ["file", "9"], ["file", "x y"], ["file", "x-y"], ["file", "xy"], ["file", "Äb"], ["file", "ab"], ["file", "B"], ["file", "b2.txt"], ["file", "b10.txt"], ["folder", "10"], ["folder", "2"], ["file", "(x)"], ["file", "[x]"], ["file", "~x"], ["file", "#x"], ["file", "&x"]];
rec("files", "order", [order], (rows) => rows.map(([kind, name]) => ({ kind, name })).sort(byFolderThenName).map((row) => row.name));

export async function run() {
  const bytes = 10;
  const headers = [null, "bytes=0-", "bytes=2-5", "bytes=-3", "bytes=5-", "bytes=9-9", "bytes=10-", "bytes=20-30", "bytes=3-1", "bytes=-", "bytes=", "bytes=a-b", "items=0-1", "bytes=0-99", "bytes=-100", "bytes=1-2,4-5", "bytes=-0", "bytes=00-01", "bytes=0 - 1", "BYTES=0-1", "bytes=9007199254740993-", "bytes=0-9007199254740993"];
  await recAsync("files", "ranges", headers, async (header) => {
    const media = new ArtifactMedia("x");
    const url = media.add("video/mp4", bytes, async () => ({}), "v1");
    const response = media.response(new Request(url, header === null ? {} : { headers: { Range: header } }));
    return { status: response.status, headers: Object.fromEntries([...response.headers].sort()) };
  });
  const mimes = ["video/mp4", "Video/X-M4V", "audio/mpeg; codecs=x", " audio/ogg ", "image/png", "video/", "audio/a b", "video/x-matroska", "audio/x+y.z", "", null, "text/plain", "VIDEO/WEBM"];
  await recAsync("files", "mimes", mimes, async (mime) => {
    const media = new ArtifactMedia("x");
    media.add(mime, 4, async () => ({}), "v");
    const url = [...media.entries.keys()][0];
    return media.entries.get(url).mime;
  });
}
