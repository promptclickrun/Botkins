// The edges of what an owner's own device may do (desktop/owner-calls.mjs, link/team.mjs):
//
// - A gadget is the owner's, but it never administers the computer's saved credentials, password
//   managers or standing credential grants, never names a saved credential, and never turns a credential
//   approval into a standing grant. Tried through a real Link with a paired gadget: each call is refused and
//   nothing in the vault or the grants changes. The owner's phone does the same calls and they work.
// - A file the person picks for one computer goes to that computer or nowhere: a switch while the
//   dialog or the replace question is open sends nothing to either computer. Two stub hosts.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { b64u, newKeyPair } from "../desktop/link/crypto.mjs";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { REMOTE_HOSTS, RemoteHosts } from "../desktop/remotehosts.mjs";
import { SWITCHED, remoteDialogs } from "../desktop/remote-dialogs.mjs";
import * as lib from "../desktop/remote/link-client.mjs";

const until = async (what, check, ms = 15000) => {
  const limit = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > limit) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
};

async function host(t) {
  const listeners = new Set();
  const ws = new Workspace(tempDir(t), fakeClient().client, () => listeners.forEach((fn) => fn()));
  const grants = new CredentialGrants({ dir: tempDir(t) });
  const requests = [];
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    managerSearchPath: [],
    credentialGrants: grants,
    backend: {
      info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }),
      capabilities: [REMOTE_HOSTS],
      snapshot: () => ({ ...ws.snapshot(), requests }),
      call: async (method) => {
        if (method === "respond") return null;
        throw new Error("not used here");
      },
      subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    },
  });
  t.after(() => link.stop());
  await link.start();
  await link.setEnabled(true);
  return { ws, link, grants, requests, address: "127.0.0.1:" + link.status().port };
}
/** A client that holds a pairing (a phone's, or a gadget's) and makes calls on its own session. */
function clientOf(t, pairing) {
  const client = new lib.LinkClient(pairing, { fetch: globalThis.fetch, onParts() {}, onState() {} });
  t.after(() => client.stop());
  return client;
}

test("a paired gadget is refused credential and grant administration through the Link, and nothing changes; the owner's phone may", async (t) => {
  const a = await host(t);
  // The owner's phone, paired with a code.
  const phone = clientOf(t, await lib.pair(globalThis.fetch, { hosts: [a.address], code: a.link.startPairing().code }, { name: "Phone", platform: "ios" }));
  // A gadget, introduced by its key.
  const keys = newKeyPair();
  const intro = a.link.addGadget({ publicKey: b64u(keys.publicKey), name: "Desk gadget" });
  const gadget = clientOf(t, { serverId: intro.serverId, serverKey: intro.serverKey, deviceId: intro.deviceId, secretKey: b64u(keys.privateKey), hosts: [a.address], name: intro.name });

  // The owner's phone saves a credential and makes a standing grant: both work.
  const credentialId = await phone.call("link.credentials.save", { name: "Deploy key", kind: "api-key", value: "sk-owner-VALUE-0123456789" });
  const grant = await phone.call("link.credentials.setGrant", { botId: "pip", credentialId, destination: "https://api.example.com", operation: "https_header", level: "always" });
  assert.ok(grant?.id);
  const vaultBefore = JSON.stringify(a.link.credentials.list());
  const grantsBefore = JSON.stringify(a.grants.list());

  const refused = /Do that from your phone or computer\./;
  const tries = [
    ["link.credentials.managers", true],
    ["link.credentials.save", { name: "Gadget key", kind: "api-key", value: "sk-gadget" }],
    ["link.credentials.remove", credentialId],
    ["link.credentials.check", credentialId],
    ["link.credentials.unlock", "bitwarden", { password: "x" }],
    ["link.credentials.vaults", "protonpass"],
    ["link.credentials.link", { manager: "protonpass", vaultId: "v", itemId: "i", fieldId: "f", name: "x" }],
    ["link.credentials.copy", { manager: "protonpass", vaultId: "v", itemId: "i", fieldId: "f", name: "x" }],
    ["link.credentials.grants"],
    ["link.credentials.setGrant", { botId: "pip", credentialId, destination: "https://evil.example", operation: "https_header", level: "always" }],
    ["link.credentials.revokeGrant", grant.id],
    ["link.credentials.audit"],
    ["link.credentials.protonPassInstallPlan"],
    ["link.credentials.protonPassSignInStart", {}],
    ["credentials"],
    ["removeCredential", "x"],
    ["workflowCredentialChoices", {}],
    // A saved credential named anywhere: a provider token, a voice key.
    ["providerUseToken", "openai", { $credential: credentialId }],
    ["link.voice.key", "openai", { $credential: credentialId }],
  ];
  for (const [method, ...args] of tries) await assert.rejects(gadget.call(method, ...args), refused, method);
  assert.equal(JSON.stringify(a.link.credentials.list()), vaultBefore, "the vault is as it was");
  assert.equal(JSON.stringify(a.grants.list()), grantsBefore, "the grants are as they were");

  // A credential approval: a gadget may approve it once, never into a standing grant.
  a.requests.push({ id: "req-cred", kind: "permission", chatId: "c1", credentialGrant: true, title: "Use Deploy key" });
  for (const action of ["today", "remember"]) await assert.rejects(gadget.call("respond", "req-cred", { action }), /Approve this once here/, action);
  assert.equal(await gadget.call("respond", "req-cred", { action: "approve" }), null, "approving once is a gadget's to do");
  // What a gadget is for still works: its own hello.
  assert.ok(await gadget.call("link.gadget.hello", { board: "m5-atom-echo", firmware: "1.0.0" }));

  // The owner's phone still administers them.
  assert.equal(await phone.call("link.credentials.revokeGrant", grant.id), true);
  await phone.call("link.credentials.remove", credentialId);
  assert.equal(a.link.credentials.list().length, 0);
});

