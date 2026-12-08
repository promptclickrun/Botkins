// Botkins Router v2.2: the git side of a routed turn.
//
// - `snapshot(dir)` writes the folder as it is now (tracked and untracked files, .gitignore kept) as a git tree,
//   through a throwaway index, so neither the person's index nor their files change. Two snapshots give the exact
//   diff of a turn (`diffTrees`): what the critics and the judge read.
// - `createSandbox` makes a throwaway, detached git worktree under Botkins' data folder (never /tmp) holding the
//   chat's folder exactly as it was (uncommitted and untracked files included). A Cascade draft that may write works
//   there, so the chat's checkout stays untouched while the draft is drafted and judged.
// - `applySandbox` applies the sandbox's changes to the chat's folder in one `git apply` (all or nothing), only once
//   the draft was accepted or repaired. `removeSandbox` removes the worktree and prunes it, on every ending.
// Git runs with the repository's own programs off (projects.mjs SAFE, filter and merge drivers overridden).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ENV, filterOverrides, SAFE } from "./projects.mjs";

const TIMEOUT_MS = 60_000;
const MAX_BUFFER = 32 * 1024 * 1024;

/** Runs git in `cwd`. Resolves `{ code, stdout, stderr }`; never throws. `input` goes to its stdin. */
export async function git(cwd, args, { input, env } = {}) {
  const overrides = await filterOverrides(cwd).catch(() => []);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", ["-C", cwd, ...SAFE, ...overrides, ...args], { env: { ...ENV, ...env }, windowsHide: true });
    } catch (error) {
      return resolve({ code: -1, stdout: "", stderr: String(error?.message ?? error) });
    }
    const out = [];
    const err = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BUFFER) out.push(chunk);
    });
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: "", stderr: String(error?.message ?? error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** The top of the git work tree `dir` is in, or null when it isn't in one (or git is missing). */
export async function repoRoot(dir) {
  if (!dir || !existsSync(dir)) return null;
  const r = await git(dir, ["rev-parse", "--show-toplevel"]);
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/**
 * The folder as it is now, as a git tree id (tracked and untracked files; ignored ones left out), or null when it
 * isn't a repository. A throwaway index (`scratch`) is used, so the repository's own index is never touched.
 */
export async function snapshot(dir, scratch) {
  const root = await repoRoot(dir);
  if (!root) return null;
  mkdirSync(scratch, { recursive: true });
  const index = join(scratch, "index-" + process.pid + "-" + Math.random().toString(36).slice(2));
  const env = { GIT_INDEX_FILE: index };
  try {
    const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
    if (head.code === 0) await git(root, ["read-tree", "HEAD"], { env });
    const added = await git(root, ["add", "-A", "--", "."], { env });
    if (added.code !== 0) return null;
    const tree = await git(root, ["write-tree"], { env });
    return tree.code === 0 ? tree.stdout.trim() || null : null;
  } finally {
    rmSync(index, { force: true });
  }
}

/** The diff between two trees of `dir`'s repository (binary when asked), or "" when there is none. */
export async function diffTrees(dir, from, to, { binary = false } = {}) {
  if (!from || !to || from === to) return "";
  const r = await git(dir, ["diff", "--no-color", "--no-ext-diff", ...(binary ? ["--binary"] : []), from, to]);
  return r.code === 0 ? r.stdout : "";
}

/**
 * A throwaway worktree for one routed turn: detached at HEAD, then reset to `base` (the chat's folder as it was,
 * uncommitted and untracked files included). Under `<dataDir>/worktrees/router-<id>`. Returns
 * `{ root, path, base, folder }` (`folder`: where the chat's folder is inside it), or null when it can't be made.
 */
export async function createSandbox(dir, dataDir, id) {
  const root = await repoRoot(dir);
  if (!root) return null;
  const scratch = join(dataDir, "scratch", "router");
  const base = await snapshot(root, scratch);
  if (!base) return null;
  const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (head.code !== 0) return null;
  const parent = join(dataDir, "worktrees");
  mkdirSync(parent, { recursive: true });
  const path = join(parent, "router-" + String(id).replace(/[^\w.-]/g, "_"));
  if (existsSync(path)) await removeSandbox({ root, path });
  const added = await git(root, ["worktree", "add", "--detach", "--no-checkout", path, head.stdout.trim()]);
  if (added.code !== 0) return null;
  // The chat's folder as it was, files and index both, in the worktree (git shares the object store).
  const reset = await git(path, ["read-tree", "-u", "--reset", base]);
  if (reset.code !== 0) {
    await removeSandbox({ root, path });
    return null;
  }
  const rel = dir === root ? "" : dir.slice(root.length).replace(/^[\\/]+/, "");
  return { root, path, base, folder: rel ? join(path, rel) : path };
}

/**
 * Applies what changed in the sandbox since it was made to the chat's repository, all or nothing (`git apply`).
 * Returns `{ applied, files, error? }`: `applied` false with an error when the chat's folder changed in a way the
 * patch no longer fits; then nothing changed.
 */
export async function applySandbox(box, dataDir, { live = () => true } = {}) {
  if (!box?.path || !existsSync(box.path)) return { applied: false, files: 0, error: "the sandbox is gone" };
  const now = await snapshot(box.path, join(dataDir, "scratch", "router"));
  if (!now) return { applied: false, files: 0, error: "the sandbox couldn't be read" };
  const patch = await diffTrees(box.path, box.base, now, { binary: true });
  if (!patch.trim()) return { applied: true, files: 0 };
  const files = (patch.match(/^diff --git /gm) ?? []).length;
  const check = await git(box.root, ["apply", "--check", "--binary", "--whitespace=nowarn", "-"], { input: patch });
  if (check.code !== 0) return { applied: false, files, error: (check.stderr.trim().split("\n").at(-1) || "the patch doesn't apply").slice(0, 300) };
  if (!live()) return { applied: false, files, error: "the turn was stopped" };
  const r = await git(box.root, ["apply", "--binary", "--whitespace=nowarn", "-"], { input: patch });
  return r.code === 0 ? { applied: true, files } : { applied: false, files, error: (r.stderr.trim().split("\n").at(-1) || "git apply failed").slice(0, 300) };
}

/** Removes a sandbox worktree and prunes it. Never throws. */
export async function removeSandbox(box) {
  if (!box?.path) return;
  if (box.root) await git(box.root, ["worktree", "remove", "--force", box.path]);
  rmSync(box.path, { recursive: true, force: true });
  if (box.root) await git(box.root, ["worktree", "prune"]);
}
