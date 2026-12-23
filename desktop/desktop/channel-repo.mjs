// A channel's GitHub repository ("channel-work-v1", Face spec page 33): its managed worktrees stay current with
// origin/<base>, and nothing a person or a bot wrote is ever thrown away.
//
//   project.repo = { repository: "owner/name", remoteId?, base: "main", root, managed?, tip?, syncedAt?, state, pause?, branches }
//
// `root` is the checkout the worktrees come from: a folder the project already has, or one Botkins cloned
// (`managed`). The managed worktrees are the project's jobs (desktop/jobs.mjs), one per active branch.
//
// A sync fetches origin/<base>, then takes each worktree there on its own: a branch with nothing of its own is
// fast-forwarded, one with commits is rebased, and one that was pushed or holds merges gets a merge instead, since
// rebasing it would need a force-push later. Then the remote is asked again. "Synced" is written only when the tip
// has not moved meanwhile and is an ancestor of what the branch holds. Until then the loop runs again.
//
// It pauses, and says why and what to do, on: uncommitted work, a conflict (the rebase is undone first), no network,
// no access, a missing base, a rewritten base, or a branch in a state it doesn't know. It never resets, stashes,
// cleans or force-pushes. The branch as it was before a sync is kept at refs/botkins/before-sync/<chat id>.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { githubRepoOf } from "./jobs.mjs";
import { repositoryName } from "./link/project-folders.mjs";
import { cloneProjectRepository } from "./project-clone.mjs";
import { ENV, filterOverrides, SAFE } from "./projects.mjs";

const run = promisify(execFile);
const NETWORK_MS = 120_000;
/** A first look at a repository answers the person while they wait. */
const LOOK_MS = 25_000;
const LOCAL_MS = 10 * 60_000;
/** How often a channel's repository is looked at when nothing else asked. */
export const POLL_MS = 5 * 60_000;
/** Opening a channel looks at the remote again when the last look is older than this. */
const FRESH_MS = 60_000;
/** How many times one sync follows a base that keeps moving before it leaves the rest for the next look. */
const CHASE = 3;
/** GitHub's own sign-in, through the GitHub CLI, and no other helper (as in jobs.mjs's push). */
const GITHUB = ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential"];
/** The person's own git settings may not stash, move other branches or open an editor during a sync. */
const QUIET = ["-c", "rebase.autoStash=false", "-c", "merge.autoStash=false", "-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false"];

/** One folder by two names: git names a checkout by its real path, which differs from the folder's own through a
 * symlink (macOS's temporary folders, a linked home folder). */
const real = (path) => { try { return realpathSync(path); } catch { return path; } };
const samePath = (a, b) => !!a && !!b && (a === b || real(a) === real(b));

const plain = (error) => String(error?.stderr || error?.message || "git failed").replace(/\/\/[^@/\s]+@/g, "//").trim();
const lastLine = (error) => plain(error).split("\n").at(-1).slice(0, 300);

/** Why a sync stopped. `reason` is for code, `message` and `fix` are for the person. */
export class SyncPause extends Error {
  constructor(reason, message, fix, extra = {}) {
    super(message);
    this.reason = reason;
    this.fix = fix;
    this.extra = extra;
  }
  view(at = Date.now()) {
    return { reason: this.reason, message: this.message, fix: this.fix, at, ...this.extra };
  }
}

