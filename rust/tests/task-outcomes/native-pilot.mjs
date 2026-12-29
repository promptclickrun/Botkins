// All offline pilots run an ignored integration test in a new process with
// only the requested switches. Report in-process measurements, never Cargo
// startup, compilation, or log output as elapsed work.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export function settings(defaultBlocks) {
  const { values } = parseArgs({
    options: {
      blocks: { type: "string", default: String(defaultBlocks) },
      release: { type: "boolean", default: false },
    },
  });
  const blocks = Number(values.blocks);
  assert(Number.isSafeInteger(blocks) && blocks > 0);
  return { blocks, release: values.release };
}

const cwd = fileURLToPath(new URL("../../", import.meta.url));
export function pilot(test, pattern, count, experiments, release) {
  const executable = process.env.OUTCOMES_NATIVE_TEST;
  if (executable) assert(release && isAbsolute(executable), "Supply an absolute path to a pinned release test binary");
  const args = [
    ...(executable ? [test, "--exact"] : ["test", "--locked", ...(release ? ["--release"] : []), "-p", "bk-next", "--test", "native", test, "--"]),
    "--ignored",
    "--nocapture",
    "--test-threads=1",
  ];
  const result = spawnSync(executable || "cargo", args, {
    cwd: executable ? fileURLToPath(new URL("../../crates/bk-next/", import.meta.url)) : cwd,
    encoding: "utf8",
    env: { ...process.env, BOTKINS_EXPERIMENTS: experiments.filter(Boolean).join(",") },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const rows = [...result.stdout.matchAll(pattern)].map((row) => JSON.parse(row[1]));
  assert.equal(rows.length, count);
  return rows;
}
