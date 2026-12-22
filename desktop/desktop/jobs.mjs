// Jobs: prompts sent from a project's page, one chat each ("project-jobs-v1").
//
// A job is a chat in a project started with one prompt for one bot. Each job works in its own git
// worktree, made from the person's current checkout (the branch and commit it is on), so jobs that
// run side by side never touch each other's files, or the checkout. This is how T3 Code's worktree
// threads work (a branch of their own from HEAD, in a folder of their own); the setup a new worktree
// needs comes from the repository, in `.botkins/worktrees.json`:
//
//   { "setup": ["npm ci", "cp \"$BOTKINS_CHECKOUT/.env\" .env"], "branch": "botkins/{topic}" }
//
// `setup` (Cursor's `setup-worktree` is read too) is a list of shell commands run in the new worktree,
// one after the other, before the prompt is sent. They are the repository's, so they run only after
// the person has seen them and said yes, once for each version of the list (`approveSetup`; the
// project keeps the yes as a hash). `$BOTKINS_CHECKOUT` (and Cursor's `$ROOT_WORKTREE_PATH`) is the
// checkout's folder, `$BOTKINS_WORKTREE` the job's.
//
// A job can also work in the checkout itself ("Your checkout"): one such job at a time per folder.
//
// When a job is done, "Bring in" commits what is left in its worktree, checks that the checkout is on
// the branch the job started from and has no uncommitted changes, checks for conflicts without
// touching anything (`git merge-tree`), merges the job's branch into the checkout, and removes the
// worktree. The branch stays, as in T3 Code. When the checkout's branch moved and the two clash,
// nothing is merged: "Catch up" asks the job's bot to merge the branch in its own worktree.
//
// Git runs here with the repository's hooks, filters and programs off (SAFE in projects.mjs).
import { supervisedRun } from "./compute/supervise.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { assertProject } from "./access.mjs";
import { projectPromptIdentity } from "./coordinator.mjs";
import { textField } from "./panels.mjs";
import { ENV, filterOverrides, SAFE } from "./projects.mjs";

const run = promisify(execFile);

export const PROJECT_JOBS = "project-jobs-v1";
export const JOB_CALLS = ["projectJobSetup", "approveJobSetup", "startProjectJob", "projectJobStatus", "bringInJob", "catchUpJob", "removeJobWorktree", "startJobTurn"];
export const CONFIG_FILE = ".botkins/worktrees.json";
export const DEFAULT_BRANCH = "botkins/{topic}";
const MAX_BOTS = 6;
const MAX_SETUP = 20;
const SETUP_LIMIT_MS = 10 * 60_000;
/** The files a setup made that are kept, to leave them out of the job's changes. */
const MAX_SETUP_FILES = 500;

const lastLine = (error) => String(error?.stderr || error?.message || "git failed").trim().split("\n").at(-1);

/** Runs git with the repository's own programs off. `long` is for work that can take a while (a new worktree, a merge). */
async function git(cwd, args, { allowFail = false, long = false } = {}) {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...SAFE, ...(await filterOverrides(cwd)), ...args], { maxBuffer: 16 * 1024 * 1024, timeout: long ? SETUP_LIMIT_MS : 30_000, env: ENV, windowsHide: true });
    return stdout;
  } catch (error) {
    if (allowFail) return null;
    throw new Error(lastLine(error));
  }
}
/** The same, with the exit code: `{ code, stdout }`. */
async function gitCode(cwd, args) {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...SAFE, ...(await filterOverrides(cwd)), ...args], { maxBuffer: 16 * 1024 * 1024, timeout: SETUP_LIMIT_MS, env: ENV, windowsHide: true });
    return { code: 0, stdout };
  } catch (error) {
    return { code: typeof error.code === "number" ? error.code : -1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  }
}

/** A prompt as the topic of a branch name: its first words, lower case, joined with dashes. */
export function topicOf(prompt) {
  const words = String(prompt).toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}\s-]/gu, " ").match(/[a-z0-9]+/g) ?? [];
  let topic = "";
  for (const word of words) {
    if ((topic + "-" + word).length > 32) break;
    topic = topic ? topic + "-" + word : word;
  }
  return topic || "job";
}

/** The job's branch: the pattern with its topic, and the job's id at the end when the plain name is taken. */
export function branchFor(prompt, pattern = DEFAULT_BRANCH) {
  return pattern.replace("{topic}", topicOf(prompt));
}

/**
 * `.botkins/worktrees.json` as the app uses it. A missing file is no setup and the default branch
 * name; a file that can't be read is an error the page shows. `hash` names this version of the list.
 */
export function parseConfig(text) {
  if (text === null || text === undefined) return { setup: [], branch: DEFAULT_BRANCH, file: false, hash: "" };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { setup: [], branch: DEFAULT_BRANCH, file: true, hash: "", error: CONFIG_FILE + " is not valid JSON." };
  }
  const setup = data?.setup ?? data?.["setup-worktree-unix"] ?? data?.["setup-worktree"] ?? [];
  const list = typeof setup === "string" ? [setup] : setup;
  if (!Array.isArray(list) || list.length > MAX_SETUP || list.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 1000 || entry.includes("\0")))
    return { setup: [], branch: DEFAULT_BRANCH, file: true, hash: "", error: "\"setup\" in " + CONFIG_FILE + " is a list of up to " + MAX_SETUP + " commands." };
  const branch = data?.branch ?? DEFAULT_BRANCH;
  if (typeof branch !== "string" || !branch.includes("{topic}") || branch.length > 100 || /\s|\.\.|[~^:?*[\\]|^\/|\/$|\.lock$|@\{/.test(branch.replace("{topic}", "x")))
    return { setup: [], branch: DEFAULT_BRANCH, file: true, hash: "", error: "\"branch\" in " + CONFIG_FILE + " is a branch name with {topic} in it." };
  const commands = list.map((entry) => entry.trim());
  return { setup: commands, branch, file: true, hash: commands.length ? createHash("sha256").update(JSON.stringify(commands)).digest("hex").slice(0, 16) : "" };
}
export function readConfig(root) {
  let text = null;
  try {
    text = readFileSync(join(root, CONFIG_FILE), "utf8");
  } catch {}
  return parseConfig(text);
}

/** `git merge-tree --write-tree --name-only` as the conflicting files: [] when the two merge cleanly. */
export function parseMergeTree(code, stdout) {
  if (code === 0) return [];
  if (code !== 1) return null;
  const lines = stdout.split("\n").slice(1);
  const end = lines.indexOf("");
  return [...new Set((end < 0 ? lines : lines.slice(0, end)).filter(Boolean))];
}
async function conflictsOf(root, base, tip) {
  const { code, stdout } = await gitCode(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, tip]);
  return parseMergeTree(code, stdout);
}

/** Lines of `git diff --numstat -z`: each file's path and its added and removed lines. */
export function parseNumstat(text) {
  const parts = String(text ?? "").split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    let path = m[3];
    if (!path) {
      path = parts[i + 2] ?? "";
      i += 2;
    }
    files.push({ path, added: m[1] === "-" ? 0 : Number(m[1]), removed: m[2] === "-" ? 0 : Number(m[2]) });
  }
  return files;
}

