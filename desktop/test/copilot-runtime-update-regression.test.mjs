import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import semver from "semver";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { ProviderCliUpdates } from "../desktop/providers/cli-updates.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const OLD_MODEL = "runtime-old-model";
const STABLE_MODEL = "runtime-stable-model";
const PRERELEASE_MODEL = "runtime-preview-model";
const BUNDLED_MODEL = "runtime-bundled-model";

async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

function spec(model, sessionId = "runtime-regression") {
  return {
    sessionId,
    established: false,
    hasReplies: false,
    folder: "/work",
    coding: false,
    model: { model, provider: "copilot" },
    approval: "ask",
    instructions: "Runtime regression",
    skills: { directories: [], disabled: [] },
    mcpServers: {},
    plugins: [],
    tools: [],
  };
}

function runtimeClient(runtime, models, { broken = false } = {}) {
  const log = fakeClient(
    async (sessionId, options, session) => ({ data: { content: `${runtime.source}:${runtime.version}:${session.config().model}:${options.prompt}` } }),
    {
      models,
      client: {
        ping: async (message) => {
          runtime.pings++;
          assert.equal(message, "botkins");
          if (broken === "ping") throw new Error("broken candidate runtime");
        },
        getStatus: async () => ({ version: runtime.version, protocolVersion: 3 }),
        getAuthStatus: async () => ({ isAuthenticated: true, login: "octo-test", authType: "user", host: "https://github.com" }),
      },
    },
  );
  const supported = new Set(models.map((model) => model.id));
  const create = log.sdk.createSession.bind(log.sdk);
  const resume = log.sdk.resumeSession.bind(log.sdk);
  log.sdk.createSession = async (config) => {
    if (config.model && !supported.has(config.model)) throw new Error(`runtime ${runtime.version} does not advertise ${config.model}`);
    return create(config);
  };
  log.sdk.resumeSession = async (id, config) => {
    if (config.model && !supported.has(config.model)) throw new Error(`runtime ${runtime.version} does not advertise ${config.model}`);
    return resume(id, config);
  };
  log.sdk.stop = async () => {
    runtime.stops++;
    log.log.stopped = true;
  };
  return log;
}

