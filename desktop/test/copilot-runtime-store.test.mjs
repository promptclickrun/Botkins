import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "tar";
import { CopilotSdkStore } from "../desktop/providers/copilot/sdk-store.mjs";
import { discoverSystemCli, runtimeCandidates } from "../desktop/providers/copilot/cli-runtime.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { fetchLatestVersion, ProviderCliUpdates } from "../desktop/providers/cli-updates.mjs";
import { Workspace } from "../desktop/workspace.mjs";

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "copilot-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("PATH probes are read-only, reject project shims and ignore unrelated or incompatible binaries", async t => {
  const dir = await directory(t);
  const file = join(dir, "copilot");
  await writeFile(file, "fixture");
  const discover = (output, candidate = file) => discoverSystemCli({
    locate: async () => candidate,
    probe: async (_, args, { env }) => {
      assert.deepEqual(args, ["--version", "--no-auto-update"]);
      assert.deepEqual(Object.keys(env).filter(k => k !== "SystemRoot"), ["PATH"]);
      return { code: 0, stdout: output };
    },
  });
  assert.equal(await discover("Other CLI 1.2.3"), null);
  assert.equal(await discover("GitHub Copilot CLI 1.2.3", "./copilot"), null);
  assert.equal(await discover("GitHub Copilot CLI 1.2.3", join(dir, "node_modules", ".bin", "copilot")), null);
  const preview = await discover("GitHub Copilot CLI 1.4.0-3.\nRun 'copilot update' to check for updates.");
  assert.equal(preview.version, "1.4.0-3");
  const managed = { source: "managed", path: file, version: "1.3.0" };
  const future = await discover("GitHub Copilot CLI 2.0.0");
  assert.deepEqual(runtimeCandidates("1.2.0", "stable", managed, preview, future).map(r => r.source), ["managed", "bundled"]);
  assert.deepEqual(runtimeCandidates("1.2.0", "prerelease", managed, preview).map(r => r.source), ["system", "managed", "bundled"]);
  assert.equal(await readFile(file, "utf8"), "fixture");
});

test("the SDK cannot silently reuse a rejected CLI override for its in-process fallback", async t => {
  const original = process.env.COPILOT_CLI_PATH;
  t.after(() => {
    if (original === undefined) delete process.env.COPILOT_CLI_PATH;
    else process.env.COPILOT_CLI_PATH = original;
  });
  const baseDirectory = await directory(t);
  process.env.COPILOT_CLI_PATH = join(baseDirectory, "unusable");
  const provider = new CopilotProvider({ baseDirectory, sdk: fakeSdk([], "1.0.0", new Map()), platform: "linux" });
  provider.inProcess = () => true;
  const client = await provider.client();
  assert.equal(client.options.runtime.env.COPILOT_CLI_PATH, undefined);
  assert.equal(process.env.COPILOT_CLI_PATH, join(baseDirectory, "unusable"));
  await provider.stop();
});

function packageRegistry(dir) {
  let archive;
  return async url => {
    if (url instanceof URL) return new Response(archive);
    const [name, version] = url.replace("https://registry.npmjs.org/", "").split(/\/(?=[^/]+$)/);
    assert.match(name, /^@github\/copilot-(linux(musl)?|darwin|win32)-(arm64|x64)$/);
    const bin = process.platform === "win32" ? "copilot.exe" : "copilot";
    const pkg = join(dir, "package");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name, version, bin: { [name.split("/")[1]]: bin } }));
    await writeFile(join(pkg, bin), "test fixture", { mode: 0o755 });
    await create({ cwd: dir, gzip: true, file: join(dir, "test.tgz") }, ["package"]);
    archive = await readFile(join(dir, "test.tgz"));
    const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
    return Response.json({ name, version, dist: { tarball: "https://registry.npmjs.org/test.tgz", integrity } });
  };
}