/**
 * The GitHub repository ("owner/name") a remote URL points at, or null when it is not on github.com. Takes the
 * https, ssh and scp-like forms (`https://github.com/o/r.git`, `ssh://git@github.com/o/r`, `git@github.com:o/r.git`).
 */
export function githubRepoOf(url) {
  const text = String(url ?? "").trim();
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
  return m && m[1] !== "." && m[1] !== ".." && m[2] !== "." && m[2] !== ".." ? m[1] + "/" + m[2] : null;
}
/** The first GitHub pull request link in a text, or null. */
export function pullRequestUrlOf(text) {
  return /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/.exec(String(text ?? ""))?.[0] ?? null;
}
/** Extracts a pull request number from a GitHub PR URL or plain numeric ref, or null. */
export function pullRequestNumberOf(ref) {
  const text = String(ref ?? "").trim();
  const urlMatch = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/.exec(text);
  if (urlMatch) return urlMatch[1];
  return /^\d+$/.test(text) ? text : null;
}

const commitOidOf = (value) => {
  if (!value) return null;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "object" && typeof value.oid === "string") return value.oid.trim() || null;
  return null;
};

/** Picks the `gh pr merge` strategy flag matching the repository's normal merge method. */
export function mergeMethodFlag(info) {
  if (!info || typeof info !== "object") return "--merge";
  const preferred = String(info.viewerDefaultMergeMethod ?? "").trim().toUpperCase();
  if (preferred === "SQUASH" && info.squashMergeAllowed !== false) return "--squash";
  if (preferred === "MERGE" && info.mergeCommitAllowed !== false) return "--merge";
  if (preferred === "REBASE" && info.rebaseMergeAllowed !== false) return "--rebase";
  if (info.squashMergeAllowed === true && !info.mergeCommitAllowed && !info.rebaseMergeAllowed) return "--squash";
  if (info.rebaseMergeAllowed === true && !info.mergeCommitAllowed && !info.squashMergeAllowed) return "--rebase";
  if (info.mergeCommitAllowed === true) return "--merge";
  if (info.squashMergeAllowed === true) return "--squash";
  if (info.rebaseMergeAllowed === true) return "--rebase";
  return "--merge";
}

const mergeMethodName = (flag) => (flag === "--squash" ? "squash" : flag === "--rebase" ? "rebase" : "merge");
const encodeBranchRef = (branch) => String(branch ?? "").split("/").map(encodeURIComponent).join("/");

/** Whether a `gh pr merge` error looks like a branch protection or ruleset refusal (not a merge conflict). */
export function isBranchRuleRefusal(detail) {
  const text = String(detail ?? "");
  if (/merge conflict|cannot be cleanly/i.test(text)) return false;
  return /policy prohibits|rule violation|ruleset|branch protection|protected branch|approving review|review is required|required review|code ?owner|pull_request rule/i.test(text);
}

