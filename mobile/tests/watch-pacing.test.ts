// Exercise the production Watch coordinator with a fake native companion and clock.
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";

const load = createRequire(__filename);
load.extensions[".webp"] = (module, file) => { module.exports = file; };
function standIn(path: string, exports: unknown) {
  const id = load.resolve(path);
  const replacement = new Module(id);
  replacement.exports = exports;
  replacement.loaded = true;
  load.cache[id] = replacement;
}

test("Watch outside a voice session ignores stream ticks, paces other changes at 15 s, and publishes attention and new messages immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const updates: any[] = [];
  const progress: number[] = [];
  let reach: (event: unknown) => void = () => {};
  standIn("../modules/botkins-watch", { WatchCompanion: {
    start: async () => {},
    update: async (json: string) => { updates.push(JSON.parse(json)); },
    updateProgress: async (json: string) => { updates.push(JSON.parse(json)); progress.push(updates.length); },
    clear: async () => {},
    addListener(event: string, callback: typeof reach) {
      if (event === "reachability") reach = callback;
      return { remove() {} };
    },
  } });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ watchPrimary: {} }), subscribe: () => () => {} } });
  standIn("../src/features/open/opening", {});
  standIn("../src/features/watch/voice", {
    watchVoiceState: () => ({ status: "idle", muted: false, push: false, level: 0 }),
    subscribeWatchVoice: () => () => {},
    watchPrimaryOf: () => (load("../src/state/store").useApp.getState().parts.bots ?? []).find((bot: any) => !bot.hidden),
    endWatchVoice() {},
  });
  let reads = 0;
  standIn("../src/state/aiPermit", { requireAI: async () => {} });
  standIn("../src/state/link", {
    api: { "link.messages": async () => { reads++; return null; } },
    holdBackgroundLink: () => () => {},
    syncForPush: async () => true,
  });
  const { useApp } = load("../src/state/store");
  const bot = { id: "b", name: "B", role: "", look: { head: "sprig", palette: "original" } };
  const chat = { id: "c", botId: "b", title: "Chat", count: 0, time: 1 };
  const live = { active: [], streams: { c: true }, thinking: {}, speakers: {}, intents: {}, requests: [], queued: {} };
  useApp.setState({ pairing: {serverId: "host", name: "Desktop"}, parts: { bots: [bot], chats: [chat], live },
    link: "online", chats: { c: { from: 0, total: 0, messages: [], runs: {} } } });
  const watch = load("../src/state/watch");
  await watch.startWatchCompanion();
  t.after(() => watch.stopWatchCompanion());
  reach({ paired: true, installed: true, reachable: true });
  assert.equal(updates.length, 1);
  const publishText = (id: string, text: string) => useApp.setState((s: any) =>
    ({ texts: { ...s.texts, [id]: { stream: text, thinking: "" } } }));
  publishText("other", "other thread");
  t.mock.timers.tick(20_000);
  assert.equal(updates.length, 1);
  // Without a voice session, streamed text is not sent to the Watch: it gets the finished message.
  for (let i = 0; i < 100; i++) publishText("c", String(i));
  t.mock.timers.tick(20_000);
  assert.equal(updates.length, 1, "no snapshot for stream ticks outside a voice session");
  // Other changes to the selected chat are paced at 15 s, reachable or not.
  const touch = () => useApp.setState((s: any) => ({ chats: { ...s.chats, c: { ...s.chats.c, runs: { ...s.chats.c.runs } } } }));
  touch();
  t.mock.timers.tick(14_999);
  assert.equal(updates.length, 1);
  reach({ paired: true, installed: true, reachable: false });
  touch();
  t.mock.timers.tick(14_999);
  assert.equal(updates.length, 1);
  t.mock.timers.tick(1);
  // The chat's view changed only by identity, so the snapshot is the same and nothing is sent.
  assert.equal(updates.length, 1);
  useApp.setState((s: any) => ({ parts: { ...s.parts, live: { ...live, requests: [{chatId:"c"}] } } }));
  assert.equal(updates.length, 2, "attention goes at once");
  assert.equal(updates.at(-1).chat.activity, "Needs you");
  // A new message goes at once too.
  useApp.setState((s: any) => ({ parts: { ...s.parts, chats: [{ ...chat, count: 1, last: { role: "assistant", text: "Done", time: 2 } }] },
    chats: { c: { from: 0, total: 1, messages: [{ role: "assistant", text: "Done", time: 2 }], runs: {} } } }));
  assert.equal(updates.length, 3);
  assert.equal(updates.at(-1).chat.messages.at(-1).text, "Done");
  assert.deepEqual(progress, [], "milestones use the durable bridge");
  assert.equal(reads, 0, "the complete local page needs no Watch-only RPC");
});

