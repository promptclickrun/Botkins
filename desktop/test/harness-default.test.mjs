// The default harness and Latest engine migration (desktop/harness/index.mjs, desktop/preferences.mjs,
// Workspace's loader): new workspaces start on Botkins + Latest. Deliberate harness or engine picks
// stay untouched. Defaulted workspaces migrate once (settings.harnessDefaultsVersion) when the Latest
// engine is available on this platform, recording a Settings notice without disrupting active turns.
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "../desktop/workspace.mjs";
import { DEFAULT_HARNESS, HARNESSES } from "../desktop/harness/index.mjs";
import {
  DEFAULT_HARNESS_ENGINE,
  HARNESS_DEFAULTS_VERSION,
  HARNESS_MIGRATION_NOTICE,
  changeSettings,
  defaultSettings,
} from "../desktop/preferences.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { NextEngine } from "../desktop/providers/botkins/next/index.mjs";
import { ENGINE, EngineInstall } from "../desktop/providers/botkins/next/install.mjs";
import { prefsApi } from "../desktop/terminal/control-prefs.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const open = (t, settings) => {
  const dir = tempDir(t);
  if (settings) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings }));
  }
  return new Workspace(dir, fakeClient().client, () => {});
};

/** Opens a workspace in `dir` with a real BotkinsHarnessProvider + configurable NextEngine / EngineInstall. */
function openWithNext(
  dir,
  settings,
  {
    platform = "linux",
    arch = "x64",
    download = true,
    onPath = async () => null,
    versionOf = async () => "",
    wireNext = true,
    extraState = {},
    copilotConnect,
  } = {},
) {
  if (settings !== undefined) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "workspace.json"),
      JSON.stringify({ bots: [], chats: [], runs: [], ...extraState, settings }),
    );
  }
  let ws;
  const install = new EngineInstall({
    dir: join(dir, "botkins-harness", "next", "bin"),
    platform,
    arch,
    download,
    onPath,
    versionOf,
  });
  const next = wireNext ? new NextEngine({ dataDir: join(dir, "botkins-harness"), install }) : null;
  const botkins = new BotkinsHarnessProvider({
    dataDir: join(dir, "botkins-harness"),
    engine: () => ws?.state?.settings?.harnessEngine ?? DEFAULT_HARNESS_ENGINE,
    next,
  });
  const copilot = new CopilotProvider({ connect: copilotConnect ?? fakeClient().client });
  const providers = new Providers([copilot, botkins]);
  ws = new Workspace(dir, providers, () => {});
  return { ws, botkins, next, install, providers };
}

test("the order is Botkins, Pi, each provider's own, Copilot; Botkins + Latest is the default", async () => {
  assert.deepEqual(HARNESSES, ["botkins", "pi", "provider", "copilot"]);
  assert.equal(DEFAULT_HARNESS, "botkins");
  assert.equal(DEFAULT_HARNESS_ENGINE, "next");
  assert.equal(defaultSettings.harnessEngine, "next");
  const api = prefsApi({ workspace: { state: { settings: {} }, proactive: { chatMode: () => "main" } }, handlers: {} });
  assert.equal((await api["preferences.get"](["harnessEngine"])).harnessEngine, "next");
});

test("a new workspace starts on Botkins + Latest, unpicked, at current defaults version, with no notice", (t) => {
  const dir = tempDir(t);
  const { ws } = openWithNext(dir, undefined);
  assert.equal(ws.state.settings.harness, "botkins");
  assert.equal(ws.state.settings.harnessPicked, false);
  assert.equal(ws.state.settings.harnessEngine, "next");
  assert.equal(ws.state.settings.harnessEnginePicked, false);
  assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.equal(ws.state.settings.harnessMigrationNotice, undefined);
});

