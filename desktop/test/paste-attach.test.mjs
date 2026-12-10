// Pasting and dropping files into the message box (src/pasteAttach.ts, desktop/pasted-files.mjs):
// what a paste turns into, what is kept and where, the limits, the words, and the calls' places in
// the rules (the command line's coverage, the owner's device, the preload's list).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Uploads } from "../desktop/link/uploads.mjs";
import { validateAttachments } from "../desktop/canvas.mjs";
import { HERE } from "../desktop/remotehosts.mjs";
import {
  MAX_PASTED_BYTES,
  WINDOW_UPLOADS,
  pastedName,
  pathsFromFileUrls,
  pathsFromPlist,
  readClipboardFilePaths,
  savePastedFile,
} from "../desktop/pasted-files.mjs";
import {
  EMPTY_FILE,
  OPEN_DIALOG,
  PASTE_MAX_BYTES,
  TOO_BIG,
  TOO_MANY_FILES,
  isTextField,
  noFilesWhy,
  planPaste,
  takesLoosePaste,
} from "../src/pasteAttach.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const file = (name, type, size, path = "") => ({ name, type, size, path });
const png = (n = 1) => file("image.png", "image/png", 1000 * n);

function store(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "paste-"));
  const uploads = new Uploads({ dir, ...options });
  t.after(() => {
    uploads.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, uploads };
}

// ── What a paste turns into ──

test("a screenshot with nothing else on the clipboard becomes one saved attachment", () => {
  const plan = planPaste({ files: [png()], text: "", listsFiles: true }, 10);
  assert.equal(plan.handle, true);
  assert.deepEqual(plan.steps, [{ kind: "data", index: 0 }]);
  assert.equal(plan.message, "");
});

test("text is left to the browser, also when an app adds a rendered picture of that text", () => {
  assert.equal(planPaste({ files: [], text: "hello", listsFiles: false }, 10).handle, false);
  const both = planPaste({ files: [png()], text: "some copied words", listsFiles: true }, 10);
  assert.equal(both.handle, false);
  assert.deepEqual(both.steps, []);
});

test("a file copied in a file manager attaches by its path even though its name is on the clipboard as text", () => {
  const plan = planPaste({ files: [file("report.pdf", "application/pdf", 5000, "/Users/a/report.pdf")], text: "report.pdf", listsFiles: true }, 10);
  assert.equal(plan.handle, true);
  assert.deepEqual(plan.steps, [{ kind: "path", name: "report.pdf", path: "/Users/a/report.pdf" }]);
});

test("pieces in memory beside a copied file's path are only its preview and are not attached again", () => {
  const plan = planPaste({ files: [file("a.png", "image/png", 40, "/Users/a/a.png"), png()], text: "a.png", listsFiles: true }, 10);
  assert.deepEqual(plan.steps, [{ kind: "path", name: "a.png", path: "/Users/a/a.png" }]);
});

test("several files attach in the order they came, paths and data mixed", () => {
  const plan = planPaste({ files: [png(1), file("clip.mov", "video/quicktime", 9000, "/v/clip.mov"), png(2), file("song.mp3", "audio/mpeg", 3000)], text: "", listsFiles: true }, 10);
  assert.deepEqual(
    plan.steps.map((s) => (s.kind === "path" ? s.path : s.index)),
    [0, "/v/clip.mov", 2, 3],
  );
});

test("media and other types follow the menu's rule: none is refused for its type", () => {
  const plan = planPaste({ files: [file("x.mp4", "video/mp4", 10), file("y.wav", "audio/wav", 10), file("z.bin", "", 10), file("d.zip", "application/zip", 10)], text: "", listsFiles: true }, 10);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.message, "");
});

test("more files than the message has room for: the first ones attach and the menu's words say why", () => {
  const many = Array.from({ length: 12 }, () => png());
  const plan = planPaste({ files: many, text: "", listsFiles: true }, 10);
  assert.equal(plan.steps.length, 10);
  assert.equal(plan.message, TOO_MANY_FILES);
  assert.equal(TOO_MANY_FILES, "Attach up to 10 files at a time.");
  const some = planPaste({ files: many.slice(0, 3), text: "", listsFiles: true }, 2);
  assert.equal(some.steps.length, 2);
  assert.equal(some.message, TOO_MANY_FILES);
  assert.equal(planPaste({ files: [png()], text: "", listsFiles: true }, 0).steps.length, 0);
});

