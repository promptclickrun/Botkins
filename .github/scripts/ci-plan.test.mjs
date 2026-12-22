import assert from "node:assert/strict";
import test from "node:test";
import { plan } from "./ci-plan.mjs";

function checks(files, options) {
  const { packages, desktop, ...jobs } = plan(files, options);
  assert.equal(desktop, packages.includes("desktop"));
  return [...packages, ...Object.keys(jobs).filter(key => jobs[key])];
}

test("only affected packages run, including shared source and cross-package moves", () => {
  for (const [path, expected] of [
    ["desktop/src/app.tsx", ["desktop"]],
    ["desktop/src/shared/childWork.ts", ["desktop", "mobile"]],
    ["desktop/test/fixtures/message-pins.mjs", ["desktop", "mobile"]],
    ["mobile/src/app/index.tsx", ["mobile"]],
    ["mobile/relay/src/index.ts", ["relay"]],
    ["mobile/relay/src/push.ts", ["mobile", "relay"]],
    ["mobile/relay/src/space.ts", ["desktop", "mobile", "relay"]],
    ["mobile/relay/node/server.mjs", ["desktop", "relay"]],
    ["mobile/relay/package-lock.json", ["desktop", "relay"]],
    ["extension/dom-driver.js", ["desktop"]],
    ["profiles/src/browser.mjs", ["desktop"]],
    ["desktop/desktop/providers/example.mjs", ["desktop", "runtime"]],
    ["desktop/Dockerfile", ["desktop", "docker", "image"]],
    [".github/scripts/ci-plan.mjs", ["desktop", "mobile", "relay", "mac"]],
    [".github/workflows/tests.yml", ["desktop", "mobile", "relay", "mac"]],
    ["desktop/docs/SIDE_PANE.md", []],
  ]) assert.deepEqual(checks([path]), expected, path);
  assert.deepEqual(checks(["mobile/old.ts", "desktop/new.ts", "docs/demo.png"]), ["desktop", "mobile"]);
});

test("Mac command coverage is separate from installation and update coverage", () => {
  assert.deepEqual(checks(["desktop/desktop/terminal/control-chats.mjs"]), ["desktop", "mac"]);
  assert.deepEqual(checks(["desktop/desktop/terminal/serve.mjs"]), ["desktop", "mac", "terminal"]);
  assert.deepEqual(checks(["desktop/cli/commands/service.mjs"]), ["desktop", "mac", "terminal"]);
  for (const path of ["desktop/cli/commands/install.mjs", "desktop/desktop/terminal/units.mjs", "desktop/desktop/terminal/update-install.mjs", "desktop/scripts/package-terminal.mjs", "desktop/test/terminal-e2e/macos-update.sh"]) {
    const image = path === "desktop/scripts/package-terminal.mjs" ? ["image"] : [];
    assert.deepEqual(checks([path]), ["desktop", "mac", "terminal", "update", ...image], path);
  }
});

test("what the published image is made of checks the image, and not the two-container setup", () => {
  for (const [path, jobs] of [
    ["rust/crates/bk-host/src/main.rs", ["image"]],
    ["rust/Cargo.lock", ["image"]],
    ["desktop/docker/desktop/botkins-desktop", ["desktop", "image"]],
    ["desktop/scripts/stage-app.mjs", ["desktop", "image"]],
    ["desktop/Dockerfile", ["desktop", "docker", "image"]],
    ["rust/README.md", []],
  ]) assert.deepEqual(checks([path]), jobs, path);
});

test("a release title only skips version manifests", () => {
  const files = ["desktop/package.json", "desktop/package-lock.json"];
  const title = "Release 1.2.3";
  assert.deepEqual(checks(files, { title }), []);
  assert.deepEqual(checks(files), ["desktop"]);
  assert.deepEqual(checks([...files, "desktop/src/app.tsx"], { title }), ["desktop"]);
});

test("quick dispatch runs core suites, full dispatch and nightly include all integrations", () => {
  assert.deepEqual(checks([], { manual: true }), ["desktop", "mobile", "relay"]);
  for (const manual of [true, false]) assert.deepEqual(checks([], { manual, full: true }),
    ["desktop", "mobile", "relay", "mac", "terminal", "update", "docker", "image", "runtime", "full"]);
});