test("Watch startVoice and refresh commands bypass stale revision filtering and wake/republish", async (t) => {
  const updates: any[] = [];
  let onCommand: (event: any) => void = () => {};
  let onReach: (event: any) => void = () => {};
  let voiceStarts = 0;
  let voiceEnds = 0;
  let sessionId: string | undefined;
  let holds = 0;
  let releases = 0;
  let syncs = 0;
  standIn("../modules/botkins-watch", { WatchCompanion: {
    start: async () => {},
    update: async (json: string) => { updates.push(JSON.parse(json)); },
    updateProgress: async (json: string) => { updates.push(JSON.parse(json)); },
    clear: async () => {},
    addListener(event: string, callback: any) {
      if (event === "command") onCommand = callback;
      if (event === "reachability") onReach = callback;
      return { remove() {} };
    },
  } });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ watchPrimary: {} }), subscribe: () => () => {} } });
  standIn("../src/features/open/opening", {});
  standIn("../src/features/watch/voice", {
    watchVoiceState: () => ({ status: sessionId ? "listening" : "idle", sessionId, muted: false, push: false, level: 0 }),
    subscribeWatchVoice: () => () => {},
    watchPrimaryOf: () => (load("../src/state/store").useApp.getState().parts.bots ?? []).find((bot: any) => !bot.hidden),
    startWatchVoice: async () => { voiceStarts++; },
    endWatchVoice() { voiceEnds++; },
  });
  standIn("../src/state/aiPermit", { requireAI: async () => {} });
  standIn("../src/state/link", {
    api: { "link.messages": async () => null },
    holdBackgroundLink: () => { holds++; return () => { releases++; }; },
    syncForPush: async () => { syncs++; return true; },
  });
  delete load.cache[load.resolve("../src/state/watch")];
  const { useApp } = load("../src/state/store");
  const bot = { id: "b", name: "B", role: "", look: { head: "sprig", palette: "original" } };
  const chat = { id: "c", botId: "b", title: "Chat", count: 0, time: 1 };
  const live = { active: [], streams: {}, thinking: {}, speakers: {}, intents: {}, requests: [], queued: {} };
  useApp.setState({
    pairing: { serverId: "host", name: "Desktop" },
    parts: { bots: [bot], chats: [chat], live },
    link: "connecting",
    chats: { c: { from: 0, total: 0, messages: [], runs: {} } },
  });
  const watch = load("../src/state/watch");
  await watch.startWatchCompanion();
  t.after(() => watch.stopWatchCompanion());
  onReach({ paired: true, installed: true, reachable: true });
  const beforeUpdates = updates.length;

  // Stale revision from before an iPhone restart (e.g. revision 1 while phone is at Date.now()).
  onCommand({ command: { command: "startVoice" }, revision: 1 });
  assert.equal(voiceStarts, 1, "startVoice must not be dropped by stale Watch snapshot revision");

  // Refresh wakes the sleeping link and republishes even if the snapshot payload didn't change.
  onCommand({ command: { command: "refresh" }, revision: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(syncs, 1, "refresh syncs the link when not online");
  assert.equal(holds, 1, "refresh holds the background link while syncing");
  assert.equal(releases, 1, "refresh releases its background hold once done");
  assert.ok(updates.length > beforeUpdates, "refresh forces a fresh snapshot publish even with identical content");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  sessionId = "live";
  onReach({ paired: true, installed: true, reachable: false });
  t.mock.timers.tick(15_000);
  assert.equal(voiceEnds, 0, "a dimmed Watch leaves teardown to the native audio bridge");
  onReach({ paired: true, installed: true, reachable: true });
  onCommand({ command: { command: "endVoice" }, sessionId: "old", revision: 1 });
  onCommand({ command: { command: "endVoice" }, revision: 1 });
  assert.equal(voiceEnds, 0, "stale or unrelated hangups cannot stop a new call");
  onCommand({ command: { command: "endVoice" }, sessionId, revision: 1 });
  assert.equal(voiceEnds, 1, "a matching hangup remains valid after missed snapshots");
  onReach({ paired: false, installed: false, reachable: false });
  assert.equal(voiceEnds, 2, "unpairing ends an active session immediately");
});

