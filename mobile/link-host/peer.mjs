// Optional peer-to-peer WebRTC Link transport ("peer-v1"), host side.
//
// Away from the local network, a paired phone or remote desktop on the relay route may upgrade its
// existing authenticated Link session to a WebRTC DataChannel ("botkins-link"). Signaling runs
// strictly over existing E2E-encrypted Link RPCs (link.peer.config, link.peer.offer,
// link.peer.candidate, link.peer.close). The DataChannel carries the exact same ChaCha20-Poly1305
// sealed Link RPC bytes and follow push frames (0x07), chunked to <= 16 KiB for SCTP interop.
//
// Security and privacy invariants:
//   - No unauthenticated signaling endpoints.
//   - Each peer connection is bound to one (session.id, deviceId) and dispatches only route "rpc"
//     for that session with via = "peer" (never treated as LAN "http" by grant.mjs or pair()).
//   - Default Cloudflare STUN is used ONLY when peer is enabled on the default Botkins relay
//     (https://relay.botkins.app) with no explicit iceServers; disabled peer, disabled relay, and
//     custom relay hosts default to iceServers = [] unless explicitly configured.
//   - werift is lazy-loaded only when a paired client negotiates peer, with
//     iceUseDefaultStunServer: false so werift never contacts an unconfigured STUN server.
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { cleanRelayUrl, DEFAULT_RELAY_URL } from "./relay.mjs";
import { Failure } from "./tools.mjs";

export const PEER_CAPABILITY = "peer-v1";
export const DEFAULT_STUN_URL = "stun:stun.cloudflare.com:3478";
export const PEER_CHANNEL_LABEL = "botkins-link";
export const PEER_PROTOCOL = 1;

/** Maximum SCTP DataChannel message payload bytes (chunk header is 10 bytes). */
export const MAX_PEER_CHUNK = 16 * 1024;
const CHUNK_HEADER = 10;
const CHUNK_FIRST = 0x01;
const CHUNK_LAST = 0x02;

/** Maximum reassembled logical Link frame over WebRTC (covers 6 MiB RPCs and 8 MiB answers). */
export const MAX_PEER_FRAME = 8 * 1024 * 1024 + 64 * 1024;
const MAX_ASSEMBLING = 16;
const MAX_ASSEMBLING_BYTES = 16 * 1024 * 1024;

// Logical frame kinds carried inside reassembled DataChannel messages.
export const FRAME_RPC_REQ = 0x01;
export const FRAME_RPC_RES = 0x02;
export const FRAME_RPC_CANCEL = 0x03;
export const FRAME_FOLLOW_PART = 0x07;
export const FRAME_PING = 0x08;
export const FRAME_PONG = 0x09;
export const FRAME_BYE = 0x0a;

const REQ_FLAG_PUSH = 0x01;
const PEER_PUSH_BUFFER_LIMIT = 256 * 1024;
const SEND_HIGH_WATER = 256 * 1024;
const SEND_LOW_WATER = 64 * 1024;

const MAX_ICE_SERVERS = 8;
const MAX_URLS_PER_SERVER = 8;
const MAX_CANDIDATES_PER_CALL = 32;
const MAX_BUFFERED_CANDIDATES = 48;
const MAX_SDP_LEN = 64 * 1024;
const MAX_CANDIDATE_LEN = 1024;

const MAX_PEERS = 32;
const MAX_PEERS_PER_DEVICE = 4;
const MAX_PEERS_PER_SESSION = 2;
const MAX_REQUESTS_PER_PEER = 16;

const DEFAULT_GATHER_MS = 800;
const DEFAULT_HANDSHAKE_MS = 20_000;
const DEFAULT_DISCONNECT_GRACE_MS = 5_000;

const ICE_URL_RE = /^(stuns?|turns?):(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

let weriftResolvable;
let weriftPromise = null;

/** Synchronous check for whether pure-JS `werift` is installed, without paying import cost at boot. */
export function hasWerift() {
  if (weriftResolvable !== undefined) return weriftResolvable;
  try {
    createRequire(import.meta.url).resolve("werift");
    weriftResolvable = true;
  } catch {
    weriftResolvable = false;
  }
  return weriftResolvable;
}

async function loadWerift() {
  weriftPromise ??= import("werift").then((mod) => {
    if (typeof mod?.RTCPeerConnection !== "function") throw new Error("werift RTCPeerConnection missing");
    return mod.RTCPeerConnection;
  });
  return weriftPromise;
}

function isFalseEnv(value) {
  return typeof value === "string" && /^(0|false|off|no)$/i.test(value.trim());
}

/** Validates one STUN or TURN URL and returns it trimmed, or throws Failure. */
function cleanIceUrl(raw) {
  if (typeof raw !== "string") throw new Failure("ICE server URL must be text.");
  const url = raw.trim();
  if (!url || url.length > 256 || CONTROL_RE.test(url)) throw new Failure("That ICE server URL isn't valid.");
  const match = ICE_URL_RE.exec(url);
  if (!match) throw new Failure("ICE server URLs must use stun:, stuns:, turn:, or turns:.");
  if (match[3] !== undefined) {
    const port = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Failure("That ICE server port isn't valid.");
  }
  return url;
}

/** Validates and normalizes an array of RTCIceServer entries. */
export function cleanIceServers(input) {
  if (!Array.isArray(input)) throw new Failure("ICE servers must be a list.");
  if (input.length > MAX_ICE_SERVERS) throw new Failure("Too many ICE servers configured.");
  const out = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Failure("Each ICE server must be an object.");
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === "string" ? [entry.urls] : typeof entry.url === "string" ? [entry.url] : null;
    if (!rawUrls || !rawUrls.length || rawUrls.length > MAX_URLS_PER_SERVER) throw new Failure("Each ICE server must list 1 to 8 URLs.");
    const urls = rawUrls.map(cleanIceUrl);
    const hasTurn = urls.some((url) => /^turns?:/i.test(url));
    const server = { urls };
    for (const field of ["username", "credential"]) {
      const value = entry[field];
      if (value === undefined || value === null || value === "") continue;
      if (!hasTurn) throw new Failure("ICE credentials are allowed only on TURN servers.");
      if (typeof value !== "string" || value.length > 512 || CONTROL_RE.test(value)) throw new Failure("That TURN " + field + " isn't valid.");
      server[field] = value;
    }
    out.push(server);
  }
  return out;
}