test("when Latest is not wired, an existing defaulted workspace keeps the harness it runs without advancing version", (t) => {
  // Pi was the default before Botkins: without Latest available, a workspace on it by default stays on Pi.
  const onPi = open(t, { harness: "pi", harnessPicked: false });
  assert.deepEqual([onPi.state.settings.harness, onPi.state.settings.harnessPicked], ["pi", false]);
  assert.equal(onPi.state.settings.harnessDefaultsVersion, undefined);
  assert.equal(onPi.state.settings.harnessMigrationNotice, undefined);
  // "copilot" without a choice predates Pi; without Latest available, it runs Pi's default as before.
  assert.equal(open(t, { harness: "copilot" }).state.settings.harness, "pi", "the oldest default runs as Pi did");
  assert.equal(open(t, {}).state.settings.harness, "pi", "an existing workspace with no harness saved runs as before");
  // Unmigrated botkins without a saved engine stays on its earlier default ("standard") when Latest is unavailable.
  const onBotkins = open(t, { harness: "botkins", harnessPicked: false });
  assert.equal(onBotkins.state.settings.harness, "botkins");
  assert.equal(onBotkins.state.settings.harnessEngine, "standard");
  assert.equal(onBotkins.state.settings.harnessEnginePicked, false);
  assert.equal(onBotkins.state.settings.harnessDefaultsVersion, undefined);
  for (const chosen of ["botkins", "provider", "pi"]) {
    const ws = open(t, { harness: chosen });
    assert.equal(ws.state.settings.harness, chosen);
    assert.equal(ws.state.settings.harnessPicked, true);
  }
  const migrated = open(t, { harness: "omp" });
  assert.equal(migrated.state.settings.harness, DEFAULT_HARNESS);
  assert.equal(migrated.state.settings.ompMigrated, true);
  const kept = open(t, { harness: "copilot", harnessPicked: true });
  assert.equal(kept.state.settings.harness, "copilot", "Copilot picked on purpose stays");
});

test("picking a harness or engine sets its picked flag and clears the migration notice", () => {
  const notice = { version: 1, fromHarness: "pi", fromEngine: "standard", toHarness: "botkins", toEngine: "next", at: 1 };
  const pickedHarness = changeSettings({ harness: "botkins", harnessPicked: false, harnessMigrationNotice: notice }, { harness: "copilot" });
  assert.deepEqual([pickedHarness.harness, pickedHarness.harnessPicked], ["copilot", true]);
  assert.equal(pickedHarness.harnessMigrationNotice, undefined);

  const pickedEngine = changeSettings(
    { harness: "botkins", harnessEngine: "next", harnessEnginePicked: false, harnessMigrationNotice: notice },
    { harnessEngine: "standard" },
  );
  assert.deepEqual([pickedEngine.harnessEngine, pickedEngine.harnessEnginePicked], ["standard", true]);
  assert.equal(pickedEngine.harnessMigrationNotice, undefined);

  const dismissed = changeSettings({ harness: "botkins", harnessMigrationNotice: notice }, { harnessMigrationNotice: null });
  assert.equal(dismissed.harnessMigrationNotice, undefined);
  assert.throws(() => changeSettings({}, { harnessMigrationNotice: { version: 1 } }), /Invalid harness migration notice/);
});

test("defaulted workspaces migrate once to Botkins + Latest when Latest is installable, recording a notice", (t) => {
  const defaultedCases = [
    ["defaulted pi", { harness: "pi", harnessPicked: false }],
    ["defaulted copilot with flag", { harness: "copilot", harnessPicked: false }],
    ["legacy unflagged copilot", { harness: "copilot" }],
    ["empty settings", {}],
    ["unpicked botkins without engine", { harness: "botkins", harnessPicked: false }],
    ["unpicked botkins with standard", { harness: "botkins", harnessPicked: false, harnessEngine: "standard" }],
    ["picked botkins with unflagged standard", { harness: "botkins", harnessPicked: true, harnessEngine: "standard" }],
  ];
  for (const [label, saved] of defaultedCases) {
    const dir = tempDir(t);
    const { ws } = openWithNext(dir, saved, { platform: "linux", arch: "x64", download: true });
    assert.equal(ws.state.settings.harness, "botkins", label + ": harness");
    assert.equal(ws.state.settings.harnessEngine, "next", label + ": engine");
    assert.equal(ws.state.settings.harnessEnginePicked, false, label + ": engine remains unpicked");
    assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION, label + ": version");
    assert.equal(ws.state.settings.harnessMigrationNotice?.version, HARNESS_DEFAULTS_VERSION, label + ": notice set");
  }
});

