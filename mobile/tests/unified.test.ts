// Mobile unified multi-host mode: ID scoping, multi-host parts merging,
// RPC routing/fanout, result rescoping, and per-host status aggregation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installBots } from "../link-host/install-bots.mjs";
import { installBotSelection } from "../src/features/settings/installBotSelection";
import { mergeUsageReports } from "../src/features/usage/view";
import type { BotTask, Parts, Run } from "../src/link/types";
import { isStepCoveredByRail } from "../src/features/chat/activityModel";
import { buildTaskHandoffRail } from "../src/features/chat/agentRailModel";
import { requestsForWorker } from "../src/features/chat/childWork";
import {
  buildUnifiedHostsStatus,
  combineMergedSpaceContent,
  exportBotIdForHost,
  idForHost,
  isMergeableBuiltinSpace,
  isMergedBuiltinSpaceId,
  isScopedId,
  mergedBuiltinSpaceId,
  mergeUnifiedParts,
  mergeUnifiedSpaces,
  offlineComputersNote,
  parseMergedBuiltinSpaceId,
  parseScopedId,
  rescopeMobileResult,
  resolveMergedSpaceTarget,
  resolvePrimaryHostChange,
  routeMobileCall,
  scopeId,
  scopePartsForHost,
  unscopeId,
  unscopeValueForHost,
  usageFilterForHost,
  type PooledHostSnapshot,
} from "../src/state/unified";

const sampleParts = (tag: string): Parts => ({
  meta: { name: "Host " + tag, version: "1.0.0", capabilities: [] },
  bots: [{ id: "bot-" + tag, name: "Bot " + tag, role: "Helper", instructions: "Help", color: "#555" }],
  chats: [{ id: "chat-" + tag, botId: "bot-" + tag, title: "Chat " + tag, updatedAt: tag === "b" ? 200 : 100, count: 1 }],
  live: {
    active: ["chat-" + tag],
    requests: [{ id: "req-" + tag, chatId: "chat-" + tag, kind: "permission", title: "Allow " + tag }],
  },
  runs: [{ id: "run-" + tag, chatId: "chat-" + tag, status: "Done", title: "Done " + tag, time: tag === "b" ? 500 : 300 }],
  tasks: [{ id: "task-" + tag, botId: "bot-" + tag, title: "Task " + tag, status: "ready", createdAt: 100, updatedAt: 100 }],
  routines: [{ id: "rt-" + tag, botId: "bot-" + tag, name: "Routine " + tag, enabled: true }],
  projects: [{ id: "proj-" + tag, name: "Project " + tag }],
  spaces: [{ id: "sp-" + tag, name: "Space " + tag, panels: [] }],
  providers: [{ id: "prov-" + tag, name: "Provider " + tag, enabled: true, connected: true }],
  unread: { ["chat-" + tag]: tag === "b" ? 3 : 1 },
});

test("a personality follows the selected bot even when the library and profile text name other computers", () => {
  const ctx = { primaryId: "main", settingsHostId: "second", poolIds: ["main", "second", "third"] };
  const text = scopeId("third", "verbatim");
  const action = { op: "assign", id: "x", revision: "v", previous: text };
  assert.deepEqual(routeMobileCall("setPersonality", [scopeId("third", "pip"), action], ctx),
    { kind: "single", hostId: "third", args: ["pip", action] });
  assert.deepEqual(routeMobileCall("market.personalityList", [null], ctx), { kind: "single", hostId: "second", args: [null] });
  assert.equal(routeMobileCall("setBotProfile", [scopeId("gone", "pip"), "PERSONALITY.md", "", text], ctx).kind, "unavailable");
});

test("the Settings picker sends the chosen computer's native ids through Unified to the install handler", () => {
  const primaryId = "primary", poolIds = [primaryId, "second~desk"];
  const source = sampleParts("install");
  source.meta.capabilities = ["install-bots-v1"];
  source.bots = ["Nova", "Ray", "Orbit"].map(name => ({ ...source.bots[0], name, id: name.toLowerCase() }));
  for (const host of poolIds) {
    const parts = scopePartsForHost({ ...source, meta: { ...source.meta, serverId: host } }, host, "Desk", primaryId);
    const select = (bots: string[] | "all") => installBotSelection(host, parts, { host, bots });
    const submit = (method: string, bots: string[] | "all" | undefined) => {
      const name = scopeId("other", "pasted");
      const route = routeMobileCall(method, [{ name, bots }], { primaryId, settingsHostId: host, poolIds });
      assert.equal(route.kind, "single");
      assert.equal(route.hostId, host);
      const form = route.args[0];
      assert.ok(form && typeof form === "object" && "name" in form && "bots" in form);
      assert.equal(form.name, name);
      return installBots(source, form.bots);
    };
    assert.equal(select([]).bots, undefined);
    const rows = select([]).available;
    const batch = rows.filter(({ bot }) => bot.name !== "Ray").map(row => row.id);
    assert.deepEqual(batch, ["nova", "orbit"]);
    assert.equal(rows[0].bot.id, idForHost(host, "nova", primaryId));
    const picked = select(batch);
    assert.deepEqual(picked.ids, batch);
    for (const method of ["saveSkill", "saveMcpServer"]) {
      assert.deepEqual(submit(method, picked.bots), ["nova", "orbit"]);
      assert.equal(submit(method, select("all").bots), "all");
    }
    const plugin = ["notes@market", { bots: picked.bots, config: { label: scopeId("other", "text") } }];
    const ctx = { primaryId, settingsHostId: host, poolIds };
    assert.deepEqual(routeMobileCall("plugins.install", plugin, ctx), { kind: "single", hostId: host, args: plugin });
    assert.equal(routeMobileCall("plugins.setBots", [plugin[0], picked.bots], { ...ctx, poolIds: [] }).kind, "unavailable");
    assert.equal(installBotSelection(host, parts, { host: "other", bots: batch }).bots, undefined);
    assert.equal(installBotSelection(host, parts, { host, bots: batch, item: "old" }, "new").bots, undefined);
    parts.team = { me: { role: { name: "Restricted", bots: ["nova"], perms: { agents: ["view"] } } } };
    assert.deepEqual(select([]).available.map(row => row.bot.name), ["Nova"]);
    assert.deepEqual(submit("saveSkill", select([rows[0].bot.id]).bots), ["nova"]);
    assert.equal(select("all").bots, undefined);
    for (const invalid of [batch, ["nova", "gone"], [scopeId("other", "nova")]]) {
      assert.equal(select(invalid).stale, true);
      assert.equal(select(invalid).bots, undefined);
    }
    parts.bots = [{ ...source.bots[0], id: scopeId("other", "nova") }, { ...source.bots[0], hostId: "other" }];
    assert.deepEqual(select(["nova"]).available, []);
    assert.equal(select(["nova"]).bots, undefined);
  }
});

test("an older plugin host accepts exact plugin recipients without enabling newer install routes", () => {
  const host = "secondary";
  const source = sampleParts("legacy");
  source.meta.capabilities = ["plugins-v1"];
  const parts = scopePartsForHost(source, host, "Older Mac", "primary");
  const choice = { host, item: "notes@market", bots: [scopeId(host, "bot-legacy")] };
  const plugin = () => installBotSelection(host, parts, choice, choice.item, "plugins-v1");
  assert.deepEqual(plugin().bots, ["bot-legacy"]);
  assert.equal(installBotSelection(host, parts, choice, choice.item).bots, undefined);
  parts.meta.capabilities = ["install-bots-v1"];
  assert.equal(plugin().bots, undefined);
});

test("mobile scopeId/parseScopedId preserve primary host IDs unscoped and scope secondary hosts reversibly", () => {
  assert.equal(idForHost("host-a", "bot-1", "host-a"), "bot-1");
  const scoped = idForHost("host-b", "bot-1", "host-a");
  assert.equal(isScopedId(scoped), true);
  assert.deepEqual(parseScopedId(scoped), { hostId: "host-b", rawId: "bot-1" });
  assert.equal(unscopeId(scoped), "bot-1");
  assert.equal(scopeId("host~special/1", "id~2"), "rh~host~25~special%2F1~id~2".replace("~25~", "%7E"));
  assert.deepEqual(parseScopedId(scopeId("host~special/1", "id~2")), { hostId: "host~special/1", rawId: "id~2" });
});

