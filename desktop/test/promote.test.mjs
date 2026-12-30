// Promoting a release from the preview lane to the latest one (scripts/promote.mjs), against a
// made-up GitHub and registry (test/fixtures/fake-release.mjs). Nothing here reaches a real one.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readImage } from "../scripts/image-registry.mjs";
import { CHECKED_JOBS, OTHER_CHECKS, promote, PROMOTION_JOBS, REQUIRED_CHECKS } from "../scripts/promote.mjs";
import { fakeWorld, hasGpg } from "./fixtures/fake-release.mjs";

const skip = process.platform === "win32" ? "A release is promoted from a Mac or from Linux." : !hasGpg && "GnuPG is not installed";
const CHECKS = REQUIRED_CHECKS.map(([, name]) => name);
const world = (t, options) => fakeWorld(t, { checks: CHECKS, ...options });

/** Runs a promotion in this world. Returns the exit code and what it said. */
async function run(at, options = {}) {
  const said = [];
  const code = await promote(options.version ?? at.version, {
    gh: at.gh,
    image: (tag) => readImage(tag, { registry: at.registry }),
    fingerprint: at.key.fingerprint,
    say: (text) => said.push(text),
    sleep: () => new Promise((done) => setTimeout(done, 5)),
    appearMs: 400,
    ...options,
  });
  return { code, said: said.join("\n") };
}
const changes = (at) => at.read().changes;
const patches = (at) => changes(at).filter((call) => call.includes("PATCH"));

test("a dry run says what it would do and changes nothing", { skip }, async (t) => {
  const at = await world(t);
  const { code, said } = await run(at, { dryRun: true });
  assert.equal(code, 0, said);
  assert.match(said, /Without --dry-run, v0\.18\.3 would be:\n  - marked the latest release \(now v0\.18\.2\)/);
  assert.match(said, /Nothing was changed\./);
  assert.deepEqual(changes(at), []);
  assert.equal(at.read().releases[0].prerelease, true);
  assert.deepEqual(at.registryWrites, []);
});