function cleanIcePolicy(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "all" || value === "relay") return value;
  throw new Failure('ICE transport policy must be "all" or "relay".');
}

function splitCsv(raw) {
  return typeof raw === "string" ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

/** Builds explicit ICE server entries from separate `stun` and `turn` options. */
function serversFromStunTurn(stun, turn) {
  const list = [];
  const stunUrls = Array.isArray(stun) ? stun : typeof stun === "string" ? splitCsv(stun) : [];
  if (stunUrls.length) list.push({ urls: stunUrls });
  if (turn) {
    const entries = Array.isArray(turn) ? turn : [turn];
    for (const item of entries) {
      if (typeof item === "string") {
        const urls = splitCsv(item);
        if (urls.length) list.push({ urls });
      } else if (item && typeof item === "object") {
        list.push(item);
      } else {
        throw new Failure("TURN configuration isn't valid.");
      }
    }
  }
  return cleanIceServers(list);
}

/**
 * Reads optional host peer configuration from environment variables.
 * Never invents Cloudflare STUN when disabled or when explicit servers are configured.
 */
export function peerConfigFromEnv(env = process.env) {
  const out = {};
  if (isFalseEnv(env?.BOTKINS_PEER)) out.enabled = false;
  if (isFalseEnv(env?.BOTKINS_PEER_DEFAULT_STUN)) out.allowDefaultStun = false;
  if (env?.BOTKINS_PEER_ICE_POLICY) out.iceTransportPolicy = cleanIcePolicy(env.BOTKINS_PEER_ICE_POLICY.trim());
  const rawJson = env?.BOTKINS_PEER_ICE_SERVERS?.trim();
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Failure("BOTKINS_PEER_ICE_SERVERS must be valid JSON.");
    }
    out.iceServers = cleanIceServers(parsed);
    return out;
  }
  const stunUrls = splitCsv(env?.BOTKINS_PEER_STUN);
  const turnUrls = splitCsv(env?.BOTKINS_PEER_TURN);
  if (stunUrls.length || turnUrls.length) {
    const list = [];
    if (stunUrls.length) list.push({ urls: stunUrls });
    if (turnUrls.length) {
      const turn = { urls: turnUrls };
      if (env?.BOTKINS_PEER_TURN_USER) turn.username = env.BOTKINS_PEER_TURN_USER;
      if (env?.BOTKINS_PEER_TURN_CREDENTIAL) turn.credential = env.BOTKINS_PEER_TURN_CREDENTIAL;
      list.push(turn);
    }
    out.iceServers = cleanIceServers(list);
  }
  return out;
}

/**
 * Resolves the host's ICE server policy:
 *   - Disabled peer => { enabled: false, iceServers: [] }
 *   - Explicit iceServers / stun / turn => validated explicit list only (never adds Cloudflare STUN)
 *   - Default => Cloudflare STUN ONLY when relay is enabled on the default Botkins relay
 *     (https://relay.botkins.app) and allowDefaultStun !== false; custom relay hosts and
 *     relay-disabled hosts get iceServers: [].
 */
export function resolveHostIceServers({ enabled = true, iceServers, stun, turn, iceTransportPolicy, allowDefaultStun = true, relayEnabled = false, relayUrl = null } = {}) {
  if (!enabled) return { enabled: false, iceServers: [] };
  const policy = cleanIcePolicy(iceTransportPolicy);
  if (iceServers !== undefined && iceServers !== null) {
    return { enabled: true, iceServers: cleanIceServers(iceServers), ...(policy && { iceTransportPolicy: policy }) };
  }
  if (stun !== undefined || turn !== undefined) {
    return { enabled: true, iceServers: serversFromStunTurn(stun, turn), ...(policy && { iceTransportPolicy: policy }) };
  }
  if (allowDefaultStun !== false && relayEnabled && typeof relayUrl === "string" && relayUrl) {
    try {
      if (cleanRelayUrl(relayUrl) === DEFAULT_RELAY_URL) {
        return { enabled: true, iceServers: [{ urls: [DEFAULT_STUN_URL] }], ...(policy && { iceTransportPolicy: policy }) };
      }
    } catch {
      // Malformed relay URL never receives default public STUN.
    }
  }
  return { enabled: true, iceServers: [], ...(policy && { iceTransportPolicy: policy }) };
}

