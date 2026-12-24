import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  confirmsLinkListener, controlArgs, engineBinDir, hasHarnessEngine, inspectRelease, jsMethods, openReleasePairing,
  hostRole, methodCoverage, releaseLinkPort, releaseRoleBirths, releaseRoles, releaseVersion, requireMethodParity, requireQuiet, runArgs,
} from "./release.mjs";

test("performance comparisons require a measured one-minute load below 30", () => {
  for (const load of [30, 30.01, 150, undefined, NaN, -1, Infinity]) assert.throws(() => requireQuiet(load), /below 30/);
  for (const load of [0, 9.27, 29.99]) assert.doesNotThrow(() => requireQuiet(load));
});

const root = "/private/tmp/bk-ab-fake/rust-1";
const binary = "/checkout with spaces/target/release/botkins-host";
const status = { dataDir: `${root}/data`, harness: true };
const methods = { methods: ["send", "phoneLink", "setPhoneLink", "startPhonePairing", "piPackages.list"], missing: [] };
const replies = (patch = {}) => (...args) => ({ status, methods, ...patch })[args[0]];

test("the runner refuses the old release trial before invoking a binary", () => {
  const script = fileURLToPath(new URL("./run.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--compare", "--rust-bin", "target/release/botkinsd",
    "--rust-revision", "a".repeat(40), "--next-engine", "unused"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /release\/botkins-host.*botkinsd trial/);
});

test("release control uses the isolated root, file keystore, native JSON commands and managed Next directory", () => {
  assert.deepEqual(runArgs(root), ["--root", root, "run", "--key-source", "file", "--tied", "--link-port", "0"]);
  const calls = [];
  const ctl = (...args) => {
    calls.push(controlArgs(root, ...args));
    if (args[1] === "phoneLink") return { enabled: false, listening: false, port: 0 };
    if (args[1] === "setPhoneLink") return { enabled: true, listening: true, port: 43210 };
    if (args[1] === "startPhonePairing") return { pairing: { url: "fake-pairing-url" } };
    return replies()(...args);
  };
  assert.deepEqual(inspectRelease(ctl, root), methods.methods);
  assert.equal(releaseLinkPort(ctl), 43210);
  assert.equal(openReleasePairing(ctl), "fake-pairing-url");
  assert.deepEqual(calls, [
    ["--root", root, "status"], ["--root", root, "methods"], ["--root", root, "call", "phoneLink", "[]"],
    ["--root", root, "call", "setPhoneLink", "[true]"], ["--root", root, "call", "startPhonePairing", "[]"],
  ]);
  assert.equal(releaseLinkPort(() => ({ enabled: true, listening: false, port: 43210 })), null);
  assert.equal(releaseLinkPort(() => null, { enabled: false }), null);
  assert.throws(() => releaseLinkPort(() => ({ enabled: true, listening: true, port: 0 })), /could not enable/);
  assert.throws(() => releaseLinkPort(() => ({ enabled: true, locked: true, listening: false })), /usable phone access/);
  assert.throws(() => openReleasePairing(() => null), /could not open pairing/);
  assert.equal(engineBinDir(root, "rust", "2.3.2"), `${root}/data/botkins-harness/default/bin/2.3.2`);
});

test("the expected binary identity and loaded loopback guard are both needed", () => {
  const bind = "/private/tmp/bk-ab-fake/loopback.dylib";
  const version = { status: 0, stdout: "botkins-host 0.1.0\n", stderr: `dyld: loaded ${bind}` };
  assert.equal(releaseVersion(version, bind), "0.1.0");
  assert.throws(() => releaseVersion({ ...version, stdout: "botkinsd 0.1.0\n" }, bind), /did not identify itself/);
  assert.throws(() => releaseVersion({ ...version, stderr: "" }, bind), /loopback binding guard/);
});

test("a workspace without assembled Link controls or a full feature inventory cannot qualify", () => {
  assert.equal(inspectRelease(replies({ status: null }), root), null);
  assert.throws(() => inspectRelease(replies({ methods: { methods: ["send"], missing: [] } }), root), /no assembled Link controls/);
  assert.throws(() => inspectRelease(replies({ status: { ...status, dataDir: "/other/data" } }), root), /disposable workspace/);
  assert.equal(inspectRelease(replies({ status: { ...status, harness: false } }), root), null);
  assert.throws(() => inspectRelease(replies({ status: { dataDir: status.dataDir } }), root), /harness connection/);
  for (const missing of [null, {}, { methods: methods.methods }, { methods: [], missing: [] }]) {
    assert.throws(() => inspectRelease(replies({ methods: missing }), root), /methods and missing-features inventory/);
  }
  assert.throws(() => inspectRelease(replies({ methods: { ...methods, missing: ["channels"] } }), root), /missing features: channels/);
});

test("only the six package operations of the retired Pi harness may be absent", () => {
  const js = jsMethods(["send", "piPackages.list", "startPhonePairing"]);
  const rust = inspectRelease(replies(), root);
  assert.doesNotThrow(() => requireMethodParity(js, [...rust, "rustOnly"]));
  const old = ["piPackages.browse", "piPackages.install", "piPackages.list", "piPackages.preview", "piPackages.remove", "piPackages.setEnabled"];
  assert.deepEqual(methodCoverage(["send", ...old], ["send"]), { dropped: old, missing: [] });
  assert.doesNotThrow(() => requireMethodParity(["send", ...old], ["send"]));
  assert.throws(() => requireMethodParity(js, ["send"]), /handlers: startPhonePairing\./);
  assert.throws(() => requireMethodParity([...js, "piPackages.other", "snapshot"], rust), /piPackages\.other, snapshot/);
  for (const malformed of [undefined, [], ["send", "send"], ["send", null]]) {
    assert.throws(() => jsMethods(malformed), /handlers inventory/);
  }
});

test("role flags match the supervisor and keep incomplete runs out of a comparison", () => {
  const base = `${binary} --root ${root} role workspace --key-source file`;
  for (const flags of ["", " --trial", " --link-port 1", " --trial --link-port 0", " --trial --link-port 65535"]) {
    assert.equal(hostRole(base + flags, binary, root), "workspace");
    assert.equal(hostRole(base + flags, binary, root, true), undefined);
    assert.equal(hostRole(base + " --incomplete" + flags, binary, root, true), "workspace");
    assert.equal(hostRole(base + " --incomplete" + flags, binary, root), undefined);
  }
  for (const flags of [" --trial --incomplete", " --trial --trial", " --live", " --link-port", " --link-port -1",
    " --link-port 65536", " --link-port 1 --trial", " --link-port 40 --extra", "x"]) {
    assert.equal(hostRole(base + flags, binary, root), undefined);
  }
  assert.equal(hostRole(base, binary, root + "-other"), undefined);
});

test("Link must own the loopback listener and the pinned Next executable must descend from the measured harness", () => {
  const items = [[20, 1], [21, 20], [22, 20], [23, 20], [24, 23], [25, 24]];
  const sample = { complete: true, processes: items.map(([pid, parent]) => ({
    pid, parent, birth: String(pid), engineExecutable: pid === 25,
  })) };
  const commands = ["workspace", "link", "harness"].map((role, i) => ` ${i + 21} ${binary} --root ${root} role ${role} --key-source file`);
  const roles = releaseRoles(commands.join("\n"), sample, 20, binary, root);
  assert.deepEqual(releaseRoles(commands.map(line => line + " --trial --link-port 23984").join("\n"), sample, 20, binary, root), roles);
  assert.deepEqual(roles, { workspace: 21, link: 22, harness: 23 });
  assert.throws(() => releaseRoles(commands.filter(line => !line.includes("role link")).join("\n"), sample, 20, binary, root), /missing measured role processes: link/);
  const incomplete = commands.map(line => line.includes("role workspace") ? `${line} --incomplete` : line);
  assert.throws(() => releaseRoles(incomplete.join("\n"), sample, 20, binary, root), /missing measured role processes: workspace/);
  const port = 43210, listener = `p22\nn127.0.0.1:${port}\n`;
  assert.equal(confirmsLinkListener(listener, port, roles.link), true);
  assert.equal(confirmsLinkListener(listener.replace("p22", "p21"), port, roles.link), false);
  assert.equal(confirmsLinkListener(`${listener}p21\nn*:${port}\n`, port, roles.link), false);
  const births = releaseRoleBirths(sample, 20, roles);
  assert.deepEqual(births, ["21", "22", "23"]);
  assert.equal(hasHarnessEngine(sample, roles.harness), true);
  const misplaced = structuredClone(sample);
  misplaced.processes[2].parent = 1;
  misplaced.processes[4].parent = 21;
  assert.throws(() => releaseRoles(commands.join("\n"), misplaced, 20, binary, root), /missing measured role processes: link/);
  assert.equal(releaseRoleBirths(misplaced, 20, roles), null);
  assert.equal(hasHarnessEngine(misplaced, roles.harness), false);
  sample.processes[3].birth = "300";
  assert.notDeepEqual(releaseRoleBirths(sample, 20, roles), births);
});
