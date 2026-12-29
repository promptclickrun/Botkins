// Two hosts, one phone: the JavaScript host and the Rust host are started on folders of their own,
// the phone's own client is paired with each, and the same steps are made on both. What they
// answer, and the parts a phone would hold afterwards, are compared.
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { LinkClient, pair, parsePairingUrl } from "../../../desktop/desktop/remote/link-client.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rust = resolve(here, "../..");
const exec = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The Rust host as a Windows program under Wine: BOTKINS_TEST_WINE names Wine's loader, BOTKINS_TEST_HOST the .exe and
 * BOTKINS_TEST_WINE_ENGINE the Windows engine, if turns are to run. Wine's own settings (WINEPREFIX and the rest) are
 * taken from this process's environment. Nothing is copied or built.
 */
const WINE = process.env.BOTKINS_TEST_WINE;
// Under Wine an x64 program is translated as it runs: the engine alone takes ten seconds to start.
export const SLOW = WINE ? 6 : 1;
/** A file of this computer as a program under Wine names it. */
export const winpath = (path) => "Z:" + path.replaceAll("/", "\\");

/**
 * Paths under a test's folder, and under what else is named, are turned at every border of a host under Wine (a phone's
 * calls and what it is sent, what the model is asked and says), so that a scenario and its comparison see one spelling
 * of each.
 */
export function borderOf(...folders) {
  const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const any = (one) => "(?:" + folders.map(one).join("|") + ")";
  const toThere = new RegExp(any(literal) + "(?:/[\\w.@~+-]+)*", "g");
  const toHere = new RegExp(any((folder) => winpath(folder).split("\\").map(literal).join("[\\\\/]+")) + "(?:[\\\\/]+[\\w.@~+-]+)*", "gi");
  const deep = (turn) => function walk(value) {
    if (typeof value === "string") return turn(value);
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [turn(key), walk(inner)]));
  };
  return {
    there: deep((text) => text.replace(toThere, (found) => winpath(found))),
    here: deep((text) => text.replace(toHere, (found) => found.replace(/\\+/g, "/").slice(2))),
  };
}

export function buildRust() {
  const built = spawnSync("cargo", ["build", "--quiet", "-p", "bk-host"], { cwd: rust, stdio: "inherit" });
  if (built.status !== 0) process.exit(1);
}
const target = process.env.CARGO_TARGET_DIR || join(rust, "target");

/**
 * The harness's engine, as both hosts would download it: one copy, so that a test never does. Say
 * where another one is with BOTKINS_TEST_ENGINE.
 */
export const ENGINE = process.env.BOTKINS_TEST_ENGINE || join(homedir(), "Library/Caches/botkins-rs-dev/engine-2.3.2/opencode");
export function withEngine(root, engine = ENGINE, name = "opencode") {
  const folder = join(root, "data/botkins-harness/default/bin/2.3.2");
  if (!engine || !existsSync(engine) || existsSync(join(folder, name))) return;
  mkdirSync(folder, { recursive: true });
  symlinkSync(engine, join(folder, name));
}

/**
 * Nothing leaves this computer: every address but its own goes to a proxy here that refuses it
 * (price tables, model lists and the like). Both hosts are told to use it.
 */
// A host can be torn down while its offline proxy is refusing a CONNECT,
// or while the tied lifetime pipe is still open. These two sockets carry no
// task results. Keep transport errors on Link, the model and ctl observable.
function closedPeer(error) {
  if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
}