test("a prerelease becomes the latest release in one call, and the run that follows is waited for", { skip }, async (t) => {
  const at = await world(t);
  const before = at.read().releases[0].assets;
  const { code, said } = await run(at);
  assert.equal(code, 0, said);
  assert.match(said, /v0\.18\.3 is the latest release, with the same files as before\./);
  assert.match(said, /The Release workflow is at work: https:/);
  assert.match(said, /0\.18\.3 is promoted: .*Docker's `latest` is this version \(sha256:a{64}\)/);
  // One change to GitHub, of the flag and the mark together; none to the registry.
  assert.deepEqual(changes(at), ["api repos/promptclickrun/Botkins/releases/2 --method PATCH -F prerelease=false -f make_latest=true"]);
  assert.deepEqual(at.registryWrites, []);
  assert.equal(at.read().latest, "v0.18.3");
  assert.deepEqual(at.read().releases[0].assets, before);

  const second = await run(at);
  assert.equal(second.code, 0, second.said);
  assert.match(second.said, /is promoted: .* Nothing was changed\.$/);
  assert.equal(changes(at).length, 1);
  const dry = await run(at, { dryRun: true });
  assert.equal(dry.code, 0);
  assert.match(dry.said, /Nothing was changed\./);
});

/** Each way a release is not ready, and what is said of it. */
const REFUSALS = [
  ["there is no such release", (s) => s.releases.shift(), /GitHub has no release v0\.18\.3/],
  ["a draft", (s, r) => (r.draft = true), /v0\.18\.3 is still a draft\./],
  ["a full release that is not the latest", (s, r) => (r.prerelease = false), /v0\.18\.3 is not a prerelease/],
  ["a newer release is the latest", (s) => { s.releases.push({ id: 3, tag_name: "v0.18.4", draft: false, prerelease: false, assets: [] }); s.latest = "v0.18.4"; }, /0\.18\.3 is not newer than the latest release, 0\.18\.4\./],
  ["a file is missing", (s, r) => (r.assets = r.assets.filter((asset) => asset.name !== "Botkins-0.18.3-win.zip")), /Botkins-0\.18\.3-win\.zip is missing\./],
  ["a file is not fully uploaded", (s, r) => (r.assets[0].state = "starter"), /Botkins-0\.18\.3-arm64-mac\.zip is not fully uploaded\./],
  ["a file does not match its checksum", (s, r) => (r.assets.find((asset) => asset.name === "Botkins-0.18.3.AppImage").digest = "sha256:" + "f".repeat(64)), /Botkins-0\.18\.3\.AppImage does not match its checksum/],
  ["a check never ran", (s) => (s.checks[Object.keys(s.checks)[0]] = s.checks[Object.keys(s.checks)[0]].filter((check) => check.name !== "Rust (windows-latest, 2/2)")), /"Rust \(windows-latest, 2\/2\)" has not run on the tagged commit \(ccccccccc\)\.[\s\S]*gh workflow run rust\.yml --repo promptclickrun\/Botkins --ref v0\.18\.3/],
  ["a check failed", (s) => (s.checks[Object.keys(s.checks)[0]][0].conclusion = "failure"), /"Formatting and lints" did not pass: failure\./],
  ["a check was skipped", (s) => (s.checks[Object.keys(s.checks)[0]][0].conclusion = "skipped"), /did not pass: skipped\./],
  ["a check still runs", (s) => Object.assign(s.checks[Object.keys(s.checks)[0]][1], { status: "in_progress", conclusion: null }), /"Rust \(ubuntu-latest, 1\/2\)" is still running/],
  ["a check of the same name passed before it failed", (s) => s.checks[Object.keys(s.checks)[0]].push({ id: 99, name: "Formatting and lints", status: "completed", conclusion: "failure" }), /"Formatting and lints" did not pass/],
  ["the Release workflow never ran", (s) => (s.runs = []), /job "The release is whole" has not run for 0\.18\.3\.[\s\S]*job "Publish the Docker image" has not run[\s\S]*gh workflow run release\.yml --repo promptclickrun\/Botkins -f version=0\.18\.3/],
  ["its file check failed", (s) => (s.runs[0].jobs[0].conclusion = "failure"), /job "The release is whole" did not pass: https/],
  ["the image did not serve on arm64", (s) => (s.runs[0].jobs[1].conclusion = "failure"), /job "Check the Docker image on arm64" did not pass: https/],
  ["its image job failed", (s) => (s.runs[0].jobs[2].conclusion = "failure"), /job "Publish the Docker image" did not pass: https/],
  ["there is no image", (s) => delete s.images["0.18.3"], /There is no Docker image ghcr\.io\/promptclickrun\/botkins:0\.18\.3\./],
  ["the image is for one processor only", (s) => (s.images["0.18.3"].systems = ["linux/amd64"]), /The Docker image of 0\.18\.3 is not there for linux\/arm64\./],
  // A flag that can't be read is never taken to say anything.
  ["GitHub leaves the flag out", (s, r) => delete r.prerelease, /did not say whether v0\.18\.3 is a prerelease/],
  ["the list of releases can't be read", (s) => s.faults.push({ match: "releases?per_page", times: 9 }), /The release could not be read/],
  ["which release is the latest can't be read", (s) => s.faults.push({ match: "releases/latest", times: 9 }), /Which release is the latest could not be read/],
  ["the checks can't be read", (s) => s.faults.push({ match: "check-runs", times: 9 }), /The checks of the tagged commit could not be read/],
  ["the runs can't be read", (s) => s.faults.push({ match: "actions/workflows", times: 9 }), /The runs of the Release workflow could not be read/],
];

for (const [name, change, expected] of REFUSALS) {
  test("refused, with nothing changed: " + name, { skip }, async (t) => {
    const at = await world(t);
    at.edit(change);
    for (const dryRun of [true, false]) {
      const { code, said } = await run(at, { dryRun });
      assert.equal(code, 1, said);
      assert.match(said, /^v0\.18\.3 was not promoted\. Nothing was changed\./);
      assert.match(said, expected);
    }
    assert.deepEqual(changes(at), []);
    assert.deepEqual(at.registryWrites, []);
  });
}

/** The last commit of the pull request that was squashed into the tagged one, with the checks that ran on it. */
const PULL = "d".repeat(40);
function squashed(state, { tree, merged = true } = {}) {
  const [tagged] = Object.keys(state.checks);
  state.pulls = [{ number: 7, merged_at: merged ? "2026-12-24T05:00:00Z" : null, head: { sha: PULL } }];
  state.trees[PULL] = tree ?? state.trees[tagged];
  state.checks[PULL] = state.checks[tagged];
  state.checks[tagged] = [];
}

test("the checks of the pull request count, when it had the same files as the tagged commit", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => squashed(s));
  const { code, said } = await run(at, { dryRun: true });
  assert.equal(code, 0, said);
});