/** Splits one logical frame into <= `maxChunk` payload SCTP messages with 10-byte headers. */
export function encodeChunkFrames(msgId, payload, maxChunk = MAX_PEER_CHUNK) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (bytes.byteLength > MAX_PEER_FRAME) throw new Error("Peer frame exceeds limit");
  const total = bytes.byteLength;
  const count = Math.max(1, Math.ceil(total / maxChunk));
  const out = [];
  for (let i = 0; i < count; i++) {
    const start = i * maxChunk;
    const end = Math.min(total, start + maxChunk);
    const slice = bytes.subarray(start, end);
    const frame = Buffer.allocUnsafe(CHUNK_HEADER + slice.byteLength);
    frame[0] = (i === 0 ? CHUNK_FIRST : 0) | (i === count - 1 ? CHUNK_LAST : 0);
    frame.writeUInt32BE(msgId >>> 0, 1);
    frame.writeUInt32BE(total >>> 0, 5);
    frame[9] = 0;
    frame.set(slice, CHUNK_HEADER);
    out.push(frame);
  }
  return out;
}

/** Reassembles bounded chunked messages from incoming DataChannel packets. */
export class ChunkAssembler {
  constructor() {
    this.pending = new Map();
    this.buffered = 0;
  }

  /** Accepts one raw DataChannel packet. Returns a complete Buffer or null; throws on malformed framing. */
  push(raw) {
    const packet = toBuffer(raw);
    if (!packet || packet.length < CHUNK_HEADER) throw new Error("Short chunk header");
    const flags = packet[0];
    if ((flags & ~(CHUNK_FIRST | CHUNK_LAST)) !== 0 || packet[9] !== 0) throw new Error("Invalid chunk flags");
    const msgId = packet.readUInt32BE(1);
    const total = packet.readUInt32BE(5);
    const body = packet.subarray(CHUNK_HEADER);
    if (total > MAX_PEER_FRAME || body.length > MAX_PEER_CHUNK) throw new Error("Oversize chunk");

    if (flags === (CHUNK_FIRST | CHUNK_LAST)) {
      if (this.pending.has(msgId) || body.length !== total) throw new Error("Mismatched single chunk");
      return Buffer.from(body);
    }

    if (flags & CHUNK_FIRST) {
      if (this.pending.has(msgId) || body.length > total) throw new Error("Duplicate first chunk");
      if (this.pending.size >= MAX_ASSEMBLING || this.buffered + total > MAX_ASSEMBLING_BYTES) throw new Error("Assembler buffer limit");
      const buf = Buffer.allocUnsafe(total);
      body.copy(buf, 0);
      this.buffered += total;
      this.pending.set(msgId, { buf, offset: body.length, total });
      return null;
    }

    const entry = this.pending.get(msgId);
    if (!entry || entry.total !== total || entry.offset + body.length > entry.total) throw new Error("Unexpected continuation chunk");
    body.copy(entry.buf, entry.offset);
    entry.offset += body.length;
    if (flags & CHUNK_LAST) {
      this.pending.delete(msgId);
      this.buffered -= entry.total;
      if (entry.offset !== entry.total) throw new Error("Truncated chunk sequence");
      return entry.buf;
    }
    return null;
  }

  clear() {
    this.pending.clear();
    this.buffered = 0;
  }
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function cleanCandidate(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Failure("Invalid ICE candidate.");
  if (typeof raw.candidate !== "string" || raw.candidate.length > MAX_CANDIDATE_LEN || CONTROL_RE.test(raw.candidate)) {
    throw new Failure("Invalid ICE candidate.");
  }
  const out = { candidate: raw.candidate };
  if (raw.sdpMid !== undefined && raw.sdpMid !== null) {
    if (typeof raw.sdpMid !== "string" || raw.sdpMid.length > 64 || CONTROL_RE.test(raw.sdpMid)) throw new Failure("Invalid ICE candidate.");
    out.sdpMid = raw.sdpMid;
  } else if (raw.sdpMid === null) {
    out.sdpMid = null;
  }
  if (raw.sdpMLineIndex !== undefined && raw.sdpMLineIndex !== null) {
    if (!Number.isInteger(raw.sdpMLineIndex) || raw.sdpMLineIndex < 0 || raw.sdpMLineIndex > 64) throw new Failure("Invalid ICE candidate.");
    out.sdpMLineIndex = raw.sdpMLineIndex;
  } else if (raw.sdpMLineIndex === null) {
    out.sdpMLineIndex = null;
  }
  return out;
}

function cleanCandidates(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > MAX_CANDIDATES_PER_CALL) throw new Failure("Too many ICE candidates.");
  return list.map(cleanCandidate).filter((item) => item.candidate.length > 0);
}

