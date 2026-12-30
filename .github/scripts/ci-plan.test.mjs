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
    ["desktop/desktop/providers/example.mjs", ["desktop"]],
    ["desktop/desktop/dock-window.mjs", ["desktop", "dock"]],
    ["desktop/desktop/shell/windows.mjs", ["desktop", "dock"]],
    ["desktop/src/dock/Droplet.tsx", ["desktop", "dock"]],
    ["desktop/src/DockSettings.tsx", ["desktop"]],
    ["contracts/dock-v1.json", ["dock"]],
    ["rust/crates/bk-prefs/src/dock.rs", ["dock"]],
    ["desktop/Dockerfile", ["desktop", "image"]],
    [".github/scripts/ci-plan.mjs", ["desktop", "mobile", "relay", "mac"]],
    [".github/workflows/tests.yml", ["desktop", "mobile", "relay", "mac"]],
    ["desktop/docs/SIDE_PANE.md", []],
  ]) assert.deepEqual(checks([path]), expected, path);
  assert.deepEqual(checks(["mobile/old.ts", "desktop/new.ts", "docs/demo.png"]), ["desktop", "mobile"]);
});

test("the Mac's tests run for what a service, an install or an update is made of", () => {
  for (const path of ["desktop/desktop/terminal/control-chats.mjs", "desktop/desktop/terminal/serve.mjs", "desktop/cli/commands/service.mjs", "desktop/cli/commands/install.mjs", "desktop/desktop/updates.mjs", "desktop/install/install.sh", "desktop/test/terminal-e2e/run.sh"])
    assert.deepEqual(checks([path]), ["desktop", "mac"], path);
  assert.deepEqual(checks(["desktop/scripts/package-terminal.mjs"]), ["desktop", "mac", "image"]);
});

test("what the published image is made of checks the image", () => {
  for (const [path, jobs] of [
    ["rust/crates/bk-host/src/main.rs", []],
    ["rust/crates/bk-host/Cargo.toml", ["image"]],
    ["rust/crates/bk-host/build.rs", ["image"]],
    ["rust/rust-toolchain.toml", ["image"]],
    ["rust/.cargo/config.toml", ["image"]],
    ["rust/Cargo.lock", ["image"]],
    ["desktop/docker/desktop/botkins-desktop", ["desktop", "image"]],
    ["desktop/scripts/stage-app.mjs", ["desktop", "image"]],
    ["desktop/Dockerfile", ["desktop", "image"]],
    ["desktop/docker-compose.yml", ["desktop", "image"]],
    [".github/scripts/check-image.sh", ["image"]],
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

test("quick dispatch runs core suites, and full dispatch includes all integrations", () => {
  assert.deepEqual(checks([], { manual: true }), ["desktop", "mobile", "relay"]);
  for (const manual of [true, false]) assert.deepEqual(checks([], { manual, full: true }),
    ["desktop", "mobile", "relay", "mac", "image", "dock", "full"]);
});

test("the nightly run tests both apps, the relay, the Mac and the Rust host's Docker image", () => {
  assert.deepEqual(checks([], { nightly: true }), ["desktop", "mobile", "relay", "mac", "image"]);
});
