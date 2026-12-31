#!/usr/bin/env node
// Turns a release that is out on the preview lane (a published prerelease) into the latest one.
//
//   npm run promote -- <version> [--dry-run]
//
// Nothing is built, signed or uploaded: the files, their signatures, SHA256SUMS and the tag stay
// as they are, and only GitHub's `prerelease` flag changes. Every copy of Botkins that takes
// releases only from the latest one gets this version then, so it is refused, with every reason at
// once and nothing changed, unless:
//
//   - the release is published, is a prerelease and not a draft;
//   - its version is plain and newer than the latest release's;
//   - every file a release must have is there, and the checksums and the signature match;
//   - the checks in REQUIRED_CHECKS are green on the tagged commit, or on the last commit of the
//     pull request that became it, when the two have the same files;
//   - the Release workflow checked this version and published its Docker image;
//   - that image is there for x64 and arm64.
//
// The flag is cleared and the release marked latest in one call. GitHub then starts the Release
// workflow (.github/workflows/release.yml), which moves Docker's `latest` tag to this version's
// image and tries an install and an update against the release. This waits for that and says how
// it ended. Run it again after it was cut off, or to hear how it stands: it does only what is left.
//
// It needs the GitHub CLI, signed in with write access to the releases, and GnuPG. It exits 0
// when the version is promoted and all of that is done (or, with --dry-run, could be), and 1 when
// it is not.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { checkRelease, compareVersions, FINGERPRINT, hasLanes, INTEL_MAC_LAST, readGitHub, REPO } from "./check-release.mjs";
import { missingSystems, readImage, REGISTRY } from "./image-registry.mjs";

/**
 * What has to be green for the files of the tagged commit: each job of .github/workflows by the
 * name GitHub gives its check, with the workflow that runs it. test/promote.test.mjs compares this
 * list and the next one with the workflows, so a job that is added or renamed there is put into
 * one of them.
 */
export const REQUIRED_CHECKS = [
  ["rust.yml", "Formatting and lints"],
  ...["ubuntu-latest", "macos-latest", "windows-latest"].flatMap(os =>
    [1, 2].map(shard => ["rust.yml", `Rust (${os}, ${shard}/2)`])),
  ["rust-packages.yml", "Linux packages (x64)"],
  ["rust-packages.yml", "Linux packages (arm64)"],
  ["rust-packages.yml", "Linux update and desktop app (x64)"],
  ["rust-packages.yml", "Linux update and desktop app (arm64)"],
  ["rust-packages.yml", "Docker image (x64)"],
  ["rust-packages.yml", "Docker image (arm64)"],
  ["rust-packages.yml", "Docker image for both processors in one, as release.yml builds it"],
  // The install, and the update from 0.18.2, the last version with the JavaScript host.
  ["windows-app.yml", "Build the Windows package"],
  ["windows-app.yml", "The app on Windows"],
  ["move-from-0.18.2.yml", "Build the new version (x64)"],
  ["move-from-0.18.2.yml", "Terminal, system service (x64)"],
  ["move-from-0.18.2.yml", "Desktop app, old helper (x64)"],
];
/** The other jobs. They tell what is wrong, and hold no promotion. */
export const OTHER_CHECKS = [
  // PR-only unsigned native voice builds do not run on release tags.
  ["native-voice.yml", "Voice build (ios)"],
  ["native-voice.yml", "Voice build (android)"],
  // Phone OTA is separately gated. Host promotion must never publish, sign, or activate a phone update.
  ["mobile-ota-fingerprint.yml", "native"],
  ["mobile-ota-fingerprint.yml", "publisher"],
  ["mobile-ota-bootstrap.yml", "deploy"],
  ["mobile-ota.yml", "prepare"],
  ...[1, 2, 3].map(shard => ["mobile-ota.yml", `Phone OTA tests (${shard}/3)`]),
  ["mobile-ota.yml", "sign"],
  ["mobile-ota.yml", "deploy"],
  ["mobile-ota.yml", "activate"],
  ["rust.yml", "Native Rust host integration"],
  ["rust.yml", "Legacy JavaScript comparison (manual)"],
  ["terminal-macos.yml", "Build the release for macOS"],
  ["terminal-macos.yml", "Install, use, restart and uninstall"],
  ["terminal-macos.yml", "Update from one Rust version to the next"],
  ["terminal-macos.yml", "Move from 0.18.2 and back"],
  // The packages of the required checks are made of these, so a failure here leaves those without a result.
  ["rust-packages.yml", "Build for Linux (x64)"],
  ["rust-packages.yml", "Build for Linux (arm64)"],
  ...["Build the new version", "Terminal, system service", "Desktop app, old helper"].map((name) => ["move-from-0.18.2.yml", name + " (arm64)"]),
  ...["Terminal, one person's service", "Terminal, automatic update", "Terminal, power cuts", "Desktop app, checkout helper", "Desktop app, power cuts", "AppImage by hand"].flatMap((name) =>
    ["x64", "arm64"].map((arch) => ["move-from-0.18.2.yml", name + " (" + arch + ")"])),
];
const WORKFLOW = "release.yml";
/** The jobs of release.yml, by name: the three that must have passed before, and the three that a promotion starts. */
export const CHECKED_JOBS = ["The release is whole", "Check the Docker image on arm64", "Publish the Docker image"];
export const PROMOTION_JOBS = ["Move Docker's latest tag", "Install and update on Linux x64", "Install and update on Linux arm64"];

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
/** Why a call of the GitHub CLI failed, in its own last line. */
const why = (error) => String(error.stderr || error.message || error).trim().split("\n").at(-1);

