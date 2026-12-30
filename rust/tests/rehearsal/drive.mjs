// The rehearsal itself, run inside the sealed place (sandbox.mjs): a copy's host, a second small
// computer that shows it in one view with its own window, stand-ins for the outside world, an hour
// of a normal day, and a probe that waits for the lock the whole time.
//
//   node drive.mjs <settings.json>    (rehearse.mjs writes it, and names the host in BOTKINS_TEST_HOST)
import { execFile, spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { LinkClient, pair, parsePairingUrl } from "../../../desktop/desktop/remote/link-client.mjs";
import { ShellState } from "../../../desktop/desktop/shell/state.mjs";
import { STAND_IN, writeConfig } from "./copy.mjs";
import { probe } from "./probe.mjs";
import { desk, Peer, startShell } from "../shell/shell.mjs";
import { interfaces, outsidePeers, refusedPackets } from "./sandbox.mjs";
import { certificates, MODEL, startModel, startProxy, startVoice, VOICE_HOST } from "./standins.mjs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
// It starts hosts on the copy, so it runs inside the sealed place only.
if (readFileSync("/proc/1/comm", "utf8").trim() !== "bwrap" || interfaces().some((name) => name !== "lo")) throw new Error("drive.mjs runs inside rehearse.mjs's sealed place only.");

const exec = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const PORT = 47999;
const OFFER = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=rehearsal offer\r\nt=0 0\r\n";
const KEYS = { first: "sk-rehearsal-first-000000000000000000000000", second: "sk-rehearsal-second-00000000000000000000000" };

const logs = { first: [], second: [] };
const errorsInLog = { first: 0, second: 0 };
const answers = [];
const checks = [];
const notes = {};
const peers = new Set();
const say = (line) => console.log("[rehearsal] " + line);
/** A refusal's words without ids or quoted names: nothing of the copy goes into the report. */
const clean = (error) =>
  String(error?.message ?? error)
    .split("\n")[0]
    .replace(/(^|[\s(:])["'“‘][^"”]*?["'”’](?=$|[\s).,:;!?])/g, "$1…")
    .replace(/\b[\w~-]*\d[\w~-]{7,}\b/g, "…")
    .slice(0, 160);

/** Makes a call of the load and keeps how long it took, or that it failed. */
async function timed(what, work, limit = 120000) {
  const [start, from] = [Date.now(), performance.now()];
  let timer;
  try {
    const value = await Promise.race([work(), new Promise((_, fail) => (timer = setTimeout(() => fail(new Error("No answer within " + limit / 1000 + " s")), limit)))]);
    answers.push({ what, start, ms: performance.now() - from });
    return value ?? true;
  } catch (error) {
    answers.push({ what, start, ms: performance.now() - from, error: clean(error) });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function until(probeFor, what, limit = 120000, every = 50) {
  for (const end = Date.now() + limit; ; await sleep(every)) {
    const found = await probeFor();
    if (found) return found;
    if (Date.now() > end) throw new Error("Timed out: " + what);
  }
}

function keepLog(name, stream) {
  let rest = "";
  stream.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      if (/\[slow\]|\[stall\]/.test(line)) logs[name].push(line.replace(/; turns:.*/, "").slice(0, 400));
      else if (/ error | ERROR /.test(line)) errorsInLog[name]++;
    }
  });
}

/** The host's local socket, as the `botkins` command uses it. */
async function socketOf(root) {
  const socket = connect(join(root, "run/hub.sock"));
  await new Promise((done, fail) => (socket.once("connect", done), socket.once("error", fail)));
  const peer = new Peer(socket);
  await peer.request("hello", { role: "cli", pid: process.pid, version: "0.0.1", boot: readFileSync(join(root, "run/boot"), "utf8").trim() });
  return { call: (method, ...args) => peer.request("ctl.call", { method, args }), status: () => peer.request("ctl.status", {}), close: () => socket.destroy() };
}

const voice = startVoice();
const tls = certificates(cfg.work, VOICE_HOST);
const proxy = await startProxy({ host: VOICE_HOST, server: voice.server, key: tls.key, cert: tls.cert });
let botIds = ["self"];
const model = await startModel({ bots: () => botIds });
const packetsBefore = refusedPackets();
const watching = setInterval(() => outsidePeers().forEach((peer) => peers.add(peer)), 1000);

const [A, B, home] = [cfg.copy, join(cfg.work, "second"), join(cfg.work, "home")];
for (const dir of [B, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeConfig(A);
const settings = JSON.parse(readFileSync(join(A, "config.json"), "utf8"));
writeFileSync(join(A, "config.json"), JSON.stringify({ ...settings, link: { ...settings.link, port: PORT }, secrets: { source: "file" }, providers: { only: [STAND_IN.provider] } }), { mode: 0o600 });

const env = {
  ...process.env,
  ...proxy.env,
  NODE_EXTRA_CA_CERTS: tls.authority,
  HOME: home,
  BOTKINS_FOLDERS_HOME: home,
  BOTKINS_KEY_SOURCE: "file",
  BOTKINS_LINK_BIND: "127.0.0.1",
  BOTKINS_LOG: "warn",
  BOTKINS_TELEMETRY: "0",
  DO_NOT_TRACK: "1",
  BOTKINS_DESKTOP: "none",
  BOTKINS_HOST_WATCHDOG: "0",
};

// A host that has been up for a while has its database in memory: read it once, so that the disk
// of this computer isn't what is measured.
for await (const chunk of createReadStream(join(A, "data/workspace.db"), { highWaterMark: 1 << 20 })) void chunk;

say("starting the copy's host");
const hostStarted = Date.now();
const first = spawn(cfg.host, ["--root", A, "serve", "--live", "--socket", join(A, "run/botkins.sock")], { env, stdio: ["ignore", "pipe", "pipe"] });
keepLog("first", first.stdout);
keepLog("first", first.stderr);
let ended;
first.once("exit", (code, signal) => (ended = signal ?? code));
let hub;
await until(async () => {
  if (ended !== undefined) throw new Error("The host under test ended at start (" + ended + ").");
  try {
    hub ??= await socketOf(A);
    return await hub.status();
  } catch {
    hub = undefined;
  }
}, "the host to answer", 300000, 100);
answers.push({ what: "host: first answer after start", start: hostStarted, ms: Date.now() - hostStarted });
const version = (await hub.status()).version;
const probes = { first: probe(A) };

await hub.call("setPhoneLink", true);
await until(async () => (await hub.call("phoneLink")).listening, "phone access");
const provider = { baseUrl: model.url, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high"] }] };
await hub.call("providerConfigure", STAND_IN.provider, provider);
await hub.call("setModel", "global", null, STAND_IN);
await hub.call("setVoice", { live: { provider: "openai" } });
await hub.call("setVoiceKey", "openai", KEYS.first);

// ── the phone ──────────────────────────────────────────────────────────────────────────────────
/** Pairs a device, opens the app on it and keeps how long its first screen took. */
async function openApp(name, what) {
  const { pairing } = await hub.call("startPhonePairing");
  const keys = await pair(fetch, parsePairingUrl(pairing.url.replace("&h=&", "&h=127.0.0.1:" + PORT + "&")), { name, platform: "ios" });
  const held = {};
  const client = new LinkClient(keys, { fetch, onParts: (next) => Object.assign(held, next), onState() {} });
  await timed(what, async () => {
    client.start();
    await until(() => held.meta && held.bots && held.chats && held.runs, "the app's first screen", 240000);
  }, 240000);
  return [client, held];
}
const [phone, parts] = await openApp("Rehearsal phone", "phone: app opened after start");
if (!parts.chats) throw new Error("The phone got nothing from the host under test.");
const watched = [];
const look = (chat) => {
  if (!watched.includes(chat)) watched.push(chat);
  while (watched.length > 3) watched.shift();
  phone.watch([...watched]);
};

botIds = parts.bots.filter((bot) => !bot.hidden).map((bot) => bot.id);
const chats = parts.chats.slice();
const byTime = chats.filter((chat) => !chat.archived).sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
/** Each bot's main chat, and the chats that were used last: where a person writes. */
const talk = [...new Set([...chats.filter((chat) => chat.main).map((chat) => chat.id), ...byTime.filter((chat) => !chat.workflowId).slice(0, 30).map((chat) => chat.id)])];
const database = new DatabaseSync(join(A, "data/workspace.db"), { readOnly: true });
const biggest = database.prepare("SELECT chat_id id FROM messages GROUP BY chat_id ORDER BY count(*) DESC LIMIT 8").all().map((row) => row.id);
database.close();

// ── the other computer, with its window ────────────────────────────────────────────────────────
say("starting the second computer");
const sides = desk();
sides.attach.window = { open: true, visible: true, focused: true };
const state = new ShellState();
const inner = sides.request;
sides.request = async (method, params) => (method === "shell.state" ? (state.apply(params), true) : inner(method, params));
const shell = await startShell({ root: B, args: ["--trial", "--link-port", "0"], env, sides });
keepLog("second", shell.child.stderr);
const { peer } = await shell.attach();
const win = (name, ...args) => shell.call(peer, name, ...args);
probes.second = probe(B);
await win("providerConfigure", STAND_IN.provider, provider);
await win("setPreferences", { aiSharing: "allow", onboarded: true });
await win("setVoice", { live: { provider: "openai" } });
await win("setVoiceKey", "openai", KEYS.second);
let host;
const there = () => (state.state?.chats ?? []).filter((chat) => chat.id.startsWith("rh~"));
await timed("window: other computer's chats appear after pairing", async () => {
  host = await win("pairRemoteHost", { address: "127.0.0.1:" + PORT, code: (await hub.call("startPhonePairing")).pairing.code });
  await win("setUnifiedHosts", true);
  await until(() => there().length, "the other computer's chats", 280000);
}, 300000);

// ── the load ───────────────────────────────────────────────────────────────────────────────────
let n = 0;
const next = (list) => list[n++ % list.length];
const runsOf = (chat) => (parts.runs ?? []).filter((run) => run.chatId === chat);
const TOOLS = ["", "shell,read", "memory_search,search", "shell,wiki,note", "plan,shell,shell,read,card", "tasks,search,shell"];
const busy = new Set();

/** Writes to a chat from the phone and waits for the reply to end. */
async function send(chat, plan, what = "") {
  if (busy.has(chat)) chat = talk.find((id) => !busy.has(id)) ?? chat;
  busy.add(chat);
  try {
    look(chat);
    const before = new Set(runsOf(chat).map((run) => run.id));
    const started = Date.now();
    if (!(await timed("phone: send a message", () => phone.call("send", chat, "What changed since yesterday? Answer in a few lines. [[rh:" + plan + "]]")))) return;
    const fresh = () => runsOf(chat).find((run) => !before.has(run.id) && (run.time ?? 0) >= started - 5000);
    if (!(await timed("phone: a reply begins" + what, () => until(fresh, "the reply to begin", 180000), 180000))) return;
    await timed("a reply finishes" + what, async () => {
      const run = await until(() => {
        const run = fresh();
        return run && run.status !== "Working" && run;
      }, "the reply to end", 600000, 100);
      if (run.status === "Failed") throw new Error("The turn failed: " + clean(run.detail ?? ""));
    }, 600000);
  } finally {
    busy.delete(chat);
  }
}

const taskDone = async (id, what) =>
  timed(what + ": ran to its end", () => until(() => parts.tasks?.find((task) => task.id === id && ["review", "done"].includes(task.status)), "the task to end", 600000, 250), 600000);

async function ownerTask() {
  const bot = next(botIds);
  const id = await timed("phone: hand a task to a bot", () => phone.call("saveTask", { title: "Rehearsal task " + ++n, body: "Look at the last release and say what changed. [[rh:shell,note]]", botId: bot, status: "ready", review: "auto" }));
  if (typeof id === "string") await taskDone(id, "a task you handed over");
}

async function botTask() {
  const before = new Set((parts.tasks ?? []).map((task) => task.id));
  const sent = send(next(talk), "tasks,handover", " (it hands a task over)");
  await timed("a task a bot handed over: ran to its end", () => until(() => (parts.tasks ?? []).find((task) => !before.has(task.id) && /^Rehearsal handover/.test(task.title) && ["review", "done"].includes(task.status)), "the handed task to end", 600000, 250), 600000);
  await sent;
}

/** The Storage page counts the whole database while bots search it and a phone goes on writing. */
async function storageWhileBotsSearch() {
  const searching = [0, 1, 2].map(() => send(next(talk), "search,search"));
  await sleep(1500);
  await Promise.all([timed("you: open the Storage page", () => hub.call("workspaceStats")), smallChanges(), openOld(), ...searching]);
}

async function memoryByYou() {
  const bot = next(botIds);
  const text = await timed("you: read a bot's memory", () => hub.call("botMemory", bot));
  if (typeof text === "string") await timed("you: save a bot's memory", () => hub.call("setBotMemory", bot, text.replace(/\n*- Rehearsal line \d+\.\n?/g, "\n") + "\n- Rehearsal line " + ++n + ".\n"));
}

let shared = false;
async function changeBot() {
  const wanted = next(botIds);
  const bot = parts.bots.find((one) => one.id === wanted);
  await timed("phone: change a bot", () => phone.call("updateBot", bot.id, { instructions: (bot.instructions ?? "").replace(/\s+$/, "") + (++n % 2 ? "\n" : "") }));
}
async function changeSharing() {
  const bot = next(botIds);
  shared = !shared;
  await timed("you: change what a bot shares of its memory", () => hub.call("setBotContinuityShare", bot, shared ? "off" : "on"));
}

let searched = 0;
async function search() {
  const word = next(["release", "memory", "error", "routine", "phone"]);
  const which = searched++ % 4;
  if (which === 0 && cfg.cli)
    await timed("search: every chat (botkins chats search)", () => exec(cfg.cli, ["chats", "search", word, "--json"], { env: { ...env, BOTKINS_DATA_DIR: A, BOTKINS_SOCKET: join(A, "run/botkins.sock") }, maxBuffer: 1 << 26 }));
  else if (which === 1) await timed("search: a bot's memory", () => hub.call("botMemorySearch", next(botIds), { query: word }));
  else if (which === 2) await timed("phone: search the wiki", () => phone.call("searchWiki", word));
  else await timed("search: people", () => hub.call("peopleSearch", { query: word }));
}

let opened = 0;
async function openOld() {
  const chat = opened++ % 3 === 0 ? biggest[opened % biggest.length] : chats[(opened * 397) % chats.length].id;
  look(chat);
  const page = await timed("phone: open an old chat", () => phone.call("link.messages", chat, 1e9, 60));
  if (page?.from > 0) await timed("phone: earlier messages of it", () => phone.call("link.messages", chat, page.from, 60));
}

let windowed = 0;
const remoteOf = (id) => there().find((chat) => chat.id.endsWith("~" + id))?.id;
const remoteChat = (id) => state.state.chats.find((chat) => chat.id === id);
async function windowOpensOld() {
  const all = there();
  const id = windowed++ % 2 === 0 ? (remoteOf(biggest[windowed % biggest.length]) ?? all[0]?.id) : all[(windowed * 211) % all.length]?.id;
  const done = await timed("window: open an old chat on the other computer", async () => {
    await win("viewing", id);
    await until(() => remoteChat(id)?.messages?.length || remoteChat(id)?.count === 0, "its messages", 120000);
  });
  if (done) notes.openedThere = (notes.openedThere ?? 0) + 1;
}

async function windowSends() {
  const id = remoteOf(next(talk.filter((chat) => !busy.has(chat))));
  if (!id) return void answers.push({ what: "window: send to a bot on the other computer", start: Date.now(), ms: 0, error: "Its chat isn't in the view" });
  await win("viewing", id);
  await until(() => remoteChat(id)?.messages?.length || remoteChat(id)?.count === 0, "its messages", 60000).catch(() => {});
  const started = Date.now();
  const replied = () => remoteChat(id)?.messages?.some((message) => message.role === "assistant" && message.time >= started - 5000 && message.text);
  if (!(await timed("window: send to a bot on the other computer", () => win("send", id, "A short question from the other computer. [[rh:]]")))) return;
  const done = await timed("window: its reply shows", () => until(replied, "the reply in the window", 180000), 180000);
  if (done) notes.answeredThere = (notes.answeredThere ?? 0) + 1;
}

/** The dock's call: the steps the window takes, with the offer a browser would make. */
async function call() {
  const bot = next(botIds);
  const main = chats.find((chat) => chat.main && chat.botId === bot)?.id ?? talk[0];
  const chat = remoteOf(main);
  const asked = voice.asked.length;
  const done = await timed("window: voice call to a bot on the other computer", async () => {
    if (!chat) throw new Error("Its chat isn't in the view");
    const voiceSettings = await win("voiceSettings", { hostId: host.id });
    if (!voiceSettings?.providers?.openai?.hasKey) throw new Error("No live voice to call with");
    const begun = await win("beginLiveVoice", chat, { provider: "openai", selection: state.state.remote?.selection });
    const session = await win("startLiveVoice", chat, { sdp: OFFER, handle: begun.handle });
    if (!session?.id) throw new Error("The call did not start");
    await win("liveVoiceTool", session.id, "ask_bot", { request: "What is on my plate today?" });
    await win("endLiveVoice", session.id);
    // The call runs on the computer that has the bot, with that computer's key.
    if (!voice.asked.slice(asked).some((one) => one.key === KEYS.first)) throw new Error("The call did not run on the computer that has the bot");
  }, 180000);
  if (done) notes.calls = (notes.calls ?? 0) + 1;
}

async function smallChanges() {
  const chat = byTime[(n++ * 7) % Math.min(60, byTime.length)].id;
  await timed("phone: mark a chat read", () => phone.call("markChatsRead", [chat]));
}

const REMEMBER = "From now on, remember that the release notes are read on Fridays and that I prefer short answers with the result first.";
/**
 * [what, seconds to the first time, seconds between, work]. All have happened once after 3 minutes.
 * About 170 turns an hour: a busy day of a workspace whose routines do most of its turns.
 */
const day = [
  ["message", 4, 45, () => send(next(talk), next(TOOLS))],
  ["storage page", 35, 300, storageWhileBotsSearch],
  ["several at once", 110, 360, () => Promise.all([0, 1, 2, 3, 4].map(() => send(next(talk), next(TOOLS.slice(1)))))],
  ["memory save by a bot", 16, 240, () => send(next(talk), "memory_save,memory_search")],
  ["something to remember", 25, 1200, () => send(talk[0], "")],
  ["your task", 50, 420, ownerTask],
  ["a bot's handover", 70, 420, botTask],
  ["your memory edit", 90, 420, memoryByYou],
  ["a bot changed", 80, 480, changeBot],
  ["memory sharing changed", 105, 600, changeSharing],
  ["search", 20, 60, search],
  ["old chat", 12, 90, openOld],
  ["app opened", 130, 600, async () => (await openApp("Rehearsal tablet", "tablet: app opened while the host is busy"))[0].stop()],
  ["window old chat", 30, 180, windowOpensOld],
  ["window send", 55, 240, windowSends],
  ["call", 65, 300, call],
  ["small change", 10, 45, smallChanges],
];
// What the person says to be remembered, so that upkeep has something to keep once the chat is quiet.
await hub.call("send", talk.at(-1), REMEMBER + " [[rh:]]").catch(() => {});

const loadStarted = Date.now();
say("load for " + cfg.minutes + " min");
const running = new Map();
const due = day.map(([, at]) => at * 1000);
const end = loadStarted + cfg.minutes * 60000;
let atOnce = 0;
let told = 0;
while (Date.now() < end && ended === undefined) {
  const at = Date.now() - loadStarted;
  day.forEach(([name, , every, work], index) => {
    if (at < due[index]) return;
    due[index] += every * 1000;
    // One that is still under way isn't started again: a host that hangs must not get a pile.
    if (running.has(name)) return;
    running.set(name, Promise.resolve().then(work).catch((error) => answers.push({ what: name, start: Date.now(), ms: 0, error: clean(error) })).finally(() => running.delete(name)));
  });
  atOnce = Math.max(atOnce, (parts.runs ?? []).filter((run) => run.status === "Working").length);
  if (at > told + 300000) {
    told += 300000;
    say("minute " + Math.round(at / 60000) + ": " + answers.length + " answers, " + answers.filter((answer) => answer.error).length + " failed, " + logs.first.length + " slow lines");
  }
  await sleep(250);
}
say("load over, waiting for what is under way");
await Promise.race([Promise.all(running.values()), sleep(600000)]);
await until(async () => !(await hub.status()).working, "the last turns", 180000, 500).catch(() => {});

// ── what was found ─────────────────────────────────────────────────────────────────────────────
const samples = { first: await probes.first.stop(), second: await probes.second.stop() };
const starved = { first: probes.first.starved, second: probes.second.starved };
/** The saved facts, as they are in the copy's memory on disk. */
const found = readdirSync(join(A, "data/memory"), { recursive: true, withFileTypes: true })
  .filter((file) => file.isFile())
  .reduce((sum, file) => sum + (readFileSync(join(file.parentPath, file.name), "utf8").match(/Rehearsal fact \d+/g)?.length ?? 0), 0);
const saves = model.seen.tools.botkins_memory_save ?? 0;
checks.push(
  { name: "The host under test ran to the end", ok: ended === undefined },
  { name: "Several bots answered at once", ok: atOnce >= 3, said: "up to " + atOnce },
  { name: "Bots saved to memory", ok: saves > 0 && found > 0, said: saves + " saves, found " + found + " times in the copy's memory files" },
  { name: "An old chat on the other computer opened", ok: (notes.openedThere ?? 0) > 0, said: (notes.openedThere ?? 0) + " times" },
  { name: "A message to a bot on the other computer was answered", ok: (notes.answeredThere ?? 0) > 0, said: (notes.answeredThere ?? 0) + " times" },
  { name: "A voice call reached a bot on the other computer", ok: (notes.calls ?? 0) > 0, said: (notes.calls ?? 0) + " calls, " + answers.filter((answer) => answer.what.startsWith("window: voice call") && answer.error).length + " failed" },
  { name: "The model was the stand-in", ok: model.seen.requests > 0, said: model.seen.requests + " requests" },
);

hub.close();
shell.child.kill("SIGTERM");
first.kill("SIGTERM");
await until(() => ended !== undefined, "the host to stop", 30000).catch(() => first.kill("SIGKILL"));
await sleep(1000);
clearInterval(watching);

const after = new DatabaseSync(join(A, "data/workspace.db"), { readOnly: true });
const count = (sql, ...args) => after.prepare(sql).get(...args).n;
// Upkeep's own runs carry a scheduleId too: they are not routines. They use the stand-in.
const routineRuns = count("SELECT count(*) n FROM runs WHERE created_at >= ? AND (json_extract(data, '$.scheduleId') IS NOT NULL AND json_extract(data, '$.upkeep') IS NULL OR coalesce(json_extract(data, '$.workflowRunId'), json_extract(data, '$.panelId'), json_extract(data, '$.proactive')) IS NOT NULL)", hostStarted);
const routinesOn = count("SELECT count(*) n FROM routines WHERE enabled != 0") + count("SELECT count(*) n FROM workflows WHERE enabled != 0");
after.close();
const links = interfaces();
const sealed = [
  { name: "No routine, workflow, panel refresh or proactive check ran", ok: routineRuns === 0 && routinesOn === 0, said: routineRuns + " runs, " + routinesOn + " switched on at the end" },
  { name: "The copy's network had no way off this computer", ok: links.length === 1 && links[0] === "lo", said: "interfaces: " + links.join(", ") },
  { name: "No connection went to another computer", ok: !peers.size, said: peers.size ? [...peers].join(", ") : "every open connection was the test's own, on 127.0.0.1" },
  {
    name: "What the copy tried to reach anyway was refused",
    ok: true,
    said: (Object.entries(proxy.tried).map(([name, times]) => name + " ×" + times).join(", ") || "nothing asked the proxy") + "; " + (refusedPackets() - packetsBefore) + " packets had no route",
  },
];

writeFileSync(
  cfg.out,
  JSON.stringify({
    version,
    loadStarted,
    hosts: ["first", "second"].map((name) => ({ name: name === "first" ? "copied" : "second", log: logs[name], samples: samples[name], starved: starved[name], probeFailed: probes[name].failed(), errors: errorsInLog[name] })),
    answers,
    checks,
    sealed,
    requests: model.seen.requests,
  }),
  { mode: 0o600 },
);
say("done");
await Promise.all([model.close(), proxy.close()]);
// The sealed place ends with this process, and so do the hosts' own processes and their tools.
process.exit(0);
