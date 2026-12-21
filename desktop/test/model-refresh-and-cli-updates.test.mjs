import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Providers } from "../desktop/providers/index.mjs";
import { ModelProvider } from "../desktop/providers/provider.mjs";
import { ClaudeProvider } from "../desktop/providers/claude/index.mjs";
import { KeyedProvider } from "../desktop/providers/keyed/index.mjs";
import { AcpProvider } from "../desktop/providers/acp/index.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import {
  ProviderCliUpdates,
  buildUpdatePlan,
  compareCliVersions,
  detectBinaryCopy,
  formatCliUpdateLine,
  parseVersion,
} from "../desktop/providers/cli-updates.mjs";
import { Workspace } from "../desktop/workspace.mjs";
import { CAPABILITIES, MODELS_REFRESH, PROVIDER_CLI_UPDATE, linkCapabilities } from "../desktop/runtime.mjs";
import { hostListRoute, routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { remoteArgs } from "../desktop/link/methods.mjs";
import { authorize } from "../desktop/link/team.mjs";
import { createHostLists } from "../src/shared/hostLists.ts";
import { main as cliMain } from "../cli/main.mjs";
import { controlApi } from "../desktop/terminal/control.mjs";

function tempDir(t) {
  // Match detectBinaryCopy's physical prefix even when TMPDIR is a symlink (macOS /var).
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "botkins-model-refresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeProvider extends ModelProvider {
  constructor(id, { name = id.toUpperCase(), models = [], fail = false, harness = false, cli = null } = {}) {
    super();
    this.id = id;
    this.name = name;
    this.harness = harness;
    this._models = models;
    this._fail = fail;
    this._cli = cli;
    this.listCalls = 0;
    this.refreshCalls = 0;
    this.stopCalls = 0;
    this.busy = false;
    this.versionNow = cli?.initialVersion ?? "";
  }
  async status() {
    return {
      installed: true,
      connected: true,
      ...(this.versionNow && { version: this.versionNow }),
    };
  }
  async models() {
    this.listCalls++;
    if (this._fail) throw new Error(this.id + " offline");
    return this._models;
  }
  refreshModels() {
    this.refreshCalls++;
  }
  isBusy() {
    return this.busy;
  }
  cliInfo() {
    return this._cli ? this._cli(this) : null;
  }
  async stop() {
    this.stopCalls++;
  }
}

// ---------------------------------------------------------------------------
// 1. Model Refresh (models-refresh-v1)
// ---------------------------------------------------------------------------

test("ModelProvider.refreshModels default no-op and Providers.models({ refresh, provider }) semantics", async () => {
  const base = new ModelProvider();
  assert.equal(typeof base.refreshModels, "function");
  assert.equal(await base.refreshModels(), undefined);

  const a = new FakeProvider("a", { models: [{ id: "a-1", name: "A One" }] });
  const b = new FakeProvider("b", { models: [{ id: "b-1", name: "B One" }] });
  const h = new FakeProvider("pi", { harness: true });
  let changes = 0;
  let observerCalls = 0;
  const registry = new Providers([a, b, h]);
  registry.configure({
    enabled: () => true,
    changed: () => {
      changes++;
      // Simulate a window/phone observer reacting to providerRevision by calling cached models() (no refresh).
      observerCalls++;
      void registry.models();
    },
  });

  // Zero-arg backward compatibility populates cache without bumping revision.
  const first = await registry.models();
  assert.deepEqual(first.map((m) => m.id), ["a-1", "b-1"]);
  assert.equal(a.listCalls, 1);
  assert.equal(b.listCalls, 1);
  assert.equal(changes, 0);

  // Cached read doesn't re-fetch.
  await registry.models();
  assert.equal(a.listCalls, 1);
  assert.equal(b.listCalls, 1);

  // Targeted refresh on "b" clears ONLY "b"'s cache, keeps "a"'s cache intact, returns full catalog, and bumps revision once without looping.
  const cacheEntryA = registry.modelCache.get("a");
  b._models = [{ id: "b-1", name: "B One" }, { id: "b-2", name: "B Two" }];
  const afterB = await registry.models({ refresh: true, provider: "b" });
  assert.deepEqual(afterB.map((m) => m.id), ["a-1", "b-1", "b-2"]);
  assert.equal(a.listCalls, 1, "non-target provider must not be re-fetched");
  assert.equal(a.refreshCalls, 0, "non-target provider refreshModels must not be called");
  assert.equal(registry.modelCache.get("a"), cacheEntryA, "non-target cache entry remains intact");
  assert.equal(b.listCalls, 2);
  assert.equal(b.refreshCalls, 1);
  assert.equal(changes, 1);
  assert.equal(observerCalls, 1, "observer reacting with cached models() must not loop");

  // Full refresh clears both enabled providers and calls refreshModels on both.
  a._models = [{ id: "a-2", name: "A Two" }];
  const afterAll = await registry.models({ refresh: true });
  assert.deepEqual(afterAll.map((m) => m.id), ["a-2", "b-1", "b-2"]);
  assert.equal(a.listCalls, 2);
  assert.equal(a.refreshCalls, 1);
  assert.equal(b.listCalls, 3);
  assert.equal(b.refreshCalls, 2);
  assert.equal(changes, 2);

  // Targeted single-provider refresh error surfaces instead of being hidden by other providers' cached models.
  b._fail = true;
  await assert.rejects(() => registry.models({ refresh: true, provider: "b" }), /b offline/);
  // Previous cached list for "b" stays intact for pickers after a transient refresh failure.
  b._fail = false;
  const cachedAfterFail = await registry.models();
  assert.ok(cachedAfterFail.some((m) => m.id === "a-2"));

  // Rejects unknown and harness-only provider IDs.
  await assert.rejects(() => registry.models({ refresh: true, provider: "nonexistent" }), /Unknown model provider/);
  await assert.rejects(() => registry.models({ refresh: true, provider: "pi" }), /Unknown model provider/);
  await assert.rejects(() => registry.models({ refresh: true, provider: "" }), /Unknown model provider/);
});

test("provider-internal caches clear on refreshModels(): Claude, Keyed (OpenRouter), ACP, and Copilot", async (t) => {
  // 1. ClaudeProvider clears this.catalog
  const claude = new ClaudeProvider({ fetchCatalog: async () => new Response(null, { status: 503 }) });
  claude.catalog = { value: { models: [{ value: "old" }] }, time: Date.now() };
  await claude.refreshModels();
  assert.equal(claude.catalog, null);

  // 2. KeyedProvider (OpenRouter) clears this.listed & this.decisions and re-fetches /models
  let openRouterCalls = 0;
  const keyed = new KeyedProvider({
    id: "openrouter",
    dataDir: tempDir(t),
    vault: () => ({ read: () => "sk-or-test" }),
    fetch: async () => {
      openRouterCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data:
            openRouterCalls === 1
              ? [{ id: "openai/gpt-5", name: "GPT-5", supported_parameters: ["tools"] }]
              : [
                  { id: "openai/gpt-5", name: "GPT-5", supported_parameters: ["tools"] },
                  { id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra", supported_parameters: ["tools"] },
                ],
        }),
      };
    },
  });
  const firstOr = await keyed.models();
  assert.deepEqual(firstOr.map((m) => m.id), ["openai/gpt-5"]);
  await keyed.models();
  assert.equal(openRouterCalls, 1, "cached before refreshModels");
  keyed.refreshModels();
  assert.equal(keyed.listed, null);
  assert.equal(keyed.decisions, null);
  const secondOr = await keyed.models();
  assert.deepEqual(secondOr.map((m) => m.id), ["openai/gpt-5", "openai/gpt-6.3-astra"]);
  assert.equal(openRouterCalls, 2);

  // 3. AcpProvider clears known.models & known.efforts so models() re-probes
  const acp = new AcpProvider({ id: "grok", name: "Grok", command: "grok", args: ["agent", "stdio"], dataDir: tempDir(t) });
  acp.known = { models: [{ id: "grok-1", name: "Grok 1" }], efforts: ["high"] };
  acp.refreshModels();
  assert.deepEqual(acp.known.models, []);
  assert.deepEqual(acp.known.efforts, []);

  // 4. CopilotProvider bypasses SDK modelsCache via rpc.models.list without dropping connection, and clears relay endpointList
  let rpcListCalls = 0;
  const fakeSdkClient = {
    modelsCache: { models: [{ id: "old-model", name: "Old Model" }] },
    async listModels() {
      return [...this.modelsCache.models];
    },
    rpc: {
      models: {
        list: async () => {
          rpcListCalls++;
          return { models: [{ id: "new-model", name: "New Model" }] };
        },
      },
    },
  };
  const copilot = new CopilotProvider({ connect: async () => fakeSdkClient });
  copilot.relayed = { endpointList: { time: Date.now(), map: new Map([["old", "responses"]]) } };
  const initialCopilot = await copilot.models();
  assert.deepEqual(initialCopilot.map((m) => m.id), ["old-model"]);
  copilot.refreshModels();
  assert.equal(copilot.relayed.endpointList, null);
  const refreshedCopilot = await copilot.models();
  assert.equal(rpcListCalls, 1);
  assert.deepEqual(refreshedCopilot.map((m) => m.id), ["new-model"]);
  assert.deepEqual(fakeSdkClient.modelsCache.models.map((m) => m.id), ["new-model"]);
});