for (const [name, change, expected] of [
  ["the pull request had other files", (s) => squashed(s, { tree: "2".repeat(40) }), /"Formatting and lints" has not run on the tagged commit \(ccccccccc\)\./],
  ["the pull request was not merged", (s) => squashed(s, { merged: false }), /"Formatting and lints" has not run on the tagged commit \(ccccccccc\)\./],
  ["GitHub does not say which files a commit has", (s) => { squashed(s); s.trees = {}; }, /"Formatting and lints" has not run on the tagged commit \(ccccccccc\)\./],
  ["a check is missing on both", (s) => { squashed(s); s.checks[PULL].shift(); }, /"Formatting and lints" has not run on the tagged commit \(ccccccccc\), nor on ddddddddd, which has the same files\./],
  ["a check failed later on the tagged commit", (s) => { squashed(s); s.checks["c".repeat(40)].push({ id: 99, name: "Formatting and lints", status: "completed", conclusion: "failure" }); }, /"Formatting and lints" did not pass: failure\./],
  ["the pull requests can't be read", (s) => s.faults.push({ match: "/pulls", times: 9 }), /The checks of the tagged commit could not be read/],
]) {
  test("refused, with nothing changed: " + name, { skip }, async (t) => {
    const at = await world(t);
    at.edit(change);
    const { code, said } = await run(at);
    assert.equal(code, 1, said);
    assert.match(said, expected);
    assert.deepEqual(changes(at), []);
  });
}

test("a check that holds no promotion can be red", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => s.checks["c".repeat(40)].push(...OTHER_CHECKS.map(([, name], n) => ({ id: 200 + n, name, status: "completed", conclusion: "failure" }))));
  const { code, said } = await run(at, { dryRun: true });
  assert.equal(code, 0, said);
});

test("refused: a signature of another key, and a registry that does not answer", { skip }, async (t) => {
  const at = await world(t);
  const other = await run(at, { fingerprint: undefined });
  assert.equal(other.code, 1);
  assert.match(other.said, /SHA256SUMS is signed by [0-9A-F]{40}, not the Botkins release key/);
  const silent = await run(at, { image: () => Promise.reject(new Error("the registry could not be reached (ECONNREFUSED)")) });
  assert.equal(silent.code, 1);
  assert.match(silent.said, /The Docker image could not be read, so it is not known to be right: the registry could not be reached/);
  assert.deepEqual(changes(at), []);
});

test("every reason is said at once", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s, r) => {
    r.draft = true;
    s.releases.push({ id: 3, tag_name: "v0.19.0", draft: false, prerelease: false, assets: [] });
    s.latest = "v0.19.0";
    r.assets.pop();
    s.checks = {};
    s.runs = [];
    s.images = {};
  });
  const { code, said } = await run(at);
  assert.equal(code, 1);
  for (const expected of [/still a draft/, /not newer than the latest release, 0\.19\.0/, /botkins-release\.asc is missing/, /"Linux packages \(x64\)" has not run/, /"Publish the Docker image" has not run/, /There is no Docker image/]) assert.match(said, expected);
  assert.deepEqual(changes(at), []);
});

