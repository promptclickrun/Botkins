// OMP removal verification: workspace/bot/chat migration, session cleanup with transcript
// continuity, untouched data/omp, wire compatibility, older-host filtering, and user-facing guard.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HARNESS, HARNESSES, harnessField } from "../desktop/harness/index.mjs";
import { changeSettings, DEFAULT_HARNESS_ENGINE, defaultSettings, HARNESS_DEFAULTS_VERSION } from "../desktop/preferences.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { ENGINE, EngineInstall } from "../desktop/providers/botkins/default/install.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { ModelProvider, ProviderSession } from "../desktop/providers/provider.mjs";
import { migrateChatSessions } from "../desktop/providers/sessions.mjs";
import { createRuntime } from "../desktop/runtime.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { isKnownHarness, KNOWN_HARNESS_IDS, OMP_MIGRATED_NOTICE, visibleHarnessPrograms } from "../src/shared/harness.ts";
import { Workspace, starterBots } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";

const DESKTOP_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(DESKTOP_ROOT, "..");
const NOTICE = "OMP is no longer offered. Your bots now run on Botkins.";

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-omp-removal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

class CaptureProvider extends ModelProvider {
  constructor(id) {
    super();
    this.id = id;
    this.name = id;
    this.harness = id === "botkins" || id === "pi";
    this.prompts = [];
    this.opens = [];
  }
  async status() {
    return { installed: true, connected: true, version: "1.0.0" };
  }
  async models() {
    return this.harness ? [] : [{ provider: this.id, id: "m1", name: "M1", available: true }];
  }
  async openSession(spec) {
    this.opens.push({ sessionId: spec.sessionId, established: !!spec.established, hasReplies: !!spec.hasReplies, ref: spec.ref });
    const provider = this;
    return new class extends ProviderSession {
      async send({ prompt }) {
        provider.prompts.push({ sessionId: spec.sessionId, prompt });
        return { text: `${provider.id}:ok` };
      }
      async currentModel() {
        return { model: spec.model.model };
      }
    }();
  }
}

function openWithBotkins(
  dir,
  settings,
  {
    platform = "linux",
    arch = "x64",
    download = true,
    onPath = async () => null,
    versionOf = async () => "",
    extraState = {},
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
    dir: join(dir, "botkins-harness", "default", "bin"),
    platform,
    arch,
    download,
    onPath,
    versionOf,
  });
  const mainEngine = new BotkinsEngine({ dataDir: join(dir, "botkins-harness"), install });
  const botkins = new BotkinsHarnessProvider({
    dataDir: join(dir, "botkins-harness"),
    engine: () => ws?.state?.settings?.harnessEngine ?? DEFAULT_HARNESS_ENGINE,
    mainEngine,
  });
  const copilot = new CopilotProvider({ connect: fakeClient().client });
  const codex = new CaptureProvider("codex");
  const providers = new Providers([copilot, codex, botkins]);
  ws = new Workspace(dir, providers, () => {});
  return { ws, botkins, mainEngine, install, providers };
}

test("workspace saved with omp migrates to Botkins when Botkins is downloadable, with only ompMigrated", (t) => {
  for (const [label, settings] of [
    ["picked true", { harness: "omp", harnessPicked: true }],
    ["picked false", { harness: "omp", harnessPicked: false }],
    ["picked omitted", { harness: "omp" }],
  ]) {
    const dir = folder(t);
    const { ws } = openWithBotkins(dir, settings, { download: true });
    assert.equal(ws.state.settings.harness, DEFAULT_HARNESS, label + ": harness migrates to default");
    assert.equal(ws.state.settings.harnessEngine, "botkins", label + ": migrated OMP workspace gets Botkins harness default");
    assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION, label + ": version stamped");
    assert.equal(ws.state.settings.ompMigrated, true, label + ": ompMigrated notice flag is set");
    assert.equal(ws.state.settings.harnessMigrationNotice, undefined, label + ": only one Settings notice is shown");
    // Reloading after migration keeps the notice flag and default harness.
    const { ws: reloaded } = openWithBotkins(dir, undefined, { download: true });
    assert.equal(reloaded.state.settings.harness, DEFAULT_HARNESS, label + ": stays on default after reload");
    assert.equal(reloaded.state.settings.harnessEngine, "botkins", label + ": stays on Botkins harness after reload");
    assert.equal(reloaded.state.settings.ompMigrated, true, label + ": notice persists after reload");
    assert.equal(reloaded.state.settings.harnessMigrationNotice, undefined, label + ": no second notice after reload");
  }

  // Workspaces not on OMP never show the migration notice.
  for (const settings of [undefined, {}, { harness: "botkins", harnessPicked: true }, { harness: "pi", harnessPicked: true }, { harness: "copilot", harnessPicked: true }]) {
    const dir = folder(t);
    if (settings) writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings }));
    const ws = new Workspace(dir, fakeClient().client, () => {});
    assert.equal(ws.state.settings.ompMigrated, undefined, "non-OMP workspace does not set ompMigrated");
  }
});

