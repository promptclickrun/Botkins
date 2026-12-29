// The phone's end of the Botkins link (the desktop's end is link-host/server.mjs).
// It pairs with a computer, opens encrypted sessions, makes calls, and follows the computer's
// state by polling or receiving sealed relay updates. Nothing here depends on React Native, so the same
// code runs in the tests.
import { count, measure, type ResourceHandle, trackResource } from "../state/ledger";
import { agree, b64u, box, cleanCode, concat, hkdf, INFO, newKeyPair, openText, randomBytes, seal, pushNonce, seqBytes, seqNonce, unb64u, unbox, utf8 } from "./crypto";
import type { PairTarget } from "./pairing";
import type { ProfileHost } from "./profile";
import { normalizeCode } from "./pairing";
import { isRelayHost } from "./relay";
import { pauseTransfer, RELAY_FILE_BYTES, streamUpload, type UploadSource } from "./upload";
import {
  PEER_CAPABILITY,
  PeerClient,
  PeerDisabledError,
  PeerTransportError,
  relayHostOf,
  type LinkTransport,
  type PeerCandidateResponse,
  type PeerConfigResponse,
  type PeerOfferResponse,
  type PeerOptions,
  type PeerState,
} from "./peer";
import { StreamUnavailable } from "./stream";
import { sha256 } from "@noble/hashes/sha2.js";
import type { BotTask, ChatDetail, ChatPane, ChatSummary, Message, ReasoningDelta, ReasoningView, Run, RunSummary, Step, Todo, UploadedFile } from "./types";

const PREFIX = "/botkins/v1/";
export const PROTOCOL = 1;

/** What the phone keeps (in its keychain) about the computer it is paired with. */
/** What a phone signs to turn the screen on, as text: the computer builds exactly the same (link-host/grant.mjs). */
export const grantMessage = (serverId: string, deviceId: string, level: "view" | "control", ticket: string) => JSON.stringify(["botkins-screen-grant-v1", serverId, deviceId, level, ticket]);

export type Pairing = {
  serverId: string;
  /** The computer's public key. */
  serverKey: string;
  deviceId: string;
  /** This phone's secret key. */
  secretKey: string;
  /** Addresses to find the computer at, best first. */
  hosts: string[];
  name: string;
  /** This device joined through an invite rather than pairing with full owner trust. */
  member?: true;
  /** The name this phone keeps its presence key under, when it made one for this pairing. Never sent anywhere. */
  presenceTag?: string;
};

/** How the phone reaches the computer: on its own network, or through the relay. */
export type LinkRoute = "direct" | "relay";
export type { LinkTransport, PeerOptions, PeerState } from "./peer";

/** online: in step with the computer. offline: it can't be reached. revoked: the computer no longer knows this phone. */
export type LinkState = "connecting" | "online" | "offline" | "revoked";

export type LinkErrorCode = "offline" | "revoked" | "remote" | "protocol" | "code" | "closed" | "not-found" | "join_closed" | "join_wait" | "join_owner";
export class LinkError extends Error {
  code: LinkErrorCode;
  constructor(code: LinkErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type FetchResponse = { ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> };
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal; onPart?(part: Uint8Array): void }) => Promise<FetchResponse>;

/** What a computer says about itself. Over the relay it says only the first four (no name, app or version). */
/** `pairing` says whether a code is open. Through the relay the computer leaves it out, so a stranger can't watch for one. */
type Hello = { botkins: number; serverId: string; publicKey: string; pairing?: boolean; join?: boolean; name?: string; app?: string; version?: string };

/**
 * Runs a request with a deadline. It gives up by itself at the deadline, or when `outer` aborts: it
 * never waits on the transport to say so. A request that iOS dropped while the app was suspended may
 * never settle, and that must not hold the link.
 */
async function timed<T>(ms: number, outer: AbortSignal | undefined, run: (signal: AbortSignal, renew: () => void) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    stop = () => {
      controller.abort();
      const error = new Error("The request was cancelled");
      error.name = "AbortError";
      reject(error);
    };
    timer = setTimeout(stop, ms);
    outer?.addEventListener("abort", stop);
    if (outer?.aborted) stop();
  });
  try {
    const renew = () => {
      clearTimeout(timer);
      if (stop && !controller.signal.aborted) timer = setTimeout(stop, ms);
    };
    return await Promise.race([run(controller.signal, renew), gaveUp]);
  } finally {
    clearTimeout(timer);
    if (stop) outer?.removeEventListener("abort", stop);
  }
}

async function hello(fetcher: FetchLike, host: string, timeout: number, outer?: AbortSignal): Promise<Hello> {
  return timed(timeout, outer, async (signal) => {
    const response = await fetcher("http://" + host + PREFIX + "hello", { signal });
    const body = (await response.json()) as Hello;
    if (!response.ok || typeof body?.serverId !== "string" || typeof body.publicKey !== "string") throw new Error("Not a Botkins computer");
    return body;
  });
}

/** How long the direct addresses get on their own before the relay is asked as well. */
export const RELAY_HEAD_START_MS = 250;

async function raceRoutes<T>(direct: Promise<T>, relay: () => Promise<T>, delay: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<T>((resolve, reject) => {
    let started = false;
    const go = (error?: unknown) => {
      if (started) return;
      started = true;
      clearTimeout(timer);
      if (signal.aborted || (error instanceof LinkError && error.code === "revoked")) return reject(error);
      resolve(relay());
    };
    signal.addEventListener("abort", () => go(), { once: true });
    if (!delay) go();
    else {
      timer = setTimeout(go, delay);
      direct.catch(go);
    }
  });
  try {
    return await Promise.any([direct, fallback]);
  } catch (error) {
    if (error instanceof AggregateError) {
      throw error.errors.find(e => e instanceof LinkError && e.code === "revoked") ?? error.errors[1];
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Finds the computer: asks the direct addresses at once and takes the first that answers as the
 * computer we expect. The relay entries join the race after `RELAY_HEAD_START_MS`, or at once when
 * every direct address has already failed or when the list starts with a relay entry (the last route
 * that worked). The first right answer wins, so a direct answer inside the head start always beats
 * the relay, and the requests that lost are aborted. The direct addresses get `timeout` (1.5 s when
 * there is a relay entry and 4 s when there is not); the relay gets `relayTimeout`. An answer from
 * the wrong computer counts as a failure, so it does not hold the relay back.
 */
export async function findHost(
  fetcher: FetchLike,
  hosts: string[],
  expect?: { serverId?: string; serverKey?: string },
  timeout?: number,
  relayTimeout = 8000,
  signal?: AbortSignal,
): Promise<{ host: string; hello: Hello }> {
  if (!hosts.length) throw new LinkError("not-found", "No address for this computer.");
  const direct = hosts.filter((host) => !isRelayHost(host));
  const relays = hosts.filter(isRelayHost);
  let wrong = false;
  // Aborted once there is a winner (or none), so no losing request stays open.
  const done = new AbortController();
  const cancel = () => done.abort();
  signal?.addEventListener("abort", cancel);
  const race = (list: string[], ms: number) =>
    Promise.any(
      list.map(async (host) => {
        const found = await hello(fetcher, host, ms, done.signal);
        if ((expect?.serverKey && found.publicKey !== expect.serverKey) || (expect?.serverId && found.serverId !== expect.serverId)) {
          wrong = true;
          throw new Error("A different computer answered");
        }
        return { host, hello: found };
      }),
    );
  try {
    if (signal?.aborted) throw new Error("The search was cancelled");
    if (!direct.length) return await race(relays, relayTimeout);
    const directTry = race(direct, timeout ?? (relays.length ? 1500 : 4000));
    if (!relays.length) return await directTry;
    const headStart = isRelayHost(hosts[0]) ? 0 : RELAY_HEAD_START_MS;
    return await raceRoutes(directTry, () => race(relays, relayTimeout), headStart, done.signal);
  } catch {
    throw new LinkError("not-found", wrong ? "A different computer answered at that address." : "Your computer didn't answer. Check that it is on and on the same network.");
  } finally {
    signal?.removeEventListener("abort", cancel);
    done.abort();
  }
}

/**
 * The saved addresses after an answer: the one that just worked first, then the computer's own, then
 * what was saved. An authenticated list replaces all previous relay entries, including on opt-out.
 * Local discovery supplies no list and cannot change relay consent.
 */
function mergeHosts(worked: string, fresh: string[] | undefined, saved: string[], limit: number): string[] {
  const valid = (host: string) => !host.startsWith("relay!") || isRelayHost(host);
  const current = fresh?.filter(valid) ?? [];
  const allowed = (host: string) => valid(host) && (!fresh || !isRelayHost(host) || current.includes(host));
  const all = [...new Set([worked, ...current, ...saved].filter(allowed))];
  if (all.length <= limit) return all;
  const cut = all.slice(0, limit);
  const relay = all.find(isRelayHost);
  if (relay && !cut.some(isRelayHost)) cut[limit - 1] = relay;
  return cut;
}

/**
 * What a device tells the computer it pairs with, sealed with the code's key (the relay never reads
 * it). `name` describes the device ("iPhone 17 Pro"); `person` is who it belongs to ("Jordan"). A
 * computer from before "device-person-v1" ignores `person` and pairs as before.
 */
export type PairDevice = { name: string; platform: string; kind?: "phone" | "desktop"; presenceKey?: string; person?: string };

/** Pairs this phone with a computer that is showing a pairing code. */
/**
 * Pairs this device with a computer. `kind` says what this device is: a phone (the default), or
 * "desktop" for another computer's Botkins app that uses this one (docs/link-contract.md).
 */
/**
 * `device.presenceKey` is a phone's second public key (P-256, SPKI as base64url) whose private half
 * can be used only after Face ID, Touch ID or the passcode. A computer keeps it only from a pairing
 * that reached it directly, and asks for a signature made with it before a phone may turn the screen
 * on ("screen-grant-v1"). `grantMessage` is what gets signed.
 */
export async function pair(fetcher: FetchLike, target: PairTarget, device: PairDevice): Promise<Pairing> {
  const { host, hello: found } = await findHost(fetcher, target.hosts, { serverKey: target.serverKey, serverId: target.serverId });
  if (found.botkins !== PROTOCOL) throw new LinkError("protocol", "Update Botkins and your computer's app to the same version.");
  if (found.pairing === false) throw new LinkError("closed", "That code has expired. Show a new one on your computer.");
  // A scanned code carries the computer's key. A typed one takes the key the computer sends.
  const serverKey = target.serverKey ?? found.publicKey;
  const keys = newKeyPair();
  const key = hkdf(agree(keys.secretKey, unb64u(serverKey)), utf8(cleanCode(target.code)), INFO.pair);
  const response = await timed(10_000, undefined, (signal) =>
    fetcher("http://" + host + PREFIX + "pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: b64u(keys.publicKey), box: box(key, device, "pair:" + found.serverId) }),
      signal,
    }),
  );
  const body = (await response.json()) as { box?: string; error?: string };
  if (!response.ok || !body.box) {
    if (body.error === "pair_closed") throw new LinkError("closed", "That code has expired. Show a new one on your computer.");
    if (body.error === "pair_failed") throw new LinkError("code", "That code isn't right. Check it and try again.");
    // Too many wrong tries from this network (someone else's count too, on a shared one).
    if (body.error === "pair_wait" || response.status === 429) throw new LinkError("closed", "Too many tries. Show a new code on your computer and try again.");
    throw new LinkError("protocol", "Pairing didn't work. Try again.");
  }
  let reply: { device: string; serverId: string; name: string; hosts: string[] };
  try {
    reply = unbox(key, body.box, "paired:" + found.serverId);
  } catch {
    throw new LinkError("code", "That code isn't right. Check it and try again.");
  }
  const hosts = mergeHosts(host, reply.hosts, target.hosts, Infinity);
  return { serverId: reply.serverId, serverKey, deviceId: reply.device, secretKey: b64u(keys.secretKey), hosts, name: reply.name };
}

/**
 * Enrolls a profile device with a host already bound to that profile. The generated X25519 key is
 * deliberately fresh for this enrollment and is kept only in the returned Pairing. The ticket and
 * device details are sealed to the pinned host key before they cross either LAN or relay.
 */
export async function profileConnect(
  fetcher: FetchLike,
  target: ProfileHost,
  device: PairDevice,
  issueTicket: (publicKey: string) => Promise<string>,
): Promise<Pairing> {
  if (!target || typeof target.serverId !== "string" || typeof target.serverKey !== "string" || !Array.isArray(target.hosts) || !target.hosts.length) {
    throw new LinkError("protocol", "That profile computer is incomplete.");
  }
  let { host, hello: found } = await findHost(fetcher, target.hosts, { serverId: target.serverId, serverKey: target.serverKey });
  if (found.botkins !== PROTOCOL) throw new LinkError("protocol", "Update Botkins and your computer's app to the same version.");
  const keys = newKeyPair();
  const publicKey = b64u(keys.publicKey);
  let ticket: string;
  try {
    ticket = await issueTicket(publicKey);
  } catch {
    throw new LinkError("offline", "The profile service couldn't issue a device ticket.");
  }
  if (typeof ticket !== "string" || !ticket || ticket.length > 1024) throw new LinkError("protocol", "The profile service returned an invalid device ticket.");
  const key = hkdf(agree(keys.secretKey, unb64u(target.serverKey)), utf8(target.serverId), "botkins/profile/v1");
  const request = (at: string) => timed(10_000, undefined, (signal) => fetcher("http://" + at + PREFIX + "profile", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey, box: box(key, { ticket, publicKey, device }, "profile:" + target.serverId) }),
    signal,
  }));
  let response: FetchResponse;
  try {
    response = await request(host);
  } catch {
    const relays = target.hosts.filter(isRelayHost);
    if (isRelayHost(host) || !relays.length) throw new LinkError("offline", "That profile computer can't be reached right now.");
    try {
      ({ host, hello: found } = await findHost(fetcher, relays, { serverId: target.serverId, serverKey: target.serverKey }));
      response = await request(host);
    } catch {
      throw new LinkError("offline", "That profile computer can't be reached right now.");
    }
  }
  const body = (await response.json().catch(() => ({}))) as { box?: string; error?: string };
  if (!response.ok || typeof body.box !== "string") {
    if (body.error === "profile_revoked" || body.error === "profile_denied") throw new LinkError("revoked", "That profile is no longer allowed on this computer.");
    throw new LinkError("protocol", "The profile computer refused this device.");
  }
  let reply: { serverId: string; serverKey: string; device: string; name: string; hosts: string[]; member?: boolean };
  try {
    reply = unbox(key, body.box, "profile-ok:" + target.serverId);
  } catch {
    throw new LinkError("protocol", "The profile computer returned an invalid answer.");
  }
  if (reply.serverId !== target.serverId || reply.serverKey !== target.serverKey || typeof reply.device !== "string" || typeof reply.name !== "string" || !Array.isArray(reply.hosts)) {
    throw new LinkError("protocol", "The profile computer returned an incomplete answer.");
  }
  return {
    serverId: reply.serverId,
    serverKey: target.serverKey,
    deviceId: reply.device,
    secretKey: b64u(keys.secretKey),
    hosts: mergeHosts(host, reply.hosts, target.hosts, Infinity),
    name: reply.name,
    ...(reply.member === true && { member: true }),
  };
}

