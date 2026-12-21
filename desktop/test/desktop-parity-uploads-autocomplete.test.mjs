// End-to-end tests for desktop remote file attachments (Bug 1) and @ / slash autocomplete parity (Bug 2).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { liveContextFor } from "../desktop/live-context.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { HERE, REMOTE_HOSTS, RemoteHosts } from "../desktop/remotehosts.mjs";
import { rescopeResult, routeUnifiedCall, scopeId } from "../desktop/unified-hosts.mjs";
import * as lib from "../desktop/remote/link-client.mjs";
import {
  buildMentionOptions,
  CatalogCache,
  filterSlashOptions,
  findTrigger,
  teammatesForBot,
} from "../src/composerAutocomplete.ts";
import { insertSlashTag, parseSlashInput } from "../src/slashCommand.ts";

async function until(label, check, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for " + label);
}

/** Real remote host with Workspace + LinkHost backed by fake Copilot session. */
async function startRemoteHost(t, name = "Linux Host") {
  const listeners = new Set();
  const fake = fakeClient();
  const dataDir = tempDir(t);
  const ws = new Workspace(dataDir, fake.client, () => listeners.forEach((fn) => fn()));
  const handlers = {
    createChat: (botId) => ws.createChat(botId),
    send: (id, text, options) => ws.submit(id, text, options),
    mentionables: (chatId, botId) => ws.mentions.candidates(chatId, botId),
    catalog: (botId, chatId, fresh) => ws.catalog(botId, chatId, fresh),
  };
  const linkDir = join(tempDir(t), "link");
  const link = new LinkHost({
    dir: linkDir,
    port: 0,
    backend: {
      info: () => ({ app: "botkins", version: "0.17.31", platform: "linux" }),
      capabilities: [REMOTE_HOSTS],
      liveContext: (args) => liveContextFor(ws, args),
      snapshot: () => ws.snapshot(),
      call: (method, args) => handlers[method](...args),
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    },
  });
  t.after(() => link.stop());
  await link.start();
  await link.setEnabled(true);
  link.renameComputer?.(name);
  return { ws, fake, link, linkDir, address: "127.0.0.1:" + link.status().port };
}

function makeDesktopClient(t) {
  const file = join(tempDir(t), "remote-hosts.json");
  const remote = new RemoteHosts({
    file,
    lib,
    device: { name: "MacBook Pro", platform: "darwin" },
  });
  t.after(() => remote.stopAll());
  return remote;
}

test("chooseFiles stays local in HERE so the macOS file dialog works while pointed at a remote host", () => {
  assert.ok(HERE.has("chooseFiles"));
});

test("desktop sends an attachment to a remote host via link.upload and the turn receives the uploaded file", async (t) => {
  const remoteHost = await startRemoteHost(t);
  const desktop = makeDesktopClient(t);
  const { id: hostId } = await desktop.pair({
    address: remoteHost.address,
    code: remoteHost.link.startPairing().code,
  });

  // Test single-host remote mode first.
  desktop.use(hostId);
  await until("remote host online", () => desktop.state === "online" && desktop.snapshot().bots.length > 0);

  const chatId = await desktop.call("createChat", ["pip"]);
  const localDir = tempDir(t);
  const localFile = join(localDir, "quarterly-notes.txt");
  const payload = "Revenue up 24% in Q4.\n";
  writeFileSync(localFile, payload, "utf8");

  await desktop.call("send", [chatId, "Summarize this note", {
    delivery: "steer",
    attachments: [{ name: "quarterly-notes.txt", path: localFile, kind: "file" }],
  }]);

  await until("turn recorded on remote host", () => remoteHost.ws.chat(chatId).messages.some((m) => m.role === "assistant"));

  const userMsg = remoteHost.ws.chat(chatId).messages.find((m) => m.role === "user");
  assert.ok(userMsg, "user message exists on remote host");
  assert.equal(userMsg.text, "Summarize this note");
  assert.equal(userMsg.attachments?.length, 1, "attachment arrived on remote host");
  assert.equal(userMsg.attachments[0].name, "quarterly-notes.txt");
  assert.notEqual(userMsg.attachments[0].path, localFile, "remote host received uploaded path, not client's local path");
  assert.ok(userMsg.attachments[0].path.startsWith(realpathSync(join(remoteHost.linkDir, "uploads"))), "uploaded file lives in host uploads folder");
  assert.ok(existsSync(userMsg.attachments[0].path), "uploaded file exists on remote host");
  assert.equal(readFileSync(userMsg.attachments[0].path, "utf8"), payload, "uploaded bytes match original file");

  // Verify the provider session actually received the uploaded file reference in the turn.
  const sentToModel = remoteHost.fake.log.sent.at(-1);
  assert.ok(sentToModel, "model session received turn");
  const [, , sentOptions] = sentToModel;
  assert.equal(sentOptions.attachments?.length, 1);
  assert.equal(sentOptions.attachments[0].path, userMsg.attachments[0].path);
  assert.equal(sentOptions.attachments[0].displayName, "quarterly-notes.txt");

  // Verify the uploaded file is indexed as a bot artifact on the remote host.
  const indexed = remoteHost.ws.artifacts.rows.find((row) => row.path === userMsg.attachments[0].path && row.botId === "pip");
  assert.ok(indexed, "uploaded attachment is indexed in remote bot artifacts");
  assert.equal(indexed.source, "upload");
});