/** Everything that is asked of GitHub. `run` is the GitHub CLI. */
function github(run) {
  const api = (path, ...more) => JSON.parse(run(["api", "repos/" + REPO + path, ...more]) || "null");
  return {
    api,
    run,
    /** The latest release's tag, or null when GitHub says there is none. */
    latestTag() {
      try {
        return api("/releases/latest").tag_name;
      } catch (error) {
        if (/HTTP 404/.test(String(error.stderr ?? ""))) return null;
        throw error;
      }
    },
    /** Every check of a commit that GitHub Actions ran. */
    checkRuns(commit) {
      const all = [];
      for (let page = 1; ; page++) {
        const { check_runs: found } = api("/commits/" + commit + "/check-runs?per_page=100&page=" + page);
        all.push(...found.filter((check) => (check.app?.slug ?? "github-actions") === "github-actions"));
        if (found.length < 100) return all;
      }
    },
    /** The runs of the Release workflow for one version, the newest first, each with a way to its jobs. */
    releaseRuns(version) {
      // A run for a release carries the tag; one started by hand names its version in its title.
      const titled = new RegExp("^Release v?" + version.replaceAll(".", "\\.") + " \\(");
      return api("/actions/workflows/" + WORKFLOW + "/runs?per_page=100")
        .workflow_runs.filter((found) => (found.event === "release" && found.head_branch === "v" + version) || titled.test(found.display_title ?? ""))
        .sort((a, b) => b.id - a.id)
        .map((found) => {
          let jobs;
          return Object.assign(found, { jobs: () => (jobs ??= api("/actions/runs/" + found.id + "/jobs?per_page=100").jobs) });
        });
    },
  };
}

/** The newest run of a job that was not skipped: { run, job }, or undefined. */
function newestJob(runs, name) {
  for (const run of runs) {
    const job = run.jobs().find((one) => one.name === name && one.conclusion !== "skipped");
    if (job) return { run, job };
  }
}

/**
 * The commits whose checks speak for the release: the tagged one, and the last one of a pull
 * request that became it, when GitHub says that both have the same files (the same tree). A pull
 * request that is squashed on a branch that has not moved leaves such a commit.
 */
function sameFiles(source, version) {
  const tagged = source.api("/commits/v" + version);
  const tree = (commit) => commit?.commit?.tree?.sha;
  const commits = [tagged.sha];
  for (const pull of source.api("/commits/" + tagged.sha + "/pulls")) {
    if (!pull.merged_at || commits.includes(pull.head.sha)) continue;
    if (tree(tagged) && tree(source.api("/commits/" + pull.head.sha)) === tree(tagged)) commits.push(pull.head.sha);
  }
  return commits;
}

