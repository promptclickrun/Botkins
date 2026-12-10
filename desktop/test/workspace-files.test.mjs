// A chat's workspace files ("workspace-files-v1", desktop/workspace-files.mjs): a read-only browser that
// opens at the chat's working folder and can go up to the top of the disk. What is held here: where it
// starts and its places; a parent and the top of the disk list; a folder the computer refuses gives
// plain words, and is asked once; ".." and malformed paths are refused; a folder lists folders first,
// capped, hidden entries marked, ignored ones marked from a real git repository; find by name stays in
// its caps and never loops through a link cycle; the link's shape checks; a member is refused; and the
// command line.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { chatPlaces, WorkspaceFiles, WORKSPACE_FILES } from "../desktop/workspace-files.mjs";
import { nameScore, rankFound, WORKSPACE_FILE_METHODS } from "../desktop/link/workspace-paths.mjs";
import { REMOTE_METHODS, remoteArgs } from "../desktop/link/methods.mjs";
import { authorize, TEAM_METHODS } from "../desktop/link/team.mjs";

const folders = [];
test.after(() => {
  for (const dir of folders) {
    try { chmodSync(dir, 0o700); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
const temp = (name) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bk-files-" + name + "-")));
  folders.push(dir);
  return dir;
};
const write = (path, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
const root = parse(tmpdir()).root;

/** A workspace with a project of two folders, a chat in it, a chat with no project, a group chat and a subagent. */
function workspace() {
  const dir = temp("ws");
  const a = temp("a"), b = temp("b"), own = temp("own");
  mkdirSync(join(dir, "files", "bot-1"), { recursive: true });
  const project = { id: "p1", folder: a, folders: [a, b] };
  const chats = [
    { id: "c-project", botId: "bot-1", projectId: "p1" },
    { id: "c-plain", botId: "bot-1" },
    { id: "c-group", botId: "bot-1", botIds: ["bot-1", "bot-2"] },
    { id: "c-sub", botId: "bot-1", subagent: true, folder: own, projectId: "p1" },
  ];
  const ws = {
    dir,
    chat: (id) => chats.find((c) => c.id === id),
    projects: {
      projectOf: (chat) => (chat?.projectId === "p1" ? project : null),
      folderFor: (chat) => (chat.botIds ? null : chat.projectId === "p1" ? project.folder : null),
    },
  };
  return { ws, dir, a, b, own };
}
const home = realpathSync(homedir());
const filesFor = (ws, more = {}) => new WorkspaceFiles({ places: (id) => chatPlaces(ws, id, { home }), ...more });

test("it opens at the chat's working folder, with its project's folders and the home folder as places", async () => {
  const { ws, dir, a, b, own } = workspace();
  const files = filesFor(ws);
  assert.equal(WORKSPACE_FILES, "workspace-files-v1");
  const project = await files.places("c-project");
  assert.equal(project.start, a);
  assert.deepEqual(project.places.map((p) => [p.path, p.kind]), [[a, "working"], [b, "project"], [home, "home"]]);
  assert.equal((await files.places("c-plain")).start, join(dir, "files", "bot-1"), "a chat with no project works in its bot's own folder");
  assert.equal((await files.places("c-group")).start, home, "a group chat with no project starts at home");
  assert.equal((await files.places("c-sub")).start, own, "a subagent works in its own folder");
  await assert.rejects(files.places("nope"), /This chat isn't on this computer/);
  // A place that is gone drops out; without a path, a listing is the start.
  rmSync(b, { recursive: true });
  assert.deepEqual((await files.places("c-project")).places.map((p) => p.path), [a, home]);
  write(join(a, "here.txt"));
  const first = await files.list({ chatId: "c-project" });
  assert.equal(first.path, a);
  assert.deepEqual(first.entries.map((e) => e.name), ["here.txt"]);
  await assert.rejects(files.list({ chatId: "nope", path: a }), /This chat isn't on this computer/);
});

test("it lists the folder above the workspace, and the top of the disk", async () => {
  const { ws, a } = workspace();
  const files = filesFor(ws);
  const here = await files.list({ chatId: "c-project", path: a });
  assert.equal(here.parent, dirname(a));
  const up = await files.list({ chatId: "c-project", path: here.parent });
  assert.ok(up.entries.some((e) => e.path === a && e.kind === "folder"), "the workspace is in the folder above it");
  const top = await files.list({ chatId: "c-project", path: root });
  assert.equal(top.parent, null, "nothing is above the top of the disk");
  assert.equal(top.path, root);
  assert.ok(top.entries.length > 0);
  assert.ok(top.entries.every((e) => e.path === join(root, e.name)));
});

test("a folder lists folders first, then names in natural order; hidden entries are marked; at most the cap", async () => {
  const dir = temp("list");
  write(join(dir, "b.txt"), "hello");
  write(join(dir, "a10.md"));
  write(join(dir, "a2.md"));
  write(join(dir, "Zeta", "inner.js"));
  write(join(dir, "alpha", "x.js"));
  write(join(dir, ".env"), "SECRET=1");
  mkdirSync(join(dir, ".cache"));
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const listed = await files.list({ chatId: "c", path: dir });
  assert.deepEqual(listed.entries.map((e) => e.name), [".cache", "alpha", "Zeta", ".env", "a2.md", "a10.md", "b.txt"]);
  assert.deepEqual(listed.entries.filter((e) => e.hidden).map((e) => e.name), [".cache", ".env"]);
  const b = listed.entries.find((e) => e.name === "b.txt");
  assert.deepEqual([b.kind, b.size, b.path], ["file", 5, join(dir, "b.txt")]);
  assert.ok(b.mtime > 0);
  assert.equal(listed.omitted, 0);
  assert.equal(listed.repo, false);
  const capped = await new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), maxEntries: 3 }).list({ chatId: "c", path: dir });
  assert.deepEqual(capped.entries.map((e) => e.name), [".cache", "alpha", "Zeta"]);
  assert.equal(capped.omitted, 4);
  await assert.rejects(files.list({ chatId: "c", path: join(dir, "b.txt") }), /doesn't exist any more/, "a file is not a folder");
  await assert.rejects(files.list({ chatId: "c", path: join(dir, "gone") }), /doesn't exist any more/);
});

test("a list is one level a page at a time: offset and limit page in the same order, omitted counts what is after", async () => {
  const dir = temp("pages");
  for (let i = 0; i < 25; i++) write(join(dir, "f" + i + ".txt"), "content " + i);
  write(join(dir, "sub", "deep", "far.txt"));
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const whole = (await files.list({ chatId: "c", path: dir })).entries.map((e) => e.name);
  assert.equal(whole.length, 26, "one level: what is in sub is not listed");
  assert.equal(whole[0], "sub");
  const pages = [];
  for (let offset = 0, page; offset === 0 || page.omitted > 0; offset += 10) {
    page = await files.list({ chatId: "c", path: dir, offset, limit: 10 });
    pages.push(page);
  }
  assert.deepEqual(pages.map((p) => [p.entries.length, p.omitted]), [[10, 16], [10, 6], [6, 0]]);
  assert.deepEqual(pages.flatMap((p) => p.entries.map((e) => e.name)), whole, "the pages join up to the whole list");
  assert.deepEqual((await files.list({ chatId: "c", path: dir, offset: 40, limit: 10 })).entries, [], "past the end is empty");
  // A limit over the cap is the cap.
  const capped = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), maxEntries: 5 });
  assert.deepEqual([(await capped.list({ chatId: "c", path: dir, limit: 50 })).entries.length, (await capped.list({ chatId: "c", path: dir, limit: 50 })).omitted], [5, 21]);
  // A file added between pages is in the next read, not lost: the folder changed, so it is read again.
  write(join(dir, "f0a.txt"));
  const after = await files.list({ chatId: "c", path: dir, offset: 1, limit: 3 });
  assert.deepEqual(after.entries.map((e) => e.name), ["f0.txt", "f0a.txt", "f1.txt"]);
});

test("a page after the last entry shown loses nothing when an entry above it goes, and offset still pages", async () => {
  const dir = temp("after");
  for (let i = 0; i < 12; i++) write(join(dir, "f" + String(i).padStart(2, "0") + ".txt"));
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const first = await files.list({ chatId: "c", path: dir, limit: 5 });
  const last = first.entries.at(-1);
  assert.equal(last.name, "f04.txt");
  // Removed and renamed above the last row shown, before Show more.
  rmSync(join(dir, "f01.txt"));
  renameSync(join(dir, "f02.txt"), join(dir, "f02-renamed.txt"));
  const next = await files.list({ chatId: "c", path: dir, after: { kind: last.kind, name: last.name }, limit: 5 });
  assert.deepEqual(next.entries.map((e) => e.name), ["f05.txt", "f06.txt", "f07.txt", "f08.txt", "f09.txt"], "f05 is not skipped");
  assert.equal(next.omitted, 2);
  // The last entry shown is itself gone: the page starts where it would be.
  rmSync(join(dir, "f09.txt"));
  const gone = await files.list({ chatId: "c", path: dir, after: { kind: "file", name: "f09.txt" }, limit: 5 });
  assert.deepEqual(gone.entries.map((e) => e.name), ["f10.txt", "f11.txt"]);
  // Folders come first: after the last folder, the first file.
  write(join(dir, "sub", "x"));
  assert.equal((await files.list({ chatId: "c", path: dir, after: { kind: "folder", name: "sub" }, limit: 1 })).entries[0].name, "f00.txt");
  // An app from before `after` still pages by offset.
  assert.deepEqual((await files.list({ chatId: "c", path: dir, offset: 1, limit: 2 })).entries.map((e) => e.name), ["f00.txt", "f02-renamed.txt"]);
});

test("a read ahead of a click is refused unread for a folder a Mac guards, and a click still reads it", async () => {
  const home = temp("home");
  write(join(home, "Documents", "taxes.pdf"));
  write(join(home, "Code", "app.js"));
  const files = new WorkspaceFiles({ home, platform: "darwin", places: () => ({ start: home, places: [] }) });
  let reads = 0;
  const real = files.readFolder.bind(files);
  files.readFolder = (path) => (reads++, real(path));
  await assert.rejects(files.list({ chatId: "c", path: join(home, "Documents"), prefetch: true }), /read when it is opened/);
  await assert.rejects(files.list({ chatId: "c", path: join(home, "Documents", "deeper"), prefetch: true }), /read when it is opened/);
  symlinkSync(join(home, "Documents"), join(home, "Code", "docs-link"));
  await assert.rejects(files.list({ chatId: "c", path: join(home, "Code", "docs-link"), prefetch: true }), /read when it is opened/, "a link into a guarded folder is refused too");
  assert.equal(reads, 0, "nothing was read, so the system asks nothing");
  assert.equal((await files.list({ chatId: "c", path: join(home, "Code"), prefetch: true })).entries.length, 2, "an ordinary folder is read ahead");
  assert.equal((await files.list({ chatId: "c", path: join(home, "Documents") })).entries.length, 1, "a click reads it as before");
});

test("a chat's own places read ahead inside a guarded folder (Botkins' data in ~/Library, a project in ~/Documents)", async () => {
  const home = realpathSync(temp("home-own"));
  const data = join(home, "Library", "Application Support", "Botkins", "chats", "c1");
  write(join(data, "notes", "a.md"));
  write(join(home, "Documents", "proj", "src", "x.js"));
  write(join(home, "Documents", "private", "y.txt"));
  const files = new WorkspaceFiles({ home, platform: "darwin", places: () => ({ start: data, places: [{ path: join(home, "Documents", "proj"), kind: "project" }] }) });
  assert.equal((await files.list({ chatId: "c", path: join(data, "notes"), prefetch: true })).entries.length, 1, "the chat's start folder, under ~/Library");
  assert.equal((await files.list({ chatId: "c", path: join(home, "Documents", "proj", "src"), prefetch: true })).entries.length, 1, "a project folder, under ~/Documents");
  await assert.rejects(files.list({ chatId: "c", path: join(home, "Documents", "private"), prefetch: true }), /read when it is opened/, "beside them, still asked first");
  await assert.rejects(files.list({ chatId: "c", path: join(home, "Library"), prefetch: true }), /read when it is opened/, "above them, still asked first");
});

test("a list never reads a file's contents, and stats each entry of the page once", async () => {
  const dir = temp("reads");
  for (let i = 0; i < 30; i++) write(join(dir, "f" + i + ".bin"), "x".repeat(100));
  // Nothing in the list may read a file: a file that cannot be read still lists with its size.
  chmodSync(join(dir, "f0.bin"), 0o000);
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const real = files.readFolder.bind(files);
  let reads = 0;
  files.readFolder = (path) => (reads++, real(path));
  const page = await files.list({ chatId: "c", path: dir, limit: 5 });
  assert.equal(reads, 1, "the folder is read once");
  assert.deepEqual(page.entries.map((e) => [e.name, e.size]), [["f0.bin", 100], ["f1.bin", 100], ["f2.bin", 100], ["f3.bin", 100], ["f4.bin", 100]]);
  assert.equal(page.omitted, 25);
  // The next page of an unchanged folder reuses the sorted read.
  await files.list({ chatId: "c", path: dir, offset: 5, limit: 5 });
  assert.equal(reads, 1, "the next page needs no second read of the folder");
  chmodSync(join(dir, "f0.bin"), 0o600);
});

test("links are followed: a folder link lists as a folder, a broken one as a plain file", async () => {
  const dir = temp("links");
  const elsewhere = temp("elsewhere");
  write(join(elsewhere, "far.txt"));
  symlinkSync(elsewhere, join(dir, "to-elsewhere"));
  symlinkSync(join(dir, "nothing-here"), join(dir, "broken"));
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const by = Object.fromEntries((await files.list({ chatId: "c", path: dir })).entries.map((e) => [e.name, e]));
  assert.deepEqual([by["to-elsewhere"].kind, by["to-elsewhere"].link], ["folder", true]);
  assert.deepEqual([by.broken.kind, by.broken.size, by.broken.link], ["file", null, true]);
  assert.deepEqual((await files.list({ chatId: "c", path: join(dir, "to-elsewhere") })).entries.map((e) => e.name), ["far.txt"]);
});

test("a folder the computer refuses says so in plain words, and is asked about once", async () => {
  const dir = temp("refused");
  const shut = join(dir, "Private");
  mkdirSync(shut);
  write(join(shut, "secret.txt"));
  chmodSync(shut, 0);
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  if (process.getuid?.() !== 0) {
    await assert.rejects(files.list({ chatId: "c", path: shut }), (error) => /^Botkins can't open “Private”: the computer doesn't allow it\./.test(error.message) && !/EACCES|EPERM|errno|scandir/.test(error.message));
  }
  chmodSync(shut, 0o700);
  // A refusal is remembered for a while: the system is not asked again at once.
  let reads = 0;
  const refusing = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), read: async () => { reads++; throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" }); } });
  await assert.rejects(refusing.list({ chatId: "c", path: shut }), /can't open “Private”/);
  await assert.rejects(refusing.list({ chatId: "c", path: shut }), /can't open “Private”/);
  assert.equal(reads, 1);
  // A folder still waiting on the computer's question: plain words, and the same question is waited on, not asked again.
  let asked = 0;
  const waiting = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), waitMs: 20, read: () => { asked++; return new Promise(() => {}); } });
  await assert.rejects(waiting.list({ chatId: "c", path: shut }), (error) => error.message === "The computer is still asking whether Botkins may open “Private”. Answer on the computer, then try again.");
  await assert.rejects(waiting.list({ chatId: "c", path: shut }), /still asking/);
  assert.equal(asked, 1);
});

test("a path that climbs, isn't whole, or is too long is refused", async () => {
  const dir = temp("bad");
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  for (const bad of [dir + "/../x", "..", "relative/path", "a\0b", dir + "\nx", "//server/share", "\\\\server\\share", "/" + "x".repeat(4100), 7])
    await assert.rejects(files.list({ chatId: "c", path: bad }), /can't be shown/, JSON.stringify(bad).slice(0, 30));
});

test("ignored files are marked from the folder's git repository, and nothing is marked without one", { skip: !hasGit && "git is not installed" }, async () => {
  const repo = temp("git");
  git(repo, "init", "-q");
  write(join(repo, ".gitignore"), "dist/\n*.log\n");
  write(join(repo, "src", "app.ts"));
  write(join(repo, "dist", "out.js"));
  write(join(repo, "debug.log"));
  write(join(repo, "keep.log"));
  git(repo, "add", "-f", "keep.log", ".gitignore", "src/app.ts");
  git(repo, "commit", "-qm", "x");
  const files = new WorkspaceFiles({ places: () => ({ start: repo, places: [] }) });
  const top = await files.list({ chatId: "c", path: repo });
  assert.equal(top.repo, true);
  assert.deepEqual(top.entries.filter((e) => e.ignored).map((e) => e.name).sort(), ["debug.log", "dist"], "a tracked file that matches a pattern is not ignored");
  assert.ok(top.entries.some((e) => e.name === ".git" && e.hidden && !e.ignored), ".git is listed, hidden");
  assert.deepEqual((await files.list({ chatId: "c", path: join(repo, "dist") })).entries.map((e) => [e.name, !!e.ignored]), [["out.js", true]]);
  assert.ok((await files.list({ chatId: "c", path: join(repo, ".git") })).entries.length > 0, "inside .git lists, with nothing marked");
  const noGit = new WorkspaceFiles({ places: () => ({ start: repo, places: [] }), git: join(repo, "no-such-git") });
  const plain = await noGit.list({ chatId: "c", path: repo });
  assert.deepEqual(plain.entries.map((e) => e.name), top.entries.map((e) => e.name));
  assert.equal(plain.entries.some((e) => e.ignored), false);
  assert.equal(plain.repo, false);
});

test("a link to a folder does not stop the folder's ignored files from being marked", { skip: !hasGit && "git is not installed" }, async () => {
  const repo = temp("git-link");
  git(repo, "init", "-q");
  write(join(repo, ".gitignore"), "*.log\n");
  write(join(repo, "debug.log"));
  write(join(repo, "src", "app.ts"));
  // git refuses "loop/" ("beyond a symbolic link") and then answers for none of the names.
  symlinkSync(".", join(repo, "loop"));
  const files = new WorkspaceFiles({ places: () => ({ start: repo, places: [] }) });
  const top = await files.list({ chatId: "c", path: repo });
  assert.equal(top.repo, true);
  assert.deepEqual(top.entries.filter((e) => e.ignored).map((e) => e.name), ["debug.log"]);
  assert.ok(top.entries.some((e) => e.name === "loop" && e.link && e.kind === "folder" && !e.ignored), "the link is listed as a folder, unmarked");
});

test("find by name ranks an exact name, then a start, then a part, then letters in order", () => {
  assert.equal(nameScore("", "a.ts"), null);
  assert.equal(nameScore("zzz", "src/app.ts"), null);
  const order = ["src/app.ts", "src/application.ts", "src/myapp.ts", "lib/app/main.ts", "src/a-p-p.ts"].map((path) => ({ path, kind: "file" }));
  assert.equal(rankFound("app.ts", order, 10).items[0].path, "src/app.ts", "the exact name leads");
  assert.deepEqual(rankFound("app", order, 10).items.map((i) => i.path), ["src/app.ts", "src/application.ts", "src/myapp.ts", "lib/app/main.ts", "src/a-p-p.ts"]);
  assert.ok(nameScore("apts", "src/app.ts") > 0, "letters in order match");
  assert.ok(nameScore("APP", "src/App.tsx") > 0, "case does not matter");
  assert.ok(nameScore("src/app", "src/app.ts") > 0, "a query with a slash matches the path");
  const capped = rankFound("app", Array.from({ length: 30 }, (_, i) => ({ path: "f/app" + i + ".ts", kind: "file" })), 5);
  assert.equal(capped.items.length, 5);
  assert.equal(capped.more, true);
});

test("find walks under the folder shown, follows links without looping, and stays in its caps", async () => {
  const dir = temp("find");
  write(join(dir, "src", "button.tsx"));
  write(join(dir, "src", "ButtonGroup.tsx"));
  write(join(dir, "node_modules", "button", "index.js"));
  write(join(dir, ".hidden", "button.txt"));
  write(join(dir, "docs", "readme.md"));
  // A link back up: a walk that followed it blindly would never end.
  symlinkSync(dir, join(dir, "src", "loop"));
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [] }) });
  const found = await files.find({ chatId: "c", path: dir, query: "button" });
  assert.deepEqual(found.items.map((i) => i.path), [join(dir, "src", "button.tsx"), join(dir, "src", "ButtonGroup.tsx")], "node_modules, hidden folders and the loop add nothing");
  assert.equal(found.partial, false);
  assert.deepEqual((await files.find({ chatId: "c", path: dir, query: "docs" })).items[0], { name: "docs", path: join(dir, "docs"), kind: "folder" });
  await assert.rejects(files.find({ chatId: "c", path: dir, query: "  " }), /Type something to find/);
  // Under a folder lower down, only what is there.
  assert.deepEqual((await files.find({ chatId: "c", path: join(dir, "docs"), query: "read" })).items.map((i) => i.name), ["readme.md"]);
  // The caps: a count of files, a depth, a time.
  assert.equal((await new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), maxScan: 1 }).find({ chatId: "c", path: dir, query: "button" })).partial, true);
  const deep = temp("deep");
  write(join(deep, ...Array.from({ length: 20 }, (_, i) => "d" + i), "bottom.txt"));
  const shallow = await new WorkspaceFiles({ places: () => ({ start: deep, places: [] }), maxDepth: 5 }).find({ chatId: "c", path: deep, query: "bottom" });
  assert.deepEqual([shallow.items.length, shallow.partial], [0, true], "too deep: not found, and it says it stopped early");
  const slow = await new WorkspaceFiles({ places: () => ({ start: dir, places: [] }), findMs: 0 }).find({ chatId: "c", path: dir, query: "button" });
  assert.equal(slow.partial, true);
  const one = await files.find({ chatId: "c", path: dir, query: "t", limit: 1 });
  assert.deepEqual([one.items.length, one.more], [1, true]);
});