test("OMP workspace with Botkins unavailable moves to Botkins legacy (unstamped), runs turns, and upgrades later with no second notice", async (t) => {
  const dir = folder(t);
  let localBin = null;
  const { ws, botkins } = openWithBotkins(
    dir,
    { harness: "omp", harnessPicked: true, model: { provider: "codex", model: "m1" } },
    {
      download: false,
      onPath: async () => localBin,
      versionOf: async () => (localBin ? ENGINE.version : ""),
      extraState: {
        bots: starterBots.slice(0, 1),
        chats: [{ id: "c-std", botId: starterBots[0].id, title: "Std", time: 1, messages: [] }],
      },
    },
  );
  t.after(() => botkins.stop());
  assert.equal(ws.state.settings.harness, DEFAULT_HARNESS);
  assert.equal(ws.state.settings.harnessEngine, "legacy");
  assert.equal(ws.state.settings.harnessDefaultsVersion, undefined, "unstamped until Botkins is available");
  assert.equal(ws.state.settings.ompMigrated, true);
  assert.equal(ws.state.settings.harnessMigrationNotice, undefined);

  // Turns run cleanly on the Botkins legacy harness while Botkins is unavailable.
  const enginesUsed = [];
  botkins.openSession = async (spec) => {
    enginesUsed.push(ws.state.settings.harnessEngine);
    return new class extends ProviderSession {
      async send() { return { text: "legacy:ok" }; }
      async currentModel() { return { model: spec.model.model }; }
    }();
  };
  ws.harness.session = async (selection) => ({ model: { model: selection.model, source: "codex" }, inference: { providers: [] } });
  await ws.send("c-std", "Hello on legacy");
  assert.equal(ws.state.runs.at(-1)?.status, "Completed", ws.state.runs.at(-1)?.error);
  assert.ok(enginesUsed.length >= 1 && enginesUsed.every((engine) => engine === "legacy"), "turns ran on legacy engine");

  // Later, a verified local Botkins binary appears: async migration upgrades to Botkins with no second notice.
  localBin = join(dir, "fake-botkins-bin");
  writeFileSync(localBin, "#!/bin/sh\necho 1.0.0\n");
  ws.harnessMigrationPending = true;
  ws.harnessMigrationCheck = null;
  const upgraded = await ws.migrateHarnessDefaults();
  assert.equal(upgraded, true);
  assert.equal(ws.state.settings.harness, DEFAULT_HARNESS);
  assert.equal(ws.state.settings.harnessEngine, "botkins");
  assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.equal(ws.state.settings.ompMigrated, true);
  assert.equal(ws.state.settings.harnessMigrationNotice, undefined, "no second notice queued behind ompMigrated");
  // Dismissing the OMP notice leaves no hidden second notice.
  ws.setPreferences({ ompMigrated: null });
  assert.equal(ws.state.settings.ompMigrated, undefined);
  assert.equal(ws.state.settings.harnessMigrationNotice, undefined);
});

