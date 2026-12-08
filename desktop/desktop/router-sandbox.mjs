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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ENV, filterOverrides, SAFE } from "./projects.mjs";

const TIMEOUT_MS = 60_000;
/** The most a git command may print. Past it the command fails (code OVERFLOW): output is never cut short silently. */
export const LIMITS = { maxBuffer: 32 * 1024 * 1024 };
export const OVERFLOW = -2;

/**
 * Runs git in `cwd`. Resolves `{ code, stdout, stderr }`; never throws. `input` (a string or a Buffer) goes to its
 * stdin; with `raw`, stdout is a Buffer of git's exact bytes. Output past
 * LIMITS.maxBuffer kills git and resolves code OVERFLOW, never a partial stdout with git's own success code.
 */
export async function git(cwd, args, { input, env, raw = false } = {}) {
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
    let overflow = false;
    let timedOut = false;
    const max = LIMITS.maxBuffer;
    const timer = setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size <= max) out.push(chunk);
      else if (!overflow) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: "", stderr: String(error?.message ?? error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (overflow) return resolve({ code: OVERFLOW, stdout: "", stderr: "git printed more than " + max + " bytes" });
      if (timedOut) return resolve({ code: -1, stdout: "", stderr: "git timed out" });
      // `raw`: stdout as the exact bytes git wrote (a patch to apply); otherwise decoded as UTF-8 text.
      const bytes = Buffer.concat(out);
      resolve({ code: code ?? -1, stdout: raw ? bytes : bytes.toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => {});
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

/** Files whose contents never go to another model (a critic or the judge): keys, env files, credentials. */
const SECRET_PATH = /(^|\/)(\.env(\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|.*\.(pem|key|p12|pfx|keystore|jks))$/i;
export const isSecretPath = (path) => SECRET_PATH.test(path);

/**
 * The changes between two trees as git reports them in NUL-delimited metadata (paths never quoted), with rename and
 * copy detection on: `[{ status, paths: [path] | [from, to] }]`. Null when git fails or the metadata isn't complete
 * and well formed (the caller then fails closed).
 */
export async function changedPaths(dir, from, to) {
  const r = await git(dir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-z", "--name-status", "-M", "-C", "--find-copies-harder", from, to]);
  if (r.code !== 0) return null;
  const parts = r.stdout.split("\0");
  if (parts.at(-1) !== "") return parts.length === 1 && parts[0] === "" ? [] : null;
  parts.pop();
  const out = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!/^([AMDTU]|[RC]\d{0,3})$/.test(status ?? "")) return null;
    const n = /^[RC]/.test(status) ? 2 : 1;
    const paths = parts.slice(i, i + n);
    if (paths.length !== n || paths.some((p) => !p)) return null;
    i += n;
    out.push({ status, paths });
  }
  return out;
}

/**
 * The diff between two trees of `dir`'s repository (binary when asked). "" when there is no change; null when git
 * failed or printed more than LIMITS allows (never a partial diff). The repository's own diff programs never run
 * (no external diff, no textconv).
 *
 * With `withhold` (what critics and the judge read): which files may be shown is decided from git's NUL-delimited
 * metadata first. A secret-looking file, and any file a rename or copy ties to one, is named but its contents never
 * leave git: the patch is asked for the other files only, by literal pathspec, and checked against that list. Any
 * metadata git can't give in full makes the whole diff null (fail closed).
 */
export async function diffTrees(dir, from, to, { binary = false, withhold = false } = {}) {
  if (!from || !to || from === to) return "";
  const base = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(binary ? ["--binary"] : [])];
  if (!withhold) {
    const r = await git(dir, [...base, from, to]);
    return r.code === 0 ? r.stdout : null;
  }
  const changes = await changedPaths(dir, from, to);
  if (!changes) return null;
  const withheld = new Set();
  for (const { paths } of changes) if (paths.some(isSecretPath)) paths.forEach((p) => withheld.add(p));
  // The paths that really changed: a copy's source is unchanged (only its new copy is), unless another entry changes it.
  const changed = new Set();
  for (const { status, paths } of changes) (status[0] === "C" ? [paths[1]] : paths).forEach((p) => changed.add(p));
  const allowed = [...changed].filter((p) => !withheld.has(p));
  let patch = "";
  if (allowed.length) {
    // Renames off: each allowed path stands alone, so a withheld file's contents can't come in as a rename's source.
    // Pathspecs are literal (projects.mjs ENV: GIT_LITERAL_PATHSPECS); in chunks, to stay under argument limits.
    for (let i = 0; i < allowed.length; i += 200) {
      const chunk = allowed.slice(i, i + 200);
      // Fail closed: git must name exactly these paths as changed (from NUL-delimited metadata, not patch headers,
      // so a typechange's two headers or an unusual name can't confuse it), and none of them withheld.
      const names = await git(dir, [...base, "--no-renames", "-z", "--name-only", from, to, "--", ...chunk]);
      if (names.code !== 0) return null;
      const listed = names.stdout.split("\0").filter(Boolean);
      const want = new Set(chunk);
      if (new Set(listed).size !== want.size || listed.some((p) => !want.has(p) || withheld.has(p))) return null;
      const r = await git(dir, [...base, "--no-renames", from, to, "--", ...chunk]);
      if (r.code !== 0 || !r.stdout.trim()) return null;
      patch += r.stdout;
    }
  }
  const notes = [...withheld].sort().map((p) => "(" + JSON.stringify(p) + ": changed; contents withheld, a secret-looking file)\n");
  return patch + notes.join("");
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
  let rel = "";
  try {
    rel = relative(realpathSync(root), realpathSync(dir));
  } catch {}
  if (rel.startsWith("..")) rel = "";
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
  if (now === box.base) return { applied: true, files: 0 };
  // The patch stays the exact bytes git wrote, from `git diff` through both `git apply` runs: a file that isn't UTF-8
  // (Latin-1, Shift-JIS, a lone byte) must arrive byte for byte. Only git's messages are decoded.
  const d = await git(box.path, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--binary", "--full-index", box.base, now], { raw: true });
  // A diff git couldn't give in full is never applied: the work stays in the sandbox.
  if (d.code !== 0 || !Buffer.isBuffer(d.stdout)) return { applied: false, files: 0, error: "the changes couldn't be read in full" };
  const patch = d.stdout;
  if (!patch.length) return { applied: true, files: 0 };
  const files = (patch.toString("latin1").match(/^diff --git /gm) ?? []).length;
  const check = await git(box.root, ["apply", "--check", "--binary", "--whitespace=nowarn", "-"], { input: patch });
  if (check.code !== 0) return { applied: false, files, error: (check.stderr.trim().split("\n").at(-1) || "the patch doesn't apply").slice(0, 300) };
  if (!live()) return { applied: false, files, error: "the turn was stopped" };
  const r = await git(box.root, ["apply", "--binary", "--whitespace=nowarn", "-"], { input: patch });
  if (r.code !== 0) return { applied: false, files, error: (r.stderr.trim().split("\n").at(-1) || "git apply failed").slice(0, 300) };
  // Confirm byte fidelity: every changed file in the chat's folder must now hold exactly the sandbox's blob.
  const verified = await sameBlobs(box, now);
  // Applied but not byte for byte: say so, and the caller keeps the worktree with the exact draft.
  return verified === true ? { applied: true, files } : { applied: false, partial: true, files, error: "applied, but " + verified };
}

/**
 * True when every file the sandbox changed now holds, in the chat's repository, exactly the sandbox's bytes (deleted
 * files gone, symlinks pointing at the same target); otherwise a short reason. Read straight from both folders.
 */
async function sameBlobs(box, tree) {
  const changes = await changedPaths(box.path, box.base, tree);
  if (!changes) return "the changes couldn't be listed";
  for (const { status, paths } of changes) {
    const path = paths.at(-1);
    const from = join(box.path, path);
    const to = join(box.root, path);
    if (status === "D") {
      if (existsSync(to)) return path + " was not removed";
      continue;
    }
    try {
      const a = lstatSync(from);
      const b = lstatSync(to);
      if (a.isSymbolicLink() || b.isSymbolicLink()) {
        if (!(a.isSymbolicLink() && b.isSymbolicLink() && readlinkSync(from) === readlinkSync(to))) return path + " doesn't match the draft";
      } else if (!readFileSync(from).equals(readFileSync(to))) return path + " doesn't match the draft byte for byte";
    } catch {
      return path + " couldn't be compared";
    }
  }
  return true;
}

const keepMarker = (path) => path + ".keep";
/**
 * Keeps a sandbox for the person to recover by hand: git locks the worktree (prune leaves it) and a marker beside it
 * tells the startup sweep to leave it. Both outlive a restart.
 */
export async function keepSandbox(box, reason = "Botkins Router: changes kept for manual recovery") {
  if (!box?.path) return;
  try {
    writeFileSync(keepMarker(box.path), JSON.stringify({ path: box.path, root: box.root, reason, at: new Date().toISOString() }) + "\n");
  } catch {}
  if (box.root) await git(box.root, ["worktree", "lock", "--reason", reason, box.path]);
}
export const isKept = (path) => existsSync(keepMarker(path));

/** Removes a sandbox worktree and prunes it. Never throws. */
export async function removeSandbox(box) {
  if (!box?.path) return;
  if (box.root) await git(box.root, ["worktree", "remove", "--force", box.path]);
  rmSync(box.path, { recursive: true, force: true });
  if (box.root) await git(box.root, ["worktree", "prune"]);
}

/**
 * Removes Botkins Router throwaway worktrees a closed app left behind (`<dataDir>/worktrees/router-*` older than an
 * hour), and prunes them from their repository. Never throws.
 */
export async function sweepRouterSandboxes(dataDir, { olderThanMs = 60 * 60_000 } = {}) {
  const parent = join(dataDir, "worktrees");
  let names = [];
  try {
    names = readdirSync(parent).filter((n) => n.startsWith("router-"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(parent, name);
    // Work kept for the person (keepSandbox) is never swept, however old.
    if (name.endsWith(".keep") || isKept(path)) continue;
    try {
      if (Date.now() - statSync(path).mtimeMs < olderThanMs) continue;
    } catch {
      continue;
    }
    const common = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const root = common.code === 0 ? common.stdout.trim().replace(/[\\/]\.git$/, "") : null;
    await removeSandbox({ root: root && existsSync(root) ? root : null, path });
  }
}