test("a paused desktop upload can be cancelled only by its own pending ID", async t => {
  const desktop = makeDesktopClient(t);
  const host = { id: "studio", name: "Studio" };
  desktop.hosts.push(host);
  const file = join(tempDir(t), "video.mov");
  writeFileSync(file, "test");
  const pending = desktop.uploadAttachment(host, {
    async uploadFile({ signal, onPaused }) {
      onPaused(true);
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    },
  }, file);
  await until("upload paused", () => desktop.list()[0].pausedUpload);
  const id = desktop.list()[0].pausedUpload;
  desktop.cancelPausedUpload("old");
  assert.equal(desktop.list()[0].pausedUpload, id);
  desktop.cancelPausedUpload(id);
  await assert.rejects(pending, /cancelled/);
  assert.equal(desktop.list()[0].pausedUpload, undefined);
});

test("desktop sends an attachment over 25 MB in unified mode to a direct host", async (t) => {
  const remoteHost = await startRemoteHost(t, "Unified Linux");
  const desktop = makeDesktopClient(t);
  const { id: hostId } = await desktop.pair({
    address: remoteHost.address,
    code: remoteHost.link.startPairing().code,
  });

  desktop.setUnified(true);
  await until("unified host online", () => desktop.unifiedHostsStatus().some((h) => h.id === hostId && h.state === "online"));

  const scopedBot = scopeId(hostId, "pip");
  const createRoute = routeUnifiedCall("createChat", [scopedBot]);
  assert.equal(createRoute.kind, "remote");
  const rawChatId = await desktop.callHost(createRoute.hostId, createRoute.name, createRoute.args);
  const scopedChatId = scopeId(hostId, rawChatId);

  const localFile = join(tempDir(t), "big-archive.bin");
  const bigBytes = Buffer.alloc(25 * 1024 * 1024 + 1, 0x42);
  bigBytes[bigBytes.length - 1] = 0x43;
  writeFileSync(localFile, bigBytes);

  const sendRoute = routeUnifiedCall("send", [scopedChatId, "Inspect binary", {
    attachments: [{ name: "big-archive.bin", path: localFile, kind: "file" }],
  }]);
  assert.equal(sendRoute.kind, "remote");
  await desktop.callHost(sendRoute.hostId, sendRoute.name, sendRoute.args);

  await until("multi-chunk turn completed", () => remoteHost.ws.chat(rawChatId).messages.some((m) => m.role === "assistant"));
  const userMsg = remoteHost.ws.chat(rawChatId).messages.find((m) => m.role === "user");
  assert.equal(userMsg.attachments?.length, 1);
  assert.ok(readFileSync(userMsg.attachments[0].path).equals(bigBytes));
});

