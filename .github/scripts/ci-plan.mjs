// Plan checks from filenames only. Dispatch without "full" runs both apps and
// the relay. A full dispatch also runs every platform integration. The nightly run leaves out what
// packages or installs the JavaScript host: its last release was 0.18.2.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function plan(files, { full = false, manual = false, nightly = false, title = "" } = {}) {
  if (nightly) return { ...plan([], { full: true }), terminal: false, update: false, docker: false, runtime: false, dock: false, full: false };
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
  const runtime = touches(/^desktop\/(desktop\/(providers\/|plugins|plugin-runtime|interactions|tool-policy|secure-input)|test\/(hook-changed-args|skill-allowed-tools|bot-shell|secure-request)-live\.mjs$)/);
  // The dock is a window over other apps: what a system does with it can only be seen on that system.
  const dock = touches(/^desktop\/(desktop\/(dock|main|preload|app-window|host\/electron)|src\/dock\/|test\/dock-)|^contracts\/dock-/);
  return { packages, desktop, relay, mac, terminal, update, docker, runtime, dock, full };
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_OUTPUT, FULL, PR_TITLE } = process.env;
  const manual = GITHUB_EVENT_NAME === "workflow_dispatch";
  const nightly = GITHUB_EVENT_NAME === "schedule";
  const full = manual && FULL === "true";
  // A pull_request checkout is GitHub's test merge. Its first parent is
  // the base tested by this run. Include both sides of cross-package moves.
  const files = manual || nightly ? [] : execFileSync("git", [
    "diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD",
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\0").filter(Boolean);
  const checks = plan(files, { full, manual, nightly, title: PR_TITLE });
  if (GITHUB_EVENT_NAME === "pull_request") {
    const { cardChange } = await import("./card-review.mjs");
    if (cardChange(files)) {
      checks.desktop = true;
      if (!checks.packages.includes("desktop")) checks.packages.push("desktop");
    }
  }
  console.log("Checks for", files.length, "changed paths", checks);
  for (const [key, value] of Object.entries(checks)) appendFileSync(GITHUB_OUTPUT, key + "=" + JSON.stringify(value) + "\n");
}