test("Workspace.models forwards { refresh, provider } and preserves virtual Botkins Router entry", async (t) => {
  const a = new FakeProvider("a", { models: [{ id: "m1", name: "M1" }] });
  const registry = new Providers([a]);
  const ws = new Workspace(tempDir(t), registry, () => {}, { cliUpdateAutoCheck: false });
  t.after(() => ws.close());
  ws.state.settings.router = {
    enabled: true,
    pool: [{ provider: "a", model: "m1", tier: "balanced" }],
  };
  const first = await ws.models();
  assert.deepEqual(first.map((m) => m.provider + "/" + m.id), ["a/m1", "botkins-router/router"]);
  a._models = [{ id: "m1", name: "M1" }, { id: "m2", name: "M2" }];
  const refreshed = await ws.models({ refresh: true, provider: "a" });
  assert.deepEqual(refreshed.map((m) => m.provider + "/" + m.id), ["a/m1", "a/m2", "botkins-router/router"]);
  assert.equal(a.refreshCalls, 1);
});

test("unified-hosts routes models({ hostId, refresh, provider }) and updateProviderCli cleanly", () => {
  assert.deepEqual(hostListRoute("models", [{ hostId: "host-b" }]), { hostId: "host-b", args: [] });
  assert.deepEqual(hostListRoute("models", [{ hostId: "host-b", refresh: true }]), {
    hostId: "host-b",
    args: [{ refresh: true }],
  });
  assert.deepEqual(hostListRoute("models", [{ hostId: "host-b", refresh: true, provider: "codex" }]), {
    hostId: "host-b",
    args: [{ refresh: true, provider: "codex" }],
  });
  const routedUpdate = routeUnifiedCall("updateProviderCli", ["codex"], {
    settingsHost: "host-b",
    availableHostIds: new Set(["local", "host-b"]),
  });
  assert.deepEqual(routedUpdate, { kind: "remote", hostId: "host-b", name: "updateProviderCli", args: ["codex"] });
});

