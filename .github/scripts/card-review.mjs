// Every affected renderer needs a changed proof record. Approval belongs to the PR head,
// not a flag a contributor can put in that record. Run from the repository root.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const surface =
  /(?:a2ui|card|decisionpages|frostsheet|frost\.css|requestpanel|requestoverlay|messagesurfaces|statussurface|projectresult|walletpanel|watch\/model|usefeeditems|studioreview|inbox\.tsx|board\.(tsx|css)|\.recipe\.json)/i;
const mount =
  /<(?:\w*Card|A2uiSurface|FrostSheet|RequestPanel|RequestOverlay|DecisionPages|StudioReview)\b|\b(?:taskCardId|taskChatCard|supersededTaskCards|projectSurface|taskSurface|statusSurface|panelSurface|render_ui|render_card|a2uiSurfaces)\b/;

export function affected(path, diff) {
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { BASE, HEAD_SHA, GITHUB_REPOSITORY } = process.env;
  assert.match(BASE, /^[0-9a-f]{40}$/);
  assert.match(HEAD_SHA, /^[0-9a-f]{40}$/);
  const changed = git("diff", "--no-renames", "--name-only", "-z", BASE, HEAD_SHA).split("\0").filter(Boolean);
  const paths = changed.filter((path) =>
    affected(
      path,
      /^(desktop|mobile)\/.+\.(?:css|mjs|tsx?|swift)$/.test(path)
        ? git("diff", "--no-ext-diff", "-U0", BASE, HEAD_SHA, "--", path)
        : "",
    ),
  );
  if (!paths.length) process.exit(0);
  const present = git("diff", "--diff-filter=AM", "--no-renames", "--name-only", "-z", BASE, HEAD_SHA).split("\0");
  const rows = present
    .filter((p) => /^\.github\/card-evidence\/[a-z0-9-]+\.json$/.test(p))
    .flatMap((p) => JSON.parse(readFileSync(p, "utf8")));
  verify(paths, rows, present);
  console.log("Route evidence:", paths);
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_OUTPUT, "cards=true\n");
  }
  if (process.argv.includes("--local")) process.exit(0);
  const repo = GITHUB_REPOSITORY;
  const result = JSON.parse(
    execFileSync("gh", ["api", `repos/${repo}/commits/${HEAD_SHA}/status?per_page=100`], { encoding: "utf8" }),
  );
  const statuses = JSON.parse(
    execFileSync("gh", ["api", `repos/${repo}/commits/${HEAD_SHA}/statuses?per_page=100`], { encoding: "utf8" }),
  );
  assert.ok(
    approved(
      statuses.map((s) => ({ ...s, sha: result.sha })),
      repo.split("/")[0],
      HEAD_SHA,
    ),
    "Waiting for Alfie / card review on this exact head. Re-run this check after review.",
  );
}