export type JoinTarget = {
  code: string;
  hosts: string[];
  serverKey: string;
  serverId?: string;
  name?: string;
};
export type JoinDevice = PairDevice;
export type JoinKeyPair = { publicKey: string; secretKey: string };
export type JoinAttempt = { target: JoinTarget; device: JoinDevice; keys: JoinKeyPair; serverId?: string };
export type JoinResult =
  | { status: "pending"; requestId: string; team: { name: string } }
  | { status: "approved"; pairing: Pairing }
  | { status: "denied" };

export type InviteCard = { v: 1; serverId: string; serverKey: string; name: string; room: string; hosts: string[] };
export type InviteTarget = JoinTarget & { relayBase: string; room: string };
export const DEFAULT_RELAY = "https://relay.botkins.app";

function joinFailure(body: { error?: string }, status: number, target: JoinTarget): LinkError {
  if (body.error === "join_closed") return new LinkError("join_closed", "That invite is closed or has expired.");
  if (body.error === "join_wait" || status === 429) return new LinkError("join_wait", "Too many invites were tried. Wait a moment before trying again.");
  if (body.error === "join_owner") return new LinkError("join_owner", "That code belongs to a device that is already paired as the owner.");
  return new LinkError("protocol", "Joining " + (target.name || "that team") + " didn't work. Try again.");
}

async function sendJoin(fetcher: FetchLike, attempt: JoinAttempt): Promise<{ result: JoinResult; attempt: JoinAttempt }> {
  const target = { ...attempt.target, code: normalizeCode(attempt.target.code) };
  let foundHost: Awaited<ReturnType<typeof findHost>>;
  try {
    foundHost = await findHost(fetcher, target.hosts, { serverId: target.serverId, serverKey: target.serverKey });
  } catch (error) {
    if (error instanceof LinkError) throw new LinkError(error.code === "not-found" ? "offline" : error.code, error.message);
    throw new LinkError("offline", "The team's computer can't be reached right now.");
  }
  const { host, hello: found } = foundHost;
  if (found.botkins !== PROTOCOL) throw new LinkError("protocol", "Update Botkins and the team's app to the same version.");
  const keys = { publicKey: unb64u(attempt.keys.publicKey), secretKey: unb64u(attempt.keys.secretKey) };
  const code = normalizeCode(target.code);
  const key = hkdf(agree(keys.secretKey, unb64u(target.serverKey)), utf8(code), "botkins-join-v1");
  let response: FetchResponse;
  try {
    response = await timed(10_000, undefined, (signal) =>
      fetcher("http://" + host + PREFIX + "join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: attempt.keys.publicKey, box: box(key, attempt.device, "join:" + found.serverId) }),
        signal,
      }),
    );
  } catch {
    throw new LinkError("offline", "Can't reach " + (target.name || "that team") + " right now. Try again when the owner's computer is on.");
  }
  const body = (await response.json().catch(() => ({}))) as { box?: string; error?: string };
  if (!response.ok || !body.box) throw joinFailure(body, response.status, target);
  let answer: { status: "pending" | "approved" | "denied"; requestId?: string; team?: { name: string }; device?: string; serverId?: string; name?: string; hosts?: string[] };
  try {
    answer = unbox(key, body.box, "joined:" + found.serverId);
  } catch {
    throw new LinkError("protocol", "That team's answer could not be opened.");
  }
  const next = { ...attempt, target: { ...target, serverId: found.serverId }, serverId: found.serverId };
  if (answer.status === "pending" && answer.requestId && answer.team) return { result: { status: "pending", requestId: answer.requestId, team: answer.team }, attempt: next };
  if (answer.status === "denied") return { result: { status: "denied" }, attempt: next };
  if (answer.status === "approved" && answer.device && answer.serverId && answer.name && Array.isArray(answer.hosts)) {
    const hosts = mergeHosts(host, answer.hosts, target.hosts, Infinity);
    return {
      result: {
        status: "approved",
        pairing: { serverId: answer.serverId, serverKey: target.serverKey, deviceId: answer.device, secretKey: attempt.keys.secretKey, hosts, name: answer.name, member: true },
      },
      attempt: next,
    };
  }
  throw new LinkError("protocol", "That team's answer was incomplete.");
}

/** Starts one join request. Keep `attempt` to check the same request without using a second key. */
export async function startJoin(fetcher: FetchLike, target: JoinTarget, device: JoinDevice): Promise<{ result: JoinResult; attempt: JoinAttempt }> {
  const keys = newKeyPair();
  return sendJoin(fetcher, { target: { ...target, code: normalizeCode(target.code) }, device, keys: { publicKey: b64u(keys.publicKey), secretKey: b64u(keys.secretKey) } });
}
/** Repeats the sealed request with the same key, which checks status on the host. */
export function checkJoin(fetcher: FetchLike, attempt: JoinAttempt): Promise<JoinResult> {
  return sendJoin(fetcher, attempt).then(({ result }) => result);
}
/**
 * A convenience join call with the result's status at the top level. Pass the returned `attempt`
 * on the next call to check status without creating a second request.
 */
export async function join(fetcher: FetchLike, target: JoinTarget, device: JoinDevice, previous?: JoinAttempt): Promise<JoinResult & { attempt: JoinAttempt }> {
  const outcome = previous ? await sendJoin(fetcher, previous) : await startJoin(fetcher, target, device);
  return { ...outcome.result, attempt: outcome.attempt };
}

/** Reads and opens the relay's sealed invite directory entry. */
export async function findInvite(
  fetcher: FetchLike,
  code: string,
  relayBase: string | { relayBase?: string; serverKey?: string } = DEFAULT_RELAY,
  expectedServerKey?: string,
): Promise<InviteTarget> {
  const clean = normalizeCode(code);
  const options = typeof relayBase === "string" ? { relayBase, serverKey: expectedServerKey } : relayBase;
  const base = String(options.relayBase || DEFAULT_RELAY).replace(/\/+$/, "");
  if (clean.length !== 10) throw new LinkError("join_closed", "Enter the ten-character invite code.");
  const lookup = b64u(sha256(utf8("botkins-invite-v1:" + clean)));
  let response: FetchResponse;
  try {
    response = await timed(10_000, undefined, (signal) => fetcher(base + "/v1/invites/" + lookup, { signal }));
  } catch {
    throw new LinkError("offline", "The invite service can't be reached right now.");
  }
  const body = (await response.json().catch(() => ({}))) as { card?: string };
  if (response.status === 404) throw new LinkError("join_closed", "That invite is closed or has expired.");
  if (!response.ok || typeof body.card !== "string") throw new LinkError("offline", "The invite service couldn't find that team.");
  const cardKey = hkdf(utf8(clean), utf8("botkins-invite-card-v1"), lookup);
  let card: InviteCard;
  try {
    const sealed = unb64u(body.card);
    if (sealed.length > 4096 || sealed.length < 28) throw new Error("card");
    card = JSON.parse(openText(cardKey, sealed.subarray(0, 12), sealed.subarray(12), "")) as InviteCard;
  } catch {
    throw new LinkError("join_closed", "That invite code couldn't be opened.");
  }
  if (card.v !== 1 || !Array.isArray(card.hosts) || typeof card.serverId !== "string" || !card.serverId || !/^[A-Za-z0-9_-]{43}$/.test(card.serverKey) || !/^[A-Za-z0-9_-]{43}$/.test(card.room) || typeof card.name !== "string") {
    throw new LinkError("protocol", "That invite card is not a supported Botkins invite.");
  }
  if (options.serverKey && card.serverKey !== options.serverKey) throw new LinkError("join_closed", "That invite points to a different computer.");
  return { code: clean, serverId: card.serverId, serverKey: card.serverKey, name: card.name.slice(0, 60), hosts: card.hosts.filter((host) => typeof host === "string"), room: card.room, relayBase: base };
}

/** The key this phone and its computer share from pairing. Sessions are built on it. */
const deviceKeyOf = (pairing: Pairing) => hkdf(agree(unb64u(pairing.secretKey), unb64u(pairing.serverKey)), utf8(pairing.deviceId), INFO.device);
/**
 * The key sealed notifications are opened with (link-host/push.mjs seals with the same one). The
 * phone keeps it where its notification extension can read it; it never leaves the phone.
 */
export const pushKeyOf = (pairing: Pairing) => hkdf(deviceKeyOf(pairing), utf8(pairing.deviceId), "botkins/push/v1");

type Session = { id: string; toHost: Uint8Array; toPhone: Uint8Array; seq: number; pushCounter: number; host: string; uploadOffsets: boolean; directUploads: boolean; syncPages: boolean };
const UPDATE_UPLOAD_HOST = "Update Botkins on your computer to send files over 25 MB.";
const DIRECT_REQUIRED = "Files over 25 MB need a direct connection. Connect over Wi-Fi, Tailscale or peer-to-peer.";
const routeOf = (session: Session | null): LinkRoute | null => (session ? (isRelayHost(session.host) ? "relay" : "direct") : null);
type SyncPage = { batch: number; index: number; last: boolean; slice: string };
type SyncNews = { epoch: string; v: Record<string, number> | null; versionChanges?: Record<string, number>; parts: Record<string, unknown> };
// The same session can carry peer calls and a relay follow at the same time.
type SyncAttempt = { session: Session; peer: PeerClient | null; onNews?: (news: SyncNews) => void };
class Retry extends Error {}
class SessionExpired extends Retry {}
class PeerFallback extends Retry {
  readonly beforeSend: boolean;
  constructor(beforeSend = false) {
    super("Peer fallback");
    this.beforeSend = beforeSend;
  }
}

// Signaling and non-streaming screen admin calls always ride the base session transport, never peer.
const PEER_SCREEN_METHODS = new Set(["info", "tab", "frame", "input", "stop"]);
function isBaseOnlyMethod(method: string): boolean {
  if (method.startsWith("link.peer.")) return true;
  if (method.startsWith("link.screen.") && !method.startsWith("link.screen.video.") && !PEER_SCREEN_METHODS.has(method.slice(12))) return true;
  return false;
}
const DEFAULT_PEER_RETRY_MS = 15_000;
const DEFAULT_PEER_MAX_RETRY_MS = 30 * 60_000;

// A dropped reply doesn't tell us whether the computer already acted. Only these reads can be
// sent again after a transport failure. A new method needs an explicit entry to be replayed.
const REPLAYABLE_READS = new Set([
  "link.sync", "link.messages", "link.step", "link.devices.list", "link.team.get",
]);