function cleanOffer(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Failure("Invalid peer offer.");
  if (input.type !== "offer" || typeof input.sdp !== "string" || input.sdp.length < 16 || input.sdp.length > MAX_SDP_LEN) {
    throw new Failure("Invalid peer offer.");
  }
  if (!input.sdp.includes("v=0")) throw new Failure("Invalid peer offer.");
  return { type: "offer", sdp: input.sdp, candidates: cleanCandidates(input.candidates) };
}

function serializeCandidate(cand) {
  if (!cand || typeof cand.candidate !== "string" || !cand.candidate) return null;
  return {
    candidate: cand.candidate,
    ...(cand.sdpMid !== undefined && { sdpMid: cand.sdpMid }),
    ...(cand.sdpMLineIndex !== undefined && { sdpMLineIndex: cand.sdpMLineIndex }),
  };
}

function encodeRpcAnswer(reqId, status, body) {
  const payload = toBuffer(body) ?? Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(7 + payload.length);
  frame[0] = FRAME_RPC_RES;
  frame.writeUInt32BE(reqId >>> 0, 1);
  frame.writeUInt16BE(status & 0xffff, 5);
  payload.copy(frame, 7);
  return frame;
}

function encodeFollowPart(reqId, part) {
  const payload = toBuffer(part) ?? Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(5 + payload.length);
  frame[0] = FRAME_FOLLOW_PART;
  frame.writeUInt32BE(reqId >>> 0, 1);
  payload.copy(frame, 5);
  return frame;
}

function encodePong(pingId) {
  const frame = Buffer.allocUnsafe(5);
  frame[0] = FRAME_PONG;
  frame.writeUInt32BE(pingId >>> 0, 1);
  return frame;
}

class HostPeerSession {
  constructor({ id, sessionId, deviceId, pc, serve, onOpen, onClosed, timers, handshakeMs, disconnectGraceMs, log }) {
    this.id = id;
    this.sessionId = sessionId;
    this.deviceId = deviceId;
    this.pc = pc;
    this.serve = serve;
    this.onOpen = onOpen;
    this.onClosed = onClosed;
    this.timers = timers;
    this.disconnectGraceMs = disconnectGraceMs;
    this.log = log;
    this.channel = null;
    this.open = false;
    this.closed = false;
    this.createdAt = timers.now();
    this.localCandidates = [];
    this.gatheringDone = pc.iceGatheringState === "complete";
    this.assembler = new ChunkAssembler();
    this.requests = new Map(); // reqId -> { cancel: () => void, closed: AbortController }
    this.nextMsgId = 0;
    this.sendChain = Promise.resolve();
    this.queuedBytes = 0;
    this.urgent = [];
    this.disconnectTimer = null;

    this.handshakeTimer = timers.setTimeout(() => {
      if (!this.open && !this.closed) void this.close("handshake-timeout");
    }, handshakeMs);
    this.handshakeTimer?.unref?.();

    const onIceCandidate = (event) => {
      if (this.closed) return;
      const cand = event && "candidate" in event ? event.candidate : event;
      if (!cand) {
        this.gatheringDone = true;
        return;
      }
      const serialized = serializeCandidate(cand);
      if (serialized && this.localCandidates.length < MAX_BUFFERED_CANDIDATES) {
        this.localCandidates.push(serialized);
      }
    };
    const onGatheringChange = () => {
      if (this.pc.iceGatheringState === "complete") this.gatheringDone = true;
    };
    const onStateChange = () => {
      if (this.closed) return;
      const state = this.pc.connectionState ?? this.pc.iceConnectionState;
      const ice = this.pc.iceConnectionState;
      if (state === "failed" || state === "closed" || ice === "failed" || ice === "closed") {
        void this.close("connection-" + (state || ice));
        return;
      }
      if (state === "disconnected" || ice === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = this.timers.setTimeout(() => {
            this.disconnectTimer = null;
            if (this.closed) return;
            const nowState = this.pc.connectionState ?? this.pc.iceConnectionState;
            if (nowState === "disconnected" || nowState === "failed" || nowState === "closed" || this.pc.iceConnectionState === "disconnected") {
              void this.close("disconnected");
            }
          }, this.disconnectGraceMs);
          this.disconnectTimer?.unref?.();
        }
        return;
      }
      if (this.disconnectTimer && (state === "connected" || ice === "connected" || ice === "completed")) {
        this.timers.clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
      }
    };
    const onDataChannel = (event) => {
      const ch = event?.channel ?? event;
      if (!ch || this.closed || ch.label !== PEER_CHANNEL_LABEL || this.channel) {
        try { ch?.close?.(); } catch {}
        return;
      }
      this.attachChannel(ch);
    };

