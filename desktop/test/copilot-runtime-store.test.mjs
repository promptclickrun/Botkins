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
import { ProviderCliUpdates } from "../desktop/providers/cli-updates.mjs";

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

test("the managed CLI is a verified native package, and SDK, CLI and opt-in share one atomic selection", async t => {
  const dir = await directory(t);
  let archive;
  const store = new CopilotSdkStore(dir, { fetchImpl: async url => {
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
  } });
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
  const updates = new ProviderCliUpdates({ providers: registry, fetchImpl: async url => Response.json(url.includes("@github")
    ? { latest: "1.3.0", prerelease: "1.4.0-2", unstable: "1.5.0-3" } : { latest: "2.99.0" }),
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
  assert.equal(commits.length, 0);
  versions.set(path, "1.4.0-2");
  const result = await update();
  assert.deepEqual(commits, [["2.99.0", { channel: "prerelease", runtime: "1.4.0-2" }]]);
  assert.equal(previous.stopped, true);
  assert.equal(result.version, "2.99.0");
  assert.equal(result.runtime.installedVersion, "1.4.0-2");
  assert.equal(result.modelCount, 1);
  assert.equal(updates.snapshot(provider.id).updateAvailable, false);
  const relay = await provider.startRelay({});
  assert.equal(relay.options.runtime.path, path);
  await relay.stop();
  versions.set(path, "1.3.0");
  const stable = await updates.update(provider.id, { wait: true, channel: "stable" });
  assert.equal(stable.runtime.installedVersion, "1.3.0");
  assert.equal(stable.runtime.channel, "stable");
  await provider.stop();
});

test("opting in when stable is newer saves only the channel without starting another bundled client", async t => {
  const baseDirectory = await directory(t);
  const log = [];
  const provider = new CopilotProvider({ baseDirectory, platform: "darwin" });
  provider.sdkStore.system = async () => null;
  provider.sdk = fakeSdk(log, "1.4.0", new Map());
  provider.sdkRuntimeVersion = "1.4.0";
  const previous = await provider.client();
  const sdk = await provider.cliInfo().version();
  const updates = new ProviderCliUpdates({ providers: new Providers([provider]), fetchImpl: async url =>
    Response.json(url.includes("@github") ? { latest: "1.4.0", prerelease: "1.4.0-3" } : { latest: sdk }) });
  const result = await updates.update(provider.id, { wait: true, channel: "prerelease" });
  assert.equal(result.runtime.installedVersion, "1.4.0");
  assert.equal(result.runtime.channel, "prerelease");
  assert.equal(await provider.client(), previous);
  assert.equal(log.length, 1);
  const saved = new CopilotSdkStore(baseDirectory);
  await saved.current();
  assert.equal(saved.channel, "prerelease");
  await provider.stop();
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
