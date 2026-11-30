// Tests for expressive Botkins avatars:
// - shared avatar-activity helpers (21 states, emoji->emote, greeting wave, tool->activity, A2UI resolution)
// - emote tool registration, validation, and live workspace emote pipeline
// - automatic triggers: emoji reaction -> emote, greeting -> wave, running tool steps -> coding/browsing/planning/retrying/pending
// - A2UI BotAvatar expression/state/animated/action validation
// - unified-hosts emote scoping and team visibility filtering
import test from "node:test";
import assert from "node:assert/strict";
import {
  AVATAR_EXPRESSIONS,
  activeEmoteState,
  busyStateFromIntent,
  emoteFromEmoji,
  intentFromToolStep,
  isGreetingText,
  normalizeAvatarState,
  requestAvatarState,
  resolveA2uiAvatarState,
} from "../desktop/link/avatar-activity.mjs";
import { validateA2uiMessages } from "../desktop/link/a2ui.mjs";
import { filterParts, defaultTeam } from "../desktop/link/team.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { reactionTool } from "../desktop/reactions.mjs";
import { DEFAULT_ALWAYS_TOOLS, familyForTool } from "../desktop/tool-policy.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { composeUnifiedDesktopState, scopeId } from "../desktop/unified-hosts.mjs";

test("avatar-activity covers all 21 states, aliases, emoji mapping, greetings, and tool step classification", () => {
  assert.equal(AVATAR_EXPRESSIONS.length, 21);
  assert.ok(AVATAR_EXPRESSIONS.includes("wave"));

  assert.equal(normalizeAvatarState("wave"), "wave");
  assert.equal(normalizeAvatarState("waving"), "wave");
  assert.equal(normalizeAvatarState("celebrate"), "completed");
  assert.equal(normalizeAvatarState("smile"), "happy");
  assert.equal(normalizeAvatarState("thumbsup"), "like");
  assert.equal(normalizeAvatarState("heart"), "love");
  assert.equal(normalizeAvatarState("done"), "completed");
  assert.equal(normalizeAvatarState("sleep"), "sleeping");
  assert.equal(normalizeAvatarState("nonsense"), null);

  assert.equal(emoteFromEmoji("👋"), "wave");
  assert.equal(emoteFromEmoji("❤️"), "love");
  assert.equal(emoteFromEmoji("👍"), "like");
  assert.equal(emoteFromEmoji("😂"), "laugh");
  assert.equal(emoteFromEmoji("🎉"), "completed");
  assert.equal(emoteFromEmoji("😊"), "happy");
  assert.equal(emoteFromEmoji("😢"), "sad");
  assert.equal(emoteFromEmoji("⚙️"), null);

  assert.equal(isGreetingText("Hey!"), true);
  assert.equal(isGreetingText("good morning Alfie"), true);
  assert.equal(isGreetingText("Hi there, how are you?"), true);
  assert.equal(isGreetingText("Please refactor the entire build system and deploy"), false);
  assert.equal(isGreetingText(""), false);

  assert.equal(busyStateFromIntent(intentFromToolStep("browser_snapshot", "Snapshotting page")), "browsing");
  assert.equal(busyStateFromIntent(intentFromToolStep("web_fetch", "Fetching docs")), "browsing");
  assert.equal(busyStateFromIntent(intentFromToolStep("edit", "Editing src/App.tsx")), "coding");
  assert.equal(busyStateFromIntent(intentFromToolStep("bash", "Running npm test")), "coding");
  assert.equal(busyStateFromIntent(intentFromToolStep("task_create", "Creating task")), "planning");
  assert.equal(busyStateFromIntent(intentFromToolStep("routine_create", "Scheduling routine")), "planning");
  assert.equal(busyStateFromIntent(intentFromToolStep("ask_teammate", "Asking Gordie")), "pending");
  assert.equal(busyStateFromIntent(intentFromToolStep("memory_read", "Reading memory")), "working");

  assert.equal(busyStateFromIntent("Browsing the web"), "browsing");
  assert.equal(busyStateFromIntent("Writing code"), "coding");
  assert.equal(busyStateFromIntent("Planning tasks"), "planning");
  assert.equal(busyStateFromIntent("Retrying connection"), "retrying");
  assert.equal(busyStateFromIntent("Waiting on teammate"), "pending");
  assert.equal(busyStateFromIntent("Working"), "working");
  assert.equal(busyStateFromIntent(""), "thinking");

  assert.equal(requestAvatarState([{ kind: "question" }]), "needs-input");
  assert.equal(requestAvatarState([{ kind: "approval" }]), "waiting");
  assert.equal(requestAvatarState([{ kind: "input" }]), "needs-input");
  assert.equal(requestAvatarState([]), null);

  assert.equal(resolveA2uiAvatarState({ expression: "wave", status: "online" }), "wave");
  assert.equal(resolveA2uiAvatarState({ state: "coding", status: "online" }), "coding");
  assert.equal(resolveA2uiAvatarState({ status: "working" }), "working");
  assert.equal(resolveA2uiAvatarState({ status: "error" }), "error");
  assert.equal(resolveA2uiAvatarState({ status: "offline" }), "sleeping");
  assert.equal(resolveA2uiAvatarState({ status: "online" }), "idle");

  assert.equal(activeEmoteState({ botId: "b1", state: "wave", seq: 1, at: 100, ttlMs: 4900 }, 1000), "wave");
  assert.equal(activeEmoteState({ botId: "b1", state: "wave", seq: 1, at: 100, ttlMs: 4900 }, 6000), null);
  assert.equal(activeEmoteState(null, 1000), null);
});