/** Runs git with the repository's own programs off. Throws what git said. */
async function git(cwd, args, { timeout = LOCAL_MS } = {}) {
  const { stdout } = await run("git", ["-C", cwd, ...SAFE, ...(await filterOverrides(cwd)), ...args], {
    maxBuffer: 32 * 1024 * 1024, timeout, windowsHide: true, env: { ...ENV, LC_ALL: "C", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
  });
  return stdout;
}
/** The answer, trimmed, or null when git says no. */
const ask = (cwd, args) => git(cwd, args).then((out) => out.trim(), () => null);
const isAncestor = (cwd, older, newer) => git(cwd, ["merge-base", "--is-ancestor", older, newer]).then(() => true, (error) => {
  // 1 is "no". Anything else means git could not tell, which is never a yes.
  if (error.code === 1) return false;
  throw error;
});

/** What a failed talk with the remote means for the person. */
export function remotePause(error, { repository, base }) {
  const said = plain(error);
  if (/couldn't find remote ref|could not find remote (?:ref|branch)/i.test(said)) return missingBase(repository, base);
  if (/could not resolve host|failed to connect|couldn't connect|connection (?:refused|reset|timed out)|network is unreachable|operation timed out|timed out|unable to look up|early EOF|SSL|TLS/i.test(said) || error?.killed)
    return new SyncPause("offline", "Couldn't reach GitHub.", "Your work is safe here. Botkins tries again on its own, or choose Sync now.");
  if (/authentication failed|could not read (?:username|password)|permission denied|access denied|not found|returned error: 40[134]|does not appear to be a git repository|could not read from remote/i.test(said))
    return new SyncPause("access", "This computer can no longer open " + repository + ".", "Sign in to GitHub on this computer with an account that can open it, then choose Sync now.");
  return new SyncPause("failed", "The fetch didn't finish: " + lastLine(error), "Choose Sync now to try again.");
}
const missingBase = (repository, base) =>
  new SyncPause("base", repository + " has no branch named " + base + ".", "Choose the branch this channel should follow.");

export class ChannelRepos {
  constructor(ws) {
    this.ws = ws;
    /** Which GitHub repository a remote URL names, how to reach one, and how to clone it. Tests put stand-ins here. */
    this.identify = githubRepoOf;
    this.urlOf = (repository) => "https://github.com/" + repository + ".git";
    this.clone = cloneProjectRepository;
    /** One fetch at a time for each checkout, and one sync at a time for each project. */
    this.fetching = new Map();
    this.running = new Map();
    ws.events?.on("turn", ({ chat }) => this.turnEnded(chat));
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
  }
  close() {
    clearInterval(this.timer);
    this.closed = true;
  }
  get projects() {
    return (this.ws.state.projects ?? []).filter((p) => p.repo);
  }
  tick() {
    if (this.closed || this.ws.closing) return;
    for (const project of this.projects) this.soon(project);
  }
  /** A push to a repository that some channel follows. */
  pushed(repository, ref) {
    for (const project of this.projects)
      if (project.repo.repository.toLowerCase() === String(repository).toLowerCase() && (!ref || ref === "refs/heads/" + project.repo.base)) this.soon(project);
  }
  /** Syncs without anyone waiting. What went wrong is on the channel, never thrown. */
  soon(project, chats) {
    void this.sync(project, { chats }).catch((error) => console.error("Channel sync:", lastLine(error)));
  }
  /** Opening a channel: another look at the remote, unless there was one just now. */
  opened(project) {
    if (project?.repo && !this.running.has(project.id) && Date.now() - (project.repo.checkedAt ?? 0) > FRESH_MS) this.soon(project);
  }
  turnEnded(chat) {
    const owner = chat?.job ? chat : chat?.worktree && this.ws.state.chats.find((c) => c.id === chat.worktree.threadChatId);
    const project = owner && this.projects.find((p) => p.id === owner.projectId);
    if (project && this.managed(project).includes(owner)) setImmediate(() => !this.closed && this.soon(project, [owner]));
  }

  // ── Attaching ──────────────────────────────────────────────────────────────────────────────

  /** The repositories this computer's GitHub sign-in can open, latest first, for a picker. */
  async available() {
    const said = await this.ws.jobs?.gh?.(["api", "user/repos?per_page=100&sort=pushed", "--jq", ".[].full_name"], { cwd: this.ws.dir }).catch(() => null);
    return said?.code === 0 ? said.stdout.split("\n").filter((name) => /^[\w.-]+\/[\w.-]+$/.test(name)) : [];
  }
  /** The remote's branches. Throws a SyncPause when it can't be read. */
  async branches(repository, url = this.urlOf(repository), cwd = this.ws.dir) {
    try {
      const out = await git(cwd, [...GITHUB, "ls-remote", "--heads", "--", url], { timeout: LOOK_MS });
      return out.split("\n").map((line) => /\trefs\/heads\/(.+)$/.exec(line)?.[1]).filter(Boolean);
    } catch (error) {
      throw remotePause(error, { repository, base: "main" });
    }
  }
  /**
   * Attaches a repository. It follows main; when there is none, nothing is attached and the answer is
   * `{ needsBase: true, branches }`, for the owner to choose one. A folder the project already has is used as it is,
   * and only fetched into. Otherwise Botkins clones one of its own.
   */
  async attach(project, { repository, base } = {}, { wait = true } = {}) {
    const name = repositoryName(repository);
    if (base !== undefined && (typeof base !== "string" || !base || base.length > 250 || /[\s\0]/.test(base) || base.startsWith("-"))) throw new Error("Choose a branch to follow.");
    if (this.running.has(project.id)) throw new Error("This channel is syncing. Try again in a moment.");
    const heads = await this.branches(name);
    const follow = base ?? "main";
    if (!heads.includes(follow)) return { needsBase: true, branches: heads.slice(0, 200) };
    project.repo = { repository: name, base: follow, root: null, attachedAt: Date.now(), branches: {} };
    this.ws.save();
    const done = this.sync(project);
    if (wait) return done;
    done.catch((error) => console.error("Channel sync:", lastLine(error)));
    return this.view(project);
  }
  /** Finds or makes the checkout of a repository that was just attached. What was cloned before is used again. */
  async connect(project) {
    const repo = project.repo;
    const name = repo.repository;
    let root = null;
    for (const folder of project.folders ?? []) {
      const top = await ask(folder, ["rev-parse", "--show-toplevel"]);
      const url = top && (await ask(top, ["remote", "get-url", "origin"]));
      if (url && this.identify(url)?.toLowerCase() === name.toLowerCase()) { root = top; break; }
    }
    let managed = false;
    if (!root) {
      const parent = join(this.ws.dir, "repos", project.id);
      mkdirSync(parent, { recursive: true });
      const kept = join(parent, name.split("/")[1]);
      const url = existsSync(kept) && (await ask(kept, ["remote", "get-url", "origin"]));
      // A clone this channel made earlier is used again.
      root = url && this.identify(url)?.toLowerCase() === name.toLowerCase() ? kept : await this.clone(name, parent, (dest) => dest);
      if (!project.folders.includes(root)) this.ws.projects.editFolder(project.id, "add", root);
      managed = true;
    }
    Object.assign(repo, { root, ...(managed && { managed }) });
    this.ws.save();
    const id = await this.ws.jobs?.gh?.(["api", "repos/" + name, "--jq", ".node_id"], { cwd: root }).catch(() => null);
    if (id?.code === 0 && /^[\w=+/-]{4,80}$/.test(id.stdout.trim())) repo.remoteId = id.stdout.trim();
  }
  /** Stops following. The folder, the worktrees and every branch stay. */
  detach(project) {
    if (this.running.has(project.id)) throw new Error("This channel is syncing. Try again in a moment.");
    delete project.repo;
    this.ws.save();
    return null;
  }
  /** What the apps show. A sync under way is never kept, so a restart can't leave one spinning. */
  view(project) {
    const repo = project?.repo;
    if (!repo) return null;
    const { root: _root, remoteId: _id, branches = {}, ...rest } = repo;
    const open = this.managed(project);
    return {
      ...rest,
      state: this.running.has(project.id) ? "syncing" : repo.state ?? "waiting",
      branches: open.map((chat) => ({ chatId: chat.id, title: chat.title, botId: chat.botId, branch: chat.job.branch, state: "waiting", ...branches[chat.id] })),
    };
  }

  // ── Syncing ────────────────────────────────────────────────────────────────────────────────

  /** The project's open worktrees that came from the channel's checkout. */
  managed(project) {
    if (!project.repo?.root) return [];
    return this.ws.state.chats.filter((c) => c.projectId === project.id && c.job?.where === "worktree" && c.job.state === "open" && c.job.path && samePath(c.job.root, project.repo?.root));
  }
  /** The chats that write in a worktree: its thread, and any later stage or helper that works there. */
  users(chat) {
    return this.ws.state.chats.filter((c) => c === chat || c.worktree?.path === chat.job.path);
  }
  /** Fetches origin/<base> and returns its tip. One fetch at a time for each checkout. Throws a SyncPause. */
  refresh(project, options) {
    const { root } = project.repo;
    const before = this.fetching.get(root) ?? Promise.resolve();
    const next = before.catch(() => {}).then(() => this.fetchTip(project.repo, options));
    this.fetching.set(root, next);
    return next.finally(() => this.fetching.get(root) === next && this.fetching.delete(root));
  }
  async fetchTip(repo, { accept = false } = {}) {
    const { root, base, repository } = repo;
    if (!existsSync(root)) throw new SyncPause("missing", "This channel's checkout is gone from this computer.", "Attach the repository again. Your pushed work is on GitHub.");
    const url = await ask(root, ["remote", "get-url", "origin"]);
    if (!url || this.identify(url)?.toLowerCase() !== repository.toLowerCase())
      throw new SyncPause("moved", "The checkout's origin is no longer " + repository + ".", "Point origin back at it, or attach the repository it names now.");
    const tracking = "refs/remotes/origin/" + base;
    try {
      await git(root, [...GITHUB, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", "+refs/heads/" + base + ":" + tracking], { timeout: NETWORK_MS });
    } catch (error) {
      throw remotePause(error, repo);
    }
    const tip = (await git(root, ["rev-parse", "--verify", tracking + "^{commit}"])).trim();
    repo.checkedAt = Date.now();
    if (repo.tip && repo.tip !== tip && !accept && !(await isAncestor(root, repo.tip, tip).catch(() => false)))
      throw new SyncPause("rewritten", "The history of origin/" + base + " was rewritten.", "Check that this was meant to happen. Then choose Accept new history, and your commits move onto it.");
    repo.tip = tip;
    return tip;
  }

  /** Syncs a channel: all its worktrees, or the ones given. Syncs of one channel follow each other. */
  sync(project, options = {}) {
    if (!project.repo) return Promise.reject(new Error("This channel has no repository."));
    const before = this.running.get(project.id) ?? Promise.resolve();
    const next = before.catch(() => {}).then(() => project.repo && this.syncNow(project, options));
    this.running.set(project.id, next);
    this.ws.notify?.();
    return next.finally(() => {
      if (this.running.get(project.id) === next) this.running.delete(project.id);
      this.ws.save();
      this.ws.notify?.();
      // The answer is read once this sync no longer counts as running.
    }).then(() => this.view(project));
  }
  async syncNow(project, { chats, accept = false } = {}) {
    const repo = project.repo;
    const all = () => this.managed(project);
    repo.branches ??= {};
    for (const id of Object.keys(repo.branches)) if (!all().some((c) => c.id === id)) delete repo.branches[id];
    try {
      if (!repo.root) await this.connect(project);
      let tip = await this.refresh(project, { accept });
      const todo = chats ? all().filter((c) => chats.includes(c)) : all();
      for (let round = 0; ; round++) {
        // Worktrees don't touch each other, so they go side by side. Each one is serialized by its hold.
        await Promise.all(todo.map(async (chat) => { repo.branches[chat.id] = await this.syncBranch(chat, tip, repo); }));
        if (repo.managed) await this.forwardCheckout(project, tip);
        // Synced is said of a tip that is still the tip.
        const now = await this.refresh(project);
        if (now === tip) break;
        tip = now;
        if (round + 1 < CHASE) continue;
        for (const chat of todo) if (repo.branches[chat.id]?.state === "synced") repo.branches[chat.id] = { state: "waiting", note: "origin/" + repo.base + " is moving. Botkins looks again shortly." };
        break;
      }
      delete repo.pause;
      // A branch this sync left out may be behind the tip it found.
      for (const chat of all()) {
        const entry = repo.branches[chat.id];
        if (!entry || (entry.state === "synced" && entry.tip !== tip)) repo.branches[chat.id] = { state: "waiting" };
      }
      const states = all().map((c) => repo.branches[c.id].state);
      repo.state = states.includes("paused") ? "paused" : states.includes("waiting") ? "waiting" : "synced";
      if (repo.state === "synced") repo.syncedAt = Date.now();
    } catch (error) {
      const pause = error instanceof SyncPause ? error : new SyncPause("failed", "The sync didn't finish: " + lastLine(error), "Choose Sync now to try again.");
      repo.state = "paused";
      repo.pause = pause.view();
      // Without a confirmed tip nothing may still claim to be synced.
      for (const entry of Object.values(repo.branches)) if (entry.state === "synced") entry.state = "waiting";
    }
    this.ws.save();
  }

  /** One worktree, with every chat that writes there held off meanwhile. */
  async syncBranch(chat, tip, repo, { held = false } = {}) {
    const busy = this.ws.jobs.busy;
    const users = this.users(chat);
    if (!held && users.some((c) => this.ws.active.has(c.id) || busy.has(c.id))) return { state: "waiting", note: "Syncs when its bot finishes." };
    const mine = users.filter((c) => !busy.has(c.id));
    for (const c of mine) busy.add(c.id);
    try {
      const { head, recheck } = await this.bring(chat, tip, repo);
      return { state: "synced", tip, head, at: Date.now(), ...((recheck || repo.branches?.[chat.id]?.recheck) && { recheck: true }) };
    } catch (error) {
      const pause = error instanceof SyncPause ? error : new SyncPause("failed", "The sync didn't finish: " + lastLine(error), "Choose Sync now to try again.");
      return { state: "paused", pause: pause.view() };
    } finally {
      for (const c of mine) busy.delete(c.id);
    }
  }
  /** Takes a job's branch onto `tip`. Returns `{ head, recheck }`, with the branch checked, or throws a SyncPause with it as it was. */
  async bring(chat, tip, repo) {
    const job = chat.job;
    const onto = "origin/" + repo.base;
    if (!existsSync(job.path)) throw new SyncPause("missing", "The worktree of " + job.branch + " is gone.", "The branch is still there. Start a new thread from it.");
    await this.finishInterrupted(chat);
    const branch = await ask(job.path, ["symbolic-ref", "--short", "-q", "HEAD"]);
    if (branch !== job.branch) throw new SyncPause("branch", "This worktree is on " + (branch ?? "no branch") + ", not " + job.branch + ".", "Switch it back to " + job.branch + ", then choose Sync now.");
    for (const name of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"])
      if (existsSync((await git(job.path, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim()))
        throw new SyncPause("unfinished", "A merge or rebase is half done in " + job.branch + ".", "Finish or undo it, then choose Sync now.");
    const before = (await git(job.path, ["rev-parse", "HEAD"])).trim();
    if (await isAncestor(job.path, tip, before)) return { head: before, recheck: false };

    const dirty = await this.dirty(job);
    if (dirty.length) throw new SyncPause("dirty", job.branch + " has work that isn't committed.", "Commit it, or ask its bot to. Nothing was changed.", { files: dirty.slice(0, 20) });
    const blocked = await this.inTheWay(job.path, before, tip);
    if (blocked.length) throw new SyncPause("dirty", onto + " adds files that already exist in " + job.branch + "'s worktree.", "Move or commit them first. Nothing was changed.", { files: blocked.slice(0, 20) });

    await git(job.path, ["update-ref", "refs/botkins/before-sync/" + chat.id, before]);
    const own = !(await isAncestor(job.path, before, tip));
    const rewritten = !!job.baseSha && !(await isAncestor(job.path, job.baseSha, tip).catch(() => true));
    const merges = own && Number((await git(job.path, ["rev-list", "--merges", "--count", tip + ".." + before])).trim()) > 0;
    const shared = own && (!!job.pushedAt || !!(await ask(job.path, ["rev-parse", "--verify", "-q", "refs/remotes/origin/" + job.branch])));
    const how = !own ? ["merge", "--ff-only", tip]
      : (shared || merges) ? ["merge", "--no-ff", "--no-edit", "-m", "Merge " + onto + " into " + job.branch, tip]
      : rewritten ? ["rebase", "--onto", tip, job.baseSha]
      : ["rebase", tip];
    job.syncing = { before, how: how[0] };
    this.ws.save();
    try {
      await git(job.path, [...QUIET, ...how]);
    } catch (error) {
      const files = ((await ask(job.path, ["diff", "--name-only", "--diff-filter=U", "-z"])) ?? "").split("\0").filter(Boolean);
      await this.finishInterrupted(chat);
      if (files.length)
        throw new SyncPause("conflict", job.branch + " and " + onto + " changed the same lines.", "Ask the Lead to resolve it, or resolve it yourself. Your branch is as it was.", { files: files.slice(0, 50) });
      throw error;
    }
    delete job.syncing;
    const head = (await git(job.path, ["rev-parse", "HEAD"])).trim();
    if (!(await isAncestor(job.path, tip, head)) || (await ask(job.path, ["symbolic-ref", "--short", "-q", "HEAD"])) !== job.branch)
      throw new SyncPause("failed", "The result of the sync couldn't be confirmed.", "The branch as it was is kept at refs/botkins/before-sync/" + chat.id + ".");
    // The job's own work is what comes after this commit (jobs.mjs status and openPullRequest).
    job.baseSha = tip;
    this.ws.save();
    // Work that was checked against the old base has to be checked again.
    return { head, recheck: own };
  }
  /** Undoes a rebase or merge that a sync began and could not finish, also after a restart, and checks the branch is back. */
  async finishInterrupted(chat) {
    const job = chat.job;
    if (!job.syncing) return;
    const { before, how } = job.syncing;
    await ask(job.path, [how, "--abort"]);
    const head = await ask(job.path, ["rev-parse", "HEAD"]);
    const branch = await ask(job.path, ["symbolic-ref", "--short", "-q", "HEAD"]);
    delete job.syncing;
    this.ws.save();
    if (branch !== job.branch) throw new SyncPause("unfinished", "A sync of " + job.branch + " was cut off and couldn't be undone.", "The branch as it was is kept at refs/botkins/before-sync/" + chat.id + ".");
    // The rebase had finished before the restart. The normal checks go on from there.
    if (head !== before && !(await isAncestor(job.path, job.baseSha ?? before, head).catch(() => false)))
      throw new SyncPause("failed", "The result of the sync couldn't be confirmed.", "The branch as it was is kept at refs/botkins/before-sync/" + chat.id + ".");
  }
  /** What a worktree holds that isn't committed, but what its setup made. Throws when git can't tell: that is never "clean". */
  async dirty({ path, setupFiles = [] }) {
    const parts = (await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0");
    const files = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].length < 4) continue;
      const file = parts[i].slice(3);
      if (!(parts[i].startsWith("??") && setupFiles.includes(file))) files.push(file);
      if (parts[i][0] === "R" || parts[i][0] === "C") i++;
    }
    return files;
  }
  /** Files the base brings that are in the folder without git knowing them, ignored ones too: git would write over those. */
  async inTheWay(path, from, tip) {
    const fork = (await ask(path, ["merge-base", from, tip])) || from;
    const added = (await git(path, ["diff", "--no-ext-diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", fork, tip])).split("\0").filter(Boolean);
    const here = added.filter((file) => existsSync(join(path, file)));
    if (!here.length) return [];
    const known = new Set((await git(path, ["ls-files", "-z"])).split("\0"));
    return here.filter((file) => !known.has(file));
  }
  /** The checkout Botkins cloned follows its base while nobody has work in it. A person's own checkout is never touched. */
  async forwardCheckout(project, tip) {
    const { root, base } = project.repo;
    const using = this.ws.state.chats.some((c) => c.projectId === project.id && this.ws.active.has(c.id) && this.ws.projects.folderFor(c) === root);
    if (using || (await ask(root, ["symbolic-ref", "--short", "-q", "HEAD"])) !== base) return;
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    if (head === tip || !(await isAncestor(root, head, tip))) return;
    if ((await this.dirty({ path: root })).length || (await this.inTheWay(root, head, tip)).length) return;
    await git(root, [...QUIET, "merge", "--ff-only", tip]);
  }

  // ── Before work starts and before it ships ────────────────────────────────────────────────

  /** Where a new worktree starts: the base as it is on GitHub now. Null when the channel follows no repository there. */
  async beforeStart(project, root) {
    if (!project.repo || !samePath(project.repo.root, root)) return null;
    const repo = await this.sync(project, { chats: [] });
    if (repo.pause) throw new Error(repo.pause.message + " " + repo.pause.fix);
    // The base moved on: the branches already open follow, without this one waiting for them.
    if (repo.branches.some((entry) => entry.state === "waiting")) this.soon(project);
    return { base: project.repo.base, sha: project.repo.tip };
  }
  /** Takes a branch onto the latest base before it is pushed or brought in. The caller holds the job. Throws when it can't. */
  async beforeShip(chat) {
    const project = this.projects.find((p) => p.id === chat.projectId);
    if (!project || !this.managed(project).includes(chat)) return;
    const repo = project.repo;
    repo.branches ??= {};
    try {
      for (let round = 0; ; round++) {
        const tip = await this.refresh(project);
        const entry = (repo.branches[chat.id] = await this.syncBranch(chat, tip, repo, { held: true }));
        if (entry.pause) throw new Error(entry.pause.message + " " + entry.pause.fix);
        if ((await this.refresh(project)) === tip) return;
        if (round + 1 >= CHASE) throw new Error("origin/" + repo.base + " keeps moving. Try again in a moment.");
      }
    } catch (error) {
      if (error instanceof SyncPause) {
        Object.assign(repo, { state: "paused", pause: error.view() });
        throw new Error(error.message + " " + error.fix);
      }
      throw error;
    } finally {
      this.ws.save();
    }
  }
  /** The branch was pushed: its checks run again there. */
  shipped(chat) {
    const entry = this.projects.find((p) => p.id === chat.projectId)?.repo.branches?.[chat.id];
    if (entry) delete entry.recheck;
  }
  /**
   * Hands a conflict to the channel's Lead: a chat of its own in the branch's worktree, asked to merge the base and
   * resolve it. Returns the chat's id. When its turn ends the branch is synced again, and only that can say Synced.
   */
  askLead(project, chatId, leadId, author) {
    const chat = this.managed(project).find((c) => c.id === chatId);
    const entry = project.repo?.branches?.[chatId];
    if (!chat || entry?.pause?.reason !== "conflict") throw new Error("This branch has no conflict to resolve.");
    if (this.users(chat).some((c) => this.ws.active.has(c.id) || this.ws.jobs.busy.has(c.id))) throw new Error("A bot is working in this branch already.");
    const onto = "origin/" + project.repo.base;
    const prompt = "The branch " + chat.job.branch + " conflicts with " + onto + " in " + entry.pause.files.join(", ") + ". " +
      "You are in its worktree. Merge " + onto + " into it, resolve the conflicts so both sides' intent is kept, check that it still works, and commit the merge. " +
      "Don't rebase, reset, stash or push.";
    let target = chat.id;
    if (chat.botId !== leadId) {
      target = this.ws.projects.startChat([leadId], project.id);
      const helper = this.ws.chat(target);
      helper.title = ("Resolve " + chat.job.branch).slice(0, 80);
      helper.worktree = { path: chat.job.path, threadChatId: chat.id };
    }
    this.ws.save();
    const turn = this.ws.submit(target, prompt, { delivery: "queue", keepTitle: true, ...(author && { author }) });
    turn?.catch?.((error) => console.error("Conflict turn:", error?.message ?? error));
    return target;
  }
}