// Same preview as the host. The portable client is bundled independently of the host modules.
function reasoningPreview(items: ReasoningView["items"], botId?: string) {
  const tail = [];
  let remaining = 4000;
  for (let index = items.length - 1; index >= 0 && remaining; index--) {
    const item = items[index];
    if (!item.text || (botId && item.botId !== botId)) continue;
    if (tail.length) {
      const separator = "\n\n".slice(-remaining);
      tail.push(separator);
      remaining -= separator.length;
      if (!remaining) break;
    }
    const suffix = item.text.slice(-remaining);
    tail.push(suffix);
    remaining -= suffix.length;
  }
  return tail.reverse().join("");
}

type RowPatch<T> = { base: number; set?: T[]; remove?: string[]; order?: string[] };
type RunStepPatch = RowPatch<Step> & { patch: "steps"; run: string; metadata?: Omit<Run, "steps"> };
type RunSummaryPatch = RowPatch<RunSummary> & { patch: "summaries" };
type ChatSummaryPatch = RowPatch<ChatSummary> & { patch: "chats" };
type ChatPagePatch = {
  patch: "chat";
  base: number;
  from: number;
  total: number;
  set?: { at: number; message: Message }[];
  append?: Message[];
  runs?: Omit<RowPatch<Run>, "base">;
  todos?: Todo[] | null;
  pane?: ChatPane | null;
};

function patchedRows<T extends { id: string }>(held: T[], patch: Omit<RowPatch<T>, "base">): T[] | null {
  if (!patch.set?.length && !patch.remove?.length && !patch.order) return held;
  const byId = new Map(held.map(row => [row.id, row]));
  for (const id of patch.remove ?? []) if (!byId.delete(id)) return null;
  for (const row of patch.set ?? []) byId.set(row.id, row);
  if (!patch.order) return [...byId.values()];
  if (patch.order.length !== byId.size || new Set(patch.order).size !== byId.size || patch.order.some(id => !byId.has(id))) return null;
  return patch.order.map(id => byId.get(id)!);
}

/** Reconstruct the phone's existing run shape, retaining references to all untouched steps. */
function patchedRun(held: Run, patch: RunStepPatch): Run | null {
  if (held.id !== patch.run || held.status !== "Working" || !Array.isArray(held.steps)) return null;
  if (patch.metadata && (patch.metadata.id !== held.id || patch.metadata.chatId !== held.chatId || patch.metadata.status !== "Working")) return null;
  const steps = patchedRows(held.steps, patch);
  return steps && { ...(patch.metadata ?? held), steps };
}

/** Reconstruct a watched chat's page from a patch, retaining references to untouched messages and runs. */
function patchedChatPage(held: ChatDetail, patch: ChatPagePatch): ChatDetail | null {
  if (!Number.isInteger(patch.from) || !Number.isInteger(patch.total) || patch.from < held.from || patch.total < held.total) return null;
  const shift = patch.from - held.from;
  if (shift < 0 || shift > held.messages.length) return null;
  const messages = held.messages.slice(shift);
  if (patch.set !== undefined) {
    if (!Array.isArray(patch.set)) return null;
    for (const entry of patch.set) {
      if (!entry || !Number.isInteger(entry.at) || entry.at < patch.from || entry.at >= patch.from + messages.length) return null;
      messages[entry.at - patch.from] = entry.message;
    }
  }
  if (patch.append !== undefined) {
    if (!Array.isArray(patch.append)) return null;
    messages.push(...patch.append);
  }
  if (patch.from + messages.length !== patch.total) return null;
  const runs = patch.runs ? patchedRows(held.runs, patch.runs) : held.runs;
  if (!runs) return null;
  const todos = Object.hasOwn(patch, "todos") ? (patch.todos ?? undefined) : held.todos;
  const pane = Object.hasOwn(patch, "pane") ? (patch.pane ?? undefined) : held.pane;
  return {
    id: held.id,
    ...(held.activeFork !== undefined && { activeFork: held.activeFork }),
    ...(held.layout !== undefined && { layout: held.layout }),
    from: patch.from,
    total: patch.total,
    messages,
    runs,
    ...(todos !== undefined && { todos }),
    ...(pane !== undefined && { pane }),
  };
}

type PreviewSource = { run: string; botId?: string };
type AnswerPart = { answerId?: string; segmentId?: string };
function answerPart(part?: AnswerPart) {
  if (typeof part?.answerId !== "string" || typeof part.segmentId !== "string" || !part.answerId || !part.segmentId) return;
  return { answerId: part.answerId, segmentId: part.segmentId };
}
type HeldText = AnswerPart & { id: string; stream: string; thinking: string; preview?: PreviewSource };
type Append = { from: number; add: string };
type TextDelta = AnswerPart & { id: string; stream: Append; thinking: Append; preview?: PreviewSource };

/** Whole-part names safe to acknowledge from a persisted cold-resume checkpoint. */
const RESUMABLE_PARTS = new Set([
  "bots", "chats", "settings", "spaces", "sections", "chatSections", "projects",
]);

/**
 * A persisted per-host sync baseline for cold resume: the host `epoch` it belongs to, the exact
 * part versions (`have`) whose complete, unmodified values the caller already holds, and the raw
 * `chats` delta baseline when `chatSummaryDeltas` was negotiated.
 */
export type LinkResumeState = {
  epoch: string;
  have: Record<string, number>;
  /** True when the saved `chats` rows came from a `chat-summary-deltas-v1` session (lean rows without `context`). */
  chatSummaryDeltas?: boolean;
  /** Raw host `chats` rows at `have.chats`, required to resume `chats` when `chatSummaryDeltas` is enabled. */
  chatRows?: ChatSummary[];
};

/** Authoritative epoch and version metadata delivered with each live `onParts` batch. */
export type SyncBatchInfo = {
  epoch: string;
  versions: Record<string, number>;
  /** True on the first live batch that resumed against a seeded cold-start checkpoint on the same epoch. */
  resumed: boolean;
  /** The exact part names acknowledged from that checkpoint (omitted from `parts` when unchanged). */
  resumedKeys: ReadonlyArray<string>;
  /** True when `chat-summary-deltas-v1` is active on this session. */
  chatSummaryDeltas: boolean;
};

export type LinkOptions = {
  /** Asked before each call. Rejecting holds the call: nothing is sent. */
  permit?: (method: string, args: readonly unknown[]) => Promise<void> | void;
  /** Opt in to boolean live indicators and expanded text:<chatId> parts for watched chats. */
  streamAppends?: boolean;
  /** Request detailed reasoning only for explicit consumers, independently of reply streaming. */
  separateThinking?: boolean;
  /**
   * Ask for steps without their long input and output ("step-details-v1"): such a step says
   * `more: true`, and `link.step` reads it when it is opened. A computer without it sends them whole.
   */
  lightSteps?: boolean;
  /** Negotiate incremental working-run steps with a compatible host. Requires lightSteps. */
  runStepDeltas?: boolean;
  /** Receive keyed edits to the visible run summary list ("run-summary-deltas-v1"). */
  runSummaryDeltas?: boolean;
  /**
   * Receive keyed edits to the chat list ("chat-summary-deltas-v1"). Its rows then come without
   * `context`: a watched chat's comes alone in "context:<id>". A computer without it sends whole rows.
   */
  chatSummaryDeltas?: boolean;
  /**
   * Receive incremental updates to watched chat pages ("chat-page-deltas-v1") and retain a bounded
   * LRU of recently visited page baselines so re-opening an active chat pulls only new deltas.
   */
  chatPageDeltas?: boolean;
  /**
   * Reports whether the consumer's store still holds the chat's page for `chatId` (raw host ID).
   * Prevents re-acknowledging a retained page version after the store evicted or cleared that chat.
   */
  hasChatPage?(chatId: string): boolean;
  /**
   * Optional persisted baseline from a previous launch for this pairing (`serverId` + `deviceId`).
   * Applied only when the host's session `epoch` matches; an epoch change drops it and syncs full state.
   */
  resume?: LinkResumeState | null;
  fetch: FetchLike;
  /** Parts that changed on the computer, by name. A chat's detail is "chat:<id>", its running turn "run:<id>". */
  onParts(parts: Record<string, unknown>, info?: SyncBatchInfo): void;
  onState(state: LinkState): void;
  /** Each failed attempt while offline, even when the state stayed the same. */
  onUnreachable?(): void;
  /** The computer reported the addresses it can be reached on now. */
  onHosts?(hosts: string[]): void;
  /** How the phone is connected changed: null while there is no session. */
  onRoute?(route: LinkRoute | null): void;
  /** Active wire transport changed ("direct", "peer", "relay", or null). */
  onTransport?(transport: LinkTransport | null): void;
  /** Optional WebRTC peer transport ("peer-v1"); `false` or omitted keeps relay-only away from LAN. */
  peer?: PeerOptions | false;
  /** While connected through the relay, the first wait before looking for a direct address (default 5 s). Each wait after doubles. */
  probeMs?: number;
  /** The longest wait between direct probes (default 60 s). */
  probeMaxMs?: number;
  /** Check an existing relay socket for this computer without opening a new one. */
  check?(entry: string): void;
  /** After a wake, how long the first answer may take before the path is given up (default 4 s). */
  wakeMs?: number;
  /** Spread speculative relay opens across a unified pool. Calls and immediate failures never wait. */
  hedgeOffsetMs?: number;
  /** Each time a sync came back: the phone is in step with the computer now. */
  onSync?(): void;
  /**
   * How a reply's text comes on this route (default "live", as it is written; true is "live" too). "whole" or
   * false sends `text: false` ("text-streaming-off-v1"): the indicators stay and the reply comes whole when it
   * ends. "chunks" sends `text: "chunks"` ("text-chunks-v1"): the reply's text comes after whole words a few
   * times a second, the first words at once (older computers: whole sentences every couple of seconds), or
   * whole from a computer without that. Read on each sync; call `textStreamingChanged`
   * when the answer may have changed.
   */
  textStreaming?(route: LinkRoute): boolean | TextMode;
};

/** After a direct stream failed, how long the phone polls before it tries one again. */
const STREAM_RETRY_MS = 5 * 60_000;
/** How a reply's text is followed: as it is written, in whole words now and then, or whole when it ends. */
export type TextMode = "live" | "chunks" | "whole";

const WAITS = [400, 1000, 2000, 4000, 8000, 15000];
/** How long a direct address that answered and then failed is left out, when there is a relay to use. */
const DISTRUST_MS = 10 * 60_000;
/** How long a direct probe waits for its hello. Longer than the first look's 1.5 s: nobody waits on it. */
const PROBE_HELLO_MS = 3000;

/** Bounded LRU of retained chat page baselines per client for zero-byte or delta re-opens. */
const MAX_CHAT_PAGE_BASES = 12;

export class LinkClient {
  state: LinkState = "connecting";
  private session: Session | null = null;
  private opening: { result: Promise<Session>; controller: AbortController; forCall: boolean } | null = null;
  private epoch = "";
  private texts = new Map<string, HeldText>();
  private reasonings = new Map<string, ReasoningView>();
  private supportsAppends: boolean | undefined;
  private supportsReasoning: boolean | undefined;
  private supportsStepDeltas: boolean | undefined;
  private supportsSummaryDeltas: boolean | undefined;
  private taskBase?: { version: number; rows: BotTask[] };
  private summaryBase?: { version: number; rows: RunSummary[] };
  private supportsChatDeltas: boolean | undefined;
  private chatBase?: { version: number; rows: ChatSummary[] };
  private supportsChatPageDeltas: boolean | undefined;
  private chatPageBases = new Map<string, { version: number; detail: ChatDetail }>();
  private runBases = new Map<string, { version: number; run: Run }>();
  private receivedFullLive = false;
  /** What the last sync asked for, as the option said it and as it was sent. */
  private sentMode: TextMode = "live";
  private sentText: TextMode = "live";
  private supportsPush = false;
  /** Whether the computer streams a follow on a direct address ("sync-stream-v1"), once it has said. */
  private supportsStream = false;
  /** Whether the computer supports optional WebRTC peer transport ("peer-v1"), once it has said. */
  private supportsPeer = false;
  /** Until when a direct follow is not tried: a stream that could not open or went silent polls instead. */
  private streamOffUntil = 0;
  // A queued peer watch cannot retire the host's previous base-route follow until it arrives.
  private baseFollow: SyncAttempt | null = null;
  /** Active wire transport for the current session ("direct", "peer", "relay", or null). */
  transport: LinkTransport | null = null;
  private readonly directWaiters = new Set<() => void>();
  peerState: PeerState = "idle";
  private activePeer: { session: Session; peer: PeerClient; unsub: () => void } | null = null;
  private peerNegotiating: { session: Session; controller: AbortController } | null = null;
  private peerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private peerRetryAfter = 0;
  private peerFailures = 0;
  private peerRetryMs = DEFAULT_PEER_RETRY_MS;
  private peerMaxRetryMs = DEFAULT_PEER_MAX_RETRY_MS;
  /** Whether the computer sends text in chunks ("text-chunks-v1"), once it has said. */
  private supportsChunks: boolean | undefined;
  private supportsTextWatch = false;
  private supportsTextVersions = false;
  private have: Record<string, number> = {};
  /** Seeded cold-resume baseline awaiting the first live sync batch on the matching epoch. */
  private pendingResume: { epoch: string; keys: string[]; chatSummaryDeltas: boolean } | null = null;
  private hasLiveSync = false;
  private watching: string[] = [];
  private keptPage?: string;
  private replyChats: string[] = [];
  private reasoningWatching: string[] = [];
  private running = false;
  // A late answer belongs to the lifetime that asked, even after a stop and restart.
  private lifetime: object | null = {};
  private poll: AbortController | null = null;
  private wakeUp: (() => void) | null = null;
  private deviceKey: Uint8Array;
  /** How the current session reaches the computer. */
  route: LinkRoute | null = null;
  private probing: { session: Session; controller: AbortController } | null = null;
  private relayOpenMs?: number;
  /** Direct addresses that answered the hello and then failed to open a session, and until when to leave them be. */
  private distrusted = new Map<string, number>();
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private probeLedger: ResourceHandle | undefined;
  private probeDelay: number;
  private readonly probeMs: number;
  private readonly probeMaxMs: number;
  /** Set by a wake: the path in use may have died while the phone was away, so the next sync proves it quickly. */
  private wakeCheck: { started: number; deadline?: number; ready: Promise<boolean>; finish(verified: boolean): void } | null = null;
  /** Set by `rest`: the app is in the background, so nothing is followed until `wake`. */
  private resting = false;