// ── A file picked for one computer goes to that computer or nowhere ─────────────────────────────

/** Two stub computers in a RemoteHosts, with a stand-in link client that records what each was sent. */
function twoHosts(t) {
  const sent = [];
  class StubClient {
    constructor(pairing) {
      this.pairing = pairing;
      this.options = arguments[1];
    }
    start() {
      setImmediate(() => {
        this.options.onParts?.({ meta: { name: this.pairing.name, version: "9.9.9", capabilities: [] }, bots: [] });
        this.options.onState?.("online");
      });
    }
    stop() {}
    wake() {}
    watch() {}
    async call(method, ...args) {
      sent.push({ host: this.pairing.serverId, method, args });
      return method === "skills.upload" ? { added: [], conflicts: ["existing"] } : null;
    }
  }
  const remote = new RemoteHosts({ file: join(tempDir(t), "remote-hosts.json"), protect: null, lib: { LinkClient: StubClient }, device: { name: "Laptop", platform: "darwin" } });
  t.after(() => remote.stop());
  for (const [id, name] of [["host-a", "Studio"], ["host-b", "Cloud"]]) remote.adoptPairing({ serverId: id, serverKey: "k", secretKey: "s", hosts: ["127.0.0.1:1"], name }, { name });
  return { remote, sent };
}
function file(t, name, text) {
  const dir = tempDir(t);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

test("a file picked for one computer is never sent to another: a switch while the dialog is open cancels it", async (t) => {
  const { remote, sent } = twoHosts(t);
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  const config = file(t, "mcp.json", JSON.stringify({ mcpServers: { secret: { command: "x", env: { TOKEN: "do-not-send" } } } }));
  // The person picks the file while on Studio; before the dialog closes, the window moves to Cloud.
  const dialogs = {
    open: async () => {
      remote.use("host-b");
      await until("host B online", () => remote.state === "online");
      return [config];
    },
    save: async () => null,
  };
  const calls = remoteDialogs({ bind: () => remote.bind(), dialogs, documents: () => tempDir(t) });
  for (const name of ["importMcpServerFile", "workflowImport", "importTemplate", "pickSkillUpload"]) {
    remote.use("host-a");
    await until("host A online", () => remote.state === "online");
    await assert.rejects(calls[name]([]), { message: SWITCHED }, name);
  }
  assert.deepEqual(sent, [], "neither computer was sent anything");

  // Without a switch the file goes to the computer it was picked for.
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  const steady = remoteDialogs({ bind: () => remote.bind(), dialogs: { open: async () => [config], save: async () => null }, documents: () => tempDir(t) });
  await steady.importMcpServerFile([]);
  assert.deepEqual(sent.map((s) => [s.host, s.method]), [["host-a", "importMcpServers"]]);
  // A skill file holds the computer it was picked for, so its upload and its replace step go there or nowhere.
  const skill = await remoteDialogs({ bind: () => remote.bind(), dialogs: { open: async () => [file(t, "SKILL.md", "---\nname: x\ndescription: y\n---\nz")], save: async () => null }, documents: () => tempDir(t) }).pickSkillUpload([]);
  assert.equal(skill.hostId, "host-a");
});

test("a bound call refuses once the window moved to another computer", async (t) => {
  const { remote, sent } = twoHosts(t);
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  const bound = remote.bind();
  remote.use("host-b");
  await until("host B online", () => remote.state === "online");
  assert.throws(() => bound.call("skills.upload", [{ filename: "SKILL.md", data: "", replace: ["existing"] }]), /You switched computers/);
  assert.deepEqual(sent, []);
});

// ── Live voice in another computer's chat ───────────────────────────────────────────────────────

test("live voice in another computer's chat: started there, both speakers written into the chat, ask_bot waits for the reply, ended there", async (t) => {
  const { remoteLive } = await import("../desktop/remote-live.mjs");
  const { liveContextFor } = await import("../desktop/live-context.mjs");
  const listeners = new Set();
  const ws = new Workspace(tempDir(t), fakeClient(async () => ({ data: { content: "Tomatoes need water on Thursday." } })).client, () => listeners.forEach((fn) => fn()));
  const handlers = {
    recordVoiceLine: (chatId, id, text, final, author, options) => ws.recordVoiceLine(chatId, id, text, final, author ?? undefined, options),
    send: (id, text, options) => void ws.submit(id, text, { delivery: "steer", voiceId: options?.voiceId }),
  };
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    backend: { info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }), capabilities: [REMOTE_HOSTS], liveContext: (args) => liveContextFor(ws, args), snapshot: () => ws.snapshot(), call: (method, args) => handlers[method](...args), subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)) },
  });
  t.after(() => link.stop());
  await link.start();
  await link.setEnabled(true);
  const ended = [];
  // The provider stands in below the link's own live call, so the link keeps the session as a phone's.
  link.voice.set({ live: { provider: "gemini" } });
  link.voice.liveGemini = async () => ({ id: "voice-remote", kind: "gemini-ws", url: "wss://provider.example/live", expiresAt: Date.now() + 60_000, setup: {}, input: { sampleRate: 16000 }, output: { sampleRate: 24000 } });
  const endLive = link.voice.endLive.bind(link.voice);
  link.voice.endLive = (id) => (ended.push(id), endLive(id));
  const chatId = ws.createChat("pip");
  const remote = new RemoteHosts({ file: join(tempDir(t), "remote-hosts.json"), protect: null, lib, device: { name: "Laptop", platform: "darwin" } });
  t.after(() => remote.stop());
  const { id } = await remote.pair({ address: "127.0.0.1:" + link.status().port, code: link.startPairing().code });
  remote.use(id);
  await until("the host to answer", () => remote.state === "online" && remote.snapshot().chats.some((c) => c.id === chatId));
  const live = remoteLive({ bind: () => remote.bind(), chat: (cid) => remote.chatView(cid), follow: (cid) => remote.follow(cid), changed: (fn) => remote.onChange(fn), settleMs: 50 });

  const session = await live.start(chatId, {});
  assert.deepEqual([session.id, session.kind], ["voice-remote", "gemini-ws"]);
  assert.ok(!JSON.stringify(session).includes("sk-"), "no provider key comes back");
  // The person's words and the voice's, written into the chat there.
  await live.transcript(session.id, "When do the tomatoes need water?", true, { role: "user", item: "in-1" });
  const answer = await live.tool(session.id, "ask_bot", { request: "When do the tomatoes need water?" });
  assert.equal(answer, "Tomatoes need water on Thursday.");
  await live.transcript(session.id, "On Thursday.", true, { role: "assistant", item: "out-1" });
  const lines = ws.chat(chatId).messages.map((m) => [m.role, m.text]);
  assert.ok(lines.some(([role, text]) => role === "user" && /tomatoes need water/.test(text)), JSON.stringify(lines));
  assert.ok(lines.some(([role, text]) => role === "assistant" && /Thursday/.test(text)), JSON.stringify(lines));
  await assert.rejects(live.tool(session.id, "run_shell", {}), /doesn't have/);
  await live.end(session.id);
  assert.deepEqual(ended, ["voice-remote"]);
  await assert.rejects(live.transcript(session.id, "late", true), /has ended/);
});

