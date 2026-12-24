// What the Release workflow (.github/workflows/release.yml) has to know of one version, asked of
// GitHub:
//
//   node scripts/release-facts.mjs <version> [--released]
//
//   version    the version, without "v"
//   previous   the full release before it: what the update is tried from. A prerelease is skipped,
//              as a copy with "Preview builds" off never had it.
//   latest     true when GitHub names this release as the latest one
//   image      false only for an old preview build whose notes don't name "docker"
//
// The lines go to $GITHUB_OUTPUT when that is set. With --released, for the event of a release that
// has just become a full one, GitHub is given a moment to name it as the latest.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { compareVersions } from "./check-release.mjs";

const REPO = "promptclickrun/Botkins";
const PLAIN = /^\d+\.\d+\.\d+$/;
const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

export async function releaseFacts(version, { repo = REPO, run = gh, released = false, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  const api = (path) => JSON.parse(run(["api", "repos/" + repo + path]));
  const releases = api("/releases?per_page=100");
  const release = releases.find((one) => one.tag_name === "v" + version);
  if (!release) throw new Error("GitHub has no release v" + version + ".");
  const previous = releases
    .filter((one) => !one.draft && !one.prerelease)
    .map((one) => one.tag_name.replace(/^v/, ""))
    .filter((other) => PLAIN.test(other) && compareVersions(other, version) < 0)
    .sort(compareVersions)
    .at(-1);
  const namedLatest = () => {
    try {
      return api("/releases/latest").tag_name === "v" + version;
    } catch (error) {
      // A repository with no full release has none to name.
      if (/HTTP 404/.test(String(error.stderr ?? ""))) return false;
      throw error;
    }
  };
  const full = !release.draft && !release.prerelease;
  let latest = full && namedLatest();
  for (let tries = 0; released && full && !latest && tries < 6; tries++) {
    await sleep(10_000);
    latest = namedLatest();
  }
  const image = !version.includes("-preview.") || /^Platforms:(.*[ ,])?docker([ ,\r]|$)/im.test(release.body ?? "");
  return { version, previous: previous ?? "", latest, image };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { released: { type: "boolean" }, repo: { type: "string" } } });
  if (positionals.length !== 1) throw new Error("Usage: node scripts/release-facts.mjs <version> [--released]");
  const facts = await releaseFacts(positionals[0].replace(/^v/, ""), { released: values.released === true, repo: values.repo ?? process.env.GITHUB_REPOSITORY });
  const lines = Object.entries(facts).map(([name, value]) => name + "=" + value).join("\n") + "\n";
  process.stdout.write(lines);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
