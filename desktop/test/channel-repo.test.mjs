// A channel's repository (desktop/channel-repo.mjs) against real git: a bare "GitHub", the channel's checkout and its
// worktrees, all in temporary folders. The remote is served over HTTP where the network or the sign-in has to fail.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChannelRepos, remotePause } from "../desktop/channel-repo.mjs";
import { folderFor } from "../desktop/link/project-folders.mjs";
import { Jobs } from "../desktop/jobs.mjs";

const REPO = "acme/site";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd } }).trim();
const identity = (dir) => {
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
};
const write = (dir, file, text) => writeFileSync(join(dir, file), text);
function commit(dir, file, text, message = "change " + file) {
  write(dir, file, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

function setup(t, { branch = "main", linked = false } = {}) {
  let dir = mkdtempSync(join(tmpdir(), "botkins-channel-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Reached through a symlink, as macOS's temporary folders are: git names the checkout by its real path.
  if (linked) {
    const link = dir + "-link";
    symlinkSync(dir, link);
    t.after(() => rmSync(link, { force: true }));
    dir = link;
  }
  const upstream = join(dir, "upstream");
  execFileSync("git", ["init", "-q", "-b", branch, upstream]);
  identity(upstream);
  commit(upstream, "shared.txt", "one\ntwo\nthree\n", "first");
  const remote = join(dir, "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", upstream, remote]);
  git(upstream, "remote", "add", "origin", remote);
  /** Someone else's commit on the base, on "GitHub". */
  const move = (file, text) => {
    const sha = commit(upstream, file, text);
    git(upstream, "push", "-q", "origin", branch);
    return sha;
  };

  const project = { id: "p1", name: "Site", folders: [], todos: [] };
  const state = { projects: [project], chats: [], bots: [{ id: "lead", name: "Lead" }, { id: "b2", name: "Orbit" }] };
  const ws = {
    dir: join(dir, "data"), state, active: new Map(), events: new EventEmitter(), submitted: [], save() {}, notify() {},
    chat: (id) => state.chats.find((c) => c.id === id),
    bot: (id) => state.bots.find((b) => b.id === id),
    submit(chatId, prompt) { ws.submitted.push({ chatId, prompt }); },
    projects: {
      get: () => project,
      chats: () => state.chats,
      folderOf: () => project.folder,
      folderFor: (chat) => folderFor(project, chat),
      editFolder(_id, _action, path) { project.folders.push(path); project.folder ??= path; },
      startChat([botId]) {
        const chat = { id: "chat" + (state.chats.length + 1), botId, projectId: "p1", messages: [], title: "Chat" };
        state.chats.push(chat);
        return chat.id;
      },
    },
  };
  mkdirSync(ws.dir, { recursive: true });
  ws.jobs = new Jobs(ws);
  ws.jobs.gh = async () => ({ code: 1, stdout: "", stderr: "" });
  const repos = (ws.channelRepos = new ChannelRepos(ws));
  t.after(() => repos.close());
  repos.identify = (url) => (url ? REPO : null);
  repos.urlOf = () => remote;
  repos.clone = async (_name, parent, attach) => {
    const dest = join(parent, "site");
    execFileSync("git", ["clone", "-q", remote, dest]);
    identity(dest);
    return attach(dest);
  };
  /** A bot's thread in a worktree of its own. */
  const thread = async (prompt = "Fix the header") => {
    const [id] = await ws.jobs.start("p1", { botIds: ["b2"], prompt });
    return ws.chat(id);
  };
  const entry = (chat) => repos.view(project).branches.find((b) => b.chatId === chat.id);
  return { dir, ws, project, repos, upstream, remote, move, thread, entry };
}
const contains = (cwd, sha) => {
  try { git(cwd, "merge-base", "--is-ancestor", sha, "HEAD"); return true; } catch { return false; }
};

test("attach follows origin/main, records the tip and says Synced only after the check", async (t) => {
  const { project, repos, upstream } = setup(t);
  const view = await repos.attach(project, { repository: "https://github.com/acme/site.git" });
  assert.equal(view.state, "synced");
  assert.equal(view.base, "main");
  assert.equal(view.tip, git(upstream, "rev-parse", "HEAD"));
  assert.ok(view.syncedAt);
  assert.equal(view.root, undefined, "no path on this computer leaves the host");
});

test("a repository without main attaches nothing until the owner chooses a branch", async (t) => {
  const { project, repos } = setup(t, { branch: "trunk" });
  assert.deepEqual(await repos.attach(project, { repository: REPO }), { needsBase: true, branches: ["trunk"] });
  assert.equal(project.repo, undefined);
  assert.deepEqual(project.folders, []);
  const view = await repos.attach(project, { repository: REPO, base: "trunk" });
  assert.equal(view.state, "synced");
  assert.equal(view.base, "trunk");
});

test("new work starts at the latest origin/main, not at an old checkout", async (t) => {
  const { project, repos, move, thread } = setup(t);
  await repos.attach(project, { repository: REPO });
  const tip = move("new.txt", "new\n");
  const chat = await thread();
  assert.equal(git(chat.job.path, "rev-parse", "HEAD"), tip);
  assert.equal(chat.job.baseSha, tip);
});

test("through a symlinked folder, new work still starts at the latest origin/main and its branch syncs", async (t) => {
  const { project, repos, move, thread, entry } = setup(t, { linked: true });
  await repos.attach(project, { repository: REPO });
  const tip = move("new.txt", "new\n");
  const chat = await thread();
  assert.equal(git(chat.job.path, "rev-parse", "HEAD"), tip);
  assert.ok(entry(chat), "the channel lists the thread's worktree");
});

test("a clean branch rebases, follows a second move, and only then is Synced", async (t) => {
  const { project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  const mine = commit(chat.job.path, "mine.txt", "mine\n");
  move("a.txt", "a\n");
  // The base moves again while the rebase runs: the first result is already stale.
  let second;
  const bring = repos.bring.bind(repos);
  repos.bring = async (...args) => { const done = await bring(...args); second ??= move("b.txt", "b\n"); return done; };
  const view = await repos.sync(project);
  assert.equal(view.state, "synced");
  assert.equal(view.tip, second, "the tip it names is the one that is on the remote now");
  assert.ok(contains(chat.job.path, second));
  assert.equal(readFileSync(join(chat.job.path, "mine.txt"), "utf8"), "mine\n");
  assert.equal(entry(chat).recheck, true, "its checks ran against the old base");
  assert.match(git(chat.job.path, "rev-parse", "refs/botkins/before-sync/" + chat.id), /^[0-9a-f]{40}$/);
  assert.notEqual(git(chat.job.path, "rev-parse", "HEAD"), mine);
  assert.equal(git(chat.job.path, "rev-list", "--count", chat.job.baseSha + "..HEAD"), "1", "its own work is one commit after the base");
});

test("a base that never stops moving is not called Synced", async (t) => {
  const { project, repos, move, thread } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  commit(chat.job.path, "mine.txt", "mine\n");
  let n = 0;
  const bring = repos.bring.bind(repos);
  repos.bring = async (...args) => { const done = await bring(...args); move("m" + ++n + ".txt", "x\n"); return done; };
  move("start.txt", "x\n");
  const view = await repos.sync(project);
  assert.equal(view.state, "waiting");
  assert.notEqual(view.branches[0].state, "synced");
});

test("a dirty tree is left exactly as it is", async (t) => {
  const { project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  const head = commit(chat.job.path, "mine.txt", "mine\n");
  write(chat.job.path, "mine.txt", "half an edit\n");
  write(chat.job.path, "notes.txt", "not added\n");
  move("a.txt", "a\n");
  assert.equal((await repos.sync(project)).state, "paused");
  assert.equal(entry(chat).pause.reason, "dirty");
  assert.deepEqual([...entry(chat).pause.files].sort(), ["mine.txt", "notes.txt"]);
  assert.equal(git(chat.job.path, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(chat.job.path, "mine.txt"), "utf8"), "half an edit\n");
  assert.equal(readFileSync(join(chat.job.path, "notes.txt"), "utf8"), "not added\n");
  assert.equal(git(chat.job.path, "stash", "list"), "");
  git(chat.job.path, "add", "-A");
  git(chat.job.path, "commit", "-q", "-m", "done");
  assert.equal((await repos.sync(project)).state, "synced", "it goes on once the work is committed");
});

test("a file git ignores is not written over by one the base adds", async (t) => {
  const { project, repos, upstream, move, thread, entry } = setup(t);
  move(".gitignore", ".env\n");
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  write(chat.job.path, ".env", "MINE=1\n");
  write(upstream, ".env", "THEIRS=1\n");
  git(upstream, "add", "-f", ".env");
  git(upstream, "commit", "-q", "-m", "env");
  git(upstream, "push", "-q", "origin", "main");
  await repos.sync(project);
  assert.equal(entry(chat).pause.reason, "dirty");
  assert.equal(readFileSync(join(chat.job.path, ".env"), "utf8"), "MINE=1\n");
});

test("a conflict is undone, named, and handed to the Lead; the other branch still syncs", async (t) => {
  const { ws, project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const clash = await thread("Change the text");
  const fine = await thread("Add a page");
  const head = commit(clash.job.path, "shared.txt", "one\nMINE\nthree\n");
  commit(fine.job.path, "page.txt", "page\n");
  const tip = move("shared.txt", "one\nTHEIRS\nthree\n");
  const view = await repos.sync(project);
  assert.equal(view.state, "paused");
  assert.equal(view.pause, undefined, "the repository itself is fine");
  assert.equal(entry(clash).pause.reason, "conflict");
  assert.deepEqual(entry(clash).pause.files, ["shared.txt"]);
  assert.equal(git(clash.job.path, "rev-parse", "HEAD"), head);
  assert.equal(git(clash.job.path, "status", "--porcelain"), "");
  assert.equal(git(clash.job.path, "symbolic-ref", "--short", "HEAD"), clash.job.branch);
  assert.equal(entry(fine).state, "synced");

  const helper = ws.chat(repos.askLead(project, clash.id, "lead"));
  assert.equal(helper.botId, "lead");
  assert.equal(folderFor(project, helper), clash.job.path, "the Lead works in the branch's own worktree");
  assert.match(ws.submitted.at(-1).prompt, /shared\.txt/);
  // While the Lead works there nothing else moves the branch.
  ws.active.set(helper.id, {});
  await repos.sync(project);
  assert.equal(entry(clash).state, "waiting");
  // The Lead merges the base by hand. Its turn's end is what makes Botkins look again.
  assert.throws(() => git(clash.job.path, "merge", tip));
  write(clash.job.path, "shared.txt", "one\nBOTH\nthree\n");
  git(clash.job.path, "commit", "-qam", "resolve");
  ws.active.delete(helper.id);
  ws.events.emit("turn", { chat: helper });
  await new Promise((done) => setTimeout(done, 20));
  await repos.running.get(project.id);
  assert.equal(entry(clash).state, "synced");
});

test("concurrent worktrees sync together, and one whose bot is working waits", async (t) => {
  const { ws, project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chats = [await thread("One"), await thread("Two"), await thread("Three")];
  chats.forEach((chat, i) => commit(chat.job.path, "own" + i + ".txt", "x\n"));
  const head = git(chats[2].job.path, "rev-parse", "HEAD");
  ws.active.set(chats[2].id, {});
  const tip = move("a.txt", "a\n");
  const [one, two] = await Promise.all([repos.sync(project), repos.sync(project)]);
  assert.equal(one.branches[2].state, "waiting");
  assert.equal(two.state, "waiting");
  for (const chat of chats.slice(0, 2)) {
    assert.equal(entry(chat).state, "synced");
    assert.ok(contains(chat.job.path, tip));
  }
  assert.equal(git(chats[2].job.path, "rev-parse", "HEAD"), head);
  assert.equal(ws.jobs.busy.size, 0);
});

test("a pushed branch is merged, never rewritten, so no push needs force", async (t) => {
  const { project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  const pushed = commit(chat.job.path, "mine.txt", "mine\n");
  git(chat.job.path, "push", "-q", "origin", chat.job.branch);
  const tip = move("a.txt", "a\n");
  await repos.sync(project);
  assert.equal(entry(chat).state, "synced");
  assert.ok(contains(chat.job.path, pushed));
  assert.ok(contains(chat.job.path, tip));
  git(chat.job.path, "push", "-q", "origin", chat.job.branch);
});

test("shipping syncs first, refuses a conflict, and keeps the work committed on its branch", async (t) => {
  const { ws, project, repos, move, thread } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  write(chat.job.path, "shared.txt", "one\nMINE\nthree\n");
  move("shared.txt", "one\nTHEIRS\nthree\n");
  await assert.rejects(ws.jobs.bringIn(chat.id), /changed the same lines\. Ask the Lead/);
  assert.equal(chat.job.state, "open");
  assert.equal(readFileSync(join(chat.job.path, "shared.txt"), "utf8"), "one\nMINE\nthree\n");
  assert.equal(git(chat.job.path, "rev-list", "--count", chat.job.baseSha + "..HEAD"), "1");
});

test("a rewritten main pauses until the owner accepts it, then only the channel's commits move", async (t) => {
  const { project, repos, upstream, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  commit(chat.job.path, "mine.txt", "mine\n");
  git(upstream, "commit", "-q", "--amend", "-m", "first, rewritten");
  git(upstream, "push", "-q", "--force", "origin", "main");
  assert.equal((await repos.sync(project)).pause.reason, "rewritten");
  assert.equal((await repos.sync(project)).pause.reason, "rewritten", "looking again doesn't accept it");
  assert.equal((await repos.sync(project, { accept: true })).state, "synced");
  assert.equal(entry(chat).state, "synced");
  assert.equal(git(chat.job.path, "rev-list", "--count", "origin/main..HEAD"), "1");
});

test("a sync cut off by a restart is undone and tried again", async (t) => {
  const { project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  const head = commit(chat.job.path, "shared.txt", "one\nMINE\nthree\n");
  const tip = move("shared.txt", "one\nTHEIRS\nthree\n");
  git(chat.job.path, "fetch", "-q", "origin");
  chat.job.syncing = { before: head, how: "rebase" };
  assert.throws(() => git(chat.job.path, "rebase", tip));
  await repos.sync(project);
  assert.equal(entry(chat).pause.reason, "conflict");
  assert.equal(git(chat.job.path, "rev-parse", "HEAD"), head);
  assert.equal(chat.job.syncing, undefined);
});

test("a merge the person began is theirs to finish", async (t) => {
  const { project, repos, move, thread, entry } = setup(t);
  await repos.attach(project, { repository: REPO });
  const chat = await thread();
  commit(chat.job.path, "shared.txt", "one\nMINE\nthree\n");
  const tip = move("shared.txt", "one\nTHEIRS\nthree\n");
  git(chat.job.path, "fetch", "-q", "origin");
  assert.throws(() => git(chat.job.path, "merge", tip));
  await repos.sync(project);
  assert.equal(entry(chat).pause.reason, "unfinished");
  assert.ok(existsSync(git(chat.job.path, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD")));
});

/** The bare repository over HTTP, as git's own server does it. `control.mode` decides what it answers. */
async function serve(t, remote, control) {
  const server = createServer((req, res) => {
    if (control.mode === "revoked") return void res.writeHead(403).end();
    if (control.mode === "signed-out") return void res.writeHead(401, { "WWW-Authenticate": "Basic" }).end();
    const url = new URL(req.url, "http://x");
    const child = execFile("git", ["http-backend"], { encoding: "buffer", maxBuffer: 1e8, env: {
      ...process.env, GIT_PROJECT_ROOT: join(remote, ".."), GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers["content-type"] ?? "",
      ...(req.headers["git-protocol"] && { GIT_PROTOCOL: req.headers["git-protocol"] }),
      ...(req.headers["content-encoding"] && { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }),
    } }, (_error, out) => {
      const split = out.indexOf("\r\n\r\n");
      for (const line of out.subarray(0, split).toString().split("\r\n")) {
        const [key, value] = line.split(": ");
        if (key && key !== "Status") res.setHeader(key, value);
      }
      res.end(out.subarray(split + 4));
    });
    req.pipe(child.stdin);
  });
  const listen = (port = 0) => new Promise((done) => server.listen(port, "127.0.0.1", done));
  const down = () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
  await listen();
  const { port } = server.address();
  t.after(down);
  return { url: "http://127.0.0.1:" + port + "/remote.git", down, up: () => listen(port) };
}

test("a lost network pauses and keeps everything, and the next look goes on", async (t) => {
  const { ws, project, repos, remote, move, thread, entry } = setup(t);
  const http = await serve(t, remote, {});
  await repos.attach(project, { repository: REPO });
  git(project.repo.root, "remote", "set-url", "origin", http.url);
  const chat = await thread();
  const head = commit(chat.job.path, "mine.txt", "mine\n");
  const tip = move("a.txt", "a\n");
  await http.down();
  const paused = await repos.sync(project);
  assert.equal(paused.state, "paused");
  assert.equal(paused.pause.reason, "offline");
  assert.notEqual(entry(chat).state, "synced", "nothing claims to be synced without a confirmed tip");
  assert.equal(git(chat.job.path, "rev-parse", "HEAD"), head);
  const count = ws.state.chats.length;
  await assert.rejects(thread("Another"), /Couldn't reach GitHub/);
  assert.equal(ws.state.chats.length, count, "no half-started thread is left");
  await http.up();
  const view = await repos.sync(project);
  assert.equal(view.state, "synced");
  assert.equal(view.pause, undefined);
  assert.ok(contains(chat.job.path, tip));
});

test("revoked access pauses with who has to sign in, and the work stays", async (t) => {
  const { project, repos, remote, thread, move } = setup(t);
  const control = {};
  const http = await serve(t, remote, control);
  await repos.attach(project, { repository: REPO });
  git(project.repo.root, "remote", "set-url", "origin", http.url);
  const chat = await thread();
  const head = commit(chat.job.path, "mine.txt", "mine\n");
  move("a.txt", "a\n");
  for (const mode of ["revoked", "signed-out"]) {
    control.mode = mode;
    const { pause } = await repos.sync(project);
    assert.equal(pause.reason, "access", mode);
    assert.match(pause.fix, /Sign in to GitHub/);
    assert.equal(git(chat.job.path, "rev-parse", "HEAD"), head);
  }
  control.mode = "";
  assert.equal((await repos.sync(project)).state, "synced");
});

test("a checkout of the person's own is fetched into and never moved", async (t) => {
  const { dir, project, repos, remote, move } = setup(t);
  const own = join(dir, "own");
  execFileSync("git", ["clone", "-q", remote, own]);
  identity(own);
  project.folders.push(own);
  project.folder = own;
  write(own, "shared.txt", "my edit\n");
  const head = git(own, "rev-parse", "HEAD");
  move("a.txt", "a\n");
  const view = await repos.attach(project, { repository: REPO });
  assert.equal(view.managed, undefined);
  assert.equal(git(own, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(own, "shared.txt"), "utf8"), "my edit\n");
  repos.detach(project);
  assert.ok(existsSync(own));
});

test("what git says about a remote never carries a token", () => {
  const pause = remotePause({ stderr: "fatal: odd thing at https://x-token:abc@github.com/acme/site" }, { repository: REPO, base: "main" });
  assert.doesNotMatch(pause.message, /abc/);
  assert.equal(remotePause({ stderr: "fatal: couldn't find remote ref refs/heads/main" }, { repository: REPO, base: "main" }).reason, "base");
});
