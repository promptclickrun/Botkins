// Plan checks from filenames only. Dispatch without "full" runs both apps and the relay. The nightly
// run and a full dispatch also run the Mac's tests and build the Docker image, and a full dispatch
// the dock's window on a Mac and Windows. The Rust host has workflows of its own (rust.yml,
// rust-packages.yml), and nothing here packages the JavaScript one.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function plan(files, { full = false, manual = false, nightly = false, title = "" } = {}) {
  if (nightly) return { ...plan([], { full: true }), dock: false, full: false };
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

  const mac = workflow || touches(/^desktop\/(cli\/commands\/(install|service)|install\/|scripts\/package|test\/(mac|terminal-|startup|updates))/) ||
    touches(/^desktop\/desktop\/(mactools|terminal\/|service|startup|headless|mac-update|updates)/);
  // Code-only Rust PRs already run native builds/tests. Docker assembly is checked when its inputs or
  // dependency/build configuration change, on the nightly run, and before a release.
  const image = touches(/^(rust\/(?:Cargo\.(?:toml|lock)$|rust-toolchain\.toml$|\.cargo\/|crates\/[^/]+\/(?:Cargo\.toml|build\.rs)$)|desktop\/(Dockerfile|docker-compose\.yml|\.dockerignore|docker\/|scripts\/(package-terminal|build-host|stage-app|ptts|sherpa)\.mjs)|\.github\/scripts\/check-image\.sh$)/);
  // The dock is a window over other apps: what a system does with it can only be seen on that system.
  const dock = touches(/^desktop\/(desktop\/(dock|voice-page|preload|app-window|shell\/(main|windows|own-calls|routes))|src\/dock\/|test\/dock-)|^contracts\/dock-|^rust\/crates\/bk-prefs\/src\/dock\.rs$/);
  return { packages, desktop, relay, mac, image, dock, full };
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