test("Watch coordinator never wipes or overwrites cached Watch data during unbooted, locked, or unhydrated wakes", async (t) => {
  const updates: any[] = [];
  let clears = 0;
  let syncs = 0;
  let locked = true;
  let onCommand: (event: any) => void = () => {};
  let onReach: (event: any) => void = () => {};
  standIn("../modules/botkins-watch", { WatchCompanion: {
    start: async () => {},
    update: async (json: string) => { updates.push(JSON.parse(json)); },
    updateProgress: async (json: string) => { updates.push(JSON.parse(json)); },
    clear: async () => { clears += 1; },
    addListener(event: string, callback: any) {
      if (event === "command") onCommand = callback;
      if (event === "reachability") onReach = callback;
      return { remove() {} };
    },
  } });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ watchPrimary: {} }), subscribe: () => () => {} } });
  standIn("../src/features/open/opening", {});
  standIn("../src/features/watch/voice", {
    watchVoiceState: () => ({ status: "idle", muted: false, push: false, level: 0 }),
    subscribeWatchVoice: () => () => {},
    watchPrimaryOf: () => (load("../src/state/store").useApp.getState().parts.bots ?? []).find((bot: any) => !bot.hidden),
    endWatchVoice() {},
  });
  standIn("../src/state/aiPermit", { requireAI: async () => {} });
  standIn("../src/state/link", {
    api: { "link.messages": async () => null },
    holdBackgroundLink: () => () => {},
    isSavedStorageLocked: () => locked,
    syncForPush: async () => { syncs += 1; return true; },
  });
  delete load.cache[load.resolve("../src/state/watch")];
  const { useApp } = load("../src/state/store");
  const bot = { id: "b", name: "Alfie", role: "", look: { head: "sprig", palette: "original" } };
  const chat = { id: "c", botId: "b", title: "Chat", count: 0, time: 1 };

  // 1. Before boot finishes or while Keychain is locked, pairing=null must NOT clear Watch.
  useApp.setState({ booted: false, pairing: null, parts: {}, link: "connecting", chats: {} });
  const watch = load("../src/state/watch");
  await watch.startWatchCompanion();
  t.after(() => watch.stopWatchCompanion());
  onReach({ paired: true, installed: true, reachable: true });
  assert.equal(clears, 0, "must not clear Watch before boot finishes");

  useApp.setState({ booted: true, pairing: null });
  assert.equal(clears, 0, "must not clear Watch while Keychain storage is locked");

  // 2. Cold wake with pairing restored but parts.bots not hydrated yet must NOT push bot: null.
  locked = false;
  useApp.setState({ pairing: { serverId: "host", name: "Desktop" }, parts: {}, link: "online" });
  assert.equal(updates.length, 0, "must not overwrite Watch with empty bot: null before bots hydrate");

  // Refresh while bots are still missing triggers syncForPush even when link reports online.
  onCommand({ command: { command: "refresh" }, revision: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(syncs, 1, "refresh syncs when bots are not yet hydrated");

  // 3. Once bots hydrate, snapshot publishes cleanly.
  useApp.setState({ parts: { bots: [bot], chats: [chat] } });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].bot?.name, "Alfie");

  // 4. Genuine unpair while booted and unlocked DOES clear the Watch.
  useApp.setState({ pairing: null, parts: {} });
  assert.ok(clears >= 1, "genuine unpair clears Watch");
});