/** Parses `gh pr list --state merged --json url,mergeCommit,headRefOid,mergedAt` into newest-first entries. */
export function parseMergedPrs(stdout) {
  try {
    const list = JSON.parse(String(stdout ?? ""));
    if (!Array.isArray(list) || !list.length) return [];
    const sorted = [...list].sort((a, b) => Date.parse(b?.mergedAt || "") - Date.parse(a?.mergedAt || ""));
    const out = [];
    for (const item of sorted) {
      const url = pullRequestUrlOf(item?.url);
      const mergeCommit = commitOidOf(item?.mergeCommit);
      const headRefOid = typeof item?.headRefOid === "string" && item.headRefOid.trim() ? item.headRefOid.trim() : null;
      if (!url && !mergeCommit) continue;
      out.push({ ...(url && { url }), ...(mergeCommit && { mergeCommit }), ...(headRefOid && { headRefOid }) });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses `gh pr list --state merged` output into the newest `{ url, mergeCommit?, headRefOid? }` or null. */
export function parseMergedPrList(stdout) {
  return parseMergedPrs(stdout)[0] ?? null;
}

/** Parses `gh pr view --json state,url,mergeCommit,headRefOid,headRefName,isCrossRepository` output. */
export function parsePrView(stdout) {
  try {
    const data = JSON.parse(String(stdout ?? ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const state = typeof data.state === "string" ? data.state.trim().toUpperCase() : "";
    const url = pullRequestUrlOf(data.url);
    const mergeCommit = commitOidOf(data.mergeCommit);
    const headRefOid = typeof data.headRefOid === "string" && data.headRefOid.trim() ? data.headRefOid.trim() : null;
    const headRefName = typeof data.headRefName === "string" && data.headRefName.trim() ? data.headRefName.trim() : null;
    const isCrossRepository = data.isCrossRepository === true;
    return {
      ...(state && { state }),
      ...(url && { url }),
      ...(mergeCommit && { mergeCommit }),
      ...(headRefOid && { headRefOid }),
      ...(headRefName && { headRefName }),
      ...(isCrossRepository && { isCrossRepository: true }),
    };
  } catch {
    return null;
  }
}

const FAIL_STATES = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PENDING_STATES = new Set(["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"]);

function checkBucket(check) {
  const bucket = String(check?.bucket ?? "").trim().toLowerCase();
  if (bucket === "fail" || bucket === "cancel") return "fail";
  if (bucket === "pending") return "pending";
  if (bucket === "pass" || bucket === "skipping") return "pass";
  const state = String(check?.state ?? "").trim().toUpperCase();
  if (FAIL_STATES.has(state)) return "fail";
  if (PENDING_STATES.has(state)) return "pending";
  return "pass";
}

function formatFailedChecks(failed) {
  return failed
    .slice(0, 12)
    .map((c) => {
      const name = String(c?.name || "Check").trim();
      const state = String(c?.state || c?.bucket || "failed").trim();
      const desc = String(c?.description || "").trim();
      const link = String(c?.link || "").trim();
      return "- " + name + " (" + state + ")" + (desc ? ": " + desc : "") + (link ? " (" + link + ")" : "");
    })
    .join("\n");
}

/**
 * Classifies `gh pr checks --required --json ...` output into `{ state: "passed" | "pending" | "failed" | "error", checks, summary?, message? }`.
 * A repository or branch with no required checks reports `"no required checks reported"` with exit 1; that counts as passed.
 */
export function parsePullRequestChecks(res) {
  const stdout = String(res?.stdout ?? "").trim();
  const stderr = String(res?.stderr ?? "").trim();
  const combined = [stderr, stdout].filter(Boolean).join("\n").trim();
  if (stdout.startsWith("[")) {
    try {
      const checks = JSON.parse(stdout);
      if (Array.isArray(checks)) {
        if (!checks.length) return { state: "passed", checks: [], required: false };
        const failed = checks.filter((c) => checkBucket(c) === "fail");
        if (failed.length) return { state: "failed", checks, failed, summary: formatFailedChecks(failed) };
        const pending = checks.filter((c) => checkBucket(c) === "pending");
        if (pending.length || res?.code === 8) {
          const pendingNames = pending.map((c) => String(c?.name || "").trim()).filter(Boolean);
          return { state: "pending", checks, pending, pendingNames };
        }
        return { state: "passed", checks, required: true };
      }
    } catch {}
  }
  if (/no (?:required )?checks reported/i.test(combined)) return { state: "passed", checks: [], required: false };
  if (res?.code === 0) return { state: "passed", checks: [], required: true };
  if (res?.code === 8) return { state: "pending", checks: [] };
  if (res?.code === 1 && /\bfail(?:ed|ing|ure)?\b/i.test(combined) && !/GraphQL|HTTP \d|not logged in|could not resolve|no pull requests? found/i.test(combined)) {
    return { state: "failed", checks: [], summary: combined };
  }
  return { state: "error", checks: [], message: combined || "Couldn't read pull request checks." };
}

/** Runs the GitHub CLI: `{ code, stdout, stderr }`, never throws. */
async function ghCli(args, { cwd } = {}) {
  try {
    const { stdout, stderr } = await run("gh", args, { cwd, maxBuffer: 4 * 1024 * 1024, timeout: 120_000, env: { ...ENV, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, windowsHide: true });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    return { code: typeof error.code === "number" ? error.code : -1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? error.message ?? "") };
  }
}

/** A job's title: the prompt's first line, cut at 80 characters. */
export const titleOf = (prompt) => {
  const line = String(prompt).trim().split("\n")[0];
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
};

/** What a job's bot is asked when the checkout moved on and their changes clash. */
export const catchUpPrompt = (job, conflicts) =>
  "The branch " + job.base + " moved on since this job started" + (conflicts?.length ? ", and it clashes with your changes in " + conflicts.join(", ") : "") +
  ". In your worktree, merge " + job.base + " into " + job.branch + ", resolve any conflicts, check that it still works, and commit the result.";

/** The files in a worktree that git doesn't track yet (ignored ones left out). */
async function untracked(path) {
  return ((await git(path, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true })) ?? "").split("\0").filter(Boolean);
}
/** Every path `git status` names in a worktree, untracked files one by one. */
async function changedPaths(path) {
  const parts = ((await git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { allowFail: true })) ?? "").split("\0");
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or a copy names where it came from in the next entry.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return paths;
}
/** A file the setup made: the setup's, not the job's. */
const setupOnly = (job, path) => !!job.setupFiles?.includes(path);
/**
 * Commits what a job left uncommitted in its worktree, but what its setup made. Hooks don't run (SAFE).
 * Nothing is committed when nothing else is left.
 */
async function commitLeftovers(job, message) {
  if (!(await changedPaths(job.path)).some((path) => !setupOnly(job, path))) return;
  await git(job.path, ["add", "-A"]);
  const setup = (job.setupFiles ?? []).filter((path) => existsSync(join(job.path, path)));
  for (let i = 0; i < setup.length; i += 100) await git(job.path, ["reset", "-q", "--", ...setup.slice(i, i + 100)], { allowFail: true });
  if ((await gitCode(job.path, ["diff", "--cached", "--quiet"])).code === 0) return;
  await git(job.path, ["commit", "--no-verify", "-m", message]);
}

/** Where a channel that follows a repository works when no folder is named (desktop/channel-repo.mjs). */
const repoFolder = (project) => (project.folders?.includes(project.repo?.root) ? project.repo.root : undefined);

/** What a setup that was running when Botkins stopped says. */
export const SETUP_INTERRUPTED = "The setup was interrupted when Botkins stopped. Start anyway, or remove the job.";

export class Jobs {
  constructor(ws) {
    this.ws = ws;
    /** Jobs whose setup, bring-in or removal is under way: no turn starts and nothing else changes them meanwhile. */
    this.busy = new Set();
    /** The GitHub CLI (`gh`), as `(args, { cwd }) => { code, stdout, stderr }`. Tests put a stand-in here. */
    this.gh = ghCli;
    /** Interval between `gh pr checks` polls while required checks are pending. Tests lower this. */
    this.checkPollMs = 15_000;
    /** Maximum time to wait for pending required checks before blocking the task (2 hours). Tests lower this. */
    this.checkMaxWaitMs = 2 * 60 * 60_000;
    // A setup can't still be running after a restart: it was cut off.
    for (const chat of ws.state.chats ?? []) {
      if (chat.job?.setup === "running") Object.assign(chat.job, { setup: "failed", setupError: SETUP_INTERRUPTED });
    }
  }
  /** Runs `work` with the job held busy, so no turn starts and no other job action runs until it ends. */
  async holding(chat, work) {
    this.idle(chat);
    this.busy.add(chat.id);
    try {
      return await work();
    } finally {
      this.busy.delete(chat.id);
    }
  }
  job(chatId) {
    const chat = this.ws.chat(chatId);
    if (!chat.job) throw new Error("This chat is not a job.");
    return chat;
  }
  idle(chat) {
    if (this.ws.active.has(chat.id)) throw new Error("Wait for the job to finish first.");
    if (this.busy.has(chat.id)) throw new Error("This job is setting up or changing its worktree. Wait for that to finish.");
  }

  /** Where a project's jobs would start: its repository, the checkout's branch and commit, and the setup to run. */
  async setupOf(projectId, folder) {
    const project = this.ws.projects.get(projectId);
    if (!project.folder) return { repo: false };
    folder ??= repoFolder(project);
    const path = this.ws.projects.folderOf(projectId, folder);
    const root = (await git(path, ["rev-parse", "--show-toplevel"], { allowFail: true }))?.trim();
    if (!root) return { repo: false, folder: path };
    const base = (await git(root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true }))?.trim() || null;
    const sha = (await git(root, ["rev-parse", "-q", "--verify", "HEAD"], { allowFail: true }))?.trim() || null;
    const changed = ((await git(root, ["status", "--porcelain=v1", "--untracked-files=no"], { allowFail: true })) ?? "").split("\n").filter(Boolean).length;
    const config = readConfig(root);
    return {
      repo: true,
      folder: path,
      root,
      base,
      sha,
      short: sha ? sha.slice(0, 7) : null,
      changed,
      setup: config.setup,
      branch: config.branch,
      file: config.file,
      hash: config.hash,
      ...(config.error && { error: config.error }),
      approved: !config.setup.length || project.jobSetup?.[root] === config.hash,
    };
  }

  /** The person saw the setup commands and said yes: kept for this version of the list (`hash`). */
  async approveSetup(projectId, folder, hash) {
    const project = this.ws.projects.get(projectId);
    const info = await this.setupOf(projectId, folder);
    if (!info.repo) throw new Error("This project's folder is not a git repository.");
    if (!info.hash || info.hash !== hash) throw new Error("The setup commands changed. Look at them again.");
    project.jobSetup = { ...project.jobSetup, [info.root]: hash };
    this.ws.save();
    return info.root;
  }

  /**
   * Starts one job for each bot: a chat in the project, a worktree (unless `where` is "checkout"), the
   * setup, then the prompt. Returns the chats' ids. `options`: { botIds, prompt, where?, folder?, mode?, carry? }.
   */
  async start(projectId, options = {}, author) {
    const prompt = textField(options?.prompt, 32000, "prompt");
    const identity = projectPromptIdentity(options, this.ws.state);
    if (options?.folder == null) options = { ...options, folder: repoFolder(this.ws.projects.get(projectId)) };
    const botIds = [...new Set(Array.isArray(options?.botIds) ? options.botIds : [])];
    if (!botIds.length || botIds.length > MAX_BOTS || botIds.some((id) => typeof id !== "string")) throw new Error("Choose 1 to " + MAX_BOTS + " bots.");
    const where = options.where === "checkout" ? "checkout" : "worktree";
    const project = this.ws.projects.get(projectId);
    // Every bot is checked before any job starts: a refusal halfway would leave some jobs started.
    for (const id of botIds) assertProject(this.ws.state, this.ws.bot(id), project);
    let info = null;
    let folder = null;
    if (where === "worktree") {
      if (!project.folder) throw new Error("A job in its own worktree needs a project folder that is a git repository. Choose “Your checkout”.");
      info = await this.setupOf(projectId, options.folder);
      if (!info.repo) throw new Error("This project's folder is not a git repository. Choose “Your checkout”.");
      if (!info.sha) throw new Error("This repository has no commits yet. Make a first commit, then start a job.");
      if (info.error) throw new Error(info.error);
      if (!info.approved) throw new Error("Look at this project's setup commands and allow them first.");
      folder = info.folder;
      // A channel that follows a repository starts its work from the base as it is on GitHub now (desktop/channel-repo.mjs).
      const latest = await this.ws.channelRepos?.beforeStart(project, info.root);
      if (latest) info = { ...info, ...latest };
    } else {
      folder = project.folder ? this.ws.projects.folderOf(projectId, options.folder) : null;
      if (botIds.length > 1) throw new Error("Jobs in your checkout go one at a time. Choose one bot, or give each its own worktree.");
      const busy = this.ws.projects.chats(projectId).find((c) => c.job?.where === "checkout" && c.job.state === "open" && (c.job.folder ?? null) === folder && this.ws.active.has(c.id));
      if (busy) throw new Error("A job is working in your checkout. Give this one its own worktree, or wait for it.");
    }
    // Changes not yet committed in the checkout go with each job when asked ("Bring uncommitted changes").
    const carry = where === "worktree" && options.carry === true && info.changed ? (await git(info.root, ["stash", "create"], { allowFail: true }))?.trim() || null : null;
    const ids = [];
    for (const botId of botIds) {
      const chatId = this.ws.projects.startChat([botId], projectId, options.mode, options.folder);
      const chat = this.ws.chat(chatId);
      chat.title = titleOf(prompt);
      chat.job = { prompt, where, state: "open", createdAt: Date.now(), ...(folder && { folder }), ...(typeof options.topic === "string" && options.topic.trim() && { topic: options.topic.trim().slice(0, 200) }), ...identity, ...(options.handoffFrom && { handoffFrom: options.handoffFrom }) };
      if (where === "worktree") {
        try {
          await this.makeWorktree(chat, info, carry);
        } catch (error) {
          chat.job.setup = "failed";
          chat.job.setupError = "The worktree couldn't be made: " + (error?.message ?? error);
        }
      }
      this.ws.save();
      ids.push(chatId);
      if (chat.job.setup !== "failed") void this.begin(chat, author, options.turn);
    }
    return ids;
  }

  async makeWorktree(chat, info, carry) {
    // A thread with a title (a task's) names its branch after it, not after the first words of a long prompt.
    let branch = branchFor(chat.job.topic ?? chat.job.prompt, info.branch);
    if ((await git(info.root, ["show-ref", "--verify", "--quiet", "refs/heads/" + branch], { allowFail: true })) !== null) branch += "-" + chat.id.replace(/-/g, "").slice(0, 6);
    if ((await git(info.root, ["check-ref-format", "--branch", branch], { allowFail: true })) === null) branch = "botkins/job-" + chat.id.replace(/-/g, "").slice(0, 8);
    const path = join(this.ws.dir, "worktrees", chat.id);
    mkdirSync(dirname(path), { recursive: true });
    await git(info.root, ["worktree", "add", "-b", branch, path, info.sha], { long: true });
    // The commands that run are the ones the person allowed (their hash was checked in `start`), kept with the job: a list changed since doesn't run.
    Object.assign(chat.job, { root: info.root, base: info.base ?? info.sha, baseSha: info.sha, branch, path, setup: info.setup.length ? "waiting" : "none", ...(info.setup.length && { commands: info.setup }) });
    if (carry && (await git(path, ["stash", "apply", carry], { allowFail: true })) === null) chat.job.carryFailed = true;
  }

  /** Runs the setup in the job's worktree, then sends its prompt. A setup that fails stops there: the page offers "Start anyway". */
  async begin(chat, author, turn) {
    const job = chat.job;
    if (job.where === "worktree" && job.setup === "waiting") {
      job.setup = "running";
      this.busy.add(chat.id);
      this.ws.save();
      try {
        if (!(await this.runSetup(job, chat))) return;
      } finally {
        this.busy.delete(chat.id);
      }
    }
    // The job may have been removed, or its chat deleted, while the setup ran: then nothing is sent, and
    // never into the person's checkout, which is where a job without its worktree would work.
    if (job.state !== "open" || !this.ws.state.chats.includes(chat)) return;
    if (job.where === "worktree" && !existsSync(job.path ?? "")) return;
    this.send(chat, author, turn);
  }
  /** Runs a job's setup commands in its worktree. False when one failed (the page offers "Start anyway"). */
  async runSetup(job, chat) {
    {
      for (const command of job.commands ?? []) {
        try {
          const shell = process.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", command]] : ["/bin/sh", ["-c", command]];
          const env = { ...process.env, BOTKINS_CHECKOUT: job.root, ROOT_WORKTREE_PATH: job.root, BOTKINS_WORKTREE: job.path };
          if (this.ws.compute) {
            const result = await supervisedRun(this.ws.compute, shell[0], shell[1], {
              command, cwd: job.path, timeoutMs: SETUP_LIMIT_MS, env, project: chat?.projectId, bot: chat?.botId, chat: chat?.id, tool: "setup",
            });
            if (result.code !== 0) throw Object.assign(new Error("Setup failed."), result);
          } else await run(shell[0], shell[1], { cwd: job.path, timeout: SETUP_LIMIT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env });
        } catch (error) {
          job.setup = "failed";
          const said = String(error?.stderr || error?.stdout || error?.message || "").trim().split("\n").slice(-3).join("\n");
          job.setupError = ("“" + command + "” failed" + (said ? ": " + said : ".")).slice(0, 600);
          this.ws.save();
          return false;
        }
        // Removed meanwhile: the rest of the setup doesn't run.
        if (job.state !== "open") return false;
      }
      job.setup = "done";
      // What the setup made that git would see (a copied .env that isn't ignored, say) is the setup's, not the job's:
      // it is left out of the job's changes and of what Bring in commits.
      job.setupFiles = (await untracked(job.path)).slice(0, MAX_SETUP_FILES);
      this.ws.save();
    }
    return true;
  }
  /** Sends the job's prompt. `context` is a task pipeline's turn (taskId, pipelineStageId, title) when a stage started it. */
  send(chat, author, context) {
    try {
      const identity = projectPromptIdentity(chat.job, this.ws.state);
      const turn = this.ws.submit(chat.id, chat.job.prompt, { delivery: "queue", ...(context && typeof context === "object" && context), ...(author && { author }), ...identity, ...(chat.job.handoffFrom && { handoffFrom: chat.job.handoffFrom }) });
      turn?.catch?.((error) => console.error("Job turn:", error?.message ?? error));
    } catch (error) {
      console.error("Job turn:", error?.message ?? error);
    }
  }
  /** "Start anyway": sends the prompt of a job whose setup failed or was not run. */
  startTurn(chatId, author) {
    const chat = this.job(chatId);
    this.idle(chat);
    if (chat.job.setup !== "failed" && chat.job.setup !== "waiting") throw new Error("This job has started already.");
    if (chat.job.where === "worktree" && !existsSync(chat.job.path ?? "")) throw new Error("This job has no worktree.");
    chat.job.setup = "skipped";
    this.ws.save();
    this.send(chat, author);
  }

  /** What the job changed, how far the checkout's branch moved since, what clashes, and whether it can be brought in now. */
  async status(chatId) {
    const chat = this.job(chatId);
    const job = chat.job;
    const working = this.ws.active.has(chat.id);
    if (job.where !== "worktree" || !job.root) return { where: job.where, state: job.state, working, canBringIn: false, reason: job.where === "checkout" ? "Its changes are in your checkout already." : "This job has no worktree." };
    const exists = !!job.path && existsSync(job.path);
    let tip = job.branch;
    let uncommitted = 0;
    if (exists) {
      // A commit of the worktree as it is, uncommitted changes included, made without touching it.
      const snapshot = (await git(job.path, ["stash", "create"], { allowFail: true }))?.trim();
      if (snapshot) tip = snapshot;
      uncommitted = (await changedPaths(job.path)).filter((path) => !setupOnly(job, path)).length;
    }
    const known = (await git(job.root, ["rev-parse", "-q", "--verify", job.base], { allowFail: true })) !== null;
    const base = known ? job.base : job.baseSha;
    const fork = (await git(job.root, ["merge-base", base, tip], { allowFail: true }))?.trim() || job.baseSha;
    const behind = Number((await git(job.root, ["rev-list", "--count", fork + ".." + base], { allowFail: true })) ?? 0) || 0;
    const ahead = Number((await git(job.root, ["rev-list", "--count", fork + ".." + job.branch], { allowFail: true })) ?? 0) || 0;
    const files = parseNumstat(await git(job.root, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", fork, tip], { allowFail: true }));
    const fresh = exists ? (await untracked(job.path)).filter((path) => !setupOnly(job, path)) : [];
    for (const path of fresh.slice(0, 200)) if (!files.some((file) => file.path === path)) files.push({ path, added: 0, removed: 0, new: true });
    const conflicts = job.state === "open" ? await conflictsOf(job.root, base, tip) : [];
    const checkout = (await git(job.root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true }))?.trim() || null;
    const checkoutChanged = ((await git(job.root, ["status", "--porcelain=v1", "--untracked-files=no"], { allowFail: true })) ?? "").split("\n").filter(Boolean).length;
    const reason =
      job.state === "brought-in" ? "Brought in." :
      job.state === "removed" ? "Its worktree was removed." :
      working ? "The bot is still working." :
      !exists ? "Its worktree is gone." :
      !files.length ? "Nothing changed yet." :
      conflicts === null ? "This computer's git is too old to check for conflicts (2.38 or newer is needed)." :
      conflicts.length ? "It clashes with " + job.base + " in " + conflicts.length + (conflicts.length === 1 ? " file." : " files.") :
      checkout !== job.base ? "Your checkout is on " + (checkout ?? "no branch") + ". Switch it to " + job.base + " first." :
      checkoutChanged ? "Your checkout has changes that aren't committed. Commit or stash them first." : "";
    return {
      where: job.where,
      state: job.state,
      working,
      branch: job.branch,
      base: job.base,
      baseSha: job.baseSha.slice(0, 7),
      exists,
      ahead,
      behind,
      uncommitted,
      files: files.slice(0, 300),
      added: files.reduce((n, file) => n + file.added, 0),
      removed: files.reduce((n, file) => n + file.removed, 0),
      conflicts: conflicts ?? [],
      ...(conflicts === null && { conflictsUnknown: true }),
      checkout,
      checkoutChanged,
      canBringIn: job.state === "open" && !reason,
      reason,
      ...(job.mergedSha && { mergedSha: job.mergedSha }),
    };
  }

  /** "Bring in": commits what is left in the worktree, merges the job's branch into the checkout, and removes the worktree. */
  bringIn(chatId, message) {
    const chat = this.job(chatId);
    return this.holding(chat, () => this.bringInHeld(chat, message));
  }
  async bringInHeld(chat, message) {
    const job = chat.job;
    if (job.where !== "worktree") throw new Error("This job worked in your checkout: its changes are there already.");
    if (job.state !== "open") throw new Error(job.state === "brought-in" ? "This job was brought in already." : "This job's worktree was removed.");
    if (!job.path || !existsSync(job.path)) throw new Error("This job's worktree is gone.");
    const words = message === undefined || message === null || message === "" ? "Botkins: " + titleOf(job.prompt) : textField(message, 2000, "commit message");
    await commitLeftovers(job, words);
    await this.ws.channelRepos?.beforeShip(chat);
    const checkout = (await git(job.root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true }))?.trim() || null;
    if (checkout !== job.base) throw new Error("Your checkout is on " + (checkout ?? "no branch") + ". Switch it to " + job.base + ", then bring the job in.");
    if (((await git(job.root, ["status", "--porcelain=v1", "--untracked-files=no"])) ?? "").trim()) throw new Error("Your checkout has changes that aren't committed. Commit or stash them, then bring the job in.");
    const conflicts = await conflictsOf(job.root, job.base, job.branch);
    if (conflicts === null) throw new Error("This computer's git is too old to check for conflicts first (2.38 or newer is needed).");
    if (conflicts.length) return { ok: false, conflicts };
    const merged = await gitCode(job.root, ["merge", "--no-ff", "--no-edit", "-m", "Bring in " + job.branch + ": " + titleOf(job.prompt), job.branch]);
    if (merged.code !== 0) {
      await git(job.root, ["merge", "--abort"], { allowFail: true });
      throw new Error("The merge didn't finish: " + String(merged.stderr || merged.stdout).trim().split("\n").at(-1));
    }
    job.mergedSha = (await git(job.root, ["rev-parse", "--short", "HEAD"])).trim();
    await this.dropWorktree(job);
    job.state = "brought-in";
    job.broughtAt = Date.now();
    this.ws.save();
    // A task pipeline's Ship gate waits on this (desktop/pipelines.mjs).
    this.ws.events?.emit("job.broughtIn", { chat });
    return { ok: true, commit: job.mergedSha };
  }

  /**
   * Where a job's branch can go as a pull request: `{ repo: "owner/name" }` when the repository's `origin` is on
   * github.com and the GitHub CLI is signed in there, else null (the job is brought in locally instead).
   */
  async pullRequestTarget(chatId) {
    const job = this.job(chatId).job;
    if (job.where !== "worktree" || !job.root) return null;
    const url = (await git(job.root, ["remote", "get-url", "origin"], { allowFail: true }))?.trim();
    const repo = githubRepoOf(url);
    if (!repo) return null;
    const auth = await this.gh(["auth", "status", "--hostname", "github.com"], { cwd: job.root });
    return auth.code === 0 ? { repo } : null;
  }
  /** Reads the repository's default branch, normal merge method, and delete-branch-on-merge flag from GitHub (`gh repo view`). */
  async repoMergeInfo(repo, cwd) {
    const res = await this.gh(
      ["repo", "view", repo, "--json", "defaultBranchRef,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed,viewerDefaultMergeMethod,deleteBranchOnMerge"],
      { cwd },
    );
    if (res.code !== 0) return { defaultBranch: null, mergeFlag: "--merge", deleteBranchOnMerge: false };
    const raw = String(res.stdout ?? "").trim();
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return {
          defaultBranch: parsed.defaultBranchRef?.name || null,
          mergeFlag: mergeMethodFlag(parsed),
          deleteBranchOnMerge: parsed.deleteBranchOnMerge === true,
        };
      }
    } catch {
      if (raw && !raw.includes("\n")) return { defaultBranch: raw, mergeFlag: "--merge", deleteBranchOnMerge: false };
    }
    return { defaultBranch: null, mergeFlag: "--merge", deleteBranchOnMerge: false };
  }
  /** The repository's default branch name on `origin`, from git symbolic-ref, GitHub, or the job's base. */
  async defaultBranchOf(job, target, cwd) {
    const sym = (await git(job.root, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], { allowFail: true }))?.trim();
    if (sym && sym.startsWith("origin/")) return sym.slice("origin/".length);
    if (target) {
      const info = await this.repoMergeInfo(target.repo, cwd);
      if (info.defaultBranch) return info.defaultBranch;
    }
    if (job.base && !/^[0-9a-f]{7,40}$/i.test(job.base)) return job.base;
    for (const name of ["main", "master"]) {
      const exists = (await git(job.root, ["rev-parse", "-q", "--verify", "refs/remotes/origin/" + name], { allowFail: true }))?.trim();
      if (exists) return name;
    }
    return null;
  }
  /**
   * Whether a job's branch is already merged: its PR is merged on GitHub (`gh pr list --state merged` or
   * `gh pr view`, matching the branch's head commit against `headRefOid`), or its head commit is already an
   * ancestor of `origin/<default>`. Never touches the local checkout.
   */
  async branchMerged(chatId, { target, prUrl } = {}) {
    const chat = this.ws.state.chats.find((c) => c.id === chatId);
    const job = chat?.job;
    if (!job || job.where !== "worktree") return { merged: false };
    if (job.state === "brought-in") {
      return { merged: true, via: "brought_in", ...(job.mergedSha && { mergeCommit: job.mergedSha }), ...(job.prUrl && { url: job.prUrl }) };
    }
    if (!job.root || !job.branch) return { merged: false };
    const hasWorktree = Boolean(job.path && existsSync(job.path));
    const hasUncommitted = hasWorktree ? (await changedPaths(job.path)).some((path) => !setupOnly(job, path)) : false;
    if (hasUncommitted) return { merged: false };
    const cwd = hasWorktree ? job.path : job.root;
    const head =
      (await git(job.root, ["rev-parse", "-q", "--verify", "refs/heads/" + job.branch], { allowFail: true }))?.trim() ||
      (hasWorktree ? (await git(job.path, ["rev-parse", "-q", "--verify", "HEAD"], { allowFail: true }))?.trim() : null) ||
      null;
    const prCoversHead = async (headRefOid) => {
      if (!head) return true;
      if (!headRefOid) return false;
      if (head === headRefOid) return true;
      return (await gitCode(job.root, ["merge-base", "--is-ancestor", head, headRefOid])).code === 0;
    };
    const resolvedTarget = target !== undefined ? target : await this.pullRequestTarget(chatId).catch(() => null);
    const knownUrl = prUrl || job.prUrl || null;
    if (resolvedTarget) {
      const listed = await this.gh(
        ["pr", "list", "--repo", resolvedTarget.repo, "--head", job.branch, "--state", "merged", "--limit", "10", "--json", "url,mergeCommit,headRefOid,mergedAt"],
        { cwd },
      );
      if (listed.code === 0) {
        for (const mergedPr of parseMergedPrs(listed.stdout)) {
          if (await prCoversHead(mergedPr.headRefOid)) {
            return { merged: true, via: "pr", ...(mergedPr.url && { url: mergedPr.url }), ...(mergedPr.mergeCommit && { mergeCommit: mergedPr.mergeCommit }) };
          }
        }
      }
      if (knownUrl) {
        const viewed = await this.gh(["pr", "view", knownUrl, "--repo", resolvedTarget.repo, "--json", "state,url,mergeCommit,headRefOid"], { cwd });
        const info = viewed.code === 0 ? parsePrView(viewed.stdout) : null;
        if (info?.state === "MERGED" && (await prCoversHead(info.headRefOid))) {
          return { merged: true, via: "pr", ...(info.url && { url: info.url }), ...(info.mergeCommit && { mergeCommit: info.mergeCommit }) };
        }
      }
    }
    if (!head || (job.baseSha && head === job.baseSha)) return { merged: false };
    const originUrl = (await git(job.root, ["remote", "get-url", "origin"], { allowFail: true }))?.trim();
    if (!originUrl) return { merged: false };
    const defaultBranch = await this.defaultBranchOf(job, resolvedTarget, cwd);
    if (!defaultBranch) return { merged: false };
    const remoteRef = "refs/remotes/origin/" + defaultBranch;
    const isAncestor = async () => {
      const refExists = (await git(job.root, ["rev-parse", "-q", "--verify", remoteRef], { allowFail: true }))?.trim();
      if (!refExists) return false;
      return (await gitCode(job.root, ["merge-base", "--is-ancestor", head, remoteRef])).code === 0;
    };
    let ancestor = await isAncestor();
    if (!ancestor && (!githubRepoOf(originUrl) || this.gh === ghCli)) {
      const fetchArgs = githubRepoOf(originUrl)
        ? ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential", "fetch", "--no-tags", "origin", defaultBranch]
        : ["fetch", "--no-tags", "origin", defaultBranch];
      await gitCode(job.root, fetchArgs);
      ancestor = await isAncestor();
    }
    if (!ancestor) return { merged: false };
    const merges = (await git(job.root, ["rev-list", "--merges", "--ancestry-path", "--first-parent", head + ".." + remoteRef], { allowFail: true }))?.trim();
    const mergeCommit = merges ? merges.split(/\r?\n/).filter(Boolean).at(-1) : head;
    return { merged: true, via: "ancestor", ...(knownUrl && { url: knownUrl }), mergeCommit };
  }
  /** Records a remote merge on the job and cleans up its worktree without touching the local checkout. */
  async markMergedHeld(job, { url, repo, mergeCommit } = {}) {
    if (url && !job.prUrl) job.prUrl = url;
    if (repo && !job.prRepo) job.prRepo = repo;
    if (mergeCommit) job.mergedSha = mergeCommit;
    if (job.where === "worktree" && job.state === "open") {
      await this.dropWorktree(job);
      job.state = "brought-in";
      job.broughtAt = Date.now();
    }
    this.ws.save();
  }
  async markMerged(chatId, opts = {}) {
    const chat = this.ws.state.chats.find((c) => c.id === chatId);
    if (!chat?.job) return;
    if (this.ws.active.has(chat.id) || this.busy.has(chat.id)) {
      if (opts.url && !chat.job.prUrl) chat.job.prUrl = opts.url;
      if (opts.repo && !chat.job.prRepo) chat.job.prRepo = opts.repo;
      if (opts.mergeCommit) chat.job.mergedSha = opts.mergeCommit;
      this.ws.save();
      return;
    }
    return this.holding(chat, () => this.markMergedHeld(chat.job, opts));
  }
  /**
   * Ship as a pull request: commits what is left in the worktree, pushes the job's branch to `origin`, and opens a pull
   * request on GitHub (or finds the one already open for the branch), assigned to the repository's owner. The
   * checkout is never touched and the worktree stays, so a send-back can keep working on the same branch.
   * `{ title, body, prUrl }`. Returns `{ ok: true, url }`, or `{ ok: true, empty: true }` when the branch has nothing to ship.
   */
  openPullRequest(chatId, { title, body = "", prUrl } = {}) {
    const chat = this.job(chatId);
    return this.holding(chat, () => this.openPullRequestHeld(chat, { title, body, prUrl }));
  }
  async openPullRequestHeld(chat, { title, body, prUrl }) {
    const job = chat.job;
    if (job.where !== "worktree" || job.state !== "open") throw new Error("Only an open job in its own worktree can open a pull request.");
    if (!job.path || !existsSync(job.path)) throw new Error("This job's worktree is gone.");
    const target = await this.pullRequestTarget(chat.id);
    if (!target) throw new Error("This repository has no GitHub remote, or the GitHub CLI isn't signed in.");
    const name = textField(title || titleOf(job.prompt), 200, "title");
    await commitLeftovers(job, "Botkins: " + name);
    await this.ws.channelRepos?.beforeShip(chat);
    const knownUrl = job.prUrl || prUrl || null;
    const ahead = Number((await git(job.path, ["rev-list", "--count", job.baseSha + ".." + job.branch], { allowFail: true }))?.trim() || 0);
    if (!ahead && !knownUrl) return { ok: true, empty: true };
    if (ahead > 0) {
      // The push runs in the worktree, with the repository's hooks off (SAFE) and the GitHub CLI as the only credential helper.
      const pushed = await gitCode(job.path, ["-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=!gh auth git-credential", "push", "origin", "refs/heads/" + job.branch + ":refs/heads/" + job.branch]);
      if (pushed.code !== 0) throw new Error("The branch couldn't be pushed: " + lastLine({ stderr: pushed.stderr || pushed.stdout }));
      job.pushedAt = Date.now();
      this.ws.channelRepos?.shipped(chat);
    }
    const found = await this.gh(["pr", "list", "--repo", target.repo, "--head", job.branch, "--state", "open", "--json", "url", "--jq", ".[0].url // \"\""], { cwd: job.path });
    let url = found.code === 0 ? pullRequestUrlOf(found.stdout) : null;
    if (!url && knownUrl) {
      const viewed = await this.gh(["pr", "view", knownUrl, "--repo", target.repo, "--json", "state,url"], { cwd: job.path });
      const info = viewed.code === 0 ? parsePrView(viewed.stdout) : null;
      if (info?.state === "OPEN") url = info.url || pullRequestUrlOf(knownUrl);
    }
    if (!url) {
      const info = await this.repoMergeInfo(target.repo, job.path);
      const base = info.defaultBranch || job.base;
      const owner = target.repo.split("/")[0];
      const args = ["pr", "create", "--repo", target.repo, "--head", job.branch, "--base", base, "--title", name, "--body", String(body || "Opened by Botkins.").slice(0, 60_000)];
      let made = await this.gh([...args, "--assignee", owner], { cwd: job.path });
      // An organization can't be assigned: the pull request is opened without an assignee then.
      if (made.code !== 0) made = await this.gh(args, { cwd: job.path });
      url = pullRequestUrlOf(made.stdout);
      if (made.code !== 0 || !url) throw new Error("The pull request couldn't be opened: " + lastLine({ stderr: made.stderr || made.stdout || "no link came back" }));
    }
    job.prUrl = url;
    job.prRepo = target.repo;
    this.ws.save();
    this.ws.events?.emit("job.pullRequest", { chat, url });
    return { ok: true, url };
  }
  /** Checks the status of required checks on a pull request via `gh pr checks --required`. */
  async pullRequestChecks(chatId, { url, repo }) {
    const chat = this.ws.state.chats.find((c) => c.id === chatId);
    const job = chat?.job;
    const cwd = (job?.path && existsSync(job.path) ? job.path : job?.root) || process.cwd();
    const res = await this.gh(
      ["pr", "checks", url, "--repo", repo, "--required", "--json", "name,state,bucket,description,link,workflow"],
      { cwd },
    );
    return parsePullRequestChecks(res);
  }
  /** Best-effort remote head branch cleanup after a bypass merge when the repository does not auto-delete branches on merge. */
  async deleteRemoteHeadBranch(repo, branch, { cwd, defaultBranch, deleteBranchOnMerge, isCrossRepository } = {}) {
    if (deleteBranchOnMerge || isCrossRepository) return;
    const name = String(branch ?? "").trim();
    if (!name || (defaultBranch && name === defaultBranch)) return;
    try {
      await this.gh(["api", "-X", "DELETE", "repos/" + repo + "/git/refs/heads/" + encodeBranchRef(name)], { cwd });
    } catch {}
  }
  /**
   * Merges an open pull request on GitHub using the repository's normal merge method (no local checkout merge).
   * When `bypassRules` is true (opt-in per project or task) and branch rules refuse the merge after required checks
   * passed, tries REST `PUT repos/<repo>/pulls/<n>/merge` first and falls back once to `gh pr merge --admin` for
   * classic branch protection repos, cleaning up the remote head branch best-effort when `deleteBranchOnMerge` is off.
   * Records `mergeCommit` on the job and drops the worktree once merged.
   */
  mergePullRequest(chatId, { url, repo, bypassRules = false } = {}) {
    const chat = this.job(chatId);
    return this.holding(chat, () => this.mergePullRequestHeld(chat, { url, repo, bypassRules }));
  }
  async mergePullRequestHeld(chat, { url, repo, bypassRules = false }) {
    const job = chat.job;
    const cwd = (job.path && existsSync(job.path) ? job.path : job.root) || process.cwd();
    const target = repo ? { repo } : await this.pullRequestTarget(chat.id);
    if (!target) return { ok: false, reason: "This repository has no GitHub remote, or the GitHub CLI isn't signed in." };
    const prRef = url || job.prUrl;
    if (!prRef) return { ok: false, reason: "No pull request URL to merge." };
    const info = await this.repoMergeInfo(target.repo, cwd);
    const viewPr = async () => {
      const viewed = await this.gh(
        ["pr", "view", prRef, "--repo", target.repo, "--json", "state,url,mergeCommit,headRefName,isCrossRepository"],
        { cwd },
      );
      return viewed.code === 0 ? parsePrView(viewed.stdout) : null;
    };
    const merged = await this.gh(["pr", "merge", prRef, "--repo", target.repo, info.mergeFlag], { cwd });
    let pr = await viewPr();
    if (merged.code === 0 && pr?.state === "OPEN") {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(this.checkPollMs, 1000));
        timer.unref?.();
      });
      pr = await viewPr();
    }
    if (merged.code !== 0) {
      if (pr?.state === "MERGED") {
        await this.markMergedHeld(job, { url: pr.url || prRef, repo: target.repo, mergeCommit: pr.mergeCommit });
        return { ok: true, alreadyMerged: true, url: pr.url || prRef, ...(pr.mergeCommit && { mergeCommit: pr.mergeCommit }) };
      }
      const firstError = (merged.stderr || merged.stdout || "").trim() || "Pull request merge was refused.";
      if (bypassRules && isBranchRuleRefusal(firstError)) {
        const prNumber = pullRequestNumberOf(pr?.url || prRef);
        const cleanupHeadBranch = (prInfo) =>
          this.deleteRemoteHeadBranch(target.repo, prInfo?.headRefName || pr?.headRefName || job.branch, {
            cwd,
            defaultBranch: info.defaultBranch,
            deleteBranchOnMerge: info.deleteBranchOnMerge,
            isCrossRepository: prInfo?.isCrossRepository || pr?.isCrossRepository,
          });
        let restError = null;
        let afterPr = pr;
        if (prNumber) {
          const method = mergeMethodName(info.mergeFlag);
          const retried = await this.gh(
            ["api", "-X", "PUT", "repos/" + target.repo + "/pulls/" + prNumber + "/merge", "-f", "merge_method=" + method],
            { cwd },
          );
          if (retried.code === 0) {
            let apiData = null;
            try {
              apiData = JSON.parse(String(retried.stdout ?? ""));
            } catch {}
            if (apiData?.merged !== false) {
              const finalUrl = pr?.url || prRef;
              let commit = typeof apiData?.sha === "string" && apiData.sha.trim() ? apiData.sha.trim() : null;
              if (!commit) {
                const afterView = await viewPr();
                commit = afterView?.mergeCommit || null;
                if (afterView) afterPr = afterView;
              }
              await cleanupHeadBranch(afterPr);
              await this.markMergedHeld(job, { url: finalUrl, repo: target.repo, mergeCommit: commit });
              return { ok: true, bypassed: true, via: "rest", url: finalUrl, ...(commit && { mergeCommit: commit }) };
            }
          }
          afterPr = (await viewPr()) ?? afterPr;
          if (afterPr?.state === "MERGED") {
            await cleanupHeadBranch(afterPr);
            await this.markMergedHeld(job, { url: afterPr.url || prRef, repo: target.repo, mergeCommit: afterPr.mergeCommit });
            return { ok: true, alreadyMerged: true, url: afterPr.url || prRef, ...(afterPr.mergeCommit && { mergeCommit: afterPr.mergeCommit }) };
          }
          restError = (retried.stderr || retried.stdout || "").trim() || "Ruleset bypass merge was refused.";
        }
        // Classic branch protection fallback: when REST merge fails and the PR is still open, try `gh pr merge --admin` once.
        if (!afterPr?.state || afterPr.state === "OPEN") {
          const adminMerged = await this.gh(["pr", "merge", prRef, "--repo", target.repo, info.mergeFlag, "--admin"], { cwd });
          let adminPr = await viewPr();
          if (adminMerged.code === 0 && adminPr?.state === "OPEN") {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, Math.min(this.checkPollMs, 1000));
              timer.unref?.();
            });
            adminPr = await viewPr();
          }
          if ((adminMerged.code === 0 && (!adminPr?.state || adminPr.state === "MERGED")) || adminPr?.state === "MERGED") {
            const finalUrl = adminPr?.url || afterPr?.url || prRef;
            const commit = adminPr?.mergeCommit || null;
            await cleanupHeadBranch(adminPr ?? afterPr);
            await this.markMergedHeld(job, { url: finalUrl, repo: target.repo, mergeCommit: commit });
            return { ok: true, bypassed: true, via: "admin", url: finalUrl, ...(commit && { mergeCommit: commit }) };
          }
          const adminError =
            (adminMerged.stderr || adminMerged.stdout || "").trim() ||
            (adminPr?.state ? "Pull request did not merge (state: " + adminPr.state + ")." : "Admin merge fallback was refused.");
          const lines = [firstError];
          if (restError) lines.push("Ruleset bypass retry also failed: " + restError);
          lines.push("Admin merge fallback also failed: " + adminError);
          return { ok: false, reason: lines.join("\n") };
        }
        if (restError) {
          return { ok: false, reason: firstError + "\nRuleset bypass retry also failed: " + restError };
        }
      }
      return { ok: false, reason: firstError };
    }
    if (pr?.state && pr.state !== "MERGED") {
      return { ok: false, reason: "Pull request did not merge (state: " + pr.state + ")." };
    }
    const finalUrl = pr?.url || prRef;
    const commit = pr?.mergeCommit || null;
    await this.markMergedHeld(job, { url: finalUrl, repo: target.repo, mergeCommit: commit });
    return { ok: true, url: finalUrl, ...(commit && { mergeCommit: commit }) };
  }

  /** "Catch up": asks the job's bot to merge the checkout's branch into its own, in its worktree. */
  async catchUp(chatId, author) {
    const chat = this.job(chatId);
    this.idle(chat);
    const job = chat.job;
    if (job.where !== "worktree" || job.state !== "open") throw new Error("Only an open job in its own worktree can catch up.");
    const conflicts = await conflictsOf(job.root, job.base, job.branch);
    const { agentOrigin } = projectPromptIdentity(job, this.ws.state);
    const turn = this.ws.submit(chat.id, catchUpPrompt(job, conflicts ?? []), { delivery: "queue", ...(author && { author }), ...(agentOrigin && { agentOrigin }) });
    turn?.catch?.((error) => console.error("Job turn:", error?.message ?? error));
  }

  /** Removes a job's worktree and keeps its branch. */
  removeWorktree(chatId) {
    const chat = this.job(chatId);
    if (chat.job.where !== "worktree" || chat.job.state !== "open") throw new Error("This job has no worktree to remove.");
    return this.holding(chat, () => this.removeHeld(chat));
  }
  async removeHeld(chat) {
    // What wasn't committed goes on the job's branch first: the branch stays, so nothing is lost.
    const path = chat.job.path;
    if (path && existsSync(path)) await commitLeftovers(chat.job, "Botkins: unfinished work of " + titleOf(chat.job.prompt)).catch(() => {});
    await this.dropWorktree(chat.job);
    chat.job.state = "removed";
    this.ws.save();
  }
  async dropWorktree(job) {
    delete job.setupFiles;
    if (!job.path) return;
    await git(job.root, ["worktree", "remove", "--force", job.path], { allowFail: true });
    if (existsSync(job.path)) rmSync(job.path, { recursive: true, force: true });
    await git(job.root, ["worktree", "prune"], { allowFail: true });
  }
  /** A deleted chat's worktree goes with it. What wasn't committed goes on the branch first, and the branch stays. */
  forget(chat) {
    if (chat?.job?.where !== "worktree" || chat.job.state !== "open" || !chat.job.path) return;
    const job = chat.job;
    job.state = "removed";
    void (async () => {
      if (existsSync(job.path)) await commitLeftovers(job, "Botkins: unfinished work of " + titleOf(job.prompt)).catch(() => {});
      await this.dropWorktree(job);
    })().catch(() => {});
  }
}