let refusing;
const offline = () =>
  (refusing ??= new Promise((done) => {
    const proxy = createServer((_request, response) => response.writeHead(403).end());
    proxy.on("connect", (_request, socket) => {
      socket.on("error", closedPeer);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    proxy.listen(0, "127.0.0.1", () => {
      proxy.unref();
      const closed = "http://127.0.0.1:" + proxy.address().port;
      const own = "127.0.0.1,localhost";
      done({ HTTPS_PROXY: closed, HTTP_PROXY: closed, https_proxy: closed, http_proxy: closed, NO_PROXY: own, no_proxy: own, NODE_USE_ENV_PROXY: "1" });
    });
  }));

/** SIGKILL to a host and to all it started. */
async function crash(child) {
  const rows = spawnSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout.split("\n").map((line) => line.trim().split(/\s+/).map(Number));
  const family = [child.pid];
  for (let at = 0; at < family.length; at++) family.push(...rows.filter(([, parent]) => parent === family[at]).map(([pid]) => pid));
  const ended = child.exitCode === null && !child.signalCode ? new Promise((r) => child.once("exit", r)) : undefined;
  for (const pid of family) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await ended;
}

/**
 * The listener outside agents reach, when a scenario asks for one (`BOTKINS_EXTERNAL_PORT: "free"`): a port of its own
 * for each host, which a trial only opens when it is told to.
 */
async function withExternal(env) {
  if (WITH_AGENT) env = { BOTKINS_EXTERNAL_PORT: "free", ...env };
  if (env.BOTKINS_EXTERNAL_PORT !== "free") return { env };
  const port = await new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
  return { external: port, env: { ...env, BOTKINS_EXTERNAL_PORT: String(port), BOTKINS_EXTERNAL_TRIAL: "1" } };
}

/**
 * With BOTKINS_TEST_AGENT=1 every host of a run has an outside agent that was let in and may work with every bot, as an
 * owner's own computer may have. Nothing else of a scenario changes, so what goes wrong beside an agent shows.
 */
const WITH_AGENT = process.env.BOTKINS_TEST_AGENT === "1";
async function letAgentIn(host) {
  const { principals } = await host.call("externalAgentsOverview");
  if (principals.some((one) => one.profile.name === "Neighbour")) return;
  const all = { mode: "all" };
  const { code } = await host.call("externalAgentCreateInvitation", [{ roleId: "xt_collaborator", overrides: { bots: { view: all, send: all, receive: all } } }]);
  const answer = await fetch("http://127.0.0.1:" + host.external + "/v1/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, profile: { name: "Neighbour" } }),
  });
  if (!answer.ok) throw new Error("The outside agent was not let in on the " + host.kind + " host: " + (await answer.text()));
}

/** A host as a child process: { kind, asked (the environment it was asked for), root, port, url, call(method, args), stop() }. */
export async function startJs({ env: asked = {}, folder } = {}) {
  const { env, external } = await withExternal(asked);
  const root = folder ?? realpathSync(mkdtempSync(join(tmpdir(), "bk-js-")));
  // BOTKINS_TEST_WIN_NODE names a Windows node.exe: the JavaScript host is then a Windows program under Wine too, so that
  // what it leaves is what a Windows computer has.
  const windows = WINE && process.env.BOTKINS_TEST_WIN_NODE;
  const border = windows ? borderOf(root, resolve(rust, "..")) : undefined;
  if (windows) withEngine(root, process.env.BOTKINS_TEST_WINE_ENGINE, "opencode.exe");
  else withEngine(root);
  const [program, args] = windows ? [WINE, [windows, winpath(join(here, "js-host.mjs")), winpath(root)]] : [process.execPath, [join(here, "js-host.mjs"), root]];
  const own = { ...process.env, ...(await offline()), ...env, ...(windows && { USERPROFILE: winpath(join(root, "home")) }) };
  // It listens on this computer alone (loopback.cjs), as the Rust host is told to.
  const guard = join(here, "loopback.cjs");
  own.NODE_OPTIONS = [own.NODE_OPTIONS, "--require " + JSON.stringify(windows ? winpath(guard) : guard)].filter(Boolean).join(" ");
  // A Windows node under Wine can't use pipes of this computer's: it is talked to on the loopback address instead.
  let talks, control;
  if (windows) {
    talks = createSocketServer();
    await new Promise((done) => talks.listen(0, "127.0.0.1", done));
    own.BOTKINS_TEST_CONTROL = String(talks.address().port);
  }
  const child = spawn(program, args, { stdio: windows ? "ignore" : ["pipe", "pipe", "pipe"], env: own });
  let log = "";
  child.stderr?.on("data", (chunk) => (log += chunk));
  const waiting = new Map();
  let first;
  const notes = () => (windows && existsSync(join(root, "js-host.log")) ? readFileSync(join(root, "js-host.log"), "utf8") : log);
  const started = new Promise((done, fail) => {
    first = done;
    child.once("exit", (code) => fail(new Error("The JavaScript host ended (" + code + ").\n" + notes().slice(-3000))));
  });
  const hear = (input) => createInterface({ input }).on("line", (line) => {
    let said;
    try {
      said = JSON.parse(line);
    } catch {
      return void (log += line + "\n");
    }
    if (said.id === undefined) return first(said);
    const wait = waiting.get(said.id);
    waiting.delete(said.id);
    if (said.error) wait?.fail(Object.assign(new Error(said.error.message), { code: said.error.code }));
    else wait?.done(said.value);
  });
  if (windows) talks.once("connection", (socket) => (talks.close(), hear((control = socket))));
  else hear(child.stdout);
  const { port, url } = await started;
  let next = 1;
  const ask = (body) => new Promise((done, fail) => {
    const id = next++;
    waiting.set(id, { done, fail });
    (control ?? child.stdin).write(JSON.stringify({ id, ...body }) + "\n");
  });
  return {
    kind: "js", asked, root, port, url, external, border,
    call: async (method, args = []) => (border ? border.here(await ask({ do: "call", method, args: border.there(args) })) : ask({ do: "call", method, args })),
    handlers: () => ask({ do: "handlers" }),
    /** The owner's profile, on a host that knows a service for it (BOTKINS_PROFILE_ORIGIN). */
    profile: (method, ...args) => ask({ do: "profile", method, args }),
    log: notes,
    /** Ends it as a crash does, and what it had started with it: nothing is saved or closed. */
    kill: () => (windows ? endWine(winpath(root), child) : crash(child)),
    async stop() {
      if (child.exitCode === null && !child.signalCode) {
        const ended = new Promise((r) => child.once("exit", r));
        (control ?? child.stdin).end();
        await Promise.race([ended, sleep(5000 * SLOW)]);
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      if (windows) await endWine(winpath(root), child);
      if (!process.env.KEEP && !folder) rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The Unix processes of programs under Wine that name `folder` on their command line. */
const wineProcesses = (folder) => spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n")
  .filter((line) => line.includes(folder)).map((line) => Number(line.trim().split(" ")[0]));

/** Ends what of them still runs, and waits until the program that started them hears of it. */
async function endWine(folder, child) {
  const ended = child.exitCode === null && !child.signalCode ? new Promise((r) => child.once("exit", r)) : undefined;
  for (const pid of wineProcesses(folder)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  await ended;
}

/**
 * The Rust host with every process of its own, on a folder of its own. Nothing of the person's is
 * read: a folder that is named by hand is a trial, its home is inside it, and its key is in a file.
 * `program` is the host of another version, say.
 */
export async function startRust({ env: asked = {}, folder, port: wanted = 0, program } = {}) {
  const { env, external } = await withExternal(asked);
  const bin = WINE ? process.env.BOTKINS_TEST_HOST : program || join(target, "debug", "botkins-host");
  const root = folder ?? realpathSync(mkdtempSync(join(tmpdir(), "bk-rs-")));
  // The host's folder and program as it is told of them, and how it is run.
  const [rootThere, binThere] = WINE ? [winpath(root), winpath(bin)] : [root, bin];
  const command = (args) => (WINE ? [WINE, [binThere, "--root", rootThere, ...args]] : [bin, ["--root", rootThere, ...args]]);
  const border = WINE ? borderOf(root, resolve(rust, "..")) : undefined;
  const own = { ...process.env, HOME: join(root, "home"), BOTKINS_KEY_SOURCE: "file", BOTKINS_LINK_BIND: "127.0.0.1", BOTKINS_LOG: "warn", BOTKINS_PROVIDERS: "openrouter,foundry,openai-api,botkins", BOTKINS_FOLDERS_HOME: join(root, "home"), ...(await offline()), ...env };
  mkdirSync(own.HOME, { recursive: true });
  if (WINE) {
    own.BOTKINS_FOLDERS_HOME = border.there(own.BOTKINS_FOLDERS_HOME);
    // A build that is in no package is told where what ships with it is; a package's host finds its own.
    if (!existsSync(join(dirname(bin), "../app/desktop"))) own.BOTKINS_RESOURCES ??= winpath(resolve(rust, "../desktop"));
    withEngine(root, process.env.BOTKINS_TEST_WINE_ENGINE, "opencode.exe");
  } else withEngine(root);
  let child;
  let log = "";
  const start = () => {
    child = spawn(...command(["run", "--tied", "--link-port", String(wanted)]), { stdio: ["pipe", "ignore", "pipe"], env: own });
    child.stdin.on("error", closedPeer);
    child.stderr.on("data", (chunk) => { log += chunk; });
  };
  const ctl = async (...args) => {
    try {
      return JSON.parse((await exec(...command(args), { env: own, maxBuffer: 64 * 1024 * 1024 })).stdout || "null");
    } catch (error) {
      throw new Error((error.stderr || error.message).trim().split("\n").filter((line) => !line.includes(" WARN ")).at(-1).replace(/^Error: /, ""));
    }
  };
  const call = async (method, args = []) => {
    if (!border) return ctl("call", method, JSON.stringify(args));
    try {
      return border.here(await ctl("call", method, JSON.stringify(border.there(args))));
    } catch (error) {
      throw new Error(border.here(error.message));
    }
  };
  /** The Unix processes of a host under Wine: each is found by the folder on its command line. */
  const inWine = (part = "") => spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n")
    .filter((line) => line.includes("--root " + rootThere + " " + part) || (!part && line.includes(rootThere + "\\"))).map((line) => Number(line.trim().split(" ")[0]));
  const kill = async () => {
    if (!WINE) return crash(child);
    const ended = child.exitCode === null && !child.signalCode ? new Promise((r) => child.once("exit", r)) : undefined;
    for (const pid of inWine()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await ended;
  };
  const until = async (what, probe, ms = 30000) => {
    for (const end = Date.now() + ms * SLOW; ; await sleep(60)) {
      const found = await probe().catch(() => null);
      if (found) return found;
      if (child.exitCode !== null) throw new Error("The Rust host ended (" + child.exitCode + ").\n" + log.slice(-4000));
      if (Date.now() > end) throw new Error("Timed out waiting for " + what + ".\n" + log.slice(-4000));
    }
  };
  start();
  await until("the Rust host", () => ctl("status"));
  const listening = () => until("the phone listener", async () => (await call("phoneLink")).listening && call("phoneLink"));
  await until("phone access", () => call("setPhoneLink", [true]));
  const { port } = await listening();
  const paired = await call("startPhonePairing");
  return {
    kind: "rust", asked, root, port, url: paired.pairing.url, external,
    call, ctl, until, listening, border,
    pair: async () => (await call("startPhonePairing")).pairing.url,
    handlers: async () => (await ctl("methods")).methods,
    log: () => log,
    /** Ends it as a crash does, and what it had started with it: nothing is saved or closed. */
    kill,
    /** The process of a role: "workspace", "harness" or "link". */
    pid: (role) => {
      if (WINE) return inWine("role " + role)[0];
      const lines = spawnSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout.split("\n");
      return Number(lines.find((line) => line.includes(bin + " --root " + root + " role " + role))?.trim().split(" ")[0]) || undefined;
    },
    async stop() {
      const ended = new Promise((r) => child.once("exit", r));
      await ctl("stop").catch(() => child.kill("SIGTERM"));
      await Promise.race([ended, sleep(8000)]);
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      if (WINE) await kill();
      if (!process.env.KEEP && !folder) rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A client whose calls name files as the host on the far side of `border` does, and answer in the names used here. */
export function across(client, border) {
  if (!border) return client;
  const call = client.call.bind(client);
  client.call = async (method, ...args) => {
    try {
      return border.here(await call(method, ...border.there(args)));
    } catch (error) {
      if (error?.message) error.message = border.here(error.message);
      throw error;
    }
  };
  return client;
}

/**
 * The phone, paired with a host. It keeps the parts it was sent, as the app does. `known` is a
 * pairing from before: the phone comes back with it, and pairs with nobody.
 */
export async function phone(host, device = { name: "Parity phone", platform: "ios" }, known, observe) {
  const hosts = ["127.0.0.1:" + host.port];
  const pairing = known ? { ...known, hosts } : await pair(fetch, { ...parsePairingUrl(host.url), hosts }, device);
  const parts = {};
  const border = host.border;
  const client = across(new LinkClient(pairing, { fetch, onParts: (next) => {
    Object.assign(parts, border ? border.here(next) : next);
    observe?.(parts, next);
  }, onState() {} }), border);
  client.start();
  const until = async (check, what = "a change", ms = 10000) => {
    for (const end = Date.now() + ms * SLOW; ; await sleep(15)) {
      let value;
      try {
        value = await check();
      } catch {}
      if (value) return value;
      if (Date.now() > end) throw new Error("Timed out waiting for " + what + " on the " + host.kind + " host");
    }
  };
  await until(() => parts.meta && parts.bots && parts.live, "the first parts", 60000);
  return { client, parts, until, pairing };
}

/**
 * What a scenario is given. `h.call` makes a call and keeps its answer (or its refusal) in the
 * transcript that is compared; `h.raw` makes it without keeping it. With a `model` (model.mjs) the
 * bots of both hosts are answered by it, each host by one of its own.
 */
export async function hostFor(host, model) {
  if (WITH_AGENT && host.external) await letAgentIn(host);
  const { client, parts, until, pairing } = await phone(host);
  const transcript = [];
  const keep = (label, value) => void transcript.push([label, value === undefined ? null : structuredClone(value)]);
  const attempt = async (method, args) => {
    try {
      return { ok: (await client.call(method, ...args)) ?? null };
    } catch (error) {
      return { error: error?.message ?? String(error) };
    }
  };
  if (model) {
    await client.call("providerConfigure", "openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high"] }] });
    await client.call("setModel", "global", null, { provider: "openai-api", model: MODEL });
  }
  const chat = (id) => parts.chats?.find((chat) => chat.id === id);
  const idle = (id) => until(() => chat(id) && !parts.live?.streams?.[id] && !Object.hasOwn(parts.live?.streams ?? {}, id) && !parts.runs?.some((run) => run.chatId === id && run.status === "Working"), "the end of the turn", 60000);
  return {
    host, client, parts, until, pairing, transcript, keep, model, chat, idle, known: {},
    /** Sends a message and waits for the end of the turn it starts. Answers the chat's messages. */
    async turn(id, text, options) {
      const before = model?.asked.length ?? 0;
      const previous = new Set(parts.runs?.filter(run => run.chatId === id).map(run => run.id));
      await client.call("send", id, text, ...(options ? [options] : []));
      if (model) await until(() => model.asked.length > before, "the model to be asked", 60000);
      // The gateway may receive the request before the phone sees any part
      // of this turn. Idle parts from the previous reply are still valid then.
      await until(() => parts.runs?.some(run => run.chatId === id && run.id && !previous.has(run.id) &&
        run.status !== "Working"), "a new run in this chat to finish", 60000);
      await idle(id);
      return (await client.call("link.messages", id, 1e6, 200)).messages;
    },
    raw: (method, ...args) => client.call(method, ...args),
    async call(method, ...args) {
      const said = await attempt(method, args);
      keep(method, said);
      if (said.error !== undefined) throw new Error(method + ": " + said.error);
      return said.ok;
    },
    /** A call that may be refused: the refusal's words are compared. */
    async try(method, ...args) {
      const said = await attempt(method, args);
      keep(method, said);
      return said.ok;
    },
    /** Keeps a part, or something made of the parts, once `check` holds. */
    async part(name, check = (value) => value !== undefined, pick = (value) => value) {
      await until(() => parts[name] !== undefined && check(parts[name]), "part " + name);
      keep("part " + name, pick(parts[name]));
      return parts[name];
    },
    sleep,
  };
}

/** The one model of the scripted server (model.mjs). */
export const MODEL = "botkins-test-model";

const SHORT = /\b[sn]_[a-z0-9]{10,14}\b/g;
// Sections a phone's person made for their chats ("cs_" and eleven characters).
const SECTION = /\bcs_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
// The team's ids: invites, members, join requests and roles made on the fly (a ten-character Crockford code).
const TEAM = /\b[imqr]_[0-9A-HJKMNP-TV-Z]{10}\b|\bch_[0-9a-f]{12}\b/g;
// (Channel connections are named "ch_" and twelve hex digits.)
// Saved credentials ("cred-" and 12 base64 characters), standing grants ("cg-" and 12 hex digits) and setup sessions (36 hex digits).
const SAVED = /\bcred-[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])|\bcg-[0-9a-f]{12}\b|\b[0-9a-f]{36}\b|\bfolder-[0-9a-f]{12}\b/g;
// External agents' roles, invitations and principals ("xr_", "xi_", "xp_" and twenty hex digits), and an invitation's code, which is a secret and is never shown.
const EXTERNAL = /\bx[rip]_[0-9a-f]{20}\b/g;
const INVITE_CODE = /\bbkinv1_[A-Za-z0-9_-]{20,}/g;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// A version of a wiki page or a memory is named by the time it was made: 1797907807427-You.
// Entries of a bot's memory and of the people graph ("mem_" and a 26-character ULID).
// Standalone hooks ("hook_" and sixteen hex digits).
const IMPORT = /\bimp_[0-9a-f]{20}\b/g;
const HOOK = /\bhook_[0-9a-f]{16}\b/g;
// A recipe review's one-time token ("draft_" or "rvw_" and base64url).
const REVIEW_TOKEN = /\b(?:draft|rvw)_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])/g;
// A place transition's one-use event id, random on each host.
const GEO = /\bgeo_[0-9a-f]{20}\b/g;
const ENTRY = /\b(?:mem|day|ppl|grp|gol)_[0-9A-HJKMNP-TV-Z]{26}\b/g;
const STAMPED = /\b1[5-9]\d{11}(?=-[\w-]*\b)/g;
// What a goal's progress entry says it was seen at: the id of the goal, a colon and the time.
const SEEN_AT = /(?<=:)1[5-9]\d{11}\b/g;
const ISO = /\b20\d\d-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)/g;

/**
 * Ids are named by their first appearance, times and folders by what they are. `known` gives what a
 * host made up for itself a name: `{ "<computer>": serverId, … }`.
 */
export function normaliser(root, known = {}) {
  const ids = new Map();
  const named = (id) => {
    const key = id.toLowerCase();
    if (!ids.has(key)) ids.set(key, "<id" + (ids.size + 1) + ">");
    return ids.get(key);
  };
  const text = (value) => {
    let out = value.split(root).join("<root>");
    // (A short mark stands alone: as a part of a checksum the same characters are chance.)
    for (const [name, made] of Object.entries(known)) if (made) out = /^[0-9a-f]{1,6}$/.test(made) && name !== "<port>" ? out.replace(new RegExp("(?<![0-9A-Za-z])" + made + "(?![0-9A-Za-z])", "g"), name) : out.split(made).join(name);
    // A server of a scenario listens on a port of its own on each host.
    out = out.replace(/\b127\.0\.0\.1:\d{2,5}\b/g, "127.0.0.1:<port>");
    out = out.replace(/(?<=[?&#]c=)[0-9A-Z]{10,12}/g, "<code>");
    // A prompt says when it was sent, and the hosts are asked one after the other.
    out = out.replace(/(?<=\blocal time: )[^\]\n]+/g, "<now>");
    out = out.replace(INVITE_CODE, "<invitation code>");
    return out.replace(UUID, named).replace(EXTERNAL, named).replace(SHORT, named).replace(SECTION, named).replace(SAVED, named).replace(TEAM, named).replace(STAMPED, named).replace(ENTRY, named).replace(HOOK, named).replace(IMPORT, named).replace(REVIEW_TOKEN, named).replace(GEO, named).replace(SEEN_AT, "<ms>").replace(ISO, "<iso>");
  };
  const walk = (value) => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number") return value > 1.6e12 && value < 4.2e12 ? "<ms>" : (Object.entries(known).find(([, made]) => made === value)?.[0] ?? value);
    if (Array.isArray(value)) return value.map(walk);
    // The code of an invite (ten characters) or of an open pairing (twelve) is made up by each host.
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [text(key), key === "code" && /^[0-9A-Z]{10,12}$/.test(inner) ? "<code>" : walk(inner)]));
    return value;
  };
  return walk;
}

const show = (value, from = 0) => {
  const text = value === undefined ? "(nothing)" : JSON.stringify(value);
  return text.length > 400 ? (from ? "…" : "") + text.slice(from, from + 400) + "… (" + text.length + ")" : text;
};
/** Two values as they are shown: of long texts, the part where they begin to differ. */
const shown = (js, rs) => {
  const [a, b] = [JSON.stringify(js) ?? "", JSON.stringify(rs) ?? ""];
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const from = Math.max(0, at - 80);
  return [show(js, from), show(rs, from)];
};

/** Every place two values differ, as [path, JavaScript's, Rust's]. The order of an object's keys doesn't count. */
export function differences(js, rs, path = "", out = [], limit = 1000) {
  if (out.length >= limit || Object.is(js, rs)) return out;
  const plain = (value) => value && typeof value === "object";
  const words = (list) => Array.isArray(list) && list.every((item) => typeof item === "string") && new Set(list).size === list.length;
  if (words(js) && words(rs)) {
    // A list of names: what is missing and what is too much, and then the order of the rest.
    const [there, here] = [new Set(js), new Set(rs)];
    for (const name of js) if (!here.has(name)) out.push([path + "[" + name + "]", "there", "missing"]);
    for (const name of rs) if (!there.has(name)) out.push([path + "[" + name + "]", "missing", "there"]);
    const [a, b] = [js.filter((name) => here.has(name)), rs.filter((name) => there.has(name))];
    const at = a.findIndex((name, index) => name !== b[index]);
    if (at >= 0) out.push([path + " (order)", a.slice(at, at + 3).join(", "), b.slice(at, at + 3).join(", ")]);
  } else if (Array.isArray(js) && Array.isArray(rs)) {
    for (let i = 0; i < Math.max(js.length, rs.length); i++) differences(js[i], rs[i], path + "[" + i + "]", out, limit);
  } else if (plain(js) && plain(rs) && !Array.isArray(js) && !Array.isArray(rs)) {
    for (const key of new Set([...Object.keys(js), ...Object.keys(rs)])) differences(js[key], rs[key], path + "." + key, out, limit);
  } else out.push([path, ...shown(js, rs)]);
  return out;
}