async function fixture(t, {
  managed = false,
  channel = "stable",
  candidateBroken = false,
  brokenManagedAtStart = false,
} = {}) {
  const root = tempDir(t);
  const baseDirectory = join(root, "copilot");
  const provider = new CopilotProvider({ baseDirectory, keepWarmMs: 60_000 });
  const sdkVersion = await provider.cliInfo().version();
  const bundledVersion = "1.0.0";
  provider.sdkRuntimeVersion = bundledVersion;
  const oldVersion = semver.inc(bundledVersion, "patch");
  const stableVersion = semver.inc(oldVersion, "patch");
  const prereleaseVersion = `${semver.inc(stableVersion, "minor")}-5`;
  const versions = { bundled: bundledVersion, old: oldVersion, stable: stableVersion, prerelease: prereleaseVersion };
  const events = [];
  const idleListeners = new Set();
  const state = {
    sdkInstalls: [],
    runtimeInstalls: [],
    activations: [],
    systemReads: 0,
    resets: 0,
    managed: managed ? {
      path: join(root, "managed", oldVersion),
      version: oldVersion,
      source: "managed",
      channel,
      pings: 0,
      stops: 0,
    } : null,
  };
  const system = managed ? null : {
    path: join(root, "system", "copilot"),
    version: oldVersion,
    source: "system",
    channel,
    pings: 0,
    stops: 0,
  };
  const bundledRuntime = {
    path: null,
    version: bundledVersion,
    source: "bundled",
    channel: "stable",
    pings: 0,
    stops: 0,
  };
  const clients = new Map();
  let candidate = null;

  const selectedRuntime = () => state.managed ?? system ?? bundledRuntime;
  const modelsFor = (runtime) => {
    if (runtime.source === "bundled") return [{ id: BUNDLED_MODEL, name: BUNDLED_MODEL }];
    if (runtime === candidate && runtime.version === prereleaseVersion) return [{ id: PRERELEASE_MODEL, name: PRERELEASE_MODEL }];
    if (runtime === candidate) return [{ id: STABLE_MODEL, name: STABLE_MODEL }];
    return [{ id: OLD_MODEL, name: OLD_MODEL }];
  };
  const clientFor = (runtime) => {
    const key = `${runtime.source}:${runtime.path ?? "bundled"}:${runtime.version}`;
    if (!clients.has(key)) {
      clients.set(key, runtimeClient(runtime, modelsFor(runtime), { broken: runtime === candidate && candidateBroken }));
    }
    return clients.get(key);
  };

  provider.sdkStore.channel = channel;
  provider.runtimeChannel = channel;
  provider.sdkStore.runtime = state.managed?.version ?? null;
  provider.sdkStore.system = async () => {
    state.systemReads++;
    return system ? { ...system } : null;
  };
  provider.sdkStore.managed = async () => state.managed ? { ...state.managed } : null;
  provider.sdkStore.current = async () => null;
  provider.sdkStore.install = async (version) => {
    state.sdkInstalls.push(version);
    throw new Error("the SDK must not be replaced by a runtime-only update");
  };
  provider.sdkStore.installRuntime = async (version, selectedChannel) => {
    state.runtimeInstalls.push({ version, channel: selectedChannel });
    candidate = {
      path: join(root, "managed", version),
      version,
      source: "managed",
      channel: selectedChannel,
      pings: 0,
      stops: 0,
    };
    return { path: candidate.path, version: candidate.version, source: "managed" };
  };
  provider.sdkStore.activate = async (managedSdk, options) => {
    state.activations.push({ managedSdk, ...options });
    assert.equal(managedSdk, null, "runtime-only activation keeps the SDK pointer unchanged");
    if (!candidate) {
      assert.equal(options.channel, "prerelease");
      assert.equal(options.runtime, provider.sdkStore.runtime, "only the channel changes before download");
      provider.sdkStore.channel = options.channel;
      return;
    }
    assert.equal(options.runtime, candidate.version);
    state.managed = { ...candidate, channel: options.channel };
    provider.sdkStore.runtime = options.runtime;
    provider.sdkStore.channel = options.channel;
  };
  provider.sdkStore.reset = async () => {
    state.resets++;
    state.managed = null;
    provider.sdkStore.runtime = null;
    provider.sdkStore.channel = "stable";
  };
  provider.startClient = async (_options, _sdk, runtime) => {
    const selected = runtime ? (runtime.source === "managed" && runtime.version === candidate?.version ? candidate : runtime) : selectedRuntime();
    events.push(["start", selected.source, selected.version]);
    if (brokenManagedAtStart && selected.source === "managed") throw new Error("selected managed runtime cannot start");
    return clientFor(selected).sdk;
  };

  const providers = new Providers([provider]);
  providers.configure({ enabled: () => true });
  const updates = new ProviderCliUpdates({
    providers,
    dataDir: join(root, "updates"),
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("@microsoft%2Fcopilot-sdk")) return Response.json({ latest: sdkVersion });
      if (target.includes("@github%2Fcopilot")) {
        return Response.json({
          latest: stableVersion,
          prerelease: prereleaseVersion,
          versions: { [oldVersion]: {}, [stableVersion]: {}, [prereleaseVersion]: {} },
        });
      }
      assert.fail("unexpected registry request: " + target);
    },
    isBusy: () => provider.isBusy(),
    onIdleSubscribe: (listener) => {
      idleListeners.add(listener);
      return () => idleListeners.delete(listener);
    },
    afterUpdate: (providerId) => providers.models({ refresh: true, provider: providerId }),
    idlePollMs: 5,
  });
  t.after(() => {
    updates.stop();
    return provider.stop();
  });

  return {
    provider,
    providers,
    updates,
    root,
    sdkVersion,
    versions,
    state,
    events,
    candidate: () => candidate,
    selectedRuntime,
    client: (runtime) => clientFor(runtime),
    system,
    bundledRuntime,
    idle: () => [...idleListeners].forEach((listener) => listener()),
  };
}