test("scopePartsForHost and mergeUnifiedParts combine bots, chats, approvals, and settingsHost cleanly", () => {
  const pairingA = { serverId: "host-a", name: "Desk Mac" } as any;
  const pairingB = { serverId: "host-b", name: "Studio Linux" } as any;
  const scopedA = scopePartsForHost(sampleParts("a"), "host-a", "Desk Mac", "host-a");
  const scopedB = scopePartsForHost(sampleParts("b"), "host-b", "Studio Linux", "host-a");
  const hostA: PooledHostSnapshot = {
    pairing: pairingA,
    link: "online",
    synced: true,
    parts: scopedA as Partial<Parts>,
  };
  const hostB: PooledHostSnapshot = {
    pairing: pairingB,
    link: "online",
    synced: true,
    parts: scopedB as Partial<Parts>,
  };

  // Primary host keeps raw IDs; secondary host gets scoped IDs.
  assert.equal(scopedA.bots?.[0]?.id, "bot-a");
  assert.equal(scopedA.bots?.[0]?.hostId, "host-a");
  assert.equal(scopedA.bots?.[0]?.hostName, "Desk Mac");
  assert.equal(scopedB.bots?.[0]?.id, scopeId("host-b", "bot-b"));
  assert.equal(scopedB.bots?.[0]?.hostId, "host-b");
  assert.equal(scopedB.bots?.[0]?.hostName, "Studio Linux");
  assert.equal(scopedB.live?.requests?.[0]?.id, scopeId("host-b", "req-b"));
  assert.equal(scopedB.live?.requests?.[0]?.chatId, scopeId("host-b", "chat-b"));

  // Merging with settingsHostId = "host-b" sources providers from host-b while merging all bots/approvals.
  const merged = mergeUnifiedParts([hostA, hostB], "host-a", "host-b");
  assert.equal(merged.bots?.length, 2);
  assert.equal(merged.bots?.[0]?.id, "bot-a");
  assert.equal(merged.bots?.[0]?.hostName, "Desk Mac");
  assert.equal(merged.bots?.[1]?.id, scopeId("host-b", "bot-b"));
  assert.equal(merged.bots?.[1]?.hostName, "Studio Linux");

  // Pending approvals from both hosts appear together in live.requests.
  assert.equal(merged.live?.requests?.length, 2);
  assert.equal(merged.live?.requests?.[0]?.hostName, "Desk Mac");
  assert.equal(merged.live?.requests?.[1]?.hostName, "Studio Linux");

  // Active chats combine primary unscoped + secondary scoped IDs.
  assert.deepEqual(merged.live?.active, ["chat-a", scopeId("host-b", "chat-b")]);

  // Settings-scoped parts follow settingsHostId ("host-b").
  assert.equal(merged.providers?.[0]?.id, "prov-b");

  // Host status summaries reflect live bot counts and inclusion state.
  const statuses = buildUnifiedHostsStatus(
    [pairingA, pairingB],
    "host-a",
    [],
    new Map([
      ["host-a", { link: "online", parts: hostA.parts }],
      ["host-b", { link: "online", parts: hostB.parts }],
    ]),
  );
  assert.equal(statuses.length, 2);
  assert.deepEqual(
    statuses.map((s) => ({ id: s.id, bots: s.bots, included: s.included, state: s.state })),
    [
      { id: "host-a", bots: 1, included: true, state: "online" },
      { id: "host-b", bots: 1, included: true, state: "online" },
    ],
  );
});

test("pooled views never substitute the settings computer's private rows or route follow-ups by title", () => {
  const improvement = { version: 1 as const, hostId: "store-b", following: [] };
  const host: PooledHostSnapshot = {
    pairing: { serverId: "link-b", name: "Studio", serverKey: "", secretKey: "", deviceId: "phone", hosts: [] },
    link: "online", synced: true, parts: { improvement },
  };
  const merged = mergeUnifiedParts([host], "link-a", "link-b");
  assert.equal(merged.improvement, undefined);
  assert.equal(host.parts.improvement, improvement);
  const ctx = { primaryId: "link-a", settingsHostId: "link-b", poolIds: ["link-a", "link-b"] };
  for (const method of ["improvementRead", "improvementMutate"]) {
    const args = [{ hostId: "store-b", title: scopeId("link-a", "private") }];
    assert.equal(routeMobileCall(method, args, ctx).kind, "unavailable");
  }
});

test("a section on a second computer scopes its agent choices and matching chats together", () => {
  const secondary = scopePartsForHost({
    chatSections: [{ id: "s", name: "Work", filters: { keywords: ["launch"], botIds: ["b"] } }],
    chats: [{ id: "c", botId: "b", matchedSectionIds: ["s"] }],
  }, "remote", "Studio", "primary");
  assert.deepEqual(secondary.chatSections, [{ id: scopeId("remote", "s"), name: "Work", filters: { keywords: ["launch"], botIds: [scopeId("remote", "b")] } }]);
  assert.deepEqual((secondary.chats as { matchedSectionIds: string[] }[])[0]!.matchedSectionIds, [scopeId("remote", "s")]);
});

test("two computers can have identical worker and decision IDs without sharing answers", () => {
  const row = { id: "job", threadId: "thread", delegated: true, chatId: "chat", runId: "run", botId: "parent", workerBotId: "bot", requests: ["r"] };
  const worker = { jobId: row.id, threadId: row.threadId, name: "Rowan", parentBotId: row.botId };
  const incoming = { childWork: [row], live: { requests: [{ id: "r", chatId: "chat", botId: "bot", worker }] } };
  const hosts = ["a", "b"].map((id): PooledHostSnapshot => ({
    pairing: { serverId: id, name: id } as PooledHostSnapshot["pairing"], link: "online", synced: true,
    parts: scopePartsForHost(incoming, id, id, "a"),
  }));
  const merged = mergeUnifiedParts(hosts, "a", "b");
  const [one, two] = merged.childWork!;
  assert.deepEqual(requestsForWorker(merged.live?.requests, one!).map(r => r.id), ["r"]);
  const pending = requestsForWorker(merged.live?.requests, two!);
  assert.deepEqual(pending.map(r => r.id), [scopeId("b", "r")]);
  assert.equal(pending[0]?.worker?.parentBotId, scopeId("b", "parent"));
  assert.deepEqual(rescopeMobileResult("childWorkDetail", row, "b", "a"), two);
  assert.equal(two!.workerBotId, scopeId("b", "bot"));
  assert.equal(two!.id, row.id);
  assert.equal(two!.threadId, row.threadId);
  const ctx = { primaryId: "a", settingsHostId: "b", poolIds: ["a", "b"] };
  const answer = { action: "answer", value: scopeId("b", "answer") };
  assert.deepEqual(routeMobileCall("respond", [pending[0]!.id, answer], ctx), { kind: "single", hostId: "b", args: ["r", answer] });
  for (const method of ["childWorkDetail", "messageWorker", "stopHelper"]) {
    const args = method === "messageWorker" ? [row.id, answer.value] : [row.id];
    assert.deepEqual(routeMobileCall(method, [one!.chatId, ...args], ctx), { kind: "single", hostId: "a", args: ["chat", ...args] });
    assert.deepEqual(routeMobileCall(method, [two!.chatId, ...args], ctx), { kind: "single", hostId: "b", args: ["chat", ...args] });
    assert.equal(routeMobileCall(method, [scopeId("missing", "chat"), ...args], ctx).kind, "unavailable");
  }
});

test("only the owning chat selects the computer for an MCP App, never the page's arguments", () => {
  const ctx = { primaryId: "a", settingsHostId: "b", poolIds: ["a", "b"] };
  const scopedText = scopeId("b", "station");
  for (const [method, args] of [
    ["mcpApps.callTool", ["card", "select", { label: scopedText }]],
    ["mcpApps.readResource", ["card", scopedText]],
    ["mcpApps.view", ["card", { html: true }]],
  ] as const) {
    assert.deepEqual(routeMobileCall(method, ["chat", ...args], ctx), { kind: "single", hostId: "a", args: ["chat", ...args] });
    assert.deepEqual(routeMobileCall(method, [scopeId("b", "chat"), ...args], ctx), { kind: "single", hostId: "b", args: ["chat", ...args] });
    assert.equal(routeMobileCall(method, [scopeId("missing", "chat"), ...args], ctx).kind, "unavailable");
  }
});

test("routeMobileCall routes scoped IDs, explicit addBot hostId, settings calls, and fanouts", () => {
  const secondaryChat = scopeId("host-b", "chat-b");
  const secondaryReq = scopeId("host-b", "req-b");
  const ctx = { primaryId: "host-a", settingsHostId: "host-b", poolIds: ["host-a", "host-b"] };

  // Scoped chat send routes to host-b with unscoped chatId.
  const sendRoute = routeMobileCall("send", [secondaryChat, "hello"], ctx);
  assert.deepEqual(sendRoute, { kind: "single", hostId: "host-b", args: ["chat-b", "hello"] });

  // Message pins route by their scoped chat identity, while null optional wire args stay intact.
  const pinRoute = routeMobileCall("link.chats.setMessagePin", [secondaryChat, 4, true, null, "fork/with.punctuation"], ctx);
  assert.deepEqual(pinRoute, { kind: "single", hostId: "host-b", args: ["chat-b", 4, true, null, "fork/with.punctuation"] });

  // Scoped approval response routes to host-b with unscoped requestId.
  const respRoute = routeMobileCall("respond", [secondaryReq, { action: "approve" }], ctx);
  assert.deepEqual(respRoute, { kind: "single", hostId: "host-b", args: ["req-b", { action: "approve" }] });

  // Explicit hostId on addBot targets host-b and strips hostId from the RPC payload.
  const addRoute = routeMobileCall("addBot", [{ name: "NewBot", role: "Ops", hostId: "host-b" }], ctx);
  assert.equal(addRoute.kind, "single");
  if (addRoute.kind === "single") {
    assert.equal(addRoute.hostId, "host-b");
    assert.equal((addRoute.args[0] as Record<string, unknown>).name, "NewBot");
    assert.equal("hostId" in (addRoute.args[0] as Record<string, unknown>), false);
  }

  // Multi-host markChatsRead fans out cleanly across owning hosts.
  const fanout = routeMobileCall("markChatsRead", [["chat-a", secondaryChat]], ctx);
  assert.deepEqual(fanout, {
    kind: "fanout",
    calls: [
      { hostId: "host-a", args: [["chat-a"]] },
      { hostId: "host-b", args: [["chat-b"]] },
    ],
  });

  // Even a file or instruction that looks like an entity ID cannot redirect an install.
  for (const method of ["saveSkill", "skills.upload", "addSkillFolderAt", "saveMcpServer", "importMcpServers", "mcpCatalog.add"]) {
    const args = [{ instructions: secondaryChat, bots: ["raw-id"] }];
    assert.deepEqual(routeMobileCall(method, args, { ...ctx, settingsHostId: "host-a" }), { kind: "single", hostId: "host-a", args });
    assert.equal(routeMobileCall(method, args, { ...ctx, poolIds: ["host-a"] }).kind, "unavailable");
    assert.deepEqual(routeMobileCall(method, [{ bots: "all" }], ctx), { kind: "single", hostId: "host-b", args: [{ bots: "all" }] });
  }
  // Host-scoped settings RPC uses settingsHostId.
  const settingsRoute = routeMobileCall("setPreferences", [{ theme: "dark" }], ctx);
  assert.deepEqual(settingsRoute, { kind: "single", hostId: "host-b", args: [{ theme: "dark" }] });

  // Every choice, key, list and model of Settings › Voice belongs to the computer shown there, never a fallback:
  // reading and dictation used to be saved on the primary computer, and so was a key.
  for (const [method, args] of [
    ["link.voice.options", ["live", "azure", "my-voice-prod"]],
    ["link.voice.options", ["tts", "elevenlabs"]],
    ["link.voice.set", [{ live: { provider: "azure", model: "my-voice-prod" } }]],
    ["link.voice.set", [{ tts: { provider: "elevenlabs", voice: "v1" } }]],
    ["link.voice.set", [{ stt: { provider: "device" } }]],
    ["link.voice.set", [{ providers: { openai: { baseUrl: "https://example.com/v1" } } }]],
    ["link.voice.key", ["openai", "a-key"]],
    ["link.voice.key", ["openai", null]],
    ["link.voice.models.install", ["parakeet"]],
    ["link.voice.models.cancel", ["parakeet"]],
    ["link.voice.models.remove", ["parakeet"]],
  ] as [string, unknown[]][]) {
    assert.deepEqual(routeMobileCall(method, args, ctx), { kind: "single", hostId: "host-b", args });
    assert.equal(routeMobileCall(method, args, { ...ctx, poolIds: ["host-a"] }).kind, "unavailable");
  }

  // The computer's own app (what it runs, its updates) and GitHub are the chosen computer's too: Settings
  // shows that computer's name and version, so "Update" there must not update another one.
  for (const method of ["appInfo", "appUpdateStatus", "checkAppUpdate", "installAppUpdate", "setAppUpdateAuto", "githubAgentStatus", "githubAgentRefresh", "githubAgentInstallUrl"]) {
    assert.equal((routeMobileCall(method, [], ctx) as { hostId: string }).hostId, "host-b", method);
  }
  // A chosen computer that is not joined: the primary one answers.
  assert.equal((routeMobileCall("installAppUpdate", [], { ...ctx, poolIds: ["host-a"] }) as { hostId: string }).hostId, "host-a");

  // unscopeValueForHost only strips the targeted host prefix (used for widget snapshots too).
  const mixed = { a: secondaryChat, b: scopeId("host-c", "chat-c"), plain: "chat-a" };
  assert.deepEqual(unscopeValueForHost(mixed, "host-b"), {
    a: "chat-b",
    b: scopeId("host-c", "chat-c"),
    plain: "chat-a",
  });
});