test("only a plain version from 0.18.3 on is promoted", { skip }, async (t) => {
  const at = await world(t);
  for (const version of ["0.18.2", "0.18.3-preview.1", "latest"]) {
    const { code, said } = await run(at, { version });
    assert.equal(code, 1);
    assert.match(said, /Only a plain version after 0\.18\.2 is promoted/);
  }
  assert.deepEqual(at.read().calls, []);
});

test("a change that GitHub did not take is said, and one that it took although the call was cut off goes on", { skip }, async (t) => {
  const refused = await world(t);
  refused.edit((s) => s.faults.push({ match: "PATCH", times: 1 }));
  const no = await run(refused);
  assert.equal(no.code, 1);
  assert.match(no.said, /was not promoted\. Nothing was changed\.\n\n  - GitHub did not take the change: .*connection reset/);
  assert.equal(refused.read().releases[0].prerelease, true);

  const cut = await world(t);
  cut.edit((s) => s.faults.push({ match: "PATCH", times: 1, after: true }));
  const yes = await run(cut);
  assert.equal(yes.code, 0, yes.said);
  assert.equal(patches(cut).length, 1);
});

test("a run that was cut off after the change is finished by the next one", { skip }, async (t) => {
  const at = await world(t);
  // The change goes through, and then GitHub can't be asked what came of it.
  at.edit((s) => s.faults.push({ match: "releases/2", times: 1, after: true }, { match: "releases/2", times: 1 }));
  const first = await run(at);
  assert.equal(first.code, 1);
  assert.match(first.said, /it is not known whether GitHub took it\. Run this again/);
  assert.doesNotMatch(first.said, /Nothing was changed/);
  const second = await run(at);
  assert.equal(second.code, 0, second.said);
  assert.match(second.said, /is promoted:/);
  assert.equal(patches(at).length, 1);
  assert.equal(changes(at).length, 1);
});

test("a job that failed after the change is reported, and the next run tries it once more", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => (s.onPromote.failing = ["Move Docker's latest tag"]));
  const first = await run(at);
  assert.equal(first.code, 1, first.said);
  assert.match(first.said, /is the latest release, but this did not get done:[\s\S]*Docker's `latest` tag is not this version's image\.[\s\S]*"Move Docker's latest tag" did not pass: https/);
  assert.equal(changes(at).length, 1, "the run that promoted does not try again by itself");
  const second = await run(at);
  assert.equal(second.code, 0, second.said);
  assert.match(second.said, /Running the failed jobs of the Release workflow again/);
  assert.equal(changes(at).length, 2);
  assert.match(changes(at)[1], /rerun-failed-jobs/);
  assert.equal(at.read().images.latest.digest, at.read().images["0.18.3"].digest);
});

test("a job that fails again is reported, not tried for ever", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => Object.assign(s.onPromote, { failing: ["Install and update on Linux arm64"], stillFailing: true }));
  assert.equal((await run(at)).code, 1);
  const again = await run(at);
  assert.equal(again.code, 1);
  assert.match(again.said, /"Install and update on Linux arm64" did not pass/);
  assert.equal(changes(at).length, 2);
});

test("when GitHub starts no run for the promotion, one is started", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => (s.onPromote.noRun = true));
  const dryLater = await run(at, { appearMs: 40 });
  assert.equal(dryLater.code, 0, dryLater.said);
  assert.match(dryLater.said, /so one was started for 0\.18\.3/);
  assert.deepEqual(changes(at).map((call) => call.split(" ")[0]), ["api", "workflow"]);
  assert.equal(changes(at)[1], "workflow run release.yml --repo promptclickrun/Botkins -f version=0.18.3");
});

test("a run that never ends is left running, and said", { skip }, async (t) => {
  const at = await world(t);
  const { code, said } = await run(at, { timeoutMs: -1 });
  assert.equal(code, 1);
  assert.match(said, /this is not done yet:[\s\S]*Run this again later\./);
  assert.equal(changes(at).length, 1);
});

test("a file that changed while the release was promoted is said loudly", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s) => (s.onPromote.changedFile = "Botkins-0.18.3-win.zip"));
  const { code, said } = await run(at);
  assert.equal(code, 1);
  assert.match(said, /something is wrong\. Look at the release now\.\n\n  - Its files changed while it was promoted: Botkins-0\.18\.3-win\.zip\./);
});