test("Link capabilities, method validation, and owner gating for models-refresh-v1 and provider-cli-update-v1", () => {
  assert.ok(CAPABILITIES.includes(MODELS_REFRESH));
  assert.ok(CAPABILITIES.includes(PROVIDER_CLI_UPDATE));
  const advertised = linkCapabilities();
  assert.ok(advertised.includes("models-refresh-v1"));
  assert.ok(advertised.includes("provider-cli-update-v1"));

  // models args validation
  assert.deepEqual(remoteArgs("models", []), []);
  assert.deepEqual(remoteArgs("models", [undefined]), []);
  assert.deepEqual(remoteArgs("models", [{ refresh: false }]), []);
  assert.deepEqual(remoteArgs("models", [{ refresh: true }]), [{ refresh: true }]);
  assert.deepEqual(remoteArgs("models", [{ refresh: true, provider: "codex" }]), [{ refresh: true, provider: "codex" }]);
  assert.throws(() => remoteArgs("models", [{ unknown: 1 }]), /Invalid model list options/);
  assert.throws(() => remoteArgs("models", [{ refresh: "yes" }]), /Choose whether to refresh models/);
  assert.throws(() => remoteArgs("models", [{ provider: "" }]), /Choose a valid model provider/);
  assert.throws(() => remoteArgs("models", [{ provider: "x".repeat(120) }]), /Choose a valid model provider/);
  assert.throws(() => remoteArgs("models", [{ provider: "bad\nid" }]), /Choose a valid model provider/);
  assert.throws(() => remoteArgs("models", [{ refresh: true }, "extra"]), /Invalid model list options/);

  // updateProviderCli args validation
  assert.deepEqual(remoteArgs("updateProviderCli", ["codex"]), ["codex"]);
  assert.throws(() => remoteArgs("updateProviderCli", [""]), /Choose a valid model provider/);
  assert.throws(() => remoteArgs("updateProviderCli", ["codex", "extra"]), /Choose a valid model provider/);
  assert.throws(() => remoteArgs("updateProviderCli", [123]), /Choose a valid model provider/);

  // Team authorization: member with agents:view can list cached models, cannot refresh or update CLI; owner can do all.
  const team = {
    roles: [{ id: "viewer", name: "Viewer", perms: { agents: ["view"] } }],
    groups: [{ id: "g1", name: "Viewers", roleId: "viewer" }],
    members: [{ id: "m1", name: "Member", groupId: "g1" }],
  };
  const owner = { kind: "owner" };
  const member = { kind: "member", memberId: "m1" };

  assert.equal(authorize(owner, team, "models", []), "");
  assert.equal(authorize(owner, team, "models", [{ refresh: true }]), "");
  assert.equal(authorize(owner, team, "models", [{ refresh: true, provider: "codex" }]), "");
  assert.equal(authorize(owner, team, "updateProviderCli", ["codex"]), "");

  assert.equal(authorize(member, team, "models", []), "");
  assert.equal(authorize(member, team, "models", [{ refresh: false }]), "");
  assert.match(authorize(member, team, "models", [{ refresh: true }]), /Only the owner can refresh models/);
  assert.match(authorize(member, team, "models", [{ refresh: true, provider: "codex" }]), /Only the owner can refresh models/);
  assert.ok(authorize(member, team, "updateProviderCli", ["codex"]), "member must be refused updateProviderCli");
});