test("failed remote upload rejects with a clear error and never sends a text-only message", async (t) => {
  const remoteHost = await startRemoteHost(t);
  const desktop = makeDesktopClient(t);
  const { id: hostId } = await desktop.pair({
    address: remoteHost.address,
    code: remoteHost.link.startPairing().code,
  });
  desktop.use(hostId);
  await until("remote host online", () => desktop.state === "online" && desktop.snapshot().bots.length > 0);
  const chatId = await desktop.call("createChat", ["pip"]);

  // 1. Missing local file fails before sending.
  await assert.rejects(
    desktop.call("send", [chatId, "Should not go", { attachments: [{ name: "missing.txt", path: "/nonexistent/missing.txt" }] }]),
    /Attachment not found: missing\.txt/,
  );
  assert.equal(remoteHost.ws.chat(chatId).messages.length, 0, "no text-only message sent when file is missing");

  // 2. Folder attachment fails clearly rather than silently dropping.
  const folder = join(tempDir(t), "some-folder");
  mkdirSync(folder);
  await assert.rejects(
    desktop.call("send", [chatId, "Should not go", { attachments: [{ name: "some-folder", path: folder, kind: "directory" }] }]),
    /Folders can't be uploaded/,
  );
  assert.equal(remoteHost.ws.chat(chatId).messages.length, 0, "no text-only message sent for folder");

  // 3. Empty file fails clearly rather than silently dropping.
  const emptyFile = join(tempDir(t), "empty.txt");
  writeFileSync(emptyFile, "");
  await assert.rejects(
    desktop.call("send", [chatId, "Should not go", { attachments: [{ name: "empty.txt", path: emptyFile }] }]),
    /empty/,
  );
  assert.equal(remoteHost.ws.chat(chatId).messages.length, 0, "no text-only message sent for empty file");

  // 4. Server upload rejection fails the send instead of falling back to text-only.
  const validFile = join(tempDir(t), "valid.txt");
  writeFileSync(validFile, "hello");
  const origPut = remoteHost.link.uploads.put.bind(remoteHost.link.uploads);
  remoteHost.link.uploads.put = async () => {
    throw new Error("Disk full on host");
  };
  try {
    await assert.rejects(
      desktop.call("send", [chatId, "Should not go", { attachments: [{ name: "valid.txt", path: validFile }] }]),
      /Couldn't upload "valid\.txt"/,
    );
    assert.equal(remoteHost.ws.chat(chatId).messages.length, 0, "server upload error must not fall back to text-only send");
  } finally {
    remoteHost.link.uploads.put = origPut;
  }

  // 5. Remote host without uploads-v1 capability fails cleanly instead of sending text only.
  const prevCaps = desktop.parts.meta.capabilities;
  desktop.parts.meta = { ...desktop.parts.meta, capabilities: prevCaps.filter((c) => c !== "uploads-v1") };
  try {
    await assert.rejects(
      desktop.call("send", [chatId, "Should not go", { attachments: [{ name: "valid.txt", path: validFile }] }]),
      /can't receive file attachments yet/,
    );
    assert.equal(remoteHost.ws.chat(chatId).messages.length, 0, "missing uploads-v1 capability must not fall back to text-only send");
  } finally {
    desktop.parts.meta = { ...desktop.parts.meta, capabilities: prevCaps };
  }
});

test("unified mode rescopes mentionables project, task, and bot IDs for remote hosts", () => {
  const rescoped = rescopeResult("mentionables", "srv-linux", {
    projects: [{ id: "proj-1", name: "Botkins", hint: "repo", current: true }],
    tasks: [
      { id: "epic-1", title: "Launch", kind: "epic", status: "later", priority: "high", projectId: "proj-1", hint: "Epic · 1/3 done" },
      { id: "task-1", title: "Ship UI", kind: "task", status: "ready", priority: "normal", hint: "ready" },
    ],
    wiki: [{ path: "goals.md", title: "Goals", hint: "" }],
    files: [{ path: "/data/files/gordie/note.md", name: "note.md", folder: "", where: "Bot files" }],
    bots: [{ id: "gordie", name: "Gordie", hint: "Household manager" }],
  });
  assert.equal(rescoped.projects[0].id, scopeId("srv-linux", "proj-1"));
  assert.equal(rescoped.tasks[0].id, scopeId("srv-linux", "epic-1"));
  assert.equal(rescoped.tasks[0].projectId, scopeId("srv-linux", "proj-1"));
  assert.equal(rescoped.tasks[1].id, scopeId("srv-linux", "task-1"));
  assert.equal(rescoped.bots[0].id, scopeId("srv-linux", "gordie"));
  assert.equal(rescoped.wiki[0].path, "goals.md");
  assert.equal(rescoped.files[0].path, "/data/files/gordie/note.md");
});