    if (typeof pc.addEventListener === "function") {
      pc.addEventListener("icecandidate", onIceCandidate);
      pc.addEventListener("icegatheringstatechange", onGatheringChange);
      pc.addEventListener("connectionstatechange", onStateChange);
      pc.addEventListener("iceconnectionstatechange", onStateChange);
      pc.addEventListener("datachannel", onDataChannel);
    } else {
      pc.onicecandidate = onIceCandidate;
      pc.onicegatheringstatechange = onGatheringChange;
      pc.onconnectionstatechange = onStateChange;
      pc.oniceconnectionstatechange = onStateChange;
      pc.ondatachannel = onDataChannel;
    }
  }

  attachChannel(channel) {
    this.channel = channel;
    try {
      if ("bufferedAmountLowThreshold" in channel) channel.bufferedAmountLowThreshold = SEND_LOW_WATER;
    } catch {}
    const markOpen = () => {
      if (this.closed || this.open) return;
      this.open = true;
      this.onOpen?.(this);
      this.timers.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    };
    const onMessage = (event) => {
      const data = event && typeof event === "object" && "data" in event ? event.data : event;
      this.handlePacket(data);
    };
    const onClose = () => {
      if (!this.closed) void this.close("channel-closed");
    };
    if (typeof channel.addEventListener === "function") {
      channel.addEventListener("open", markOpen);
      channel.addEventListener("message", onMessage);
      channel.addEventListener("close", onClose);
      channel.addEventListener("error", onClose);
    } else {
      channel.onopen = markOpen;
      channel.onmessage = onMessage;
      channel.onclose = onClose;
      channel.onerror = onClose;
    }
    if (channel.readyState === "open") markOpen();
  }

  drainCandidates() {
    const out = this.localCandidates.splice(0);
    const done = this.gatheringDone || this.pc.iceGatheringState === "complete";
    return { candidates: out, done };
  }

  waitGather(ms) {
    if (this.gatheringDone || this.pc.iceGatheringState === "complete" || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timer);
        if (typeof this.pc.removeEventListener === "function") {
          this.pc.removeEventListener("icegatheringstatechange", check);
          this.pc.removeEventListener("icecandidate", onCand);
        }
        resolve();
      };
      const check = () => {
        if (this.closed || this.pc.iceGatheringState === "complete") {
          this.gatheringDone = true;
          finish();
        }
      };
      const onCand = (event) => {
        const cand = event && "candidate" in event ? event.candidate : event;
        if (!cand) {
          this.gatheringDone = true;
          finish();
        }
      };
      if (typeof this.pc.addEventListener === "function") {
        this.pc.addEventListener("icegatheringstatechange", check);
        this.pc.addEventListener("icecandidate", onCand);
      }
      const timer = this.timers.setTimeout(finish, ms);
      timer?.unref?.();
    });
  }

  handlePacket(raw) {
    if (this.closed) return;
    let frame;
    try {
      frame = this.assembler.push(raw);
    } catch (error) {
      this.log("peer: closing malformed channel: " + (error?.message ?? error));
      void this.close("malformed");
      return;
    }
    if (!frame || !frame.length) return;
    const kind = frame[0];
    if (kind === FRAME_BYE) {
      void this.close("bye");
      return;
    }
    if (kind === FRAME_PING) {
      if (frame.length === 5) this.sendFrame(encodePong(frame.readUInt32BE(1)), true);
      return;
    }
    if (kind === FRAME_PONG) return;
    if (kind === FRAME_RPC_CANCEL) {
      if (frame.length !== 5) return;
      const reqId = frame.readUInt32BE(1);
      const entry = this.requests.get(reqId);
      if (entry) {
        entry.cancel();
        this.requests.delete(reqId);
      }
      return;
    }
    if (kind === FRAME_RPC_REQ) {
      this.handleRpcRequest(frame);
      return;
    }
    void this.close("unknown-frame");
  }

  handleRpcRequest(frame) {
    if (frame.length < 7) {
      void this.close("short-rpc");
      return;
    }
    const reqId = frame.readUInt32BE(1);
    const flags = frame[5];
    const sessionLen = frame[6];
    if (frame.length < 7 + sessionLen) {
      void this.close("short-session");
      return;
    }
    const sessionId = frame.subarray(7, 7 + sessionLen).toString("utf8");
    const body = frame.subarray(7 + sessionLen);
    // Strict binding: a peer DataChannel only serves RPCs for the exact session that negotiated it.
    if (sessionId !== this.sessionId) {
      this.sendFrame(encodeRpcAnswer(reqId, 401, Buffer.from(JSON.stringify({ error: "session" }), "utf8")));
      return;
    }
    if (this.requests.has(reqId)) return;
    if (this.requests.size >= MAX_REQUESTS_PER_PEER || this.queuedBytes >= MAX_ASSEMBLING_BYTES) {
      this.sendFrame(encodeRpcAnswer(reqId, 429, Buffer.from(JSON.stringify({ error: "busy" }), "utf8")));
      return;
    }
    const closed = new AbortController();
    let resolveGone;
    const gone = new Promise((resolve) => { resolveGone = resolve; });
    const cancel = () => {
      if (!closed.signal.aborted) closed.abort();
      resolveGone();
    };
    this.requests.set(reqId, { cancel, closed });

    const wantsPush = (flags & REQ_FLAG_PUSH) !== 0;
    const push = wantsPush
      ? {
          closed: closed.signal,
          ready: () => !this.closed && !closed.signal.aborted && this.channel?.readyState === "open" && this.queuedBytes + (this.channel.bufferedAmount ?? 0) <= PEER_PUSH_BUFFER_LIMIT,
          send: (part) => {
            if (this.closed || closed.signal.aborted || this.channel?.readyState !== "open") return;
            this.sendFrame(encodeFollowPart(reqId, part));
          },
        }
      : undefined;

    Promise.resolve(
      this.serve({
        route: "rpc",
        session: this.sessionId,
        body,
        from: "peer:" + this.id,
        gone,
        push,
      }),
    )
      .then((done) => {
        this.requests.delete(reqId);
        if (this.closed || closed.signal.aborted) return;
        const payload = done?.body ?? Buffer.alloc(0);
        if (payload.length + 7 > MAX_PEER_FRAME) {
          this.sendFrame(encodeRpcAnswer(reqId, 413, Buffer.from(JSON.stringify({ error: "too_large" }), "utf8")));
          return;
        }
        this.sendFrame(encodeRpcAnswer(reqId, done?.status ?? 500, payload), !wantsPush);
      })
      .catch((error) => {
        this.requests.delete(reqId);
        if (this.closed || closed.signal.aborted) return;
        this.log("peer: rpc error: " + (error?.message ?? error));
        this.sendFrame(encodeRpcAnswer(reqId, 500, Buffer.from(JSON.stringify({ error: "failed" }), "utf8")));
      });
  }

  sendFrame(frame, interactive = false) {
    if (this.closed || !this.channel || this.channel.readyState !== "open") return;
    // A large completed response must not tear down unrelated calls. Reserve space for
    // control packets, and report a lost result rather than inviting a blind write retry.
    if (frame.length > MAX_PEER_CHUNK && this.queuedBytes + frame.length > MAX_ASSEMBLING_BYTES) {
      const id = frame.readUInt32BE(1);
      if (frame[0] === FRAME_FOLLOW_PART) {
        this.requests.get(id)?.cancel();
        this.requests.delete(id);
      }
      frame = encodeRpcAnswer(id, 503, Buffer.from('{"error":"busy"}'));
    }
    const msgId = (this.nextMsgId = (this.nextMsgId + 1) >>> 0 || 1);
    const chunks = encodeChunkFrames(msgId, frame);
    // Only independent, single-packet answers can pass a bulk transfer. Follow parts and the
    // response that ends their stream must remain in their original order.
    if (interactive && chunks.length === 1 && this.draining && this.urgent.length < 64) {
      this.urgent.push(chunks[0]);
      return;
    }
    this.queuedBytes += frame.length;
    this.sendChain = this.sendChain
      .then(async () => {
        let i = 0;
        this.draining = true;
        while (i < chunks.length || this.urgent.length) {
          if (this.closed || !this.channel || this.channel.readyState !== "open") return;
          while (!this.closed && this.channel?.readyState === "open" && this.channel.bufferedAmount > SEND_HIGH_WATER) await this.waitDrain();
          if (this.closed || !this.channel || this.channel.readyState !== "open") return;
          this.channel.send(this.urgent.shift() ?? chunks[i++]);
        }
        this.draining = false;
      })
      .catch(() => {
        if (!this.closed) void this.close("send-error");
      }).finally(() => { this.queuedBytes -= frame.length; });
  }

  waitDrain() {
    const ch = this.channel;
    if (!ch || this.closed || (ch.bufferedAmount ?? 0) <= SEND_HIGH_WATER) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.timers.clearTimeout(timer);
        if (typeof ch.removeEventListener === "function") {
          ch.removeEventListener("bufferedamountlow", finish);
          ch.removeEventListener("close", finish);
        }
        resolve();
      };
      if (typeof ch.addEventListener === "function") {
        ch.addEventListener("bufferedamountlow", finish);
        ch.addEventListener("close", finish);
      }
      const timer = this.timers.setTimeout(finish, 50);
      timer?.unref?.();
    });
  }

  async close(reason = "close", sendBye = false) {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    this.timers.clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    this.timers.clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    if (sendBye && this.channel?.readyState === "open") {
      try {
        for (const chunk of encodeChunkFrames((this.nextMsgId = (this.nextMsgId + 1) >>> 0 || 1), Buffer.from([FRAME_BYE]))) {
          this.channel.send(chunk);
        }
      } catch {}
    }
    for (const entry of this.requests.values()) entry.cancel();
    this.requests.clear();
    this.assembler.clear();
    this.localCandidates.length = 0;
    try {
      this.channel?.close?.();
    } catch {}
    this.channel = null;
    try {
      await this.pc?.close?.();
    } catch {}
    this.onClosed(this, reason);
  }
}

