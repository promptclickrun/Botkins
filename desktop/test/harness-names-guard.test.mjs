import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Run in the normal desktop test shard. Search tracked files from the repository
// root so documentation, the bundled FAQ and both clients are checked together.
function rejectMatches(pattern, paths) {
  const { error, status, stdout, stderr } = spawnSync("git", ["grep", "-nIEi", "-e", pattern, "--", ...paths], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8",
  });
  if (error) throw error;
  // Git only returns 1 for a clean search. Do not swallow command or pattern errors.
  assert.equal(status, 1, stdout || stderr || "git grep did not finish");
}

test("use the current harness names in source, tests and documentation", () => {
  // Keep compatibility literals for saved preferences and the Link wire format.
  // The harness has one name, Botkins. The engine it runs on is called the Next engine.
  rejectMatches("\\b(next|standard|latest)(\\*\\*|`)?[[:space:]]+harness\\b|\\b(standard|latest)(\\*\\*|`)?[[:space:]]+engine\\b|\\bBotkins (Next|Latest|Standard)\\b|\\bBotkins harness \\(Latest\\)",
    ["*.mjs", "*.cjs", "*.js", "*.ts", "*.tsx", "*.jsx", "*.json", "*.md", "*.txt", "*.yml", "*.yaml"]);
});

test("built-in harnesses use shared helpers instead of the standalone Pi adapter", () => {
  rejectMatches("['\"][^'\"]*/(pi|botkins/next)/", ["desktop/desktop/providers/botkins", "desktop/desktop/providers/shared", "desktop/desktop/harness"]);
});