test("an empty or over-size piece of data is refused in words, and the rest still attach", () => {
  const empty = planPaste({ files: [file("image.png", "image/png", 0), png()], text: "", listsFiles: true }, 10);
  assert.equal(empty.message, EMPTY_FILE);
  assert.deepEqual(empty.steps, [{ kind: "data", index: 1 }]);
  const big = planPaste({ files: [file("movie.mov", "video/quicktime", PASTE_MAX_BYTES + 1), png()], text: "", listsFiles: true }, 10);
  assert.equal(big.message, TOO_BIG);
  assert.deepEqual(big.steps, [{ kind: "data", index: 1 }]);
  // At the limit exactly is fine.
  assert.equal(planPaste({ files: [file("m.mov", "video/quicktime", PASTE_MAX_BYTES)], text: "", listsFiles: true }, 10).steps.length, 1);
  // A file that has a path is as big as it likes: nothing is copied.
  assert.equal(planPaste({ files: [file("m.mov", "video/quicktime", PASTE_MAX_BYTES * 8, "/v/m.mov")], text: "", listsFiles: true }, 10).steps.length, 1);
});

test("a clipboard that lists files but hands the window none is read in the main process", () => {
  assert.deepEqual(planPaste({ files: [], text: "", listsFiles: true }, 10), { handle: true, steps: [], message: "", fromClipboard: true });
  assert.equal(planPaste({ files: [], text: "", listsFiles: false }, 10).handle, false);
});

test("the words for a chat that takes no files are the menu's own", () => {
  assert.equal(noFilesWhy({ textOnly: true }), "The project chat takes text only. Send files in a thread.");
  assert.equal(noFilesWhy({ group: true }), "Group chats take text only.");
  assert.equal(noFilesWhy({}), "");
  // The same sentences are in the composer's menu path.
  const composer = readFileSync(join(root, "src/Composer.tsx"), "utf8");
  assert.ok(composer.includes("noFilesWhy({ textOnly, group: !!members?.length })"));
  assert.ok(composer.includes("takeData(e.clipboardData)") && composer.includes("takeData(e.dataTransfer, true)"));
});

// ── A paste while the message box is not focused ──

const el = (tagName, extra = {}) => ({ tagName, closest: () => null, ...extra });
const loose = (over = {}) => ({ target: el("BODY"), active: el("BODY"), dialogOpen: false, boxShown: true, carriesFiles: true, defaultPrevented: false, ...over });

test("a paste outside any field goes to the message box and puts the cursor there", () => {
  assert.equal(takesLoosePaste(loose()), true);
  assert.equal(takesLoosePaste(loose({ target: el("DIV"), active: el("BUTTON") })), true);
});

test("a paste is left alone when a field, a dialog or an edited area wants it, or there is nothing to attach", () => {
  assert.equal(takesLoosePaste(loose({ target: el("INPUT") })), false);
  assert.equal(takesLoosePaste(loose({ target: el("TEXTAREA") })), false);
  assert.equal(takesLoosePaste(loose({ active: el("SELECT") })), false);
  assert.equal(takesLoosePaste(loose({ target: el("DIV", { isContentEditable: true }) })), false);
  assert.equal(takesLoosePaste(loose({ target: el("SPAN", { closest: (s) => (s.includes("contenteditable") ? {} : null) }) })), false);
  assert.equal(takesLoosePaste(loose({ dialogOpen: true })), false);
  assert.equal(takesLoosePaste(loose({ target: el("P", { closest: (s) => (s.includes("dialog") ? {} : null) }) })), false);
  assert.equal(takesLoosePaste(loose({ boxShown: false })), false);
  assert.equal(takesLoosePaste(loose({ carriesFiles: false })), false);
  assert.equal(takesLoosePaste(loose({ defaultPrevented: true })), false);
  assert.equal(isTextField(null), false);
  assert.ok(OPEN_DIALOG.includes("dialog"));
});

// ── Names ──