test("emote tool is always-available in reactions family and triggers live workspace emotes", async () => {
  assert.ok(DEFAULT_ALWAYS_TOOLS.has("emote"));
  assert.equal(familyForTool("emote"), "reactions");

  const triggered = [];
  const task = { stopped: false, ended: false };
  const fakeWs = {
    closing: false,
    active: new Map([["chat-1", task]]),
    reactToMessage() {
      return { ok: true };
    },
    triggerEmote(chatId, botId, expression) {
      triggered.push({ chatId, botId, expression });
      return { ok: true, state: normalizeAvatarState(expression), durationMs: 3200 };
    },
  };
  const defs = reactionTool(
    fakeWs,
    { id: "bot-alfie", name: "Alfie" },
    { id: "chat-1" },
    { id: "run-1" },
    task,
  );

  const emoteTool = defs.find((t) => t.name === "emote");
  assert.ok(emoteTool, "emote tool is defined alongside react");
  assert.equal(emoteTool.skipPermission, true);
  assert.equal(emoteTool.defer, "never");

  const ok = await emoteTool.handler({ expression: "wave" });
  assert.match(ok, /wave/);
  assert.equal(triggered.length, 1);
  assert.deepEqual(triggered[0], {
    chatId: "chat-1",
    botId: "bot-alfie",
    expression: "wave",
  });

  await assert.rejects(() => emoteTool.handler({ expression: "teleport" }), /Unknown avatar expression/);
});

test("Workspace exposes emotes, auto-waves on greetings, auto-emotes on reactions, and derives dynamic turnIntent", async (t) => {
  const dir = tempDir(t);
  let ws;
  const { client } = fakeClient(async (_id, _options, session) => {
    // Capture automatic wave triggered by user greeting before the bot explicitly emotes.
    const currentEmotes = ws.snapshot().emotes;
    const activeWave = Object.values(currentEmotes).find((e) => e?.state === "wave");
    assert.ok(activeWave, "greeting automatically triggers wave emote");
    await session.tool("emote", { expression: "laugh" });
    return { data: { content: "Hey back!" } };
  });
  try {
    ws = new Workspace(dir, client, () => {});
    const chatId = ws.createChat("pip");
    await ws.send(chatId, "Hey Pip!");
    assert.equal(ws.snapshot().emotes[chatId]?.state, "laugh");
    assert.equal(ws.snapshot().emotes[chatId]?.botId, "pip");

    // Adding a heart reaction automatically triggers a "love" emote on the bot.
    const [firstMsg] = ws.chat(chatId).messages;
    ws.reactToMessage(chatId, 0, firstMsg.time, "❤️", "bot:pip");
    assert.equal(ws.snapshot().emotes[chatId]?.state, "love");
    assert.equal(ws.snapshot().emotes[chatId]?.botId, "pip");

    // Direct triggerEmote updates state and seq.
    const firstSeq = ws.snapshot().emotes[chatId].seq;
    const em = ws.triggerEmote(chatId, "pip", "wave");
    assert.equal(em.state, "wave");
    assert.equal(ws.snapshot().emotes[chatId]?.state, "wave");
    assert.ok(ws.snapshot().emotes[chatId].seq > firstSeq);

    // Dynamic turnIntent derives coding / browsing / planning / pending / retrying from running steps & retry state.
    assert.equal(
      busyStateFromIntent(ws.turnIntent({
        intent: "",
        retry: null,
        run: { steps: [{ name: "edit", label: "Editing file", status: "Running" }], teamwork: [], agents: [], recovery: null },
      })),
      "coding",
    );
    assert.equal(
      busyStateFromIntent(ws.turnIntent({
        intent: "",
        retry: null,
        run: { steps: [{ name: "browser_snapshot", label: "Reading page", status: "Running" }], teamwork: [], agents: [], recovery: null },
      })),
      "browsing",
    );
    assert.equal(
      busyStateFromIntent(ws.turnIntent({
        intent: "",
        retry: null,
        run: { steps: [{ name: "task_create", label: "Creating task", status: "Running" }], teamwork: [], agents: [], recovery: null },
      })),
      "planning",
    );
    assert.equal(
      busyStateFromIntent(ws.turnIntent({
        intent: "",
        retry: null,
        run: { steps: [], teamwork: [{ id: "tw1", status: "working" }], agents: [], recovery: null },
      })),
      "pending",
    );
    assert.equal(
      busyStateFromIntent(ws.turnIntent({
        intent: "",
        retry: { attempt: 1, max: 3 },
        run: { steps: [], teamwork: [], agents: [], recovery: null },
      })),
      "retrying",
    );

    // Link parts & team view filtering keep emotes only for visible chats.
    const parts = baseParts(ws.snapshot(), { name: "Test Host" });
    assert.equal(parts.live.emotes[chatId]?.state, "wave");
    const team = {
      ...defaultTeam(),
      members: [{ id: "m1", name: "Alice", roleId: "r_limited" }],
      roles: [
        ...defaultTeam().roles,
        { id: "r_limited", name: "Limited", bots: ["other-bot"], perms: {} },
      ],
    };
    const filteredOut = filterParts(parts, { kind: "member", memberId: "m1" }, team);
    assert.equal(filteredOut.live.emotes[chatId], undefined);
  } finally {
    ws?.close();
  }
});