test("run as a person runs it: it refuses a release that the Botkins key did not sign, and says how it is called", { skip }, async (t) => {
  const at = await world(t);
  const script = fileURLToPath(new URL("../scripts/promote.mjs", import.meta.url));
  const env = { ...process.env, PATH: at.bin + ":" + process.env.PATH, FAKE_GH_DIR: at.dir, BOTKINS_REGISTRY: at.registry };
  const call = (args) => promisify(execFile)(process.execPath, [script, ...args], { env }).then((done) => ({ code: 0, ...done }), (error) => error);
  const refused = await call(["v0.18.3", "--dry-run"]);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stdout, /^v0\.18\.3 was not promoted\. Nothing was changed\./);
  assert.match(refused.stdout, /not the Botkins release key/);
  assert.match((await call([])).stderr, /Usage: npm run promote -- <version> \[--dry-run\]/);
  assert.match((await call(["0.18.3", "--force"])).stderr, /force/);
  assert.deepEqual(changes(at), []);
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts.promote, "node scripts/promote.mjs");
});

/** The names GitHub gives the jobs of a workflow: each job's `name`, once for each value of its matrix. */
function jobNames(text) {
  const jobs = text.slice(text.indexOf("\njobs:\n") + 7).split(/^  (?=[\w-]+:$)/m).filter(Boolean);
  return jobs.flatMap((job) => {
    const named = /^    name: (.+)$/m.exec(job)?.[1] ?? job.slice(0, job.indexOf(":"));
    const keys = [...named.matchAll(/\$\{\{ matrix\.(\w+) \}\}/g)].map((found) => found[1]);
    return keys.reduce((names, key) => {
      const list = new RegExp("^        " + key + ": \\[(.+)\\]$", "m").exec(job)?.[1].split(",").map((value) => value.trim());
      // One value to a line, or `{ key: value, … }` in a line.
      const values = list ?? [...job.matchAll(new RegExp("^ +(?:- )?" + key + ": ([\\w.-]+)$|\\{ (?:[\\w-]+: [\\w.-]+, )*" + key + ": (?:([\\w.-]+)|\"([^\"]+)\")[ ,]", "gm"))].map((found) => found[1] ?? found[2] ?? found[3]);
      assert.ok(values.length, "no values for matrix." + key);
      return names.flatMap((name) => values.map((value) => name.replace("${{ matrix." + key + " }}", value)));
    }, [named]);
  });
}

test("every job of the workflows is one that a promotion asks for or passes over, and the Release workflow has the jobs it waits for", () => {
  const folder = new URL("../../.github/workflows/", import.meta.url);
  // tests.yml runs for pull requests and at night, not for a release.
  const workflows = readdirSync(folder).filter((name) => name.endsWith(".yml") && name !== "tests.yml" && name !== "release.yml");
  const there = workflows.flatMap((workflow) => jobNames(readFileSync(new URL(workflow, folder), "utf8")).map((name) => workflow + ": " + name));
  const listed = [...REQUIRED_CHECKS, ...OTHER_CHECKS].map(([workflow, name]) => workflow + ": " + name);
  // Each in one of the two lists of scripts/promote.mjs, once, and none that no workflow has.
  assert.deepEqual([...listed].sort(), [...there].sort());
  const release = jobNames(readFileSync(new URL("release.yml", folder), "utf8"));
  for (const name of [...CHECKED_JOBS, ...PROMOTION_JOBS]) assert.ok(release.includes(name), name + " is not a job of release.yml");
});

test("the update from 0.18.2 is tried with the version of this checkout", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const workflow = readFileSync(new URL("../../.github/workflows/move-from-0.18.2.yml", import.meta.url), "utf8");
  assert.equal(/^ {2}NEW_VERSION: "(.+)"$/m.exec(workflow)?.[1], version, "set NEW_VERSION in move-from-0.18.2.yml to " + version);
});