test("data with no name gets a safe one with the date, and a real name is kept", () => {
  const when = new Date(2026, 11, 9, 22, 41, 7);
  assert.equal(pastedName("image.png", "image/png", when), "Pasted image 2026-12-09 at 22.41.07.png");
  assert.equal(pastedName("", "image/jpeg", when), "Pasted image 2026-12-09 at 22.41.07.jpg");
  assert.equal(pastedName(undefined, "video/quicktime", when), "Pasted video 2026-12-09 at 22.41.07.mov");
  assert.equal(pastedName("blob", "audio/mpeg", when), "Pasted audio 2026-12-09 at 22.41.07.mp3");
  assert.equal(pastedName("", "application/octet-stream", when), "Pasted file 2026-12-09 at 22.41.07");
  assert.equal(pastedName("holiday.jpg", "image/jpeg", when), "holiday.jpg");
  assert.equal(pastedName("holiday", "image/jpeg", when), "holiday.jpg");
  assert.equal(pastedName("notes\u0000\u0007.txt", "text/plain", when), "notes.txt");
});

// ── What is kept, and where ──

test("pasted data is kept in the uploads folder, under this window, with a safe name", async (t) => {
  const { dir, uploads } = store(t);
  const saved = await savePastedFile(uploads, { name: "image.png", type: "image/png", bytes: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }, new Date(2026, 11, 9, 22, 41, 7));
  assert.equal(saved.name, "Pasted image 2026-12-09 at 22.41.07.png");
  assert.ok(saved.path.startsWith(join(dir, "uploads", WINDOW_UPLOADS) + "/"));
  assert.ok(saved.path.endsWith("-" + saved.name));
  assert.deepEqual([...readFileSync(saved.path)], [137, 80, 78, 71, 1, 2, 3]);
  assert.equal(statSync(saved.path).mode & 0o777, 0o600);
  // The app's own check for an attachment takes it as a file.
  assert.deepEqual(validateAttachments([saved]).map((a) => [a.name, a.kind]), [[saved.name, "file"]]);
});

test("a name that tries to leave the folder is cut to a file name inside it", async (t) => {
  const { dir, uploads } = store(t);
  const saved = await savePastedFile(uploads, { name: "../../../escape.txt", type: "text/plain", bytes: Buffer.from("x") });
  assert.ok(saved.path.startsWith(join(dir, "uploads", WINDOW_UPLOADS) + "/"));
  assert.ok(!saved.path.includes(".."));
  assert.equal(saved.name, "escape.txt");
  assert.deepEqual(readdirSync(join(dir, "uploads")), [WINDOW_UPLOADS]);
});

test("a page or script is kept as plain bytes, as the store does for a phone's file", async (t) => {
  const { uploads } = store(t);
  const saved = await savePastedFile(uploads, { name: "page.html", type: "text/html", bytes: Buffer.from("<script>1</script>") });
  assert.ok(saved.name.endsWith(".bin"));
});

test("a file bigger than one call is saved in parts and comes back whole", async (t) => {
  const { uploads } = store(t);
  const bytes = Buffer.alloc(7 * 1024 * 1024 + 123, 7);
  bytes[0] = 1;
  bytes[bytes.length - 1] = 2;
  const saved = await savePastedFile(uploads, { name: "big.mov", type: "video/quicktime", bytes });
  assert.equal(statSync(saved.path).size, bytes.length);
  const back = readFileSync(saved.path);
  assert.ok(back.equals(bytes));
});