test("Watch reads a chosen thread, confirms sends after the RPC and rejects stale recipients", async (t) => {
  const updates: any[] = [];
  const sent: unknown[][] = [];
  const created: string[] = [];
  let onCommand: (event: any) => void = () => {};
  let onReach: (event: any) => void = () => {};
  let holds = 0;
  let synced = true;
  let fail = false;
  let result: (args: unknown[]) => void = () => {};
  let finishSend: (() => void) | undefined;
  let block = true;
  standIn("../modules/botkins-watch", { WatchCompanion: {
    start: async () => {},
    update: async (json: string) => { updates.push(JSON.parse(json)); },
    clear: async () => {},
    messageResult: async (...args: unknown[]) => { result(args); },
    addListener(event: string, callback: any) {
      if (event === "command") onCommand = callback;
      if (event === "reachability") onReach = callback;
      return { remove() {} };
    },
  } });
  const { useApp } = load("../src/state/store");
  const bot = { id: "b", name: "Bea", role: "", look: { head: "brim", palette: "original" } };
  const second = { ...bot, id: "a", name: "Ada" };
  const first = { id: "one", botId: bot.id, time: 3, count: 1, title: "First", main: true };
  const latest = { ...first, main: false, id: "latest", time: 4 };
  const chat = { ...first, main: false, id: "two", botId: second.id, time: 1, title: "Second" };
  const requests = [
    { id: "primary-request", chatId: first.id },
    { id: "selected-request", chatId: chat.id, group: { draft: "phone only" } },
  ];
  const live = { active: [], streams: {}, thinking: {}, speakers: {}, intents: {}, requests, queued: {} };
  const parts = { bots: [bot, second], chats: [first, chat, latest], live, meta: { serverId: "host", capabilities: ["client-message-id-v1"] } };
  useApp.setState({ booted: true, synced: true, link: "online", pairing: { serverId: "host", name: "Mac" }, parts, chats: {}, texts: {} });
  standIn("../src/state/prefs", { usePrefs: { getState: () => ({ watchPrimary: {} }), subscribe: () => () => {} } });
  const handoffs: string[][] = [];
  standIn("../src/features/open/opening", { showRequest: (...args: string[]) => handoffs.push(args) });
  standIn("../src/features/watch/voice", {
    watchVoiceState: () => ({ status: "idle", muted: false, push: false, level: 0 }),
    subscribeWatchVoice: () => () => {},
    watchPrimaryOf: () => bot,
    endWatchVoice() {},
  });
  standIn("../src/state/aiPermit", { requireAI: async () => {} });
  standIn("../src/state/link", {
    api: {
      "link.messages": async () => null,
      createChat: async (id: string) => { created.push(id); return "new"; },
      send: async (...args: unknown[]) => {
        sent.push(args);
        if (fail) throw new Error("Offline");
        if (block) await new Promise<void>(resolve => { finishSend = resolve; });
      },
    },
    holdBackgroundLink: () => { holds++; return () => { holds--; }; },
    syncForPush: async () => synced,
  });
  delete load.cache[load.resolve("../src/state/watch")];
  const watch = load("../src/state/watch");
  await watch.startWatchCompanion();
  t.after(() => watch.stopWatchCompanion());
  onReach({ installed: true, paired: true, reachable: true });
  const target = { computerId: "host", botId: "a", chatId: "two" };
  assert.equal(updates.at(-1).chat.id, first.id, "the coordinator publishes Main before the newer chat");
  const send = (changes = {}) => new Promise<unknown[]>(resolve => {
    result = resolve;
    onCommand({ revision: 1, command: { command: "sendMessage", ...target, requestId: "r", text: " hello ", ...changes } });
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  onCommand({ command: { command: "refresh", ...target } });
  await tick();
  assert.equal(updates.at(-1).chat.id, chat.id);
  assert.equal(updates.at(-1).bot.id, bot.id);
  assert.equal(updates.at(-1).chat.requestId, "selected-request");
  assert.equal(updates.at(-1).primaryChatId, first.id);
  assert.doesNotMatch(JSON.stringify(updates.at(-1)), /phone only|primary-request/);
  const handoff = (requestId: string) => onCommand({ command: { command: "openOnPhone", chatId: chat.id, requestId } });
  handoff("primary-request");
  handoff("selected-request");
  assert.deepEqual(handoffs, [[chat.id, "selected-request"]]);
  assert.equal(sent.length, 0, "opening a request never submits a message");
  const pending = send();
  await tick();
  assert.equal(holds, 1);
  assert.deepEqual(sent, [["two", "hello", { delivery: "steer", clientMessageId: "r" }]]);
  finishSend!();
  block = false;
  assert.deepEqual(await pending, ["r", "two", null]);
  assert.equal(holds, 0);
  onCommand({ command: { command: "refresh" } });
  await tick();
  assert.equal(updates.at(-1).chat.id, first.id);
  assert.equal(updates.at(-1).chat.requestId, "primary-request");
  handoff("selected-request");
  assert.equal(handoffs.length, 1, "a stale request from the previous chat cannot open");
  for (const invalid of [{ botId: "b" }, { computerId: "before" }, { chatId: "gone" }, { chatId: undefined }]) {
    assert.ok((await send(invalid))[2]);
  }
  for (const invalid of [{ archived: true }, { botIds: ["a", "b"] }, { panelId: "p" }, { main: true, createdBy: "someone-else" }]) {
    useApp.setState({ parts: { ...parts, chats: [first, { ...chat, ...invalid }] } });
    assert.ok((await send())[2]);
  }
  useApp.setState({ parts: { ...parts, bots: [bot, { ...second, hidden: true }] } });
  assert.ok((await send())[2]);
  useApp.setState({ parts, synced: false });
  assert.ok((await send())[2], "a hydrated snapshot alone does not authorize a send");
  useApp.setState({ synced: true });
  synced = false;
  assert.ok((await send())[2]);
  assert.equal(sent.length, 1, "no fallback delivery to the primary or another computer");
  assert.deepEqual(created, []);
  synced = true;
  fail = true;
  assert.deepEqual(await send(), ["r", "two", "Offline"]);
  fail = false;
  useApp.setState({ parts: { ...parts, chats: [] } });
  assert.deepEqual(await send({ chatId: undefined, botId: "b" }), ["r", "new", null]);
  assert.deepEqual(created, ["b"]);
  assert.equal(sent.at(-1)?.[0], "new");
  assert.equal(holds, 0);
});