  constructor(
    private pairing: Pairing,
    private options: LinkOptions,
  ) {
    this.deviceKey = deviceKeyOf(pairing);
    this.probeMs = options.probeMs ?? 5_000;
    this.probeMaxMs = Math.max(this.probeMs, options.probeMaxMs ?? 60_000);
    this.probeDelay = this.probeMs;
    this.seedResume(options.resume);
  }

  /**
   * The host's current epoch, authoritative part versions, and chat-delta negotiation state for
   * persisting a cold-resume checkpoint. Returns null until a live sync has succeeded.
   */
  checkpoint(): { epoch: string; versions: Record<string, number>; chatSummaryDeltas: boolean } | null {
    if (!this.hasLiveSync || !this.epoch || !Object.keys(this.have).length) return null;
    return {
      epoch: this.epoch,
      versions: { ...this.have },
      chatSummaryDeltas: this.supportsChatDeltas === true && this.options.chatSummaryDeltas === true,
    };
  }

  private seedResume(resume: LinkResumeState | null | undefined) {
    if (!resume || typeof resume.epoch !== "string" || !resume.epoch || resume.epoch.length > 64) return;
    if (!resume.have || typeof resume.have !== "object" || Array.isArray(resume.have)) return;
    const wantChatDeltas = this.options.chatSummaryDeltas === true;
    const have: Record<string, number> = {};
    let chatBase: { version: number; rows: ChatSummary[] } | undefined;
    for (const [key, version] of Object.entries(resume.have)) {
      if (!RESUMABLE_PARTS.has(key) || !Number.isSafeInteger(version) || version <= 0) continue;
      if (key === "chats") {
        if (Boolean(resume.chatSummaryDeltas) !== wantChatDeltas) continue;
        if (wantChatDeltas) {
          if (!Array.isArray(resume.chatRows) || !resume.chatRows.every((row) => row && typeof row.id === "string" && row.id.length > 0)) continue;
          chatBase = { version, rows: resume.chatRows };
        }
      }
      have[key] = version;
    }
    const keys = Object.keys(have);
    if (!keys.length) return;
    this.epoch = resume.epoch;
    this.have = have;
    this.chatBase = chatBase;
    this.pendingResume = { epoch: resume.epoch, keys, chatSummaryDeltas: Boolean(chatBase) };
  }

  private get peerConfig(): PeerOptions | null {
    const peer = this.options.peer;
    if (!peer || peer.enabled === false || !peer.adapter) return null;
    return peer;
  }

  private setTransport(next: LinkTransport | null) {
    if (this.transport === next) return;
    this.transport = next;
    if (next === "direct" || next === "peer") this.wakeUploads();
    this.options.onTransport?.(next);
  }

  private wakeUploads() {
    for (const wake of this.directWaiters) wake();
  }

  /** A new upload waits only for current connection attempts. A paused one waits for reconnection. */
  private waitForDirect(signal?: AbortSignal, preflight?: Session) {
    return new Promise<void>(resolve => {
      const check = () => {
        const connected = this.transport === "direct" || this.transport === "peer";
        const pending = !preflight || this.probing?.session === preflight || this.peerNegotiating?.session === preflight;
        if (!connected && pending && !signal?.aborted && this.lifetime && this.state !== "revoked") return;
        this.directWaiters.delete(check);
        signal?.removeEventListener("abort", check);
        resolve();
      };
      this.directWaiters.add(check);
      signal?.addEventListener("abort", check);
      check();
    });
  }

  private setPeerState(next: PeerState) {
    if (this.peerState === next) return;
    this.peerState = next;
    this.peerConfig?.onState?.(next);
  }

  private syncTransport() {
    const next: LinkTransport | null = !this.session
      ? null
      : this.route === "direct"
        ? "direct"
        : this.peerFor(this.session)
          ? "peer"
          : "relay";
    this.setTransport(next);
  }

  private clearPeerRetry() {
    if (this.peerRetryTimer) {
      clearTimeout(this.peerRetryTimer);
      this.peerRetryTimer = undefined;
    }
  }

  // The relay is already carrying updates. After two quick retries, let a network
  // change, explicit retry or long cooldown trigger another optional upgrade.
  private backOffPeer(disabled = false) {
    const delay = disabled || this.peerFailures >= 2
      ? this.peerMaxRetryMs
      : Math.min(this.peerRetryMs * 2 ** this.peerFailures, this.peerMaxRetryMs);
    this.peerFailures++;
    this.peerRetryAfter = Date.now() + delay;
    this.setPeerState("failed");
    this.syncTransport();
    if (!disabled) this.schedulePeerRetry();
  }

  private schedulePeerRetry() {
    if (this.peerRetryTimer) return;
    if (!this.running || this.resting || !this.session || this.route !== "relay" || !this.supportsPeer || !this.peerConfig) return;
    if (this.activePeer || this.peerNegotiating) return;
    const delay = Math.max(0, this.peerRetryAfter - Date.now());
    this.peerRetryTimer = setTimeout(() => {
      this.peerRetryTimer = undefined;
      this.maybeUpgradePeer(this.session);
    }, delay);
    if (typeof this.peerRetryTimer === "object" && this.peerRetryTimer && "unref" in this.peerRetryTimer) {
      (this.peerRetryTimer as { unref?: () => void }).unref?.();
    }
  }

  private peerFor(session: Session) {
    return this.activePeer?.session === session && this.activePeer.peer.open ? this.activePeer.peer : null;
  }

  private closePeer(reason: string) {
    this.clearPeerRetry();
    if (this.peerNegotiating) {
      const pending = this.peerNegotiating;
      this.peerNegotiating = null;
      pending.controller.abort();
    }
    if (this.activePeer) {
      const current = this.activePeer;
      this.activePeer = null;
      current.unsub();
      current.peer.close(reason, true);
    }
    this.setPeerState("idle");
    this.syncTransport();
  }

  private handlePeerDrop(peer: PeerClient) {
    if (this.activePeer?.peer !== peer) return;
    count("linkPeerDrops");
    const current = this.activePeer;
    this.activePeer = null;
    current.unsub();
    this.backOffPeer();
  }

  private maybeUpgradePeer(session: Session | null = this.session) {
    if (!this.running || this.resting || !session || this.session !== session) return;
    // Direct LAN/tailnet is always preferred; peer only upgrades a relay session.
    if (routeOf(session) !== "relay" || !this.supportsPeer) return;
    if (this.peerFor(session)) return;
    if (this.peerNegotiating?.session === session) return;
    // Loading native WebRTC during a silent push or LAN startup consumes the sync budget.
    const cfg = this.peerConfig;
    if (!cfg) return;
    if (!this.peerRetryAfter) {
      this.peerRetryMs = cfg.retryMs ?? DEFAULT_PEER_RETRY_MS;
      this.peerMaxRetryMs = Math.max(this.peerRetryMs, cfg.maxRetryMs ?? DEFAULT_PEER_MAX_RETRY_MS);
      this.peerFailures = 0;
    }
    if (Date.now() < this.peerRetryAfter) {
      this.schedulePeerRetry();
      return;
    }
    void this.upgradePeer(session, this.lifetime, cfg);
  }

  private async upgradePeer(session: Session, lifetime: object | null, cfg: PeerOptions) {
    if (!lifetime || !cfg.adapter) return;
    const controller = new AbortController();
    this.peerNegotiating = { session, controller };
    this.clearPeerRetry();
    count("linkPeerAttempts");
    this.setPeerState("connecting");
    let verifying = false;
    try {
      const peer = await PeerClient.connect({
        adapter: cfg.adapter,
        relayHost: relayHostOf(session.host),
        options: cfg,
        signal: controller.signal,
        signaling: {
          config: (sig) => this.request<PeerConfigResponse>("link.peer.config", [], 8_000, sig, session, undefined, true),
          offer: (input, sig) => this.request<PeerOfferResponse>("link.peer.offer", [input], 12_000, sig, session, undefined, true),
          candidate: (input, sig) => this.request<PeerCandidateResponse>("link.peer.candidate", [input], 8_000, sig, session, undefined, true),
          close: (input) => this.request("link.peer.close", [input], 4_000, undefined, session, undefined, true),
        },
      });
      // SCTP open is not proof that the paired host can answer a sealed request on this path.
      verifying = true;
      try {
        const proof = await this.request<PeerConfigResponse>("link.peer.config", [], 2500, controller.signal, session, undefined, false, peer);
        if (!proof.enabled || !peer.open) throw new PeerDisabledError("Peer path unavailable");
      } catch (error) {
        peer.close("verification-failed");
        throw error;
      }
      if (this.peerNegotiating?.controller === controller) this.peerNegotiating = null;
      if (this.lifetime !== lifetime || !this.running || this.resting || this.session !== session || routeOf(session) !== "relay" || controller.signal.aborted) {
        peer.close("superseded", true);
        return;
      }
      this.peerFailures = 0;
      this.peerRetryAfter = 0;
      const unsub = peer.onClose(() => this.handlePeerDrop(peer));
      this.activePeer = { session, peer, unsub };
      count("linkPeerUpgrades");
      this.setPeerState("open");
      this.syncTransport();
      // Move the waiting relay follow onto the open WebRTC DataChannel immediately.
      if (this.wakeCheck === null) this.poll?.abort();
    } catch (error) {
      if (this.peerNegotiating?.controller === controller) this.peerNegotiating = null;
      if (this.lifetime !== lifetime || !this.running || this.resting || this.session !== session || controller.signal.aborted) return;
      if (verifying) count("linkPeerProofFailures");
      else if (error instanceof Error && error.name === "AbortError") count("linkPeerTimeouts");
      else count("linkPeerSetupFailures");
      this.backOffPeer(error instanceof PeerDisabledError);
    } finally {
      this.wakeUploads();
    }
  }

  /** Starts following the computer. Keeps trying while it can't be reached. */
  start({ resting = false }: { resting?: boolean } = {}) {
    if (this.running) return;
    this.running = true;
    this.resting = resting;
    this.lifetime ??= {};
    this.scheduleProbe();
    void this.follow(this.lifetime);
  }
  private endPush() {
    const follow = this.baseFollow;
    if (!follow) return;
    this.baseFollow = null;
    void this.request("link.unfollow", [], 4000, undefined, follow.session, undefined, true).catch(() => {});
  }