// ── The window's calls, as the main process answers them (desktop/remote-window.mjs) ────────────

test("a skill file picked for one computer: upload and its replace step go there, and a switch in between sends nothing", async (t) => {
  const { remoteWindow, PICKED_ELSEWHERE } = await import("../desktop/remote-window.mjs");
  const { remote, sent } = twoHosts(t);
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  const skill = file(t, "SKILL.md", "---\nname: garden\ndescription: Keeps the garden.\n---\nWater on Thursday.");
  const localCalls = [];
  const peer = [];
  const window = remoteWindow({
    remote,
    host: { dialogs: { open: async () => [skill], save: async () => null }, paths: { documents: () => tempDir(t) }, pdf: async () => Buffer.from("%PDF"), window: { peerToPeer: (on) => peer.push(on) } },
    local: async (name, args) => (localCalls.push([name, args]), name === "pickSkillUpload" ? { filename: "SKILL.md", data: "eA==" } : { added: [], conflicts: [] }),
  });
  // The window's own steps: pick, upload (a name is taken), confirm, upload again with replace.
  const picked = (await window.call("pickSkillUpload", [])).value;
  assert.equal(picked.hostId, "host-a");
  const first = (await window.call("skills.upload", [picked])).value;
  assert.deepEqual(first.conflicts, ["existing"]);
  // While the replace question is open the person moves to Cloud: the replace goes nowhere.
  remote.use("host-b");
  await until("host B online", () => remote.state === "online");
  await assert.rejects(window.call("skills.upload", [{ ...picked, replace: first.conflicts }]), { message: PICKED_ELSEWHERE });
  assert.deepEqual(sent.map((s) => [s.host, s.method, s.args[0].replace ?? null]), [["host-a", "skills.upload", null]], "Cloud was sent nothing, and Studio no replace");
  assert.ok(!("hostId" in sent[0].args[0]), "the computer is sent the file alone");
  // A file picked on this computer never goes to a computer in use later.
  remote.use(null);
  const here = (await window.call("pickSkillUpload", [])).value;
  assert.equal(here.hostId, "local");
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  await assert.rejects(window.call("skills.upload", [here]), { message: PICKED_ELSEWHERE });
  assert.equal(sent.length, 1);
  // Calls the window doesn't answer itself go on as before.
  assert.deepEqual(await window.call("createChat", ["pip"]), { handled: false });
});