test("@ mention autocomplete matches mobile parity: teammates in one-bot chats, members + everyone in group chats, plus people and records", () => {
  const bots = [
    { id: "gordie", name: "Gordie", role: "Personal assistant", hostId: "srv-linux" },
    { id: "glory", name: "Glory", role: "Coding partner", hostId: "srv-linux" },
    { id: "alfie", name: "Alfie", role: "Head of Orchestration", hostId: "srv-linux" },
    { id: "hidden-bot", name: "Hidden", role: "Secret", hidden: true, hostId: "srv-linux" },
    { id: "solo", name: "Solo", role: "No teamwork", teamwork: false, hostId: "srv-linux" },
    { id: "local-bot", name: "LocalBot", role: "Different host", hostId: "local" },
  ];
  const data = {
    projects: [{ id: "p1", name: "Botkins", hint: "repo", current: true }],
    tasks: [
      { id: "e1", title: "Billing Overhaul", kind: "epic", status: "later", priority: "high", projectId: "p1", hint: "Epic · 1/3 done · Botkins" },
      { id: "t1", title: "Fix Webhook Retry", kind: "task", status: "ready", priority: "normal", projectId: "p1", hint: "ready · Botkins" },
    ],
    wiki: [{ path: "team.md", title: "Team Notes", hint: "shared" }],
    files: [{ path: "/files/report.md", name: "report.md", folder: "", where: "Bot files" }],
  };

  // Trigger detection for @ and #
  assert.deepEqual(findTrigger("@", 1), { sigil: "@", query: "", start: 0 });
  assert.deepEqual(findTrigger("ask @gl", 7), { sigil: "@", query: "gl", start: 4 });
  assert.equal(findTrigger("email me@example.com", 20), null);

  // Teammates roster respects host boundary, hidden, and teamwork flags
  const mates = teammatesForBot(bots, "gordie", true);
  assert.deepEqual(mates.map((b) => b.id), ["glory", "alfie"]);
  assert.deepEqual(teammatesForBot(bots, "gordie", false), []);
  assert.deepEqual(teammatesForBot(bots, "solo", true), []);

  // One-bot chat @ picker: People -> Teammates -> Projects -> Epics -> Tasks -> Wiki -> Files
  const oneBotAll = buildMentionOptions({
    sigil: "@",
    query: "",
    data,
    teammates: mates,
    people: [{ id: "u1", name: "Colt", hint: "Owner" }],
  });
  assert.deepEqual(
    oneBotAll.map((o) => [o.group, o.name, o.token]),
    [
      ["People", "@Colt", "@Colt"],
      ["Teammates", "@Glory", "@Glory"],
      ["Teammates", "@Alfie", "@Alfie"],
      ["Projects", "Botkins", "#Botkins"],
      ["Epics", "Billing Overhaul", "#Billing Overhaul"],
      ["Tasks", "Fix Webhook Retry", "#Fix Webhook Retry"],
      ["Wiki", "Team Notes", "#Team Notes"],
      ["Files", "report.md", "#report.md"],
    ],
  );

  // # picker surfaces Epics and Tasks with kind: "task" mentions
  const hashTasks = buildMentionOptions({ sigil: "#", query: "billing", data });
  const external = buildMentionOptions({ sigil: "@", query: "gu", data: { ...data, externalNames: ["Gus", "Pat"] } });
  assert.deepEqual(external.map(item => [item.token, item.hint, item.mention]), [["@Gus", "External agent", undefined]]);
  assert.equal(hashTasks.length, 1);
  assert.equal(hashTasks[0].group, "Epics");
  assert.deepEqual(hashTasks[0].mention, { kind: "task", id: "e1", label: "Billing Overhaul", taskKind: "epic", status: "later" });

  // Filtering by prefix ranks exact prefix hits first
  const filtered = buildMentionOptions({ sigil: "@", query: "gl", data, teammates: mates });
  assert.deepEqual(filtered.map((o) => o.token), ["@Glory"]);

  // Group chat @ picker lists members + @everyone under Bots (plus records)
  const groupOpts = buildMentionOptions({
    sigil: "@",
    query: "",
    data,
    members: [bots[0], bots[1]],
  });
  assert.deepEqual(
    groupOpts.filter((o) => o.group === "Bots").map((o) => o.token),
    ["@Gordie", "@Glory", "@everyone"],
  );
  const channel = buildMentionOptions({ sigil: "@", query: "", members: [bots[0], bots[1]], topicChannel: true });
  assert.deepEqual(channel.map((o) => o.token), ["@Gordie", "@Glory"]);
});