  stop() {
    this.endPush();
    this.closePeer("stop");
    this.running = false;
    this.finishWake();
    this.lifetime = null;
    this.wakeUploads();
    this.cancelFollowOpen();
    this.opening = null;
    this.probing?.controller.abort();
    this.probing = null;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeLedger?.release();
    this.probeLedger = undefined;
    this.probeDelay = this.probeMs;
    this.poll?.abort();
    this.wakeUp?.();
    this.session = null;
    this.setRoute(null);
    this.syncTransport();
  }
  /**
   * Try again now: the app came to the front, the network changed, or the user tapped refresh. The
   * path in use is not trusted after that. The next sync asks for an answer at once and gives it a
   * few seconds; when none comes the session is dropped and the computer is looked for afresh, on
   * every address. So a phone that was away comes back in seconds, not when a 40-second wait runs
   * out.
   */
  wake(reason?: "network" | "retry") {
    if (!this.lifetime) return;
    // On another network, or a manual retry, an address that failed gets a fresh try.
    if (reason === "network" || reason === "retry") {
      this.distrusted.clear();
      this.relayOpenMs = undefined;
      this.clearPeerRetry();
      this.peerFailures = 0;
      this.peerRetryAfter = 0;
    }
    if (reason === "network" && (this.activePeer || this.peerNegotiating)) {
      this.closePeer("network-change");
    }
    // A manual retry while offline shows as connecting again until the next attempt settles.
    if (reason === "retry" && this.state === "offline") this.setState("connecting");
    // A burst of lifecycle events must not keep aborting the check and moving its deadline.
    if (this.wakeCheck) return;
    this.resting = false;
    this.probeDelay = this.probeMs;
    let finish!: (verified: boolean) => void;
    const ready = new Promise<boolean>(resolve => { finish = resolve; });
    this.wakeCheck = { started: Date.now(), ready, finish };
    // A previous relay socket can outlive its session, even after a switch to direct.
    // Only check this pairing's rooms. Other computers share the transport.
    for (const host of new Set(this.pairing.hosts)) if (isRelayHost(host)) this.options.check?.(host);
    this.wakeUp?.();
    // The waiting sync may be on a path that just died (the phone left the network).
    this.poll?.abort();
    if (this.route === "relay") void this.probeDirect(false);
    else this.scheduleProbe();
  }
  /** Someone waits for this computer: the pause before the next try ends now. A try that is under way goes on. */
  hurry() {
    if (!this.resting) this.wakeUp?.();
  }
  private finishWake(verified = false) {
    this.wakeCheck?.finish(verified);
    this.wakeCheck = null;
  }
  /**
   * The app went to the background: stop following (no waiting request, no probe) until `wake`.
   * A phone in the background does no work for the link; calls made meanwhile still go through.
   */
  rest() {
    if (!this.lifetime || this.resting) return;
    this.endPush();
    this.resting = true;
    this.probing?.controller.abort();
    this.finishWake();
    this.closePeer("rest");
    this.cancelFollowOpen();
    this.probing = null;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeLedger?.release();
    this.probeLedger = undefined;
    this.poll?.abort();
    // Clear any pending reconnect backoff timer immediately so the follow loop parks at rest.
    this.wakeUp?.();
  }
  /**
   * An address for this computer that was found another way (it announced itself on the network).
   * It is tried first from now on, saved, and the link looks again at once. The computer still
   * has to prove who it is at that address, as at any other.
   */
  learn(host: string) {
    if (!this.lifetime || isRelayHost(host)) return;
    if (this.pairing.hosts[0] === host) {
      if (this.state !== "online") this.wake();
      else {
        this.probeDelay = this.probeMs;
        this.scheduleProbe();
      }
      return;
    }
    const hosts = mergeHosts(host, undefined, this.pairing.hosts, 8);
    this.pairing = { ...this.pairing, hosts };
    this.distrusted.delete(host);
    this.options.onHosts?.(hosts);
    this.wake();
  }
  /** The chats whose messages and running turn should be kept in step (the open ones). */
  watch(chatIds: string[], keptPage?: string, replyChats = chatIds) {
    const next = [...new Set(chatIds)].sort();
    const replies = next.filter((id) => replyChats.includes(id));
    const watchChanged = next.join("\n") !== this.watching.join("\n");
    const keptChanged = keptPage !== this.keptPage;
    const repliesChanged = replies.join("\n") !== this.replyChats.join("\n");
    if (!watchChanged && !keptChanged && !repliesChanged) return;
    this.replyChats = replies;
    this.keptPage = keptPage;
    if (watchChanged) this.watching = next;
    if (this.options.streamAppends && this.supportsAppends) delete this.have.live;
    // Do not abort an in-flight quick wake check when the watched chat set already matches:
    // it completes immediately with the page deltas and the following stream picks up `replyChats`.
    if (watchChanged || keptChanged || this.wakeCheck === null) this.poll?.abort();
  }
  /** Requests detailed reasoning for these chats even when reply text is whole/off. */
  watchReasoning(chatIds: string[]) {
    const next = [...new Set(chatIds)].filter((id) => id.length > 0 && id.length <= 128).sort().slice(0, 4);
    if (next.join("\n") === this.reasoningWatching.join("\n")) return;
    this.reasoningWatching = next;
    this.poll?.abort();
  }
  /** The choice behind `textStreaming` changed: a waiting sync that asked otherwise asks again. */
  textStreamingChanged() {
    if (this.session && this.textFor(this.session) !== this.sentMode) this.poll?.abort();
  }
  private textFor(session: Session): TextMode {
    const mode = this.options.textStreaming?.(routeOf(session)!) ?? "live";
    return mode === true ? "live" : mode === false ? "whole" : mode;
  }

  /** Sets the session and reports how it connects. */
  private useSession(session: Session | null) {
    // A concurrent call can renew the session while the old follow is still waiting.
    if (this.session && this.session !== session) this.poll?.abort();
    if (this.baseFollow && this.baseFollow.session !== session) this.endPush();
    if ((this.activePeer && this.activePeer.session !== session) || (this.peerNegotiating && this.peerNegotiating.session !== session)) {
      this.closePeer("session-change");
    }
    this.session = session;
    this.setRoute(routeOf(session));
    this.syncTransport();
  }

  private setRoute(route: LinkRoute | null) {
    if (this.route === route) return;
    this.route = route;
    if (route === "direct") this.probeDelay = this.probeMs;
    this.scheduleProbe();
    this.options.onRoute?.(route);
  }

  private scheduleProbe() {
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeLedger?.release();
    this.probeLedger = undefined;
    if (this.running && !this.resting && this.route === "relay" && this.probing?.session !== this.session) {
      this.probeLedger = trackResource("timer", "LinkClient:probe", "relay-to-direct", this.pairing.serverId);
      this.probeTimer = setTimeout(() => {
        this.probeLedger?.bump();
        this.probeLedger?.release();
        this.probeLedger = undefined;
        void this.probeDirect();
      }, this.probeDelay);
    }
  }

  /**
   * Keep following over the relay until a direct session opens. A public hello alone is not proof
   * that the path works. Calls already in flight finish on their original session.
   */
  async probeDirect(backOff = true): Promise<boolean> {
    const seen = this.session;
    // Shortcuts open a session for individual calls without starting a background follow.
    if (!this.lifetime || (backOff && !this.running) || this.resting || !seen || this.probing?.session === seen || routeOf(seen) !== "relay") return false;
    const probe = { session: seen, controller: new AbortController() };
    this.probing = probe;
    const current = () => !probe.controller.signal.aborted && this.probing === probe && this.session === seen && !this.opening;
    clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    this.probeLedger?.release();
    this.probeLedger = undefined;
    // Keep this wait if a direct hello answers but the next session still needs the relay.
    if (backOff) this.probeDelay = Math.min(this.probeDelay * 2, this.probeMaxMs);
    try {
      const direct = this.trusted(this.pairing.hosts.filter((host) => !isRelayHost(host)));
      if (!direct.length || this.activePeer?.peer.hasActiveCalls) return false;
      const started = Date.now();
      const { host } = await findHost(this.options.fetch, direct, { serverId: this.pairing.serverId, serverKey: this.pairing.serverKey }, PROBE_HELLO_MS, undefined, probe.controller.signal);
      if (!current()) return false;
      const candidate = await this.handshake(host, 4000, probe.controller.signal);
      if (!current() || this.activePeer?.peer.hasActiveCalls) return false;
      // A healthy relay beats a badly degraded direct route. During recovery, take any working path.
      if (backOff && !this.directWaiters.size && !this.wakeCheck && this.relayOpenMs !== undefined && Date.now() - started > Math.max(500, 2 * this.relayOpenMs)) return false;
      this.adopt(candidate);
      this.wakeUp?.();
      return true;
    } catch {
      return false;
    } finally {
      if (this.probing === probe) {
        this.probing = null;
        if (this.running && this.session === seen && !this.resting) this.scheduleProbe();
      }
      this.wakeUploads();
    }
  }

  private setState(state: LinkState) {
    if (this.state === state) return;
    this.state = state;
    if (state === "revoked") this.wakeUploads();
    this.options.onState(state);
  }

  private cancelFollowOpen() {
    // An explicit call (including a background upload) can share the follow's handshake.
    if (this.opening && !this.opening.forCall) {
      this.opening.controller.abort();
      this.opening = null;
    }
  }