test("saved bots and chats with harness omp (picked or unpicked) migrate to DEFAULT_HARNESS", (t) => {
  const dir = folder(t);
  writeFileSync(
    join(dir, "workspace.json"),
    JSON.stringify({
      bots: [
        { ...starterBots[0], harness: "omp", harnessPicked: true, model: { provider: "copilot", model: "gpt-5", harness: "omp" } },
        { ...starterBots[1], harness: "omp", harnessPicked: false },
      ],
      chats: [
        { id: "c1", botId: starterBots[0].id, title: "One", time: 1, harness: "omp", harnessPicked: true, model: { provider: "copilot", model: "gpt-5", harness: "omp" }, messages: [] },
        { id: "c2", botId: starterBots[1].id, title: "Two", time: 2, harness: "omp", harnessPicked: false, messages: [] },
      ],
      runs: [],
      settings: { harness: "pi", harnessPicked: true },
    }),
  );
  const ws = new Workspace(dir, fakeClient().client, () => {});
  assert.equal(ws.bot(starterBots[0].id).harness, DEFAULT_HARNESS);
  assert.equal(ws.bot(starterBots[0].id).harnessPicked, false);
  assert.equal(ws.bot(starterBots[0].id).model.harness, DEFAULT_HARNESS);
  assert.equal(ws.bot(starterBots[1].id).harness, DEFAULT_HARNESS);
  assert.equal(ws.bot(starterBots[1].id).harnessPicked, false);
  assert.equal(ws.chat("c1").harness, DEFAULT_HARNESS);
  assert.equal(ws.chat("c1").harnessPicked, false);
  assert.equal(ws.chat("c1").model.harness, DEFAULT_HARNESS);
  assert.equal(ws.chat("c2").harness, DEFAULT_HARNESS);
  assert.equal(ws.chat("c2").harnessPicked, false);
  assert.equal(ws.state.settings.ompMigrated, true);
});