test("hostLists.update commits refreshed catalogs immediately without clobbering cached values on error", async () => {
  let count = 0;
  const lists = createHostLists(async () => [{ id: "initial-" + ++count }], { plainError: (e) => String(e?.message ?? e) });
  await lists.reload("");
  assert.deepEqual(lists.get("").value, [{ id: "initial-1" }]);

  let notified = 0;
  const unsub = lists.subscribe("")(() => notified++);
  const fresh = await lists.update("", async () => [{ id: "fresh-1" }, { id: "fresh-2" }]);
  assert.deepEqual(fresh, [{ id: "fresh-1" }, { id: "fresh-2" }]);
  assert.deepEqual(lists.get("").value, [{ id: "fresh-1" }, { id: "fresh-2" }]);
  assert.equal(lists.get("").loading, false);
  assert.ok(notified >= 2);

  await assert.rejects(() => lists.update("", async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(lists.get("").value, [{ id: "fresh-1" }, { id: "fresh-2" }], "cached catalog stays visible after refresh failure");
  assert.equal(lists.get("").error, undefined);
  assert.equal(lists.get("").loading, false);
  unsub();
});

// ---------------------------------------------------------------------------
// 2. Provider CLI Version Check + Wait-for-Idle One-Tap Update (provider-cli-update-v1)
// ---------------------------------------------------------------------------

test("version parsing, semver comparison, and update notice formatting", () => {
  assert.equal(parseVersion("codex-cli 0.171.0"), "0.171.0");
  assert.equal(parseVersion("v0.177.1"), "0.177.1");
  assert.equal(parseVersion("2.1.325 (Claude Code)"), "2.1.325");

  assert.deepEqual(compareCliVersions("0.171.0", "0.177.1"), {
    valid: true,
    updateAvailable: true,
    installed: "0.171.0",
    latest: "0.177.1",
  });
  assert.equal(compareCliVersions("0.9.0", "0.10.0").updateAvailable, true);
  assert.equal(compareCliVersions("0.177.1", "0.177.1").updateAvailable, false);
  assert.equal(compareCliVersions("0.178.0", "0.177.1").updateAvailable, false);
  assert.equal(compareCliVersions("0.177.1-beta.1", "0.177.1").updateAvailable, true);
  assert.equal(compareCliVersions("0.178.0-alpha.1", "0.177.1").updateAvailable, false);
  assert.equal(compareCliVersions("", "0.177.1").valid, false);
  assert.equal(formatCliUpdateLine("0.171.0", "0.177.1"), "Update available: 0.171.0 -> 0.177.1");
});

test("detectBinaryCopy & buildUpdatePlan identify npm prefix, homebrew, native self-update, and bundled copies", (t) => {
  const root = tempDir(t);
  const prefix = join(root, "custom-prefix");
  const pkgDir = join(prefix, "lib", "node_modules", "@openai", "codex");
  const binDir = join(prefix, "bin");
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.171.0" }));
  const realBin = join(pkgDir, "bin", "codex.js");
  writeFileSync(realBin, "#!/usr/bin/env node\nconsole.log('0.171.0');\n");
  chmodSync(realBin, 0o755);
  const binLink = join(binDir, "codex");
  symlinkSync(realBin, binLink);

  const npmCopy = detectBinaryCopy(binLink);
  assert.equal(npmCopy.binarySource, "npm");
  assert.equal(npmCopy.npmPrefix, prefix);
  assert.equal(npmCopy.npmPackage, "@openai/codex");
  assert.equal(npmCopy.packageVersion, "0.171.0");
  const npmPlan = buildUpdatePlan(npmCopy, { install: { command: "npm install -g @openai/codex" } });
  assert.equal(npmPlan.canUpdate, true);
  assert.equal(npmPlan.kind, "npm");
  assert.equal(npmPlan.prefix, prefix);
  assert.equal(npmPlan.package, "@openai/codex");

  const brewCopy = detectBinaryCopy("/opt/homebrew/Cellar/opencode/1.0.0/bin/opencode", {
    fsOps: { realpathSync: (p) => p, existsSync: () => false, readFileSync: () => "" },
  });
  assert.equal(brewCopy.binarySource, "homebrew");
  assert.equal(brewCopy.homebrewFormula, "opencode");
  assert.equal(buildUpdatePlan(brewCopy, {}).kind, "homebrew");

  const nativeCopy = detectBinaryCopy("/usr/local/bin/claude", {
    fsOps: { realpathSync: (p) => p, existsSync: () => false, readFileSync: () => "" },
  });
  const selfPlan = buildUpdatePlan(nativeCopy, { install: { selfUpdateArgs: ["update"] } });
  assert.equal(selfPlan.kind, "self");
  assert.equal(selfPlan.file, "/usr/local/bin/claude");
  assert.deepEqual(selfPlan.args, ["update"]);

  const bundledCopy = detectBinaryCopy(null, { bundled: true });
  assert.equal(bundledCopy.binarySource, "bundled");
  assert.equal(buildUpdatePlan(bundledCopy, {}).canUpdate, false);

  // Keyed providers return null from cliInfo() and are skipped.
  const keyed = new KeyedProvider({ id: "openrouter", dataDir: root });
  assert.equal(keyed.cliInfo(), null);
});

test("outdated fake CLI shows update, caches 12h, stays quiet offline, waits for idle when busy, restarts and refreshes models", async (t) => {
  const root = tempDir(t);
  // Create a fake npm-installed CLI binary in an isolated prefix (separate from PATH).
  const prefix = join(root, "prefix");
  const pkgDir = join(prefix, "lib", "node_modules", "@openai", "codex");
  const binDir = join(prefix, "bin");
  mkdirSync(join(pkgDir, "bin"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const versionFile = join(root, "installed-version.txt");
  writeFileSync(versionFile, "0.171.0", "utf8");
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.171.0" }));
  const realBin = join(pkgDir, "bin", "codex.js");
  writeFileSync(realBin, `#!/bin/sh\ncat "${versionFile}"\n`, "utf8");
  chmodSync(realBin, 0o755);
  const spawnedBin = join(binDir, "codex");
  symlinkSync(realBin, spawnedBin);

  const codex = new FakeProvider("codex", {
    name: "ChatGPT",
    models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
    cli: (self) => ({
      command: "codex",
      install: {
        url: "https://developers.openai.com/codex/cli",
        command: "npm install -g @openai/codex",
        npmPackage: "@openai/codex",
        channel: { kind: "npm", package: "@openai/codex" },
      },
      binary: async () => spawnedBin,
      versionFromProcess: () => self.versionNow,
    }),
  });
  codex.versionNow = "0.171.0";
  // Override stop() to clear in-process version like real CodexProvider.stop() does, and status() to read new version after restart.
  const origStop = codex.stop.bind(codex);
  codex.stop = async () => {
    await origStop();
    codex.versionNow = "";
  };
  codex.status = async () => {
    const v = (await import("node:fs")).readFileSync(versionFile, "utf8").trim();
    codex.versionNow = v;
    return { installed: true, connected: true, version: v };
  };

  const registry = new Providers([codex]);
  registry.configure({ enabled: () => true });

  // 1. Offline registry stays quiet without throwing.
  const offlineUpdates = new ProviderCliUpdates({
    providers: registry,
    dataDir: join(root, "offline-data"),
    fetchImpl: async () => {
      throw new TypeError("fetch failed: ENOTFOUND");
    },
  });
  await offlineUpdates.checkAll({ force: true });
  const offlineSnap = offlineUpdates.snapshot("codex");
  assert.equal(offlineSnap?.installedVersion, "0.171.0");
  assert.equal(offlineSnap?.latestVersion, undefined);
  assert.equal(offlineSnap?.updateAvailable, false);
  assert.equal(offlineSnap?.binaryPath, spawnedBin);
  offlineUpdates.stop();

  // 2. Online registry detects outdated fake CLI and caches result for 12h.
  let fetchCount = 0;
  let idleListener = null;
  let workspaceBusy = true;
  const ranTools = [];
  const stateHistory = [];
  const updates = new ProviderCliUpdates({
    providers: registry,
    dataDir: join(root, "online-data"),
    fetchImpl: async (url) => {
      fetchCount++;
      assert.match(String(url), /@openai%2Fcodex\/dist-tags/);
      return { ok: true, status: 200, json: async () => ({ latest: "0.177.1" }) };
    },
    isBusy: () => workspaceBusy,
    onIdleSubscribe: (fn) => {
      idleListener = fn;
      return () => {
        if (idleListener === fn) idleListener = null;
      };
    },
    runTool: async (file, args) => {
      ranTools.push({ file, args });
      if (args.includes("--version")) {
        const v = (await import("node:fs")).readFileSync(versionFile, "utf8").trim();
        return { code: 0, stdout: v + "\n", stderr: "" };
      }
      // Simulate npm installing @openai/codex@latest into the exact copy-in-use prefix!
      assert.ok(args.includes("--prefix") && args.includes(prefix), "must install into exact copy-in-use prefix");
      assert.ok(args.includes("@openai/codex@latest"));
      writeFileSync(versionFile, "0.177.1", "utf8");
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.177.1" }));
      codex._models = [
        { id: "gpt-5.5", name: "GPT-5.5" },
        { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
      ];
      return { code: 0, stdout: "updated\n", stderr: "" };
    },
    afterUpdate: (providerId) => registry.models({ refresh: true, provider: providerId }),
    onChange: () => {
      const s = updates.snapshot("codex");
      if (s?.state) stateHistory.push(s.state);
    },
    idlePollMs: 50,
  });
  t.after(() => updates.stop());

  await updates.checkAll({ force: false });
  assert.equal(fetchCount, 1);
  const outdated = updates.snapshot("codex");
  assert.equal(outdated.installedVersion, "0.171.0");
  assert.equal(outdated.latestVersion, "0.177.1");
  assert.equal(outdated.updateAvailable, true);
  assert.equal(outdated.binaryPath, spawnedBin);
  assert.equal(outdated.binarySource, "npm");
  assert.equal(outdated.canUpdate, true);

  // Second non-forced check uses 12h cache (no extra registry fetch).
  await updates.checkAll({ force: false });
  assert.equal(fetchCount, 1);

  // 3. Busy-turn update waits for idle and never runs installer while busy!
  const [started, joined] = await Promise.all([updates.update("codex"), updates.update("codex")]);
  assert.deepEqual(joined, started);
  assert.equal(started.state, "waiting-for-idle");
  assert.equal(started.message, "Updating when idle...");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ranTools.filter((c) => c.args.includes("install")).length, 0, "installer must not run while turn is active");
  assert.equal(codex.stopCalls, 0, "provider must not restart while turn is active");

  // 4. Turn finishes -> updater proceeds -> restarts provider -> confirms 0.177.1 -> refreshes models with GPT-6.3 Astra!
  workspaceBusy = false;
  idleListener?.();
  const finalResult = await updates.update("codex", { wait: true });
  assert.equal(finalResult.previousVersion, "0.171.0");
  assert.equal(finalResult.version, "0.177.1");
  assert.equal(finalResult.modelsRefreshed, true);
  assert.equal(finalResult.modelCount, 2);
  assert.equal(ranTools.filter((c) => c.args.includes("install")).length, 1);
  assert.equal(codex.stopCalls, 1, "provider restarted after CLI install");
  assert.equal(codex.refreshCalls, 1, "models refreshed after restart");

  const afterCatalog = await registry.models();
  assert.ok(afterCatalog.some((m) => m.id === "gpt-6.3-astra"), "new model appears immediately after CLI update");
  const finalSnap = updates.snapshot("codex");
  assert.equal(finalSnap.updateAvailable, false);
  assert.equal(finalSnap.installedVersion, "0.177.1");
  assert.equal(finalSnap.state, "idle");
  assert.ok(stateHistory.includes("waiting-for-idle"));
  assert.ok(stateHistory.includes("updating"));
  assert.ok(stateHistory.includes("restarting"));
});

// ---------------------------------------------------------------------------
// 3. CLI: `botkins models --refresh [--provider <id>]`, `providers list`, `providers update`
// ---------------------------------------------------------------------------

test("CLI models --refresh [--provider <id>], providers list version/update columns, and providers update", async (t) => {
  const a = new FakeProvider("a", { name: "Alpha", models: [{ id: "a-1", name: "A1" }] });
  const b = new FakeProvider("b", {
    name: "Beta",
    models: [{ id: "b-1", name: "B1" }],
    cli: () => ({
      command: "beta",
      install: { command: "npm install -g beta-cli", npmPackage: "beta-cli", channel: { kind: "npm", package: "beta-cli" } },
      binary: async () => "/fake/prefix/lib/node_modules/beta-cli/bin/beta.js",
      version: async () => b.versionNow,
    }),
  });
  b.versionNow = "1.0.0";
  const registry = new Providers([a, b]);
  const ws = new Workspace(tempDir(t), registry, () => {}, {
    cliUpdateAutoCheck: false,
    cliUpdateFetch: async () => ({ ok: true, status: 200, json: async () => ({ latest: "1.2.0" }) }),
  });
  t.after(() => ws.close());

  // Seed cliUpdates snapshot on ws
  ws.cliUpdates.runTool = async (_file, args) => {
    if (args.includes("install")) {
      b.versionNow = "1.2.0";
      b._models = [{ id: "b-1", name: "B1" }, { id: "b-2", name: "B2" }];
      return { code: 0, stdout: "ok", stderr: "" };
    }
    return { code: 0, stdout: b.versionNow + "\n", stderr: "" };
  };
  await ws.cliUpdates.checkOne("b", { force: true });

  const handlers = controlApi({
    runtime: { workspace: ws, handlers: {}, link: null, phone: null, providers: registry },
    log: null,
    signIns: { token: () => false },
  });
  const call = async (method, ...args) => handlers[method](args);
  const runCli = async (argv) => {
    let stdout = "";
    let stderr = "";
    const code = await cliMain(argv, {
      client: { call },
      stdout: { write: (s) => void (stdout += s), isTTY: false },
      stderr: { write: (s) => void (stderr += s), isTTY: false },
      stdin: { isTTY: false },
    });
    return { code, stdout, stderr };
  };

  // botkins models --refresh --provider b --json filters output to b and refreshes only b
  await ws.models();
  b._models = [{ id: "b-1", name: "B1" }, { id: "b-new", name: "B New" }];
  const refreshedB = await runCli(["models", "--refresh", "--provider", "b", "--json"]);
  assert.equal(refreshedB.code, 0, refreshedB.stderr);
  assert.deepEqual(JSON.parse(refreshedB.stdout).map((m) => m.ref), ["b/b-1", "b/b-new"]);
  assert.equal(a.refreshCalls, 0);
  assert.equal(b.refreshCalls, 1);

  // Flag validation rejects invalid combinations
  const badCombo = await runCli(["models", "--refresh", "--default", "a/a-1"]);
  assert.equal(badCombo.code, 2);
  assert.match(badCombo.stderr, /don't combine/);

  const badSubcmd = await runCli(["models", "holds", "--refresh"]);
  assert.equal(badSubcmd.code, 2);

  const badProvider = await runCli(["models", "--refresh", "--provider", "nope"]);
  assert.notEqual(badProvider.code, 0);
  assert.match(badProvider.stderr, /Unknown model provider/);

  // botkins providers list includes VERSION and UPDATE columns
  const listed = await runCli(["providers", "list"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /VERSION/);
  assert.match(listed.stdout, /UPDATE/);
  assert.match(listed.stdout, /1\.0\.0 -> 1\.2\.0/);

  // botkins providers update requires --yes when non-interactive, succeeds with --yes
  const needsYes = await runCli(["providers", "update", "b"]);
  assert.equal(needsYes.code, 2);
  assert.match(needsYes.stderr, /--yes/);

  const updated = await runCli(["providers", "update", "b", "--yes", "--json"]);
  assert.equal(updated.code, 0, updated.stderr);
  const parsed = JSON.parse(updated.stdout);
  assert.equal(parsed.results[0].ok, true);
  assert.equal(parsed.results[0].previousVersion, "1.0.0");
  assert.equal(parsed.results[0].version, "1.2.0");
  assert.equal(parsed.results[0].modelsRefreshed, true);
});

test("terminal list and confirmation show runtime-only updates without a fictitious SDK upgrade", async t => {
  const sdk = "2.10.0";
  let prerelease = "1.4.0-1";
  let runtime = { installedVersion: "1.2.0", source: "system", channel: "stable" };
  const changes = [];
  const provider = new FakeProvider("copilot", { name: "GitHub Copilot", cli: () => ({
    bundled: true, version: async () => sdk, runtime: async () => runtime,
    install: {
      channel: { kind: "npm", package: "@microsoft/copilot-sdk" },
      runtimeChannel: { kind: "npm", package: "@github/copilot" },
      update: async (version, _wait, target) => {
        changes.push({ ...target, sdk: version });
        runtime = { installedVersion: target.version, source: "managed", channel: target.channel };
        provider.versionNow = target.version;
      },
    },
  }) });
  const providers = new Providers([provider]);
  const workspace = new Workspace(tempDir(t), providers, () => {}, {
    cliUpdateAutoCheck: false,
    cliUpdateFetch: async url => Response.json(url.includes("@github") ? { latest: "1.3.0", prerelease } : { latest: sdk }),
  });
  t.after(() => workspace.close());
  const handlers = controlApi({ runtime: { workspace, handlers: {}, link: null, phone: null, providers }, log: null, signIns: { token: () => false } });
  const run = async (...args) => {
    let output = "";
    const stream = { write: s => { output += s; }, isTTY: false };
    const code = await cliMain(["providers", ...args], { client: { call: (method, ...args) => handlers[method](args) },
      stdout: stream, stderr: stream, stdin: { isTTY: false } });
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /2\.10\.0 -> 2\.10\.0/);
    return output;
  };
  assert.match(await run("list", "--refresh"), /runtime 1\.2\.0 -> 1\.3\.0/i);
  assert.match(await run("update", "copilot", "--channel", "prerelease", "--yes"), /runtime 1\.4\.0-1/i);
  assert.deepEqual(changes, [{ sdk: null, version: "1.4.0-1", channel: "prerelease" }]);
  assert.match(await run("list"), /runtime 1\.4\.0-1/i);
  runtime = { installedVersion: "1.3.0", source: "bundled", channel: "prerelease" };
  provider.versionNow = runtime.installedVersion;
  prerelease = undefined;
  const fallback = await run("list", "--refresh");
  assert.match(fallback, /runtime 1\.3\.0 \(bundled, prerelease\)/i);
  assert.match(fallback, /No compatible prerelease/i);
  assert.doesNotMatch(fallback, /up to date/i);
  const kept = await run("update", "copilot", "--yes");
  assert.match(kept, /No compatible prerelease/i);
  assert.doesNotMatch(kept, /command: Update/i);
  assert.equal(changes.length, 1, "no replacement while the preview is unavailable");
});

test("CLI update reports EACCES permission failures and shadowed duplicate binaries plainly", async (t) => {
  const root = tempDir(t);
  const p = new FakeProvider("codex", {
    name: "ChatGPT",
    models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
    cli: (self) => ({
      command: "codex",
      install: { command: "npm install -g @openai/codex", npmPackage: "@openai/codex", channel: { kind: "npm", package: "@openai/codex" } },
      binary: async () => "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      version: async () => self.versionNow,
    }),
  });
  p.versionNow = "0.171.0";
  const registry = new Providers([p]);
  registry.configure({ enabled: () => true });

  // Case 1: permission denied during update reports a plain actionable error and sets state=error
  const permUpdates = new ProviderCliUpdates({
    providers: registry,
    dataDir: join(root, "perm"),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ latest: "0.177.1" }) }),
    runTool: async () => ({ code: 1, stdout: "", stderr: "npm ERR! Error: EACCES: permission denied" }),
  });
  t.after(() => permUpdates.stop());
  await permUpdates.checkOne("codex", { force: true });
  await assert.rejects(() => permUpdates.update("codex", { wait: true }), /permission denied/i);
  assert.equal(permUpdates.snapshot("codex")?.state, "error");
  assert.match(permUpdates.snapshot("codex")?.error ?? "", /permission denied/i);

  // Case 2: installer exits 0, but binary still resolves to old version (duplicate PATH copy shadowed it)
  const shadowUpdates = new ProviderCliUpdates({
    providers: registry,
    dataDir: join(root, "shadow"),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ latest: "0.177.1" }) }),
    runTool: async () => ({ code: 0, stdout: "ok", stderr: "" }),
  });
  t.after(() => shadowUpdates.stop());
  await shadowUpdates.checkOne("codex", { force: true });
  await assert.rejects(() => shadowUpdates.update("codex", { wait: true }), /still running 0\.171\.0.*duplicate copies on PATH/i);
  assert.equal(shadowUpdates.snapshot("codex")?.state, "error");
});

