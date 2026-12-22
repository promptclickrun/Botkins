// Plan checks from filenames only. Dispatch without "full" runs both apps and
// the relay. Nightly and full dispatch also run every platform integration.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function plan(files, { full = false, manual = false, title = "" } = {}) {
  const code = files.filter(path => !/^(?:docs\/|LICENSE$)|\.md$/i.test(path));
  const release = /^Release \d+\.\d+\.\d+/.test(title) && code.every(path => /^desktop\/package(-lock)?\.json$/.test(path));
  const touches = pattern => full || (!release && code.some(path => pattern.test(path)));
  const workflow = touches(/^\.github\/(workflows\/tests\.yml|scripts\/ci-)/);
  const core = manual || workflow;
  // The desktop tests use the Node relay. Phone tests import the Worker’s
  // push and space formats, but have no dependency on Wrangler or its tests.
  const nodeRelay = touches(/^mobile\/relay\/(node\/|package(-lock)?\.json$|src\/(pure|shared|space|github|pending|feedback))/);
  const desktop = core || nodeRelay || touches(/^(desktop|profiles|extension|recipes)\//);
  const mobile = core || touches(/^mobile\/(?!relay\/)|^mobile\/relay\/src\/(pure|push|shared|space)/) ||
    touches(/^desktop\/(src\/shared\/|test\/fixtures\/(a2ui-|message-pins))/);
  const relay = core || touches(/^mobile\/relay\//);
  const packages = [desktop && "desktop", mobile && "mobile"].filter(Boolean);

  // Ordinary CLI changes are exercised on Linux. Reserve a real launchd
  // lifecycle for the service, and signed install + rollback for its updater.
  const update = touches(/^desktop\/(cli\/commands\/install|install\/|scripts\/package-terminal|test\/terminal-e2e\/)/) ||
    touches(/^desktop\/desktop\/(terminal\/(units|update-install|updates|manager)|mac-update|updates)/);
  const terminal = update || touches(/^desktop\/cli\/commands\/service/) ||
    touches(/^desktop\/desktop\/(service|startup|headless|terminal\/(serve|paths|host-watchdog|managed-desktop|desktop-provision))/);
  const mac = workflow || terminal || touches(/^desktop\/(desktop\/(mactools|terminal\/)|scripts\/package|test\/(mac|terminal-|startup|updates))/);
  const docker = touches(/^(desktop\/(Dockerfile|docker-compose\.yml|\.dockerignore|test\/display-e2e\/|desktop\/headless\/)|\.github\/scripts\/check-image\.sh$)/);
  // The published image holds the Rust host and what scripts/package-terminal.mjs puts beside it.
  const image = docker || touches(/^(rust\/|desktop\/(docker\/|scripts\/(package-terminal|build-host|stage-app|ptts|sherpa)\.mjs))/);
  const runtime = touches(/^desktop\/(desktop\/(providers\/|plugins|plugin-runtime|interactions|tool-policy|secure-input)|test\/(hook-changed-args|skill-allowed-tools|bot-shell|secure-request)-live\.mjs$)/);
  return { packages, desktop, relay, mac, terminal, update, docker, image, runtime, full };
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_OUTPUT, FULL, PR_TITLE } = process.env;
  const manual = GITHUB_EVENT_NAME === "workflow_dispatch";
  const full = GITHUB_EVENT_NAME === "schedule" || (manual && FULL === "true");
  // A pull_request checkout is GitHub's test merge. Its first parent is
  // the base tested by this run. Include both sides of cross-package moves.
  const files = manual || full ? [] : execFileSync("git", [
    "diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD",
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(Boolean);
  const checks = plan(files, { full, manual, title: PR_TITLE });
  if (GITHUB_EVENT_NAME === "pull_request" && process.env.GITHUB_ACTIONS && process.env.GITHUB_EVENT_PATH) {
    const { checkPullRequest } = await import("./card-review.mjs");
    if (await checkPullRequest(files)) {
      checks.desktop = true;
      if (!checks.packages.includes("desktop")) checks.packages.push("desktop");
    }
  }
  console.log("Checks for", files.length, "changed paths", checks);
  for (const [key, value] of Object.entries(checks)) appendFileSync(GITHUB_OUTPUT, key + "=" + JSON.stringify(value) + "\n");
}