test("the managed CLI is a verified native package, and SDK, CLI and opt-in share one atomic selection", async t => {
  const dir = await directory(t);
  const store = new CopilotSdkStore(dir, { fetchImpl: packageRegistry(dir) });
  const runtime = "1.90.0-2";
  await assert.rejects(store.installRuntime(runtime, "stable"), /version|channel/);
  await assert.rejects(store.installRuntime("../outside", "prerelease"), /version/);
  await mkdir(join(store.runtimeRoot, runtime, "partial"), { recursive: true });
  const installed = await store.installRuntime(runtime, "prerelease");
  assert.equal(await readFile(installed.path, "utf8"), "test fixture");
  await assert.rejects(readFile(store.pointer), { code: "ENOENT" });
  await store.activate(null, { runtime, channel: "prerelease" });
  const restarted = new CopilotSdkStore(dir);
  assert.equal(await restarted.current(), null);
  assert.equal(restarted.channel, "prerelease");
  assert.deepEqual(await restarted.managed(), installed);
  const saved = await readFile(store.pointer, "utf8");
  store.fetch = async () => { throw new Error("offline"); };
  await assert.rejects(store.installRuntime("1.91.0", "stable"), /offline/);
  await assert.rejects(store.activate("3.0.0", { channel: "stable", runtime: null }));
  assert.equal(await readFile(store.pointer, "utf8"), saved);
  assert.deepEqual((await readdir(store.runtimeRoot)).filter(name => name.startsWith(".")), []);
  await writeFile(store.pointer, JSON.stringify({ channel: "unknown", runtime: "../../outside" }));
  const invalid = new CopilotSdkStore(dir);
  await invalid.current();
  assert.equal(invalid.channel, "stable");
  assert.equal(await invalid.managed(), null);
});

function fakeSdk(log, bundledVersion, versions) {
  return {
    RuntimeConnection: { forSpawnedStdio: options => options, forInProcess: () => assert.fail("expected child process") },
    CopilotClient: class {
      constructor(options) {
        this.options = options;
        this.version = options.runtime.path ? versions.get(options.runtime.path) : bundledVersion;
        log.push(this);
      }
      async start() { if (!this.version) throw new Error("incompatible protocol"); }
      async ping() {}
      async getStatus() { return { version: this.version }; }
      async getAuthStatus() { return { isAuthenticated: true, login: "fixture" }; }
      async listModels() { return [{ id: "fixture" }]; }
      async stop() { this.stopped = true; }
    },
  };
}

test("system discovery uses the same spawned path for account, models and first-use relay; rejects mismatches", async t => {
  for (const [version, actual, expected] of [["1.90.0", "1.90.0", "system"], ["1.90.0-1", "1.90.0-1", "bundled"], ["1.90.0", "1.89.0", "bundled"], ["1.90.0", null, "bundled"], ["1.0.0", "1.0.0", "bundled"]]) {
    const baseDirectory = join(await directory(t), "copilot");
    const path = join(baseDirectory, "system", "copilot");
    const log = [];
    const provider = new CopilotProvider({ baseDirectory, platform: "darwin", github: () => ({ useLoggedInUser: false }) });
    provider.sdkStore.system = async () => ({ version, path, source: "system" });
    provider.sdk = fakeSdk(log, "1.1.0", new Map([[path, actual]]));
    provider.sdkRuntimeVersion = "1.1.0";
    const relay = await provider.startRelay({});
    const client = await provider.client();
    assert.equal((await provider.cliInfo().runtime()).source, expected);
    assert.equal((await provider.status()).version, expected === "system" ? actual : "1.1.0");
    assert.equal((await provider.models())[0].id, "fixture");
    for (const instance of [client, relay]) {
      assert.equal(instance.options.runtime.path, expected === "system" ? path : undefined);
      assert.deepEqual(instance.options.github, { useLoggedInUser: false });
    }
    assert.equal(log.filter(c => !c.stopped).length, 2);
    await relay.stop();
    await provider.stop();
  }
});

test("only a compatible prerelease can outrank stable on the same release base", async () => {
  const channel = { kind: "npm", package: "@github/copilot", major: 1 };
  for (const [preview, expected] of [
    ["1.7.10-rc.2", "1.7.10-rc.2"], ["1.7.11-1", "1.7.11-1"], ["1.7.9-99", "1.7.10"],
    ["1.6.99-5", "1.7.10"], ["2.0.0-5", "1.7.10"], ["1.8.0", "1.7.10"], ["1.8.0-01", "1.7.10"],
  ]) {
    const fetchImpl = async () => Response.json({ latest: "1.7.10", prerelease: preview, nightly: "1.9.0-1" });
    assert.equal(await fetchLatestVersion({ ...channel, track: "prerelease" }, { fetchImpl }), expected);
    assert.equal(await fetchLatestVersion({ ...channel, track: "stable" }, { fetchImpl }), "1.7.10");
  }
  const managed = { source: "managed", version: "1.7.10-5", path: "/managed" };
  const system = { source: "system", version: "1.7.10", path: "/system" };
  assert.equal(runtimeCandidates("1.7.10", "prerelease", managed, system)[0], managed);
  assert.equal(runtimeCandidates("1.7.10", "stable", managed, system)[0], system);
  assert.equal(runtimeCandidates("1.7.11", "prerelease", managed, system)[0].source, "bundled");
  assert.equal(runtimeCandidates("1.7.10", "prerelease", managed, { ...system, version: "1.7.10-11" })[0].source, "system");
});