test("runtime-only stable update is discovered, waits through concurrent requests, and dispatches the new advertised model", async (t) => {
  const f = await fixture(t);
  const oldClient = f.client(f.system);
  assert.equal(await f.provider.client(), oldClient.sdk);

  const check = await f.updates.checkOne("copilot", { force: true });
  assert.equal(check.installedVersion, f.sdkVersion, "installed SDK remains visible in the legacy fields");
  assert.equal(check.latestVersion, f.sdkVersion);
  assert.equal(check.sdkUpdateAvailable, false);
  assert.equal(check.runtime.installedVersion, f.versions.old);
  assert.equal(check.runtime.latestVersion, f.versions.stable);
  assert.equal(check.runtime.source, "system", "an executable already on the system is discovered automatically");
  assert.equal(check.runtime.channel, "stable");
  assert.equal(check.runtime.updateAvailable, true);
  assert.equal(check.updateAvailable, true, "the aggregate update flag includes a runtime-only update");
  assert.equal(f.state.systemReads > 0, true);

  assert.deepEqual(f.updates.summary().map(({ id, runtime }) => [id, runtime.source, runtime.updateAvailable]), [
    ["copilot", "system", true],
  ]);
  const plan = await f.updates.plan("copilot");
  assert.equal(plan.runtime.installedVersion, f.versions.old);
  assert.equal(plan.runtime.latestVersion, f.versions.stable);
  assert.equal(plan.runtime.source, "system");
  assert.equal(plan.runtime.channel, "stable");
  assert.equal(plan.updateAvailable, true);

  const busySession = await f.provider.openSession(spec(OLD_MODEL, "busy-before-update"));
  const first = f.updates.update("copilot", { wait: true, channel: "stable" });
  const second = f.updates.update("copilot", { wait: true, channel: "stable" });
  await until(() => f.updates.snapshot("copilot")?.state === "waiting-for-idle", "update never waited for the active turn");
  assert.equal(f.state.runtimeInstalls.length, 0, "installer must not run while a conversation is active");
  assert.equal(f.state.activations.length, 0, "selection must not change while a conversation is active");
  assert.equal(f.system.stops, 0, "the running runtime must not be interrupted");

  await busySession.close();
  f.idle();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(secondResult, firstResult, "concurrent Update requests join the same job");
  assert.deepEqual(f.state.runtimeInstalls, [{ version: f.versions.stable, channel: "stable" }]);
  assert.equal(f.state.sdkInstalls.length, 0, "a runtime update never installs a replacement SDK");
  assert.equal(f.state.activations.length, 1, "concurrent requests perform one activation");
  assert.equal(await f.provider.cliInfo().version(), f.sdkVersion, "SDK package version is unchanged");
  assert.equal(firstResult.previousVersion, f.sdkVersion);
  assert.equal(firstResult.version, f.sdkVersion);
  assert.equal(firstResult.runtime.installedVersion, f.versions.stable);
  assert.equal(firstResult.runtime.latestVersion, f.versions.stable);
  assert.equal(firstResult.runtime.source, "managed");
  assert.equal(firstResult.runtime.channel, "stable");
  assert.equal(firstResult.runtime.updateAvailable, false);
  assert.equal(firstResult.modelsRefreshed, true);
  assert.equal(firstResult.modelCount, 1);
  assert.equal(f.system.stops, 1, "the old runtime stops only after the turn is idle");
  assert.equal((await f.provider.auth()).login, "octo-test", "the saved account survives the runtime switch");

  const catalog = await f.providers.models();
  assert.deepEqual(catalog.map((model) => model.id), [STABLE_MODEL]);
  const session = await f.provider.openSession(spec(STABLE_MODEL, "dispatch-after-update"));
  const reply = await session.send({ prompt: "use the selected runtime model" });
  await session.close();
  assert.equal(reply.text, `managed:${f.versions.stable}:${STABLE_MODEL}:use the selected runtime model`);
  assert.deepEqual(f.candidate() && f.client(f.candidate()).log.sent.map((entry) => [entry[0], entry[1]]), [
    ["dispatch-after-update", "use the selected runtime model"],
  ]);
  assert.equal(oldClient.log.sent.length, 0, "the old runtime must not receive the model it cannot execute");
  assert.deepEqual(f.client(f.candidate()).log.configs.get("dispatch-after-update").model, STABLE_MODEL);
});