test("Copilot checks the bundled SDK before sign-in without advertising a standalone install", async () => {
  const provider = new CopilotProvider();
  const providers = new Providers([provider]);
  providers.configure({ enabled: () => true });
  const updates = new ProviderCliUpdates({ providers, fetchImpl: async (url) => {
    assert.match(url, /@microsoft%2Fcopilot-sdk\/dist-tags$/);
    return { ok: true, json: async () => ({ latest: "999.0.0" }) };
  } });
  const status = await updates.checkOne(provider.id);
  assert.match(status.installedVersion, /^\d+\.\d+\.\d+/);
  assert.equal(status.updateAvailable, true);
  assert.equal(status.canUpdate, false);
  assert.deepEqual(updates.summary(), []);
  await assert.rejects(updates.update(provider.id), /Bundled with Botkins/);
});

test("managed SDK checks stay on the bundled major and verify the SDK rather than its child runtime", async () => {
  let installed = "2.0.11";
  const calls = [];
  const provider = new FakeProvider("managed", { cli: () => ({
    bundled: true, version: async () => installed,
    install: { channel: { kind: "npm", package: "@example/sdk" }, update: async (version) => { calls.push(version); installed = version; } },
  }) });
  provider.versionNow = "1.0.124";
  const providers = new Providers([provider]);
  providers.configure({ enabled: () => true });
  const updates = new ProviderCliUpdates({ providers, fetchImpl: async url => ({ ok: true, json: async () =>
    url.endsWith("dist-tags") ? { latest: "3.0.0" } : { versions: { "2.0.15": {}, "2.1.0-beta.1": {}, "3.0.0": {} } } }),
    afterUpdate: async id => [{ provider: id }],
  });
  assert.equal((await updates.checkOne(provider.id)).latestVersion, "2.0.15");
  assert.equal(updates.summary()[0].canUpdate, true);
  const result = await updates.update(provider.id, { wait: true });
  assert.equal(result.version, "2.0.15");
  assert.equal(result.modelCount, 1);
  assert.equal(provider.stopCalls, 0);
  await updates.update(provider.id, { wait: true });
  assert.deepEqual(calls, ["2.0.15"]);
});

