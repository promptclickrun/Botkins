// Says which changes touch a chat card, so the card tests in desktop/test/card-review.test.mjs
// run for them, and runs those scripts.
import { execFileSync, spawnSync } from "node:child_process";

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
/** True when a pull request changes a card. CI checks out GitHub's merge commit with depth two. */
export function cardChange(changed, base = "HEAD^1", head = "HEAD") {
  return changed.some((path) =>
    affected(
      path,
      /^(desktop|mobile)\/.+\.(?:css|mjs|tsx?|swift)$/.test(path)
        ? git("diff", "--no-ext-diff", "-U0", base, head, "--", path)
        : "",
    ),
  );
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
