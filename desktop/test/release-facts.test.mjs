// What the Release workflow learns of a version (scripts/release-facts.mjs), and the parts of the
// workflow that the two lanes of a release rest on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { releaseFacts } from "../scripts/release-facts.mjs";
import { fakeWorld, hasGpg } from "./fixtures/fake-release.mjs";

const skip = process.platform === "win32" ? "A release is made from a Mac or from Linux." : !hasGpg && "GnuPG is not installed";
const world = (t, options) => fakeWorld(t, { checks: [], ...options });
const facts = (at, options) => releaseFacts(at.version, { run: at.gh, sleep: async () => {}, ...options });

test("on the preview lane a release is not the latest, and after its promotion it is", { skip }, async (t) => {
  const at = await world(t);
  assert.deepEqual(await facts(at), { version: "0.18.3", previous: "0.18.2", latest: false, image: true });
  at.edit((s, r) => {
    r.prerelease = false;
    s.latest = r.tag_name;
  });
  assert.deepEqual(await facts(at), { version: "0.18.3", previous: "0.18.2", latest: true, image: true });
});

test("the release before is the last full one: a prerelease, a draft and a newer release are skipped", { skip }, async (t) => {
  const at = await world(t, { version: "0.18.4" });
  at.edit((s) => {
    s.releases.push(
      { id: 7, tag_name: "v0.18.3", draft: false, prerelease: true },
      { id: 8, tag_name: "v0.18.3-preview.1", draft: false, prerelease: true },
      { id: 9, tag_name: "v0.18.3", draft: true, prerelease: false },
      { id: 10, tag_name: "v0.19.0", draft: false, prerelease: false },
      { id: 11, tag_name: "v0.9.9", draft: false, prerelease: false },
    );
  });
  assert.equal((await facts(at)).previous, "0.18.2");
});

test("a release that has just become a full one is given a moment to be named the latest", { skip }, async (t) => {
  const at = await world(t);
  at.edit((s, r) => (r.prerelease = false));
  let waited = 0;
  const sleep = async () => {
    if (++waited === 2) at.edit((s) => (s.latest = "v0.18.3"));
  };
  assert.equal((await facts(at, { released: true, sleep })).latest, true);
  assert.equal(waited, 2);
  // Without that event it is read once, and one that was published as not the latest is left so.
  at.edit((s) => (s.latest = "v0.18.2"));
  assert.equal((await facts(at, { sleep: async () => assert.fail("waited") })).latest, false);
  assert.equal((await facts(at, { released: true })).latest, false);
});

test("an old preview has an image only when its notes name docker, and GitHub's trouble is not an answer", { skip }, async (t) => {
  const at = await world(t);
  at.version = "0.18.3-preview.1";
  at.edit((s, r) => (r.tag_name = "v" + at.version));
  assert.equal((await facts(at)).image, false);
  at.edit((s, r) => (r.body = "Notes\r\nPlatforms: mac-app, docker\r\n"));
  assert.equal((await facts(at)).image, true);
  await assert.rejects(facts({ ...at, version: "9.9.9" }), /GitHub has no release v9\.9\.9/);
  at.edit((s, r) => {
    r.prerelease = false;
    s.faults.push({ match: "releases/latest", times: 1 });
  });
  await assert.rejects(facts(at), /connection reset/);
});

const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
/** The text of one job of the workflow. */
const job = (name) => new RegExp("^  " + name + ":\\n(?:    .*\\n|\\n)+", "m").exec(workflow)[0];

test("the workflow runs once for each step of a release, and never builds over an image", () => {
  assert.match(workflow, /^    types: \[published, released\]$/m);
  assert.match(workflow, /^run-name: Release \$\{\{ github\.event\.release\.tag_name \|\| inputs\.version \}\} \(\$\{\{ github\.event\.action \|\| 'by hand' \}\}\)$/m);
  // A full release that is published straight away sends both events, and only `released` runs.
  assert.match(job("check"), /if: github\.event_name != 'release' \|\| github\.event\.action == 'released' \|\| github\.event\.release\.prerelease\n/);
  const image = job("image");
  // Only the version's own tag is pushed here, and every step that makes an image is left out when it is there.
  assert.deepEqual([...image.matchAll(/^          tags: (.+)$/gm)].map((found) => found[1]), ["botkins:check", "${{ env.IMAGE }}:${{ needs.check.outputs.version }}"]);
  assert.doesNotMatch(image, /:latest/);
  for (const step of image.split(/^      - /m).slice(1)) {
    if (/build-push-action|image-release\.mjs|ref: v\$\{\{|login-action/.test(step)) assert.match(step, /if: steps\.found\.outputs\.there != 'true'/, step.split("\n")[0]);
  }
  for (const name of ["latest", "update"]) assert.match(job(name), /if: needs\.check\.outputs\.latest == 'true'\n/);
  assert.match(job("latest"), /docker buildx imagetools create --tag "\$IMAGE:latest" "\$IMAGE@\$digest"/);
  assert.doesNotMatch(job("latest"), /build-push-action/);
});