test("Windows npm .cmd shim detects npm prefix and package cleanly", (t) => {
  // Test both real on-disk sibling structure and Windows-style backslash paths.
  const winPrefix = "C:\\Users\\alice\\AppData\\Roaming\\npm";
  const winShim = winPrefix + "\\codex.cmd";
  const winPkgJson = winPrefix + "\\node_modules\\@openai\\codex\\package.json";
  const fakeFs = {
    realpathSync: (p) => p,
    existsSync: (p) => p === winShim || p === winPkgJson,
    readFileSync: (p) => {
      if (p === winShim) return '@ECHO off\r\n"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
      if (p === winPkgJson) return JSON.stringify({ name: "@openai/codex", version: "0.171.0" });
      throw new Error("ENOENT: " + p);
    },
  };
  const winCopy = detectBinaryCopy(winShim, { declaredPackage: "@openai/codex", fsOps: fakeFs });
  assert.equal(winCopy.binarySource, "npm");
  assert.equal(winCopy.npmPrefix, winPrefix);
  assert.equal(winCopy.npmPackage, "@openai/codex");
  assert.equal(winCopy.packageVersion, "0.171.0");
  const winPlan = buildUpdatePlan(winCopy, { install: { command: "npm install -g @openai/codex" } }, { platform: "win32" });
  assert.equal(winPlan.canUpdate, true);
  assert.equal(winPlan.kind, "npm");
  assert.equal(winPlan.prefix, winPrefix);
  assert.equal(winPlan.package, "@openai/codex");

  // Also test sibling detection via declaredPackage when shim content is opaque.
  const dir = tempDir(t);
  const pkgDir = join(dir, "node_modules", "@openai", "codex");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.171.0" }));
  const cmdFile = join(dir, "codex.cmd");
  writeFileSync(cmdFile, "@ECHO off\n");
  const siblingCopy = detectBinaryCopy(cmdFile, { declaredPackage: "@openai/codex" });
  assert.equal(siblingCopy.binarySource, "npm");
  assert.equal(siblingCopy.npmPrefix, dir);
  assert.equal(siblingCopy.npmPackage, "@openai/codex");
});

