// Every affected renderer needs a changed proof record. Approval belongs to the PR head,
// not a flag a contributor can put in that record. Run from the repository root.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const surface =
  /(?:a2ui|card|decisionpages|frostsheet|frost\.css|requestpanel|requestoverlay|messagesurfaces|statussurface|projectresult|walletpanel|wallet\.css|watch\/model|usefeeditems|studioreview|inbox\.tsx|board\.(tsx|css)|\.recipe\.json)/i;
const mount =
  /<(?:\w*Card|A2uiSurface|FrostSheet|RequestPanel|RequestOverlay|DecisionPages|StudioReview)\b|\b(?:taskCardId|taskChatCard|supersededTaskCards|projectSurface|taskSurface|statusSurface|panelSurface|render_ui|render_card|a2uiSurfaces)\b/;

export function affected(path, diff) {
  if (["desktop/desktop/inbox-actions.mjs", "desktop/src/shared/inboxDecisions.ts", "mobile/src/features/home/InboxUpdates.tsx"].includes(path)) return true;
  if (!/^(?:desktop\/(?:src|desktop)|mobile\/(?:src|targets|link-host)|recipes)\//.test(path)) return false;
  return surface.test(path) || diff.split("\n").some((line) => /^[+-](?![+-])/.test(line) && mount.test(line));
}
export function verify(paths, rows, changed) {
  for (const source of paths) {
    const proof = rows.filter((row) => row.source === source);
    assert.ok(proof.length, `Uncovered card route: ${source}`);
    for (const { route, test, action, outcome } of proof) {
      assert.ok(
        [route, action, outcome].every((x) => typeof x === "string" && x.trim().length >= 8),
        `Incomplete route evidence: ${source}`,
      );
      assert.ok(
        changed.includes(test) && /^(?:desktop\/test|mobile\/tests)\/.+\.(?:mjs|ts|tsx)$/.test(test),
        `Add or update the regression for ${source}`,
      );
    }
  }
}
export function approved(statuses, owner, sha) {
  const last = statuses.find((s) => s.context === "Alfie / card review");
  return last?.state === "success" && last.creator?.login === owner && last.sha === sha;
}
export async function checkPullRequest(changed) {
  // The existing Tests workflow checks out GitHub's merge commit with depth two.
  const BASE = "HEAD^1",
    HEAD_SHA = "HEAD";
  const paths = changed.filter((path) =>
    affected(
      path,
      /^(desktop|mobile)\/.+\.(?:css|mjs|tsx?|swift)$/.test(path)
        ? git("diff", "--no-ext-diff", "-U0", BASE, HEAD_SHA, "--", path)
        : "",
    ),
  );
  if (!paths.length) return false;
  const present = git("diff", "--diff-filter=AM", "--no-renames", "--name-only", "-z", BASE, HEAD_SHA).split("\0");
  const rows = present
    .filter((p) => /^\.github\/card-evidence\/[a-z0-9-]+\.json$/.test(p))
    .flatMap((p) => JSON.parse(readFileSync(p, "utf8")));
  verify(paths, rows, present);
  console.log("Route evidence:", paths);
  const repo = process.env.GITHUB_REPOSITORY;
  if (repo !== "promptclickrun/Botkins") return true;
  const sha = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).pull_request.head.sha;
  assert.match(sha, /^[a-f0-9]{40}$/);
  // Public repository. The changed-files job needs no additional permissions.
  const response = await fetch(`https://api.github.com/repos/${repo}/commits/${sha}/statuses?per_page=100`, {
    signal: AbortSignal.timeout(12000),
  });
  assert.ok(response.ok, `GitHub status lookup failed (${response.status}). Retry this check.`);
  const statuses = await response.json();
  assert.ok(
    approved(
      statuses.map((s) => ({ ...s, sha })),
      repo.split("/")[0],
      sha,
    ),
    "Waiting for Alfie / card review on this exact head. Re-run Tests after review.",
  );
  return true;
}

/**
 * Runs every script, also after one fails, and says which failed and why. `each` and `total` are in
 * milliseconds: a script that hangs is stopped, so the ones after it still get their turn.
 */
export function runScripts(scripts, { each, total, env }) {
  const end = Date.now() + total;
  const failed = [];
  for (const script of scripts) {
    const started = Date.now();
    if (started >= end) {
      failed.push(script + " (not run: out of time)");
      continue;
    }
    const { status, signal, error } = spawnSync(process.execPath, [script], { stdio: "inherit", timeout: Math.min(each, end - started), killSignal: "SIGKILL", env: env(script) });
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(`${script}: ${status === 0 ? "passed" : "failed"} in ${seconds} s`);
    if (status !== 0) failed.push(`${script} (${error?.code === "ETIMEDOUT" ? `stopped after ${seconds} s` : signal ?? `exit ${status}`})`);
  }
  return failed;
}
