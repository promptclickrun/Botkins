// A real supervisor, workspace, Link and harness on one disposable root. This driver uses only
// the local owner command line. The paired-device comparison lives under bench/.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";

import { buildMacTools, isolatedEnv, privateArtifact, roleCommand, sandboxProfile } from "./bench/macos.mjs";
import { MODEL, prompt, reply, startFixture } from "./bench/fixture.mjs";
import { ENGINE } from "../../../desktop/desktop/providers/botkins/default/install.mjs";
import { recovery, scenario } from "./recovery.mjs";
import { observeIdle } from "./idle.mjs";
import { hostRole } from "./bench/release.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const provider = "openai-api";
const choice = { provider, model: MODEL };
const exec = promisify(execFile);
const seconds = 30_000;

async function until(description, probe, limit = seconds) {
  const deadline = performance.now() + limit;
  while (performance.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await sleep(55);
  }
  throw new Error("Timed out waiting for " + description);
}

export function isolatedHost(root, program, engine, { following = false } = {}) {
  const env = { ...isolatedEnv(root), BOTKINS_HOST_ROOT: root, BOTKINS_KEY_SOURCE: "file",
    BOTKINS_RESOURCES: join(repo, "desktop"),
    BOTKINS_ENABLE_FOLLOWING: following ? "1" : "0",
    ...(process.env.BK_TRACE ? { RUST_BACKTRACE: "1" } : {}),
    BOTKINS_PROVIDERS: "openai-api,botkins", BOTKINS_LOG: "warn" };
  const bin = join(root, "data/botkins-harness/default/bin", ENGINE.version);
  // This run exercises the shipped price table. Keep even a refresh attempt off the network.
  mkdirSync(join(root, "data/pricing"), { recursive: true });
  writeFileSync(join(root, "data/pricing/meta.json"), JSON.stringify({ fetchedAt: Date.now() }));
  mkdirSync(bin, { recursive: true });
  symlinkSync(engine, join(bin, "opencode"));
  const profile = sandboxProfile(root, repo, [program, engine]);
  const { bind } = buildMacTools(root, env);
  const options = { cwd: root, env };
  const command = (...args) => ["-p", profile, program, ...args];
  let child, exited;
  async function ctl(...args) {
    try {
      const { stdout } = await exec("/usr/bin/sandbox-exec", command(...args), {
        ...options, timeout: seconds, maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch (error) {
      const lines = (error.stderr || "command failed").trim().split("\n");
      const cause = (lines.find(line => line.startsWith("Error: ")) ?? lines.at(-1)).slice(0, 190);
      throw new Error(args.slice(0, 2).join(" ") + " failed: " + cause);
    }
  }
  function rolePid(role) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const children = spawnSync("/usr/bin/pgrep", ["-P",String(child.pid)], { encoding:"utf8" });
    if (children.status !== 0) return;
    for (const id of children.stdout.trim().split(/\s+/)) {
      const ps = spawnSync("/bin/ps", ["-ww","-p",id,"-o","ppid=,command="], {encoding:"utf8"});
      const [, parent, argv] = /^\s*(\d+)\s+(.+)$/.exec(ps.stdout.trim()) ?? [];
      if (ps.status === 0 && Number(parent) === child.pid && hostRole(argv, program, root) === role) {
        assert.equal(roleCommand(root, child.pid, id), argv, "Sandbox role arguments must match the supervised process");
        return Number(id);
      }
    }
  }
  return {
    ctl,
    killRole(role) {
      const pid = rolePid(role);
      assert.ok(pid > 1 && pid === rolePid(role), "Cannot identify this fixture's " + role);
      process.kill(pid, "SIGKILL");
      return pid;
    },
    async replaced(role, old) {
      await until("new " + role, async () => {
        const pid = rolePid(role);
        return pid && pid !== old && (await ctl("status").catch(() => null))?.harness;
      });
    },
    saved(id) {
      assert.match(id, /^[a-zA-Z0-9_-]+$/);
      const db = spawnSync("/usr/bin/sqlite3", ["-readonly", join(root,"data/workspace.db"),
        "SELECT count(*) FROM runs WHERE id='" + id + "' AND status='Working' AND json_extract(data,'$.recovery') IS NOT NULL"], {encoding:"utf8"});
      return db.stdout?.trim() === "1";
    },
    schedules(bot) {
      assert.match(bot, /^[a-zA-Z0-9_-]+$/);
      const db = spawnSync("/usr/bin/sqlite3", ["-readonly", join(root, "data/workspace.db"),
        "SELECT json_group_array(json_object('chat',chats.id,'enabled',routines.enabled)) " +
        "FROM chats JOIN routines ON routines.chat_id=chats.id WHERE chats.bot_id='" + bot +
        "' AND json_extract(routines.data,'$.proactive')=1"], { encoding:"utf8" });
      if (db.status && /database is locked/.test(db.stderr)) return [];
      assert.equal(db.status, 0, "Could not read the fixture routine table");
      return JSON.parse(db.stdout);
    },
    settled(id, status, ending, reads = 0) {
      assert.match(id, /^[a-zA-Z0-9_-]+$/);
      const db = spawnSync("/usr/bin/sqlite3", ["-readonly", join(root, "data/workspace.db"),
        "SELECT json_array(status,json_extract(data,'$.ending'),json_type(data,'$.recovery') IS NULL," +
        "(SELECT count(*) FROM run_steps WHERE run_id=runs.id AND name='read' AND status='Done')) " +
        "FROM runs WHERE id='" + id + "'"], { encoding:"utf8" });
      if (db.status !== 0 || !db.stdout.trim()) return false;
      const [actual, outcome, cleared, completed] = JSON.parse(db.stdout);
      return actual === status && (!ending || outcome === ending) && cleared === 1 && completed === reads;
    },
    call: (name, ...args) => ctl("call", name, JSON.stringify(args)),
    view: (chat, last = 12) => ctl("show", "streams", "requests", "steerable", "queued", "--chat", chat, "--last", String(last)),
    async start() {
      child = spawn("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/env", `DYLD_INSERT_LIBRARIES=${bind}`,
        `BK_BENCH_ROLE_ROOT=${root}`, `BK_BENCH_ROLE_EXE=${program}`, program, "run", "--tied", "--link-port", "0"],
        { ...options, stdio: ["pipe","ignore","pipe"] });
      child.stdin.on("error", () => {});
      exited = once(child, "exit");
      let errors = "";
      child.stderr.on("data", data => {
        errors = (errors + data).slice(-1200);
        if (process.env.BK_TRACE) {
          for (const line of data.toString().split("\n")) {
            if (/panicked at|stack overflow|^\s*\d+: (?:<)?bk_|: .* (exited|died)|^fatal runtime error/.test(line)) {
              console.error(line.slice(0, 200));
            }
          }
        }
      });
      await until("the workspace and harness", async () => {
        if (child.exitCode !== null) throw new Error("The host exited during startup: " + errors);
        return (await ctl("status").catch(() => null))?.harness;
      });
      const status = await ctl("status");
      assert.equal(status.dataDir, join(root, "data"));
      for (const role of ["workspace", "harness", "link"]) {
        await until("supervised " + role + " arguments", () => rolePid(role));
      }
      return child.pid;
    },
    async stop() {
      if (!child) return;
      if (child.exitCode === null && !child.signalCode) {
        await ctl("stop").catch(() => child.kill("SIGTERM"));
        const timeout = setTimeout(() => child.kill("SIGTERM"), 8000);
        try { await exited; } finally { clearTimeout(timeout); }
      }
      child = null;
    },
  };
}

async function features(host, bot, script) {
  const { call, ctl } = host;
  const checkHarness = async () => {
    const { settings } = await ctl("show", "settings");
    assert.equal(settings.harness, "botkins");
    assert.equal(settings.harnessEngine, "botkins");
    assert.deepEqual(settings.harnessOptions, ["botkins"]);
  };
  await checkHarness();
  for (const patch of [{ harness: "copilot" }, { harness: "provider" }, { harness: "pi" },
    { harnessEngine: "legacy" }, { harnessEngine: "standard" }]) {
    // An older app may send one: it is no error, and nothing changes.
    await call("setPreferences", patch);
  }
  await checkHarness();
  assert.equal(typeof (await call("phoneLink")).enabled, "boolean");
  // Keep the owner line in every continuation independent of this Mac's
  // Bonjour name, which can change while the workspace is starting up.
  await call("renamePhoneLinkComputer", "Fixture computer");
  assert.ok(Object.hasOwn(await ctl("show", "macTools"), "macTools"));
  assert.ok(Array.isArray(await call("localVoiceModels")));
  assert.deepEqual(await call("nodeAuditLog"), []);
  const before = await call("nodeConvertStatus");
  const inventory = await call("nodeConvertInspect");
  assert.equal(inventory.suggestedName, "Fixture computer");
  assert.ok(inventory.bots.some(row => row.id === bot));
  assert.deepEqual(inventory.targets, []);
  const actions = inventory.bots.map(row => ({ botId: row.id, action: "keep" }));
  const plan = await call("nodeConvertPlan", { botActions: actions });
  assert.equal(plan.nodeName, inventory.suggestedName);
  await assert.rejects(call("nodeConvertPlan", { nodeName: "", botActions: actions }), /Give this node host a name/);
  assert.deepEqual((await call("nodeConvertStatus")).jobs, before.jobs);
  assert.deepEqual((await call("nodeConvertInspect")).bots, inventory.bots);
  console.log("Passed conversion inventory and plan with no changes to bots or jobs");
  const profile = await call("botProfile", bot);
  const previous = profile.files.find(row => row.file === "IDENTITY.md").text;
  const identity = "Scenario [voice-digest]. Robin keeps a notebook about the woodland trail.";
  await call("setBotProfile", bot, "IDENTITY.md", previous, identity);
  const dirty = await call("botVoiceContext", bot);
  assert.ok(dirty.stale && dirty.sourceKeys.includes("IDENTITY.md"));
  const brief = await call("rebuildBotVoiceContext", bot);
  assert.ok(brief.rebuilt && !brief.stale && brief.body.includes("woodland trail"), brief.lastError ?? "Missing voice digest");
  assert.equal(script.seen("voice-digest").length, 1);
  console.log("Passed voice context rebuild through the workspace and Next");
  console.log("Passed Link, Mac tools, voice model list and Node audit");
  assert.ok((await call("skills")).skills.some(skill => skill.name === "how-to-botkins"));
  await call("setBotIntegrations", bot, { skillsOff: [], mcpOff: [] });
  await assert.rejects(call("setBotIntegrations", "absent", { skillsOff: [] }));
  const probe = await call("botMemoryImportConnectors", bot);
  assert.equal(probe.available, false);
  assert.deepEqual([probe.mail, probe.calendar], [[], []]);
  await assert.rejects(call("botMemoryImportConnectors", "absent"));
  await assert.rejects(call("pickMemoryImportZip"), /Choosing a file or folder is not available on this host/);
  // Both routes must refuse before discovering or starting a device.
  await assert.rejects(call("simulators.list", {}), /Device simulators are disabled/);
  await assert.rejects(call("simulators.open", { chatId: "missing" }), /Device simulators are turned off/);
  // The fixture excludes Claude. A settings read must not start a CLI or require a sign-in.
  const artifacts = await call("claudeArtifacts.status", true);
  assert.equal(artifacts.available, false);
  assert.deepEqual(artifacts.grants, []);
  const granted = await call("claudeArtifacts.setBotApproval", bot, true);
  assert.deepEqual(granted.grants.map(entry => entry.botId), [bot]);
  const ownChat = await call("createChat", bot);
  await call("clearApprovals", ownChat);
  assert.equal((await call("claudeArtifacts.status")).grants.length, 1);
  await call("clearApprovals");
  assert.deepEqual((await call("claudeArtifacts.status")).grants, []);
  console.log("Passed skills, import discovery and chat versus workspace artifact approvals");
  assert.deepEqual(await call("avatars.list", {}), []);
  assert.ok(Array.isArray(await call("installedFaces")));
  await assert.rejects(call("chat.saveWidget", {}));
  await assert.rejects(call("market.recipeDraftPreview", false));
  console.log("Passed image inventory and rejection of invalid widget and recipe inputs");
  assert.equal((await call("walletProfile")).revision, 0);
  assert.deepEqual(await call("linkWalletAudit"), []);
  assert.ok((await call("appInfo")).version);
  assert.equal((await call("telemetryStatus")).trial, true);
  assert.ok(Object.hasOwn(await call("workspaceStats"), "automation"));
  console.log("Passed empty wallet, application information, trial privacy and storage statistics");
  assert.deepEqual((await call("hostResources")).jobs, []);
  await assert.rejects(call("mcpApps.view", "missing-chat", "missing-card"));
  console.log("Passed idle command ledger and refusal of an unknown MCP view");
  const todo = { op:"save", id:"todo-000000000001", revision:0, title:"Fixture follow-up", sharedWith:[], remindAt:null };
  const saved = await call("inboxTodos", todo);
  assert.equal(saved.items[0].title, todo.title);
  await assert.rejects(call("inboxTodos", { ...todo, title:"Overwritten" }));
  console.log("Passed Inbox save and stale revision refusal");
  const space = await call("spaces.create", { name:"Synthetic space" });
  assert.equal((await call("spaces.read", space)).id, space);
  const update = await call("setFeedBrief", "Only fixture stories");
  assert.equal(update.changed, true);
  assert.equal(update.queued, false);
  assert.equal((await call("setFeedBrief", "Only fixture stories")).changed, false);
  console.log("Passed space creation and idempotent Feed Brief");

  assert.equal((await call("setBotLearning", bot, { on:false })).on, false);
  assert.equal((await call("botLearning", bot)).on, false);
  await assert.rejects(call("botLearning", "not-a-bot"), /Unknown bot/);
  console.log("Passed per-bot learning opt-out");

  assert.deepEqual(await call("channelsList"), []);
  assert.deepEqual(await call("channelRemoteBots"), []);
  assert.deepEqual(await call("channelNotifyDestinations"), []);
  await assert.rejects(call("channelSetPolicy", "missing", {}), /channel|connection/i);
  console.log("Passed empty channels and refusal of an unknown connection");

  const task = await call("saveTask", { botId:bot, title:" Fixture task ", priority:"high" });
  const status = async () => (await ctl("show", "tasks")).tasks.find(t => t.id === task)?.status;
  assert.equal(await status(), "later");
  await assert.rejects(call("moveTask", task, "working"));
  await call("moveTask", task, "done");
  assert.equal(await status(), "done");
  console.log("Passed task creation, guarded move and completion");

  await call("setPreferences", { proactive: { enabled: true } });
  const active = await call("setBotProactive", bot, { enabled:true, setUp:true, people:{owner:{on:true}}, sweepHours:0, every:60 });
  assert.equal(active.enabled, true);
  const routine = await until("the proactive routine", () => host.schedules(bot).find(s => s.enabled));
  await call("setRoutineEnabled", routine.chat, false);
  await until("paused proactive schedule", () => host.schedules(bot).some(s => !s.enabled));
  await call("setBotProactive", bot, { enabled:false });
  console.log("Passed proactive schedule creation and pause");
  return async () => {
    assert.equal((await call("botVoiceContext", bot)).body, brief.body);
    assert.equal(script.seen("voice-digest").length, 1);
    const todos = (await call("inboxTodos", { op:"list" })).items;
    assert.deepEqual(todos.map(t => [t.id, t.title]), [[todo.id, todo.title]]);
    assert.equal((await call("spaces.read", space)).id, space);
    assert.equal((await call("feedBrief")).text, "Only fixture stories");
    assert.equal((await call("botLearning", bot)).on, false);
    assert.equal(await status(), "done");
    assert.deepEqual(host.schedules(bot), [{chat:routine.chat,enabled:0}]);
    console.log("Passed feature persistence through workspace and supervisor restarts");
  };
}

async function trackMessage({ call, ctl, view }, bot, chat) {
  const shown = async () => (await ctl("show", "improvement")).improvement;
  const { hostId, following } = await shown();
  assert.match(hostId, /^host-/);
  assert.deepEqual(following, []);
  const user = (await view(chat)).messages.find(message => message.role === "user");
  assert.ok(Number.isSafeInteger(user.time));
  const track = {
    version: 1, hostId, type: "track", botId: bot, sourceId: `chat:${chat}:${user.time}`,
    idempotencyKey: "desk", expectedRevision: 0, title: "Fixture read", next: "Review the result",
    nextCheckAt: Date.now() + 3_600_000,
  };
  const receipt = await call("improvementMutate", track);
  assert.equal(receipt.status, "applied");
  const duplicate = await call("improvementMutate", { ...track, idempotencyKey: "phone" });
  assert.deepEqual([duplicate.status, duplicate.reason], ["conflict", "revision"]);
  const before = await shown();
  assert.deepEqual(before.following.map(row => row.matterId), [receipt.targetId]);
  const detail = { version: 1, hostId, type: "matter", matterId: receipt.targetId };
  const original = await call("improvementRead", detail);
  assert.deepEqual([original.type, original.hostId, original.matterId, original.sourceId],
    ["matter", hostId, receipt.targetId, track.sourceId]);
  return async () => {
    assert.deepEqual(await shown(), before);
    assert.deepEqual(await call("improvementMutate", track), receipt);
    assert.deepEqual(await call("improvementRead", detail), original);
    assert.deepEqual(await shown(), before);
    console.log("Passed private follow-up, duplicate refusal and receipt replay after restart");
  };
}

async function exercise(host, folder, readFile, idle) {
  const { call, view, ctl } = host;
  const another = join(folder, "unapproved.txt");
  writeFileSync(another, "unapproved fixture");
  const completed = { path: join(folder, "completed.txt"), contents: randomBytes(16).toString("hex") };
  writeFileSync(completed.path, completed.contents + "\n");
  const script = scenario(another, completed);
  const fixture = await startFixture({ readFile, scenario:script.handle });
  try {
    const pid = await host.start();
    const { methods, missing } = await ctl("methods");
    assert.deepEqual(missing, []);
    for (const name of ["send", "chat.saveWidget", "market.recipeDraftPreview"]) assert.ok(methods.includes(name), name);
    if (!idle) console.log(`Passed strict startup with ${methods.length} registered methods`);
    await call("providerConfigure", provider, { name: "Fixture", api: "completions", baseUrl: fixture.baseUrl });
    const models = await call("models", { provider });
    assert.ok(models.some(row => row.provider === provider && row.id === MODEL), "fixture model is absent");
    await call("setModel", "global", null, choice);
    const bot = await call("addBot", { name: "Fixture bot", role: "Assistant", instructions: "Use only the fixture." });
    const persisted = idle ? null : await features(host, bot, script);
    const chat = await call("createChat", bot);
    await call("renameChat", chat, "Fixture chat");
    const project = await call("createProject", { name: "Fixture", folder });
    await call("setChatProject", chat, project, "default", folder);
    await call("setModel", "chat", chat, choice);
    const phase = { name: "tool", width: 1, peakRequests: 0, turns: [] };
    const turn = fixture.expect(1, phase, 0);
    await call("send", chat, prompt(1));
    let approved, streamed = false;
    await until("the read continuation", async () => {
      const shown = await view(chat);
      const ask = shown.requests?.find(item => item.chatId === chat);
      if (ask && !approved) {
        assert.equal(ask.kind, "permission");
        assert.equal(ask.remember, "reads of this path");
        assert.ok([readFile.path, "sample.txt"].includes(ask.label) && ask.label === ask.preview);
        assert.ok(!ask.group && ask.id && turn.requests === 1);
        approved = ask.id;
        await call("respond", approved, { action: "approve" });
      }
      const text = shown.streams?.[chat];
      if (text && reply(1).startsWith(text) && text !== reply(1)) streamed = true;
      if (shown.run) return false;
      const last = shown.messages.at(-1);
      if (last?.text !== reply(1)) throw new Error("Turn ended early, requests " + turn.requests + ", invalid " + fixture.invalid +
        ", last " + last?.role + ": " + last?.text?.slice(-180));
      return true;
    });
    assert.ok(approved && streamed);
    assert.equal(turn.requests, 2);
    assert.equal(fixture.invalid, 0, "Unexpected model traffic during " + fixture.rejection);
    if (idle) {
      const result = await observeIdle({ ...idle, pid });
      assert.equal(fixture.invalid, 0, "Unexpected traffic during idle");
      console.log(JSON.stringify(result));
      return;
    }
    console.log("Passed streaming and one approved tool continuation");
    const replay = await trackMessage(host, bot, chat);
    await recovery(host, script, async name => {
      const id = await call("createChat", bot);
      await call("renameChat", id, name);
      await call("setChatProject", id, project, "default", folder);
      await call("setModel", "chat", id, choice);
      return id;
    }, until);
    await persisted();
    await replay();
    assert.equal(fixture.invalid, 0, "Unexpected model traffic during " + fixture.rejection);
  } finally {
    await host.stop();
    await fixture.close();
  }
}

async function main() {
  const idle = process.argv[4] === "--idle";
  if (process.platform !== "darwin" || process.argv.length !== (idle ? 5 : 4)) throw new Error("Use macOS and node host.mjs /path/to/botkins-host /path/to/opencode [--idle]");
  const [program, engine] = process.argv.slice(2,4).map(file => realpathSync(file));
  assert.ok(!privateArtifact(program) && !privateArtifact(engine));
  const root = mkdtempSync("/private/tmp/bk-e2e-");
  try {
    const folder = join(root, "project");
    mkdirSync(folder);
    const readFile = { path: join(folder, "sample.txt"), contents: randomBytes(16).toString("hex") };
    writeFileSync(readFile.path, readFile.contents + "\n");
    try { await exercise(isolatedHost(root, program, engine, { following: !idle }), folder, readFile, idle && {root, engine}); }
    catch (error) {
      const db = spawnSync("/usr/bin/sqlite3", ["-readonly", join(root,"data/workspace.db"),
        "SELECT name,status FROM run_steps ORDER BY seq DESC LIMIT 3; SELECT status,json_extract(data, '$.detail') FROM runs ORDER BY created_at DESC LIMIT 3"], {encoding:"utf8"});
      console.error("Synthetic runs", db.stdout?.slice(0,500), db.stderr?.slice(0,120));
      throw error;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1; });