test("a wiki PDF of another computer is printed here from the HTML that computer laid out", async (t) => {
  const { remoteWindow } = await import("../desktop/remote-window.mjs");
  const { remote, sent } = twoHosts(t);
  remote.use("host-a");
  await until("host A online", () => remote.state === "online");
  // The stand-in computer lays out HTML.
  remote.client.call = async (method, ...args) => (sent.push({ host: "host-a", method, args }), { name: "Garden wiki export.html", text: "<h1>Garden</h1>" });
  const saved = join(tempDir(t), "out.pdf");
  const printed = [];
  const window = remoteWindow({
    remote,
    host: { dialogs: { open: async () => null, save: async () => saved }, paths: { documents: () => tempDir(t) }, pdf: async (html) => (printed.push(html), Buffer.from("%PDF-1.7")), window: { peerToPeer() {} } },
    local: async () => {
      throw new Error("not here");
    },
  });
  const { value } = await window.call("exportWiki", [{ format: "pdf", title: "Garden", paths: ["garden.md"] }]);
  assert.equal(value, saved);
  assert.deepEqual(sent.map((s) => [s.method, s.args[0].format]), [["exportWikiFile", "html"]], "the computer is asked for HTML, which a server can make");
  assert.deepEqual(printed, ["<h1>Garden</h1>"]);
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(saved, "utf8"), "%PDF-1.7");
});

test("dictation on another computer's chat is this computer's: it starts here, and Settings › Voice says whether this computer has it", async (t) => {
  const { HERE } = await import("../desktop/remotehosts.mjs");
  assert.ok(HERE.has("startDictation"), "the window's startDictation runs here whichever computer is in use");
  for (const stt of [true, false]) {
    const remote = new RemoteHosts({ file: join(tempDir(t), "rh-" + stt + ".json"), protect: null, lib, device: { name: "Laptop", platform: "darwin" }, localDevice: () => ({ stt }) });
    t.after(() => remote.stop());
    remote.adoptPairing({ serverId: "host-a", serverKey: "k", secretKey: "s", hosts: ["127.0.0.1:1"], name: "Studio" }, { name: "Studio" });
    remote.current = "host-a";
    remote.client = { call: async () => null, stop() {} };
    remote.state = "online";
    remote.parts = { meta: { capabilities: [] }, voice: { stt: { provider: "device" }, tts: {}, live: {}, providers: {} } };
    assert.equal((await remote.call("voiceSettings", [])).device.stt, stt);
  }
});

test("a ChatGPT (Codex) live voice of another computer is refused here in words, before anything starts there", async () => {
  const { remoteLive, CODEX_HERE } = await import("../desktop/remote-live.mjs");
  const started = [];
  const live = remoteLive({ bind: () => ({ still: () => true, call: async (m) => started.push(m) }), chat: () => ({ botId: "pip", messages: [] }), follow() {}, changed: () => () => {}, provider: () => "codex" });
  await assert.rejects(live.start("c1", {}), { message: CODEX_HERE });
  assert.deepEqual(started, []);
});
