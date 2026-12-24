// node window-pair.mjs <release/botkins-host> <Next> <built desktop> <new report folder> [--pairs 3] [--check]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { quiet, summarizeDesktop } from "./window-metrics.mjs";
import { buildDigest, checkTrials, fileDigest, plan, readTrials, report } from "./window-trials.mjs";
import { isReleaseHost } from "./release.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    pairs: { type: "string", default: "3" }, check: { type: "boolean", default: false },
    "rust-revision": { type: "string" }, "desktop-revision": { type: "string" },
  },
});
const [bin, next, project, destination] = positionals;
assert.ok(positionals.length === 4 && bin && next && project && destination && process.env.ELECTRON_OVERRIDE_DIST_PATH);
assert.match(values.pairs, /^[1-9]\d*$/);
const count = Number(values.pairs), check = values.check;
const schedule = plan(count);
const host = realpathSync(bin), engine = realpathSync(next), folder = realpathSync(project);
const script = fileURLToPath(new URL("../window.mjs", import.meta.url));
const repo = resolve(dirname(script), "../../..");
const electron = realpathSync(process.env.ELECTRON_OVERRIDE_DIST_PATH);
const dir = resolve(destination);
const args = [engine, folder, check ? "small" : "full", check ? "--desktop-check" : "--desktop-bench"];
const checkQuiet = () => assert.ok(check || quiet(loadavg()[0]), "Load must be below 10. No comparison.");
const write = (file, value) => writeFileSync(join(dir, file), value, { flag: "wx", mode: 0o600 });
const json = value => JSON.stringify(value, null, 2) + "\n";

function identity() {
  const revision = execFileSync("git", ["--no-optional-locks", "rev-parse", "--verify", "HEAD"],
    { cwd: repo, encoding: "utf8" }).trim();
  const base = name => {
    const rev = values[name] ?? revision;
    assert.match(rev, /^[0-9a-f]{40}$/);
    return { revision: rev, source: values[name] ? "specified" : "checkout" };
  };
  const runner = join(dirname(host), "bk-exec");
  return {
    revision, node: process.version, platform: process.platform, arch: process.arch,
    js: { ...base("desktop-revision"), sha256: buildDigest(folder, ["package.json", "desktop", "shared", "dist"]) },
    rust: { ...base("rust-revision"), sha256: fileDigest(host), execSha256: existsSync(runner) ? fileDigest(runner) : null },
    engine: { sha256: fileDigest(engine) },
    electron: { version: readFileSync(join(electron, "version"), "utf8").trim(), sha256: buildDigest(electron, ["Electron.app"]) },
    fixture: { revision, sha256: buildDigest(repo, [
      "desktop/package-lock.json", "desktop/desktop/workspace-sqlite.mjs", "desktop/desktop/providers/botkins/default/install.mjs",
      "desktop/test/welcome-helper.mjs", "desktop/test/fixtures/quiet-windows.cjs", "rust/tests/parity/model.mjs",
      "rust/tests/integration_astra/window.mjs", "rust/tests/integration_astra/window-seed.sql",
      ...["macos.c", "macos.mjs", "metrics.mjs", "release.mjs", "window-metrics.mjs", "window-pair.mjs", "window-trials.mjs"]
        .map(name => "rust/tests/integration_astra/bench/" + name),
    ]) },
  };
}

assert.ok(check || isReleaseHost(host), "Pass release/botkins-host");
checkQuiet();
mkdirSync(dir);
const original = identity();
const command = [process.execPath, fileURLToPath(import.meta.url), host, engine, folder, dir,
  "--pairs", String(count), "--rust-revision", original.rust.revision, "--desktop-revision", original.js.revision,
  ...(check ? ["--check"] : [])];
write("plan.json", json({ command, electron, schedule, builds: original, check }));

const files = [];
for (const { host: name, pair } of schedule) {
  const builds = identity();
  assert.deepEqual(builds, original, "An input changed between trials");
  checkQuiet();
  const stem = pair + "-" + name;
  const path = join(dir, stem + ".log");
  const fd = openSync(path, "wx", 0o600);
  const startedAt = new Date().toISOString();
  const argv = [script, name === "js" ? "js" : host, ...args];
  console.log("Running", stem, path);
  try {
    const child = spawnSync(process.execPath, argv, {
      stdio: ["ignore", fd, fd], timeout: 18 * 60_000,
    });
    assert.equal(child.status, 0, "Incomplete trial. See " + path);
  } finally {
    closeSync(fd);
  }
  const result = JSON.parse(readFileSync(path, "utf8").trimEnd().split("\n").at(-1));
  const file = stem + ".json";
  write(file, json({ ...result, pair, startedAt, builds, command: [process.execPath, ...argv] }));
  files.push({ file, sha256: fileDigest(join(dir, file)) });
  assert.deepEqual(identity(), original, "An input changed during " + stem);
  assert.equal(result.host, name);
  assert.deepEqual(result.summary, summarizeDesktop(result));
}

// Keep every raw trial, but publish nothing from a partial or mixed series.
checkQuiet();
const trials = readTrials(dir, files);
const result = checkTrials(trials, count, original, check);
if (check) {
  console.log("All workload checks passed. No release comparison.");
} else {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const commands = [
    "", "## Commands", "", "Use a new output directory for a repeat.", "", "```sh",
    "export ELECTRON_OVERRIDE_DIST_PATH=" + quote(electron), command.map(quote).join(" "),
    "# JS trial", trials.find(t => t.host === "js").command.map(quote).join(" "),
    "# Rust trial", trials.find(t => t.host === "rust").command.map(quote).join(" "), "```", "",
  ];
  const markdown = report(trials, result) + commands.join("\n");
  const name = result.kind === "diagnostic" ? "diagnostic.md" : "results.md";
  write(result.kind + ".json", json({ ...result, files }));
  write(name, markdown);
  console.log(result.kind, "saved", join(dir, name));
}