const stableVersion = "1.0.129";
const previewVersion = "1.0.129-5";

async function runtimeHost(t, baseDirectory, { preview = previewVersion, system = null, reported = previewVersion } = {}) {
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  const log = [];
  provider.sdk = fakeSdk(log, stableVersion, { get: () => reported });
  provider.sdk.CopilotClient.prototype.listModels = async function () {
    return this.version === previewVersion ? [{ id: "standard" }, { id: "preview-only" }] : [{ id: "standard" }];
  };
  provider.sdkRuntimeVersion = stableVersion;
  provider.sdkStore.system = async () => system;
  provider.sdkStore.fetch = packageRegistry(baseDirectory);
  provider.sdkStore.install = () => assert.fail("unexpected SDK download");
  const sdk = await provider.cliInfo().version();
  const providers = new Providers([provider]);
  const updates = new ProviderCliUpdates({ providers, dataDir: baseDirectory, fetchImpl: async url =>
    Response.json(url.includes("@github") ? { latest: stableVersion, prerelease: preview } : { latest: sdk }),
    afterUpdate: id => providers.models({ provider: id, refresh: true }),
  });
  t.after(() => { updates.stop(); return provider.stop(); });
  return { provider, updates, log, sdk, catalog: async () => (await providers.models()).map(m => m.id) };
}

test("a saved prerelease choice repairs a bundled stable selection, survives restart and restores stable models", async t => {
  const dir = await directory(t);
  const store = new CopilotSdkStore(dir);
  await store.activate(null, { channel: "prerelease", runtime: null });
  // An earlier host cached stable as the winner for this channel.
  await writeFile(join(dir, "provider-cli-updates.json"), JSON.stringify({
    "npm:https://registry.npmjs.org:@github/copilot@1:prerelease": { latestVersion: stableVersion, checkedAt: Date.now() },
  }));
  const first = await runtimeHost(t, dir);
  assert.deepEqual(await first.catalog(), ["standard"]);
  const check = await first.updates.checkOne("copilot");
  assert.equal(check.sdkUpdateAvailable, false);
  assert.equal(check.runtime.latestVersion, previewVersion);
  assert.equal(check.runtime.updateAvailable, true);
  assert.equal(check.updateAvailable, true);
  const result = await first.updates.update("copilot", { wait: true });
  assert.equal(result.runtime.installedVersion, previewVersion);
  assert.equal(result.runtime.source, "managed");
  assert.equal(result.version, first.sdk);
  assert.equal(result.modelsRefreshed, true);
  assert.deepEqual(await first.catalog(), ["standard", "preview-only"]);
  assert.equal(first.updates.snapshot("copilot").updateAvailable, false);
  assert.equal((await first.provider.auth()).login, "fixture");
  await first.provider.stop();

  const second = await runtimeHost(t, dir);
  assert.deepEqual(await second.catalog(), ["standard", "preview-only"]);
  const restarted = await second.updates.checkOne("copilot");
  assert.equal(restarted.runtime.channel, "prerelease");
  assert.equal(restarted.runtime.source, "managed");
  assert.equal(restarted.updateAvailable, false);
  second.updates.fetchImpl = async () => new Response(null, { status: 503 });
  second.provider.sdkStore.fetch = () => assert.fail("stable is in the SDK");
  const stable = await second.updates.update("copilot", { wait: true, channel: "stable" });
  assert.equal(stable.runtime.installedVersion, stableVersion);
  assert.equal(stable.runtime.source, "bundled");
  assert.equal(stable.runtime.updateAvailable, false);
  assert.equal(stable.version, first.sdk);
  assert.equal((await second.provider.auth()).login, "fixture");
  assert.deepEqual(await second.catalog(), ["standard"]);
  await store.current();
  assert.equal(store.channel, "stable");
  assert.equal(store.runtime, null);
});