test("OMP session and resume records are dropped across chats, forks, group members, and helpers with transcript continuity", async (t) => {
  const dir = folder(t);
  writeFileSync(
    join(dir, "workspace.json"),
    JSON.stringify({
      bots: starterBots.slice(0, 2),
      chats: [
        {
          id: "omp-only",
          botId: starterBots[0].id,
          title: "OMP Only",
          time: 1000,
          established: true,
          sessionProvider: "omp",
          sessionId: "omp-resume-id-1",
          sessionFolder: "/tmp/old-omp",
          sessions: { omp: { ref: "omp-resume-id-1", folder: "/tmp/old-omp", through: 2 } },
          messages: [
            { role: "user", text: "Remember codeword: obsidian" },
            { role: "assistant", text: "Stored codeword obsidian." },
          ],
        },
        {
          id: "botkins-then-omp",
          botId: starterBots[0].id,
          title: "Botkins Then OMP",
          time: 2000,
          established: true,
          sessionId: "multi-harness-sid",
          sessionProvider: "omp",
          sessionFolder: "/tmp/old-omp-folder",
          sessions: {
            botkins: { through: 2, accountPerson: "owner" },
            omp: { ref: "omp-resume-id-2", folder: "/tmp/old-omp-folder", through: 4 },
          },
          messages: [
            { role: "user", text: "Turn 1 on Botkins" },
            { role: "assistant", text: "Reply 1 on Botkins" },
            { role: "user", text: "Turn 2 on OMP: emerald" },
            { role: "assistant", text: "Reply 2 on OMP: emerald" },
          ],
        },
        {
          id: "botkins-folder-then-omp",
          botId: starterBots[0].id,
          title: "Botkins Folder Then OMP",
          time: 2500,
          established: true,
          sessionId: "multi-folder-sid",
          sessionProvider: "omp",
          sessionFolder: "/tmp/old-omp-folder",
          sessions: {
            botkins: { folder: "/work/botkins-folder", through: 2 },
            omp: { ref: "omp-resume-id-3", folder: "/tmp/old-omp-folder", through: 4 },
          },
          messages: [],
        },
        {
          id: "main-chat",
          botId: starterBots[0].id,
          main: true,
          title: "Main",
          time: 3000,
          established: true,
          sessionProvider: "omp",
          sessions: { omp: { ref: "omp-main-ref", through: 2 } },
          messages: [
            { role: "user", text: "Main msg" },
            { role: "assistant", text: "Main reply" },
          ],
          savedForks: {
            f1: {
              established: true,
              sessionProvider: "omp",
              sessionId: "omp-fork-ref",
              sessions: { omp: { ref: "omp-fork-ref", through: 2 } },
              messages: [],
            },
          },
          helpers: {
            [starterBots[1].id]: {
              established: true,
              sessionProvider: "omp",
              sessionId: "omp-helper-ref",
              sessions: { omp: { ref: "omp-helper-ref", through: 2 } },
              messages: [
                { role: "user", text: "Helper ask" },
                { role: "assistant", text: "Helper answer" },
              ],
              routes: {
                r1: {
                  sessionId: "main-chat-team-r1",
                  established: true,
                  sessionProvider: "omp",
                  sessions: { omp: { ref: "omp-route-ref", through: 2 } },
                },
              },
            },
          },
        },
        {
          id: "group-chat",
          group: true,
          botIds: [starterBots[0].id, starterBots[1].id],
          title: "Group",
          time: 4000,
          messages: [
            { role: "user", text: "Group secret: cobalt" },
            { role: "assistant", botId: starterBots[0].id, text: "Noted cobalt." },
          ],
          members: {
            [starterBots[0].id]: {
              seen: 2,
              established: true,
              sessionProvider: "omp",
              sessionId: "omp-member-ref",
              sessions: { omp: { ref: "omp-member-ref", through: 2 } },
            },
          },
        },
      ],
      scopedHelpers: {
        "task:t1:scout": {
          established: true,
          sessionProvider: "omp",
          sessionId: "omp-scoped-ref",
          sessions: { omp: { ref: "omp-scoped-ref", through: 2 } },
          messages: [{ role: "user", text: "Scoped ask" }],
        },
      },
      runs: [],
      settings: { harness: "omp", harnessPicked: true, model: { provider: "codex", model: "m1" } },
    }),
  );

  const codex = new CaptureProvider("codex");
  const botkins = new CaptureProvider("botkins");
  const registry = new Providers([codex, botkins]);
  const ws = new Workspace(dir, registry, () => {});
  // Route codex models through botkins harness without touching real network.
  ws.harness.session = async (selection) => ({ model: { model: selection.model, source: "codex" }, inference: { providers: [] } });

  // 1. All OMP session references are cleanly gone.
  const ompOnly = ws.chat("omp-only");
  assert.equal(ompOnly.sessionProvider, undefined);
  assert.equal(ompOnly.sessionId, undefined);
  assert.equal(ompOnly.sessionFolder, undefined);
  assert.equal(ompOnly.sessions, undefined);
  assert.equal(ompOnly.established, false);
  assert.equal(ompOnly.messages.length, 2);

  const both = ws.chat("botkins-then-omp");
  assert.equal(both.sessions?.omp, undefined);
  assert.deepEqual(both.sessions?.botkins, { through: 2, accountPerson: "owner" });
  assert.equal(both.sessionId, "multi-harness-sid", "shared sessionId is kept when another harness remains");
  assert.equal(both.sessionFolder, undefined, "stale omp sessionFolder is cleared when remaining provider has no folder");
  assert.equal(both.sessionProvider, "botkins");
  assert.equal(both.established, true);

  const withFolder = ws.chat("botkins-folder-then-omp");
  assert.equal(withFolder.sessions?.omp, undefined);
  assert.equal(withFolder.sessionId, "multi-folder-sid", "sessionId kept on folder-backed multi-harness holder");
  assert.equal(withFolder.sessionFolder, "/work/botkins-folder", "sessionFolder restored from remaining provider");
  assert.equal(withFolder.sessionProvider, "botkins");
  assert.equal(withFolder.established, true);

  const mainChat = ws.chat("main-chat");
  assert.equal(mainChat.sessions, undefined);
  assert.equal(mainChat.savedForks.f1.sessionProvider, undefined);
  assert.equal(mainChat.savedForks.f1.sessionId, "omp-fork-ref", "Main chat fork sessionId stays isolated from chat.id");
  assert.equal(mainChat.savedForks.f1.sessions, undefined);
  assert.equal(mainChat.helpers[starterBots[1].id].sessionProvider, undefined);
  assert.equal(mainChat.helpers[starterBots[1].id].sessions, undefined);
  assert.equal(mainChat.helpers[starterBots[1].id].routes.r1.sessionId, "main-chat-team-r1", "route key is preserved");
  assert.equal(mainChat.helpers[starterBots[1].id].routes.r1.sessionProvider, undefined);
  assert.equal(mainChat.helpers[starterBots[1].id].routes.r1.sessions, undefined);

  const groupChat = ws.chat("group-chat");
  assert.equal(groupChat.members[starterBots[0].id].sessionProvider, undefined);
  assert.equal(groupChat.members[starterBots[0].id].sessionId, undefined);
  assert.equal(groupChat.members[starterBots[0].id].sessions, undefined);
  assert.equal(groupChat.members[starterBots[0].id].seen, 2);

  // Scoped helpers (e.g. task/epic/project teammate sessions) are also cleaned cleanly.
  const scopedHelpers = {
    "scope-task-t1-team-scout": {
      established: true,
      sessionProvider: "omp",
      sessionId: "omp-scoped-ref",
      sessions: { omp: { ref: "omp-scoped-ref", through: 2 } },
      messages: [{ role: "user", text: "Scoped ask" }],
    },
  };
  assert.equal(migrateChatSessions(ws.state.chats, "codex", scopedHelpers), true);
  assert.equal(scopedHelpers["scope-task-t1-team-scout"].sessionProvider, undefined);
  assert.equal(scopedHelpers["scope-task-t1-team-scout"].sessionId, undefined);
  assert.equal(scopedHelpers["scope-task-t1-team-scout"].sessions, undefined);
  assert.equal(scopedHelpers["scope-task-t1-team-scout"].established, false);
  assert.equal(migrateChatSessions(ws.state.chats, "codex", scopedHelpers), false, "second pass is idempotent");

  // 2. Next turn on omp-only continues on botkins with the saved Botkins transcript history.
  await ws.send("omp-only", "What was the codeword?");
  const firstRun = ws.state.runs.find((r) => r.chatId === "omp-only");
  assert.equal(firstRun?.status, "Completed", firstRun?.error);
  assert.equal(botkins.prompts.length, 1);
  assert.match(botkins.prompts[0].prompt, /obsidian/, "OMP-only chat hands full saved transcript to default harness");
  assert.equal(ompOnly.sessions?.botkins?.through, 4);

  // 3. Next turn on botkins-then-omp resumes botkins session and catches up only the missed OMP turn.
  await ws.send("botkins-then-omp", "What happened on turn 2?");
  assert.equal(botkins.prompts.length, 2);
  assert.match(botkins.prompts[1].prompt, /emerald/, "missed OMP turn is handed to resumed botkins session");
  assert.doesNotMatch(botkins.prompts[1].prompt, /Turn 1 on Botkins/, "turns already seen by botkins are not duplicated");

  // 4. Next group turn catches up member from saved group transcript.
  await ws.send("group-chat", "@" + starterBots[0].name + " recall the secret");
  const groupPrompt = botkins.prompts.find((p) => p.sessionId.startsWith("group-chat"));
  assert.ok(groupPrompt, "group member ran on botkins");
  assert.match(groupPrompt.prompt, /cobalt/, "group member received prior group transcript");

  // Direct helper unit check: repeated call is idempotent.
  assert.equal(migrateChatSessions(ws.state.chats, "codex", ws.state.scopedHelpers), false);
});

