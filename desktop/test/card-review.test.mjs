import "../../.github/scripts/card-review.test.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { affected, runScripts } from "../../.github/scripts/card-review.mjs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";

test(
  "card PRs exercise the actual browser renderers",
  { skip: process.env.GITHUB_EVENT_NAME !== "pull_request" || process.env.RUNNER_OS !== "Linux", timeout: 600000 },
  async () => {
    const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    // This job has a shallow checkout. Fall back to running the fixtures when the file list is incomplete.
    if (pr.changed_files <= 100 && process.env.GITHUB_REPOSITORY === "promptclickrun/Botkins") {
      const response = await fetch(
        `https://api.github.com/repos/promptclickrun/Botkins/pulls/${pr.number}/files?per_page=100`,
        { signal: AbortSignal.timeout(10000) },
      ).catch(() => null);
      if (response?.ok) {
        const files = await response.json();
        if (files.length === pr.changed_files && !files.some((f) => !f.patch || affected(f.filename, f.patch))) return;
      }
    }
    const chrome = execFileSync("which", ["google-chrome"], { encoding: "utf8" }).trim();
    // All five pass in about 310 s, one at a time. The job itself stops at 15 minutes.
    const failed = runScripts(["card-chatview", "card-proof", "wallet-safe", "fixture-actions", "alt-launchers"].map((name) => `test/${name}.mjs`), {
      each: 240000, total: 570000,
      env: (script) => ({ ...process.env, CHROME_PATH: chrome, CHROMIUM_PATH: chrome, OUT: join(tmpdir(), basename(script, ".mjs")) }),
    });
    assert.deepEqual(failed, [], "card scripts failed: " + failed.join(", "));
  },
);