export class PeerHost {
  /**
   * @param options.enabled            Whether WebRTC peer transport is enabled (default true unless disabled).
   * @param options.iceServers         Explicit RTCIceServer[] override.
   * @param options.stun               Explicit STUN URL(s).
   * @param options.turn               Explicit TURN server config(s).
   * @param options.iceTransportPolicy Optional "all" or "relay".
   * @param options.allowDefaultStun   Whether default Cloudflare STUN is permitted on the default Botkins relay.
   * @param options.relay              () => { url } | null (active host relay settings).
   * @param options.serve              async ({ route, session, body, from, gone, push }) => { status, body }.
   * @param options.RTCPeerConnection  Optional PeerConnection constructor (tests); defaults to lazy-loaded werift.
   * @param options.gatherMs           Initial candidate gather window during offer (default 800 ms).
   * @param options.handshakeMs        Deadline for DataChannel to open after offer (default 20 s).
   * @param options.disconnectGraceMs  Grace window on ICE disconnected before closing (default 5 s).
   * @param options.maxPeers           Total peer connections cap (default 32).
   * @param options.timers             Optional timer hooks for tests.
   * @param options.log                Logger callback.
   */
  constructor(options = {}) {
    const envCfg = options.fromEnv === false ? {} : peerConfigFromEnv();
    this.enabled = options.enabled !== undefined ? options.enabled === true : envCfg.enabled !== false;
    this.explicitIceServers = options.iceServers !== undefined ? options.iceServers : envCfg.iceServers;
    this.stun = options.stun;
    this.turn = options.turn;
    this.iceTransportPolicy = options.iceTransportPolicy !== undefined ? options.iceTransportPolicy : envCfg.iceTransportPolicy;
    this.allowDefaultStun = options.allowDefaultStun !== undefined ? options.allowDefaultStun !== false : envCfg.allowDefaultStun !== false;
    this.relay = typeof options.relay === "function" ? options.relay : () => null;
    this.serve = options.serve;
    this.onPeer = options.onPeer;
    this.RTCPeerConnection = options.RTCPeerConnection ?? null;
    this.gatherMs = Number.isFinite(options.gatherMs) ? Math.max(0, options.gatherMs) : DEFAULT_GATHER_MS;
    this.handshakeMs = Number.isFinite(options.handshakeMs) ? Math.max(50, options.handshakeMs) : DEFAULT_HANDSHAKE_MS;
    this.disconnectGraceMs = Number.isFinite(options.disconnectGraceMs) ? Math.max(50, options.disconnectGraceMs) : DEFAULT_DISCONNECT_GRACE_MS;
    this.maxPeers = Number.isInteger(options.maxPeers) && options.maxPeers > 0 ? options.maxPeers : MAX_PEERS;
    this.log = typeof options.log === "function" ? options.log : () => {};
    this.timers = {
      setTimeout: options.timers?.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
      clearTimeout: options.timers?.clearTimeout ?? ((id) => globalThis.clearTimeout(id)),
      now: options.timers?.now ?? Date.now,
    };
    this.peers = new Map(); // peerId -> HostPeerSession
    // Validate explicit config immediately so misconfigured servers fail loudly at startup.
    if (this.enabled && (this.explicitIceServers !== undefined || this.stun !== undefined || this.turn !== undefined || this.iceTransportPolicy !== undefined)) {
      this.resolvedPolicy();
    }
  }