test("the first provider status explains a missing saved preview even when the cold check predicted the bundled CLI", async t => {
  const dir = await directory(t);
  await new CopilotSdkStore(dir).activate(null, { channel: "prerelease", runtime: previewVersion });
  const { updates, log } = await runtimeHost(t, dir);
  const workspace = new Workspace(dir, updates.providers, () => {}, { cliUpdates: updates });
  t.after(() => workspace.close());

  const [cold] = await updates.checkAll();
  assert.equal(log.length, 0, "the passive update check did not start Copilot");
  assert.equal(cold.runtime.source, "bundled");
  assert.equal(cold.runtime.installedVersion, stableVersion);
  assert.equal(cold.runtime.latestVersion, previewVersion);

  const [first] = await workspace.providerStatuses(false);
  const { runtime } = first.cliUpdate;
  assert.match(runtime.fallbackReason, /missing or incompatible/i);
  assert.equal(runtime.updateAvailable, true);
  assert.equal(updates.summary()[0].runtime.fallbackReason, runtime.fallbackReason);

  await workspace.updateProviderCli("copilot", { wait: true });
  const [repaired] = await workspace.providerStatuses(false);
  assert.equal(repaired.cliUpdate.runtime.source, "managed");
  assert.equal(repaired.cliUpdate.runtime.installedVersion, previewVersion);
  assert.equal(repaired.cliUpdate.runtime.fallbackReason, undefined);
  assert.deepEqual(updates.summary(), []);
});

test("a same-base system preview is opt-in and a failed startup reports the actual fallback", async t => {
  const dir = await directory(t);
  const system = { source: "system", version: previewVersion, path: join(dir, "copilot") };
  const host = await runtimeHost(t, dir, { system });
  assert.deepEqual(await host.catalog(), ["standard"]);
  assert.equal((await host.updates.plan("copilot", { channel: "prerelease" })).runtime.updateAvailable, true);
  host.provider.sdkStore.fetch = () => assert.fail("the matching system CLI is already installed");
  const switched = await host.updates.update("copilot", { wait: true, channel: "prerelease" });
  assert.equal(switched.runtime.source, "system");
  assert.equal(switched.runtime.installedVersion, previewVersion);
  assert.deepEqual(await host.catalog(), ["standard", "preview-only"]);
  await host.provider.stop();
  const preview = await runtimeHost(t, dir, { system });
  assert.deepEqual(await preview.catalog(), ["standard", "preview-only"]);
  assert.equal((await preview.updates.checkOne("copilot")).runtime.source, "system");
  await preview.provider.stop();
  const broken = await runtimeHost(t, dir, { system, reported: stableVersion });
  await broken.updates.checkOne("copilot");
  assert.deepEqual(await broken.catalog(), ["standard"]);
  const { runtime } = broken.updates.snapshot("copilot");
  assert.equal(runtime.source, "bundled");
  assert.equal(runtime.installedVersion, stableVersion);
  assert.match(runtime.fallbackReason, /start|verify/i);
  assert.equal(runtime.updateAvailable, true);
  const restored = await broken.updates.update("copilot", { wait: true, channel: "stable" });
  assert.equal(restored.runtime.fallbackReason, undefined);
  assert.equal(restored.runtime.source, "bundled");
});

test("stable switchback reuses a compatible system CLI even without registry access", async t => {
  const dir = await directory(t);
  const system = { source: "system", version: stableVersion, path: join(dir, "copilot") };
  const store = new CopilotSdkStore(dir, { fetchImpl: packageRegistry(dir) });
  const managed = await store.installRuntime(previewVersion, "prerelease");
  await store.activate(null, { channel: "prerelease", runtime: previewVersion });
  const { provider, updates } = await runtimeHost(t, dir, { system });
  provider.sdkRuntimeVersion = "1.0.128";
  provider.sdk = fakeSdk([], "1.0.128", new Map([[managed.path, previewVersion], [system.path, stableVersion]]));
  assert.equal((await provider.status()).version, previewVersion);
  updates.fetchImpl = async () => new Response(null, { status: 503 });
  const plan = await updates.plan("copilot", { channel: "stable" });
  assert.equal(plan.canUpdate, true);
  assert.equal(plan.runtime.latestVersion, stableVersion);
  const switched = await updates.update("copilot", { wait: true, channel: "stable" });
  assert.equal(switched.runtime.source, "system");
  assert.equal(switched.runtime.installedVersion, stableVersion);
  assert.equal(switched.runtime.channel, "stable");
});