test("rescopeMobileResult rescopes string IDs, string arrays, and nested objects for secondary hosts", () => {
  // Single string ID returners.
  for (const method of ["addBot", "mainChat", "createChat", "createGroupChat", "forkChat", "saveTask", "spaces.create"]) {
    assert.equal(rescopeMobileResult(method, "raw-1", "host-b", "host-a"), scopeId("host-b", "raw-1"), method);
    assert.equal(rescopeMobileResult(method, "raw-1", "host-a", "host-a"), "raw-1", method + " primary");
  }

  // String-array returners.
  assert.deepEqual(rescopeMobileResult("importAgents", ["b1", "b2"], "host-b", "host-a"), [
    scopeId("host-b", "b1"),
    scopeId("host-b", "b2"),
  ]);

  // Object returner with nested IDs (link.messages chat detail).
  const detail = rescopeMobileResult(
    "link.messages",
    { id: "chat-b", messages: [{ id: "m1", role: "assistant", text: "ok", runId: "run-b" }], runs: [{ id: "run-b", chatId: "chat-b", status: "Done", title: "Done", time: 1 }] },
    "host-b",
    "host-a",
  );
  assert.equal(detail.id, scopeId("host-b", "chat-b"));
  assert.equal(detail.messages[0]?.runId, scopeId("host-b", "run-b"));
  assert.equal(detail.runs[0]?.id, scopeId("host-b", "run-b"));
});

