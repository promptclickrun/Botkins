// A made-up release on a made-up GitHub and Docker registry, for the release scripts' tests: the
// state of both is one file in a temporary folder, `gh` is test/fixtures/fake-gh.mjs, and the
// registry is a small server on this computer. Its files are signed with a key made for the test.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedFiles, FINGERPRINT } from "../../scripts/check-release.mjs";

const FAKE_GH = fileURLToPath(new URL("fake-gh.mjs", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export const hasGpg = (() => {
  try {
    execFileSync("gpg", ["--version"], { stdio: "ignore" });
    execFileSync("gpgv", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A signing key in `home`: { fingerprint, sign(file), exportTo(file), stop() }. */
export function testKey(home) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const gpg = (args) => execFileSync("gpg", ["--batch", "--yes", "--homedir", home, "--pinentry-mode", "loopback", "--passphrase", "", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  gpg(["--quick-generate-key", "Release test <test@example.invalid>", "ed25519", "sign", "never"]);
  const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(gpg(["--list-keys", "--with-colons"]))[1];
  return {
    fingerprint,
    sign: (file) => gpg(["--armor", "--detach-sign", "--output", file + ".asc", file]),
    exportTo: (file) => gpg(["--armor", "--output", file, "--export", fingerprint]),
    stop() {
      try {
        execFileSync("gpgconf", ["--homedir", home, "--kill", "all"], { stdio: "ignore" });
      } catch {
        // No agent was started.
      }
    },
  };
}

/** Writes a whole release of `version` into `folder`, signed with `key`. Returns its files' names and digests. */
export function writeRelease(folder, version, key) {
  mkdirSync(folder, { recursive: true });
  const files = expectedFiles(version);
  const bytes = new Map(files.map(({ name }) => [name, "bytes of " + name]));
  bytes.set("latest-mac.yml", "version: " + version + "\npath: Botkins-" + version + "-arm64-mac.zip\n");
  bytes.set("install.sh", '#!/bin/sh\nFINGERPRINT="' + FINGERPRINT + '"\n');
  bytes.set("SHA256SUMS", files.filter((entry) => entry.signed).map(({ name }) => sha(bytes.get(name)) + "  " + name).join("\n") + "\n");
  for (const [name, text] of bytes) if (!name.endsWith(".asc")) writeFileSync(join(folder, name), text);
  key.sign(join(folder, "SHA256SUMS"));
  key.exportTo(join(folder, "botkins-release.asc"));
  return files.map(({ name }) => ({ name, state: "uploaded", digest: "sha256:" + sha(readFileSync(join(folder, name))) }));
}

// Making a key and signing take seconds, so the worlds of one test file share them.
let shared;
function sharedRelease(version) {
  if (!shared) {
    const dir = mkdtempSync(join(tmpdir(), "bk-signed-"));
    shared = { dir, key: testKey(join(dir, "gnupg")), releases: new Map() };
    process.once("exit", () => {
      shared.key.stop();
      rmSync(dir, { recursive: true, force: true });
    });
  }
  const folder = join(shared.dir, version);
  if (!shared.releases.has(version)) shared.releases.set(version, writeRelease(folder, version, shared.key));
  return { key: shared.key, folder, assets: structuredClone(shared.releases.get(version)) };
}

const image = (letter, systems = ["linux/amd64", "linux/arm64"]) => ({ digest: "sha256:" + letter.repeat(64), systems });

/**
 * The world in which `version` waits on the preview lane: published as a prerelease, its checks
 * green, its image there, and `previous` the latest release.
 */
export async function fakeWorld(t, { version = "0.18.3", previous = "0.18.2", checks } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bk-world-"));
  const { key, folder, assets } = sharedRelease(version);
  cpSync(folder, join(dir, "assets"), { recursive: true });
  const commit = "c".repeat(40);
  const whole = (name) => ({ name, status: "completed", conclusion: "success" });
  const state = {
    releases: [
      { id: 2, tag_name: "v" + version, draft: false, prerelease: true, body: "## Botkins " + version, assets },
      { id: 1, tag_name: "v" + previous, draft: false, prerelease: false, body: "", assets: [] },
    ],
    latest: "v" + previous,
    commits: { ["v" + version]: commit },
    trees: { [commit]: "1".repeat(40) },
    // The pull requests that GitHub says the tagged commit came from.
    pulls: [],
    checks: { [commit]: checks.map((name, at) => ({ id: at + 1, name, status: "completed", conclusion: "success", app: { slug: "github-actions" } })) },
    lastRun: 100,
    runs: [{ id: 100, display_title: "Release v" + version + " (published)", head_branch: "v" + version, event: "release", status: "completed", conclusion: "success", html_url: "https://github.com/example/runs/100", version, polls: 0, jobs: [whole("The release is whole"), whole("Check the Docker image on arm64"), whole("Publish the Docker image"), { name: "Move Docker's latest tag", status: "completed", conclusion: "skipped" }, { name: "Install and update on Linux ${{ matrix.arch }}", status: "completed", conclusion: "skipped" }], ends: [] }],
    images: { [version]: image("a"), [previous]: image("b"), latest: image("b") },
    onPromote: {},
    faults: [],
    changes: [],
    calls: [],
  };
  const file = join(dir, "state.json");
  writeFileSync(file, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const writes = [];
  const server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") writes.push(request.method + " " + request.url);
    if (request.url.startsWith("/token")) return void response.end(JSON.stringify({ token: "anyone" }));
    const found = read().images[request.url.split("/manifests/")[1]];
    if (!found) return void response.writeHead(404).end();
    response.writeHead(200, { "docker-content-digest": found.digest });
    response.end(JSON.stringify({ manifests: [...found.systems, "unknown/unknown"].map((system) => ({ platform: { os: system.split("/")[0], architecture: system.split("/")[1] } })) }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  // `gh` on a PATH, for a test that runs a script as a person does.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\nexec "' + process.execPath + '" "' + FAKE_GH + '" "$@"\n');
  chmodSync(join(bin, "gh"), 0o755);
  return {
    dir,
    bin,
    version,
    commit,
    key,
    registry: "http://127.0.0.1:" + server.address().port,
    registryWrites: writes,
    gh: (args) => execFileSync(process.execPath, [FAKE_GH, ...args], { encoding: "utf8", env: { ...process.env, FAKE_GH_DIR: dir }, stdio: ["ignore", "pipe", "pipe"] }),
    read,
    /** Changes the world: `change(state)` edits it in place. */
    edit(change) {
      const next = read();
      change(next, next.releases[0]);
      writeFileSync(file, JSON.stringify(next));
    },
    /** The folder of the release's files, and a file there written anew, with GitHub's digest of it. */
    assets: join(dir, "assets"),
    replace(name, text) {
      writeFileSync(join(dir, "assets", name), text);
      this.edit((_, release) => (release.assets.find((asset) => asset.name === name).digest = "sha256:" + sha(text)));
    },
  };
}