test("find in a repository reads git's list: ignored files are left out", { skip: !hasGit && "git is not installed" }, async () => {
  const repo = temp("findgit");
  git(repo, "init", "-q");
  write(join(repo, ".gitignore"), "build/\n");
  write(join(repo, "tracked.ts"));
  write(join(repo, "untracked.ts"));
  write(join(repo, "build", "ignored.ts"));
  git(repo, "add", "tracked.ts", ".gitignore");
  git(repo, "commit", "-qm", "x");
  const files = new WorkspaceFiles({ places: () => ({ start: repo, places: [] }) });
  assert.deepEqual((await files.find({ chatId: "c", path: repo, query: ".ts" })).items.map((i) => i.path).sort(), [join(repo, "tracked.ts"), join(repo, "untracked.ts")]);
});

test("the link lets the three calls through for the owner alone, cut to their shape", () => {
  assert.deepEqual(WORKSPACE_FILE_METHODS, ["files.places", "files.list", "files.find"]);
  for (const name of WORKSPACE_FILE_METHODS) {
    assert.ok(REMOTE_METHODS.has(name), name);
    assert.equal(TEAM_METHODS[name], "owner", name + " is the owner's");
  }
  assert.deepEqual(remoteArgs("files.places", ["c1", "more"]), ["c1"]);
  assert.throws(() => remoteArgs("files.places", [""]), /Choose a chat/);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "/Users/me/app", extra: 1 }]), [{ chatId: "c1", path: "/Users/me/app" }]);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1" }]), [{ chatId: "c1" }]);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "C:\\Users\\me" }]), [{ chatId: "c1", path: "C:\\Users\\me" }]);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "/" }]), [{ chatId: "c1", path: "/" }]);
  // A page: a whole offset and a limit of 1 to 2,000.
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "/", offset: 500, limit: 500 }]), [{ chatId: "c1", path: "/", offset: 500, limit: 500 }]);
  // A page after the last entry shown, and a read ahead of a click.
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "/", after: { kind: "file", name: "a.txt", x: 1 }, limit: 500, prefetch: true }]), [{ chatId: "c1", path: "/", after: { kind: "file", name: "a.txt" }, limit: 500, prefetch: true }]);
  assert.deepEqual(remoteArgs("files.list", [{ chatId: "c1", path: "/", after: { kind: "file", name: "a\\b.txt" } }]), [{ chatId: "c1", path: "/", after: { kind: "file", name: "a\\b.txt" } }], "a backslash is a name's own on a Mac or Linux");
  for (const bad of [{ offset: -1 }, { offset: 1.5 }, { offset: "5" }, { limit: 0 }, { limit: 2001 }, { limit: null }, { prefetch: "yes" }, { after: { kind: "link", name: "a" } }, { after: { kind: "file", name: "" } }, { after: { kind: "file", name: "../a" } }, { after: { kind: "file", name: "a\u0000b" } }, { after: "a" }])
    assert.throws(() => remoteArgs("files.list", [{ chatId: "c1", path: "/", ...bad }]), /can't be shown/, JSON.stringify(bad));
  for (const bad of [{ chatId: "c1", path: "app" }, { chatId: "c1", path: "/a/../b" }, { chatId: "c1", path: "~/x" }, { chatId: "c1", path: "\\\\server\\x" }, { chatId: "c1", path: "/a\nb" }, { chatId: "c1", path: "/" + "x".repeat(4100) }, { path: "/a" }, "x"])
    assert.throws(() => remoteArgs("files.list", [bad]), /can't be shown|Choose a chat/, JSON.stringify(bad).slice(0, 40));
  assert.deepEqual(remoteArgs("files.find", [{ chatId: "c1", path: "/a", query: "btn", limit: 20, more: 1 }]), [{ chatId: "c1", path: "/a", query: "btn", limit: 20 }]);
  assert.deepEqual(remoteArgs("files.find", [{ chatId: "c1", query: "btn" }]), [{ chatId: "c1", query: "btn" }]);
  for (const bad of [{ chatId: "c1", query: "" }, { chatId: "c1", query: "x".repeat(201) }, { chatId: "c1", query: "a", limit: 0 }, { chatId: "c1", query: "a", limit: 201 }, { chatId: "c1", path: "/a/..", query: "a" }])
    assert.throws(() => remoteArgs("files.find", [bad]), /can't be searched|Type something/, JSON.stringify(bad).slice(0, 60));
  // A member is refused, whatever their role, with the words every owner call gives.
  const role = { id: "r", name: "R", perms: { agents: ["view", "chat", "edit"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: "all" };
  const team = { roles: [role], groups: [{ id: "g", name: "G", roleId: "r" }], members: [{ id: "m_a", name: "Ana", groupId: "g" }], chats: {}, views: {} };
  const ana = { kind: "member", memberId: "m_a", name: "Ana", groupId: "g" };
  const lookups = { chat: () => ({ id: "c1", botId: "b", createdBy: "m_a" }), bot: () => ({ id: "b" }) };
  const owners = authorize(ana, team, "listFolders", [], lookups);
  assert.notEqual(owners, "");
  for (const name of WORKSPACE_FILE_METHODS) assert.equal(authorize(ana, team, name, [{ chatId: "c1", path: "/a", query: "a" }], lookups), owners, name);
  assert.equal(authorize({ kind: "owner" }, team, "files.list", [{ chatId: "c1", path: "/a" }], lookups), "");
});

test("the command line shows a chat's places, lists a folder and finds by name, with --json", async () => {
  const { Writable } = await import("node:stream");
  const { main } = await import("../cli/main.mjs");
  const { projectsApi } = await import("../desktop/terminal/control-projects.mjs");
  const dir = temp("cli");
  write(join(dir, "src", "header.tsx"), "x");
  write(join(dir, "notes.md"), "hello");
  const files = new WorkspaceFiles({ places: () => ({ start: dir, places: [{ path: dir, name: "cli", kind: "working" }] }) });
  const handlers = { "files.places": (id) => files.places(id), "files.list": (q) => files.list(q), "files.find": (q) => files.find(q) };
  const control = projectsApi({ workspace: { state: { projects: [] } }, handlers, bot: () => null });
  const run = async (...argv) => {
    let out = "";
    const stdout = new Writable({ write(chunk, _e, done) { out += chunk; done(); } });
    const stderr = new Writable({ write(_chunk, _e, done) { done(); } });
    const code = await main(argv, { stdout, stderr, client: { running: async () => true, call: (method, ...args) => control[method](args) } });
    return { code, out };
  };
  assert.equal(JSON.parse((await run("files", "places", "c1", "--json")).out).start, dir);
  assert.deepEqual(JSON.parse((await run("files", "ls", "c1", "--json")).out).entries.map((e) => e.name), ["src", "notes.md"]);
  assert.match((await run("files", "ls", "c1", join(dir, "src"))).out, /header\.tsx/);
  assert.equal(JSON.parse((await run("files", "ls", "c1", root, "--json")).out).parent, null, "the top of the disk lists too");
  assert.deepEqual(JSON.parse((await run("files", "find", "c1", "head", "--json")).out).items.map((i) => i.path), [join(dir, "src", "header.tsx")]);
  const refused = await run("files", "ls", "c1", dir + "/../x", "--json");
  assert.notEqual(refused.code, 0);
  assert.match(JSON.parse(refused.out).error.message, /can't be shown/);
});