/** The reasons that the checks of the tagged commit's files give against a promotion. */
function checkProblems(source, version) {
  const commits = sameFiles(source, version);
  const checks = commits.flatMap((commit) => source.checkRuns(commit));
  const problems = [];
  const missing = new Set();
  for (const [workflow, name] of REQUIRED_CHECKS) {
    // A check that was run again counts as it ended last.
    const last = checks.filter((check) => check.name === name).sort((a, b) => b.id - a.id)[0];
    if (!last) {
      missing.add(workflow);
      problems.push("The check \"" + name + "\" has not run on the tagged commit (" + commits[0].slice(0, 9) + ")" + (commits.length > 1 ? ", nor on " + commits.slice(1).map((commit) => commit.slice(0, 9)).join(", ") + ", which has the same files" : "") + ".");
    } else if (last.status !== "completed") problems.push("The check \"" + name + "\" is still running.");
    else if (last.conclusion !== "success") problems.push("The check \"" + name + "\" did not pass: " + last.conclusion + ".");
  }
  if (missing.size) problems.push("To run what is missing on the tagged commit: " + [...missing].map((workflow) => "`gh workflow run " + workflow + " --repo " + REPO + " --ref v" + version + "`").join(" and ") + ".");
  return problems;
}

/** The reasons that the Release workflow's runs give against a promotion. */
function workflowProblems(source, version) {
  const runs = source.releaseRuns(version);
  const problems = CHECKED_JOBS.flatMap((name) => {
    const found = newestJob(runs, name);
    if (!found) return ["The Release workflow's job \"" + name + "\" has not run for " + version + "."];
    if (found.job.status !== "completed") return ["The Release workflow's job \"" + name + "\" is still running: " + found.run.html_url];
    return found.job.conclusion === "success" ? [] : ["The Release workflow's job \"" + name + "\" did not pass: " + found.run.html_url];
  });
  if (problems.length) problems.push("To run the Release workflow for this version again: `gh workflow run " + WORKFLOW + " --repo " + REPO + " -f version=" + version + "`.");
  return problems;
}

/** The release's files as GitHub names them, to see afterwards that none changed. */
const digests = (release) => release.assets.map((asset) => asset.name + " " + (asset.digest ?? "?")).sort();

/**
 * Promotes `version`. Returns the exit code.
 * @param options.gh       (args) → what the GitHub CLI prints. A test gives a stand-in.
 * @param options.image    (tag) → the image's { digest, systems }, or null.
 * @param options.say      (text) → what is told to the person.
 */