test("deliberate harness and engine picks stay intact with no migration notice", (t) => {
  const keptCases = [
    ["picked provider", { harness: "provider", harnessPicked: true }, "provider", "next"],
    ["legacy unflagged provider", { harness: "provider" }, "provider", "next"],
    ["picked copilot", { harness: "copilot", harnessPicked: true }, "copilot", "next"],
    ["picked pi", { harness: "pi", harnessPicked: true }, "pi", "next"],
    ["legacy unflagged pi", { harness: "pi" }, "pi", "next"],
    ["picked standard on picked botkins", { harness: "botkins", harnessPicked: true, harnessEngine: "standard", harnessEnginePicked: true }, "botkins", "standard"],
    ["picked standard on unpicked botkins", { harness: "botkins", harnessPicked: false, harnessEngine: "standard", harnessEnginePicked: true }, "botkins", "standard"],
    ["pre-flag saved next counts as picked", { harness: "botkins", harnessPicked: false, harnessEngine: "next" }, "botkins", "next"],
  ];
  for (const [label, saved, expectedHarness, expectedEngine] of keptCases) {
    const dir = tempDir(t);
    const { ws } = openWithNext(dir, saved);
    assert.equal(ws.state.settings.harness, expectedHarness, label + ": harness");
    assert.equal(ws.state.settings.harnessEngine, expectedEngine, label + ": engine");
    assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION, label + ": version stamped");
    assert.equal(ws.state.settings.harnessMigrationNotice, undefined, label + ": no notice");
    if (saved.harnessEngine === "next") {
      assert.equal(ws.state.settings.harnessEnginePicked, true, label + ": saved next inferred as picked");
    }
  }
});