test("existing data/omp directory is untouched on migration and new installs never create data/omp or register omp", async (t) => {
  const dir = folder(t);
  const ompDir = join(dir, "omp");
  mkdirSync(ompDir, { recursive: true });
  writeFileSync(join(ompDir, "keep-me.txt"), "user data stays");
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: [], chats: [], runs: [], settings: { harness: "omp", harnessPicked: true } }));

  const runtime = await createRuntime({
    host: headlessHost({ version: "1" }),
    dataDir: dir,
    trial: true,
    link: { port: 0, announce: false },
  });
  t.after(() => runtime.stop());

  assert.equal(existsSync(join(ompDir, "keep-me.txt")), true, "existing data/omp must not be deleted");
  assert.equal(readFileSync(join(ompDir, "keep-me.txt"), "utf8"), "user data stays");
  assert.equal(runtime.providers.byId.has("omp"), false, "runtime does not register omp provider");
  assert.equal(runtime.providers.byId.has("pi"), true, "runtime still registers pi provider");
  const harnesses = await runtime.handlers.harnesses();
  assert.equal(harnesses.some((h) => h.id === "omp"), false, "harnesses() omits omp");
  assert.equal(harnesses.some((h) => h.id === "pi"), true, "harnesses() retains pi");

  // A fresh install does not create data/omp.
  const freshDir = folder(t);
  const fresh = await createRuntime({
    host: headlessHost({ version: "1" }),
    dataDir: freshDir,
    trial: true,
    link: { port: 0, announce: false },
  });
  t.after(() => fresh.stop());
  assert.equal(existsSync(join(freshDir, "omp")), false, "new install does not create data/omp");
});