  private async openSession(forCall = false): Promise<Session> {
    const lifetime = this.lifetime;
    // A stopped client opens nothing more: the phone has moved on to another computer, or to none.
    if (!lifetime) throw new LinkError("offline", "Your computer can't be reached right now.");
    if (this.session) return this.session;
    if (this.opening) {
      if (forCall) this.opening.forCall = true;
      return this.opening.result;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const result = (async () => {
      const { pairing } = this;
      const relays = pairing.hosts.filter(isRelayHost);
      // With a relay to fall back on, an address that let the phone down a moment ago is left out.
      // When the relay was the last route that worked (it is saved first), it goes first here too,
      // so findHost asks it at once while the direct addresses still race.
      const directHosts = this.trusted(pairing.hosts.filter((entry) => !isRelayHost(entry)));
      const direct = () => this.connectRoute(relays.length ? directHosts : pairing.hosts, signal, !!relays.length);
      const relay = () => this.connectRoute(relays, signal);
      const candidate = !relays.length ? await direct() : !directHosts.length ? await relay()
        : await raceRoutes(direct(), relay, (isRelayHost(pairing.hosts[0]) ? 0 : RELAY_HEAD_START_MS) + (forCall ? 0 : this.options.hedgeOffsetMs ?? 0), signal);
      if (!signal.aborted && this.lifetime === lifetime) this.adopt(candidate);
      return candidate.session;
    })().finally(() => {
      controller.abort();
      if (this.opening?.controller === controller) this.opening = null;
    });
    this.opening = { result, controller, forCall };
    return result;
  }

  /** The direct addresses that have not just failed to open a session. */
  private trusted(direct: string[]): string[] {
    const now = Date.now();
    for (const [host, until] of this.distrusted) if (until <= now) this.distrusted.delete(host);
    return direct.filter((host) => !this.distrusted.has(host));
  }

  private async connectRoute(hosts: string[], signal: AbortSignal, hasFallback = false) {
    const lifetime = this.lifetime;
    const started = Date.now();
    const { serverId, serverKey } = this.pairing;
    const { host } = await findHost(this.options.fetch, hosts, { serverId, serverKey }, hasFallback ? 1500 : undefined, undefined, signal);
    if (signal.aborted) throw new Error("The connection was cancelled");
    try {
      const candidate = await this.handshake(host, hasFallback ? 4000 : 10_000, signal);
      if (!signal.aborted && this.lifetime === lifetime) {
        const elapsed = Math.max(0, Date.now() - started);
        const relay = isRelayHost(host);
        if (relay) this.relayOpenMs = elapsed;
        count(relay ? "linkRelayOpens" : "linkDirectOpens");
        count(relay ? "linkRelayOpenMs" : "linkDirectOpenMs", elapsed);
      }
      return candidate;
    } catch (error) {
      if (hasFallback && !signal.aborted && this.lifetime === lifetime && !(error instanceof LinkError && error.code === "revoked")) {
        this.distrusted.set(host, Date.now() + DISTRUST_MS);
      }
      throw error;
    }
  }

  private hedgeWake(session: Session, started: number, poll: AbortSignal) {
    const relays = this.pairing.hosts.filter(isRelayHost);
    if (isRelayHost(session.host) || !relays.length) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void this.connectRoute(relays, controller.signal).then(candidate => {
        if (controller.signal.aborted || this.session !== session || !this.wakeCheck) return;
        this.adopt(candidate);
      }, () => {
        // Only the active sync can declare the host unreachable.
        if (!controller.signal.aborted) count("linkHedgeFailures");
      });
    }, Math.max(0, started + RELAY_HEAD_START_MS + (this.options.hedgeOffsetMs ?? 0) - Date.now()));
    const cancel = () => {
      clearTimeout(timer);
      controller.abort();
      poll.removeEventListener("abort", cancel);
    };
    poll.addEventListener("abort", cancel);
    return cancel;
  }

  /** Authentication has no side effects until the caller confirms the connection is still wanted. */
  private async handshake(host: string, timeout: number, outer?: AbortSignal) {
    const { pairing } = this;
    const eph = newKeyPair();
    const nonce = randomBytes(16);
    const reply = await timed(timeout, outer, async (signal) => {
      const response = await this.options.fetch("http://" + host + PREFIX + "session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          device: pairing.deviceId,
          eph: b64u(eph.publicKey),
          box: box(this.deviceKey, { eph: b64u(eph.publicKey), nonce: b64u(nonce) }, "session:" + pairing.serverId),
        }),
        signal,
      });
      const body = (await response.json()) as { box?: string; error?: string };
      if (response.status === 403 && body.error === "unknown_device") throw new LinkError("revoked", "This phone was removed from " + pairing.name + ".");
      if (response.status === 403 && body.error === "profile_revoked") throw new LinkError("revoked", "This profile device is no longer active on " + pairing.name + ".");
      if (!response.ok || !body.box) throw new LinkError("protocol", "Your computer refused the connection.");
      return unbox<{ session: string; eph: string; nonce: string; epoch: string; hosts?: string[]; uploadOffsets?: boolean; directUploads?: boolean; syncPages?: number }>(this.deviceKey, body.box, "session-ok:" + pairing.serverId);
    });
    const salt = concat(nonce, unb64u(reply.nonce));
    const master = hkdf(concat(agree(eph.secretKey, unb64u(reply.eph)), this.deviceKey), salt, INFO.session);
    const session = { id: reply.session, toHost: hkdf(master, salt, INFO.toHost), toPhone: hkdf(master, salt, INFO.toPhone), seq: 0, pushCounter: 0, host, syncPages: reply.syncPages === 1, uploadOffsets: reply.uploadOffsets === true, directUploads: reply.directUploads === true && reply.uploadOffsets === true };
    return { session, epoch: reply.epoch, hosts: reply.hosts };
  }

  private adopt(candidate: { session: Session; epoch: string; hosts?: string[] }) {
    if (candidate.epoch !== this.epoch) {
      this.epoch = candidate.epoch;
      this.dropBaselines();
      this.supportsAppends = undefined;
      this.supportsReasoning = undefined;
      this.supportsStepDeltas = undefined;
      this.supportsSummaryDeltas = undefined;
      this.supportsChatDeltas = undefined;
      this.supportsChatPageDeltas = undefined;
      this.supportsPush = false;
      this.supportsStream = false;
      this.supportsPeer = false;
      this.supportsChunks = undefined;
      this.supportsTextVersions = false;
    }
    this.useSession(candidate.session);
    if (this.session === candidate.session && Array.isArray(candidate.hosts)) {
      const hosts = mergeHosts(candidate.session.host, candidate.hosts, this.pairing.hosts, 8);
      if (hosts.join() !== this.pairing.hosts.join()) {
        this.pairing = { ...this.pairing, hosts };
        this.options.onHosts?.(hosts);
      }
    }
  }

  private async request<T>(method: string, args: unknown[], timeout: number, signal: AbortSignal | undefined, session: Session, sync?: SyncAttempt, forceBase = false, candidate?: PeerClient): Promise<T> {
    if (signal?.aborted) throw new Error("The request was cancelled");
    const part = args[0];
    const directOnly = method === "link.upload" && !!part && typeof part === "object" && "totalBytes" in part && typeof part.totalBytes === "number" && part.totalBytes > RELAY_FILE_BYTES;
    if (directOnly && !session.directUploads) throw new LinkError("remote", UPDATE_UPLOAD_HOST);
    const seq = ++session.seq;
    const sealed = seal(session.toHost, seqNonce(seq), utf8(JSON.stringify({ m: method, a: args })), "rpc:" + session.id);
    const wire = concat(seqBytes(seq), sealed);
    const peer = sync ? sync.peer : candidate ?? (forceBase || isBaseOnlyMethod(method) ? null : this.peerFor(session));
    const onNews = sync?.onNews;
    let first = true;
    const body = await timed(timeout, signal, async (inner, renew) => {
      const onPart = onNews ? (part: Uint8Array) => {
        if (inner.aborted || this.session !== session) return;
        if (part.length < 24) throw new Retry();
        const view = new DataView(part.buffer, part.byteOffset, 8);
        const counter = view.getUint32(0) * 0x100000000 + view.getUint32(4);
        if (!Number.isSafeInteger(counter) || counter <= session.pushCounter || (!first && counter !== session.pushCounter + 1)) throw new Retry();
        const aad = "push:" + session.id + ":" + seq + ":" + (first ? "first" : "more");
        let news: SyncNews;
        try {
          count("linkMessages");
          count("linkBytes", part.length);
          const plain = measure("decryptMs", () => openText(session.toPhone, pushNonce(counter), part.subarray(8), aad));
          news = measure("parseMs", () => JSON.parse(plain));
        } catch {
          throw new Retry();
        }
        session.pushCounter = counter;
        first = false;
        renew();
        onNews(news);
      } : undefined;
      const sendBase = () => {
        // The same relay session can carry a verified peer. Guard both normal dispatch and
        // fallback after the peer declines a request, before any bytes reach the base socket.
        if (directOnly && isRelayHost(session.host)) throw new LinkError("offline", DIRECT_REQUIRED);
        if (sync?.onNews) this.baseFollow = sync;
        return this.options.fetch("http://" + session.host + PREFIX + "rpc", {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream", "x-botkins-session": session.id,
            ...(isRelayHost(session.host) && (method === "link.screen.frame" || method === "link.screen.video.read" || method === "artifacts.thumbnail") && { "x-botkins-priority": "screen" }),
          },
          body: wire,
          signal: inner,
          ...(onPart && { onPart }),
        });
      };
      let response: FetchResponse;
      if (peer) {
        try {
          response = await peer.request(session.id, wire, inner, onPart);
        } catch (error) {
          if (!(error instanceof PeerTransportError)) throw error;
          if (!peer.open) this.handlePeerDrop(peer);
          if (!error.beforeSend || candidate || inner.aborted) throw new PeerFallback(error.beforeSend);
          // The peer declined this request before enqueueing it. Keep the channel for its other calls.
          if (sync) sync.peer = null;
          if (sync?.onNews && error.drained) {
            // Restart only this follow, never the writes ahead of it or a newer watch.
            void error.drained.then(() => {
              if (inner.aborted || this.baseFollow !== sync || this.peerFor(session) !== peer) return;
              this.endPush();
              this.poll?.abort();
            });
          }
          if (!directOnly) count("linkPeerFallbacks");
          response = await sendBase();
        }
      } else {
        response = await sendBase();
      }
      // Only a caller that still owns this request can retire its session.
      if (response.status === 401) throw new SessionExpired();
      if (response.status === 403) {
        const denial = await response.json().catch(() => ({})) as { error?: string };
        if (denial.error === "profile_revoked") throw new LinkError("revoked", "This profile device is no longer active.");
      }
      if (!response.ok) throw new LinkError("protocol", "Your computer couldn't read that (" + response.status + ").");
      // fetch can resolve at headers; the viewer still owns the download until the last byte.
      return response.arrayBuffer();
    });
    const bytes = new Uint8Array(body);
    count("linkMessages");
    count("linkBytes", bytes.length);
    const plain = measure("decryptMs", () => openText(session.toPhone, seqNonce(seq), bytes, "ok:" + session.id));
    const answer = measure("parseMs", () => JSON.parse(plain)) as { r?: T; e?: { message: string } };
    if (answer.e) throw new LinkError("remote", answer.e.message);
    return answer.r as T;
  }

  async uploadFile(source: UploadSource): Promise<UploadedFile> {
    const { signal } = source;
    const lifetime = this.lifetime;
    const large = source.size > RELAY_FILE_BYTES;
    const check = () => {
      signal?.throwIfAborted();
      if (!lifetime || this.lifetime !== lifetime || this.state === "revoked") throw new LinkError("offline", "The computer changed. Attach the file again.");
    };
    check();
    if (large) {
      const session = await this.openSession(true);
      check();
      if (!session.directUploads) throw new LinkError("remote", UPDATE_UPLOAD_HOST);
      if (isRelayHost(session.host) && !this.peerFor(session)) {
        // Join any existing probe or peer negotiation. Cancelling this upload must not
        // cancel the connection another call is waiting for.
        void this.probeDirect(false);
        await this.waitForDirect(signal, session);
        check();
        if (this.transport !== "direct" && this.transport !== "peer") throw new LinkError("remote", DIRECT_REQUIRED);
      }
    }
    const cancelPartial = () => {
      if (!this.session?.directUploads || this.lifetime !== lifetime || this.state === "revoked") return;
      // A dropped network can lose the cancellation too. The host also expires stale partials.
      void this.call("link.upload", { cancelUploadId: source.uploadId }).catch(() => console.warn("Couldn't cancel the partial upload. It will expire automatically."));
    };
    if (large) signal?.addEventListener("abort", cancelPartial, { once: true });
    return streamUpload(source, () => this.transport, async part => {
      let backoff = 100;
      for (;;) {
        check();
        if (large && this.transport !== "direct" && this.transport !== "peer") {
          // A one-shot Shortcut normally has no follow. It needs the same reconnect events
          // while paused; the Shortcut owns and stops its client when it finishes.
          if (!this.running) this.start();
          source.onPaused?.(true);
          await this.waitForDirect(signal);
          check();
          source.onPaused?.(false);
          continue;
        }
        try {
          const result = await this.callWithSignal<UploadedFile>("link.upload", signal, part);
          check();
          return result;
        } catch (error) {
          check();
          // Large transfers always have a stable first-part UUID or an acknowledged offset.
          // Keep that exact part through a reconnect; never replay a legacy append.
          if (!large || !(error instanceof LinkError) || error.code !== "offline") throw error;
          if (this.transport === "direct" || this.transport === "peer") {
            await pauseTransfer(backoff, signal);
            backoff = Math.min(2000, backoff * 2);
          }
        }
      }
    }).finally(() => signal?.removeEventListener("abort", cancelPartial));
  }

  /** One of the computer's calls. Rejects with a LinkError: "remote" carries the computer's own message. */
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return this.callWithSignal<T>(method, undefined, ...args);
  }

  async callWithSignal<T>(method: string, signal: AbortSignal | undefined, ...args: unknown[]): Promise<T> {
    // Waits only when the call is held, so an allowed one starts at once.
    const held = this.options.permit?.(method, args);
    if (held) await held;
    const lifetime = this.lifetime;
    const replayable = REPLAYABLE_READS.has(method);
    const part = args[0];
    const numbered = method === "link.upload" && !!part && typeof part === "object" && "offset" in part && Number.isSafeInteger(part.offset);
    // Don't commit a new action to a suspect socket while its replacement is opening.
    const check = this.wakeCheck;
    if (check && this.session && this.running && !replayable) {
      try {
        if (!await timed(this.options.wakeMs ?? 4000, signal, () => check.ready)) throw new Retry();
      } catch {
        throw new LinkError("offline", "The connection wasn't ready. Your action wasn't sent.");
      }
      if (this.lifetime !== lifetime || this.state === "revoked") throw new LinkError("offline", "The connection changed. Your action wasn't sent.");
    }
    let retriedTransport = false;
    for (let attempt = 0; ; attempt++) {
      let session: Session | undefined;
      try {
        if (signal?.aborted) throw new Error("The request was cancelled");
        session = await this.openSession(true);
        if (numbered && !session.uploadOffsets) throw new LinkError("remote", "The computer changed. Send the file again.");
        // Pi waits for npm to finish installing dependencies on the computer.
        return await this.request<T>(method, args, method === "cloneProjectRepository" ? 300_000 : 60_000, signal, session, undefined, attempt > 0);
      } catch (error) {
        if (error instanceof LinkError) throw error;
        if (!signal?.aborted) {
          const canRetry = this.lifetime === lifetime && attempt < 2;
          if (error instanceof PeerFallback) {
            // Peer DataChannel dropped; keep the underlying relay session intact and retry only if safe.
            if ((error.beforeSend || replayable || numbered) && canRetry) continue;
            throw new LinkError("offline", "The computer's reply was lost. Your action may have gone through.");
          }
          if (error instanceof SessionExpired) {
            if (this.session === session) this.useSession(null);
            // The host refused the session before dispatch.
            if (canRetry) continue;
          } else if (session) {
            if (this.session === session) this.useSession(null);
            if (!replayable && !numbered) throw new LinkError("offline", "The computer's reply was lost. Your action may have gone through.");
            if (!retriedTransport && canRetry) {
              retriedTransport = true;
              continue;
            }
          }
        }
        throw new LinkError("offline", "Your computer can't be reached right now.");
      }
    }
  }

  private pause(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakeUp = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeUp = done;
    });
  }

  private cursors() {
    return Object.fromEntries(this.watching.slice(0, 4).flatMap((chat) => {
      const held = this.texts.get(chat);
      return held ? [[chat, { id: held.id, stream: held.stream.length, thinking: held.thinking.length }]] : [];
    }));
  }

  private releaseReasoning(keep: string[]) {
    const cleared: Record<string, null> = {};
    for (const chat of this.reasonings.keys()) {
      if (keep.includes(chat)) continue;
      this.reasonings.delete(chat);
      delete this.have["reasoning:" + chat];
      cleared["reasoning:" + chat] = null;
    }
    if (Object.keys(cleared).length) this.options.onParts(cleared);
  }

  private retryRunSync(): never {
    // A part of this poll or pushed frame was lost. Replay everything in this batch from a fresh
    // baseline, including any text cursor or reasoning already expanded before the failure.
    this.dropBaselines();
    throw new Retry();
  }

  /** Forget every version and delta base, so the next sync asks for a whole snapshot. */
  private dropBaselines() {
    this.have = {};
    this.pendingResume = null;
    this.hasLiveSync = false;
    this.runBases.clear();
    this.taskBase = undefined;
    this.summaryBase = undefined;
    this.chatBase = undefined;
    this.chatPageBases.clear();
    this.texts.clear();
    this.reasonings.clear();
  }

  private rememberChatPage(chat: string, entry: { version: number; detail: ChatDetail } | null) {
    this.chatPageBases.delete(chat);
    if (!entry) return;
    this.chatPageBases.set(chat, entry);
    while (this.chatPageBases.size > MAX_CHAT_PAGE_BASES) {
      const oldest = this.chatPageBases.keys().next().value;
      if (oldest === undefined) break;
      this.chatPageBases.delete(oldest);
    }
  }

  /**
   * Expands incoming chat page patches ("chat-page-deltas-v1") against `ackedHave` and returns
   * staged baseline updates to commit only after `onParts` succeeds.
   */
  private expandChatPages(
    parts: Record<string, unknown>,
    versions: Record<string, number>,
    ackedHave: Record<string, number>,
    watching: string[],
  ): Array<[string, { version: number; detail: ChatDetail } | null]> {
    const staged: Array<[string, { version: number; detail: ChatDetail } | null]> = [];
    for (const [name, value] of Object.entries(parts)) {
      if (!name.startsWith("chat:")) continue;
      const chat = name.slice(5);
      if (value === null || value === undefined) {
        staged.push([chat, null]);
        continue;
      }
      const wire = value as ChatDetail | ChatPagePatch;
      let detail: ChatDetail;
      if ("patch" in wire && wire.patch === "chat") {
        const base = this.chatPageBases.get(chat);
        const patched = base && ackedHave[name] === wire.base && base.version === wire.base ? patchedChatPage(base.detail, wire) : null;
        if (!patched) this.retryRunSync();
        detail = patched;
        parts[name] = detail;
      } else {
        detail = wire as ChatDetail;
      }
      const version = versions[name];
      if (version !== undefined) staged.push([chat, { version, detail }]);
    }
    // Zero-change re-watch: host moved the page's version without sending bytes.
    for (const chat of watching.slice(0, 4)) {
      const key = "chat:" + chat;
      if (Object.hasOwn(parts, key)) continue;
      const version = versions[key];
      const base = this.chatPageBases.get(chat);
      if (base && version !== undefined && version !== base.version && ackedHave[key] === base.version) {
        staged.push([chat, { version, detail: base.detail }]);
      }
    }
    return staged;
  }

  /** A cancelled or broken transfer never touches the store, versions or delta bases. */
  private async readPages(first: SyncPage, signal: AbortSignal, { session, peer }: SyncAttempt): Promise<SyncNews> {
    const { batch } = first;
    if (!session.syncPages || !Number.isSafeInteger(batch) || batch < 1) throw new Retry();
    const slices: string[] = [];
    let page = first;
    // At most 128 MiB, with up to three bytes left over at each UTF-8 boundary.
    for (let index = 0; index < 65; index++) {
      if (index) page = await this.request<SyncPage>("link.sync", [{ pages: true, batch, index }], 40_000, signal, session, { session, peer });
      if (signal.aborted || this.session !== session || page?.batch !== batch || page.index !== index ||
          typeof page.last !== "boolean" || typeof page.slice !== "string" || !page.slice.length || page.slice.length > 2 * 1024 * 1024) throw new Retry();
      slices.push(page.slice);
      if (page.last) {
        const news: SyncNews = measure("parseMs", () => JSON.parse(slices.join("")));
        if (!news?.parts || news.epoch !== this.epoch || (!news.v && !news.versionChanges)) throw new Retry();
        return news;
      }
    }
    throw new Retry();
  }

  private expandTasks(parts: Record<string, unknown>, versions: Record<string, number>) {
    if (versions.tasks === undefined) {
      this.taskBase = undefined;
      return;
    }
    if (!Object.hasOwn(parts, "tasks")) return;
    const wire = parts.tasks as BotTask[] | (RowPatch<BotTask> & { patch: "tasks" });
    let rows: BotTask[];
    if (Array.isArray(wire)) rows = wire;
    else {
      const base = this.taskBase;
      if (wire?.patch !== "tasks" || !base || base.version !== wire.base || this.have.tasks !== wire.base) this.retryRunSync();
      rows = patchedRows(base.rows, wire) ?? this.retryRunSync();
      parts.tasks = rows;
    }
    this.taskBase = { version: versions.tasks, rows };
  }

  private expandRunSummaries(parts: Record<string, unknown>, versions: Record<string, number>) {
    if (!Object.hasOwn(parts, "runs")) return;
    const wire = parts.runs as RunSummary[] | RunSummaryPatch;
    let rows: RunSummary[];
    if (Array.isArray(wire)) rows = wire;
    else {
      const base = this.summaryBase;
      if (wire.patch !== "summaries" || !base || base.version !== wire.base || this.have.runs !== wire.base) this.retryRunSync();
      rows = patchedRows(base.rows, wire) ?? this.retryRunSync();
      parts.runs = rows;
    }
    this.summaryBase = { version: versions.runs!, rows };
  }

  /**
   * The chat list as rows by id ("chat-summary-deltas-v1"). A patch applies to the rows held at the
   * version it names; any other base asks again from nothing. When only a chat's context changed the
   * computer sends no list, and the rows held are the ones at the new version.
   */
  private expandChatSummaries(parts: Record<string, unknown>, versions: Record<string, number>) {
    const base = this.chatBase;
    if (!Object.hasOwn(parts, "chats")) {
      if (versions.chats === undefined) this.chatBase = undefined;
      else if (base && base.version === this.have.chats) this.chatBase = { version: versions.chats, rows: base.rows };
      return;
    }
    const wire = parts.chats as ChatSummary[] | ChatSummaryPatch;
    let rows: ChatSummary[];
    if (Array.isArray(wire)) rows = wire;
    else {
      if (wire?.patch !== "chats" || !base || base.version !== wire.base || this.have.chats !== wire.base) this.retryRunSync();
      rows = patchedRows(base.rows, wire) ?? this.retryRunSync();
      parts.chats = rows;
    }
    this.chatBase = { version: versions.chats!, rows };
  }

  private expandRunSteps(parts: Record<string, unknown>, versions: Record<string, number>) {
    for (const [name, value] of Object.entries(parts)) {
      if (!name.startsWith("run:")) continue;
      const chat = name.slice(4);
      const wire = value as RunStepPatch | Run | null;
      let run: Run | null;
      if (wire && "patch" in wire && wire.patch === "steps") {
        const base = this.runBases.get(chat);
        run = base && this.have[name] === wire.base && base.version === wire.base ? patchedRun(base.run, wire) : null;
        if (!run) this.retryRunSync();
        parts[name] = run;
      } else run = wire as Run | null;
      if (run?.status === "Working" && Array.isArray(run.steps)) this.runBases.set(chat, { version: versions[name]!, run });
      else this.runBases.delete(chat);
    }
  }

  private expandReasoning(parts: Record<string, unknown>) {
    const meta = parts.meta as { capabilities?: string[] } | undefined;
    if (meta) this.supportsReasoning = meta.capabilities?.includes("reasoning-appends-v1") === true;
    for (const [name, value] of Object.entries(parts)) {
      if (!name.startsWith("reasoning:")) continue;
      const chat = name.slice(10);
      if (!value) {
        this.reasonings.delete(chat);
        continue;
      }
      const delta = value as ReasoningDelta;
      const previous = this.reasonings.get(chat);
      if (!delta.reset && previous?.run !== delta.run) {
        delete this.have[name];
        throw new Retry();
      }
      const byId = new Map((delta.reset || previous?.run !== delta.run ? [] : previous?.items ?? []).map((item) => [item.id, item]));
      for (const id of delta.remove ?? []) {
        byId.delete(id);
      }
      for (const item of delta.items ?? []) {
        const held = byId.get(item.id);
        if (item.from !== 0 && (!held || held.text.length !== item.from)) {
          this.have = {};
          this.pendingResume = null;
          this.hasLiveSync = false;
          this.texts.clear();
          this.reasonings.clear();
          throw new Retry();
        }
        const text = item.from === 0 ? item.add : held!.text + item.add;
        byId.set(item.id, { id: item.id, text, started: item.started, ...(item.finished !== undefined && { finished: item.finished }), ...(item.botId && { botId: item.botId }) });
      }
      const items = delta.order ? delta.order.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []) : [...byId.values()];
      const view = { run: delta.run, items };
      this.reasonings.set(chat, view);
      parts[name] = view;
    }
    // A step may replace the compact run without changing its separately versioned reasoning.
    for (const [chat, held] of this.reasonings) {
      const run = parts["run:" + chat] as { id: string; status: string } | null | undefined;
      const key = "reasoning:" + chat;
      if (run?.status === "Working" && run.id === held.run && !(key in parts)) parts[key] = held;
    }
  }

  private expandText(parts: Record<string, unknown>, watching: string[], requested: boolean) {
    const meta = parts.meta as { capabilities?: string[] } | undefined;
    if (meta) this.supportsAppends = meta.capabilities?.includes("stream-appends-v1") === true;
    const live = parts.live as { streams: Record<string, unknown>; thinking: Record<string, unknown> } | undefined;
    if (!requested || this.supportsAppends === false) {
      this.texts.clear();
      if (live) this.receivedFullLive = true;
      return;
    }
    if (live && this.receivedFullLive) {
      // The previous full snapshot could include bodies for chats we have never watched.
      for (const chat of [...Object.keys(live.streams), ...Object.keys(live.thinking)]) {
        if (!("text:" + chat in parts)) parts["text:" + chat] = null;
      }
      this.receivedFullLive = false;
    }
    for (const chat of this.texts.keys()) {
      if (!watching.includes(chat) || (live && !(chat in live.streams) && !(chat in live.thinking))) {
        this.texts.delete(chat);
        parts["text:" + chat] = null;
      }
    }
    for (const [name, value] of Object.entries(parts)) {
      if (!name.startsWith("text:")) continue;
      const chat = name.slice(5);
      if (!value) {
        this.texts.delete(chat);
        continue;
      }
      const delta = value as TextDelta;
      const prev = this.texts.get(chat);
      const expand = (field: "stream" | "thinking") => {
        const { from, add } = delta[field];
        if (from === 0) return add;
        if (prev?.id !== delta.id || prev[field].length !== from) {
          // Replay the entire answer, including other chats already expanded in this batch. The
          // session is fine, so this asks again from zero and is not a lost connection.
          this.have = {};
          this.pendingResume = null;
          this.hasLiveSync = false;
          this.texts.clear();
          throw new Retry();
        }
        return prev[field] + add;
      };
      const stream = expand("stream");
      const thinking = expand("thinking");
      // The opaque part survives only a valid suffix of this same cursor.
      const body = { stream, thinking, ...answerPart(delta.stream.from ? prev : delta) };
      this.texts.set(chat, { id: delta.id, ...body, preview: delta.preview });
      parts[name] = body;
    }
  }

  private publishThinkingPreviews(parts: Record<string, unknown>, watching: string[]) {
    for (const chat of watching) {
      const key = "text:" + chat;
      if (!(key in parts) && !("reasoning:" + chat in parts)) continue;
      const held = this.texts.get(chat);
      const reasoning = this.reasonings.get(chat);
      if (held?.preview) {
        parts[key] = { ...answerPart(held), stream: held.stream, thinking: reasoning?.run === held.preview.run ? reasoningPreview(reasoning.items, held.preview.botId) : "" };
      }
    }
  }

  private async follow(lifetime: object) {
    let failures = 0;
    let retried = false;
    while (this.lifetime === lifetime) {
      if (this.resting) {
        // At rest until a wake (or a stop, which wakes this too).
        await new Promise<void>((resolve) => {
          this.wakeUp = () => {
            this.wakeUp = null;
            resolve();
          };
        });
        continue;
      }
      const poll = new AbortController();
      this.poll = poll;
      try {
        // After a wake the path has to prove itself: no waiting on the computer's side, and a short deadline.
        const check = this.wakeCheck;
        // With unchanged versions a new follow could otherwise wait a full heartbeat to report recovery.
        const quick = check !== null || failures > 0;
        const reusing = !!this.session;
        const session = await this.openSession();
        if (poll.signal.aborted) continue;
        const mode = this.textFor(session);
        const watching = this.watching;
        const restricted = this.replyChats.length < watching.length;
        // Older computers can turn off text for all watches together. Keep a detail-only chat quiet there too.
        const text: TextMode = (restricted && (!this.supportsTextWatch || !this.replyChats.length)) ||
          (mode === "chunks" && this.supportsChunks === false) ? "whole" : mode;
        // Text back on: the computer sends each held body again from its start.
        if (text !== "whole" && this.sentText === "whole") {
          this.texts.clear();
          delete this.have.live;
        }
        this.sentMode = mode;
        this.sentText = text;
        const detailed = this.reasoningWatching;
        const requestText = !!this.options.streamAppends && this.supportsAppends !== false &&
          watching.slice(0, 4).every((id) => id.length > 0 && id.length <= 128);
        const reuseTextVersions = requestText && this.supportsTextVersions;
        const appends = requestText ? { appends: this.cursors(), ...(reuseTextVersions && { reuseTextVersions }) } : {};
        const requestReasoning = requestText && this.supportsReasoning !== false;
        const reasoningWatch = requestReasoning ? [...new Set([...detailed, ...(!this.options.separateThinking && text !== "whole" ? watching.slice(0, 4) : [])])].slice(0, 4) : [];
        this.releaseReasoning(reasoningWatch);
        for (const chat of this.runBases.keys()) if (!watching.includes(chat) && !reasoningWatch.includes(chat)) {
          this.runBases.delete(chat);
          delete this.have["run:" + chat];
        }
        const requestSummaryDeltas = this.options.runSummaryDeltas && this.supportsSummaryDeltas !== false;
        const requestChatDeltas = this.options.chatSummaryDeltas && this.supportsChatDeltas !== false;
        const requestChatPageDeltas = this.options.chatPageDeltas && this.supportsChatPageDeltas !== false;
        const requestStepDeltas = this.options.runStepDeltas && this.options.lightSteps && this.supportsStepDeltas !== false;
        if (poll.signal.aborted) continue;
        // Re-inject retained chat page versions for watched chats only when the store still holds them.
        // Only strip an existing version when we held a non-null baseline that the store evicted —
        // never strip a version the host assigned to a deliberate `null` (missing/revoked chat), or
        // poll mode would spin re-fetching `null`.
        let ackedHave = this.have;
        let copiedHave = false;
        const ensureCopy = () => {
          if (!copiedHave) {
            ackedHave = { ...ackedHave };
            copiedHave = true;
          }
        };
        if (requestChatPageDeltas && this.chatPageBases.size) {
          for (const chat of watching.slice(0, 4)) {
            const base = this.chatPageBases.get(chat);
            if (!base) continue;
            const key = "chat:" + chat;
            if (this.options.hasChatPage && !this.options.hasChatPage(chat)) {
              this.chatPageBases.delete(chat);
              if (ackedHave[key] !== undefined) {
                ensureCopy();
                delete ackedHave[key];
              }
              continue;
            }
            if (ackedHave[key] === undefined) {
              ensureCopy();
              ackedHave[key] = base.version;
            }
          }
        }
        // Pushed parts on one channel: an open WebRTC peer DataChannel, the relay's socket, or on a
        // direct address a streamed answer ("sync-stream-v1"). A wake's quick check always polls.
        const transport = this.options.fetch as { supportsPush?: boolean; supportsStream?: boolean };
        const route = routeOf(session);
        const sync: SyncAttempt = { session, peer: this.peerFor(session) };
        const push = !quick && (sync.peer
          ? true
          : route === "relay"
            ? this.supportsPush && transport.supportsPush === true
            : this.supportsStream && transport.supportsStream === true && Date.now() >= this.streamOffUntil);
        const streaming = push && route === "direct";
        let streamed = false;
        const accept = (news: SyncNews) => {
          if (this.lifetime !== lifetime || poll.signal.aborted) return;
          this.setState("online");
          if (this.lifetime !== lifetime || poll.signal.aborted) return;
          if (news.versionChanges && reuseTextVersions && news.epoch === this.epoch) {
            news.v = Object.keys(news.versionChanges).length ? { ...ackedHave, ...news.versionChanges } : ackedHave;
          }
          if (news.epoch !== this.epoch) {
            this.epoch = news.epoch;
            this.dropBaselines();
            ackedHave = {};
          }
          if ((this.options.streamAppends || this.options.runStepDeltas) && (watching !== this.watching || detailed !== this.reasoningWatching)) return;
          if (news.v) {
            const meta = news.parts.meta as { capabilities?: string[] } | undefined;
            if (meta) {
              this.supportsPush = meta.capabilities?.includes("sync-push-v1") === true;
              this.supportsStream = meta.capabilities?.includes("sync-stream-v1") === true;
              this.supportsPeer = meta.capabilities?.includes(PEER_CAPABILITY) === true;
              this.supportsTextWatch = meta.capabilities?.includes("text-watch-v1") === true;
              this.supportsTextVersions = meta.capabilities?.includes("text-versions-v1") === true;
              this.supportsChunks = meta.capabilities?.includes("text-chunks-v1") === true;
              this.supportsStepDeltas = meta.capabilities?.includes("run-step-deltas-v1") === true;
              this.supportsSummaryDeltas = meta.capabilities?.includes("run-summary-deltas-v1") === true;
              this.supportsChatDeltas = meta.capabilities?.includes("chat-summary-deltas-v1") === true;
              this.supportsChatPageDeltas = meta.capabilities?.includes("chat-page-deltas-v1") === true;
            }
            if (this.pendingResume?.chatSummaryDeltas && this.supportsChatDeltas === false && !Object.hasOwn(news.parts, "chats")) {
              this.retryRunSync();
            }
            if (session.syncPages) this.expandTasks(news.parts, news.v);
            if (requestChatDeltas && this.supportsChatDeltas) this.expandChatSummaries(news.parts, news.v);
            if (requestSummaryDeltas && this.supportsSummaryDeltas) this.expandRunSummaries(news.parts, news.v);
            if (requestStepDeltas && this.supportsStepDeltas) this.expandRunSteps(news.parts, news.v);
            const stagedPages = requestChatPageDeltas && this.supportsChatPageDeltas
              ? this.expandChatPages(news.parts, news.v, ackedHave, watching)
              : null;
            if (this.options.streamAppends) this.expandText(news.parts, watching.slice(0, 4), requestText);
            if (this.options.streamAppends) this.expandReasoning(news.parts);
            if (requestReasoning && text !== "whole") this.publishThinkingPreviews(news.parts, watching);
            const resumed = this.pendingResume !== null && this.pendingResume.epoch === news.epoch;
            const info: SyncBatchInfo = {
              epoch: news.epoch,
              versions: { ...news.v },
              resumed,
              resumedKeys: resumed ? this.pendingResume!.keys : [],
              chatSummaryDeltas: this.supportsChatDeltas === true && this.options.chatSummaryDeltas === true,
            };
            // The versions count as held only once the app has taken the parts. If applying them fails, the
            // next sync starts from nothing, so the computer sends a whole snapshot instead of the next deltas.
            try {
              this.options.onParts(news.parts, info);
            } catch (error) {
              this.dropBaselines();
              throw error;
            }
            this.pendingResume = null;
            this.hasLiveSync = true;
            if (stagedPages) for (const [chat, entry] of stagedPages) this.rememberChatPage(chat, entry);
            this.have = ackedHave = news.v;
          }
          failures = 0;
          retried = false;
          this.options.onSync?.();
          this.maybeUpgradePeer(session);
        };
        const args = { epoch: this.epoch, have: ackedHave, ...(session.syncPages && { pages: true, taskRows: "delta" }), watch: watching, templateVersion: 2, ...(restricted && text !== "whole" && { textWatch: this.replyChats }), ...(this.keptPage && { keepPage: this.keptPage }), ...appends, ...(requestReasoning && { reasoningWatch, ...(this.options.separateThinking && { separateThinking: true }) }), ...(text !== "live" && { text: text === "chunks" ? "chunks" : false }), ...(this.options.lightSteps && { steps: "light" }), ...(requestStepDeltas && { runSteps: "delta" }), ...(requestSummaryDeltas && { runSummaries: "delta" }), ...(requestChatDeltas && { chatSummaries: "delta" }), ...(requestChatPageDeltas && { chatPages: "delta" }), ...(!push && { wait: quick ? 0 : 25_000 }) };
        if (push) {
          sync.onNews = (part) => {
            // The first authenticated peer part proves the host superseded the old follow.
            if (!streamed && sync.peer && this.baseFollow?.session === session) this.baseFollow = null;
            streamed = true;
            accept(part);
          };
        }
        const pollLedger = trackResource("poll", "LinkClient:sync", push ? "link.follow" : "link.sync", this.pairing.serverId);
        let news: SyncNews;
        const cancelHedge = check && reusing ? this.hedgeWake(session, check.started, poll.signal) : undefined;
        try {
          // Watching another chat replaces this poll. Both attempts must fit in the same wake check.
          let timeout = 40_000;
          if (check) {
            check.deadline ??= Date.now() + (this.options.wakeMs ?? 4000);
            timeout = check.deadline - Date.now();
            if (timeout <= 0) throw new Error("The wake check expired");
          }
          if (check && session.syncPages) {
            // Prove this path within the original wake deadline, independently of building,
            // downloading and applying a cold snapshot. A probe alone never fires onSync.
            const probe = await this.request<{ awake: true }>("link.sync", [{ pages: true, probe: true }], timeout, poll.signal, session, sync);
            if (poll.signal.aborted || this.session !== session || this.wakeCheck !== check) continue;
            if (probe?.awake !== true) throw new Retry();
            cancelHedge?.();
            this.finishWake(true);
            timeout = 40_000;
          }
          const answer = await this.request<SyncNews | SyncPage>(push ? "link.follow" : "link.sync", [args], timeout, poll.signal, session, sync);
          if ("batch" in answer) {
            if (this.baseFollow === sync) this.baseFollow = null;
            news = await this.readPages(answer, poll.signal, sync);
          } else news = answer;
        } catch (error) {
          const stalled = error instanceof Error && error.name === "AbortError";
          if (stalled && !poll.signal.aborted && (sync.peer || this.peerFor(session))) {
            // Only a stall on the peer itself is a drop. A stalled base follow can retry on the healthy peer.
            if (sync.peer && this.activePeer?.peer === sync.peer) sync.peer.close("follow-stalled");
            if (this.baseFollow?.session === session) this.endPush();
            throw new PeerFallback(false);
          }
          // A direct stream that could not open, carried nothing, or went silent past its deadline (it
          // stalled; the computer sends at least a heartbeat every 25 s): something on the way won't
          // stream. Poll on this path for a while. A stream that worked and then broke is a lost
          // connection, handled below like any other.
          if (streaming && !poll.signal.aborted && !(error instanceof Retry) && (error instanceof StreamUnavailable || !streamed || stalled)) {
            this.streamOffUntil = Date.now() + STREAM_RETRY_MS;
            if (this.baseFollow === sync) this.baseFollow = null;
            if (error instanceof StreamUnavailable) throw new Retry();
          }
          throw error;
        } finally {
          cancelHedge?.();
          pollLedger.release();
        }
        if (this.lifetime !== lifetime || poll.signal.aborted) continue;
        if (this.baseFollow?.session === session) this.baseFollow = null;
        accept(news);
        if (check && this.wakeCheck === check) this.finishWake(true);
        if (check) {
          count("linkWakes");
          count("linkWakeMs", Math.max(0, Date.now() - check.started));
        }
      } catch (error) {
        if (this.lifetime !== lifetime) break;
        // Cut short on purpose (the watched chats changed, or the app went to rest), or a session to renew: go again.
        if (poll.signal.aborted || this.resting) continue;
        if (error instanceof PeerFallback) continue;
        if (error instanceof SessionExpired) this.baseFollow = null;
        // Renew a forgotten session or repair a missing delta once. Repeated refusals must back off.
        if (error instanceof Retry && !retried) {
          retried = true;
          if (error instanceof SessionExpired) this.useSession(null);
          continue;
        }
        if (this.wakeCheck) count("linkWakeFailures");
        this.finishWake();
        retried = false;
        this.useSession(null);
        if (this.lifetime !== lifetime) break;
        const revoked = error instanceof LinkError && error.code === "revoked";
        // One missed answer after being in step is a blip; a second one means the computer is away.
        const blip = !revoked && this.state === "online" && failures === 0;
        if (revoked) this.dropBaselines();
        this.setState(revoked ? "revoked" : blip ? "connecting" : "offline");
        if (this.lifetime !== lifetime) break;
        if (!revoked && !blip) this.options.onUnreachable?.();
        if (this.lifetime !== lifetime) break;
        failures++;
        // After a blip the computer is looked for again at once: the old path died, another may be up.
        if (blip) continue;
        const wait = revoked ? 30_000 : WAITS[Math.min(failures - 1, WAITS.length - 1)];
        await this.pause(wait * (0.75 + Math.random() * 0.5));
      }
    }
  }
}
