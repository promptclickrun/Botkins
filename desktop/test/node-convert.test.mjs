// Unit & workflow tests for one-step "Convert this computer to a Node host":
// - Plan builder (move / keep / delete per bot, same-for-all shortcut, typed DELETE confirmation, vault note)
// - Transfer verify-before-delete (checksum/count mismatch leaves source 100% untouched)
// - Idempotent re-run after mid-move interruption / offline target
// - Routine de-duplication (never enabled on both hosts simultaneously; schedules & timezones preserved)
// - Local snapshot + one-click undo (phone link & vault survive; remote rollback or safe local pause)
// - Owner-only remote node control authorization (never in REMOTE_METHODS, team members rejected,
//   approval model + isolated grant scope)
// - CLI `botkins node convert --json` non-interactive mode
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { enabledSkills } from "../desktop/providers/skills.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import {
  botHasContinuityData,
  buildConversionPlan,
  computeBundleManifest,
  CONVERT_SCHEMA_VERSION,
  DELETE_CONFIRM_PHRASE,
  exportBotBundle,
  inspectLocalWorkspace,
  MIGRATION_RECEIPT_VERSION,
  readBackImportedBot,
  receiveMigration,
  runConversion,
  undoConversion,
  verifyTransferReceipt,
} from "../desktop/node-convert.mjs";
import {
  botDailyPath,
  explainTieredMemory,
  ownerBankPath,
  readJsonlFile,
  writeJsonlFile,
} from "../desktop/memory-tier.mjs";
import { appendTrace, buildTraceRecord } from "../desktop/proactive-traces.mjs";
import { REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { remoteNodeControl, remoteNodeStatus } from "../desktop/remote-teamwork.mjs";
import { writeProfile, readProfile } from "../desktop/bot-profile-files.mjs";
import { writeFeedTaste } from "../desktop/feed-upkeep.mjs";
import { main as cliMain } from "../cli/main.mjs";

function makeWorkspace(t) {
  const dir = tempDir(t);
  const ws = new Workspace(dir, fakeClient().client, () => {});
  t.after(() => {
    ws.nodeHost.close();
    ws.hostDispatch.close();
  });
  return { dir, ws };
}

function seedBot(ws, { name, role = "Helper", memory = "", agentsMd = "", routine = null, panel = null, skill = null, projectFolder = null }) {
  const botId = ws.addBot({ name, role, instructions: `You are ${name}.` });
  const mainChat = ws.state.chats.find((c) => c.botId === botId);
  mainChat.messages.push(
    { role: "user", text: `Hello ${name}`, time: 1700000001000 },
    { role: "assistant", text: `Hi from ${name}!`, time: 1700000002000 },
  );
  if (memory) ws.memory.write(botId, memory);
  if (agentsMd) writeProfile(ws, botId, { file: "AGENTS.md", previous: "", text: agentsMd });
  if (routine) {
    mainChat.schedules ??= [];
    mainChat.schedules.push({
      id: "sched-" + botId,
      name: routine.name || "Morning Check",
      prompt: routine.prompt || "Run check",
      cron: routine.cron || "0 9 * * 1-5",
      timezone: routine.timezone || "America/Chicago",
      recurring: true,
      routine: true,
      enabled: routine.enabled !== false,
      nextAt: Date.now() + 3600_000,
    });
  }
  if (panel) {
    ws.state.panels.push({
      id: "panel-" + botId,
      spaceId: "today",
      botId,
      key: panel.key || "daily-brief",
      title: panel.title || "Daily Brief",
      blocks: [{ type: "markdown", text: panel.text || "All clear." }],
      revision: 1,
      updatedAt: Date.now(),
    });
  }
  if (skill) {
    const skillDir = join(ws.dir, "skills", skill.name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), skill.content || `# ${skill.name}\n`);
  }
  if (projectFolder) {
    const projectId = ws.projects.create({ name: projectFolder.name, folder: projectFolder.dir });
    mainChat.projectId = projectId;
  }
  ws.save();
  return botId;
}

function makeDirectPeers(targetWs, { sourcePeer, intercept } = {}) {
  const peerInfo = sourcePeer ?? {
    profileId: "owner-profile",
    serverId: "host-source",
    serverKey: "source-key",
    targetId: "host-target",
    targetKey: "target-key",
    name: "Source Mac",
    targetName: "Target Mac",
    verify: async () => {},
  };
  return {
    available: () => true,
    hosts: async () => [{ serverId: "host-target", name: "Target Mac", pin: "pin-target" }],
    call: async (hostId, operation, payload, pin) => {
      if (intercept) {
        const custom = await intercept(hostId, operation, payload, pin);
        if (custom !== undefined) return custom;
      }
      if (operation === "capabilities") return targetWs.nodeHost.capabilities();
      return targetWs.nodeHost.receive(peerInfo, operation, payload);
    },
  };
}

test("plan builder handles per-bot move/keep/delete, same-for-all shortcut, offline rejection, delete confirmation and vault note", (t) => {
  const { dir, ws } = makeWorkspace(t);
  const projDir = join(dir, "repo");
  mkdirSync(projDir, { recursive: true });
  const moverId = seedBot(ws, {
    name: "Mover",
    memory: "- Remembers deploy scripts",
    agentsMd: "# Mover rules",
    routine: { name: "Standup", cron: "30 8 * * 1-5", timezone: "America/New_York" },
    panel: { key: "status", title: "Status" },
    skill: { name: "deploy-helper" },
    projectFolder: { name: "App Repo", dir: projDir },
  });
  const keeperId = seedBot(ws, { name: "Keeper", memory: "- Local helper" });
  const trashId = seedBot(ws, { name: "TrashBot" });
  const starterBots = ws.state.bots.filter((b) => ![moverId, keeperId, trashId].includes(b.id));

  // Add a fake vault entry (metadata only, secret never transmitted).
  ws.vault.entries["secret-1"] = { label: "Deploy Token", kind: "api-key", owner: "owner", secret: "SUPER-SECRET-VALUE" };
  mkdirSync(join(ws.dir, "wiki"), { recursive: true });
  writeFileSync(join(ws.dir, "wiki", "index.md"), "# Team Wiki\n");

  const onlineHosts = [
    { serverId: "host-target", name: "Studio Mac", role: "standard", online: true, unavailable: false, botCount: 2 },
    { serverId: "host-offline", name: "Sleepy Laptop", role: "standard", online: false, unavailable: true, botCount: 1 },
  ];

  // Inventory never leaks vault secret values.
  const inv = inspectLocalWorkspace(ws);
  assert.equal(inv.shared.vault.count, 1);
  assert.equal(JSON.stringify(inv).includes("SUPER-SECRET-VALUE"), false);

  // Per-bot plan with move + keep + delete.
  const plan = buildConversionPlan(
    ws,
    {
      nodeName: "Mac Mini Node",
      botActions: [
        ...starterBots.map((b) => ({ botId: b.id, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
        { botId: keeperId, action: "keep" },
        { botId: trashId, action: "delete" },
      ],
      requireConfirmation: true,
    },
    onlineHosts,
  );
  // Missing typed DELETE confirmation makes plan invalid when requireConfirmation is true.
  assert.equal(plan.valid, false);
  assert.equal(plan.requiresDeleteConfirmation, true);
  assert.equal(plan.deleteConfirmed, false);
  assert.match(plan.errors[0], /Type DELETE/);

  // With typed DELETE confirmation -> valid with exact counts.
  const confirmed = buildConversionPlan(
    ws,
    {
      nodeName: "Mac Mini Node",
      botActions: [
        ...starterBots.map((b) => ({ botId: b.id, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
        { botId: keeperId, action: "keep" },
        { botId: trashId, action: "delete" },
      ],
      confirmDelete: DELETE_CONFIRM_PHRASE,
      requireConfirmation: true,
    },
    onlineHosts,
  );
  assert.equal(confirmed.valid, true);
  assert.equal(confirmed.counts.moveBots, 1);
  assert.equal(confirmed.counts.keepBots, starterBots.length + 1);
  assert.equal(confirmed.counts.deleteBots, 1);
  assert.equal(confirmed.counts.routinesMoving, 1);
  assert.equal(confirmed.counts.panelsMoving, 1);
  assert.equal(confirmed.counts.vaultEntriesLeftBehind, 1);
  assert.equal(confirmed.counts.wikiPagesKept, inv.shared.wiki.pageCount);
  assert.ok(confirmed.counts.wikiPagesKept >= 1);

  // Offline target host is rejected.
  const offlinePlan = buildConversionPlan(
    ws,
    {
      nodeName: "Mac Mini Node",
      sameForAll: { action: "move", targetHostId: "host-offline" },
    },
    onlineHosts,
  );
  assert.equal(offlinePlan.valid, false);
  assert.match(offlinePlan.errors[0], /offline/i);

  // Same-for-all shortcut applies to every bot, while allowing per-bot override.
  const allMove = buildConversionPlan(
    ws,
    {
      nodeName: "Mac Mini Node",
      sameForAll: { action: "move", targetHostId: "host-target" },
      botActions: [{ botId: keeperId, action: "keep" }],
    },
    onlineHosts,
  );
  assert.equal(allMove.valid, true);
  assert.equal(allMove.counts.keepBots, 1);
  assert.equal(allMove.counts.moveBots, ws.state.bots.length - 1);

  // Exported bot bundle NEVER contains vault secret value.
  const { payload } = exportBotBundle(ws, moverId, { serverId: "host-source", name: "Mac Mini Node" });
  assert.equal(JSON.stringify(payload).includes("SUPER-SECRET-VALUE"), false);
  assert.equal(payload.vaultNote.leftBehindCount, 1);
});

test("a transfer keeps local installs off and scopes new skills to the incoming bot before read-back", async t => {
  const { ws: source } = makeWorkspace(t);
  const { ws: target } = makeWorkspace(t);
  const id = seedBot(source, { name: "Visitor", skill: { name: "travel-notes" } });
  writeFileSync(join(source.dir, "skills", "travel-notes", "SKILL.md"), "---\nname: Travel Notes\n---\nRemember the trip.");
  const notes = { name: "private-notes", description: "Learned", instructions: "Record notes." };
  source.integrations.saveLearnedSkill(source.bot(id), notes);
  source.integrations.saveSkill({ ...notes, description: "Only for Pip", bots: ["pip"] });
  target.integrations.saveSkill({ name: "local-notes", description: "d", instructions: "i", bots: ["pip"] });
  const local = target.integrations.saveServer({ name: "local", url: "https://example.test/mcp", bots: ["pip"] });
  const result = await runConversion(source, {
    nodeName: "Source Node",
    botActions: source.state.bots.map(bot => bot.id === id ? { botId: id, action: "move", targetHostId: "host-target" } : { botId: bot.id, action: "keep" }),
  }, { peers: makeDirectPeers(target) });
  assert.equal(result.job.status, "completed", result.job.error);
  assert.equal(existsSync(join(target.dir, "skills", notes.name)), false, "the active learned skill cannot export Pip's shared copy");
  assert.deepEqual(target.bot(id).skillsOff, ["local-notes"]);
  assert.deepEqual(target.bot(id).mcpOff, [local]);
  assert.deepEqual(target.bot("pip").skillsOff, ["Travel Notes"]);
});

test("two bots moving the same skill can both use it without extending the selection to others", async t => {
  const { ws: source } = makeWorkspace(t);
  const { ws: target } = makeWorkspace(t);
  const ids = ["First", "Second"].map(name => seedBot(source, { name }));
  source.integrations.saveSkill({ name: "trip", description: "Notes", instructions: "Record the trip.", bots: ids });
  writeFileSync(join(source.dir, "skills", "trip", "SKILL.md"), "---\nname: Travel Notes\n---\nRecord the trip.");
  const result = await runConversion(source, {
    nodeName: "Source Node",
    botActions: source.state.bots.map(({ id }) => ids.includes(id) ? { botId: id, action: "move", targetHostId: "host-target" } : { botId: id, action: "keep" }),
  }, { peers: makeDirectPeers(target) });
  assert.equal(result.job.status, "completed", result.job.error);
  const again = new Workspace(target.dir, fakeClient().client, () => {});
  t.after(() => {
    again.nodeHost.close();
    again.hostDispatch.close();
  });
  const later = seedBot(again, { name: "Later" });
  const canUse = id => enabledSkills({ skills: again.integrations.skillsFor(again.bot(id)) }).some(s => s.name === "Travel Notes");
  assert.deepEqual([...ids, "pip", later].map(canUse), [true, true, false, false]);
  const receipt = Object.values(again.nodeHost.imports).find(row => row.targetBotId === ids[1]);
  again.integrations.setBotIntegrations(ids[1], { skillsOff: ["Travel Notes"] });
  assert.throws(() => readBackImportedBot(again, receipt), /access changed/);
});

for (const folder of ["notes", "other-folder"]) test(`a conflicting skill in ${folder} stops the move without changing existing access`, async t => {
  const { ws: source } = makeWorkspace(t);
  const { ws: target } = makeWorkspace(t);
  const id = seedBot(source, { name: "Visitor" });
  const skill = { name: "notes", description: "Notes", instructions: "Record notes." };
  source.integrations.saveSkill({ ...skill, name: folder, bots: [id] });
  if (folder !== skill.name) writeFileSync(join(source.dir, "skills", folder, "SKILL.md"), "---\nname: notes\n---\nTrip notes.");
  target.integrations.saveSkill({ ...skill, bots: ["pip"] });
  const file = join(target.dir, "skills", "notes", "extra.txt");
  writeFileSync(file, "Local notes");
  const result = await runConversion(source, {
    nodeName: "Source Node",
    botActions: source.state.bots.map(bot => bot.id === id ? { botId: id, action: "move", targetHostId: "host-target" } : { botId: bot.id, action: "keep" }),
  }, { peers: makeDirectPeers(target) });
  assert.equal(result.job.status, "failed");
  assert.match(result.job.error, /conflict/i);
  assert.ok(source.bot(id));
  assert.ok(!target.state.bots.some(bot => bot.id === id));
  if (folder !== skill.name) assert.equal(existsSync(join(target.dir, "skills", folder)), false);
  assert.equal(readFileSync(file, "utf8"), "Local notes");
  assert.ok(!target.bot("pip").skillsOff?.includes("notes"));
});

test("transfer verify-before-delete refuses deletion and restores source routines when target checksum mismatches", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const moverId = seedBot(sourceWs, {
    name: "Alpha",
    memory: "- Critical note",
    agentsMd: "# Alpha instructions",
    routine: { name: "Hourly", cron: "0 * * * *", timezone: "UTC" },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== moverId).map((b) => b.id);

  const peers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (op === "migrate.verify") {
        const real = await receiveMigration(targetWs, { serverId: "host-source", name: "Source", verify: async () => {} }, op, payload);
        return {
          ...real,
          verification: { ...real.verification, contentSha256: "0000tampered0000" },
        };
      }
    },
  });

  const result = await runConversion(
    sourceWs,
    {
      nodeName: "Source Node",
      botActions: [
        ...keepIds.map((botId) => ({ botId, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );

  assert.equal(result.job.status, "failed");
  assert.match(result.job.error, /Verification mismatch/i);
  // Source bot was NOT deleted!
  assert.ok(sourceWs.state.bots.some((b) => b.id === moverId));
  assert.equal(sourceWs.memory.read(moverId).trim(), "- Critical note");
  assert.equal(readProfile(sourceWs, moverId, "AGENTS.md"), "# Alpha instructions");
  // Source routine was restored to enabled since transfer did not verify!
  const srcChat = sourceWs.state.chats.find((c) => c.botId === moverId);
  assert.equal(srcChat.schedules[0].enabled, true);
  // Target routine was NEVER activated!
  const tgtBot = targetWs.state.bots.find((b) => b.name === "Alpha");
  const tgtChat = targetWs.state.chats.find((c) => c.botId === tgtBot.id);
  assert.equal(tgtChat.schedules[0].enabled, false);
  // Node host role was NOT turned on while conversion failed.
  assert.equal(sourceWs.nodeHost.enabled, false);
});

test("idempotent re-run after mid-move offline interruption finishes cleanly without duplicating bots", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const bot1Id = seedBot(sourceWs, { name: "BotOne", memory: "- One" });
  const bot2Id = seedBot(sourceWs, {
    name: "BotTwo",
    memory: "- Two",
    routine: { name: "Daily", cron: "0 7 * * *", timezone: "America/Chicago" },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== bot1Id && b.id !== bot2Id).map((b) => b.id);

  let failSecondBot = true;
  let beganCount = 0;
  const peers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (op === "migrate.begin") {
        beganCount++;
        if (failSecondBot && payload.botId === bot2Id) {
          throw Object.assign(new Error("Target offline"), { code: "TEAMWORK_OFFLINE" });
        }
      }
    },
  });

  // First run: BotOne succeeds, BotTwo hits offline target -> pauses cleanly.
  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Mac",
      botActions: [
        ...keepIds.map((botId) => ({ botId, action: "keep" })),
        { botId: bot1Id, action: "move", targetHostId: "host-target" },
        { botId: bot2Id, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(first.job.status, "paused");
  assert.equal(first.job.items.find((i) => i.botId === bot1Id).stage, "done");
  assert.equal(first.job.items.find((i) => i.botId === bot2Id).stage, "failed");
  // BotTwo is still untouched on source with its routine enabled!
  assert.ok(sourceWs.state.bots.some((b) => b.id === bot2Id));
  assert.equal(sourceWs.state.chats.find((c) => c.botId === bot2Id).schedules[0].enabled, true);
  // BotOne is already on target.
  assert.equal(targetWs.state.bots.filter((b) => b.name === "BotOne").length, 1);

  // Target comes back online; resume conversion!
  failSecondBot = false;
  const resumed = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(resumed.job.status, "completed");
  assert.equal(sourceWs.nodeHost.enabled, true);
  assert.equal(sourceWs.nodeHost.online, undefined); // property on view(), not class
  assert.equal(sourceWs.nodeHost.view().online, true);

  // Neither BotOne nor BotTwo is duplicated on target!
  assert.equal(targetWs.state.bots.filter((b) => b.name === "BotOne").length, 1);
  assert.equal(targetWs.state.bots.filter((b) => b.name === "BotTwo").length, 1);
  assert.equal(sourceWs.state.bots.some((b) => b.id === bot1Id || b.id === bot2Id), false);
  // BotTwo's routine is now active on target with timezone preserved!
  const tgtBot2 = targetWs.state.bots.find((b) => b.name === "BotTwo");
  const tgtBot2Chat = targetWs.state.chats.find((c) => c.botId === tgtBot2.id);
  assert.equal(tgtBot2Chat.schedules[0].enabled, true);
  assert.equal(tgtBot2Chat.schedules[0].timezone, "America/Chicago");

  // Re-running a completed job ID is a no-op (strictly idempotent).
  const rerun = await runConversion(sourceWs, { jobId: resumed.job.id }, { peers });
  assert.equal(rerun.job.status, "completed");
  assert.equal(targetWs.state.bots.filter((b) => b.name === "BotOne").length, 1);
  assert.equal(targetWs.state.bots.filter((b) => b.name === "BotTwo").length, 1);
  assert.ok(beganCount >= 2);
});

test("cleaned move preserves activate-only checkpoint when target is absent on resume, then activates once on reconnect", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "ActivateOnlyBot",
    memory: "- Preserved memory",
    agentsMd: "# ActivateOnly rules",
    routine: { name: "Morning Digest", cron: "0 8 * * *", timezone: "America/Chicago", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

  let targetOnline = true;
  let failActivate = true;
  const ops = [];
  let activateSucceeded = 0;
  let bothEnabledObserved = false;
  const checkRoutinesNotDuplicated = () => {
    const srcChat = sourceWs.state.chats.find((c) => c.botId === botId);
    const srcEnabled = Boolean(srcChat?.schedules?.some((s) => s.enabled !== false));
    const tgtBot = targetWs.state.bots.find((b) => b.name === "ActivateOnlyBot");
    const tgtChat = tgtBot ? targetWs.state.chats.find((c) => c.botId === tgtBot.id) : null;
    const tgtEnabled = Boolean(tgtChat?.schedules?.some((s) => s.enabled !== false));
    if (srcEnabled && tgtEnabled) bothEnabledObserved = true;
  };

  const basePeers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (!op.startsWith("migrate.")) return undefined;
      ops.push(op);
      checkRoutinesNotDuplicated();
      if (op === "migrate.activate" && failActivate) {
        throw Object.assign(new Error("Target went offline during activation"), { code: "TEAMWORK_OFFLINE" });
      }
      const res = await receiveMigration(
        targetWs,
        { serverId: "host-source", name: "Source Mac", verify: async () => {} },
        op,
        payload,
      );
      if (op === "migrate.activate") activateSucceeded++;
      checkRoutinesNotDuplicated();
      return res;
    },
  });
  const peers = {
    ...basePeers,
    hosts: async () => (targetOnline ? basePeers.hosts() : []),
  };

  // 1. Initial run verifies on target and removes source bot, then fails during migrate.activate.
  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  checkRoutinesNotDuplicated();
  assert.equal(first.job.status, "paused");
  assert.equal(first.job.items.find((i) => i.botId === botId).stage, "cleaned");
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false, "source bot was already removed");
  assert.equal(targetWs.state.bots.filter((b) => b.name === "ActivateOnlyBot").length, 1);
  assert.equal(
    targetWs.state.chats.find((c) => c.botId === targetWs.state.bots.find((b) => b.name === "ActivateOnlyBot").id).schedules[0].enabled,
    false,
  );
  assert.equal(sourceWs.nodeHost.enabled, false);
  const opsAfterFirstRun = ops.length;

  // 2. Resume while destination host is absent from peer discovery -> must keep "cleaned" checkpoint!
  targetOnline = false;
  const whileAbsent = await runConversion(sourceWs, { resume: true }, { peers });
  checkRoutinesNotDuplicated();
  assert.equal(whileAbsent.job.status, "paused");
  assert.equal(whileAbsent.job.items.find((i) => i.botId === botId).stage, "cleaned");
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false, "source bot must not be recreated");
  assert.equal(ops.length, opsAfterFirstRun, "no migration calls while destination is absent");
  assert.equal(sourceWs.nodeHost.enabled, false);

  // 3. Destination reconnects -> resume only retries migrate.activate and completes cleanly!
  targetOnline = true;
  failActivate = false;
  const resumed = await runConversion(sourceWs, { resume: true }, { peers });
  checkRoutinesNotDuplicated();
  assert.equal(resumed.job.status, "completed");
  assert.equal(resumed.job.items.find((i) => i.botId === botId).stage, "done");
  assert.equal(sourceWs.nodeHost.enabled, true);
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false, "source bot remains absent");

  // Only migrate.activate ran after reconnect — no bundle re-export or re-transfer.
  assert.deepEqual(ops.slice(opsAfterFirstRun), ["migrate.activate"]);
  assert.equal(ops.filter((op) => op === "migrate.begin").length, 1);
  assert.equal(activateSucceeded, 1);
  assert.equal(bothEnabledObserved, false, "routine must never be enabled on both hosts simultaneously");

  // Target bot is present once with data and activated routine intact.
  const tgtBots = targetWs.state.bots.filter((b) => b.name === "ActivateOnlyBot");
  assert.equal(tgtBots.length, 1);
  assert.equal(targetWs.memory.read(tgtBots[0].id).trim(), "- Preserved memory");
  assert.equal(readProfile(targetWs, tgtBots[0].id, "AGENTS.md"), "# ActivateOnly rules");
  assert.match(readProfile(targetWs, tgtBots[0].id, "PROACTIVE_PREFERENCES.md"), /## Never tell me about/, "the new profile files move too");
  const tgtSched = targetWs.state.chats.find((c) => c.botId === tgtBots[0].id).schedules[0];
  assert.equal(tgtSched.enabled, true);
  assert.equal(tgtSched.cron, "0 8 * * *");
  assert.equal(tgtSched.timezone, "America/Chicago");
});

test("verified move preserves verified stage when target is absent on resume, then finishes cleanup and activation without re-exporting", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "VerifiedCheckpointBot",
    routine: { name: "Hourly Check", cron: "0 * * * *", timezone: "UTC", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

  let targetOnline = true;
  const ops = [];
  const basePeers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (!op.startsWith("migrate.")) return undefined;
      ops.push(op);
      return receiveMigration(
        targetWs,
        { serverId: "host-source", name: "Source Mac", verify: async () => {} },
        op,
        payload,
      );
    },
  });
  const peers = {
    ...basePeers,
    hosts: async () => (targetOnline ? basePeers.hosts() : []),
  };

  // Run once, simulating a failure right after verification (source removal blocked by a busy chat).
  const origAssertIdle = sourceWs.agents.assertIdle;
  let blockRemoval = true;
  sourceWs.agents.assertIdle = (...args) => {
    if (blockRemoval) throw new Error("Chat is busy");
    return origAssertIdle.apply(sourceWs.agents, args);
  };

  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(first.job.status, "failed");
  assert.equal(first.job.items.find((i) => i.botId === botId).stage, "verified");
  assert.ok(sourceWs.state.bots.some((b) => b.id === botId));
  const opsAfterVerify = ops.length;

  // Resume while target is absent -> must keep "verified" stage.
  targetOnline = false;
  blockRemoval = false;
  const whileAbsent = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(whileAbsent.job.status, "paused");
  assert.equal(whileAbsent.job.items.find((i) => i.botId === botId).stage, "verified");
  assert.equal(ops.length, opsAfterVerify);

  // Target reconnects -> finishes source cleanup and activates without re-transferring.
  targetOnline = true;
  const resumed = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(resumed.job.status, "completed");
  assert.equal(resumed.job.items.find((i) => i.botId === botId).stage, "done");
  assert.deepEqual(ops.slice(opsAfterVerify), ["migrate.activate"]);
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false);
  const tgtBot = targetWs.state.bots.find((b) => b.name === "VerifiedCheckpointBot");
  assert.equal(targetWs.state.chats.find((c) => c.botId === tgtBot.id).schedules[0].enabled, true);
});