export async function promote(version, {
  dryRun = false,
  gh: run = gh,
  image = (tag) => readImage(tag),
  fingerprint = FINGERPRINT,
  say = (text) => console.log(text),
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  pollMs = 15_000,
  appearMs = 3 * 60_000,
  timeoutMs = 60 * 60_000,
} = {}) {
  const source = github(run);
  const tag = "v" + version;
  const refuse = (reasons) => {
    say(tag + " was not promoted. Nothing was changed.\n\n" + reasons.map((reason) => "  - " + reason).join("\n"));
    return 1;
  };
  if (!hasLanes(version)) return refuse(["Only a plain version after " + INTEL_MAC_LAST + " is promoted, such as 0.18.3. " + version + " is not one."]);

  const reasons = [];
  /** What `look` finds, or nothing and the reason that it could not look. */
  const attempt = async (what, look) => {
    try {
      return await look();
    } catch (error) {
      reasons.push(what + " could not be read, so it is not known to be right: " + why(error));
    }
  };

  const temp = mkdtempSync(join(tmpdir(), "botkins-promote-"));
  let found;
  let latest;
  try {
    found = await attempt("The release", () => {
      // A draft has no address by its tag, so the release is found in the list.
      if (!source.api("/releases?per_page=100").some((entry) => entry.tag_name === tag)) {
        reasons.push("GitHub has no release " + tag + " that this account can see.");
        return undefined;
      }
      return readGitHub(version, temp, run);
    });
    latest = await attempt("Which release is the latest", () => source.latestTag());
    const release = found?.release;
    const flagsRead = typeof release?.prerelease === "boolean" && typeof release?.draft === "boolean";
    if (release && !flagsRead) reasons.push("GitHub did not say whether " + tag + " is a prerelease or a draft.");

    // Done before: only what is left of it is done.
    if (flagsRead && !release.draft && !release.prerelease && latest === tag) {
      return await finish({ source, version, image, say, sleep, pollMs, appearMs, timeoutMs, dryRun });
    }

    if (flagsRead) {
      if (release.draft) reasons.push(tag + " is still a draft. Publish it as a prerelease first, and try it there.");
      else if (!release.prerelease) reasons.push(tag + " is not a prerelease: it was published as a full release, and is not the latest one.");
    }
    if (latest && !(compareVersions(version, latest.replace(/^v/, "")) > 0)) reasons.push(version + " is not newer than the latest release, " + latest.replace(/^v/, "") + ".");
    if (release) {
      reasons.push(...checkRelease({ version, files: found.files, paths: found.paths, fingerprint }));
      const unfinished = release.assets.filter((asset) => asset.state && asset.state !== "uploaded");
      reasons.push(...unfinished.map((asset) => asset.name + " is not fully uploaded."));
    }
    reasons.push(...((await attempt("The checks of the tagged commit", () => checkProblems(source, version))) ?? []));
    reasons.push(...((await attempt("The runs of the Release workflow", () => workflowProblems(source, version))) ?? []));
    const published = await attempt("The Docker image", () => image(version));
    if (published === null) reasons.push("There is no Docker image ghcr.io/promptclickrun/botkins:" + version + ".");
    else if (published && missingSystems(published).length) reasons.push("The Docker image of " + version + " is not there for " + missingSystems(published).join(" and ") + ".");
    if (reasons.length) return refuse(reasons);

    if (dryRun) {
      say("Everything is in order. Without --dry-run, " + tag + " would be:\n" +
        "  - marked the latest release (now " + (latest ?? "none") + ") and no longer a prerelease, in one call;\n" +
        "  - read back, to see that GitHub names it as the latest and that no file changed.\n" +
        "Then the Release workflow would move Docker's `latest` tag to " + published.digest + " and try an install and an update.\nNothing was changed.");
      return 0;
    }

    let refused;
    try {
      source.api("/releases/" + release.id, "--method", "PATCH", "-F", "prerelease=false", "-f", "make_latest=true");
    } catch (error) {
      // The call can be cut off after GitHub took it, so what GitHub says now is what counts.
      refused = why(error);
    }
    const after = await attempt("The release, after the change", () => source.api("/releases/" + release.id));
    if (after?.prerelease === true) return refuse(["GitHub did not take the change" + (refused ? ": " + refused : "") + "."]);
    if (after?.prerelease !== false) return unknownAfter(say, tag, refused);

    let now;
    for (let tries = 0; tries < 5; tries++) {
      now = await attempt("Which release is the latest, after the change", () => source.latestTag());
      if (now === tag) break;
      await sleep(pollMs);
    }
    const wrong = [];
    if (now !== tag) wrong.push("GitHub does not name it as the latest release (it names " + (now ?? "none") + ").");
    const [before, since] = [digests(release), digests(after)];
    if (before.join("\n") !== since.join("\n")) wrong.push("Its files changed while it was promoted: " + [...since.filter((line) => !before.includes(line)), ...before.filter((line) => !since.includes(line))].map((line) => line.split(" ")[0]).filter((name, at, all) => all.indexOf(name) === at).join(", ") + ".");
    if (wrong.length) {
      say(tag + " is no longer a prerelease, but something is wrong. Look at the release now.\n\n" + wrong.map((line) => "  - " + line).join("\n"));
      return 1;
    }
    say(tag + " is the latest release, with the same files as before.");
    return await finish({ source, version, image, say, sleep, pollMs, appearMs, timeoutMs, justPromoted: true });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The change was asked for and GitHub could not be asked what came of it. */
function unknownAfter(say, tag, refused) {
  say("The change to " + tag + " was asked for" + (refused ? " (" + refused + ")" : "") + " and it is not known whether GitHub took it. Run this again: it looks first, and does only what is left.");
  return 1;
}

/**
 * What follows the change of the flag: the Release workflow moves Docker's `latest` tag and tries an
 * install and an update. Waits for that, starts it when GitHub did not, and says how it ended.
 */
async function finish({ source, version, image, say, sleep, pollMs, appearMs, timeoutMs, dryRun = false, justPromoted = false }) {
  const started = Date.now();
  // When a run was last asked for, by GitHub's promotion or by this.
  let asked = justPromoted ? started : undefined;
  let again = false;
  // The run that was seen at work: how it ends is reported, not tried once more.
  let watched;
  for (;;) {
    let runs;
    let jobs;
    let tags;
    try {
      runs = source.releaseRuns(version);
      jobs = PROMOTION_JOBS.map((name) => ({ name, ...newestJob(runs, name) }));
      tags = { latest: await image("latest"), own: await image(version) };
    } catch (error) {
      say("How the rest of the promotion stands could not be read (" + why(error) + "). Run this again: it does only what is left.");
      return 1;
    }
    const passed = jobs.every(({ job }) => job?.conclusion === "success");
    const moved = !!tags.own && tags.latest?.digest === tags.own.digest;
    if (passed && moved) {
      say(version + " is promoted: it is the latest release, Docker's `latest` is this version (" + tags.own.digest + "), and the install and the update to it passed." + (justPromoted ? "" : " Nothing was changed."));
      return 0;
    }
    const left = [
      ...(moved ? [] : ["Docker's `latest` tag is not this version's image."]),
      ...jobs.filter(({ job }) => job?.conclusion !== "success").map(({ name, job, run }) => "\"" + name + "\" " + (!job ? "has not run" : job.status !== "completed" ? "is running" : "did not pass") + (run ? ": " + run.html_url : "") + "."),
    ];
    // A release published straight away starts a run that does nothing; one that is under way may still do the rest.
    const running = runs.find((run) => run.status !== "completed" && !/\(published\)$/.test(run.display_title ?? ""));
    if (dryRun) {
      say(version + " is promoted already, and this is left:\n" + left.map((line) => "  - " + line).join("\n") + "\nNothing was changed.");
      return 0;
    }
    if (Date.now() - started > timeoutMs) {
      say(version + " is the latest release, and this is not done yet:\n" + left.map((line) => "  - " + line).join("\n") + "\nRun this again later.");
      return 1;
    }
    const notDone = () => say(version + " is the latest release, but this did not get done:\n" + left.map((line) => "  - " + line).join("\n") + "\nRun this again to try the jobs that failed once more.");
    if (running) {
      if (watched !== running.id) say("The Release workflow is at work: " + running.html_url);
      watched = running.id;
    } else if (watched !== undefined) {
      notDone();
      return 1;
    } else if (asked !== undefined && Date.now() - asked < appearMs) {
      // GitHub takes a moment to show a run that was just asked for.
    } else if (!again) {
      again = true;
      asked = Date.now();
      // Only a run that was about the latest release does the rest when its failed jobs run again:
      // one from the preview lane already decided that it is not the latest.
      const failed = jobs.find(({ job }) => job && job.status === "completed" && job.conclusion !== "success")?.run
        ?? runs.find((run) => /\(released\)$/.test(run.display_title ?? "") && ["failure", "cancelled", "timed_out"].includes(run.conclusion));
      try {
        if (failed) source.api("/actions/runs/" + failed.id + "/rerun-failed-jobs", "--method", "POST");
        else source.run(["workflow", "run", WORKFLOW, "--repo", REPO, "-f", "version=" + version]);
        say(failed ? "Running the failed jobs of the Release workflow again: " + failed.html_url : "No run of the Release workflow is doing the rest, so one was started for " + version + ".");
      } catch (error) {
        say("The Release workflow could not be started (" + why(error) + "). What is left:\n" + left.map((line) => "  - " + line).join("\n"));
        return 1;
      }
    } else {
      notDone();
      return 1;
    }
    await sleep(pollMs);
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean" } } });
  if (positionals.length !== 1) throw new Error("Usage: npm run promote -- <version> [--dry-run]");
  // A test stands a registry in on this computer. No other address is taken.
  const local = process.env.BOTKINS_REGISTRY;
  const registry = local && /^http:\/\/127\.0\.0\.1:\d+$/.test(local) ? local : REGISTRY;
  process.exitCode = await promote(positionals[0].replace(/^v/, ""), { dryRun: values["dry-run"] === true, image: (tag) => readImage(tag, { registry }) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