  /** Whether this host can advertise "peer-v1" and accept peer signaling. */
  get available() {
    return this.enabled && (typeof this.RTCPeerConnection === "function" || hasWerift());
  }

  /** Number of active (negotiating or open) peer sessions. */
  get activeCount() {
    return this.peers.size;
  }

  /** Public status summary for LinkHost.status() (never includes TURN credentials). */
  status() {
    let open = 0;
    for (const peer of this.peers.values()) if (peer.open) open++;
    return { enabled: this.available, active: open };
  }

  resolvedPolicy() {
    const activeRelay = this.relay?.() ?? null;
    return resolveHostIceServers({
      enabled: this.available,
      iceServers: this.explicitIceServers,
      stun: this.stun,
      turn: this.turn,
      iceTransportPolicy: this.iceTransportPolicy,
      allowDefaultStun: this.allowDefaultStun,
      relayEnabled: !!activeRelay,
      relayUrl: activeRelay?.url ?? null,
    });
  }

  /** Authenticated RPC: link.peer.config() */
  config() {
    const resolved = this.resolvedPolicy();
    if (!resolved.enabled) {
      return { enabled: false, iceServers: [], maxChunkBytes: MAX_PEER_CHUNK, protocol: PEER_PROTOCOL };
    }
    return {
      enabled: true,
      // Credentials configured on this computer belong to its own TURN client only.
      iceServers: resolved.iceServers.filter(server => !server.credential && !server.username),
      ...(resolved.iceTransportPolicy && { iceTransportPolicy: resolved.iceTransportPolicy }),
      maxChunkBytes: MAX_PEER_CHUNK,
      protocol: PEER_PROTOCOL,
    };
  }