test("mobile unified layer routes channel* and chat.cardAction to the owning host, keeps secrets scoped, and rescopes results", () => {
  const ctx = { primaryId: "host-a", settingsHostId: "host-b", poolIds: ["host-a", "host-b", "host-c"] };
  const connB = scopeId("host-b", "ch-discord-1");
  const botB = scopeId("host-b", "bot-b");
  const botC = scopeId("host-c", "bot-c");
  const chatB = scopeId("host-b", "chat-b");

  // 1. scopePartsForHost & mergeUnifiedParts preserve channels, workflows, and actionCards with scoped IDs.
  const scopedA = scopePartsForHost(
    {
      ...sampleParts("a"),
      channels: [{ id: "ch-a", kind: "slack", label: "A Slack", transport: "socket", enabled: true, botId: "bot-a" }],
    },
    "host-a",
    "Desk Mac",
    "host-a",
  );
  const scopedB = scopePartsForHost(
    {
      ...sampleParts("b"),
      channels: [{ id: "ch-discord-1", kind: "discord", label: "B Discord", transport: "gateway", enabled: true, botId: "bot-b", policy: { notifyPhone: true } }],
      "chat:chat-b": {
        id: "chat-b",
        from: 0,
        total: 1,
        messages: [
          {
            role: "assistant",
            text: "Deploy?",
            actionCard: {
              id: "card-9",
              title: "Deploy prod",
              blocks: [],
              needsYou: true,
              state: "dispatched",
              dispatchedChatId: "chat-deploy",
              dispatchedBotId: "bot-b",
              dispatch: { botId: "bot-b", prompt: "deploy" },
            },
          },
        ],
        runs: [],
      },
    },
    "host-b",
    "Studio Linux",
    "host-a",
  );

  const merged = mergeUnifiedParts(
    [
      { pairing: { serverId: "host-a", name: "Desk Mac" } as any, link: "online", synced: true, parts: scopedA as Partial<Parts>, chats: {}, running: {}, texts: {} },
      { pairing: { serverId: "host-b", name: "Studio Linux" } as any, link: "online", synced: true, parts: scopedB as Partial<Parts>, chats: {}, running: {}, texts: {} },
    ],
    "host-a",
    "host-b",
  );
  assert.equal(merged.channels?.length, 2);
  const remoteCh = merged.channels?.find((c) => c.id === connB);
  assert.ok(remoteCh);
  assert.equal(remoteCh.botId, botB);
  assert.equal(remoteCh.policy?.notifyPhone, true);

  const chatDetail = scopedB["chat:" + chatB] as { messages: Array<{ actionCard?: { dispatchedChatId?: string; dispatchedBotId?: string; dispatch?: { botId?: string } } }> };
  assert.equal(chatDetail.messages[0]?.actionCard?.dispatchedChatId, scopeId("host-b", "chat-deploy"));
  assert.equal(chatDetail.messages[0]?.actionCard?.dispatchedBotId, botB);
  assert.equal(chatDetail.messages[0]?.actionCard?.dispatch?.botId, botB);

  // 2. chat.cardAction routes to host-b with unscoped chatId and rescopes returned dispatched IDs.
  const cardRoute = routeMobileCall("chat.cardAction", [chatB, "card-9", "dispatch"], ctx);
  assert.deepEqual(cardRoute, { kind: "single", hostId: "host-b", args: ["chat-b", "card-9", "dispatch"] });
  const cardRes = rescopeMobileResult(
    "chat.cardAction",
    {
      ok: true,
      state: "dispatched",
      chatId: "chat-deploy",
      botId: "bot-b",
      card: {
        id: "card-9",
        title: "Deploy prod",
        blocks: [],
        needsYou: true,
        state: "dispatched",
        dispatchedChatId: "chat-deploy",
        dispatchedBotId: "bot-b",
        dispatch: { botId: "bot-b", prompt: "deploy" },
      },
    },
    "host-b",
    "host-a",
  );
  assert.equal(cardRes.chatId, scopeId("host-b", "chat-deploy"));
  assert.equal(cardRes.botId, botB);
  assert.equal(cardRes.card.dispatchedChatId, scopeId("host-b", "chat-deploy"));
  assert.equal(cardRes.card.dispatchedBotId, botB);
  assert.equal(cardRes.card.dispatch?.botId, botB);

  // 3. channelAdd / channelUpdate route secrets strictly to the single owning host (never fanout).
  const secretPayload = { botToken: "MTIz.SECRET.DISCORD" };
  const addRoute = routeMobileCall("channelAdd", [{ kind: "discord", label: "Ops", botId: botB, secrets: secretPayload }], ctx);
  assert.deepEqual(addRoute, {
    kind: "single",
    hostId: "host-b",
    args: [{ kind: "discord", label: "Ops", botId: "bot-b", secrets: secretPayload }],
  });
  const updateRoute = routeMobileCall("channelUpdate", [connB, { secrets: { botToken: "NEW-SECRET" } }], ctx);
  assert.deepEqual(updateRoute, {
    kind: "single",
    hostId: "host-b",
    args: ["ch-discord-1", { secrets: { botToken: "NEW-SECRET" } }],
  });

  // Cross-host channel binding refuses to mix hosts.
  assert.throws(() => routeMobileCall("channelBind", [connB, botC], ctx), /same computer/);
  assert.throws(() => routeMobileCall("channelUpdate", [connB, { botId: botC }], ctx), /same computer/);
  assert.throws(() => routeMobileCall("channelAdd", [{ kind: "discord", hostId: "host-b", botId: botC }], ctx), /same computer/);

  // Other channel* RPCs route to the owning host with unscoped IDs.
  assert.deepEqual(routeMobileCall("channelBind", [connB, botB], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1", "bot-b"] });
  assert.deepEqual(routeMobileCall("channelSetPolicy", [connB, { dm: "allowlist", notifyPhone: false }], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["ch-discord-1", { dm: "allowlist", notifyPhone: false }],
  });
  assert.deepEqual(routeMobileCall("channelPause", [connB], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelResume", [connB], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelRemove", [connB], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelTest", [connB], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelPairApprove", ["PAIR-99", connB], ctx), { kind: "single", hostId: "host-b", args: ["PAIR-99", "ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelPairDeny", ["PAIR-99", connB], ctx), { kind: "single", hostId: "host-b", args: ["PAIR-99", "ch-discord-1"] });
  assert.deepEqual(routeMobileCall("channelLogs", [connB, { limit: 100 }], ctx), { kind: "single", hostId: "host-b", args: ["ch-discord-1", { limit: 100 }] });
  assert.deepEqual(routeMobileCall("channelsList", [], ctx), { kind: "single", hostId: "host-b", args: [] });
  assert.deepEqual(routeMobileCall("channelRemoteBots", [], ctx), { kind: "single", hostId: "host-b", args: [] });
  assert.deepEqual(routeMobileCall("channelRemoteBots", [connB], { ...ctx, settingsHostId: "host-a" }), { kind: "single", hostId: "host-b", args: [] });

  // Remote-host iMessage binding routes to conn's host, unscopes botId, and preserves botHostId.
  assert.deepEqual(
    routeMobileCall("channelBind", [connB, botC, { botHostId: "host-c", botName: "Alfie", botHostName: "Cloud" }], ctx),
    { kind: "single", hostId: "host-b", args: ["ch-discord-1", "bot-c", { botHostId: "host-c", botName: "Alfie", botHostName: "Cloud" }] },
  );
  assert.deepEqual(
    routeMobileCall("channelBind", [connB, botB, { botHostId: "host-b" }], ctx),
    { kind: "single", hostId: "host-b", args: ["ch-discord-1", "bot-b"] },
  );
  assert.deepEqual(
    routeMobileCall("channelAdd", [{ kind: "imessage", label: "Mac", hostId: "host-b", botId: botC, botHostId: "host-c" }], ctx),
    { kind: "single", hostId: "host-b", args: [{ kind: "imessage", label: "Mac", botId: "bot-c", botHostId: "host-c" }] },
  );

  // Rescoping channel* results preserves scoped connection/bot IDs for local bindings and keeps remote botId unscoped.
  const resList = rescopeMobileResult(
    "channelsList",
    [
      { id: "ch-discord-1", kind: "discord", label: "B Discord", transport: "gateway", enabled: true, botId: "bot-b" },
      { id: "ch-imsg-1", kind: "imessage", label: "Mac iMessage", transport: "imsg_local", enabled: true, botId: "bot-c", botHostId: "host-c", botName: "Alfie", botHostName: "Cloud" },
    ],
    "host-b",
    "host-a",
  );
  assert.equal(resList[0]?.id, connB);
  assert.equal(resList[0]?.botId, botB);
  assert.equal(resList[1]?.id, scopeId("host-b", "ch-imsg-1"));
  assert.equal(resList[1]?.botId, "bot-c");
  assert.equal(resList[1]?.botHostId, "host-c");
  const resLogs = rescopeMobileResult(
    "channelLogs",
    [{ time: 1, connectionId: "ch-discord-1", kind: "discord", decision: "replied", turnId: "t-42" }],
    "host-b",
    "host-a",
  );
  assert.equal(resLogs[0]?.connectionId, connB);
  assert.equal(resLogs[0]?.turnId, scopeId("host-b", "t-42"));
});

const makeSpace = (overrides: Record<string, unknown> = {}) => ({
  id: "sp-1",
  name: "Today",
  by: { id: "owner", name: "Colt" },
  mine: true,
  access: "private",
  can: "own",
  count: 1,
  changed: 0,
  pinned: true,
  notify: "off",
  here: [],
  rev: 1,
  updatedAt: 100,
  ...overrides,
});

test("unified built-in spaces: merges builtin+mine spaces across hosts and keeps custom & others' built-ins separate", () => {
  const hostA: PooledHostSnapshot = {
    pairing: { serverId: "host-a", name: "Desk Mac" } as any,
    link: "online",
    synced: true,
    parts: scopePartsForHost(
      {
        meta: { name: "Desk Mac", version: "1.0.0", capabilities: ["spaces-v1"] },
        spaces: [
          makeSpace({ id: "sp-today-a", name: "Today", builtin: "today", mine: true, count: 2, changed: 1, rev: 3, updatedAt: 500 }),
          makeSpace({ id: "sp-feed-a", name: "Feed", builtin: "feed", mine: true, count: 4, changed: 2, rev: 5, updatedAt: 600 }),
          makeSpace({ id: "sp-ideas-a", name: "Ideas", builtin: "ideas", mine: true, count: 1, rev: 2, updatedAt: 400 }),
          makeSpace({ id: "sp-goals-a", name: "Goals", builtin: "goals", mine: true, count: 3, rev: 1, updatedAt: 300 }),
          // Custom space named "Today" (no builtin): must NEVER merge by name.
          makeSpace({ id: "sp-custom-today-a", name: "Today", builtin: undefined, mine: true, count: 1, rev: 1, updatedAt: 200 }),
          // Another person's built-in space (mine: false): must stay separate.
          makeSpace({ id: "sp-maya-today-a", name: "Today", builtin: "today", mine: false, by: { id: "m1", name: "Maya" }, can: "view", count: 2, rev: 1, updatedAt: 250 }),
        ],
      },
      "host-a",
      "Desk Mac",
      "host-a",
    ) as Partial<Parts>,
    chats: {},
    running: {},
    texts: {},
  };

  const hostB: PooledHostSnapshot = {
    pairing: { serverId: "host-b", name: "Studio Linux" } as any,
    link: "online",
    synced: true,
    parts: scopePartsForHost(
      {
        meta: { name: "Studio Linux", version: "1.0.0", capabilities: ["spaces-v1"] },
        spaces: [
          makeSpace({ id: "sp-today-b", name: "Today", builtin: "today", mine: true, count: 3, changed: 2, rev: 7, updatedAt: 900 }),
          makeSpace({ id: "sp-feed-b", name: "Feed", builtin: "feed", mine: true, count: 2, changed: 1, rev: 4, updatedAt: 800 }),
          makeSpace({ id: "sp-ideas-b", name: "Ideas", builtin: "ideas", mine: true, count: 2, rev: 3, updatedAt: 700 }),
          makeSpace({ id: "sp-goals-b", name: "Goals", builtin: "goals", mine: true, count: 1, rev: 2, updatedAt: 650 }),
          // Custom space named "Today" on host B stays its own space too.
          makeSpace({ id: "sp-custom-today-b", name: "Today", builtin: undefined, mine: true, count: 5, rev: 1, updatedAt: 350 }),
          // Another person's built-in on host B stays separate.
          makeSpace({ id: "sp-dev-today-b", name: "Today", builtin: "today", mine: false, by: { id: "m2", name: "Dev" }, can: "view", count: 1, rev: 1, updatedAt: 260 }),
        ],
      },
      "host-b",
      "Studio Linux",
      "host-a",
    ) as Partial<Parts>,
    chats: {},
    running: {},
    texts: {},
  };

  assert.equal(isMergeableBuiltinSpace(makeSpace({ builtin: "today", mine: true }) as any), true);
  assert.equal(isMergeableBuiltinSpace(makeSpace({ builtin: "today", mine: false }) as any), false);
  assert.equal(isMergeableBuiltinSpace(makeSpace({ name: "Today", builtin: undefined, mine: true }) as any), false);

  const merged = mergeUnifiedParts([hostA, hostB], "host-a", "host-a");
  const spaces = merged.spaces ?? [];

  // 4 merged built-ins + 2 custom "Today" spaces + 2 other-people's built-in "Today" spaces = 8.
  assert.equal(spaces.length, 8);

  const today = spaces.find((s) => s.id === mergedBuiltinSpaceId("today"));
  assert.ok(today);
  assert.equal(isMergedBuiltinSpaceId(today.id), true);
  assert.equal(parseMergedBuiltinSpaceId(today.id), "today");
  assert.equal(today.count, 5);
  assert.equal(today.changed, 3);
  assert.equal(today.rev, 10);
  assert.equal(today.updatedAt, 900);
  assert.equal(today.merged?.offlineCount, 0);
  assert.deepEqual(
    today.merged?.sources.map((s) => ({ hostId: s.hostId, rawSpaceId: s.rawSpaceId })),
    [
      { hostId: "host-a", rawSpaceId: "sp-today-a" },
      { hostId: "host-b", rawSpaceId: "sp-today-b" },
    ],
  );

  // Feed/Ideas/Goals are each deduplicated to one virtual space.
  for (const kind of ["feed", "ideas", "goals"] as const) {
    const matches = spaces.filter((s) => s.builtin === kind && s.mine);
    assert.equal(matches.length, 1, kind);
    assert.equal(matches[0]?.id, mergedBuiltinSpaceId(kind));
    assert.equal(matches[0]?.merged?.sources.length, 2);
  }

  // Custom spaces named "Today" were NOT merged by name.
  const customTodays = spaces.filter((s) => !s.builtin && s.name === "Today");
  assert.equal(customTodays.length, 2);
  assert.deepEqual(customTodays.map((s) => s.id), ["sp-custom-today-a", scopeId("host-b", "sp-custom-today-b")]);

  // Other people's built-ins stayed separate per host.
  const othersTodays = spaces.filter((s) => s.builtin === "today" && !s.mine);
  assert.equal(othersTodays.length, 2);
  assert.deepEqual(othersTodays.map((s) => s.id), ["sp-maya-today-a", scopeId("host-b", "sp-dev-today-b")]);
});

test("unified built-in spaces: spaces.read fan-out combines panels, interleaves cards newest-first, and routes actions to source host", () => {
  const ctx = { primaryId: "host-a", settingsHostId: "host-a", poolIds: ["host-a", "host-b"] };

  // Rescope remote host-b spaces.read first (as link.ts does on fan-out).
  const remoteRead = rescopeMobileResult(
    "spaces.read",
    {
      id: "sp-feed-b",
      rev: 4,
      seenAt: 150,
      seenItems: { "card-b1": 150 },
      panels: [{ id: "pan-b1", key: "k-b", botId: "bot-b", title: "Linux Metrics", blocks: [], hidden: false, size: "small", revision: 1, updatedAt: 400, routine: null }],
      cards: [
        { id: "card-b1", botId: "bot-b", kind: "feed", title: "Linux alert", body: "", status: "open", read: false, createdAt: 500, updatedAt: 500 },
        { id: "card-b2", botId: "bot-b", kind: "feed", title: "Old linux note", body: "", status: "open", read: false, createdAt: 100, updatedAt: 100 },
      ],
    },
    "host-b",
    "host-a",
  );

  const primaryRead = {
    id: "sp-feed-a",
    rev: 5,
    seenAt: 200,
    seenItems: { "card-a1": 200 },
    panels: [{ id: "pan-a1", key: "k-a", botId: "bot-a", title: "Mac Metrics", blocks: [], hidden: false, size: "small", revision: 1, updatedAt: 300, routine: null }],
    cards: [
      { id: "card-a1", botId: "bot-a", kind: "feed", title: "Mac digest", body: "", status: "open", read: false, createdAt: 350, updatedAt: 350 },
    ],
  };

  const combined = combineMergedSpaceContent(
    mergedBuiltinSpaceId("feed"),
    9,
    [
      { hostId: "host-a", hostName: "Desk Mac", content: primaryRead as any },
      { hostId: "host-b", hostName: "Studio Linux", content: remoteRead as any },
    ],
    0,
  );

  assert.equal(combined.contributingHosts, 2);
  assert.equal(combined.offlineCount, 0);
  // Panels from both hosts carry hostId & hostName.
  assert.deepEqual(
    combined.panels.map((p) => ({ id: p.id, hostId: p.hostId, hostName: p.hostName })),
    [
      { id: "pan-a1", hostId: "host-a", hostName: "Desk Mac" },
      { id: scopeId("host-b", "pan-b1"), hostId: "host-b", hostName: "Studio Linux" },
    ],
  );
  // Cards are interleaved newest first across hosts, each tagged with its host.
  assert.deepEqual(
    combined.cards.map((c) => ({ id: c.id, createdAt: c.createdAt, hostId: c.hostId, hostName: c.hostName })),
    [
      { id: scopeId("host-b", "card-b1"), createdAt: 500, hostId: "host-b", hostName: "Studio Linux" },
      { id: "card-a1", createdAt: 350, hostId: "host-a", hostName: "Desk Mac" },
      { id: scopeId("host-b", "card-b2"), createdAt: 100, hostId: "host-b", hostName: "Studio Linux" },
    ],
  );

  // Actions on merged items route to each item's own source host via existing host scoping.
  const remoteCardId = combined.cards[0]!.id;
  const primaryCardId = combined.cards[1]!.id;
  const remotePanelId = combined.panels[1]!.id;

  assert.deepEqual(routeMobileCall("boardAct", [remoteCardId, "done"], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["card-b1", "done"],
  });
  assert.deepEqual(routeMobileCall("boardAct", [primaryCardId, "clear"], ctx), {
    kind: "single",
    hostId: "host-a",
    args: ["card-a1", "clear"],
  });
  assert.deepEqual(routeMobileCall("boardAct", [remoteCardId, "delete"], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["card-b1", "delete"],
  });
  assert.deepEqual(routeMobileCall("spaces.patchState", [remotePanelId, { ticked: true }, "Ticked"], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["pan-b1", { ticked: true }, "Ticked"],
  });
  assert.deepEqual(routeMobileCall("changePanel", [remotePanelId, "delete"], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["pan-b1", "delete"],
  });
});

test("unified built-in spaces: offline host drops out cleanly with quiet note and never blanks the space", () => {
  const hostOnline: PooledHostSnapshot = {
    pairing: { serverId: "host-a", name: "Desk Mac" } as any,
    link: "online",
    synced: true,
    parts: scopePartsForHost(
      {
        meta: { name: "Desk Mac", version: "1.0.0", capabilities: ["spaces-v1"] },
        spaces: [makeSpace({ id: "sp-today-a", name: "Today", builtin: "today", mine: true, count: 2, rev: 3 })],
      },
      "host-a",
      "Desk Mac",
      "host-a",
    ) as Partial<Parts>,
    chats: {},
    running: {},
    texts: {},
  };
  const hostOffline: PooledHostSnapshot = {
    pairing: { serverId: "host-b", name: "Studio Linux" } as any,
    link: "offline",
    synced: true,
    parts: scopePartsForHost(
      {
        meta: { name: "Studio Linux", version: "1.0.0", capabilities: ["spaces-v1"] },
        spaces: [makeSpace({ id: "sp-today-b", name: "Today", builtin: "today", mine: true, count: 4, rev: 9 })],
      },
      "host-b",
      "Studio Linux",
      "host-a",
    ) as Partial<Parts>,
    chats: {},
    running: {},
    texts: {},
  };

  const spaces = mergeUnifiedSpaces([hostOnline, hostOffline], "host-a");
  assert.equal(spaces.length, 1);
  const today = spaces[0]!;
  assert.equal(today.id, mergedBuiltinSpaceId("today"));
  // Only the online host is included in sources; offline host dropped out cleanly.
  assert.equal(today.merged?.sources.length, 1);
  assert.equal(today.merged?.sources[0]?.hostId, "host-a");
  assert.equal(today.merged?.offlineCount, 1);
  assert.equal(today.count, 2);
  assert.equal(offlineComputersNote(today.merged?.offlineCount ?? 0), "1 computer offline");
  assert.equal(offlineComputersNote(2), "2 computers offline");
  assert.equal(offlineComputersNote(0), undefined);

  // Target resolution for panel creation picks the online host.
  assert.deepEqual(resolveMergedSpaceTarget(today, "host-b"), {
    hostId: "host-a",
    spaceId: "sp-today-a",
    rawSpaceId: "sp-today-a",
  });

  // If a second host fails during spaces.read fan-out, the online host's content still renders (never blanks).
  const partial = combineMergedSpaceContent(
    today.id,
    today.rev,
    [
      {
        hostId: "host-a",
        hostName: "Desk Mac",
        content: {
          id: "sp-today-a",
          rev: 3,
          seenAt: 100,
          panels: [{ id: "pan-a1", key: "k", botId: "bot-a", title: "Still Here", blocks: [], hidden: false, size: "small", revision: 1, updatedAt: 100, routine: null }],
          cards: [],
        },
      },
      { hostId: "host-b", hostName: "Studio Linux", failed: true },
    ],
    0,
  );
  assert.equal(partial.panels.length, 1);
  assert.equal(partial.panels[0]?.title, "Still Here");
  assert.equal(partial.contributingHosts, 1);
  assert.equal(partial.offlineCount, 1);
  assert.equal(offlineComputersNote(partial.offlineCount ?? 0), "1 computer offline");
});

test("mobile unified layer routes a project's notebook by its project alone and scopes its notes' bot and task", () => {
  const ctx = { primaryId: "host-a", settingsHostId: null, poolIds: ["host-a", "host-b"] };
  const project = scopeId("host-b", "p1");
  // A note's words that look like another computer's id never pick the computer or change.
  const text = "See " + scopeId("host-a", "chat-9") + " for details.";
  assert.deepEqual(routeMobileCall("saveProjectNote", [project, { kind: "finding", text }], ctx), { kind: "single", hostId: "host-b", args: ["p1", { kind: "finding", text }] });
  assert.deepEqual(routeMobileCall("resolveProjectNote", [project, "n_1", text], ctx), { kind: "single", hostId: "host-b", args: ["p1", "n_1", text] });
  assert.deepEqual(routeMobileCall("projectNotebook", [project, { task: scopeId("host-b", "t1"), query: text }], ctx), { kind: "single", hostId: "host-b", args: ["p1", { task: "t1", query: text }] });
  assert.deepEqual(routeMobileCall("projectNotebook", ["p1", { query: text }], ctx), { kind: "single", hostId: "host-a", args: ["p1", { query: text }] });
  assert.equal(routeMobileCall("projectNotebook", [scopeId("host-c", "p1")], ctx).kind, "unavailable");
  const note = { id: "n_1", kind: "handoff", text: "Next", botId: "b1", task: { id: "t1", title: "Parser" } };
  const page = rescopeMobileResult("projectNotebook", { notes: [note], next: "4" }, "host-b", "host-a");
  assert.deepEqual(page.notes[0], { ...note, botId: scopeId("host-b", "b1"), task: { id: scopeId("host-b", "t1"), title: "Parser" } });
  assert.equal(rescopeMobileResult("saveProjectNote", note, "host-b", "host-a").id, "n_1");
  assert.deepEqual(rescopeMobileResult("saveProjectNote", note, "host-a", "host-a"), note);
});

test("mobile unified layer rescopes artifacts.* and projectArtifacts results and aggregates revs.artifacts", () => {
  const ctx: RouteContext = {
    primaryId: "host-a",
    settingsHostId: "host-a",
    poolIds: ["host-a", "host-b"],
  };
  const chatB = scopeId("host-b", "chat-b1");
  const botB = scopeId("host-b", "bot-b1");

  // 1. artifacts.resolve in a secondary-host chat returns scoped artifact IDs so tapping to read routes back to host-b.
  assert.deepEqual(routeMobileCall("artifacts.resolve", [{ chatId: chatB, paths: ["/tmp/report.pdf"] }], ctx), {
    kind: "single",
    hostId: "host-b",
    args: [{ chatId: "chat-b1", paths: ["/tmp/report.pdf"] }],
  });
  const resolved = rescopeMobileResult(
    "artifacts.resolve",
    {
      items: [
        { id: "art-99", botId: "bot-b1", chatId: "chat-b1", path: "/tmp/report.pdf", name: "report.pdf", kind: "file", mime: "application/pdf", size: 123, source: "media", time: 10 },
        null,
      ],
    },
    "host-b",
    "host-a",
  );
  assert.equal(resolved.items[0]?.id, scopeId("host-b", "art-99"));
  assert.equal(resolved.items[0]?.botId, botB);
  assert.equal(resolved.items[0]?.chatId, chatB);
  assert.equal(resolved.items[1], null);

  // Subsequent artifacts.read and artifacts.thumbnail route to host-b with the unscoped ID (not primary host-a).
  assert.deepEqual(routeMobileCall("artifacts.read", [resolved.items[0]!.id, { length: 1 }], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["art-99", { length: 1 }],
  });
  assert.deepEqual(routeMobileCall("artifacts.thumbnail", [resolved.items[0]!.id, { size: 160 }], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["art-99", { size: 160 }],
  });

  // 2. artifacts.read, artifacts.list, projectArtifacts, and removeProjectArtifact all rescope IDs.
  const readRes = rescopeMobileResult(
    "artifacts.read",
    { artifact: { id: "/tmp/report.pdf", botId: "bot-b1", chatId: "chat-b1", path: "/tmp/report.pdf", name: "report.pdf" }, data: "AA==", encoding: "base64", offset: 0, nextOffset: null },
    "host-b",
    "host-a",
  );
  assert.equal(readRes.artifact.id, scopeId("host-b", "/tmp/report.pdf"));
  assert.deepEqual(routeMobileCall("artifacts.read", [readRes.artifact.id, { offset: 0, length: 64 }], ctx), {
    kind: "single",
    hostId: "host-b",
    args: ["/tmp/report.pdf", { offset: 0, length: 64 }],
  });

  const listRes = rescopeMobileResult(
    "artifacts.list",
    { items: [{ id: "child:abc", botId: "bot-b1", chatId: "chat-b1", path: "/tmp/dir/a.txt", name: "a.txt" }], nextCursor: null },
    "host-b",
    "host-a",
  );
  assert.equal(listRes.items[0]?.id, scopeId("host-b", "child:abc"));
  assert.equal(listRes.items[0]?.botId, botB);

  const projRes = rescopeMobileResult(
    "projectArtifacts",
    { items: [{ id: "art-7", botId: "bot-b1", chatId: "chat-b1", path: "/tmp/x.md", name: "x.md" }] },
    "host-b",
    "host-a",
  );
  assert.equal(projRes.items[0]?.id, scopeId("host-b", "art-7"));
  assert.deepEqual(rescopeMobileResult("removeProjectArtifact", ["art-7"], "host-b", "host-a"), [scopeId("host-b", "art-7")]);

  // 3. mergeUnifiedParts aggregates revs.artifacts across synced hosts so secondary-host updates trigger mobile refresh.
  const merged = mergeUnifiedParts(
    [
      {
        pairing: { serverId: "host-a", name: "Mac" } as any,
        link: "online",
        synced: true,
        parts: { revs: { wiki: 1, providers: 1, artifacts: 3 } },
        chats: {},
        running: {},
        texts: {},
      },
      {
        pairing: { serverId: "host-b", name: "Cloud" } as any,
        link: "online",
        synced: true,
        parts: { revs: { wiki: 1, providers: 1, artifacts: 5 } },
        chats: {},
        running: {},
        texts: {},
      },
    ],
    "host-a",
    "host-a",
  );
  assert.equal(merged.revs?.artifacts, 8);
});

test("routeMobileCall routes simulators.* by chatId without stripping args[0].hostId for multi-hop Node Hosts", () => {
  const ctx = {
    primaryId: "host-a",
    settingsHostId: "host-a",
    poolIds: ["host-a", "host-linux"],
  };
  const remoteChat = scopeId("host-linux", "chat-42");

  // Remote chat on Linux host controlling a simulator on paired Mac Node Host ("mac-studio").
  assert.deepEqual(
    routeMobileCall("simulators.frame", [{ chatId: remoteChat, hostId: "mac-studio", deviceId: "UDID-1", platform: "ios" }], ctx),
    {
      kind: "single",
      hostId: "host-linux",
      args: [{ hostId: "mac-studio", deviceId: "UDID-1", platform: "ios" }],
    },
  );

  assert.deepEqual(
    routeMobileCall("simulators.list", [{ chatId: remoteChat, hostId: "all" }], ctx),
    {
      kind: "single",
      hostId: "host-linux",
      args: [{ hostId: "all" }],
    },
  );

  assert.deepEqual(
    routeMobileCall("simulators.open", [{ chatId: remoteChat, hostId: "mac-studio", deviceId: "UDID-1", platform: "ios" }], ctx),
    {
      kind: "single",
      hostId: "host-linux",
      args: [{ chatId: "chat-42", hostId: "mac-studio", deviceId: "UDID-1", platform: "ios" }],
    },
  );

  // Without chatId, simulators.* follows settingsHostId without eating args[0].hostId.
  assert.deepEqual(
    routeMobileCall("simulators.list", [{ hostId: "all" }], { ...ctx, settingsHostId: "host-linux" }),
    {
      kind: "single",
      hostId: "host-linux",
      args: [{ hostId: "all" }],
    },
  );
});

test("Wallet reads and saves follow Settings, not scoped address data or a fallback computer", () => {
  const ctx = { primaryId: "phone-host", settingsHostId: "selected", poolIds: ["phone-host", "selected", "other"] };
  const profile = { contact: { name: scopeId("other", "example") }, addresses: [{ id: "addr" }] };
  for (const method of ["walletProfile", "walletSaveProfile"]) {
    const args = method === "walletProfile" ? [] : [profile];
    assert.deepEqual(routeMobileCall(method, args, ctx), { kind: "single", hostId: "selected", args });
    assert.deepEqual(routeMobileCall(method, args, { ...ctx, settingsHostId: null }), { kind: "single", hostId: ctx.primaryId, args });
    assert.equal(routeMobileCall(method, args, { ...ctx, poolIds: [ctx.primaryId] }).kind, "unavailable");
    assert.deepEqual(rescopeMobileResult(method, profile, "selected", ctx.primaryId), profile);
  }
  const args = [{ ...profile, hostId: "other" }];
  assert.deepEqual(routeMobileCall("walletSaveProfile", args, ctx), { kind: "single", hostId: "selected", args });
});

test("Shop wallet calls follow Settings, never a scoped permission id or a fallback computer", () => {
  const ctx = { primaryId: "phone-host", settingsHostId: "selected", poolIds: ["phone-host", "selected", "other"] };
  const input = { action: "revoke", id: scopeId("other", "perm-1"), shop: scopeId("other", "example.com") };
  const status = { connected: true, permissions: [{ id: "perm-1" }], orders: [{ id: "o1" }] };
  for (const method of ["shopWalletStatus", "shopWalletAction"]) {
    const args = method === "shopWalletStatus" ? [] : [input];
    assert.deepEqual(routeMobileCall(method, args, ctx), { kind: "single", hostId: "selected", args });
    assert.deepEqual(routeMobileCall(method, args, { ...ctx, settingsHostId: null }), { kind: "single", hostId: ctx.primaryId, args });
    assert.equal(routeMobileCall(method, args, { ...ctx, poolIds: [ctx.primaryId] }).kind, "unavailable");
    assert.deepEqual(rescopeMobileResult(method, status, "selected", ctx.primaryId), status);
  }
});

test("Image generation settings follow Settings, never model text or a fallback computer", () => {
  const ctx = { primaryId: "phone-host", settingsHostId: "selected", poolIds: ["phone-host", "selected", "other"] };
  for (const [method, args] of [
    ["images.settings", [false]],
    ["images.set", [{ provider: "fal", models: { fal: scopeId("other", "flux") } }]],
    ["images.setKey", ["fal", "fal-key"]],
    ["images.test", []],
  ] as [string, unknown[]][]) {
    assert.deepEqual(routeMobileCall(method, args, ctx), { kind: "single", hostId: "selected", args }, method);
    assert.deepEqual(routeMobileCall(method, args, { ...ctx, settingsHostId: null }), { kind: "single", hostId: "phone-host", args }, method);
    assert.equal(routeMobileCall(method, args, { ...ctx, poolIds: ["phone-host"] }).kind, "unavailable", method);
  }
});

test("routeMobileCall routes usage, usageTurns, usagePrices, and exportUsage* to settingsHostId", () => {
  const ctx = {
    primaryId: "host-mac",
    settingsHostId: "host-cloud",
    poolIds: ["host-mac", "host-cloud"],
  };
  for (const method of ["usage", "usageTurns", "usagePrices", "exportUsageText", "exportUsageFile", "providerUsage"]) {
    assert.deepEqual(routeMobileCall(method, [7], ctx), {
      kind: "single",
      hostId: "host-cloud",
      args: [7],
    });
  }
});

test("routeMobileCall routes all 9 people-graph-v1 methods to settingsHostId, fails closed when pin missing, and ignores host-shaped free text", () => {
  const ctx = {
    primaryId: "host-mac",
    settingsHostId: "host-cloud",
    poolIds: ["host-mac", "host-cloud"],
  };
  const methods = [
    "peopleList",
    "peopleRead",
    "peopleSearch",
    "peopleSave",
    "peopleMerge",
    "peopleForgetFact",
    "peopleDelete",
    "peopleErase",
    "peopleExplain",
  ];
  for (const method of methods) {
    assert.deepEqual(routeMobileCall(method, [{}], ctx), {
      kind: "single",
      hostId: "host-cloud",
      args: [{}],
    });
  }

  // Missing pinned settingsHostId from poolIds MUST stay pinned to "host-cloud" (never fall back to primary "host-mac"),
  // so link.ts rejects offline before any RPC instead of erasing a same-slug record on primary.
  const offlinePinCtx = {
    primaryId: "host-mac",
    settingsHostId: "host-cloud",
    poolIds: ["host-mac"],
  };
  const eraseArgs = [{ kind: "person", slug: "alex-demo" }];
  assert.deepEqual(routeMobileCall("peopleErase", eraseArgs, offlinePinCtx), {
    kind: "single",
    hostId: "host-cloud",
    args: eraseArgs,
  });

  // Host-shaped free text (exact `scopeId` shape) in peopleSave MUST NOT divert routing or mutate free text.
  const hostShapedText = scopeId("host-mac", "token-99");
  const saveArgs = [
    {
      kind: "person",
      name: "Alex Rivera",
      fact: hostShapedText,
      summary: hostShapedText,
    },
  ];
  assert.deepEqual(routeMobileCall("peopleSave", saveArgs, ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: saveArgs,
  });
});

test("routeMobileCall routes proactiveTraces, proactiveTrace, and setBackgroundSync across hosts", () => {
  const ctx = {
    primaryId: "host-mac",
    settingsHostId: "host-cloud",
    poolIds: ["host-mac", "host-cloud"],
  };
  const remoteBot = scopeId("host-cloud", "bot-mira");
  const remoteMcp = scopeId("host-cloud", "mcp-bank");

  assert.deepEqual(routeMobileCall("proactiveTraces", [remoteBot, { outcome: "alerted" }], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["bot-mira", { outcome: "alerted" }],
  });
  assert.deepEqual(routeMobileCall("proactiveTrace", [remoteBot, "run-7am"], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["bot-mira", "run-7am"],
  });
  assert.deepEqual(routeMobileCall("setBackgroundSync", ["mcp", remoteMcp, "deny"], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["mcp", "mcp-bank", "deny"],
  });
  assert.deepEqual(routeMobileCall("setBackgroundSync", ["mac", "imessage", "deny"], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["mac", "imessage", "deny"],
  });
  assert.deepEqual(routeMobileCall("setBackgroundSync", ["composio", "gmail", "deny"], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["composio", "gmail", "deny"],
  });
  assert.deepEqual(routeMobileCall("setSourceRecordTypes", ["mcp", remoteMcp, ["calendar"]], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["mcp", "mcp-bank", ["calendar"]],
  });
  assert.deepEqual(routeMobileCall("setSourceRecordTypes", ["composio", "customcal", ["calendar"]], ctx), {
    kind: "single",
    hostId: "host-cloud",
    args: ["composio", "customcal", ["calendar"]],
  });
});

test("mergeUsageReports combines multi-host Usage reports with billing separation, decision savings, and scoped bot IDs", () => {
  const mkReport = (turns: number, input: number, output: number, apiCost: number, botName: string, model: string, decisionSavedTokens: number, decisionSavedUsd: number) => ({
    days: 7,
    totals: {
      turns,
      input,
      output,
      cacheRead: 500,
      cacheWrite: 100,
      cacheHitRate: 0.5,
      cacheSaved: 0.05,
      cost: apiCost,
      priced: turns,
      apiCost,
      apiPriced: turns,
      billing: {
        api: { turns, apiCost, apiPriced: turns, cost: apiCost, priced: turns, aiCredits: 0 },
      },
      performance: {
        medianMs: turns === 2 ? 1000 : 2000,
        firstTokenMs: 400,
        firstTokenSamples: turns,
        toolsPerTurn: 1,
        finished: turns,
        failed: 0,
        stopped: 0,
        interrupted: 0,
      },
    },
    byDay: [
      {
        date: "2026-12-06",
        turns,
        input,
        output,
        cacheRead: 500,
        cost: apiCost,
        priced: turns,
        apiCost,
        apiPriced: turns,
        harnessTokens: { botkins: input + output },
      },
    ],
    byModel: [{ model, provider: "anthropic", turns, input, output, cacheRead: 500, cost: apiCost, priced: turns, apiCost, apiPriced: turns }],
    byBot: [{ botId: "bot-1", name: botName, turns, input, output, cacheRead: 500, cost: apiCost, priced: turns, apiCost, apiPriced: turns }],
    byHarness: [{ harness: "botkins", label: "Botkins", turns, input, output, cacheRead: 500, cost: apiCost, priced: turns, apiCost, apiPriced: turns }],
    bySource: [{ source: "chat", label: "Chat", turns, input, output, cacheRead: 500, cost: apiCost, priced: turns, apiCost, apiPriced: turns }],
    byHour: [{ hour: 10, turns, tokens: input + output }],
    harnesses: [{ id: "botkins", label: "Botkins" }],
    decisions: {
      estimated: true as const,
      calls: 2,
      input: 1000,
      output: 0,
      apiCost: 0.0001,
      apiPriced: 2,
      cost: 0.0001,
      priced: 2,
      avoided: 1,
      routingSavedTokens: decisionSavedTokens,
      routingSavedUsd: decisionSavedUsd,
      savedPriced: 1,
      savedUnpriced: 0,
      bySurface: {
        coordinator: { calls: 2, input: 1000, output: 0, apiCost: 0.0001, apiPriced: 2, cost: 0.0001, priced: 2, avoided: 1, routingSavedTokens: decisionSavedTokens, routingSavedUsd: decisionSavedUsd, savedPriced: 1, savedUnpriced: 0 },
        workflow: { calls: 0, input: 0, output: 0, apiCost: 0, apiPriced: 0, cost: 0, priced: 0, avoided: 0, routingSavedTokens: 0, routingSavedUsd: 0, savedPriced: 0, savedUnpriced: 0 },
      },
      byKind: {},
    },
  });

  const merged = mergeUsageReports([
    {
      hostId: "host-cloud",
      hostName: "Botkins Cloud",
      isPrimary: true,
      report: mkReport(2, 4000, 1000, 0.2, "Alfie", "claude-opus", 6000, 0.05),
      scopeId: (id) => scopeId("host-cloud", id),
    },
    {
      hostId: "host-mac",
      hostName: "Mac Studio",
      isPrimary: false,
      report: mkReport(4, 8000, 2000, 0.4, "Alfie", "claude-opus", 12000, 0.1),
      scopeId: (id) => scopeId("host-mac", id),
    },
  ]);

  assert.ok(merged);
  assert.equal(merged.totals.turns, 6);
  assert.equal(merged.totals.input, 12000);
  assert.equal(merged.totals.output, 3000);
  assert.equal(Math.round((merged.totals.apiCost ?? 0) * 100) / 100, 0.6);
  assert.equal(merged.totals.billing?.api?.turns, 6);
  // Weighted median duration: (2*1000 + 4*2000)/6 = 1667ms
  assert.equal(merged.totals.performance?.medianMs, 1667);
  // Same model merges into 1 row
  assert.equal(merged.byModel.length, 1);
  assert.equal(merged.byModel[0]!.turns, 6);
  // Duplicate bot names across hosts stay distinct with host suffix & scoped secondary ID
  assert.equal(merged.byBot.length, 2);
  assert.equal(merged.byBot[0]!.botId, scopeId("host-mac", "bot-1"));
  assert.equal(merged.byBot[0]!.name, "Alfie · Mac Studio");
  assert.equal(merged.byBot[1]!.botId, "bot-1");
  assert.equal(merged.byBot[1]!.name, "Alfie · Botkins Cloud");
  // Day + hour + decision savings aggregate cleanly
  assert.equal(merged.byDay.length, 1);
  assert.equal(merged.byDay[0]!.turns, 6);
  assert.equal(merged.byDay[0]!.harnessTokens?.botkins, 15000);
  assert.equal(merged.byHour?.[10]?.turns, 6);
  assert.equal(merged.decisions?.calls, 4);
  assert.equal(merged.decisions?.routingSavedTokens, 18000);
  assert.equal(Math.round((merged.decisions?.routingSavedUsd ?? 0) * 100) / 100, 0.15);
});

test("resolvePrimaryHostChange rejects excluded unified hosts before persisting and preserves explicit settingsHost pins", () => {
  // Excluded host is rejected outright (neither primaryHost nor settingsHost changes).
  assert.deepEqual(
    resolvePrimaryHostChange({
      nextPrimary: "host-excluded",
      knownIds: ["host-mac", "host-cloud", "host-excluded"],
      prevPrimary: "host-mac",
      unifiedHosts: true,
      excludedUnifiedHosts: ["host-excluded"],
      settingsHost: "host-mac",
    }),
    { accept: false, primaryHost: "host-mac", nextSettingsHost: undefined },
  );

  // Explicit settingsHost pin to a third host is preserved when switching primary.
  assert.deepEqual(
    resolvePrimaryHostChange({
      nextPrimary: "host-cloud",
      knownIds: ["host-mac", "host-cloud", "host-linux"],
      prevPrimary: "host-mac",
      unifiedHosts: true,
      excludedUnifiedHosts: [],
      settingsHost: "host-linux",
    }),
    { accept: true, primaryHost: "host-cloud", nextSettingsHost: undefined },
  );

  // Explicit settingsHost pin to the OLD primary is STILL preserved when starring a new primary B.
  assert.deepEqual(
    resolvePrimaryHostChange({
      nextPrimary: "host-cloud",
      knownIds: ["host-mac", "host-cloud"],
      prevPrimary: "host-mac",
      unifiedHosts: true,
      excludedUnifiedHosts: [],
      settingsHost: "host-mac",
    }),
    { accept: true, primaryHost: "host-cloud", nextSettingsHost: undefined },
  );
  // With explicit pin to A preserved after starring B, settings RPCs stay on A:
  assert.deepEqual(
    routeMobileCall("saveMcpServer", [{ name: "test" }], {
      primaryId: "host-cloud",
      settingsHostId: "host-mac",
      poolIds: ["host-mac", "host-cloud"],
    }),
    { kind: "single", hostId: "host-mac", args: [{ name: "test" }] },
  );

  // When settingsHost is unset (null = "follow primary"), starring B keeps settingsHost null so RPCs follow primary B:
  assert.deepEqual(
    resolvePrimaryHostChange({
      nextPrimary: "host-cloud",
      knownIds: ["host-mac", "host-cloud"],
      prevPrimary: "host-mac",
      unifiedHosts: true,
      excludedUnifiedHosts: [],
      settingsHost: null,
    }),
    { accept: true, primaryHost: "host-cloud", nextSettingsHost: undefined },
  );
  assert.deepEqual(
    routeMobileCall("saveMcpServer", [{ name: "test" }], {
      primaryId: "host-cloud",
      settingsHostId: null,
      poolIds: ["host-mac", "host-cloud"],
    }),
    { kind: "single", hostId: "host-cloud", args: [{ name: "test" }] },
  );
});

test("rescopeMobileResult rescopes spaceId and subgoal IDs for goalCreate, goalRead, and goalLeadRespond", () => {
  const created = rescopeMobileResult(
    "goalCreate",
    { id: "g-1", botId: "b-1", spaceId: "sp-1", parentGoalId: "g-0", linkedRoutineIds: ["r-1"] },
    "host-b",
    "host-a",
  );
  assert.equal(created.id, scopeId("host-b", "g-1"));
  assert.equal(created.botId, scopeId("host-b", "b-1"));
  assert.equal(created.spaceId, scopeId("host-b", "sp-1"));
  assert.equal(created.parentGoalId, scopeId("host-b", "g-0"));
  assert.deepEqual(created.linkedRoutineIds, [scopeId("host-b", "r-1")]);

  const read = rescopeMobileResult(
    "goalRead",
    {
      goal: { id: "g-1", botId: "b-1", spaceId: "sp-1", linkedRoutineIds: ["r-1"] },
      subgoals: [{ id: "g-2", botId: "b-1", parentGoalId: "g-1", spaceId: "sp-1", title: "Sub", status: "open" }],
    },
    "host-b",
    "host-a",
  );
  assert.equal(read.goal.spaceId, scopeId("host-b", "sp-1"));
  assert.equal(read.subgoals[0]?.id, scopeId("host-b", "g-2"));
  assert.equal(read.subgoals[0]?.botId, scopeId("host-b", "b-1"));
  assert.equal(read.subgoals[0]?.parentGoalId, scopeId("host-b", "g-1"));
  assert.equal(read.subgoals[0]?.spaceId, scopeId("host-b", "sp-1"));

  const responded = rescopeMobileResult(
    "goalLeadRespond",
    {
      lead: { id: "gol_1", botId: "b-1", convertedGoalId: "g-9" },
      goal: { id: "g-9", botId: "b-1", spaceId: "sp-1", parentGoalId: "g-1" },
    },
    "host-b",
    "host-a",
  );
  assert.equal(responded.lead.botId, scopeId("host-b", "b-1"));
  assert.equal(responded.lead.convertedGoalId, scopeId("host-b", "g-9"));
  assert.equal(responded.goal.spaceId, scopeId("host-b", "sp-1"));
  assert.equal(responded.goal.parentGoalId, scopeId("host-b", "g-1"));
});

test("usageFilterForHost and exportBotIdForHost safely handle scoped botIds on single-host, multi-host, and older hosts", () => {
  const scopedSecondary = scopeId("host-b", "pip");
  const scopedPrimary = scopeId("host-a", "alfie");

  // Single-host mode with a stale foreign scoped botId never sends "~" (maps to valid sentinel).
  assert.deepEqual(
    usageFilterForHost({ harness: "botkins", botId: scopedSecondary }, { targetHostId: "host-a", primaryId: "host-a", supportsCostV2: true }),
    { harness: "botkins", botId: "__other_host__" },
  );
  // Matching scoped botId unscopes to raw ID for that host.
  assert.deepEqual(
    usageFilterForHost({ botId: scopedPrimary }, { targetHostId: "host-a", primaryId: "host-a", supportsCostV2: true }),
    { botId: "alfie" },
  );
  assert.deepEqual(
    usageFilterForHost({ botId: scopedSecondary }, { targetHostId: "host-b", primaryId: "host-a", supportsCostV2: true }),
    { botId: "pip" },
  );
  // Pre-usage-cost-v2 host strips botId and group while keeping harness and range.
  const range = { from: 1000, to: 2000 };
  assert.deepEqual(
    usageFilterForHost({ harness: "botkins", botId: scopedSecondary, group: "week", range }, { targetHostId: "host-old", primaryId: "host-a", supportsCostV2: false }),
    { harness: "botkins", range },
  );
  assert.equal(
    usageFilterForHost({ botId: "alfie", group: "week" }, { targetHostId: "host-old", primaryId: "host-a", supportsCostV2: false }),
    undefined,
  );

  // Export botId resolves raw ID only when the selected bot belongs to exportHostId.
  assert.equal(exportBotIdForHost(scopedSecondary, { exportHostId: "host-b", primaryId: "host-a" }), "pip");
  assert.equal(exportBotIdForHost(scopedSecondary, { exportHostId: "host-a", primaryId: "host-a" }), "");
  assert.equal(exportBotIdForHost("alfie", { exportHostId: "host-b", primaryId: "host-a" }), "");
  assert.equal(exportBotIdForHost("alfie", { exportHostId: undefined, primaryId: "host-a" }), "alfie");
});

test("a turn of another computer names its bots by their ids in the one view", () => {
  const parts = sampleParts("b");
  const turn = {
    ...parts.runs![0], botId: "bot-b",
    teamwork: [
      { id: "ask", botId: "helper", fromBotId: "bot-b", message: "", status: "answered", started: 1 },
      { id: "tool", botId: "node:exec", fromBotId: "bot-b", message: "", status: "answered", started: 2 },
      { id: "elsewhere", botId: "gus", fromBotId: "bot-b", message: "", status: "answered", started: 3, remote: { hostId: "third", hostName: "Third", botName: "Gus" } },
    ],
  };
  const scoped = scopePartsForHost({ ...parts, runs: [turn] }, "second", "Second", "main");
  const [run] = scoped.runs as { teamwork: { botId: string; fromBotId: string }[] }[];
  assert.deepEqual(run.teamwork.map((ask) => ask.fromBotId), Array(3).fill(scopeId("second", "bot-b")));
  // Neither a tool on a computer nor a bot of a third one is a bot of this one.
  assert.deepEqual(run.teamwork.map((ask) => ask.botId), [scopeId("second", "helper"), "node:exec", "gus"]);
});

test("a task another computer's turn handed over is found, with its chat, and its tool row stays behind the card", () => {
  const parts = sampleParts("b");
  const task = { id: "t", title: "Release", botId: "bot-b", chatId: "work", status: "done", result: "Out." };
  const handed = { id: "h", taskId: "t", botId: "bot-b", title: "Release", status: "working", started: 1 };
  const step = { id: "s", name: "task_create", label: "Create a task", status: "Done", output: JSON.stringify({ id: "t" }), started: 1 };
  const turn = { ...parts.runs![0], steps: [step], taskHandoffs: [{ ...handed, chatId: "work" }, { ...handed, id: "h2", taskId: "t2" }] };
  const scoped = scopePartsForHost({ ...parts, tasks: [task], runs: [turn] }, "second", "Second", "main");
  const [run] = scoped.runs as Run[];
  const card = buildTaskHandoffRail(run.taskHandoffs![0], { tasks: scoped.tasks as BotTask[] });
  assert.deepEqual([card.status, card.result, card.taskChatId], ["done", "Out.", scopeId("second", "work")]);
  // Without the live task, the handoff's own chat opens. One that has none yet still has none.
  assert.equal(buildTaskHandoffRail(run.taskHandoffs![0]).taskChatId, scopeId("second", "work"));
  assert.equal(run.taskHandoffs![1].chatId, undefined);
  assert.equal(isStepCoveredByRail(run.steps![0], run), true);
  assert.equal(isStepCoveredByRail(run.steps![0], { ...run, taskHandoffs: [run.taskHandoffs![1]] }), false, "another task's");
  assert.equal(isStepCoveredByRail(step, turn), true, "one computer alone");
});

test("desktop enrollment and team grants stay on the reviewed Settings host", () => {
  const ctx = { primaryId: "one", settingsHostId: "two", poolIds: ["one", "two"] };
  for (const [method, args] of [
    ["link.device.enrollment", ["list", "two"]],
    ["link.device.enrollment", ["revoke", "two", "rh~one~opaque"]],
    ["link.team.setDeviceEnrollment", ["member", true, "two"]],
  ] as const) {
    assert.deepEqual(routeMobileCall(method, [...args], ctx), { kind: "single", hostId: "two", args });
    assert.equal(routeMobileCall(method, [...args], { ...ctx, settingsHostId: "one" }).kind, "unavailable");
    assert.equal(routeMobileCall(method, [...args], { ...ctx, poolIds: ["one"] }).kind, "unavailable");
  }
});