test("a refreshed registry with no compatible tags cannot install a cached preview", async t => {
  const dir = await directory(t);
  const { provider, updates, sdk } = await runtimeHost(t, dir);
  const client = await provider.client();
  assert.equal((await updates.plan("copilot", { channel: "prerelease" })).runtime.latestVersion, previewVersion);
  updates.fetchImpl = async url => Response.json(url.includes("@github") ? { prerelease: "2.0.0-1" } : { latest: sdk });
  const plan = await updates.plan("copilot", { channel: "prerelease" });
  assert.equal(plan.runtime.updateAvailable, false);
  provider.sdkStore.fetch = () => assert.fail("retired preview");
  const result = await updates.update("copilot", { wait: true, channel: "prerelease" });
  assert.equal(result.runtime.channel, "prerelease");
  assert.match(result.runtime.fallbackReason, /prerelease/i);
  assert.equal(await provider.client(), client);
});

test("a failed first preview download remembers the opt-in and retries after restart without a channel", async t => {
  const dir = await directory(t);
  const { provider, updates } = await runtimeHost(t, dir);
  const client = await provider.client();
  assert.equal((await updates.checkOne("copilot")).runtime.channel, "stable");
  provider.sdkStore.fetch = async () => new Response(null, { status: 503 });
  await assert.rejects(updates.update("copilot", { channel: "prerelease", wait: true }), /503/);
  const failure = updates.snapshot("copilot");
  assert.equal(failure.state, "error");
  assert.equal(failure.runtime.channel, "prerelease");
  assert.equal(failure.runtime.latestVersion, previewVersion);
  assert.equal(failure.runtime.updateAvailable, true);
  assert.equal(failure.updateAvailable, true);
  assert.equal(failure.runtime.source, "bundled");
  assert.equal(failure.runtime.installedVersion, stableVersion);
  assert.match(failure.runtime.fallbackReason, /prerelease/i);
  assert.equal((await updates.checkOne("copilot")).runtime.fallbackReason, failure.runtime.fallbackReason);
  assert.equal(await provider.client(), client);
  await provider.stop();
  const restarted = await runtimeHost(t, dir);
  assert.deepEqual(await restarted.catalog(), ["standard"]);
  const retry = await restarted.updates.update("copilot", { wait: true });
  assert.equal(retry.runtime.channel, "prerelease");
  assert.equal(retry.runtime.installedVersion, previewVersion);
  assert.equal(retry.runtime.updateAvailable, false);
  assert.equal(retry.runtime.fallbackReason, undefined);
  assert.deepEqual(await restarted.catalog(), ["standard", "preview-only"]);
});

test("a preview that cannot start leaves the managed stable runtime selected on the new channel", async t => {
  const dir = await directory(t);
  const store = new CopilotSdkStore(dir, { fetchImpl: packageRegistry(dir) });
  const stable = await store.installRuntime(stableVersion, "stable");
  await store.activate(null, { runtime: stableVersion, channel: "stable" });
  const { provider, updates } = await runtimeHost(t, dir);
  provider.sdk = fakeSdk([], stableVersion, new Map([[stable.path, stableVersion]]));
  const original = await provider.client();
  await assert.rejects(updates.update("copilot", { channel: "prerelease", wait: true }), /incompatible protocol/);
  const { runtime } = updates.snapshot("copilot");
  assert.equal(runtime.source, "managed");
  assert.equal(runtime.installedVersion, stableVersion);
  assert.equal(runtime.updateAvailable, true);
  assert.equal(await provider.client(), original);
  await store.current();
  assert.equal(store.channel, "prerelease");
  assert.deepEqual(await store.managed(), stable);
});

test("a mismatched preview saves only the requested channel, never the rejected runtime", async t => {
  for (const reported of [stableVersion, `${previewVersion}-other`]) {
    const dir = await directory(t);
    const { provider, updates, catalog } = await runtimeHost(t, dir, { reported });
    const client = await provider.client();
    await assert.rejects(updates.update("copilot", { channel: "prerelease", wait: true }), /does not match/);
    assert.equal(await provider.client(), client);
    assert.deepEqual(await catalog(), ["standard"]);
    assert.equal(updates.snapshot("copilot").runtime.source, "bundled");
    assert.match(updates.snapshot("copilot").runtime.fallbackReason, /prerelease/i);
    assert.equal(updates.snapshot("copilot").runtime.channel, "prerelease");
    assert.equal(updates.snapshot("copilot").runtime.updateAvailable, true);
    const store = new CopilotSdkStore(dir);
    await store.current();
    assert.equal(store.channel, "prerelease");
    assert.equal(store.runtime, null);
  }
});