test("runtime prereleases are opt-in and an omitted channel preserves the active prerelease choice", async (t) => {
  const explicit = await fixture(t);
  const stable = await explicit.updates.checkOne("copilot", { force: true });
  assert.equal(stable.runtime.channel, "stable");
  assert.equal(stable.runtime.latestVersion, explicit.versions.stable);
  const preview = await explicit.updates.plan("copilot", { channel: "prerelease" });
  assert.equal(preview.runtime.channel, "prerelease");
  assert.equal(preview.runtime.latestVersion, explicit.versions.prerelease);
  await explicit.updates.update("copilot", { wait: true, channel: "prerelease" });
  assert.deepEqual(explicit.state.runtimeInstalls, [{ version: explicit.versions.prerelease, channel: "prerelease" }]);

  const persisted = await fixture(t, { managed: true, channel: "prerelease" });
  const persistedCheck = await persisted.updates.checkOne("copilot", { force: true });
  assert.equal(persistedCheck.runtime.channel, "prerelease");
  assert.equal(persistedCheck.runtime.latestVersion, persisted.versions.prerelease);
  await persisted.updates.update("copilot", { wait: true });
  assert.deepEqual(persisted.state.runtimeInstalls, [{ version: persisted.versions.prerelease, channel: "prerelease" }]);
});

test("a broken runtime candidate rolls back to the old client, model catalog, and saved account", async (t) => {
  const f = await fixture(t, { candidateBroken: "ping" });
  const oldClient = f.client(f.system);
  await f.provider.client();
  await f.updates.checkOne("copilot", { force: true });

  await assert.rejects(() => f.updates.update("copilot", { wait: true }), /broken candidate runtime/);
  const candidate = f.candidate();
  assert.equal(candidate.pings, 1);
  assert.equal(candidate.stops, 1, "a rejected candidate is stopped");
  assert.equal(f.state.activations.length, 0, "a failed health check cannot advance the active runtime pointer");
  assert.equal(f.state.sdkInstalls.length, 0);
  assert.equal(f.system.stops, 0, "the old runtime remains connected after rollback");
  assert.equal(await f.provider.client(), oldClient.sdk);
  assert.equal((await f.provider.auth()).login, "octo-test");
  assert.deepEqual((await f.provider.models()).map((model) => model.id), [OLD_MODEL]);
  assert.equal(f.updates.snapshot("copilot").state, "error");

  const session = await f.provider.openSession(spec(OLD_MODEL, "dispatch-after-rollback"));
  const reply = await session.send({ prompt: "continue after rollback" });
  await session.close();
  assert.equal(reply.text, `system:${f.versions.old}:${OLD_MODEL}:continue after rollback`);
  assert.equal(f.client(candidate).log.sent.length, 0);
  assert.deepEqual(oldClient.log.sent.map((entry) => entry[1]), ["continue after rollback"]);
});

test("a selected managed runtime that cannot start falls through to the bundled runtime", async (t) => {
  const f = await fixture(t, { managed: true, brokenManagedAtStart: true });
  const fallback = await f.provider.client();
  const bundledClient = f.client(f.bundledRuntime);
  assert.equal(fallback, bundledClient.sdk);
  assert.equal((await f.provider.status()).version, f.versions.bundled);
  assert.equal((await f.provider.auth()).login, "octo-test");
  assert.deepEqual((await f.provider.models()).map((model) => model.id), [BUNDLED_MODEL]);

  const session = await f.provider.openSession(spec(BUNDLED_MODEL, "bundled-dispatch"));
  const reply = await session.send({ prompt: "use the bundled fallback" });
  await session.close();
  assert.equal(reply.text, `bundled:${f.versions.bundled}:${BUNDLED_MODEL}:use the bundled fallback`);
  assert.deepEqual(bundledClient.log.sent.map((entry) => entry[1]), ["use the bundled fallback"]);
  assert.equal(f.state.sdkInstalls.length, 0);
});
