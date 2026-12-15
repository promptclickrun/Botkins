import "../../.github/scripts/card-review.test.mjs";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { affected } from "../../.github/scripts/card-review.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test(
  "card PRs exercise the actual browser renderers",
  { skip: process.env.GITHUB_EVENT_NAME !== "pull_request" || process.env.RUNNER_OS !== "Linux", timeout: 300000 },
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
    for (const script of ["card-chatview", "card-proof", "wallet-safe", "fixture-actions", "alt-launchers"])
      execFileSync(process.execPath, [`test/${script}.mjs`], {
        stdio: "inherit",
        env: { ...process.env, CHROME_PATH: chrome, CHROMIUM_PATH: chrome, OUT: join(tmpdir(), script) },
      });
  },
);