test("resume after busy-chat cleanup failure re-transfers and re-verifies new source messages before deleting", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "BusyChatBot",
    routine: { name: "Hourly Check", cron: "0 * * * *", timezone: "UTC", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);
  const ops = [];
  const peers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (!op.startsWith("migrate.")) return undefined;
      ops.push(op);
      return receiveMigration(targetWs, { serverId: "host-source", name: "Source Mac", verify: async () => {} }, op, payload);
    },
  });

  const origAssertIdle = sourceWs.agents.assertIdle;
  let blockRemoval = true;
  sourceWs.agents.assertIdle = (...args) => {
    if (blockRemoval) throw new Error("Chat is busy");
    return origAssertIdle.apply(sourceWs.agents, args);
  };

  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(first.job.items.find((i) => i.botId === botId).stage, "verified");
  const opsAfterVerify = ops.length;
  // Source routines were restored after the failed cleanup.
  const srcChat = sourceWs.state.chats.find((c) => c.botId === botId);
  assert.equal(srcChat.schedules[0].enabled, true);

  // The busy chat finishes its reply and the person edits an earlier message before resuming.
  srcChat.messages.push({ role: "assistant", text: "Late reply after verification", time: 1700000009000 });
  srcChat.messages[0].text = "Hello BusyChatBot (edited)";
  sourceWs.save();
  const expectedMessages = srcChat.messages.map((m) => ({ role: m.role, text: m.text }));

  blockRemoval = false;
  const resumed = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(resumed.job.status, "completed");
  assert.equal(resumed.job.items.find((i) => i.botId === botId).stage, "done");
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false);
  const resumeOps = ops.slice(opsAfterVerify);
  assert.ok(resumeOps.includes("migrate.commit"), "changed source is re-transferred");
  assert.ok(resumeOps.lastIndexOf("migrate.verify") < resumeOps.indexOf("migrate.activate"), "re-verified before activation");

  const tgtBots = targetWs.state.bots.filter((b) => b.name === "BusyChatBot");
  assert.equal(tgtBots.length, 1);
  const tgtChat = targetWs.state.chats.find((c) => c.botId === tgtBots[0].id);
  assert.deepEqual(
    tgtChat.messages.map((m) => ({ role: m.role, text: m.text })),
    expectedMessages,
  );
  assert.equal(tgtChat.schedules.length, 1);
  assert.equal(tgtChat.schedules[0].enabled, true);
});

test("resume after busy-chat failure replaces destination even when only non-manifest fields changed", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "MetaEditBot",
    routine: { name: "Hourly Check", cron: "0 * * * *", timezone: "UTC", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);
  const peers = makeDirectPeers(targetWs);

  const origAssertIdle = sourceWs.agents.assertIdle;
  let blockRemoval = true;
  sourceWs.agents.assertIdle = (...args) => {
    if (blockRemoval) throw new Error("Chat is busy");
    return origAssertIdle.apply(sourceWs.agents, args);
  };

  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(first.job.items.find((i) => i.botId === botId).stage, "verified");

  // Mutate fields outside manifest.contentSha256 (model, routine enabled flag, and a new run record).
  const srcBot = sourceWs.state.bots.find((b) => b.id === botId);
  const srcChat = sourceWs.state.chats.find((c) => c.botId === botId);
  srcBot.model = "updated-model-id";
  srcChat.schedules[0].enabled = false;
  sourceWs.state.runs.push({ id: "run-after-verify", chatId: srcChat.id, botId, status: "done", at: 1700000010000 });
  sourceWs.save();

  blockRemoval = false;
  const resumed = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(resumed.job.status, "completed");
  assert.equal(resumed.job.items.find((i) => i.botId === botId).stage, "done");

  const tgtBot = targetWs.state.bots.find((b) => b.name === "MetaEditBot");
  assert.ok(tgtBot);
  assert.equal(tgtBot.model, "updated-model-id");
  const tgtChat = targetWs.state.chats.find((c) => c.botId === tgtBot.id);
  assert.equal(tgtChat.schedules[0].enabled, false);
  assert.ok(targetWs.state.runs.some((r) => r.chatId === tgtChat.id && r.at === 1700000010000));
});

test("interrupted replacement invalidates verified checkpoint so reverting source still re-transfers before deleting", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "InterruptedReplaceBot",
    routine: { name: "Hourly Check", cron: "0 * * * *", timezone: "UTC", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

  let dropNextChunk = false;
  const peers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (!op.startsWith("migrate.")) return undefined;
      if (op === "migrate.chunk" && dropNextChunk) {
        dropNextChunk = false;
        const err = new Error("Destination disconnected mid-replace");
        err.code = "TEAMWORK_OFFLINE";
        throw err;
      }
      return receiveMigration(targetWs, { serverId: "host-source", name: "Source Mac", verify: async () => {} }, op, payload);
    },
  });

  const origAssertIdle = sourceWs.agents.assertIdle;
  let blockRemoval = true;
  sourceWs.agents.assertIdle = (...args) => {
    if (blockRemoval) throw new Error("Chat is busy");
    return origAssertIdle.apply(sourceWs.agents, args);
  };

  const first = await runConversion(
    sourceWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(first.job.items.find((i) => i.botId === botId).stage, "verified");

  // Source changes; resume starts replacing target copy (target drops stale copy on migrate.begin),
  // then disconnects on migrate.chunk.
  const srcChat = sourceWs.state.chats.find((c) => c.botId === botId);
  srcChat.messages.push({ role: "assistant", text: "Temporary draft", time: 1700000011000 });
  sourceWs.save();

  blockRemoval = false;
  dropNextChunk = true;
  const interrupted = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(interrupted.job.status, "paused");
  assert.equal(interrupted.job.items.find((i) => i.botId === botId).stage, "failed");
  assert.equal(targetWs.state.bots.some((b) => b.name === "InterruptedReplaceBot"), false);
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), true);

  // Revert source back to its exact original state before resuming again.
  srcChat.messages.pop();
  sourceWs.save();

  const finished = await runConversion(sourceWs, { resume: true }, { peers });
  assert.equal(finished.job.status, "completed");
  assert.equal(finished.job.items.find((i) => i.botId === botId).stage, "done");
  assert.equal(sourceWs.state.bots.some((b) => b.id === botId), false);
  const tgtBot = targetWs.state.bots.find((b) => b.name === "InterruptedReplaceBot");
  assert.ok(tgtBot, "bot must be re-transferred and survive on destination");
  assert.equal(targetWs.state.chats.find((c) => c.botId === tgtBot.id).schedules[0].enabled, true);
});

test("routine de-duplication guarantees a routine is NEVER enabled on both source and target at the same time", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const botId = seedBot(sourceWs, {
    name: "SchedulerBot",
    routine: { name: "Nightly Sync", cron: "15 2 * * *", timezone: "Europe/Berlin", enabled: true },
  });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

  let bothEnabledObserved = false;
  const timeline = [];
  const checkInvariant = (phase) => {
    const srcChat = sourceWs.state.chats.find((c) => c.botId === botId);
    const srcEnabled = Boolean(srcChat?.schedules?.some((s) => s.enabled !== false));
    const tgtBot = targetWs.state.bots.find((b) => b.name === "SchedulerBot");
    const tgtChat = tgtBot ? targetWs.state.chats.find((c) => c.botId === tgtBot.id) : null;
    const tgtEnabled = Boolean(tgtChat?.schedules?.some((s) => s.enabled !== false));
    timeline.push({ phase, srcEnabled, tgtEnabled });
    if (srcEnabled && tgtEnabled) bothEnabledObserved = true;
  };

  const peers = makeDirectPeers(targetWs, {
    intercept: async (_hostId, op, payload) => {
      if (!op.startsWith("migrate.")) return undefined;
      checkInvariant("before:" + op);
      const res = await receiveMigration(
        targetWs,
        { serverId: "host-source", name: "Source", verify: async () => {} },
        op,
        payload,
      );
      checkInvariant("after:" + op);
      return res;
    },
  });

  const result = await runConversion(
    sourceWs,
    {
      nodeName: "Node A",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );

  assert.equal(result.job.status, "completed");
  assert.equal(bothEnabledObserved, false, "Routine was enabled on both hosts simultaneously: " + JSON.stringify(timeline));
  // Verify schedule & timezone survived intact on target and is enabled ONLY on target.
  assert.equal(sourceWs.state.chats.some((c) => c.botId === botId), false);
  const tgtBot = targetWs.state.bots.find((b) => b.name === "SchedulerBot");
  const tgtSched = targetWs.state.chats.find((c) => c.botId === tgtBot.id).schedules[0];
  assert.equal(tgtSched.enabled, true);
  assert.equal(tgtSched.cron, "15 2 * * *");
  assert.equal(tgtSched.timezone, "Europe/Berlin");
});

test("snapshot + one-click undo restores source bots/data, preserves link/vault, and prevents routine double-fire", async (t) => {
  const { ws: sourceWs } = makeWorkspace(t);
  const { ws: targetWs } = makeWorkspace(t);
  const moverId = seedBot(sourceWs, {
    name: "MoveAndUndo",
    memory: "- Restorable memory",
    agentsMd: "# Restorable profile",
    routine: { name: "Digest", cron: "0 8 * * *", timezone: "America/Los_Angeles" },
  });
  const deleteId = seedBot(sourceWs, { name: "DeleteAndUndo", memory: "- Recoverable" });
  const keepIds = sourceWs.state.bots.filter((b) => b.id !== moverId && b.id !== deleteId).map((b) => b.id);

  // Place simulated link/ pairing file & vault.json to confirm neither is touched.
  const linkDir = join(sourceWs.dir, "link");
  mkdirSync(linkDir, { recursive: true });
  writeFileSync(join(linkDir, "paired.json"), '{"phone":"paired-ok"}');
  writeFileSync(join(sourceWs.dir, "vault.json"), '{"encrypted":"untouched"}');

  const peers = makeDirectPeers(targetWs);
  const converted = await runConversion(
    sourceWs,
    {
      nodeName: "Converted Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
        { botId: deleteId, action: "delete" },
      ],
      confirmDelete: DELETE_CONFIRM_PHRASE,
    },
    { peers },
  );

  assert.equal(converted.job.status, "completed");
  assert.ok(converted.job.snapshotPath && existsSync(converted.job.snapshotPath));
  assert.equal(sourceWs.state.bots.some((b) => b.id === moverId), false);
  assert.equal(sourceWs.state.bots.some((b) => b.id === deleteId), false);
  assert.equal(readFileSync(join(linkDir, "paired.json"), "utf8"), '{"phone":"paired-ok"}');
  assert.equal(readFileSync(join(sourceWs.dir, "vault.json"), "utf8"), '{"encrypted":"untouched"}');

  // Undo conversion while target is online -> target routine is rolled back (disabled), source restored!
  const undone = await undoConversion(sourceWs, { peers });
  assert.equal(undone.undone, true);
  assert.equal(sourceWs.nodeHost.enabled, false);
  assert.ok(sourceWs.state.bots.some((b) => b.id === moverId));
  assert.ok(sourceWs.state.bots.some((b) => b.id === deleteId));
  assert.equal(sourceWs.memory.read(moverId).trim(), "- Restorable memory");
  assert.equal(readProfile(sourceWs, moverId, "AGENTS.md"), "# Restorable profile");
  assert.equal(sourceWs.memory.read(deleteId).trim(), "- Recoverable");
  // Link & vault stayed completely intact.
  assert.equal(readFileSync(join(linkDir, "paired.json"), "utf8"), '{"phone":"paired-ok"}');
  assert.equal(readFileSync(join(sourceWs.dir, "vault.json"), "utf8"), '{"encrypted":"untouched"}');
  // Target routine was disabled on rollback so it does NOT run on both hosts!
  const tgtBot = targetWs.state.bots.find((b) => b.name === "MoveAndUndo");
  assert.equal(targetWs.state.chats.find((c) => c.botId === tgtBot.id).schedules[0].enabled, false);
  // Source routine is active again.
  assert.equal(sourceWs.state.chats.find((c) => c.botId === moverId).schedules[0].enabled, true);

  // Also test Undo when target is UNREACHABLE -> source routines for moved bots stay paused to prevent double-fire!
  const converted2 = await runConversion(
    sourceWs,
    {
      nodeName: "Converted Node 2",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
        { botId: deleteId, action: "keep" },
      ],
    },
    { peers },
  );
  assert.equal(converted2.job.status, "completed");
  const undoneOffline = await undoConversion(sourceWs, { peers: { available: () => false } });
  assert.equal(undoneOffline.undone, true);
  assert.equal(undoneOffline.unreachableTargets.length, 1);
  assert.equal(undoneOffline.pausedToPreventDupes.length, 1);
  assert.equal(sourceWs.state.chats.find((c) => c.botId === moverId).schedules[0].enabled, false);
});