test("combined updates verify the new pair before committing, preserve the old pair on failure, and refresh models", async t => {
  const baseDirectory = join(await directory(t), "copilot");
  const path = join(baseDirectory, "managed", "copilot");
  const log = [], commits = [], versions = new Map();
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  provider.sdk = fakeSdk(log, "1.1.0", versions);
  provider.sdkRuntimeVersion = "1.1.0";
  provider.sdkStore.system = async () => null;
  provider.sdkStore.install = async version => ({ version, sdk: fakeSdk(log, "1.2.0", versions), runtimeVersion: "1.2.0" });
  provider.sdkStore.installRuntime = async version => ({ version, path, source: "managed" });
  provider.sdkStore.activate = async (...args) => commits.push(args);
  const registry = new Providers([provider]);
  let latest = "1.3.0";
  const updates = new ProviderCliUpdates({ providers: registry, fetchImpl: async url => Response.json(url.includes("@github")
    ? { latest, prerelease: "1.4.0-2", unstable: "1.5.0-3" } : { latest: "2.99.0" }),
    afterUpdate: id => registry.models({ provider: id, refresh: true }),
  });
  const previous = await provider.client();
  const plan = await updates.plan(provider.id, { channel: "prerelease" });
  assert.equal(plan.sdkUpdateAvailable, true);
  assert.equal(plan.runtime.latestVersion, "1.4.0-2");
  assert.equal((await updates.checkOne(provider.id)).runtime.latestVersion, "1.3.0");
  assert.equal(commits.length, 0);
  versions.set(path, "1.3.0");
  const update = () => updates.update(provider.id, { wait: true, channel: "prerelease" });
  await assert.rejects(update(), /runtime|CLI/);
  assert.equal(await provider.client(), previous);
  assert.equal(log.at(-1).stopped, true);
  assert.deepEqual(commits, [[null, { channel: "prerelease", runtime: null }]], "only the old pair can be saved on failure");
  versions.set(path, "1.4.0-2");
  const result = await updates.update(provider.id, { wait: true });
  assert.deepEqual(commits[1], ["2.99.0", { channel: "prerelease", runtime: "1.4.0-2" }]);
  assert.equal(previous.stopped, true);
  assert.equal(result.version, "2.99.0");
  assert.equal(result.runtime.installedVersion, "1.4.0-2");
  assert.equal(result.modelCount, 1);
  assert.equal(updates.snapshot(provider.id).updateAvailable, false);
  const relay = await provider.startRelay({});
  assert.equal(relay.options.runtime.path, path);
  await relay.stop();
  const blocked = await updates.plan(provider.id, { channel: "stable" });
  assert.equal(blocked.canUpdate, false);
  assert.match(blocked.reason, /older|compatible stable/i);
  await assert.rejects(updates.update(provider.id, { wait: true, channel: "stable" }), /older|compatible stable/i);
  assert.equal(commits.length, 2);
  assert.equal((await provider.status()).version, "1.4.0-2");
  latest = "1.4.0";
  versions.set(path, latest);
  await updates.plan(provider.id, { channel: "stable" });
  const stable = await updates.update(provider.id, { wait: true, channel: "stable" });
  assert.equal(stable.runtime.installedVersion, latest);
  assert.equal(stable.runtime.channel, "stable");
  await provider.stop();
});

test("an unavailable, malformed, older or incompatible preview saves the preference and explains the stable fallback", async t => {
  for (const preview of [null, "bad", "1.0.128-9", "2.0.0-1"]) {
    const dir = await directory(t);
    const { provider, updates, log } = await runtimeHost(t, dir, { preview });
    const previous = await provider.client();
    const result = await updates.update(provider.id, { wait: true, channel: "prerelease" });
    assert.equal(result.runtime.installedVersion, stableVersion);
    assert.equal(result.runtime.channel, "prerelease");
    assert.equal(result.runtime.updateAvailable, false);
    assert.match(result.runtime.fallbackReason, /prerelease/i);
    assert.equal((await updates.checkOne("copilot")).runtime.fallbackReason, result.runtime.fallbackReason);
    assert.equal(updates.snapshot("copilot").runtime.fallbackReason, result.runtime.fallbackReason);
    assert.equal(await provider.client(), previous);
    assert.equal(log.length, 1);
    const saved = new CopilotSdkStore(dir);
    await saved.current();
    assert.equal(saved.channel, "prerelease");
  }
});