test("the main process refuses what the window should not have sent", async (t) => {
  const { uploads } = store(t);
  await assert.rejects(savePastedFile(uploads, null), /can't be attached/);
  await assert.rejects(savePastedFile(uploads, { name: "a", type: "image/png", bytes: "not bytes" }), /can't be attached/);
  await assert.rejects(savePastedFile(uploads, { name: "a", type: "image/png", bytes: new Uint8Array(0) }), /empty/);
  await assert.rejects(savePastedFile(uploads, { name: "a", type: "image/png", bytes: { length: 3 } }), /can't be attached/);
  await assert.rejects(savePastedFile(uploads, { name: "a", type: "image/png", bytes: new Uint8Array(MAX_PASTED_BYTES + 1) }), /up to 25 MB/);
  await assert.rejects(savePastedFile(null, { name: "a", type: "image/png", bytes: new Uint8Array(1) }), /isn't ready/);
  // A path the window names is never read: there is no such field.
  const saved = await savePastedFile(uploads, { name: "a.txt", type: "text/plain", bytes: Buffer.from("ok"), path: "/etc/passwd" });
  assert.equal(readFileSync(saved.path, "utf8"), "ok");
});

test("pasted data goes with the store's own limits and clean-up", async (t) => {
  const { uploads } = store(t, { limits: { device: 100, files: 3, step: 8 } });
  const paths = [];
  for (let i = 0; i < 5; i++) paths.push((await savePastedFile(uploads, { name: "n" + i + ".txt", type: "text/plain", bytes: Buffer.alloc(10, i + 1) })).path);
  // Three at most are kept: the oldest give way.
  assert.equal(uploads.files(WINDOW_UPLOADS).length, 3);
  assert.ok(existsSync(paths[4]) && !existsSync(paths[0]));
  // A file older than a week that no chat names goes at the next sweep; one a chat names stays.
  const week = 7 * 24 * 60 * 60_000 + 60_000;
  const old = new Date(Date.now() - week);
  for (const path of paths.slice(2)) if (existsSync(path)) utimesSync(path, old, old);
  uploads.referenced = async (list) => new Set(list.filter((p) => p.endsWith("n3.txt")));
  uploads.sweep();
  await uploads.collecting;
  assert.ok(existsSync(paths[3]) && !existsSync(paths[2]) && !existsSync(paths[4]));
});

// ── Files copied in a file manager ──

test("copied files are read from the system clipboard in each platform's own form", () => {
  const clip = (formats) => ({
    readBuffer: (format) => {
      if (!(format in formats)) throw new Error("no " + format);
      return Buffer.from(formats[format], format === "FileNameW" ? "ucs2" : "utf8");
    },
  });
  const mac = clip({ NSFilenamesPboardType: '<?xml version="1.0"?><plist><array><string>/Users/a/One &amp; Two.png</string><string>/Users/a/b.pdf</string></array></plist>' });
  assert.deepEqual(readClipboardFilePaths(mac, "darwin"), ["/Users/a/One & Two.png", "/Users/a/b.pdf"]);
  assert.deepEqual(readClipboardFilePaths(clip({ "public.file-url": "file:///Users/a/My%20File.png" }), "darwin"), ["/Users/a/My File.png"]);
  // Explorer's name is UTF-16 with a null at its end (a posix-looking path stands in, so this runs on any system).
  assert.deepEqual(readClipboardFilePaths(clip({ FileNameW: "/win/x.png\0" }), "win32"), ["/win/x.png"]);
  assert.deepEqual(readClipboardFilePaths(clip({ "text/uri-list": "# a list\r\nfile:///home/a/x.png\r\nfile:///home/a/y.png\r\nhttps://example.com/\r\n" }), "linux"), ["/home/a/x.png", "/home/a/y.png"]);
  // Nothing readable, a relative path, and too many.
  assert.deepEqual(readClipboardFilePaths(clip({}), "darwin"), []);
  assert.deepEqual(readClipboardFilePaths(clip({ NSFilenamesPboardType: "<string>relative/x.png</string>" }), "darwin"), []);
  const eleven = "<array>" + Array.from({ length: 12 }, (_, i) => "<string>/f/" + i + ".txt</string>").join("") + "</array>";
  assert.equal(readClipboardFilePaths(clip({ NSFilenamesPboardType: eleven }), "darwin").length, 10);
  assert.deepEqual(pathsFromFileUrls(pathToFileURL("/tmp/a b.txt").href + "\n" + "javascript:alert(1)"), ["/tmp/a b.txt"]);
  assert.deepEqual(pathsFromPlist("<string>&lt;x&gt;</string>"), ["<x>"]);
});

// ── The calls' places in the rules ──

test("the two new calls are the window's own: the command line's list, the owner's device and the preload know them", () => {
  const text = readFileSync(join(root, "desktop/terminal/coverage.mjs"), "utf8");
  assert.match(text, /each\("chooseFiles savePastedFile clipboardFiles /);
  assert.ok(HERE.has("savePastedFile") && HERE.has("clipboardFiles"));
  const preload = readFileSync(join(root, "desktop/preload.cjs"), "utf8");
  assert.ok(preload.includes('"savePastedFile"') && preload.includes('"clipboardFiles"'));
  const runtime = readFileSync(join(root, "desktop/runtime.mjs"), "utf8");
  assert.ok(runtime.includes("savePastedFile: async (input) =>") && runtime.includes("clipboardFiles: async () =>"));
});