test("owner-only remote node control enforces REMOTE_METHODS isolation, approval model, grant isolation, and works while paused", async (t) => {
  // 1. The computer's own node host and conversion are its owner's from any of the owner's own devices ("node-remote-v1",
  // the owner's rule of 2026-12-05), never a member's or a gadget's. Reaching another computer's node host goes through
  // this computer's own Teamwork peers, so those two never go over the Link.
  for (const method of ["nodeRemoteStatus", "nodeRemoteControl"]) assert.equal(REMOTE_METHODS.has(method), false, `${method} must never be in REMOTE_METHODS`);
  const { TEAM_METHODS, OWNER_DEVICE_ONLY, authorize } = await import("../desktop/link/team.mjs");
  const member = { kind: "member", memberId: "m_avery", name: "Avery", groupId: "g_everyone" };
  const team = { members: [{ id: "m_avery", name: "Avery", groupId: "g_everyone" }], groups: [{ id: "g_everyone", name: "Everyone", roleId: "r_admin" }], roles: [{ id: "r_admin", name: "Admin", perms: { agents: [], today: [], skills: [], mcp: [], plugins: [], settings: ["view", "manage"] }, bots: "all" }], invites: [], requests: [], chats: {} };
  for (const method of ["nodeStatus", "nodeSetup", "nodeRename", "nodePause", "nodeShareProject", "nodeRevokeGrant", "nodeDisconnect", "nodeConvertInspect", "nodeConvertPlan", "nodeConvertRun", "nodeConvertStatus", "nodeConvertUndo"]) {
    assert.equal(REMOTE_METHODS.has(method), true, `${method} reaches the computer from its owner's own device`);
    assert.equal(TEAM_METHODS[method], "owner", `${method} is the owner's alone`);
    assert.equal(authorize(member, team, method, []), "Only the owner can do that.");
    assert.ok(OWNER_DEVICE_ONLY.has(method), `${method} is never a gadget's`);
  }

  // 2. Test same-owner remote node control approval, isolated grants, pause/resume/rename/share/unshare/revoke/disconnect.
  const { dir, ws: nodeWs } = makeWorkspace(t);
  const folder = join(dir, "shared-repo");
  mkdirSync(folder, { recursive: true });
  const projectId = nodeWs.projects.create({ name: "Shared Repo", folder });
  nodeWs.nodeHost.setup({ name: "Build Mac" });

  // Pretend a file-listing "Always allow" grant already exists; it must NOT authorize remote node control!
  nodeWs.nodeHost.grants.push({
    id: "file-grant-1",
    scope: "unrelated-node-job-scope",
    sourceHostName: "Owner Laptop",
    sourceBotId: "bot-a",
    sourceBotName: "Scout",
    operation: "project.list_files",
    resourceId: projectId,
    resourceName: "Shared Repo",
    until: null,
    createdAt: Date.now(),
  });

  const peers = makeDirectPeers(nodeWs, {
    sourcePeer: {
      profileId: "owner-profile",
      serverId: "host-owner-laptop",
      serverKey: "laptop-key",
      targetId: "host-node",
      targetKey: "node-key",
      name: "Owner Laptop",
      targetName: "Build Mac",
      verify: async () => {},
    },
  });

  // Read-only status works immediately for same-owner host.
  const st = await remoteNodeStatus(peers, "host-target");
  assert.equal(st.nodeHost.name, "Build Mac");
  assert.equal(st.nodeHost.online, true);

  // Remote pause requires approval -> approve with "remember" (Always allow for pause).
  const pausePromise = remoteNodeControl(peers, "host-target", "pause", {}, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  const pending = nodeWs.interactions.snapshot();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].nodeJob, true);
  assert.match(pending[0].title, /pause node host Build Mac/i);
  nodeWs.interactions.respond(pending[0].id, { action: "remember" }, true, "owner");
  const pauseRes = await pausePromise;
  assert.equal(pauseRes.nodeHost.paused, true);

  // Remote resume MUST work even while the node is paused! Approve once.
  const resumePromise = remoteNodeControl(peers, "host-target", "resume", {}, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  const pendingResume = nodeWs.interactions.snapshot();
  assert.equal(pendingResume.length, 1);
  nodeWs.interactions.respond(pendingResume[0].id, { action: "approve" }, true, "owner");
  const resumeRes = await resumePromise;
  assert.equal(resumeRes.nodeHost.paused, false);

  // Second remote pause uses the saved "Always allow" grant without prompting again!
  const pauseAgain = await remoteNodeControl(peers, "host-target", "pause", {}, { pollMs: 10 });
  assert.equal(pauseAgain.nodeHost.paused, true);
  assert.equal(nodeWs.interactions.snapshot().length, 0);

  // Denied remote rename fails cleanly and does not change the node name.
  const renamePromise = remoteNodeControl(peers, "host-target", "rename", { name: "Hacked" }, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  const pendingRename = nodeWs.interactions.snapshot();
  assert.equal(pendingRename.length, 1);
  nodeWs.interactions.respond(pendingRename[0].id, { action: "deny" }, true, "owner");
  await assert.rejects(renamePromise, /declined/i);
  assert.equal(nodeWs.nodeHost.name, "Build Mac");

  // Remote share + revoke + disconnect succeed when approved.
  const sharePromise = remoteNodeControl(peers, "host-target", "share", { projectId }, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  nodeWs.interactions.respond(nodeWs.interactions.snapshot()[0].id, { action: "approve" }, true, "owner");
  const shareRes = await sharePromise;
  assert.equal(shareRes.nodeHost.sharedProjects.length, 1);

  const revokePromise = remoteNodeControl(peers, "host-target", "revoke", {}, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  nodeWs.interactions.respond(nodeWs.interactions.snapshot()[0].id, { action: "approve" }, true, "owner");
  const revokeRes = await revokePromise;
  assert.equal(revokeRes.nodeHost.grants.length, 0);

  const disconnectPromise = remoteNodeControl(peers, "host-target", "disconnect", {}, { pollMs: 10 });
  await new Promise((r) => setTimeout(r, 30));
  nodeWs.interactions.respond(nodeWs.interactions.snapshot()[0].id, { action: "approve" }, true, "owner");
  const disconnectRes = await disconnectPromise;
  assert.equal(disconnectRes.nodeHost.enabled, false);
});

test("CLI `botkins node convert` works non-interactively with --json, --dry-run, --all keep, and --undo", async (t) => {
  const { ws } = makeWorkspace(t);
  seedBot(ws, { name: "LocalBot" });

  const calls = {
    "node.convert.inspect": async () => ({
      ...inspectLocalWorkspace(ws),
      targets: [],
      suggestedName: "CLI Mac",
    }),
    "node.convert.plan": async (input) => buildConversionPlan(ws, input, []),
    "node.convert.run": async (input) => runConversion(ws, input, { peers: { available: () => false } }),
    "node.convert.undo": async () => undoConversion(ws, { peers: { available: () => false } }),
  };

  const runCli = async (argv) => {
    let stdout = "";
    let stderr = "";
    const code = await cliMain(argv, {
      stdin: { isTTY: false },
      stdout: { write: (s) => void (stdout += s) },
      stderr: { write: (s) => void (stderr += s) },
      client: {
        call: async (method, ...args) => calls[method](...args),
      },
    });
    return { code, stdout, stderr };
  };

  // Dry run with --json
  const dry = await runCli(["node", "convert", "--name", "CLI Mac", "--all", "keep", "--dry-run", "--json"]);
  assert.equal(dry.code, 0);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.valid, true);
  assert.equal(dryJson.counts.keepBots, ws.state.bots.length);
  assert.equal(ws.nodeHost.enabled, false);

  // Execute conversion non-interactively with --yes --json
  const exec = await runCli(["node", "convert", "--name", "CLI Mac", "--all", "keep", "--yes", "--json"]);
  assert.equal(exec.code, 0);
  const execJson = JSON.parse(exec.stdout);
  assert.equal(execJson.job.status, "completed");
  assert.equal(ws.nodeHost.enabled, true);

  // Undo non-interactively with --undo --yes --json
  const undone = await runCli(["node", "convert", "--undo", "--yes", "--json"]);
  assert.equal(undone.code, 0);
  const undoJson = JSON.parse(undone.stdout);
  assert.equal(undoJson.undone, true);
  assert.equal(ws.nodeHost.enabled, false);
});

test("verifyTransferReceipt catches count and checksum mismatches", () => {
  const base = {
    chatCount: 2,
    messageCount: 10,
    routineCount: 1,
    panelCount: 1,
    profileFileCount: 1,
    skillCount: 1,
    pluginCount: 0,
    projectRefCount: 1,
    memoryBytes: 42,
    contentSha256: "abc123",
  };
  assert.equal(verifyTransferReceipt(base, { ...base }).ok, true);
  assert.equal(verifyTransferReceipt(base, { ...base, messageCount: 9 }).ok, false);
  assert.equal(verifyTransferReceipt(base, { ...base, contentSha256: "xyz" }).ok, false);
});

// Exact legacy v1 manifest digest from origin/main (8c875440):
// ordinary messages hash only { role, text, time } (no runId, no traces).
function legacyV1CanonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => legacyV1CanonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${legacyV1CanonicalJson(value[k])}`).join(",")}}`;
}

function legacySha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function legacyV1ContentSha256(bundle) {
  const chats = Array.isArray(bundle.chats) ? bundle.chats : [];
  const panels = Array.isArray(bundle.panels) ? bundle.panels : [];
  const profiles = bundle.profileFiles && typeof bundle.profileFiles === "object" ? bundle.profileFiles : {};
  const skills = Array.isArray(bundle.skills) ? bundle.skills : [];
  const pluginEnablement = Array.isArray(bundle.pluginEnablement) ? bundle.pluginEnablement : [];
  const projectRefs = Array.isArray(bundle.projectRefs) ? bundle.projectRefs : [];
  const memory = typeof bundle.memory === "string" ? bundle.memory : "";
  const feedTaste = typeof bundle.feedTaste === "string" ? bundle.feedTaste.replace(/\r\n/g, "\n").trim() : "";
  const normalized = {
    bot: {
      name: bundle.bot?.name ?? "",
      role: bundle.bot?.role ?? "",
      instructions: bundle.bot?.instructions ?? "",
      summary: bundle.bot?.summary ?? "",
      skillsOff: bundle.bot?.skillsOff ?? [],
      mcpOff: bundle.bot?.mcpOff ?? [],
    },
    profileFiles: Object.fromEntries(
      Object.entries(profiles)
        .filter(([, text]) => typeof text === "string" && text.length > 0)
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    memory: memory.replace(/\r\n/g, "\n").trim(),
    ...(feedTaste && { feedTaste }),
    chats: chats
      .map((chat) => ({
        title: chat.title ?? "",
        main: !!chat.main,
        messages: (chat.messages ?? []).map((msg) => ({
          role: msg.role ?? "",
          text: msg.text ?? "",
          time: msg.time ?? 0,
        })),
        schedules: (chat.schedules ?? []).map((sched) => ({
          name: sched.name ?? "",
          prompt: sched.prompt ?? "",
          cron: sched.cron ?? "",
          timezone: sched.timezone ?? "",
          recurring: !!sched.recurring,
          routine: !!sched.routine,
        })),
      }))
      .sort((a, b) => (a.main === b.main ? a.title.localeCompare(b.title) : a.main ? -1 : 1)),
    panels: panels
      .map((panel) => ({
        key: panel.key ?? "",
        title: panel.title ?? "",
        blocks: panel.blocks ?? [],
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    skills: skills
      .map((skill) => ({
        name: skill.name,
        files: (skill.files ?? []).map((f) => ({ relPath: f.relPath, sha256: legacySha256(f.contentBase64) })).sort((a, b) => a.relPath.localeCompare(b.relPath)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    pluginEnablement: pluginEnablement
      .map((item) => ({ id: item.id, name: item.name, scope: item.scope }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    projectRefs: projectRefs
      .map((ref) => ({ id: ref.id, name: ref.name, folder: ref.folder ?? "" }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  return legacySha256(legacyV1CanonicalJson(normalized));
}

function legacyV1OnlyReceipt(manifest) {
  return {
    chatCount: manifest.chatCount,
    messageCount: manifest.messageCount,
    routineCount: manifest.routineCount,
    panelCount: manifest.panelCount,
    profileFileCount: manifest.profileFileCount,
    skillCount: manifest.skillCount,
    pluginCount: manifest.pluginCount,
    projectRefCount: manifest.projectRefCount,
    memoryBytes: manifest.memoryBytes,
    contentSha256: manifest.contentSha256,
  };
}

test("trace-free migration preserves legacy v1 digest across both host version directions when messages carry runId", async (t) => {
  assert.equal(CONVERT_SCHEMA_VERSION, 2);
  assert.equal(MIGRATION_RECEIPT_VERSION, 2);

  // 1) Digest parity: ordinary chat message with runId matches legacy v1 contentSha256 exactly.
  const { ws: srcWs } = makeWorkspace(t);
  const botId = seedBot(srcWs, {
    name: "OrdinaryRunIdBot",
    memory: "Prefers morning summaries.",
    routine: { name: "Daily Check", cron: "0 8 * * *", timezone: "UTC", enabled: true },
  });
  const srcChat = srcWs.state.chats.find((c) => c.botId === botId);
  srcChat.messages.push({ role: "assistant", text: "Completed regular reply.", time: 1700000005000, runId: "run_chat_42" });
  srcWs.save();

  const exported = exportBotBundle(srcWs, botId);
  assert.equal(exported.manifest.receiptVersion, MIGRATION_RECEIPT_VERSION);
  assert.equal(exported.manifest.traceCount, 0);
  assert.equal(exported.manifest.proactiveCardRefCount, 0);
  assert.equal(exported.manifest.requiresExtendedReceipt, false);
  assert.equal(exported.manifest.contentSha256, legacyV1ContentSha256(exported.payload), "v1 contentSha256 matches origin/main for ordinary messages with runId");
  assert.equal(typeof exported.manifest.extendedSha256, "string");

  // Adding/removing ordinary runId preserves v1 contentSha256 while updating v2 extendedSha256.
  delete srcChat.messages[srcChat.messages.length - 1].runId;
  srcWs.save();
  const withoutRunId = exportBotBundle(srcWs, botId);
  assert.equal(withoutRunId.manifest.contentSha256, exported.manifest.contentSha256);
  assert.notEqual(withoutRunId.manifest.extendedSha256, exported.manifest.extendedSha256);
  srcChat.messages[srcChat.messages.length - 1].runId = "run_chat_42";
  srcWs.save();

  // 2) Direction A (new v2 source -> legacy v1 destination):
  //    legacy target omits migrationReceiptVersion, validates only legacy v1 contentSha256,
  //    and returns only the 10 legacy v1 fields.
  const { ws: legacyTgtWs } = makeWorkspace(t);
  const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);
  const planToLegacy = buildConversionPlan(
    srcWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    [{ serverId: "host-target", name: "Legacy Mac", online: true }],
  );
  assert.equal(planToLegacy.valid, true, "trace-free bot can move to a legacy v1 host");

  const legacyChunks = new Map();
  let legacyExpectedSha = "";
  let legacyReceipt = null;
  let legacyCommitted = false;
  const legacyPeers = makeDirectPeers(legacyTgtWs, {
    intercept: async (_hostId, op, payload) => {
      if (op === "capabilities") {
        const caps = legacyTgtWs.nodeHost.capabilities();
        delete caps.migrationReceiptVersion;
        delete caps.capabilities;
        return caps;
      }
      if (op === "migrate.begin") {
        legacyChunks.clear();
        legacyExpectedSha = payload.manifest.contentSha256;
        return { status: "ready", alreadyImported: false, receivedChunks: [] };
      }
      if (op === "migrate.chunk") {
        legacyChunks.set(payload.index, payload.data);
        return { received: payload.index };
      }
      if (op === "migrate.commit") {
        const ordered = [...legacyChunks.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d).join("");
        const bundle = JSON.parse(Buffer.from(ordered, "base64").toString("utf8"));
        const computedV1 = legacyV1ContentSha256(bundle);
        assert.equal(computedV1, legacyExpectedSha, "legacy v1 target accepts v2 source contentSha256");
        legacyCommitted = true;
        const { manifest } = exportBotBundle(srcWs, botId);
        legacyReceipt = legacyV1OnlyReceipt({ ...manifest, contentSha256: computedV1 });
        legacyTgtWs.addBot({ name: bundle.bot.name, role: bundle.bot.role, instructions: bundle.bot.instructions });
        return { status: "committed", botId: "legacy-bot-1", verification: legacyReceipt };
      }
      if (op === "migrate.verify") {
        assert.equal(legacyCommitted, true);
        return { ok: true, botId: "legacy-bot-1", verification: legacyReceipt };
      }
      if (op === "migrate.activate") {
        return { activated: true, routines: 1 };
      }
      return undefined;
    },
  });

  const toLegacyResult = await runConversion(
    srcWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: legacyPeers },
  );
  assert.equal(toLegacyResult.job.status, "completed");
  assert.equal(srcWs.state.bots.some((b) => b.id === botId), false, "source bot deleted only after v1 receipt passed");
  assert.equal(legacyTgtWs.state.bots.some((b) => b.name === "OrdinaryRunIdBot"), true);

  // 3) Direction B (legacy v1 source -> new v2 destination):
  //    legacy source sends only the 10-field v1 manifest (no extendedSha256, no receiptVersion) for a trace-free bot with runId;
  //    new v2 receiveMigration accepts it and returns a receipt whose 10 v1 fields match the legacy source hash.
  const { ws: legacySrcWs } = makeWorkspace(t);
  const { ws: newTgtWs } = makeWorkspace(t);
  assert.equal(newTgtWs.nodeHost.capabilities().migrationReceiptVersion, MIGRATION_RECEIPT_VERSION);
  const oldBotId = seedBot(legacySrcWs, { name: "LegacyOriginBot", memory: "Kept on old host." });
  const oldChat = legacySrcWs.state.chats.find((c) => c.botId === oldBotId);
  oldChat.messages.push({ role: "assistant", text: "Regular chat reply.", time: 1700000009000, runId: "run_legacy_1" });
  legacySrcWs.save();

  const oldBundle = exportBotBundle(legacySrcWs, oldBotId);
  const v1SourceManifest = legacyV1OnlyReceipt({
    ...oldBundle.manifest,
    contentSha256: legacyV1ContentSha256(oldBundle.payload),
  });
  const payloadBuf = Buffer.from(JSON.stringify(oldBundle.payload), "utf8");
  const encoded = payloadBuf.toString("base64");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const sender = { serverId: "host-legacy-src", name: "Old Mac", verify: async () => {} };

  const begin = await receiveMigration(newTgtWs, sender, "migrate.begin", {
    transferId: "mig-legacy-to-v2",
    botId: oldBotId,
    botName: "LegacyOriginBot",
    manifest: v1SourceManifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  assert.equal(begin.status, "ready");
  assert.equal(begin.receiptVersion, MIGRATION_RECEIPT_VERSION);

  await receiveMigration(newTgtWs, sender, "migrate.chunk", {
    transferId: "mig-legacy-to-v2",
    index: 0,
    data: encoded,
    sha256: chunkSha,
  });
  const commit = await receiveMigration(newTgtWs, sender, "migrate.commit", {
    transferId: "mig-legacy-to-v2",
  });
  assert.equal(commit.status, "imported");
  const verified = await receiveMigration(newTgtWs, sender, "migrate.verify", {
    transferId: "mig-legacy-to-v2",
  });
  assert.equal(verified.status, "imported");
  assert.deepEqual(
    legacyV1OnlyReceipt(verified.verification),
    v1SourceManifest,
    "new v2 target verification matches legacy v1 source receipt byte-for-byte",
  );
  assert.equal(verifyTransferReceipt(v1SourceManifest, verified.verification).ok, true);
});

test("trace-bearing and proactive-card bots require an updated v2 target and refuse legacy v1 hosts safely", async (t) => {
  // Case A: bot with proactive run trace in traces.jsonl.
  {
    const { ws: srcWs } = makeWorkspace(t);
    const { ws: tgtWs } = makeWorkspace(t);
    const botId = seedBot(srcWs, {
      name: "TracedBot",
      routine: { name: "Sweep", cron: "0 9 * * *", timezone: "UTC", enabled: true },
    });
    appendTrace(srcWs, botId, buildTraceRecord({
      runId: "run_trace_compat_1",
      at: Date.now(),
      wake: { kind: "sweep" },
      outcome: "alerted",
      cardId: "card_trace_compat_1",
    }));
    const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

    const inspection = inspectLocalWorkspace(srcWs);
    const botSummary = inspection.bots.find((b) => b.id === botId);
    assert.equal(botSummary.traceCount, 1);
    assert.equal(botSummary.requiresExtendedReceipt, true);

    // Plan rejects legacy v1 target with explicit update guidance.
    const planLegacy = buildConversionPlan(
      srcWs,
      {
        nodeName: "Edge Node",
        botActions: [
          ...keepIds.map((id) => ({ botId: id, action: "keep" })),
          { botId, action: "move", targetHostId: "host-target" },
        ],
      },
      [{ serverId: "host-target", name: "Older Mac", online: true, migrationReceiptVersion: 1 }],
    );
    assert.equal(planLegacy.valid, false);
    assert.match(planLegacy.errors.join("\n"), /Update Botkins on Older Mac/i);

    // Plan accepts updated v2 target.
    const planV2 = buildConversionPlan(
      srcWs,
      {
        nodeName: "Edge Node",
        botActions: [
          ...keepIds.map((id) => ({ botId: id, action: "keep" })),
          { botId, action: "move", targetHostId: "host-v2" },
        ],
      },
      [{ serverId: "host-v2", name: "Updated Mac", online: true, migrationReceiptVersion: 2 }],
    );
    assert.equal(planV2.valid, true);

    // Runtime transfer against a legacy target whose migrate.begin omits receiptVersion aborts BEFORE chunk upload,
    // keeps source intact, and restores source routines.
    const opsCalled = [];
    const legacyPeers = makeDirectPeers(tgtWs, {
      intercept: async (_hostId, op) => {
        if (op === "capabilities") return tgtWs.nodeHost.capabilities();
        if (op.startsWith("migrate.")) {
          opsCalled.push(op);
          if (op === "migrate.begin") {
            return { status: "ready", alreadyImported: false, receivedChunks: [] };
          }
          throw new Error(`Should never reach ${op}`);
        }
        return undefined;
      },
    });
    const res = await runConversion(
      srcWs,
      {
        nodeName: "Edge Node",
        botActions: [
          ...keepIds.map((id) => ({ botId: id, action: "keep" })),
          { botId, action: "move", targetHostId: "host-target" },
        ],
      },
      { peers: legacyPeers },
    );
    assert.equal(res.job.status, "failed");
    const item = res.job.items.find((i) => i.botId === botId);
    assert.equal(item.stage, "failed");
    assert.match(item.error, /Update Botkins/i);
    assert.deepEqual(opsCalled, ["migrate.begin"], "must refuse before uploading chunks or committing");
    assert.equal(srcWs.state.bots.some((b) => b.id === botId), true, "source bot stays intact");
    assert.equal(srcWs.state.chats.find((c) => c.botId === botId).schedules[0].enabled, true, "source routine restored");

    // verifyTransferReceipt itself fails closed with incompatible: true when target returns legacy v1 receipt.
    const exp = exportBotBundle(srcWs, botId);
    assert.equal(exp.payload.continuity?.files?.["traces.jsonl"], undefined, "traces.jsonl must stay in payload.traces, never continuity.files");
    const receiptCheck = verifyTransferReceipt(exp.manifest, legacyV1OnlyReceipt(exp.manifest));
    assert.equal(receiptCheck.ok, false);
    assert.equal(receiptCheck.incompatible, true);
    assert.match(receiptCheck.reason, /Update Botkins/i);
  }

  // Case B: bot with NO traces file, only a proactive alert card (alert.runId / proactiveRunId).
  {
    const { ws: srcWs } = makeWorkspace(t);
    const botId = seedBot(srcWs, { name: "CardOnlyBot" });
    const chat = srcWs.state.chats.find((c) => c.botId === botId);
    chat.messages.push({
      role: "assistant",
      text: "Order 42 was delivered.",
      time: 1700000012000,
      proactiveRunId: "run_card_only_1",
      alert: { cardId: "card_1", runId: "run_card_only_1", title: "Order 42 was delivered" },
    });
    srcWs.save();
    const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

    const inspection = inspectLocalWorkspace(srcWs);
    const botSummary = inspection.bots.find((b) => b.id === botId);
    assert.equal(botSummary.traceCount, 0);
    assert.equal(botSummary.proactiveCardRefCount, 1);
    assert.equal(botSummary.requiresExtendedReceipt, true);

    const planLegacy = buildConversionPlan(
      srcWs,
      {
        nodeName: "Edge Node",
        botActions: [
          ...keepIds.map((id) => ({ botId: id, action: "keep" })),
          { botId, action: "move", targetHostId: "host-target" },
        ],
      },
      [{ serverId: "host-target", name: "Older Mac", online: true }],
    );
    assert.equal(planLegacy.valid, false);
    assert.match(planLegacy.errors.join("\n"), /Update Botkins on Older Mac/i);

    const exp = exportBotBundle(srcWs, botId);
    const receiptCheck = verifyTransferReceipt(exp.manifest, legacyV1OnlyReceipt(exp.manifest));
    assert.equal(receiptCheck.ok, false);
    assert.equal(receiptCheck.incompatible, true);
  }
});

test("saved-fork proactive alerts require v2 receipts before chunks and fail v2 read-back when stale or removed", async (t) => {
  const { ws: srcWs } = makeWorkspace(t);
  const { ws: tgtWs } = makeWorkspace(t);
  const botId = seedBot(srcWs, {
    name: "SavedForkAlertBot",
    routine: { name: "Morning Check", cron: "0 8 * * *", timezone: "UTC", enabled: true },
  });
  const chat = srcWs.state.chats.find((c) => c.botId === botId);
  const forkRunId = "run_fork_alert_1";
  srcWs.state.runs.push({
    id: forkRunId,
    chatId: chat.id,
    botId,
    status: "Done",
    proactive: true,
    time: 1700000020000,
    delivery: { to: "chat", chatId: chat.id },
  });
  chat.savedForks = {
    "fork-archive-1": {
      title: "Archived fork",
      messages: [
        { role: "user", text: "Check my shipments.", time: 1700000019000 },
        {
          role: "assistant",
          text: "Order 88 was delivered.",
          time: 1700000020000,
          proactiveRunId: forkRunId,
          alert: { runId: forkRunId, offer: { label: "Track", prompt: "Track 88" } },
        },
      ],
    },
  };
  srcWs.save();
  const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);

  // Zero traces and zero top-level alerts, yet savedForks alert is counted and requires v2.
  const inspection = inspectLocalWorkspace(srcWs);
  const botSummary = inspection.bots.find((b) => b.id === botId);
  assert.equal(botSummary.traceCount, 0);
  assert.equal(botSummary.proactiveCardRefCount, 1);
  assert.equal(botSummary.requiresExtendedReceipt, true);

  const exported = exportBotBundle(srcWs, botId);
  assert.equal(exported.manifest.traceCount, 0);
  assert.equal(exported.manifest.proactiveCardRefCount, 1);
  assert.equal(exported.manifest.requiresExtendedReceipt, true);
  // v1 contentSha256 still matches origin/main (savedForkRefs only enters v2 extendedSha256).
  assert.equal(exported.manifest.contentSha256, legacyV1ContentSha256(exported.payload));

  // Plan refuses legacy v1 host.
  const planLegacy = buildConversionPlan(
    srcWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    [{ serverId: "host-target", name: "Older Mac", online: true }],
  );
  assert.equal(planLegacy.valid, false);
  assert.match(planLegacy.errors.join("\n"), /Update Botkins on Older Mac/i);

  // Runtime migration against a legacy v1 host aborts BEFORE sending any chunks.
  const opsCalled = [];
  const legacyPeers = makeDirectPeers(tgtWs, {
    intercept: async (_hostId, op) => {
      if (op === "capabilities") return tgtWs.nodeHost.capabilities();
      if (op.startsWith("migrate.")) {
        opsCalled.push(op);
        if (op === "migrate.begin") {
          return { status: "ready", alreadyImported: false, receivedChunks: [] };
        }
        throw new Error(`Should never reach ${op}`);
      }
      return undefined;
    },
  });
  const legacyAttempt = await runConversion(
    srcWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: legacyPeers },
  );
  assert.equal(legacyAttempt.job.status, "failed");
  assert.deepEqual(opsCalled, ["migrate.begin"], "fork-only alert must abort before uploading chunks");
  assert.equal(srcWs.state.bots.some((b) => b.id === botId), true, "source bot stays intact");
  assert.equal(srcWs.state.chats.find((c) => c.botId === botId).schedules[0].enabled, true, "source routine restored");

  // Full v2 import with colliding runId on target rebinds fork alert and passes receipt.
  const { ws: v2Target } = makeWorkspace(t);
  v2Target.state.runs.push({ id: forkRunId, chatId: "other-chat", botId: "other-bot", status: "Done", time: 1700000010000 });
  const rawBuf = Buffer.from(JSON.stringify(exported.payload), "utf8");
  const hash = createHash("sha256").update(rawBuf).digest("hex");
  const peer = { serverId: "src-host", name: "Source Mac", verify: async () => {} };
  await receiveMigration(v2Target, peer, "migrate.begin", {
    transferId: "tr-fork-v2",
    jobId: "job-fork-v2",
    totalChunks: 1,
    totalBytes: rawBuf.length,
    manifest: exported.manifest,
    payloadSha256: hash,
  });
  await receiveMigration(v2Target, peer, "migrate.chunk", {
    transferId: "tr-fork-v2",
    index: 0,
    data: rawBuf.toString("base64"),
    sha256: hash,
  });
  const committed = await receiveMigration(v2Target, peer, "migrate.commit", { transferId: "tr-fork-v2" });
  const goodReceipt = verifyTransferReceipt(exported.manifest, committed.verification);
  assert.equal(goodReceipt.ok, true, "v2 receipt passes with rebound fork alert: " + JSON.stringify(goodReceipt));

  const importedChat = v2Target.state.chats.find((c) => c.botId === committed.targetBotId);
  const importedForkMsg = importedChat.savedForks["fork-archive-1"].messages[1];
  const reboundRunId = importedForkMsg.alert.runId;
  assert.notEqual(reboundRunId, forkRunId, "colliding fork alert runId rebound on target");

  // Stale fork alert.runId must fail v2 read-back verification.
  importedForkMsg.alert = { ...importedForkMsg.alert, runId: forkRunId };
  const staleReadBack = readBackImportedBot(v2Target, { targetBotId: committed.targetBotId, skillNames: [] });
  assert.equal(verifyTransferReceipt(exported.manifest, staleReadBack).ok, false, "stale fork alert.runId fails v2 read-back");
  importedForkMsg.alert = { ...importedForkMsg.alert, runId: reboundRunId };

  // Removing the fork alert must also fail v2 read-back verification.
  const removedForkAlert = importedChat.savedForks["fork-archive-1"].messages.pop();
  const missingReadBack = readBackImportedBot(v2Target, { targetBotId: committed.targetBotId, skillNames: [] });
  assert.equal(verifyTransferReceipt(exported.manifest, missingReadBack).ok, false, "removed fork alert fails v2 read-back");
  assert.equal(missingReadBack.proactiveCardRefCount, 0);
  importedChat.savedForks["fork-archive-1"].messages.push(removedForkAlert);
});

test("populated feedTaste round-trips across export, import, and v1/v2 receipts in both host directions", async (t) => {
  const tasteText = "Likes concise morning digests.\nSkip noisy promo cards and weekend nudges.";

  // 1) Direction A: v2 source with populated feedTaste -> legacy v1 target.
  const { ws: srcWs } = makeWorkspace(t);
  const { ws: legacyTgtWs } = makeWorkspace(t);
  const botId = seedBot(srcWs, {
    name: "FeedTasteBot",
    memory: "Prefers short summaries.",
    routine: { name: "Daily Digest", cron: "0 7 * * *", timezone: "UTC", enabled: true },
  });
  const tasteDir = join(srcWs.dir, "memory", botId);
  mkdirSync(tasteDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(tasteDir, "feed-taste.md"), tasteText + "\n", { mode: 0o600 });

  const exported = exportBotBundle(srcWs, botId);
  assert.equal(exported.payload.feedTaste, tasteText);
  assert.equal(exported.manifest.requiresExtendedReceipt, false);
  assert.equal(
    exported.manifest.contentSha256,
    legacyV1ContentSha256(exported.payload),
    "v1 contentSha256 includes normalized feedTaste matching origin/main",
  );
  // Confirm non-empty feedTaste actually changes v1 contentSha256 relative to empty feedTaste.
  const withoutTastePayload = { ...exported.payload };
  delete withoutTastePayload.feedTaste;
  assert.notEqual(exported.manifest.contentSha256, legacyV1ContentSha256(withoutTastePayload));

  const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);
  const legacyChunks = new Map();
  let legacyExpectedSha = "";
  let legacyReceipt = null;
  const legacyPeers = makeDirectPeers(legacyTgtWs, {
    intercept: async (_hostId, op, payload) => {
      if (op === "capabilities") {
        const caps = legacyTgtWs.nodeHost.capabilities();
        delete caps.migrationReceiptVersion;
        delete caps.capabilities;
        return caps;
      }
      if (op === "migrate.begin") {
        legacyChunks.clear();
        legacyExpectedSha = payload.manifest.contentSha256;
        return { status: "ready", alreadyImported: false, receivedChunks: [] };
      }
      if (op === "migrate.chunk") {
        legacyChunks.set(payload.index, payload.data);
        return { received: payload.index };
      }
      if (op === "migrate.commit") {
        const ordered = [...legacyChunks.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d).join("");
        const bundle = JSON.parse(Buffer.from(ordered, "base64").toString("utf8"));
        assert.equal(bundle.feedTaste, tasteText);
        const computedV1 = legacyV1ContentSha256(bundle);
        assert.equal(computedV1, legacyExpectedSha, "origin/main v1 target accepts v2 source feedTaste contentSha256");
        legacyReceipt = legacyV1OnlyReceipt({ ...exported.manifest, contentSha256: computedV1 });
        legacyTgtWs.addBot({ name: bundle.bot.name, role: bundle.bot.role, instructions: bundle.bot.instructions });
        return { status: "committed", botId: "legacy-taste-1", verification: legacyReceipt };
      }
      if (op === "migrate.verify") {
        return { ok: true, botId: "legacy-taste-1", verification: legacyReceipt };
      }
      if (op === "migrate.activate") {
        return { activated: true, routines: 1 };
      }
      return undefined;
    },
  });

  const toLegacyRes = await runConversion(
    srcWs,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: legacyPeers },
  );
  assert.equal(toLegacyRes.job.status, "completed");
  assert.equal(srcWs.state.bots.some((b) => b.id === botId), false, "source deleted only after v1 feedTaste receipt passed");

  // 2) Direction B: legacy v1 source with populated feedTaste -> new v2 target.
  const { ws: legacySrcWs } = makeWorkspace(t);
  const { ws: v2TgtWs } = makeWorkspace(t);
  const oldBotId = seedBot(legacySrcWs, { name: "LegacyTasteSource", memory: "Kept concise." });
  const oldTasteDir = join(legacySrcWs.dir, "memory", oldBotId);
  mkdirSync(oldTasteDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(oldTasteDir, "feed-taste.md"), tasteText + "\n", { mode: 0o600 });

  const oldBundle = exportBotBundle(legacySrcWs, oldBotId);
  const v1SourceManifest = legacyV1OnlyReceipt({
    ...oldBundle.manifest,
    contentSha256: legacyV1ContentSha256(oldBundle.payload),
  });
  const payloadBuf = Buffer.from(JSON.stringify(oldBundle.payload), "utf8");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const sender = { serverId: "host-legacy-src", name: "Old Mac", verify: async () => {} };

  await receiveMigration(v2TgtWs, sender, "migrate.begin", {
    transferId: "mig-taste-v1-to-v2",
    botId: oldBotId,
    botName: "LegacyTasteSource",
    manifest: v1SourceManifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  await receiveMigration(v2TgtWs, sender, "migrate.chunk", {
    transferId: "mig-taste-v1-to-v2",
    index: 0,
    data: payloadBuf.toString("base64"),
    sha256: chunkSha,
  });
  const committed = await receiveMigration(v2TgtWs, sender, "migrate.commit", {
    transferId: "mig-taste-v1-to-v2",
  });
  assert.deepEqual(legacyV1OnlyReceipt(committed.verification), v1SourceManifest);
  assert.equal(verifyTransferReceipt(v1SourceManifest, committed.verification).ok, true);

  // Verify feed-taste.md was persisted to disk and tampering fails read-back verification (verify-before-delete).
  const targetTastePath = join(v2TgtWs.dir, "memory", committed.targetBotId, "feed-taste.md");
  assert.equal(readFileSync(targetTastePath, "utf8").trim(), tasteText);
  writeFileSync(targetTastePath, "Tampered taste summary.\n", { mode: 0o600 });
  const tamperedReadBack = readBackImportedBot(v2TgtWs, { targetBotId: committed.targetBotId, skillNames: [] });
  assert.equal(verifyTransferReceipt(oldBundle.manifest, tamperedReadBack).ok, false, "tampered feed-taste.md fails v2 receipt");
  assert.equal(verifyTransferReceipt(v1SourceManifest, tamperedReadBack).ok, false, "tampered feed-taste.md fails v1 receipt");
});

test("cross-version bot migration (v2->v1 and v1->v2) handles feed-taste.md cleanly without manifest or checksum drift", async (t) => {
  // 1. v2 -> v1: bot has feed-taste.md (no goals or other continuity stores) moving to a v1 host that omits v2 manifest fields.
  const { ws: srcV2 } = makeWorkspace(t);
  const { ws: dstV1 } = makeWorkspace(t);
  const moverId = seedBot(srcV2, { name: "FeedTasteBot", memory: "- Prefers deep technical essays" });
  writeFeedTaste(srcV2, moverId, "# Feed Taste\n- Likes systems engineering.");
  const keepIds = srcV2.state.bots.filter((b) => b.id !== moverId).map((b) => b.id);

  // Confirm exportBotBundle does NOT put feed-taste.md into continuity.files (only feedTaste).
  const exported = exportBotBundle(srcV2, moverId);
  assert.match(exported.payload.feedTaste ?? "", /systems engineering/);
  assert.equal(exported.payload.continuity?.files?.["feed-taste.md"], undefined);

  // Simulate a v1 target: capabilities omit continuity-v1, and migrate.commit returns a v1 receipt (no goalCount/goalAttachmentCount/continuityFileCount).
  let sentManifestToV1 = null;
  const v1Peers = makeDirectPeers(dstV1, {
    intercept: async (_hostId, op, payload) => {
      if (op === "capabilities") return { capabilities: [] };
      if (op === "migrate.begin") {
        sentManifestToV1 = payload.manifest;
        assert.equal(payload.manifest.goalCount, undefined, "v1 manifest must omit goalCount");
        assert.equal(payload.manifest.goalAttachmentCount, undefined, "v1 manifest must omit goalAttachmentCount");
        assert.equal(payload.manifest.continuityFileCount, undefined, "v1 manifest must omit continuityFileCount");
      }
      if (op === "migrate.commit") {
        const res = await dstV1.nodeHost.receive(
          { profileId: "owner-profile", serverId: "host-source", serverKey: "s", targetId: "host-target", targetKey: "t", name: "Source", targetName: "V1 Target", verify: async () => {} },
          op,
          payload,
        );
        // Strip v2 keys like an actual v1 host would.
        const v1Verification = { ...res.verification };
        delete v1Verification.goalCount;
        delete v1Verification.goalAttachmentCount;
        delete v1Verification.continuityFileCount;
        return { ...res, verification: v1Verification };
      }
      return undefined;
    },
  });

  const v2ToV1 = await runConversion(
    srcV2,
    {
      nodeName: "Node V2",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: moverId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: v1Peers },
  );
  assert.equal(v2ToV1.job.status, "completed", v2ToV1.job.error || "v2->v1 conversion with feed-taste.md must succeed");
  assert.ok(sentManifestToV1);
  assert.match(readFileSync(join(dstV1.dir, "memory", moverId, "feed-taste.md"), "utf8"), /systems engineering/);

  // 2. v1 -> v2: a v1 sender pushes a version:1 bundle with feedTaste to a v2 target; readBackImportedBot matches contentSha256 and omits v2 manifest fields.
  const { ws: dstV2 } = makeWorkspace(t);
  const v1Payload = { ...exported.payload, version: 1 };
  delete v1Payload.continuity;
  delete v1Payload.goals;
  const v1Manifest = computeBundleManifest(v1Payload);
  assert.equal(v1Manifest.goalCount, undefined);
  assert.equal(v1Manifest.continuityFileCount, undefined);

  const rawBuf = Buffer.from(JSON.stringify(v1Payload), "utf8");
  const payloadSha = createHash("sha256").update(rawBuf).digest("hex");
  const peer = { serverId: "host-v1-source", name: "V1 Source", verify: async () => {} };
  const transferId = "xfer-v1-to-v2";
  const jobId = "job-v1-to-v2";
  const begin = await receiveMigration(dstV2, peer, "migrate.begin", {
    transferId,
    jobId,
    botId: moverId,
    manifest: v1Manifest,
    payloadSha256: payloadSha,
    totalChunks: 1,
    totalBytes: rawBuf.length,
  });
  assert.equal(begin.status, "ready");
  await receiveMigration(dstV2, peer, "migrate.chunk", {
    transferId,
    index: 0,
    data: rawBuf.toString("base64"),
    sha256: payloadSha,
  });
  const commit = await receiveMigration(dstV2, peer, "migrate.commit", { transferId });
  assert.equal(commit.verification.goalCount, undefined, "v2 readback of a v1 bundle must omit v2 manifest keys");
  assert.equal(commit.verification.contentSha256, v1Manifest.contentSha256, "v1->v2 contentSha256 must match without double-including feed-taste.md");
  assert.equal(verifyTransferReceipt(v1Manifest, commit.verification).ok, true);
  assert.match(readFileSync(join(dstV2.dir, "memory", moverId, "feed-taste.md"), "utf8"), /systems engineering/);
});

test("Sentinel B1: scoped transfer exports only proven bot records, refuses symlinks and legacy Markdown overwrite, and rebuilds destination views", async (t) => {
  const { ws: srcWs } = makeWorkspace(t);
  const { ws: tgtWs } = makeWorkspace(t);
  const outsideDir = tempDir(t);
  const alphaId = seedBot(srcWs, { name: "AlphaMove", memory: "Alpha hot fact." });
  const betaId = seedBot(srcWs, { name: "BetaStay", memory: "Beta hot fact." });
  const alphaChat = srcWs.state.chats.find((c) => c.botId === alphaId);
  const betaChat = srcWs.state.chats.find((c) => c.botId === betaId);
  alphaChat.messages = [{ role: "user", text: "Alice is our product lead.", time: 1700001000000 }];
  betaChat.messages = [{ role: "user", text: "Beta secret note about Alice.", time: 1700001001000 }];
  srcWs.save();

  // Seed mixed-ownership S4 people store + legacy .md + out-of-scope symlinks on source.
  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  mkdirSync(srcPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(srcPeopleDir, "index.json"),
    JSON.stringify(
      [
        { slug: "alice", label: "Alice Chen", relation: "colleague", bots: [alphaId, betaId] },
        { slug: "carol", label: "Carol BetaOnly", relation: "vendor", bots: [betaId] },
        { slug: "dave", label: "Dave Legacy", privateBetaNote: "BETA-ONLY-META" },
      ],
      null,
      2,
    ),
    { mode: 0o600 },
  );
  writeJsonlFile(join(srcPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "mem_alice_alpha",
      kind: "world",
      text: "Alice leads the desktop roadmap.",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "chat", chatId: alphaChat.id, message: 0, messageTime: 1700001000000, botId: alphaId },
      by: "bot",
      bots: [alphaId],
      createdAt: 1700001000000,
      updatedAt: 1700001000000,
    },
    {
      v: 1,
      id: "mem_alice_beta",
      kind: "world",
      text: "BETA-PRIVATE-ALICE-FACT",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "chat", chatId: betaChat.id, message: 0, messageTime: 1700001001000, botId: betaId },
      by: "bot",
      bots: [betaId],
      createdAt: 1700001001000,
      updatedAt: 1700001001000,
    },
  ]);
  writeJsonlFile(join(srcPeopleDir, "dave.jsonl"), [
    {
      v: 1,
      id: "mem_dave_alpha",
      kind: "world",
      text: "Dave handles build tooling.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "chat", chatId: alphaChat.id, message: 0, messageTime: 1700001000000, botId: alphaId },
      by: "bot",
      bots: [alphaId],
      createdAt: 1700001002000,
      updatedAt: 1700001002000,
    },
    {
      v: 1,
      id: "mem_dave_beta",
      kind: "world",
      text: "BETA-PRIVATE-DAVE-FACT",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "chat", chatId: betaChat.id, message: 0, messageTime: 1700001001000, botId: betaId },
      by: "bot",
      bots: [betaId],
      createdAt: 1700001003000,
      updatedAt: 1700001003000,
    },
  ]);
  writeFileSync(join(srcPeopleDir, "alice.md"), "# Alice\n- BETA-PRIVATE-MARKDOWN\n", { mode: 0o600 });

  // Out-of-scope symlinked JSONL in people, daily, and bank on source.
  const outsideFile = join(outsideDir, "secret.jsonl");
  writeFileSync(
    outsideFile,
    JSON.stringify({
      v: 1,
      id: "mem_escaped_1",
      kind: "opinion",
      text: "OUTSIDE-SYMLINK-SECRET",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: alphaId },
      by: "migration",
      bots: [alphaId],
      createdAt: 1700001004000,
      updatedAt: 1700001004000,
    }) + "\n",
    { mode: 0o600 },
  );
  symlinkSync(outsideFile, join(srcPeopleDir, "escaped.jsonl"));
  const alphaDailyDir = join(srcWs.dir, "memory", alphaId, "daily");
  mkdirSync(alphaDailyDir, { recursive: true, mode: 0o700 });
  symlinkSync(outsideFile, join(alphaDailyDir, "2026-12-09.jsonl"));
  const srcBankDir = join(srcWs.dir, "memory", "@owner", "bank");
  mkdirSync(srcBankDir, { recursive: true, mode: 0o700 });
  symlinkSync(outsideFile, join(srcBankDir, "opinion.jsonl"));

  const exported = exportBotBundle(srcWs, alphaId);
  const peopleSlice = exported.payload.continuity.owner.people;
  assert.deepEqual(Object.keys(peopleSlice.pages).sort(), ["alice.jsonl", "dave.jsonl"]);
  assert.equal("alice.md" in peopleSlice.pages, false, "legacy .md pages are never exported");
  assert.equal("escaped.jsonl" in peopleSlice.pages, false, "symlinked people pages are excluded");
  assert.doesNotMatch(JSON.stringify(exported.payload), /BETA-PRIVATE|BETA-ONLY-META|OUTSIDE-SYMLINK-SECRET/);
  assert.equal(peopleSlice.index.some((e) => e.slug === "carol"), false, "other bot index entries excluded");
  const daveIndex = peopleSlice.index.find((e) => e.slug === "dave");
  assert.deepEqual(daveIndex, { slug: "dave", label: "Dave Legacy", bots: [alphaId] });

  // Seed unrelated destination data on target that MUST survive untouched.
  const tgtPeopleDir = join(tgtWs.dir, "memory", "@owner", "people");
  mkdirSync(tgtPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(tgtPeopleDir, "alice.md"), "# Alice\n- TARGET-EXISTING-MARKDOWN\n", { mode: 0o600 });
  writeFileSync(
    join(tgtPeopleDir, "index.json"),
    JSON.stringify(
      [
        { slug: "alice", label: "Alice TargetLabel", relation: "mentor", bots: ["target-other"] },
        { slug: "target-secret", label: "Target Untagged Secret" },
      ],
      null,
      2,
    ),
    { mode: 0o600 },
  );
  writeJsonlFile(join(tgtPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "mem_alice_target_other",
      kind: "world",
      text: "TARGET-OTHER-BOT-ALICE-FACT",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "migration",
      bots: ["target-other"],
      createdAt: 1700000001000,
      updatedAt: 1700000001000,
    },
  ]);

  const payloadBuf = Buffer.from(JSON.stringify(exported.payload), "utf8");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const peer = { serverId: "src-b1", name: "Source B1", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", {
    transferId: "tr-b1-good",
    jobId: "job-b1",
    manifest: exported.manifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  await receiveMigration(tgtWs, peer, "migrate.chunk", {
    transferId: "tr-b1-good",
    index: 0,
    data: payloadBuf.toString("base64"),
    sha256: chunkSha,
  });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-b1-good" });
  assert.equal(verifyTransferReceipt(exported.manifest, committed.verification).ok, true);

  // Destination legacy Markdown and unrelated bot records stay completely intact.
  assert.equal(readFileSync(join(tgtPeopleDir, "alice.md"), "utf8"), "# Alice\n- TARGET-EXISTING-MARKDOWN\n");
  const targetAliceRecs = readJsonlFile(join(tgtPeopleDir, "alice.jsonl"));
  assert.equal(targetAliceRecs.some((r) => r.id === "mem_alice_target_other"), true);
  assert.equal(targetAliceRecs.some((r) => r.id === "mem_alice_alpha"), true);
  assert.equal(targetAliceRecs.some((r) => r.id === "mem_alice_beta"), false);

  // Destination derived view is rebuilt strictly for the moved bot.
  const derivedPeople = readFileSync(join(tgtWs.dir, "memory", committed.targetBotId, "derived", "people-index.md"), "utf8");
  assert.match(derivedPeople, /Alice Chen/);
  assert.match(derivedPeople, /Alice leads the desktop roadmap\./);
  assert.doesNotMatch(derivedPeople, /TARGET-OTHER-BOT|Target Untagged Secret|BETA-PRIVATE/);

  // Crafted bundles containing legacy .md pages or traversal paths are refused before mutating state.
  const botsBeforeReject = tgtWs.state.bots.length;
  for (const [label, mutate] of [
    ["legacy-md", (p) => { p.continuity.owner.people.pages["alice.md"] = "OVERWRITTEN"; }],
    ["traversal-page", (p) => { p.continuity.owner.people.pages["../escape.jsonl"] = "{}\n"; }],
    ["traversal-continuity", (p) => { p.continuity.files["../escape.txt"] = "bad"; }],
  ]) {
    const badPayload = structuredClone(exported.payload);
    badPayload.bot.id = `bad-${label}`;
    mutate(badPayload);
    const badManifest = computeBundleManifest(badPayload);
    const badBuf = Buffer.from(JSON.stringify(badPayload), "utf8");
    const badSha = createHash("sha256").update(badBuf).digest("hex");
    await receiveMigration(tgtWs, peer, "migrate.begin", {
      transferId: `tr-b1-${label}`,
      jobId: "job-b1-bad",
      manifest: badManifest,
      totalChunks: 1,
      totalBytes: badBuf.length,
    });
    await receiveMigration(tgtWs, peer, "migrate.chunk", {
      transferId: `tr-b1-${label}`,
      index: 0,
      data: badBuf.toString("base64"),
      sha256: badSha,
    });
    await assert.rejects(
      async () => receiveMigration(tgtWs, peer, "migrate.commit", { transferId: `tr-b1-${label}` }),
      /Refusing out-of-scope/i,
      `out-of-scope payload (${label}) must be rejected`,
    );
  }
  assert.equal(tgtWs.state.bots.length, botsBeforeReject);
  assert.equal(readFileSync(join(tgtPeopleDir, "alice.md"), "utf8"), "# Alice\n- TARGET-EXISTING-MARKDOWN\n");
});

test("Sentinel B2: transfer translates bot/chat/run provenance across daily, bank, and named records and marks unmoved sources missing", async (t) => {
  const { ws: srcWs } = makeWorkspace(t);
  const { ws: tgtWs } = makeWorkspace(t);
  const alphaId = seedBot(srcWs, { name: "AlphaProv", memory: "Cycling commuter." });
  const betaId = seedBot(srcWs, { name: "BetaUnmoved", memory: "Unmoved bot." });
  const alphaChat = srcWs.state.chats.find((c) => c.botId === alphaId);
  const betaChat = srcWs.state.chats.find((c) => c.botId === betaId);
  const movedTime = 1700002000000;
  const unmovedTime = 1700002005000;
  const movedRunId = "run_prov_moved_1";
  const unmovedRunId = "run_prov_unmoved_1";

  alphaChat.title = "Cycling Chat";
  alphaChat.messages = [{ role: "user", text: "I prefer cycling to work on Tuesdays.", time: movedTime, runId: movedRunId }];
  betaChat.title = "Beta Unmoved Chat";
  betaChat.messages = [{ role: "user", text: "Unmoved source text from beta.", time: unmovedTime, runId: unmovedRunId }];
  srcWs.state.runs.push(
    { id: movedRunId, chatId: alphaChat.id, botId: alphaId, status: "Done", time: movedTime },
    { id: unmovedRunId, chatId: betaChat.id, botId: betaId, status: "Done", time: unmovedTime },
  );
  srcWs.save();

  const movedSrc = { type: "chat", chatId: alphaChat.id, message: 0, messageTime: movedTime, botId: alphaId, runId: movedRunId };
  const unmovedSrc = { type: "chat", chatId: betaChat.id, message: 0, messageTime: unmovedTime, botId: betaId, runId: unmovedRunId };

  // Seed daily log (including a record without an explicit bots field), bank, and named people records.
  writeJsonlFile(botDailyPath(srcWs.dir, alphaId, "2026-12-10"), [
    {
      v: 1,
      id: "day_prov_moved",
      kind: "episode",
      text: "Commuted by bicycle on Tuesday.",
      confidence: 0.9,
      sensitivity: "normal",
      source: movedSrc,
      by: "bot",
      createdAt: movedTime,
      updatedAt: movedTime,
    },
    {
      v: 1,
      id: "day_prov_unmoved",
      kind: "episode",
      text: "Referenced a fact from an unmoved chat.",
      confidence: 0.85,
      sensitivity: "normal",
      source: unmovedSrc,
      by: "bot",
      bots: [alphaId],
      createdAt: unmovedTime,
      updatedAt: unmovedTime,
    },
  ]);
  writeJsonlFile(ownerBankPath(srcWs.dir, "world"), [
    {
      v: 1,
      id: "mem_prov_moved",
      kind: "world",
      text: "Owner prefers cycling to work on Tuesdays.",
      confidence: 0.95,
      sensitivity: "normal",
      source: movedSrc,
      by: "bot",
      bots: [alphaId],
      createdAt: movedTime,
      updatedAt: movedTime,
    },
    {
      v: 1,
      id: "mem_prov_unmoved",
      kind: "world",
      text: "Owner keeps spare bike tubes in the garage.",
      confidence: 0.9,
      sensitivity: "normal",
      source: unmovedSrc,
      by: "bot",
      bots: [alphaId],
      createdAt: unmovedTime,
      updatedAt: unmovedTime,
    },
  ]);
  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  mkdirSync(srcPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(srcPeopleDir, "index.json"), JSON.stringify([{ slug: "maya", label: "Maya", bots: [alphaId] }]), { mode: 0o600 });
  writeJsonlFile(join(srcPeopleDir, "maya.jsonl"), [
    {
      v: 1,
      id: "mem_peep_moved",
      kind: "world",
      text: "Maya joins the Tuesday bike commute.",
      confidence: 0.95,
      sensitivity: "normal",
      source: movedSrc,
      by: "bot",
      bots: [alphaId],
      createdAt: movedTime,
      updatedAt: movedTime,
    },
    {
      v: 1,
      id: "mem_peep_unmoved",
      kind: "world",
      text: "Maya recommended a local bike shop.",
      confidence: 0.9,
      sensitivity: "normal",
      source: unmovedSrc,
      by: "bot",
      bots: [alphaId],
      createdAt: unmovedTime,
      updatedAt: unmovedTime,
    },
  ]);

  // Force collisions on target for botId, moved chatId, unmoved chatId, AND moved runId!
  tgtWs.state.bots.push({ id: alphaId, name: "CollidingBot", role: "Existing", instructions: "" });
  tgtWs.state.chats.push(
    {
      id: alphaChat.id,
      botId: alphaId,
      title: "UNRELATED DESTINATION MOVED COLLISION",
      main: true,
      messages: [{ role: "user", text: "WRONG COLLISION CHAT", time: movedTime }],
    },
    {
      id: betaChat.id,
      botId: alphaId,
      title: "UNRELATED DESTINATION UNMOVED COLLISION",
      main: false,
      messages: [{ role: "user", text: "WRONG UNMOVED COLLISION CHAT", time: unmovedTime }],
    },
  );
  tgtWs.state.runs.push({ id: movedRunId, chatId: alphaChat.id, botId: alphaId, status: "Done", time: movedTime });
  tgtWs.save();

  const exported = exportBotBundle(srcWs, alphaId);
  const payloadBuf = Buffer.from(JSON.stringify(exported.payload), "utf8");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const peer = { serverId: "src-b2", name: "Source B2", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", {
    transferId: "tr-b2",
    jobId: "job-b2",
    manifest: exported.manifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  await receiveMigration(tgtWs, peer, "migrate.chunk", {
    transferId: "tr-b2",
    index: 0,
    data: payloadBuf.toString("base64"),
    sha256: chunkSha,
  });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-b2" });
  const receiptCheck = verifyTransferReceipt(exported.manifest, committed.verification);
  assert.equal(receiptCheck.ok, true, "remapped provenance must pass transfer receipt: " + JSON.stringify(receiptCheck));

  const targetBotId = committed.targetBotId;
  assert.notEqual(targetBotId, alphaId);
  const targetChat = tgtWs.state.chats.find((c) => c.botId === targetBotId);
  const targetRun = tgtWs.state.runs.find((r) => r.botId === targetBotId);
  assert.ok(targetChat && targetChat.id !== alphaChat.id);
  assert.ok(targetRun && targetRun.id !== movedRunId);

  // Verify Explain as BOTH owner and bot across daily, bank, and named people records.
  for (const caller of ["owner", "bot"]) {
    for (const id of ["day_prov_moved", "mem_prov_moved", "mem_peep_moved"]) {
      const explained = explainTieredMemory(tgtWs, targetBotId, { id, caller });
      assert.equal(explained.count, 1, `${caller} explain should find ${id}`);
      const src = explained.entries[0].source;
      assert.equal(src.status, "found", `${caller} explain source for ${id} should resolve`);
      assert.equal(src.chatId, targetChat.id, `${caller} explain chatId remapped for ${id}`);
      assert.equal(src.runId, targetRun.id, `${caller} explain runId remapped for ${id}`);
      assert.equal(src.botId, targetBotId, `${caller} explain botId remapped for ${id}`);
      assert.match(src.excerpt, /cycling to work on Tuesdays/i);
      assert.doesNotMatch(src.excerpt, /WRONG COLLISION CHAT/);
    }
    for (const id of ["day_prov_unmoved", "mem_prov_unmoved", "mem_peep_unmoved"]) {
      const explained = explainTieredMemory(tgtWs, targetBotId, { id, caller });
      assert.equal(explained.count, 1, `${caller} explain should find ${id}`);
      const src = explained.entries[0].source;
      assert.equal(src.status, "missing", `${caller} explain source for unmoved ${id} must be missing`);
      assert.equal(src.unmoved, true, `${caller} explain source for unmoved ${id} must be marked unmoved`);
      assert.equal(src.chatId, undefined, `${caller} explain unmoved ${id} must not point to destination chat`);
      assert.equal(src.excerpt, undefined);
    }
  }
});

test("Sentinel B3: transfer receipt covers page-only named payloads, slug-only index metadata, scoped bot-ID remaps, and rejects tampering before source delete", async (t) => {
  // 1) Page-only people payload (no bank, no daily, no index.json) requires extended receipt.
  const { ws: pageOnlySrc } = makeWorkspace(t);
  const pageOnlyBot = seedBot(pageOnlySrc, { name: "PageOnlyBot", memory: "" });
  const srcPeopleDir = join(pageOnlySrc.dir, "memory", "@owner", "people");
  mkdirSync(srcPeopleDir, { recursive: true, mode: 0o700 });
  writeJsonlFile(join(srcPeopleDir, "sam.jsonl"), [
    {
      v: 1,
      id: "mem_sam_only",
      kind: "world",
      text: "Sam coordinates Tuesday releases.",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: pageOnlyBot },
      by: "migration",
      bots: [pageOnlyBot],
      createdAt: 1700003000000,
      updatedAt: 1700003000000,
    },
  ]);
  assert.equal(botHasContinuityData(pageOnlySrc, pageOnlyBot), true);
  const pageOnlyExport = exportBotBundle(pageOnlySrc, pageOnlyBot);
  assert.equal(pageOnlyExport.manifest.requiresExtendedReceipt, true);
  assert.equal(pageOnlyExport.manifest.peoplePageCount, 1);
  assert.equal(pageOnlyExport.manifest.peopleIndexCount, 0);

  // 2) Changing a slug-only index label changes extendedSha256.
  writeFileSync(
    join(srcPeopleDir, "index.json"),
    JSON.stringify([{ slug: "sam", label: "Sam Original", bots: [pageOnlyBot] }]),
    { mode: 0o600 },
  );
  const exportLabelA = exportBotBundle(pageOnlySrc, pageOnlyBot);
  writeFileSync(
    join(srcPeopleDir, "index.json"),
    JSON.stringify([{ slug: "sam", label: "Sam Renamed", bots: [pageOnlyBot] }]),
    { mode: 0o600 },
  );
  const exportLabelB = exportBotBundle(pageOnlySrc, pageOnlyBot);
  assert.equal(exportLabelA.manifest.peopleIndexCount, 1);
  assert.notEqual(
    exportLabelA.manifest.extendedSha256,
    exportLabelB.manifest.extendedSha256,
    "changing a slug-only index label must change extendedSha256",
  );

  // 3) Valid scoped bot-ID remap passes verifyTransferReceipt and completes runConversion.
  const { ws: remapTarget } = makeWorkspace(t);
  remapTarget.state.bots.push({ id: pageOnlyBot, name: "ExistingIdBot", role: "Existing", instructions: "" });
  remapTarget.save();
  const keepIds = pageOnlySrc.state.bots.filter((b) => b.id !== pageOnlyBot).map((b) => b.id);
  const okPeers = makeDirectPeers(remapTarget);
  const okRes = await runConversion(
    pageOnlySrc,
    {
      nodeName: "Edge Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: pageOnlyBot, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: okPeers },
  );
  assert.equal(okRes.job.status, "completed");
  assert.equal(pageOnlySrc.state.bots.some((b) => b.id === pageOnlyBot), false, "source removed only after verified remap");
  const movedBot = remapTarget.state.bots.find((b) => b.name === "PageOnlyBot");
  assert.ok(movedBot && movedBot.id !== pageOnlyBot);

  // 4) Missing or tampered named content on destination fails receipt BEFORE source removal.
  const { ws: tamperSrc } = makeWorkspace(t);
  const { ws: tamperTgt } = makeWorkspace(t);
  const tamperBot = seedBot(tamperSrc, { name: "TamperGuardBot", memory: "" });
  const tamperPeopleDir = join(tamperSrc.dir, "memory", "@owner", "people");
  mkdirSync(tamperPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(tamperPeopleDir, "index.json"),
    JSON.stringify([{ slug: "sam", label: "Sam Authentic", bots: [tamperBot] }]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(tamperPeopleDir, "sam.jsonl"), [
    {
      v: 1,
      id: "mem_sam_auth",
      kind: "world",
      text: "Sam authentic note.",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: tamperBot },
      by: "migration",
      bots: [tamperBot],
      createdAt: 1700003001000,
      updatedAt: 1700003001000,
    },
  ]);
  const tamperKeepIds = tamperSrc.state.bots.filter((b) => b.id !== tamperBot).map((b) => b.id);
  const tamperedPeers = makeDirectPeers(tamperTgt, {
    intercept: async (_hostId, op, payload) => {
      if (op === "migrate.verify") {
        // Mutate the slug-only index label on target before read-back verification.
        const tgtIdx = join(tamperTgt.dir, "memory", "@owner", "people", "index.json");
        const cur = JSON.parse(readFileSync(tgtIdx, "utf8"));
        cur[0].label = "Sam Tampered";
        writeFileSync(tgtIdx, JSON.stringify(cur), { mode: 0o600 });
        return receiveMigration(tamperTgt, { serverId: "src", name: "Src", verify: async () => {} }, op, payload);
      }
      return undefined;
    },
  });
  const tamperRes = await runConversion(
    tamperSrc,
    {
      nodeName: "Edge Node",
      botActions: [
        ...tamperKeepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId: tamperBot, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers: tamperedPeers },
  );
  assert.equal(tamperRes.job.status, "failed", "tampered slug-only index label must fail verification");
  assert.equal(tamperSrc.state.bots.some((b) => b.id === tamperBot), true, "source bot must NOT be deleted on receipt failure");
  assert.equal(
    readJsonlFile(join(tamperPeopleDir, "sam.jsonl")).some((r) => r.id === "mem_sam_auth"),
    true,
    "source named records stay intact on receipt failure",
  );
});

test("Continuity transfer handles symlinked ancestor directories above ws.dir (macOS /var -> /private/var) while still rejecting in-root symlinks", async (t) => {
  const outer = tempDir(t);
  const realParent = join(outer, "real-parent");
  const linkParent = join(outer, "link-parent");
  mkdirSync(join(realParent, "src"), { recursive: true, mode: 0o700 });
  mkdirSync(join(realParent, "tgt"), { recursive: true, mode: 0o700 });
  symlinkSync(realParent, linkParent, "dir");

  const srcWs = new Workspace(join(linkParent, "src"), fakeClient().client, () => {});
  const tgtWs = new Workspace(join(linkParent, "tgt"), fakeClient().client, () => {});
  t.after(() => {
    srcWs.nodeHost.close();
    srcWs.hostDispatch.close();
    tgtWs.nodeHost.close();
    tgtWs.hostDispatch.close();
  });

  const botId = seedBot(srcWs, { name: "AncestorLinkBot", memory: "- Prefers espresso\n" });
  const dailyFile = botDailyPath(srcWs.dir, botId, "2026-04-01");
  mkdirSync(join(srcWs.dir, "memory", botId, "daily"), { recursive: true, mode: 0o700 });
  writeJsonlFile(dailyFile, [
    {
      v: 1,
      id: "mem_ancestor_daily",
      kind: "episode",
      text: "Checked macOS symlinked temp directory transfer.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId },
      by: "migration",
      createdAt: 1700004001000,
      updatedAt: 1700004001000,
    },
  ]);
  writeJsonlFile(ownerBankPath(srcWs.dir, "rule"), [
    {
      v: 1,
      id: "mem_ancestor_bank",
      kind: "rule",
      text: "Always verify passport expiration under symlinked ancestor paths.",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId },
      by: "migration",
      bots: [botId],
      createdAt: 1700004001500,
      updatedAt: 1700004001500,
    },
  ]);
  const peopleDir = join(srcWs.dir, "memory", "@owner", "people");
  mkdirSync(peopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(peopleDir, "index.json"),
    JSON.stringify([{ slug: "jordan", label: "Jordan", bots: [botId] }]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(peopleDir, "jordan.jsonl"), [
    {
      v: 1,
      id: "mem_ancestor_jordan",
      kind: "world",
      text: "Jordan works in Austin.",
      confidence: 0.95,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId },
      by: "migration",
      bots: [botId],
      createdAt: 1700004002000,
      updatedAt: 1700004002000,
    },
  ]);

  const preExport = exportBotBundle(srcWs, botId);
  assert.equal(
    (preExport.payload.continuity?.owner?.bank ?? []).some((e) => e.id === "mem_ancestor_bank"),
    true,
    "owner bank slice exported cleanly under symlinked ancestor",
  );

  const keepIds = srcWs.state.bots.filter((b) => b.id !== botId).map((b) => b.id);
  const peers = makeDirectPeers(tgtWs);
  const res = await runConversion(
    srcWs,
    {
      nodeName: "Mac Ancestor Node",
      botActions: [
        ...keepIds.map((id) => ({ botId: id, action: "keep" })),
        { botId, action: "move", targetHostId: "host-target" },
      ],
    },
    { peers },
  );
  assert.equal(res.job.status, "completed", `conversion under symlinked ancestor should succeed: ${JSON.stringify(res.job.results)}`);
  const movedBot = tgtWs.state.bots.find((b) => b.name === "AncestorLinkBot");
  assert.ok(movedBot, "moved bot exists on target workspace");
  assert.equal(
    readJsonlFile(join(tgtWs.dir, "memory", "@owner", "people", "jordan.jsonl")).some((r) => r.id === "mem_ancestor_jordan"),
    true,
    "named record imported cleanly under symlinked ancestor",
  );
  const explainedBank = explainTieredMemory(tgtWs, movedBot.id, { id: "mem_ancestor_bank", caller: "owner" });
  assert.equal(explainedBank.count, 1, "owner explain finds imported bank record under symlinked ancestor");

  // Symlinks inside the workspace root itself (daily or owner bank) must still be rejected.
  const secretFile = join(outer, "outside-secret.jsonl");
  writeFileSync(
    secretFile,
    JSON.stringify({
      v: 1,
      id: "mem_outside_leak",
      kind: "opinion",
      text: "Leaked outside bank file.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: movedBot.id },
      by: "migration",
      bots: [movedBot.id],
      createdAt: 1700004003000,
      updatedAt: 1700004003000,
    }) + "\n",
  );
  symlinkSync(secretFile, join(tgtWs.dir, "memory", movedBot.id, "daily", "2026-04-02.jsonl"));
  symlinkSync(secretFile, ownerBankPath(tgtWs.dir, "opinion"));
  const exportAfter = exportBotBundle(tgtWs, movedBot.id);
  const exportedFiles = Object.keys(exportAfter.payload.continuity?.files ?? {});
  assert.equal(
    exportedFiles.some((p) => p.includes("2026-04-02.jsonl")),
    false,
    "in-root daily symlink pointing outside ws.dir must still be skipped",
  );
  assert.equal(
    exportedFiles.some((p) => p.includes("2026-04-01.jsonl")),
    true,
    "legitimate daily file under symlinked ancestor is still exported",
  );
  const exportedBank = exportAfter.payload.continuity?.owner?.bank ?? [];
  assert.equal(
    exportedBank.some((e) => e.id === "mem_outside_leak"),
    false,
    "in-root owner bank symlink pointing outside ws.dir must still be skipped",
  );
  assert.equal(
    exportedBank.some((e) => e.id === "mem_ancestor_bank"),
    true,
    "legitimate owner bank file under symlinked ancestor is still exported",
  );
});

test("Round 1 #7: Bundle v2 import rebuilds closeness-ranked people-index (with groups, 2,048 B cap, no groups-index.md) and S6 domains", async (t) => {
  const { ws: srcWs } = makeWorkspace(t, "c6-bundle-src-");
  const { ws: tgtWs } = makeWorkspace(t, "c6-bundle-tgt-");
  const botId = srcWs.state.bots[0].id;
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;

  // Seed S4 people (closest partner + distant contact + child + 40 fillers to test 2,048 B cap) and S5 group.
  const peopleDir = join(srcWs.dir, "memory", "@owner", "people");
  const groupsDir = join(srcWs.dir, "memory", "@owner", "groups");
  mkdirSync(peopleDir, { recursive: true, mode: 0o700 });
  mkdirSync(groupsDir, { recursive: true, mode: 0o700 });

  const peopleIndex = [
    { slug: "zoe-partner", name: "Zoe Lin", aliases: ["Zo"], relation: "partner", lastSeen: now, mentions: [now, now - DAY], mentionCount: 2, bots: [botId], createdAt: now - DAY, updatedAt: now },
    { slug: "aaron-distant", name: "Aaron Cole", aliases: [], relation: "contact", lastSeen: now - 120 * DAY, mentions: [now - 120 * DAY], mentionCount: 1, bots: [botId], createdAt: now - 120 * DAY, updatedAt: now - 120 * DAY },
    { slug: "mia-child", name: "Mia Lin", aliases: ["Mimi"], relation: "daughter", isChild: true, lastSeen: now - DAY, mentions: [now - DAY], mentionCount: 1, bots: [botId], createdAt: now - DAY, updatedAt: now - DAY },
  ];
  writeJsonlFile(join(peopleDir, "zoe-partner.jsonl"), [
    { v: 1, id: "ppl_01MIGZOE000000000000000001", kind: "person", text: "Designs ceramic lamp shades in Seattle.", confidence: 0.95, sensitivity: "normal", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now, updatedAt: now, subject: { type: "person", slug: "zoe-partner" } },
  ]);
  writeJsonlFile(join(peopleDir, "aaron-distant.jsonl"), [
    { v: 1, id: "ppl_01MIGAARON0000000000000001", kind: "person", text: "Met once at a packaging workshop.", confidence: 0.9, sensitivity: "normal", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now - 120 * DAY, updatedAt: now - 120 * DAY, subject: { type: "person", slug: "aaron-distant" } },
  ]);
  writeJsonlFile(join(peopleDir, "mia-child.jsonl"), [
    { v: 1, id: "ppl_01MIGMIA000000000000000001", kind: "person", text: "Takes beginner cello lessons on Thursdays.", confidence: 0.95, sensitivity: "sensitive", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now - DAY, updatedAt: now - DAY, subject: { type: "person", slug: "mia-child" } },
  ]);
  for (let i = 0; i < 40; i++) {
    const slug = `filler-${String(i).padStart(2, "0")}`;
    const ts = now - (i + 10) * DAY;
    peopleIndex.push({ slug, name: `Contact ${String(i).padStart(2, "0")}`, aliases: [], relation: "contact", lastSeen: ts, mentions: [ts], mentionCount: 1, bots: [botId], createdAt: ts, updatedAt: ts });
    writeJsonlFile(join(peopleDir, `${slug}.jsonl`), [
      { v: 1, id: `ppl_01MIGFIL${String(i).padStart(2, "0")}0000000000000001`, kind: "person", text: `Synthetic migrated contact number ${i} working on industrial typography.`, confidence: 0.9, sensitivity: "normal", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: ts, updatedAt: ts, subject: { type: "person", slug } },
    ]);
  }
  writeFileSync(join(peopleDir, "index.json"), JSON.stringify(peopleIndex, null, 2), { mode: 0o600 });

  writeFileSync(
    join(groupsDir, "index.json"),
    JSON.stringify([
      { slug: "cedar-club", name: "Cedar Club", aliases: ["Book Club"], relation: "book club", lastSeen: now, mentions: [now, now - DAY], mentionCount: 2, bots: [botId], createdAt: now - DAY, updatedAt: now },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(groupsDir, "cedar-club.jsonl"), [
    { v: 1, id: "grp_01MIGCEDAR0000000000000001", kind: "group", text: "Meets every third Thursday evening.", confidence: 0.95, sensitivity: "normal", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now, updatedAt: now, subject: { type: "group", slug: "cedar-club" } },
  ]);

  // Seed S3 owner bank with public domain (food) and sensitive domains (health, finance).
  mkdirSync(join(srcWs.dir, "memory", "@owner", "bank"), { recursive: true, mode: 0o700 });
  writeJsonlFile(ownerBankPath(srcWs.dir, "opinion"), [
    { v: 1, id: "mem_01MIGFOOD00000000000000001", kind: "opinion", domain: "food", text: "Prefers black sesame gelato.", confidence: 0.9, sensitivity: "normal", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now, updatedAt: now },
  ]);
  writeJsonlFile(ownerBankPath(srcWs.dir, "world"), [
    { v: 1, id: "mem_01MIGHEALTH00000000000001", kind: "world", domain: "health", text: "Schedules annual dental cleanings in May.", confidence: 0.95, sensitivity: "sensitive", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now, updatedAt: now },
    { v: 1, id: "mem_01MIGFIN000000000000000001", kind: "world", domain: "finance", text: "Holds a retirement brokerage account.", confidence: 0.95, sensitivity: "sensitive", source: { type: "legacy", file: "MEMORY.md", line: 1, botId }, by: "migration", bots: [botId], createdAt: now, updatedAt: now },
  ]);

  const exported = exportBotBundle(srcWs, botId);
  const payloadBuf = Buffer.from(JSON.stringify(exported.payload), "utf8");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const peer = { serverId: "src-c6", name: "Source C6", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", {
    transferId: "tr-c6-r1",
    jobId: "job-c6-r1",
    manifest: exported.manifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  await receiveMigration(tgtWs, peer, "migrate.chunk", {
    transferId: "tr-c6-r1",
    index: 0,
    data: payloadBuf.toString("base64"),
    sha256: chunkSha,
  });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-c6-r1" });
  assert.equal(verifyTransferReceipt(exported.manifest, committed.verification).ok, true);
  const derivedDir = join(tgtWs.dir, "memory", committed.targetBotId, "derived");

  // People INDEX includes Zoe (partner, first by closeness), child Mia (name + relation only), and Cedar Club group,
  // stays within 2,048 B UTF-8, and does NOT write unused groups-index.md.
  const peopleIdxPath = join(derivedDir, "people-index.md");
  assert.equal(existsSync(peopleIdxPath), true);
  assert.equal(existsSync(join(derivedDir, "groups-index.md")), false, "must not write unused groups-index.md");
  const peopleIdx = readFileSync(peopleIdxPath, "utf8").trim();
  assert.ok(Buffer.byteLength(peopleIdx, "utf8") <= 2048, `exceeded 2,048 B cap: ${Buffer.byteLength(peopleIdx, "utf8")}`);
  const lines = peopleIdx.split("\n");
  assert.match(lines[0], /^- Zoe Lin \(Zo\) · partner/, "closest person ranked first, not alphabetical");
  assert.ok(lines.includes("- Mia Lin · daughter"), "child line shows name and relation only");
  assert.doesNotMatch(peopleIdx, /Mimi|cello lessons/);
  assert.match(peopleIdx, /Cedar Club \(Book Club\) · book club/, "groups included in people-index.md");
  assert.doesNotMatch(peopleIdx, /Aaron Cole/, "distant contact trimmed under 2,048 B cap");

  // S6 domains rebuilt automatically on import (food included, health/finance excluded).
  const domainsDigest = readFileSync(join(derivedDir, "domains.md"), "utf8");
  assert.match(domainsDigest, /- food:.*black sesame gelato/);
  assert.doesNotMatch(domainsDigest, /dental|brokerage|health|finance/i);
  assert.equal(existsSync(join(derivedDir, "domains", "food.md")), true);
  assert.equal(existsSync(join(derivedDir, "domains", "health.md")), false);
  assert.equal(existsSync(join(derivedDir, "domains", "finance.md")), false);
});

test("Sentinel #5 & #6: mixed-origin transfer strips other bot's summary and unrelated saves preserve imported colliding-slug rows", async (t) => {
  const { readPersonPage, renderPeopleIndexForBot } = await import("../desktop/people-graph.mjs");
  const { ws: srcWs } = makeWorkspace(t, "c6-sent56-src-");
  const { ws: tgtWs } = makeWorkspace(t, "c6-sent56-tgt-");
  const now = Date.now();

  const botA = { id: "bot-a", name: "Bot A", role: "Helper", prompt: "Help." };
  const botB = { id: "bot-b", name: "Bot B", role: "Planner", prompt: "Plan." };
  srcWs.state.bots.push(botA, botB);
  srcWs.save();

  // #5: Mixed-origin page on srcWs where Bot A authored summaryBy: "bot-a" and both bots have facts.
  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  mkdirSync(srcPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(srcPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Alpha",
        aliases: ["AA-Src"],
        relation: "coworker",
        summary: "Bot A private summary",
        summaryBy: "bot-a",
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["bot-a", "bot-b"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(srcPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01SENT5A000000000000000001",
      kind: "person",
      text: "Bot A fact about Alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-a" },
      by: "bot",
      bots: ["bot-a"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
    {
      v: 1,
      id: "ppl_01SENT5B000000000000000001",
      kind: "person",
      text: "Bot B fact about Alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-b" },
      by: "bot",
      bots: ["bot-b"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  // Exporting Bot B MUST strip Bot A's summary and summaryBy; exporting Bot A MUST keep its own summary.
  const expB = exportBotBundle(srcWs, "bot-b");
  const idxRowB = expB.payload.continuity.owner.people.index.find((r) => r.slug === "alice");
  assert.ok(idxRowB);
  assert.equal(idxRowB.summary, undefined, "moving Bot B must not carry Bot A's summary");
  assert.equal(idxRowB.summaryBy, undefined, "moving Bot B must not carry Bot A's summaryBy");

  const expA = exportBotBundle(srcWs, "bot-a");
  const idxRowA = expA.payload.continuity.owner.people.index.find((r) => r.slug === "alice");
  assert.equal(idxRowA.summary, "Bot A private summary", "moving Bot A keeps its own authorized summary");

  // #6: Destination already has `target-other`'s private "alice" with different aliases and metadata.
  const targetOther = { id: "target-other", name: "Target Other", role: "Helper", prompt: "Help." };
  tgtWs.state.bots.push(targetOther);
  tgtWs.save();
  const tgtPeopleDir = join(tgtWs.dir, "memory", "@owner", "people");
  mkdirSync(tgtPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(tgtPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Target",
        aliases: ["AT-Private"],
        relation: "mentor",
        summary: "Target private summary",
        summaryBy: "target-other",
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["target-other"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(tgtPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01SENT6T000000000000000001",
      kind: "person",
      text: "Target-other fact about Alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "bot",
      bots: ["target-other"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  // Import Bot A into destination workspace (creating colliding same-slug rows in index.json).
  const payloadBuf = Buffer.from(JSON.stringify(expA.payload), "utf8");
  const chunkSha = createHash("sha256").update(payloadBuf).digest("hex");
  const peer = { serverId: "src-s6", name: "Source S6", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", {
    transferId: "tr-s6",
    jobId: "job-s6",
    manifest: expA.manifest,
    totalChunks: 1,
    totalBytes: payloadBuf.length,
  });
  await receiveMigration(tgtWs, peer, "migrate.chunk", {
    transferId: "tr-s6",
    index: 0,
    data: payloadBuf.toString("base64"),
    sha256: chunkSha,
  });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-s6" });
  const movedBotId = committed.targetBotId;

  // Perform an UNRELATED save on destination workspace! Both scoped "alice" rows MUST survive!
  tgtWs.peopleSave({ kind: "person", name: "Unrelated Bob", relation: "friend", fact: "Builds model trains." });

  const afterIndex = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8"));
  const aliceRows = afterIndex.filter((r) => r.slug === "alice");
  assert.equal(aliceRows.length, 2, "unrelated save must preserve both scoped colliding-slug rows");

  // Both bots read ONLY their own scoped metadata and facts (never pairing facts with the other's private aliases).
  const readTarget = readPersonPage(tgtWs, { botId: "target-other", caller: "bot", slug: "alice" });
  assert.equal(readTarget.found, true);
  assert.equal(readTarget.name, "Alice Target");
  assert.deepEqual(readTarget.aliases, ["AT-Private"]);
  assert.equal(readTarget.summary, "Target private summary");
  assert.doesNotMatch(readTarget.markdown, /Alice Alpha|AA-Src|Bot A fact/);

  const readMoved = readPersonPage(tgtWs, { botId: movedBotId, caller: "bot", slug: "alice" });
  assert.equal(readMoved.found, true);
  assert.equal(readMoved.name, "Alice Alpha");
  assert.deepEqual(readMoved.aliases, ["AA-Src"]);
  assert.equal(readMoved.summary, "Bot A private summary");
  assert.doesNotMatch(readMoved.markdown, /Alice Target|AT-Private|Target-other fact/);

  const idxTarget = renderPeopleIndexForBot(tgtWs, "target-other");
  assert.match(idxTarget, /Alice Target \(AT-Private\)/);
  assert.doesNotMatch(idxTarget, /Alice Alpha|AA-Src/);

  const idxMoved = renderPeopleIndexForBot(tgtWs, movedBotId);
  assert.match(idxMoved, /Alice Alpha \(AA-Src\)/);
  assert.doesNotMatch(idxMoved, /Alice Target|AT-Private/);
});

test("Sentinel R2 #3 & #5: owner summary scoped to A excluded from B's export, and colliding-slug mutations refuse ambiguity and preserve siblings", async (t) => {
  const {
    deletePersonOrGroup,
    erasePersonOrGroup,
    forgetPersonFact,
    mergePeopleOrGroups,
    readEntityEntries,
    readPersonPage,
    upsertPersonOrGroup,
  } = await import("../desktop/people-graph.mjs");
  const { ws: srcWs } = makeWorkspace(t, "c6-r2-src-");
  const { ws: tgtWs } = makeWorkspace(t, "c6-r2-tgt-");
  const now = Date.now();

  const botA = { id: "bot-a", name: "Bot A", role: "Helper", prompt: "Help." };
  const botB = { id: "bot-b", name: "Bot B", role: "Planner", prompt: "Plan." };
  srcWs.state.bots.push(botA, botB);
  srcWs.save();

  // #3: Owner authors a summary explicitly scoped to bot-a; bot-b contributes while sharing is on;
  // exporting bot-b MUST NOT include the owner's bot-a-scoped summary!
  upsertPersonOrGroup(
    srcWs,
    { kind: "person", name: "Quinn Ray", relation: "friend", summary: "Owner summary for A only", fact: "Bot A fact.", botId: "bot-a" },
    { by: "owner", now },
  );
  srcWs.setPreferences({ continuityShare: "people" });
  upsertPersonOrGroup(
    srcWs,
    { kind: "person", slug: "quinn-ray", fact: "Bot B fact.", botId: "bot-b" },
    { by: "bot", skipSourceCheck: true, botId: "bot-b", source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-b" }, now: now + 1000 },
  );
  srcWs.setPreferences({ continuityShare: "off" });

  const expB = exportBotBundle(srcWs, "bot-b");
  const quinnB = expB.payload.continuity.owner.people.index.find((r) => r.slug === "quinn-ray");
  assert.ok(quinnB);
  assert.equal(quinnB.summary, undefined, "Bot B export must not carry owner summary bound to Bot A");
  assert.equal(quinnB.summaryBots, undefined);

  const expA = exportBotBundle(srcWs, "bot-a");
  const quinnA = expA.payload.continuity.owner.people.index.find((r) => r.slug === "quinn-ray");
  assert.equal(quinnA.summary, "Owner summary for A only");

  // #5: Set up colliding imported "alice" rows on tgtWs (target-other + moved bot-a), plus a pre-existing erased tombstone in alice.jsonl.
  const targetOther = { id: "target-other", name: "Target Other", role: "Helper", prompt: "Help." };
  tgtWs.state.bots.push(targetOther);
  tgtWs.save();
  const tgtPeopleDir = join(tgtWs.dir, "memory", "@owner", "people");
  mkdirSync(tgtPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(tgtPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Target",
        aliases: ["AT-Private"],
        relation: "mentor",
        summary: "Target private summary",
        summaryBy: "target-other",
        summaryBots: ["target-other"],
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["target-other"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(tgtPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01R2SIBT000000000000000001",
      kind: "person",
      text: "Target-other fact on alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "bot",
      bots: ["target-other"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
    {
      v: 1,
      id: "ppl_01R2ERASE00000000000000001",
      kind: "person",
      text: "",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "owner",
      bots: ["target-other"],
      createdAt: now - 5000,
      updatedAt: now - 5000,
      subject: { type: "person", slug: "alice" },
      tombstone: { at: now - 4000, by: "owner", reason: "erased" },
      textHash: "hmac-preserve-erased-tombstone-sentinel",
    },
  ]);

  // Seed a colliding "alice" on srcWs for bot-a and migrate it into tgtWs.
  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  const srcIdx = JSON.parse(readFileSync(join(srcPeopleDir, "index.json"), "utf8"));
  srcIdx.push({
    slug: "alice",
    name: "Alice Alpha",
    aliases: ["AA-Alpha"],
    relation: "coworker",
    summary: "Alpha summary",
    summaryBy: "bot-a",
    summaryBots: ["bot-a"],
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: ["bot-a"],
    createdAt: now,
    updatedAt: now,
  });
  writeFileSync(join(srcPeopleDir, "index.json"), JSON.stringify(srcIdx), { mode: 0o600 });
  writeJsonlFile(join(srcPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01R2SIBA000000000000000001",
      kind: "person",
      text: "Alpha fact one on alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-a" },
      by: "bot",
      bots: ["bot-a"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
    {
      v: 1,
      id: "ppl_01R2SIBA000000000000000002",
      kind: "person",
      text: "Alpha fact two on alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-a" },
      by: "bot",
      bots: ["bot-a"],
      createdAt: now + 100,
      updatedAt: now + 100,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  const expAlice = exportBotBundle(srcWs, "bot-a");
  const buf = Buffer.from(JSON.stringify(expAlice.payload), "utf8");
  const sha = createHash("sha256").update(buf).digest("hex");
  const peer = { serverId: "src-r2", name: "Source R2", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", { transferId: "tr-r2", jobId: "job-r2", manifest: expAlice.manifest, totalChunks: 1, totalBytes: buf.length });
  await receiveMigration(tgtWs, peer, "migrate.chunk", { transferId: "tr-r2", index: 0, data: buf.toString("base64"), sha256: sha });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-r2" });
  const movedId = committed.targetBotId;

  // Ambiguous destructive requests MUST refuse before any write!
  assert.throws(() => deletePersonOrGroup(tgtWs, "person", "alice"), /Multiple bot-scoped/);
  assert.throws(() => erasePersonOrGroup(tgtWs, tgtWs.memory, { kind: "person", slug: "alice" }), /Multiple bot-scoped/);
  assert.throws(() => tgtWs.peopleSave({ kind: "person", slug: "alice", relation: "changed" }), /Multiple bot-scoped/);

  // Bot merge targeting colliding "alice" MUST resolve ONLY movedId's row, never leaking target-other's name/aliases!
  upsertPersonOrGroup(
    tgtWs,
    { kind: "person", name: "Alice Dup", fact: "Moved bot dup fact.", botId: movedId },
    { by: "bot", skipSourceCheck: true, botId: movedId, source: { type: "legacy", file: "MEMORY.md", line: 1, botId: movedId }, now: now + 200 },
  );
  const merged = mergePeopleOrGroups(tgtWs, { kind: "person", sourceSlug: "alice-dup", targetSlug: "alice", botId: movedId, by: "bot", now: now + 300 });
  assert.equal(merged.record.name, "Alice Alpha");
  assert.doesNotMatch(JSON.stringify(merged.record), /Alice Target|AT-Private|target-other/);

  // Targeted forget on movedId's fact MUST NOT disturb target-other's metadata, bots, or facts!
  forgetPersonFact(tgtWs, { entryId: "ppl_01R2SIBA000000000000000001", by: "owner", now: now + 400 });
  const afterForgetTarget = readPersonPage(tgtWs, { botId: "target-other", caller: "bot", slug: "alice" });
  assert.equal(afterForgetTarget.name, "Alice Target");
  assert.deepEqual(afterForgetTarget.bots, ["target-other"]);
  assert.equal(afterForgetTarget.facts.length, 1);

  // Targeted erase of movedId's colliding row removes ONLY movedId's row & facts; target-other metadata, facts, and erase hashes survive!
  erasePersonOrGroup(tgtWs, tgtWs.memory, { kind: "person", slug: "alice", botId: movedId }, { now: now + 500 });
  const remainingIndex = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8")).filter((r) => r.slug === "alice");
  assert.equal(remainingIndex.length, 1);
  assert.equal(remainingIndex[0].name, "Alice Target");
  assert.deepEqual(remainingIndex[0].bots, ["target-other"]);
  const remainingRecs = readEntityEntries(tgtWs.dir, "person", "alice");
  assert.ok(remainingRecs.some((r) => r.id === "ppl_01R2SIBT000000000000000001" && r.text === "Target-other fact on alice."), "sibling fact survived targeted erase");
  assert.ok(remainingRecs.some((r) => r.id === "ppl_01R2ERASE00000000000000001" && r.textHash === "hmac-preserve-erased-tombstone-sentinel"), "prior erase hash survived targeted erase");
  assert.ok(remainingRecs.some((r) => r.id === "ppl_01R2SIBA000000000000000002" && r.tombstone?.reason === "erased" && r.textHash), "targeted row's fact erased with hash");

  // Re-add a colliding row for a second bot and verify targeted delete also preserves target-other and erase hashes!
  const idxForDel = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8"));
  idxForDel.push({ slug: "alice", name: "Alice Temp", aliases: [], relation: "", lastSeen: now, mentions: [now], mentionCount: 1, bots: [movedId], createdAt: now, updatedAt: now });
  writeFileSync(join(tgtPeopleDir, "index.json"), JSON.stringify(idxForDel), { mode: 0o600 });
  deletePersonOrGroup(tgtWs, "person", "alice", { botId: movedId, now: now + 600 });
  const afterDelIdx = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8")).filter((r) => r.slug === "alice");
  assert.equal(afterDelIdx.length, 1);
  assert.equal(afterDelIdx[0].name, "Alice Target");
  const afterDelRecs = readEntityEntries(tgtWs.dir, "person", "alice");
  assert.ok(afterDelRecs.some((r) => r.id === "ppl_01R2SIBT000000000000000001" && !r.tombstone), "sibling fact survived targeted delete");
  assert.ok(afterDelRecs.some((r) => r.textHash === "hmac-preserve-erased-tombstone-sentinel"), "erase hash survived targeted delete");
});

test("Sentinel R3 #1 & #3: Settings metadata edit preserves export summary isolation, and colliding-slug replacements & child upkeep never touch sibling data", async (t) => {
  const { readEntityEntries, readPersonPage, upsertPersonOrGroup } = await import("../desktop/people-graph.mjs");
  const { ws: srcWs } = makeWorkspace(t, "c6-r3-src-");
  const { ws: tgtWs } = makeWorkspace(t, "c6-r3-tgt-");
  const now = Date.now();

  const botA = { id: "bot-a", name: "Bot A", role: "Helper", prompt: "Help." };
  const botB = { id: "bot-b", name: "Bot B", role: "Planner", prompt: "Plan." };
  srcWs.state.bots.push(botA, botB);
  srcWs.save();

  // R3 #1 export check: owner summary scoped to A -> B contributes under sharing -> Settings metadata edit resends unchanged summary -> sharing off -> B export MUST NOT include summary!
  upsertPersonOrGroup(
    srcWs,
    { kind: "person", name: "Tessa Export", relation: "friend", summary: "Owner A-only export summary", fact: "Bot A fact.", botId: "bot-a" },
    { by: "owner", now },
  );
  srcWs.setPreferences({ continuityShare: "people" });
  upsertPersonOrGroup(
    srcWs,
    { kind: "person", slug: "tessa-export", fact: "Bot B fact.", botId: "bot-b" },
    { by: "bot", skipSourceCheck: true, botId: "bot-b", source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-b" }, now: now + 500 },
  );
  srcWs.peopleSave({
    kind: "person",
    slug: "tessa-export",
    name: "Tessa Export",
    aliases: [],
    relation: "close friend",
    summary: "Owner A-only export summary",
    isChild: false,
  });
  srcWs.setPreferences({ continuityShare: "off" });

  const expB = exportBotBundle(srcWs, "bot-b");
  const tessaB = expB.payload.continuity.owner.people.index.find((r) => r.slug === "tessa-export");
  assert.equal(tessaB.summary, undefined, "Bot B export must not gain A-only summary after Settings metadata edit");

  // R3 #3: colliding imported "alice" rows on tgtWs (`target-other` adult vs `movedId` later reclassified as child).
  const targetOther = { id: "target-other", name: "Target Other", role: "Helper", prompt: "Help." };
  tgtWs.state.bots.push(targetOther);
  tgtWs.save();
  const tgtPeopleDir = join(tgtWs.dir, "memory", "@owner", "people");
  mkdirSync(tgtPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(tgtPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Target",
        aliases: ["AT-Adult"],
        relation: "mentor",
        summary: "Adult mentor summary",
        summaryBy: "target-other",
        summaryBots: ["target-other"],
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["target-other"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(tgtPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01R3TARSIB0000000000000001",
      kind: "person",
      text: "Shared keyword fact owned by target-other.",
      confidence: 0.85,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "bot",
      bots: ["target-other"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  // Seed colliding "alice" on srcWs for bot-a and import into tgtWs.
  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  const srcIdx = JSON.parse(readFileSync(join(srcPeopleDir, "index.json"), "utf8"));
  srcIdx.push({
    slug: "alice",
    name: "Alice Alpha",
    aliases: ["AA-Child"],
    relation: "family",
    summary: "Alpha summary",
    summaryBy: "bot-a",
    summaryBots: ["bot-a"],
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: ["bot-a"],
    createdAt: now,
    updatedAt: now,
  });
  writeFileSync(join(srcPeopleDir, "index.json"), JSON.stringify(srcIdx), { mode: 0o600 });
  writeJsonlFile(join(srcPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01R3ALPSIB0000000000000001",
      kind: "person",
      text: "Shared keyword fact owned by alpha.",
      confidence: 0.85,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-a" },
      by: "bot",
      bots: ["bot-a"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  const expA = exportBotBundle(srcWs, "bot-a");
  const buf = Buffer.from(JSON.stringify(expA.payload), "utf8");
  const sha = createHash("sha256").update(buf).digest("hex");
  const peer = { serverId: "src-r3", name: "Source R3", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", { transferId: "tr-r3", jobId: "job-r3", manifest: expA.manifest, totalChunks: 1, totalBytes: buf.length });
  await receiveMigration(tgtWs, peer, "migrate.chunk", { transferId: "tr-r3", index: 0, data: buf.toString("base64"), sha256: sha });
  const committed = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-r3" });
  const movedId = committed.targetBotId;

  // Ambiguous `bots` array spanning both colliding rows MUST be refused before any write.
  assert.throws(
    () => tgtWs.peopleSave({ kind: "person", slug: "alice", bots: ["target-other", movedId], fact: "Nope." }),
    /Ambiguous bot selector/,
  );

  // Targeted replacement using `bots: [movedId]` and substring `replaces: "Shared keyword"` MUST replace ONLY movedId's fact!
  tgtWs.peopleSave({
    kind: "person",
    slug: "alice",
    bots: [movedId],
    fact: "Updated alpha fact on alice.",
    replaces: "Shared keyword",
  });
  const afterReplace = readEntityEntries(tgtWs.dir, "person", "alice");
  const targetFactAfterReplace = afterReplace.find((r) => r.id === "ppl_01R3TARSIB0000000000000001");
  assert.equal(targetFactAfterReplace.supersededBy, undefined, "sibling fact must NOT be superseded by targeted replacement");
  assert.equal(targetFactAfterReplace.text, "Shared keyword fact owned by target-other.");

  // Hourly child upkeep on movedId's colliding row MUST NOT retire or mutate target-other's adult sibling row!
  tgtWs.state.chats.push({
    id: "chat-r3-child",
    botId: movedId,
    title: "Child chat",
    createdBy: "owner",
    messages: [{ role: "user", text: "Alice Alpha is my daughter.", time: now + 5000 }],
  });
  tgtWs.save();
  const childUpkeep = await tgtWs.upkeep.runPass("people", { force: true, window: "2026-12-10T18:hourly" });
  assert.equal(childUpkeep.status, "promoted", JSON.stringify(childUpkeep));

  // Verify target-other's sibling metadata and live fact remain completely untouched!
  const targetPage = readPersonPage(tgtWs, { botId: "target-other", caller: "bot", slug: "alice" });
  assert.equal(targetPage.found, true);
  assert.equal(targetPage.name, "Alice Target");
  assert.equal(targetPage.isChild, false);
  assert.equal(targetPage.summary, "Adult mentor summary");
  const targetFactAfterUpkeep = readEntityEntries(tgtWs.dir, "person", "alice").find((r) => r.id === "ppl_01R3TARSIB0000000000000001");
  assert.equal(targetFactAfterUpkeep.sensitivity, "normal", "sibling fact must remain normal");
  assert.equal(targetFactAfterUpkeep.supersededBy, undefined, "sibling fact must NOT be retired by child upkeep on sibling row");

  // Verify movedId's row WAS tightened to child!
  const movedPage = readPersonPage(tgtWs, { botId: movedId, caller: "bot", slug: "alice" });
  assert.equal(movedPage.found, true);
  assert.equal(movedPage.isChild, true);
});

test("Sentinel R4 #2: colliding-slug erase preserves untouched metadata-only siblings, preflights/refuses shared-fact scoped erase, and keeps global erase intact", async (t) => {
  const {
    deletePersonOrGroup,
    erasePersonOrGroup,
    readEntityEntries,
  } = await import("../desktop/people-graph.mjs");
  const { eraseTieredEntry } = await import("../desktop/memory-tier.mjs");
  const { ws: srcWs } = makeWorkspace(t, "c6-r4-src-");
  const { ws: tgtWs } = makeWorkspace(t, "c6-r4-tgt-");
  const now = Date.now();

  const botA = { id: "bot-a", name: "Bot A", role: "Helper", prompt: "Help." };
  srcWs.state.bots.push(botA);
  srcWs.save();
  const targetOther = { id: "target-other", name: "Target Other", role: "Helper", prompt: "Help." };
  tgtWs.state.bots.push(targetOther);
  tgtWs.save();

  // Case (a): tgtWs has a METADATA-ONLY `alice` row for `target-other` (0 entries in alice.jsonl).
  // Migrate `bot-a` with a colliding `alice` row + fact `ppl_01R4META000000000000000001`.
  const tgtPeopleDir = join(tgtWs.dir, "memory", "@owner", "people");
  mkdirSync(tgtPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(tgtPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Meta Only",
        aliases: ["AMO"],
        relation: "mentor",
        summary: "Target metadata-only sibling summary",
        summaryBy: "target-other",
        summaryBots: ["target-other"],
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["target-other"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );

  const srcPeopleDir = join(srcWs.dir, "memory", "@owner", "people");
  mkdirSync(srcPeopleDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(srcPeopleDir, "index.json"),
    JSON.stringify([
      {
        slug: "alice",
        name: "Alice Migrated",
        aliases: ["AMig"],
        relation: "coworker",
        summary: "Migrated summary",
        summaryBy: "bot-a",
        summaryBots: ["bot-a"],
        lastSeen: now,
        mentions: [now],
        mentionCount: 1,
        bots: ["bot-a"],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    { mode: 0o600 },
  );
  writeJsonlFile(join(srcPeopleDir, "alice.jsonl"), [
    {
      v: 1,
      id: "ppl_01R4META000000000000000001",
      kind: "person",
      text: "Migrated alpha fact on alice.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-a" },
      by: "bot",
      bots: ["bot-a"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "alice" },
    },
  ]);

  const expMeta = exportBotBundle(srcWs, "bot-a");
  const bufMeta = Buffer.from(JSON.stringify(expMeta.payload), "utf8");
  const shaMeta = createHash("sha256").update(bufMeta).digest("hex");
  const peer = { serverId: "src-r4", name: "Source R4", verify: async () => {} };
  await receiveMigration(tgtWs, peer, "migrate.begin", { transferId: "tr-r4a", jobId: "job-r4a", manifest: expMeta.manifest, totalChunks: 1, totalBytes: bufMeta.length });
  await receiveMigration(tgtWs, peer, "migrate.chunk", { transferId: "tr-r4a", index: 0, data: bufMeta.toString("base64"), sha256: shaMeta });
  const committedA = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-r4a" });
  const movedIdA = committedA.targetBotId;

  // Erasing `ppl_01R4META000000000000000001` via `eraseTieredEntry` drops ONLY `movedIdA`'s row;
  // untouched metadata-only sibling `Alice Meta Only` MUST survive intact!
  eraseTieredEntry(tgtWs, tgtWs.memory, { id: "ppl_01R4META000000000000000001" }, { now: now + 500 });
  const idxAfterMetaErase = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8")).filter((r) => r.slug === "alice");
  assert.equal(idxAfterMetaErase.length, 1, "untouched metadata-only sibling must survive erase of colliding row");
  assert.equal(idxAfterMetaErase[0].name, "Alice Meta Only");
  assert.equal(idxAfterMetaErase[0].summary, "Target metadata-only sibling summary");
  assert.deepEqual(idxAfterMetaErase[0].bots, ["target-other"]);

  // Case (b): Migration produces TWO distinct per-bot `bob` metadata rows referring to ONE shared fact ID
  // (`ppl_01R4SHRD000000000000000001` owned by both `target-other` and `movedIdB`) plus a bot-b-only fact.
  const botB = { id: "bot-b", name: "Bot B", role: "Planner", prompt: "Plan." };
  srcWs.state.bots.push(botB);
  srcWs.save();

  const tgtIdxB = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8"));
  tgtIdxB.push({
    slug: "bob",
    name: "Bob Target",
    aliases: ["BT"],
    relation: "friend",
    summary: "Target Bob summary",
    summaryBy: "target-other",
    summaryBots: ["target-other"],
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: ["target-other"],
    createdAt: now,
    updatedAt: now,
  });
  writeFileSync(join(tgtPeopleDir, "index.json"), JSON.stringify(tgtIdxB), { mode: 0o600 });
  writeJsonlFile(join(tgtPeopleDir, "bob.jsonl"), [
    {
      v: 1,
      id: "ppl_01R4SHRD000000000000000001",
      kind: "person",
      text: "Shared migrated fact on bob.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "target-other" },
      by: "bot",
      bots: ["target-other"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "bob" },
    },
  ]);

  const srcIdxB = JSON.parse(readFileSync(join(srcPeopleDir, "index.json"), "utf8"));
  srcIdxB.push({
    slug: "bob",
    name: "Bob Migrated",
    aliases: ["BM"],
    relation: "colleague",
    summary: "Migrated Bob summary",
    summaryBy: "bot-b",
    summaryBots: ["bot-b"],
    lastSeen: now,
    mentions: [now],
    mentionCount: 1,
    bots: ["bot-b"],
    createdAt: now,
    updatedAt: now,
  });
  writeFileSync(join(srcPeopleDir, "index.json"), JSON.stringify(srcIdxB), { mode: 0o600 });
  writeJsonlFile(join(srcPeopleDir, "bob.jsonl"), [
    {
      v: 1,
      id: "ppl_01R4SHRD000000000000000001",
      kind: "person",
      text: "Shared migrated fact on bob.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 1, botId: "bot-b" },
      by: "bot",
      bots: ["bot-b"],
      createdAt: now,
      updatedAt: now,
      subject: { type: "person", slug: "bob" },
    },
    {
      v: 1,
      id: "ppl_01R4ONLY000000000000000001",
      kind: "person",
      text: "Bot-b-only fact on bob.",
      confidence: 0.9,
      sensitivity: "normal",
      source: { type: "legacy", file: "MEMORY.md", line: 2, botId: "bot-b" },
      by: "bot",
      bots: ["bot-b"],
      createdAt: now + 100,
      updatedAt: now + 100,
      subject: { type: "person", slug: "bob" },
    },
  ]);

  const expBob = exportBotBundle(srcWs, "bot-b");
  const bufBob = Buffer.from(JSON.stringify(expBob.payload), "utf8");
  const shaBob = createHash("sha256").update(bufBob).digest("hex");
  await receiveMigration(tgtWs, peer, "migrate.begin", { transferId: "tr-r4b", jobId: "job-r4b", manifest: expBob.manifest, totalChunks: 1, totalBytes: bufBob.length });
  await receiveMigration(tgtWs, peer, "migrate.chunk", { transferId: "tr-r4b", index: 0, data: bufBob.toString("base64"), sha256: shaBob });
  const committedB = await receiveMigration(tgtWs, peer, "migrate.commit", { transferId: "tr-r4b" });
  const movedIdB = committedB.targetBotId;

  // Confirm migration created two colliding `bob` metadata rows and one shared fact ID owned by both bots.
  const beforeIdxRaw = readFileSync(join(tgtPeopleDir, "index.json"), "utf8");
  const beforeBobRaw = readFileSync(join(tgtPeopleDir, "bob.jsonl"), "utf8");
  assert.equal(JSON.parse(beforeIdxRaw).filter((r) => r.slug === "bob").length, 2);
  const sharedBefore = readEntityEntries(tgtWs.dir, "person", "bob").find((r) => r.id === "ppl_01R4SHRD000000000000000001");
  assert.deepEqual(sharedBefore.bots.slice().sort(), ["target-other", movedIdB].sort());

  // Scoped single-bot erase MUST preflight and refuse BEFORE ANY WRITES (zero partial changes)!
  assert.throws(
    () => erasePersonOrGroup(tgtWs, tgtWs.memory, { kind: "person", slug: "bob", botId: movedIdB }, { now: now + 1000 }),
    /Cannot isolate single-bot erase/,
  );
  assert.equal(readFileSync(join(tgtPeopleDir, "index.json"), "utf8"), beforeIdxRaw, "refused scoped erase must leave index.json untouched");
  assert.equal(readFileSync(join(tgtPeopleDir, "bob.jsonl"), "utf8"), beforeBobRaw, "refused scoped erase must leave bob.jsonl untouched");

  // Scoped soft delete detaches ONLY movedIdB from the shared fact while keeping target-other's row & fact live!
  deletePersonOrGroup(tgtWs, "person", "bob", { botId: movedIdB, now: now + 1100 });
  const idxAfterDel = JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8")).filter((r) => r.slug === "bob");
  assert.equal(idxAfterDel.length, 1);
  assert.equal(idxAfterDel[0].name, "Bob Target");
  const bobAfterDel = readEntityEntries(tgtWs.dir, "person", "bob");
  const sharedAfterDel = bobAfterDel.find((r) => r.id === "ppl_01R4SHRD000000000000000001");
  assert.equal(sharedAfterDel.tombstone, undefined, "shared fact must remain live for sibling row after scoped delete");
  assert.deepEqual(sharedAfterDel.bots, ["target-other"]);

  // Sentinel R5 #1: with exactly one `bob` row left (target-other's), a stale scoped retry for movedIdB
  // must refuse before any write and never fall back to the remaining row or the shared slug file.
  const staleIdxRaw = readFileSync(join(tgtPeopleDir, "index.json"), "utf8");
  const staleBobRaw = readFileSync(join(tgtPeopleDir, "bob.jsonl"), "utf8");
  assert.throws(() => deletePersonOrGroup(tgtWs, "person", "bob", { botId: movedIdB, now: now + 1150 }), /not found for bot/);
  assert.throws(
    () => erasePersonOrGroup(tgtWs, tgtWs.memory, { kind: "person", slug: "bob", botId: movedIdB }, { now: now + 1160 }),
    /not found for bot/,
  );
  assert.equal(readFileSync(join(tgtPeopleDir, "index.json"), "utf8"), staleIdxRaw, "stale scoped retry must leave index.json byte-for-byte unchanged");
  assert.equal(readFileSync(join(tgtPeopleDir, "bob.jsonl"), "utf8"), staleBobRaw, "stale scoped retry must leave bob.jsonl byte-for-byte unchanged");

  // Restore colliding state and verify explicitly global erase succeeds cleanly across both rows!
  writeFileSync(join(tgtPeopleDir, "index.json"), beforeIdxRaw, { mode: 0o600 });
  writeFileSync(join(tgtPeopleDir, "bob.jsonl"), beforeBobRaw, { mode: 0o600 });
  const globalRes = erasePersonOrGroup(tgtWs, tgtWs.memory, { kind: "person", slug: "bob", global: true }, { now: now + 1200 });
  assert.equal(globalRes.ok, true);
  assert.equal(JSON.parse(readFileSync(join(tgtPeopleDir, "index.json"), "utf8")).filter((r) => r.slug === "bob").length, 0);
  const bobAfterGlobal = readEntityEntries(tgtWs.dir, "person", "bob");
  assert.ok(bobAfterGlobal.every((r) => r.tombstone?.reason === "erased" && r.text === "" && r.textHash));
});