  /** Authenticated RPC: link.peer.offer({ type: "offer", sdp, candidates? }) */
  async offer(session, input) {
    const resolved = this.resolvedPolicy();
    if (!resolved.enabled) throw new Failure("Peer connections are disabled on this computer.");
    const parsed = cleanOffer(input);
    const PeerConnection = this.RTCPeerConnection ?? (await loadWerift().catch(() => {
      throw new Failure("Peer connections aren't available on this computer.");
    }));

    this.enforceLimits(session);

    const pcConfig = {
      iceServers: resolved.iceServers,
      ...(resolved.iceTransportPolicy && { iceTransportPolicy: resolved.iceTransportPolicy }),
      // Prevent werift from silently contacting a built-in STUN server when iceServers is empty.
      iceUseDefaultStunServer: false,
    };
    const pc = new PeerConnection(pcConfig);
    const peerId = randomBytes(12).toString("base64url");
    const peer = new HostPeerSession({
      id: peerId,
      sessionId: session.id,
      deviceId: session.deviceId,
      pc,
      serve: this.serve,
      onOpen: this.onPeer,
      onClosed: (closedPeer) => {
        if (this.peers.get(closedPeer.id) === closedPeer) this.peers.delete(closedPeer.id);
        this.onPeer?.(closedPeer);
      },
      timers: this.timers,
      handshakeMs: this.handshakeMs,
      disconnectGraceMs: this.disconnectGraceMs,
      log: this.log,
    });
    this.peers.set(peerId, peer);
    this.onPeer?.(peer);

    try {
      await pc.setRemoteDescription({ type: "offer", sdp: parsed.sdp });
      for (const cand of parsed.candidates) {
        try {
          await pc.addIceCandidate(cand);
        } catch {
          // Ignore individual unapplicable candidates (e.g. IPv6 on IPv4-only host).
        }
      }
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await peer.waitGather(this.gatherMs);
      if (peer.closed) throw new Failure("The peer connection closed during setup.");
      const sdp = pc.localDescription?.sdp ?? answer?.sdp;
      if (typeof sdp !== "string" || !sdp) throw new Failure("Could not build a peer answer.");
      const { candidates, done } = peer.drainCandidates();
      return { peerId, answer: { type: "answer", sdp }, candidates, done };
    } catch (error) {
      await peer.close("offer-failed");
      if (error instanceof Failure) throw error;
      this.log("peer: offer failed: " + (error?.message ?? error));
      throw new Failure("Peer connection setup failed.");
    }
  }

  /** Authenticated RPC: link.peer.candidate({ peerId, candidates?, done? }) */
  async candidate(session, input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.peerId !== "string" || !input.peerId) {
      throw new Failure("Invalid peer candidate request.");
    }
    const peer = this.ownedPeer(session, input.peerId);
    const incoming = cleanCandidates(input.candidates);
    for (const cand of incoming) {
      if (peer.closed) break;
      try {
        await peer.pc.addIceCandidate(cand);
      } catch {
        // Late or duplicate ICE candidates are harmless.
      }
    }
    return peer.drainCandidates();
  }

  /** Authenticated RPC: link.peer.close({ peerId }) */
  async closePeer(session, input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.peerId !== "string" || !input.peerId) {
      throw new Failure("Invalid peer close request.");
    }
    const peer = this.peers.get(input.peerId);
    if (!peer) return { closed: false };
    if (peer.sessionId !== session.id || peer.deviceId !== session.deviceId) {
      throw new Failure("That peer connection doesn't belong to this session.");
    }
    await peer.close("client-closed", true);
    return { closed: true };
  }

  ownedPeer(session, peerId) {
    const peer = this.peers.get(peerId);
    if (!peer || peer.closed || peer.sessionId !== session.id || peer.deviceId !== session.deviceId) {
      throw new Failure("That peer connection is no longer active.");
    }
    return peer;
  }

  enforceLimits(session) {
    const forSession = [];
    const forDevice = [];
    for (const peer of this.peers.values()) {
      if (peer.sessionId === session.id) forSession.push(peer);
      if (peer.deviceId === session.deviceId) forDevice.push(peer);
    }
    forSession.sort((a, b) => a.createdAt - b.createdAt);
    while (forSession.length >= MAX_PEERS_PER_SESSION) {
      const oldest = forSession.shift();
      void oldest.close("session-replaced", true);
    }
    forDevice.sort((a, b) => a.createdAt - b.createdAt);
    while (forDevice.length >= MAX_PEERS_PER_DEVICE) {
      const oldest = forDevice.shift();
      if (!oldest.closed) void oldest.close("device-limit", true);
    }
    if (this.peers.size >= this.maxPeers) {
      let oldest = null;
      for (const peer of this.peers.values()) if (!oldest || peer.createdAt < oldest.createdAt) oldest = peer;
      if (oldest) void oldest.close("host-limit", true);
    }
  }

  closeSession(sessionId) {
    for (const peer of [...this.peers.values()]) {
      if (peer.sessionId === sessionId) void peer.close("session-ended", true);
    }
  }

  closeDevice(deviceId) {
    for (const peer of [...this.peers.values()]) {
      if (peer.deviceId === deviceId) void peer.close("device-removed", true);
    }
  }

  async closeAll() {
    const all = [...this.peers.values()];
    this.peers.clear();
    await Promise.all(all.map((peer) => peer.close("host-stopped", true)));
  }
}