test("failed activation unblocks a joining chat on the old client while the candidate stops", async t => {
  const baseDirectory = await directory(t);
  const log = [], path = join(baseDirectory, "candidate");
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  provider.sdk = fakeSdk(log, "1.1.0", new Map([[path, "1.2.0"]]));
  provider.sdkRuntimeVersion = "1.1.0";
  provider.sdkStore.system = async () => null;
  provider.sdkStore.installRuntime = async version => ({ version, path, source: "managed" });
  const previous = await provider.client();
  const writing = Promise.withResolvers(), activation = Promise.withResolvers();
  provider.sdkStore.activate = () => { writing.resolve(); return activation.promise; };
  const pending = provider.cliInfo().install.update(null, async () => {}, { channel: "stable", version: "1.2.0" });
  await writing.promise;
  const joining = provider.client();
  let switching;
  log.at(-1).stop = async () => { switching = provider.switching; };
  activation.reject(new Error("disk full"));
  await assert.rejects(pending, /disk full/);
  assert.equal(switching, null);
  assert.equal(await joining, previous);
  assert.equal(previous.stopped, undefined);
  await provider.stop();
});

test("an SDK-only update keeps a newer system CLI and refuses account drift before activation", async t => {
  const baseDirectory = await directory(t);
  const path = join(baseDirectory, "copilot");
  const log = [], versions = new Map([[path, "1.9.0"]]);
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  provider.sdk = fakeSdk(log, "1.1.0", versions);
  provider.sdkRuntimeVersion = "1.1.0";
  provider.sdkStore.system = async () => ({ version: "1.9.0", source: "system", path });
  const previous = await provider.client();
  const upgraded = fakeSdk(log, "1.2.0", versions);
  let login = "different";
  upgraded.CopilotClient.prototype.getAuthStatus = async () => ({ login, isAuthenticated: true });
  provider.sdkStore.install = async version => ({ version, sdk: upgraded, runtimeVersion: "1.2.0" });
  provider.sdkStore.installRuntime = () => assert.fail("unexpected CLI install");
  const commits = [];
  provider.sdkStore.activate = async (...args) => commits.push(args);
  const updates = new ProviderCliUpdates({ providers: new Providers([provider]), fetchImpl: async url =>
    url.includes("@github") ? new Response(null, { status: 503 }) : Response.json({ latest: "2.99.0" }) });
  const update = () => updates.update(provider.id, { wait: true });
  await assert.rejects(update(), /signed-in account/);
  assert.deepEqual(commits, []);
  assert.equal(await provider.client(), previous);
  assert.equal(log.at(-1).stopped, true);
  login = "fixture";
  const result = await update();
  assert.equal(result.version, "2.99.0");
  assert.equal(result.runtime.source, "system");
  assert.equal(log.at(-1).options.runtime.path, path);
  assert.deepEqual(commits, [["2.99.0", { channel: "stable", runtime: null }]]);
  await provider.stop();
});

test("a newer bundled CLI in an SDK update satisfies an older registry target without a downgrade", async t => {
  const baseDirectory = await directory(t);
  const log = [];
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  provider.sdk = fakeSdk(log, "1.1.0");
  provider.sdkRuntimeVersion = "1.1.0";
  provider.sdkStore.system = async () => null;
  provider.sdkStore.install = async version => ({ version, sdk: fakeSdk(log, "1.3.0"), runtimeVersion: "1.3.0" });
  provider.sdkStore.installRuntime = () => assert.fail("unnecessary runtime download");
  provider.sdkStore.activate = async (_version, selection) => assert.equal(selection.runtime, null);
  const updates = new ProviderCliUpdates({ providers: new Providers([provider]), fetchImpl: async url =>
    Response.json({ latest: url.includes("@github") ? "1.2.0" : "2.99.0" }) });
  t.after(() => provider.stop());
  const result = await updates.update(provider.id, { wait: true });
  assert.equal(result.version, "2.99.0");
  assert.equal(result.runtime.installedVersion, "1.3.0");
  assert.equal(result.runtime.updateAvailable, false);
});