test("/ autocomplete filters, ranks, inserts, and caches per chat while refreshing when sourceKey changes", async () => {
  assert.deepEqual(parseSlashInput("/", 1), { mode: "command", query: "", start: 0, end: 1 });
  assert.deepEqual(parseSlashInput("/good", 5), { mode: "command", query: "good", start: 0, end: 5 });

  const choices = [
    { name: "model", command: "model", kind: "Command", source: "Botkins", description: "Choose model", duringTurn: false },
    { name: "btw", command: "btw", aliases: ["ask"], kind: "Command", source: "Botkins", description: "Side question", duringTurn: true },
    { name: "goodnight", command: "goodnight", kind: "Command", source: "Script", description: "Bedtime routine", duringTurn: false },
    { name: "file-pr", command: "file-pr", kind: "Skill", source: "Botkins", description: "Open a concise PR", duringTurn: false },
    { name: "ask_teammate", command: "tool:ask_teammate", kind: "Tool", source: "Botkins", description: "Ask a teammate", duringTurn: false },
  ];

  // Filtering + ranking (exact match > prefix match > substring match)
  const askMatches = filterSlashOptions(choices, "ask", false, false);
  assert.equal(askMatches[0].command, "btw", "alias exact match ranks first");
  const scriptMatches = filterSlashOptions(choices, "good", false, false);
  assert.deepEqual(scriptMatches.map((c) => c.command), ["goodnight"]);
  // During a busy turn, only duringTurn commands show
  const busyMatches = filterSlashOptions(choices, "", true, false);
  assert.deepEqual(busyMatches.map((c) => c.command), ["btw"]);

  // Mid-prompt slash menu offers skills and tools, never chat-control commands
  const midMatches = filterSlashOptions(choices, "", false, false, false);
  assert.deepEqual(midMatches.map((c) => c.command), ["file-pr", "tool:ask_teammate"]);

  // Inserting a picked skill/command places it inline in the prompt and advances the caret
  assert.deepEqual(insertSlashTag("/good now", 0, 5, scriptMatches[0].command), { text: "/goodnight now", caret: 11 });

  // CatalogCache caches per chat, deduplicates concurrent fetches, and refreshes on sourceKey change
  let now = 1000;
  let fetchCount = 0;
  const cache = new CatalogCache(() => now);
  const fetcher = async (botId, chatId) => {
    fetchCount++;
    return { choices, servers: [{ name: "Home_Assistant", status: "connected" }], plugins: [], tag: `${botId}:${chatId}:${fetchCount}` };
  };

  const [a, b] = await Promise.all([
    cache.load("gordie", "chat-1", "src-v1", fetcher),
    cache.load("gordie", "chat-1", "src-v1", fetcher),
  ]);
  assert.equal(fetchCount, 1, "concurrent loads for the same chat are coalesced");
  assert.equal(a, b);
  assert.ok(cache.isFresh("gordie", "chat-1", "src-v1"));
  assert.equal(cache.peek("gordie", "chat-1", "src-v1")?.choices.length, 5);

  // Second open within TTL hits cache without calling fetcher
  await cache.load("gordie", "chat-1", "src-v1", fetcher);
  assert.equal(fetchCount, 1);

  // Different chat has its own cache entry
  await cache.load("gordie", "chat-2", "src-v1", fetcher);
  assert.equal(fetchCount, 2);

  // Skills/tools change (sourceKey changes) invalidates cache immediately
  assert.equal(cache.peek("gordie", "chat-1", "src-v2"), undefined);
  assert.equal(cache.isFresh("gordie", "chat-1", "src-v2"), false);
  await cache.load("gordie", "chat-1", "src-v2", fetcher);
  assert.equal(fetchCount, 3);

  // Pending MCP server uses shorter TTL (3s instead of 60s)
  const pendingCache = new CatalogCache(() => now);
  let pendingFetches = 0;
  await pendingCache.load("gordie", "chat-1", "src-v1", async () => {
    pendingFetches++;
    return { choices, servers: [{ name: "exa", status: "pending" }], plugins: [] };
  });
  assert.equal(pendingCache.isFresh("gordie", "chat-1", "src-v1"), true);
  now += 3500;
  assert.equal(pendingCache.isFresh("gordie", "chat-1", "src-v1"), false);
  assert.equal(pendingFetches, 1);
});