test("A2UI BotAvatar accepts expression, state, animated, botId, and action and rejects unknown expressions", () => {
  const valid = validateA2uiMessages([
    {
      version: "1.0",
      createSurface: {
        surfaceId: "avatar-expr-1",
        catalogId: "https://botkins.app/a2ui/catalog/v1.json",
        components: [
          {
            id: "root",
            component: "BotAvatar",
            botId: "bot-alfie",
            name: "Alfie",
            role: "Chief of Staff",
            status: "online",
            expression: "wave",
            animated: true,
            size: "lg",
            action: { event: { name: "wave_back" } },
          },
        ],
        dataModel: {},
      },
    },
  ]);
  assert.equal(valid.length, 1);

  assert.throws(
    () =>
      validateA2uiMessages([
        {
          version: "1.0",
          createSurface: {
            surfaceId: "avatar-expr-bad",
            catalogId: "https://botkins.app/a2ui/catalog/v1.json",
            components: [
              {
                id: "root",
                component: "BotAvatar",
                name: "Alfie",
                expression: "invalid_mood_xyz",
              },
            ],
            dataModel: {},
          },
        },
      ]),
    /expression/i,
  );
});

test("composeUnifiedDesktopState scopes remote emotes cleanly with host IDs", () => {
  const localSnap = {
    bots: [{ id: "b1", name: "LocalBot" }],
    chats: [{ id: "c1", botId: "b1" }],
    messages: {},
    busy: {},
    intents: {},
    emotes: { c1: { botId: "b1", state: "wave", seq: 1, at: 100, until: 5000 } },
    streaming: {},
    requests: [],
    activeChatId: "c1",
    panels: [],
    spaces: [],
    tasks: [],
    routines: [],
    workflows: [],
    workflowRuns: {},
    plugins: [],
    skills: [],
    mcp: [],
    projects: [],
  };
  const remoteSnap = {
    bots: [{ id: "b2", name: "Gordie" }],
    chats: [{ id: "c2", botId: "b2" }],
    messages: {},
    busy: {},
    intents: {},
    emotes: { c2: { botId: "b2", state: "happy", seq: 2, at: 200, until: 6000 } },
    streaming: {},
    requests: [],
  };
  const merged = composeUnifiedDesktopState(localSnap, {
    localName: "This computer",
    remotes: [{ host: { id: "host-mac", name: "Mac Studio" }, snapshot: remoteSnap }],
  });
  const scopedChat = scopeId("host-mac", "c2");
  const scopedBot = scopeId("host-mac", "b2");
  assert.equal(merged.emotes["c1"]?.state, "wave");
  assert.equal(merged.emotes[scopedChat]?.state, "happy");
  assert.equal(merged.emotes[scopedChat]?.botId, scopedBot);
});