test("wait-for-idle blocks on upkeep activeRuns/runningBots, hillClimber running, Botkins Router turns, and turns starting before install or restart", async (t) => {
  const copilot = new FakeProvider("copilot", { name: "Copilot", models: [{ id: "gpt-5", name: "GPT-5" }] });
  const codex = new FakeProvider("codex", {
    name: "ChatGPT",
    models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
    cli: (self) => ({
      command: "codex",
      install: { command: "npm install -g @openai/codex", npmPackage: "@openai/codex", channel: { kind: "npm", package: "@openai/codex" } },
      binary: async () => "/fake/prefix/lib/node_modules/@openai/codex/bin/codex.js",
      version: async () => self.versionNow,
    }),
  });
  codex.versionNow = "0.171.0";
  const registry = new Providers([copilot, codex]);
  const ws = new Workspace(tempDir(t), registry, () => {}, { cliUpdateAutoCheck: false });
  t.after(() => ws.close());

  assert.equal(ws.isProviderBusy("codex"), false);

  // 1. Upkeep activeRuns blocks CLI replacement
  ws.upkeep.activeRuns.set("bot-1", { runId: "u1" });
  assert.equal(ws.isProviderBusy("codex"), true);
  ws.upkeep.activeRuns.clear();
  assert.equal(ws.isProviderBusy("codex"), false);

  // 2. Upkeep runningBots blocks CLI replacement
  ws.upkeep.runningBots.add("bot-1");
  assert.equal(ws.isProviderBusy("codex"), true);
  ws.upkeep.runningBots.clear();
  assert.equal(ws.isProviderBusy("codex"), false);

  // 3. HillClimber running blocks CLI replacement
  ws.hillClimber = { running: new Map([["bot-1", Promise.resolve()]]) };
  assert.equal(ws.isProviderBusy("codex"), true);
  ws.hillClimber.running.clear();
  assert.equal(ws.isProviderBusy("codex"), false);

  // 4. Botkins Router active turn blocks CLI replacement for non-default provider (codex) instead of falling back to default (copilot)
  ws.state.chats.push({ id: "c-router", model: { provider: "botkins-router", model: "router" } });
  ws.active.set("c-router", { run: { status: "Working", model: { provider: "botkins-router", model: "router" } } });
  assert.equal(ws.isProviderBusy("codex"), true, "Botkins Router turn must mark codex busy");
  ws.active.set("c-router", { run: { status: "Working", model: "botkins-router/router" } });
  assert.equal(ws.isProviderBusy("codex"), true, "string botkins-router ref must mark codex busy");
  ws.active.delete("c-router");
  assert.equal(ws.isProviderBusy("codex"), false);

  // 5. Turn starting while executePlan runs blocks provider.stop() until that turn finishes
  let busy = false;
  let notifyIdle = null;
  let installStartedResolve;
  const installStarted = new Promise((r) => (installStartedResolve = r));
  const events = [];
  const origStop = codex.stop.bind(codex);
  codex.stop = async () => {
    events.push("stop");
    await origStop();
  };
  const updates = new ProviderCliUpdates({
    providers: registry,
    dataDir: join(tempDir(t), "race"),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ latest: "0.177.1" }) }),
    isBusy: () => busy,
    onIdleSubscribe: (fn) => {
      notifyIdle = fn;
      return () => {
        if (notifyIdle === fn) notifyIdle = null;
      };
    },
    runTool: async () => {
      events.push("install");
      // Simulate a new turn starting mid-install!
      busy = true;
      codex.versionNow = "0.177.1";
      installStartedResolve();
      return { code: 0, stdout: "ok", stderr: "" };
    },
    afterUpdate: () => registry.models({ refresh: true, provider: "codex" }),
    idlePollMs: 40,
  });
  t.after(() => updates.stop());

  await updates.checkOne("codex", { force: true });
  const pending = updates.update("codex", { wait: true });
  await installStarted;
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(events, ["install"], "stop() must wait while turn that started during install is still active");
  assert.equal(updates.snapshot("codex")?.state, "waiting-for-idle");

  // Finish the mid-install turn -> restart completes cleanly!
  busy = false;
  notifyIdle?.();
  const res = await pending;
  assert.equal(res.version, "0.177.1");
  assert.deepEqual(events, ["install", "stop"]);
});