test("migration runs once and never fights a later switch back to standard or another harness", (t) => {
  const dir = tempDir(t);
  const first = openWithNext(dir, { harness: "pi", harnessPicked: false });
  assert.equal(first.ws.state.settings.harness, "botkins");
  assert.equal(first.ws.state.settings.harnessEngine, "next");
  assert.ok(first.ws.state.settings.harnessMigrationNotice);

  // User switches back to Legacy; notice clears and flag marks the pick.
  first.ws.setPreferences({ harnessEngine: "standard" });
  assert.equal(first.ws.state.settings.harnessEngine, "standard");
  assert.equal(first.ws.state.settings.harnessEnginePicked, true);
  assert.equal(first.ws.state.settings.harnessMigrationNotice, undefined);

  // Reopen the workspace: stays on Legacy, no re-migration, no notice.
  const second = openWithNext(dir, undefined);
  assert.equal(second.ws.state.settings.harness, "botkins");
  assert.equal(second.ws.state.settings.harnessEngine, "standard");
  assert.equal(second.ws.state.settings.harnessEnginePicked, true);
  assert.equal(second.ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.equal(second.ws.state.settings.harnessMigrationNotice, undefined);

  // User switches to Pi, then reopens: stays on Pi, no notice.
  second.ws.setPreferences({ harness: "pi" });
  const third = openWithNext(dir, undefined);
  assert.equal(third.ws.state.settings.harness, "pi");
  assert.equal(third.ws.state.settings.harnessPicked, true);
  assert.equal(third.ws.state.settings.harnessMigrationNotice, undefined);
});

test("migration preserves per-bot and per-chat model overrides", (t) => {
  const dir = tempDir(t);
  const botModel = { provider: "claude", model: "claude-opus-5-5", reasoningEffort: "high" };
  const chatModel = { provider: "codex", model: "gpt-6-astra", reasoningEffort: "medium" };
  const { ws } = openWithNext(
    dir,
    { harness: "pi", harnessPicked: false },
    {
      extraState: {
        bots: [{ id: "b1", name: "Pip", role: "Coder", instructions: "Help.", model: botModel }],
        chats: [{ id: "c1", botId: "b1", title: "Work", model: chatModel, messages: [] }],
      },
    },
  );
  assert.equal(ws.state.settings.harness, "botkins");
  assert.equal(ws.state.settings.harnessEngine, "next");
  assert.deepEqual(ws.state.bots[0].model, botModel);
  assert.deepEqual(ws.state.chats[0].model, chatModel);
});

test("platform availability guard skips unsupported/disabled hosts and retries on a later start", async (t) => {
  // Supported release platforms (desktop, terminal host, Docker Linux, Windows) are installable.
  for (const [platform, arch] of [
    ["darwin", "arm64"],
    ["darwin", "x64"],
    ["linux", "x64"],
    ["linux", "arm64"],
    ["win32", "x64"],
    ["win32", "arm64"],
  ]) {
    const install = new EngineInstall({ dir: tempDir(t), platform, arch, download: true });
    assert.equal(install.canDownload(), true, `${platform}-${arch} installable`);
  }

  // Unsupported platform/arch with no local binary keeps prior default without advancing version.
  const dir = tempDir(t);
  const blocked = openWithNext(dir, { harness: "pi", harnessPicked: false }, { platform: "freebsd", arch: "x64", download: true });
  await blocked.ws.warmUp();
  assert.equal(blocked.ws.state.settings.harness, "pi");
  assert.equal(blocked.ws.state.settings.harnessDefaultsVersion, undefined);
  assert.equal(blocked.ws.state.settings.harnessMigrationNotice, undefined);

  // Disabled download with no local binary also keeps prior default.
  const noDl = openWithNext(dir, undefined, { platform: "linux", arch: "x64", download: false });
  await noDl.ws.warmUp();
  assert.equal(noDl.ws.state.settings.harness, "pi");
  assert.equal(noDl.ws.state.settings.harnessDefaultsVersion, undefined);
  assert.equal(noDl.ws.state.settings.harnessMigrationNotice, undefined);

  // Later start with downloads enabled (or a verified local binary) migrates cleanly.
  const retried = openWithNext(dir, undefined, { platform: "win32", arch: "x64", download: true });
  assert.equal(retried.ws.state.settings.harness, "botkins");
  assert.equal(retried.ws.state.settings.harnessEngine, "next");
  assert.equal(retried.ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.ok(retried.ws.state.settings.harnessMigrationNotice);
});

test("verified local binary found via findInstalled migrates asynchronously when downloads are off, and respects concurrent user choice", async (t) => {
  const dir = tempDir(t);
  const { ws } = openWithNext(
    dir,
    { harness: "botkins", harnessPicked: false, harnessEngine: "standard" },
    {
      platform: "linux",
      arch: "x64",
      download: false,
      onPath: async () => "/usr/local/bin/opencode",
      versionOf: async () => ENGINE.version,
    },
  );
  // Before async check completes, stays on standard and pending flag is set.
  assert.equal(ws.state.settings.harnessEngine, "standard");
  assert.equal(ws.harnessMigrationPending, true);

  const migrated = await ws.migrateHarnessDefaults();
  assert.equal(migrated, true);
  assert.equal(ws.state.settings.harness, "botkins");
  assert.equal(ws.state.settings.harnessEngine, "next");
  assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.ok(ws.state.settings.harnessMigrationNotice);

  // Race guard: user chooses another harness while async findInstalled is in flight.
  const dir2 = tempDir(t);
  let releaseCheck;
  const gate = new Promise((resolve) => {
    releaseCheck = resolve;
  });
  const raced = openWithNext(
    dir2,
    { harness: "pi", harnessPicked: false },
    {
      platform: "linux",
      arch: "x64",
      download: false,
      onPath: async () => {
        await gate;
        return "/usr/local/bin/opencode";
      },
      versionOf: async () => ENGINE.version,
    },
  );
  const pending = raced.ws.migrateHarnessDefaults();
  raced.ws.setPreferences({ harness: "provider" });
  releaseCheck();
  assert.equal(await pending, false);
  assert.equal(raced.ws.state.settings.harness, "provider");
  assert.equal(raced.ws.state.settings.harnessPicked, true);
  assert.equal(raced.ws.state.settings.harnessMigrationNotice, undefined);
});

test("changing engine or completing async migration never disrupts an active turn; next turn uses the new engine", async (t) => {
  const dir = tempDir(t);
  const enginesSeen = [];
  let releaseFirstTurn;
  const firstTurnGate = new Promise((resolve) => {
    releaseFirstTurn = resolve;
  });
  let turnNumber = 0;

  let ws;
  class StubSession extends ProviderSession {
    constructor(text, waitFor) {
      super({ id: "stub", providerId: "botkins" });
      this.replyText = text;
      this.waitFor = waitFor;
    }
    async send() {
      if (this.waitFor) await this.waitFor;
      return { text: this.replyText };
    }
    async abort() {
      throw new Error("live turn must not be aborted");
    }
    async close() {}
  }

  const stubNext = {
    canDownload: () => false,
    isAvailable: async () => true,
    openSession: async (spec) => {
      if (!spec?.temporary) {
        turnNumber++;
        enginesSeen.push("next");
      }
      return new StubSession("reply from next");
    },
    releaseSession: async () => {},
    releaseSessions: async () => {},
    deleteSession: async () => {},
    warm: async () => {},
  };
  const botkins = new BotkinsHarnessProvider({
    dataDir: join(dir, "botkins-harness"),
    engine: () => ws?.state?.settings?.harnessEngine ?? DEFAULT_HARNESS_ENGINE,
    next: stubNext,
  });
  // Stub the Legacy engine path so this test runs fast with no child host process.
  const origOpenSession = botkins.openSession.bind(botkins);
  botkins.openSession = async (spec) => {
    if (botkins.engineFor() === "next") return origOpenSession(spec);
    let num = 0;
    if (!spec?.temporary) {
      turnNumber++;
      num = turnNumber;
      enginesSeen.push("standard");
    }
    return new StubSession("reply from standard", num === 1 ? firstTurnGate : null);
  };
  const copilot = new CopilotProvider({ connect: fakeClient().client });
  // A keyed provider (openrouter) always routes through the active Botkins harness without needing Copilot's relay.
  class FakeOpenRouter extends ModelProvider {
    id = "openrouter";
    name = "OpenRouter";
    async status() {
      return { id: this.id, name: this.name, installed: true, connected: true };
    }
    async models() {
      return [{ id: "model-a", name: "Model A", provider: "openrouter", available: true }];
    }
    connection() {
      return { url: "http://127.0.0.1:1", headers: {}, api: "completions" };
    }
    apiFor() {
      return "completions";
    }
    async openSession() {
      throw new Error("should route through Botkins harness");
    }
  }
  const openrouter = new FakeOpenRouter();
  const providers = new Providers([copilot, openrouter, botkins]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "workspace.json"),
    JSON.stringify({
      bots: [{ id: "b1", name: "Pip", role: "Helper", instructions: "Help." }],
      chats: [{ id: "c1", botId: "b1", title: "Live", messages: [] }],
      runs: [],
      settings: {
        harness: "botkins",
        harnessPicked: false,
        harnessEngine: "standard",
        model: { provider: "openrouter", model: "model-a" },
      },
    }),
  );
  ws = new Workspace(dir, providers, () => {}, {
    gateway: { start: async () => "http://127.0.0.1:1", stop: () => {}, secret: "s", server: null },
  });
  const waitForTurn = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("turn did not finish")), 5000);
      ws.events.once("turn", (ev) => {
        clearTimeout(timer);
        resolve(ev);
      });
    });

  // Wait for first turn to start on Legacy, then run async migration while turn 1 is in flight.
  const fakeChat = ws.chat("c1");
  // Prevent runnerFor from migrating before turn 1 begins so turn 1 runs on Legacy.
  ws.harnessMigrationPending = false;
  const turn1Done = waitForTurn();
  ws.send("c1", "first");
  const deadline = Date.now() + 5000;
  while (enginesSeen.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(enginesSeen, ["standard"]);

  // Trigger migration mid-turn: turn 1 stays alive and finishes cleanly.
  assert.equal(await ws.migrateHarnessDefaults(), true);
  assert.equal(ws.state.settings.harnessEngine, "next");
  releaseFirstTurn();
  const r1 = await turn1Done;
  assert.equal(r1.run.status, "Completed", r1.run.detail);
  assert.equal(fakeChat.messages.at(-1)?.text, "reply from standard");

  // Turn 2 picks up the Latest engine.
  const turn2Done = waitForTurn();
  ws.send("c1", "second");
  await turn2Done;
  assert.deepEqual(enginesSeen, ["standard", "next"]);
  assert.equal(fakeChat.messages.at(-1)?.text, "reply from next");

  // Preference change back to standard also applies on the next turn without error.
  ws.setPreferences({ harnessEngine: "standard" });
  const turn3Done = waitForTurn();
  ws.send("c1", "third");
  await turn3Done;
  assert.deepEqual(enginesSeen, ["standard", "next", "standard"]);
  assert.equal(fakeChat.messages.at(-1)?.text, "reply from standard");
});

test("the built-in default never gives way; a chosen program is kept even when missing", (t) => {
  const ws = open(t);
  ws.harness.missing.add("pi");
  assert.equal(ws.harness.effective(), "botkins", "Botkins ships with the app");
  ws.state.settings.harness = "pi";
  ws.state.settings.harnessPicked = true;
  assert.equal(ws.harness.effective(), "pi", "a choice is kept even without its program");
});

test("shared desktop/mobile UI copy lists Latest first as default, drops Preview, and never mentions OpenCode", () => {
  const sharedSource = readFileSync(new URL("../src/shared/harnessEngine.ts", import.meta.url), "utf8");
  assert.match(sharedSource, /id:\s*"next",\s*name:\s*"Latest \(Default\)"/);
  assert.ok(sharedSource.indexOf('"next"') < sharedSource.indexOf('"standard"'), "Latest listed first");
  assert.doesNotMatch(sharedSource, /preview/i, "Preview wording removed");
  assert.doesNotMatch(sharedSource, /opencode/i, "User-facing Latest copy never mentions OpenCode");
  assert.ok(sharedSource.includes(HARNESS_MIGRATION_NOTICE), "Exact migration notice text shared");
});