test("wire compatibility: harnessField and setPreferences/changeSettings map omp to default without throwing and reject unknown values", async (t) => {
  assert.deepEqual(HARNESSES, ["botkins", "pi", "provider", "copilot"]);
  assert.equal(HARNESSES.includes("omp"), false);
  assert.equal(HARNESSES.includes("pi"), true);
  assert.equal(harnessField("omp"), DEFAULT_HARNESS);

  const mapped = changeSettings(defaultSettings, { harness: "omp" });
  assert.equal(mapped.harness, DEFAULT_HARNESS);
  assert.equal(mapped.harnessPicked, false);
  assert.equal(mapped.ompMigrated, true);

  // Explicit choice of another harness or harnessEngine clears the migration notice.
  const switched = changeSettings(mapped, { harness: "pi" });
  assert.equal(switched.harness, "pi");
  assert.equal(switched.harnessPicked, true);
  assert.equal(switched.ompMigrated, undefined);
  const switchedEngine = changeSettings(mapped, { harnessEngine: "legacy" });
  assert.equal(switchedEngine.harnessEngine, "legacy");
  assert.equal(switchedEngine.harnessEnginePicked, true);
  assert.equal(switchedEngine.ompMigrated, undefined);

  // On pre-v1 settings, changeSettings("omp") does not force Botkins or stamp version unconditionally.
  const preV1 = changeSettings({ ...defaultSettings, harness: "pi", harnessPicked: true, harnessEngine: "legacy", harnessDefaultsVersion: undefined }, { harness: "omp" });
  assert.equal(preV1.harness, DEFAULT_HARNESS);
  assert.equal(preV1.harnessPicked, false);
  assert.equal(preV1.harnessEngine, "legacy");
  assert.equal(preV1.harnessDefaultsVersion, undefined);
  assert.equal(preV1.ompMigrated, true);

  // Other unknown harness strings still fail validation.
  for (const bad of ["bogus", "opencode", "", "OMP", 42]) {
    assert.throws(() => changeSettings(defaultSettings, { harness: bad }), /Choose a harness/);
  }

  // Workspace.setPreferences maps incoming "omp" cleanly without interrupting an active turn,
  // and promotes to Botkins only when Botkins is available on this host.
  const dir = folder(t);
  const { ws } = openWithBotkins(dir, { harness: "pi", harnessPicked: true, harnessEngine: "legacy", harnessEnginePicked: false }, { download: true });
  ws.active.set("in-flight-chat", { abort() { assert.fail("setPreferences must not interrupt an active turn"); } });
  ws.setPreferences({ harness: "omp" });
  assert.equal(ws.state.settings.harness, DEFAULT_HARNESS);
  assert.equal(ws.state.settings.harnessEngine, "botkins");
  assert.equal(ws.state.settings.harnessDefaultsVersion, HARNESS_DEFAULTS_VERSION);
  assert.equal(ws.state.settings.ompMigrated, true);
  assert.equal(ws.state.settings.harnessMigrationNotice, undefined);
  ws.active.delete("in-flight-chat");

  const unavailableDir = folder(t);
  const { ws: wsNoBotkins, botkins: botkinsNoBotkins } = openWithBotkins(
    unavailableDir,
    { harness: "pi", harnessPicked: true, harnessEngine: "legacy", harnessEnginePicked: false },
    { download: false },
  );
  t.after(() => botkinsNoBotkins.stop());
  wsNoBotkins.setPreferences({ harness: "omp" });
  assert.equal(wsNoBotkins.state.settings.harness, DEFAULT_HARNESS);
  assert.equal(wsNoBotkins.state.settings.harnessEngine, "legacy");
  assert.equal(wsNoBotkins.state.settings.harnessDefaultsVersion, undefined);
  assert.equal(wsNoBotkins.state.settings.ompMigrated, true);
});

