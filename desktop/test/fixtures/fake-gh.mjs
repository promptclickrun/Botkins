// A stand-in for the GitHub CLI: the few calls that the release scripts make, answered from
// state.json in $FAKE_GH_DIR. Every call that would change something on GitHub is written down in
// `changes`. It also plays GitHub's part in a promotion: the Release workflow that starts on it.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_GH_DIR;
const file = join(dir, "state.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const line = args.join(" ");
const save = () => writeFileSync(file, JSON.stringify(state));
const answer = (value) => {
  save();
  process.stdout.write(value === undefined ? "" : JSON.stringify(value));
  process.exit(0);
};
const fail = (message) => {
  save();
  process.stderr.write(message + "\n");
  process.exit(1);
};
state.calls.push(line);

// A test makes a call fail: { match, times, after }. With `after`, what it changes is changed all the same.
const fault = state.faults.find((one) => one.times > 0 && line.includes(one.match));
if (fault) fault.times--;
if (fault && !fault.after) fail("error connecting to api.github.com: connection reset");
const end = (value) => (fault ? fail("error connecting to api.github.com: connection reset") : answer(value));

const PROMOTION = ["Move Docker's latest tag", "Install and update on Linux x64", "Install and update on Linux arm64"];
const done = (name, conclusion) => ({ name, status: "completed", conclusion });
/** A run that is under way, and how it ends after `polls` looks at the list of runs. */
function startRun({ version, title, event, failing = [], polls }) {
  const jobs = [done("The release is whole", "success"), done("Check the Docker image on arm64", "success"), done("Publish the Docker image", "success")];
  state.runs.push({
    id: ++state.lastRun,
    display_title: "Release v" + version + " (" + title + ")",
    head_branch: event === "release" ? "v" + version : "main",
    event,
    status: "in_progress",
    conclusion: null,
    html_url: "https://github.com/example/runs/" + state.lastRun,
    version,
    polls,
    jobs: [...jobs, ...PROMOTION.map((name) => ({ name, status: "in_progress", conclusion: null }))],
    ends: [...jobs, ...PROMOTION.map((name) => done(name, failing.includes(name) ? "failure" : "success"))],
  });
}
/** A look at the runs: each one under way comes closer to its end. */
function advance() {
  for (const run of state.runs) {
    if (run.status === "completed" || --run.polls > 0) continue;
    run.status = "completed";
    run.jobs = run.ends;
    run.conclusion = run.jobs.some((job) => job.conclusion === "failure") ? "failure" : "success";
    if (run.jobs.some((job) => job.name === PROMOTION[0] && job.conclusion === "success")) state.images.latest = state.images[run.version];
  }
}

if (args[0] === "api") {
  const path = args[1].replace("repos/promptclickrun/Botkins", "");
  const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
  const release = (id) => state.releases.find((one) => one.id === Number(id));
  let found;
  if (method === "GET") {
    if (path === "/releases?per_page=100") answer(state.releases);
    if (path === "/releases/latest") {
      const latest = state.releases.find((one) => one.tag_name === state.latest);
      latest ? end(latest) : fail("gh: Not Found (HTTP 404)");
    }
    if ((found = /^\/releases\/(\d+)$/.exec(path))) end(release(found[1]));
    if ((found = /^\/commits\/(v[^/?]+)$/.exec(path))) state.commits[found[1]] ? end({ sha: state.commits[found[1]], commit: { tree: { sha: state.trees[state.commits[found[1]]] } } }) : fail("gh: No commit found (HTTP 422)");
    if ((found = /^\/commits\/([0-9a-f]{40})$/.exec(path))) end({ sha: found[1], commit: { tree: { sha: state.trees[found[1]] } } });
    if ((found = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(path))) end(state.pulls);
    if ((found = /^\/commits\/(\w+)\/check-runs\?per_page=100&page=(\d+)$/.exec(path))) end({ check_runs: (state.checks[found[1]] ?? []).slice((found[2] - 1) * 100, found[2] * 100) });
    if (path === "/actions/workflows/release.yml/runs?per_page=100") {
      advance();
      end({ workflow_runs: [...state.runs].reverse().map(({ jobs, ends, polls, ...run }) => run) });
    }
    if ((found = /^\/actions\/runs\/(\d+)\/jobs\?per_page=100$/.exec(path))) end({ jobs: state.runs.find((run) => run.id === Number(found[1])).jobs });
  } else if (method === "PATCH" && (found = /^\/releases\/(\d+)$/.exec(path))) {
    state.changes.push(line);
    const changed = release(found[1]);
    if (args.includes("prerelease=false")) changed.prerelease = false;
    if (args.includes("make_latest=true")) state.latest = changed.tag_name;
    // What a test has GitHub do besides: a file that changes under the promotion.
    if (state.onPromote.changedFile) changed.assets.find((asset) => asset.name === state.onPromote.changedFile).digest = "sha256:" + "0".repeat(64);
    if (!state.onPromote.noRun) startRun({ version: changed.tag_name.slice(1), title: "released", event: "release", failing: state.onPromote.failing, polls: 3 });
    end(changed);
  } else if (method === "POST" && (found = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path))) {
    state.changes.push(line);
    const run = state.runs.find((one) => one.id === Number(found[1]));
    Object.assign(run, { status: "in_progress", conclusion: null, polls: 2 });
    run.ends = run.ends.map((job) => (job.conclusion === "failure" && !state.onPromote.stillFailing ? done(job.name, "success") : job));
    run.jobs = run.jobs.map((job) => (job.conclusion === "failure" ? { name: job.name, status: "in_progress", conclusion: null } : job));
    end();
  }
} else if (args[0] === "workflow" && args[1] === "run") {
  state.changes.push(line);
  startRun({ version: args.find((arg) => arg.startsWith("version=")).slice(8), title: "by hand", event: "workflow_dispatch", polls: 2 });
  end();
} else if (args[0] === "release" && args[1] === "download") {
  const into = args[args.indexOf("--dir") + 1];
  for (const name of args.filter((_, at) => args[at - 1] === "--pattern")) copyFileSync(join(dir, "assets", name), join(into, name));
  end();
}
fail("the stand-in for gh has no answer for: " + line);