test("older host reporting omp is hidden by shared desktop/phone harness helpers", async () => {
  assert.equal(OMP_MIGRATED_NOTICE, NOTICE);
  assert.deepEqual([...KNOWN_HARNESS_IDS], ["botkins", "provider", "copilot", "pi"]);
  assert.equal(isKnownHarness("omp"), false);
  assert.equal(isKnownHarness("pi"), true);
  assert.equal(isKnownHarness("botkins"), true);
  assert.deepEqual(
    visibleHarnessPrograms([
      { id: "pi", name: "Pi", installed: true },
      { id: "omp", name: "OMP", installed: false },
    ]).map((program) => program.id),
    ["pi"],
  );
  const prefsSource = readFileSync(join(DESKTOP_ROOT, "src/Preferences.tsx"), "utf8");
  assert.ok(prefsSource.includes("visibleHarnessPrograms"), "Desktop Settings filters older-host harness programs");
  assert.doesNotMatch(prefsSource, /id:\s*"omp"/, "Desktop Settings does not offer omp");
  assert.match(prefsSource, /id:\s*"pi"/, "Desktop Settings retains Pi");
  const settingsSource = readFileSync(join(DESKTOP_ROOT, "src/Settings.tsx"), "utf8");
  assert.ok(settingsSource.includes("OMP_MIGRATED_NOTICE"), "Desktop Settings renders the OMP migration notice");
  const mobileHarnessSource = readFileSync(join(REPO_ROOT, "mobile/src/features/settings/Harness.tsx"), "utf8");
  assert.ok(mobileHarnessSource.includes("visibleHarnessPrograms"), "Phone Settings filters older-host harness programs");
  assert.ok(mobileHarnessSource.includes("OMP_MIGRATED_NOTICE"), "Phone Settings renders the OMP migration notice");
  const mobileSettingsSource = readFileSync(join(REPO_ROOT, "mobile/src/features/settings/Settings.tsx"), "utf8");
  assert.ok(mobileSettingsSource.includes("OMP_MIGRATED_NOTICE"), "Phone Settings home renders the OMP migration notice");
});

test("repo-wide grep guard: no user-facing string mentions OMP outside the migration notice and data/omp removal note", () => {
  const userFacingRoots = [
    join(DESKTOP_ROOT, "src"),
    join(DESKTOP_ROOT, "cli"),
    join(DESKTOP_ROOT, "desktop/terminal"),
    join(DESKTOP_ROOT, "desktop/skills/how-to-botkins/faq.json"),
    join(DESKTOP_ROOT, "desktop/usage.mjs"),
    join(DESKTOP_ROOT, "desktop/generated/usage-export-doc.mjs"),
    join(DESKTOP_ROOT, "desktop/providers/keyed"),
    join(DESKTOP_ROOT, "README.md"),
    join(DESKTOP_ROOT, "docs"),
    join(REPO_ROOT, "docs"),
    join(REPO_ROOT, "mobile/src"),
    join(REPO_ROOT, "mobile/targets"),
    join(REPO_ROOT, "mobile/README.md"),
  ];
  const allow = (rel, line) => {
    // Allowed 1: exact migration notice constant and flag/filtering logic.
    if (line.includes(NOTICE)) return true;
    if (/\b(ompMigrated|OMP_MIGRATED_NOTICE)\b/.test(line)) return true;
    // Allowed 2: data/omp safe-to-remove documentation note.
    if (/data\/omp/i.test(line) && /(safe to (delete|remove)|untouched)/i.test(line)) return true;
    // Allowed 3: non-user-facing code filtering/normalizing retired "omp" from older hosts or comments on types.
    if (
      (rel === "desktop/src/shared/harness.ts" ||
        rel === "mobile/src/features/settings/harnessChoices.ts" ||
        rel === "desktop/desktop/terminal/control-prefs.mjs" ||
        rel === "desktop/src/types.ts" ||
        rel === "mobile/src/link/types.ts") &&
      (line.includes('!== "omp"') || line.includes('=== "omp"') || /^\s*(\/\/|\/?\*)/.test(line))
    ) {
      return true;
    }
    return false;
  };

  const violations = [];
  const walk = (target) => {
    if (!existsSync(target)) return;
    if (statSync(target).isDirectory()) {
      for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        walk(join(target, entry.name));
      }
      return;
    }
    if (!/\.(json|md|mjs|js|ts|tsx|swift|html|css|txt)$/.test(target)) return;
    const rel = relative(REPO_ROOT, target).replace(/\\/g, "/");
    const lines = readFileSync(target, "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (/\bomp\b/i.test(line) && !allow(rel, line)) {
        violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  };
  for (const root of userFacingRoots) walk(root);
  assert.deepEqual(violations, [], "Unexpected user-facing OMP mentions:\n" + violations.join("\n"));
});
