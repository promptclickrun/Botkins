// Optional peer-to-peer WebRTC Link transport ("peer-v1"), client side.
//
// Platform-neutral TypeScript (no React Native or Node imports), so the same module runs on the
// phone (backed by react-native-webrtc via state/peerNative.ts), in remote desktop (backed by
// werift via desktop/remote/peer-node.mjs), and in unit tests.
//
// Preserves Botkins E2E Link encryption: the ordered WebRTC DataChannel ("botkins-link") carries
// the exact same ChaCha20-Poly1305 sealed Link RPC requests, answers and follow push parts (0x07),
// chunked into <= 16 KiB SCTP frames. Signaling runs exclusively over authenticated paired Link
// sessions (link.peer.config, link.peer.offer, link.peer.candidate, link.peer.close).
import { parseRelayHost } from "./relay";
import { utf8 } from "./crypto";

export const PEER_CAPABILITY = "peer-v1";
export const DEFAULT_STUN_URL = "stun:stun.cloudflare.com:3478";
export const DEFAULT_RELAY_HOST = "relay.botkins.app";
export const PEER_CHANNEL_LABEL = "botkins-link";
export const PEER_PROTOCOL = 1;

export const MAX_PEER_CHUNK = 16 * 1024;
const CHUNK_HEADER = 10;
const CHUNK_FIRST = 0x01;
const CHUNK_LAST = 0x02;

export const MAX_PEER_FRAME = 8 * 1024 * 1024 + 64 * 1024;
const MAX_ASSEMBLING = 16;
const MAX_ASSEMBLING_BYTES = 16 * 1024 * 1024;
const MAX_REQUESTS_PER_PEER = 16;

export const FRAME_RPC_REQ = 0x01;
export const FRAME_RPC_RES = 0x02;
export const FRAME_RPC_CANCEL = 0x03;
export const FRAME_FOLLOW_PART = 0x07;
export const FRAME_PING = 0x08;
export const FRAME_PONG = 0x09;
export const FRAME_BYE = 0x0a;

const REQ_FLAG_PUSH = 0x01;
const SEND_HIGH_WATER = 256 * 1024;
const SEND_LOW_WATER = 64 * 1024;

const MAX_ICE_SERVERS = 8;
const MAX_URLS_PER_SERVER = 8;
const MAX_CANDIDATES = 48;
const MAX_TRICKLE_ROUNDS = 12;
const FIRST_ICE_POLL_MS = 150;
const MAX_ICE_POLL_MS = 4_800;

const DEFAULT_GATHER_MS = 600;
const DEFAULT_HANDSHAKE_MS = 15_000;
const DEFAULT_PING_MS = 25_000;
const DEFAULT_PONG_MS = 5_000;
const DEFAULT_DISCONNECT_GRACE_MS = 4_000;

const ICE_URL_RE = /^(stuns?|turns?):(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UTF8_DECODER = new TextDecoder();

/** Active wire transport for a Link session (route stays "direct" | "relay" so peer is never LAN). */
export type LinkTransport = "direct" | "peer" | "relay";
export type PeerState = "idle" | "connecting" | "open" | "failed";

export type PeerIceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type NormalizedIceServer = {
  urls: string[];
  username?: string;
  credential?: string;
};

export type PeerCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
};

export type PeerConfigResponse = {
  enabled: boolean;
  iceServers: PeerIceServer[];
  iceTransportPolicy?: "all" | "relay";
  maxChunkBytes?: number;
  protocol?: number;
};

export type PeerOfferResponse = {
  peerId: string;
  answer: { type: "answer"; sdp: string };
  candidates?: PeerCandidate[];
  done?: boolean;
};

export type PeerCandidateResponse = {
  candidates?: PeerCandidate[];
  done?: boolean;
};

export type DataChannelLike = {
  readonly readyState: string;
  readonly bufferedAmount?: number;
  bufferedAmountLowThreshold?: number;
  binaryType?: string;
  send(data: Uint8Array | ArrayBuffer): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
};

export type PeerConnectionLike = {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  readonly iceGatheringState?: string;
  readonly localDescription?: { type?: string | null; sdp?: string } | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): DataChannelLike;
  createOffer(options?: Record<string, unknown>): Promise<{ type?: string | null; sdp: string }>;
  setLocalDescription(description: { type: string; sdp: string }): Promise<void>;
  setRemoteDescription(description: { type: string; sdp: string }): Promise<void>;
  addIceCandidate(candidate: PeerCandidate): Promise<void>;
  close(): void | Promise<void>;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
};

export type PeerAdapter = {
  createPeerConnection(config: {
    iceServers: NormalizedIceServer[];
    iceTransportPolicy?: "all" | "relay";
  }): PeerConnectionLike | Promise<PeerConnectionLike>;
};

export type PeerOptions = {
  /** Turn WebRTC peer transport on or off (default true when an adapter is provided). */
  enabled?: boolean;
  /** Platform WebRTC adapter (react-native-webrtc on mobile, werift on Node desktop). */
  adapter?: PeerAdapter;
  /** Optional explicit client-side ICE/STUN/TURN override. Never silently appends Cloudflare STUN. */
  iceServers?: PeerIceServer[];
  iceTransportPolicy?: "all" | "relay";
  /** Allow default Cloudflare STUN when on the default Botkins relay with no explicit ICE config. */
  allowDefaultStun?: boolean;
  gatherMs?: number;
  handshakeMs?: number;
  pingMs?: number;
  pongMs?: number;
  disconnectGraceMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
  onState?(state: PeerState): void;
};

export type PeerSignaling = {
  config(signal: AbortSignal): Promise<PeerConfigResponse>;
  offer(input: { type: "offer"; sdp: string; candidates: PeerCandidate[] }, signal: AbortSignal): Promise<PeerOfferResponse>;
  candidate(input: { peerId: string; candidates: PeerCandidate[]; done: boolean }, signal: AbortSignal): Promise<PeerCandidateResponse>;
  close(input: { peerId: string }): Promise<unknown>;
};

export type PeerResponse = {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
};

/** Raised when a DataChannel request cannot complete because the peer transport closed or failed. */
export class PeerTransportError extends Error {
  readonly beforeSend: boolean;
  readonly drained?: Promise<void>;
  constructor(message: string, beforeSend = false, drained?: Promise<void>) {
    super(message);
    this.name = "PeerTransportError";
    this.beforeSend = beforeSend;
    this.drained = drained;
  }
}

export class PeerDisabledError extends Error {
  constructor(message = "Peer transport is disabled.") {
    super(message);
    this.name = "PeerDisabledError";
  }
}

function cleanIceUrl(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("ICE server URL must be text.");
  const url = raw.trim();
  if (!url || url.length > 256 || CONTROL_RE.test(url)) throw new Error("Invalid ICE server URL.");
  const match = ICE_URL_RE.exec(url);
  if (!match) throw new Error("ICE server URLs must use stun:, stuns:, turn:, or turns:.");
  if (match[3] !== undefined) {
    const port = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid ICE server port.");
  }
  return url;
}

/** Validates and normalizes an array of STUN/TURN ICE server entries. */
export function cleanIceServers(input: unknown): NormalizedIceServer[] {
  if (!Array.isArray(input)) throw new Error("ICE servers must be a list.");
  if (input.length > MAX_ICE_SERVERS) throw new Error("Too many ICE servers.");
  const out: NormalizedIceServer[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid ICE server entry.");
    const rec = entry as { urls?: unknown; url?: unknown; username?: unknown; credential?: unknown };
    const rawUrls = Array.isArray(rec.urls) ? rec.urls : typeof rec.urls === "string" ? [rec.urls] : typeof rec.url === "string" ? [rec.url] : null;
    if (!rawUrls || !rawUrls.length || rawUrls.length > MAX_URLS_PER_SERVER) throw new Error("Invalid ICE server URL list.");
    const urls = rawUrls.map(cleanIceUrl);
    const hasTurn = urls.some((u) => /^turns?:/i.test(u));
    const server: NormalizedIceServer = { urls };
    for (const field of ["username", "credential"] as const) {
      const val = rec[field];
      if (val === undefined || val === null || val === "") continue;
      if (!hasTurn) throw new Error("ICE credentials are allowed only on TURN servers.");
      if (typeof val !== "string" || val.length > 512 || CONTROL_RE.test(val)) throw new Error("Invalid TURN " + field + ".");
      server[field] = val;
    }
    out.push(server);
  }
  return out;
}

/** Extracts the relay hostname[:port] from a `relay!<room>@<host>` address, or null. */
export function relayHostOf(entry: string | null | undefined): string | null {
  if (!entry) return null;
  const parsed = parseRelayHost(entry);
  return parsed ? parsed.host.toLowerCase() : null;
}

/**
 * Resolves the client's ICE server policy:
 *   - Disabled => []
 *   - Explicit client iceServers => validated explicit list only
 *   - Authenticated host iceServers from link.peer.config => validated host list (even [])
 *   - Fallback => Cloudflare STUN ONLY on the default Botkins relay (relay.botkins.app) when
 *     allowDefaultStun !== false; custom relay hosts and non-relay routes default to [].
 */
export function resolveClientIceServers(input: {
  enabled?: boolean;
  relayHost?: string | null;
  clientIceServers?: PeerIceServer[] | null;
  hostIceServers?: PeerIceServer[] | null;
  allowDefaultStun?: boolean;
}): NormalizedIceServer[] {
  if (input.enabled === false) return [];
  if (input.clientIceServers !== undefined && input.clientIceServers !== null) {
    return cleanIceServers(input.clientIceServers);
  }
  if (input.hostIceServers !== undefined && input.hostIceServers !== null) {
    return cleanIceServers(input.hostIceServers);
  }
  const host = input.relayHost?.toLowerCase() ?? null;
  if (input.allowDefaultStun !== false && host === DEFAULT_RELAY_HOST) {
    return [{ urls: [DEFAULT_STUN_URL] }];
  }
  return [];
}

/** Splits a logical Link peer frame into <= `maxChunk` payload SCTP messages. */
export function encodeChunkFrames(msgId: number, payload: Uint8Array, maxChunk = MAX_PEER_CHUNK): Uint8Array[] {
  if (payload.byteLength > MAX_PEER_FRAME) throw new Error("Peer frame exceeds limit");
  const total = payload.byteLength;
  const count = Math.max(1, Math.ceil(total / maxChunk));
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * maxChunk;
    const end = Math.min(total, start + maxChunk);
    const slice = payload.subarray(start, end);
    const frame = new Uint8Array(CHUNK_HEADER + slice.byteLength);
    const view = new DataView(frame.buffer);
    frame[0] = (i === 0 ? CHUNK_FIRST : 0) | (i === count - 1 ? CHUNK_LAST : 0);
    view.setUint32(1, msgId >>> 0, false);
    view.setUint32(5, total >>> 0, false);
    frame[9] = 0;
    frame.set(slice, CHUNK_HEADER);
    out.push(frame);
  }
  return out;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Reassembles bounded chunked DataChannel packets into complete logical Link frames. */
export class ChunkAssembler {
  private pending = new Map<number, { buf: Uint8Array; offset: number; total: number }>();
  private buffered = 0;

  push(raw: unknown): Uint8Array | null {
    const packet = toBytes(raw);
    if (!packet || packet.byteLength < CHUNK_HEADER) throw new Error("Short chunk header");
    const flags = packet[0];
    if ((flags & ~(CHUNK_FIRST | CHUNK_LAST)) !== 0 || packet[9] !== 0) throw new Error("Invalid chunk flags");
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const msgId = view.getUint32(1, false);
    const total = view.getUint32(5, false);
    const body = packet.subarray(CHUNK_HEADER);
    if (total > MAX_PEER_FRAME || body.byteLength > MAX_PEER_CHUNK) throw new Error("Oversize chunk");

    if (flags === (CHUNK_FIRST | CHUNK_LAST)) {
      if (this.pending.has(msgId) || body.byteLength !== total) throw new Error("Mismatched single chunk");
      return body.slice();
    }

    if (flags & CHUNK_FIRST) {
      if (this.pending.has(msgId) || body.byteLength > total) throw new Error("Duplicate first chunk");
      if (this.pending.size >= MAX_ASSEMBLING || this.buffered + total > MAX_ASSEMBLING_BYTES) throw new Error("Assembler buffer limit");
      const buf = new Uint8Array(total);
      buf.set(body, 0);
      this.buffered += total;
      this.pending.set(msgId, { buf, offset: body.byteLength, total });
      return null;
    }

    const entry = this.pending.get(msgId);
    if (!entry || entry.total !== total || entry.offset + body.byteLength > entry.total) throw new Error("Unexpected continuation chunk");
    entry.buf.set(body, entry.offset);
    entry.offset += body.byteLength;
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

function serializeCandidate(raw: unknown): PeerCandidate | null {
  if (!raw || typeof raw !== "object") return null;
  const cand = raw as { candidate?: unknown; sdpMid?: unknown; sdpMLineIndex?: unknown };
  if (typeof cand.candidate !== "string" || !cand.candidate || cand.candidate.length > 1024 || CONTROL_RE.test(cand.candidate)) return null;
  const out: PeerCandidate = { candidate: cand.candidate };
  if (typeof cand.sdpMid === "string" && cand.sdpMid.length <= 64 && !CONTROL_RE.test(cand.sdpMid)) out.sdpMid = cand.sdpMid;
  else if (cand.sdpMid === null) out.sdpMid = null;
  if (typeof cand.sdpMLineIndex === "number" && Number.isInteger(cand.sdpMLineIndex) && cand.sdpMLineIndex >= 0 && cand.sdpMLineIndex <= 64) {
    out.sdpMLineIndex = cand.sdpMLineIndex;
  } else if (cand.sdpMLineIndex === null) {
    out.sdpMLineIndex = null;
  }
  return out;
}

function abortError(message = "The request was cancelled"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | undefined) {
  if (timer && typeof timer === "object" && "unref" in timer && typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
}

function encodeRpcRequest(reqId: number, sessionId: string, sealedBody: Uint8Array, wantsPush: boolean): Uint8Array {
  const sessionBytes = utf8(sessionId);
  if (sessionBytes.byteLength > 255) throw new Error("Session id too long");
  const frame = new Uint8Array(7 + sessionBytes.byteLength + sealedBody.byteLength);
  const view = new DataView(frame.buffer);
  frame[0] = FRAME_RPC_REQ;
  view.setUint32(1, reqId >>> 0, false);
  frame[5] = wantsPush ? REQ_FLAG_PUSH : 0;
  frame[6] = sessionBytes.byteLength;
  frame.set(sessionBytes, 7);
  frame.set(sealedBody, 7 + sessionBytes.byteLength);
  return frame;
}

function encodeCancel(reqId: number): Uint8Array {
  const frame = new Uint8Array(5);
  frame[0] = FRAME_RPC_CANCEL;
  new DataView(frame.buffer).setUint32(1, reqId >>> 0, false);
  return frame;
}

function encodePing(kind: number, pingId: number): Uint8Array {
  const frame = new Uint8Array(5);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(1, pingId >>> 0, false);
  return frame;
}

type PendingRequest = {
  resolve(res: PeerResponse): void;
  reject(err: Error): void;
  onPart?: (part: Uint8Array) => void;
  cleanup(): void;
};

/**
 * One open WebRTC DataChannel peer connection bound to an existing Link session.
 * Carries sealed Link RPC requests, answers and follow push frames over chunked SCTP messages.
 */
export class PeerClient {
  readonly peerId: string;
  private pc: PeerConnectionLike;
  private channel: DataChannelLike;
  private maxChunk: number;
  private closed = false;
  private isOpen = false;
  private assembler = new ChunkAssembler();
  private pending = new Map<number, PendingRequest>();
  private nextReqId = 0;
  private nextMsgId = 0;
  private nextPingId = 0;
  private sendChain: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private pingTimer: ReturnType<typeof setTimeout> | undefined;
  private lastHeard = Date.now();
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingMs: number;
  private pongMs: number;
  private disconnectGraceMs: number;
  private onCloseCallbacks = new Set<(reason: string) => void>();

  private constructor(init: {
    peerId: string;
    pc: PeerConnectionLike;
    channel: DataChannelLike;
    maxChunk: number;
    pingMs: number;
    pongMs: number;
    disconnectGraceMs: number;
  }) {
    this.peerId = init.peerId;
    this.pc = init.pc;
    this.channel = init.channel;
    this.maxChunk = init.maxChunk;
    this.pingMs = init.pingMs;
    this.pongMs = init.pongMs;
    this.disconnectGraceMs = init.disconnectGraceMs;
    this.isOpen = this.channel.readyState === "open";

    this.channel.addEventListener("message", (event) => {
      const data = event && typeof event === "object" && "data" in event ? (event as { data: unknown }).data : event;
      this.handlePacket(data);
    });
    const onDown = () => this.close("channel-closed", false);
    this.channel.addEventListener("close", onDown);
    this.channel.addEventListener("error", onDown);

    const onState = () => {
      if (this.closed) return;
      const state = this.pc.connectionState ?? this.pc.iceConnectionState;
      const ice = this.pc.iceConnectionState;
      if (state === "failed" || state === "closed" || ice === "failed" || ice === "closed") {
        this.close("connection-" + (state || ice), false);
        return;
      }
      if (state === "disconnected" || ice === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = undefined;
            if (this.closed) return;
            const now = this.pc.connectionState ?? this.pc.iceConnectionState;
            if (now === "disconnected" || now === "failed" || now === "closed" || this.pc.iceConnectionState === "disconnected") {
              this.close("disconnected", false);
            }
          }, this.disconnectGraceMs);
          unrefTimer(this.disconnectTimer);
        }
        return;
      }
      if (this.disconnectTimer && (state === "connected" || ice === "connected" || ice === "completed")) {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = undefined;
      }
    };
    this.pc.addEventListener("connectionstatechange", onState);
    this.pc.addEventListener("iceconnectionstatechange", onState);

    if (this.pingMs > 0) this.schedulePing(this.pingMs);
  }

  get open(): boolean {
    return !this.closed && this.isOpen && this.channel.readyState === "open";
  }

  get hasActiveCalls(): boolean {
    for (const request of this.pending.values()) if (!request.onPart) return true;
    return false;
  }

  onClose(fn: (reason: string) => void): () => void {
    if (this.closed) {
      fn("closed");
      return () => {};
    }
    this.onCloseCallbacks.add(fn);
    return () => {
      this.onCloseCallbacks.delete(fn);
    };
  }

  /**
   * Negotiates a WebRTC peer connection over the existing authenticated Link session.
   * Resolves only once DataChannel `"botkins-link"` reaches readyState `"open"`.
   */
  static async connect(params: {
    adapter: PeerAdapter;
    signaling: PeerSignaling;
    relayHost: string | null;
    options?: PeerOptions;
    signal?: AbortSignal;
  }): Promise<PeerClient> {
    const { adapter, signaling, relayHost, options = {}, signal } = params;
    if (options.enabled === false) throw new PeerDisabledError();
    if (signal?.aborted) throw abortError();

    const gatherMs = options.gatherMs ?? DEFAULT_GATHER_MS;
    const handshakeMs = options.handshakeMs ?? DEFAULT_HANDSHAKE_MS;
    const pingMs = options.pingMs ?? DEFAULT_PING_MS;
    const pongMs = options.pongMs ?? DEFAULT_PONG_MS;
    const disconnectGraceMs = options.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;

    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    const deadlineTimer = setTimeout(() => controller.abort(), handshakeMs);
    unrefTimer(deadlineTimer);

    let pc: PeerConnectionLike | null = null;
    let channel: DataChannelLike | null = null;
    let peerId: string | null = null;
    let settled = false;

    const cleanupFailure = () => {
      if (settled) return;
      settled = true;
      try { channel?.close(); } catch {}
      try { void pc?.close(); } catch {}
      if (peerId) void signaling.close({ peerId }).catch(() => {});
    };

    try {
      const cfg = await signaling.config(controller.signal);
      if (controller.signal.aborted) throw abortError();
      if (!cfg?.enabled) throw new PeerDisabledError("Peer connections are disabled on this computer.");

      const iceServers = resolveClientIceServers({
        enabled: true,
        relayHost,
        clientIceServers: options.iceServers,
        hostIceServers: cfg.iceServers,
        allowDefaultStun: options.allowDefaultStun,
      });
      const iceTransportPolicy = options.iceTransportPolicy ?? (cfg.iceTransportPolicy === "all" || cfg.iceTransportPolicy === "relay" ? cfg.iceTransportPolicy : undefined);
      const maxChunk = Number.isInteger(cfg.maxChunkBytes) && cfg.maxChunkBytes! >= 1024 && cfg.maxChunkBytes! <= MAX_PEER_CHUNK ? cfg.maxChunkBytes! : MAX_PEER_CHUNK;

      pc = await adapter.createPeerConnection({
        iceServers,
        ...(iceTransportPolicy && { iceTransportPolicy }),
      });
      if (controller.signal.aborted) throw abortError();

      const localCandidates: PeerCandidate[] = [];
      let localDone = pc.iceGatheringState === "complete";
      let notifyCandidate: (() => void) | null = null;
      const wakeCandidate = () => { notifyCandidate?.(); };

      pc.addEventListener("icecandidate", (event) => {
        const raw = event && typeof event === "object" && "candidate" in event ? (event as { candidate: unknown }).candidate : event;
        if (!raw) {
          localDone = true;
          wakeCandidate();
          return;
        }
        const cand = serializeCandidate(raw);
        if (cand && localCandidates.length < MAX_CANDIDATES) {
          localCandidates.push(cand);
          wakeCandidate();
        }
      });
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc?.iceGatheringState === "complete") {
          localDone = true;
          wakeCandidate();
        }
      });

      channel = pc.createDataChannel(PEER_CHANNEL_LABEL, { ordered: true });
      try {
        channel.binaryType = "arraybuffer";
      } catch {}
      try {
        channel.bufferedAmountLowThreshold = SEND_LOW_WATER;
      } catch {}

      // Signaling can fail or be cancelled before we reach the channel wait. Keep an early
      // failure as a result so it cannot also surface as an unhandled rejection.
      const channelOpen = new Promise<Error | undefined>((resolve) => {
        if (channel!.readyState === "open") return resolve(undefined);
        const onOpen = () => {
          finish();
          resolve(undefined);
        };
        const onFail = () => {
          finish();
          resolve(new PeerTransportError("Peer DataChannel closed during setup", true));
        };
        const onConnState = () => {
          const s = pc?.connectionState;
          const ice = pc?.iceConnectionState;
          if (s === "failed" || s === "closed" || ice === "failed" || ice === "closed") onFail();
        };
        const onAbort = () => {
          finish();
          resolve(abortError("Peer handshake timed out"));
        };
        const finish = () => {
          channel?.removeEventListener?.("open", onOpen);
          channel?.removeEventListener?.("close", onFail);
          channel?.removeEventListener?.("error", onFail);
          pc?.removeEventListener?.("connectionstatechange", onConnState);
          pc?.removeEventListener?.("iceconnectionstatechange", onConnState);
          controller.signal.removeEventListener("abort", onAbort);
        };
        channel!.addEventListener("open", onOpen);
        channel!.addEventListener("close", onFail);
        channel!.addEventListener("error", onFail);
        pc!.addEventListener("connectionstatechange", onConnState);
        pc!.addEventListener("iceconnectionstatechange", onConnState);
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });

      const offer = await pc.createOffer({});
      if (controller.signal.aborted) throw abortError();
      await pc.setLocalDescription({ type: "offer", sdp: offer.sdp });
      if (controller.signal.aborted) throw abortError();

      // Brief gather window so initial local/srflx candidates accompany the offer.
      if (!localDone && gatherMs > 0) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", finish);
            if (notifyCandidate === check) notifyCandidate = null;
            resolve();
          };
          const check = () => {
            if (localDone) finish();
          };
          notifyCandidate = check;
          const timer = setTimeout(finish, gatherMs);
          unrefTimer(timer);
          controller.signal.addEventListener("abort", finish, { once: true });
        });
      }
      if (controller.signal.aborted) throw abortError();

      const offerSdp = pc.localDescription?.sdp || offer.sdp;
      const initialCandidates = localCandidates.splice(0);
      const reply = await signaling.offer({ type: "offer", sdp: offerSdp, candidates: initialCandidates }, controller.signal);
      peerId = reply.peerId;
      if (controller.signal.aborted) throw abortError();
      if (!reply?.peerId || reply.answer?.type !== "answer" || typeof reply.answer.sdp !== "string") {
        throw new PeerTransportError("Invalid peer answer from computer", true);
      }

      await pc.setRemoteDescription({ type: "answer", sdp: reply.answer.sdp });
      for (const raw of reply.candidates ?? []) {
        const cand = serializeCandidate(raw);
        if (!cand) continue;
        await pc.addIceCandidate(cand).catch(() => {});
      }

      let hostDone = reply.done === true;
      // Background trickle exchange runs concurrently while waiting for the DataChannel to open.
      let trickleStopped = false;
      const trickleLoop = (async () => {
        let pollMs = FIRST_ICE_POLL_MS;
        for (let round = 0; round < MAX_TRICKLE_ROUNDS && !trickleStopped && !controller.signal.aborted; round++) {
          if (channel!.readyState === "open") break;
          if (!localCandidates.length && localDone && hostDone) break;
          if (!localCandidates.length) {
            await new Promise<void>((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", finish);
                if (notifyCandidate === finish) notifyCandidate = null;
                resolve();
              };
              notifyCandidate = finish;
              // Once the host is done, only a local candidate or the channel deadline can help.
              const timer = hostDone ? undefined : setTimeout(finish, pollMs);
              unrefTimer(timer);
              controller.signal.addEventListener("abort", finish, { once: true });
            });
          }
          if (trickleStopped || controller.signal.aborted || channel!.readyState === "open") break;
          const batch = localCandidates.splice(0, 32);
          if (!batch.length && hostDone) continue;
          try {
            const res = await signaling.candidate({ peerId: peerId!, candidates: batch, done: localDone }, controller.signal);
            pollMs = res.candidates?.length || batch.length ? FIRST_ICE_POLL_MS : Math.min(MAX_ICE_POLL_MS, pollMs * 2);
            for (const raw of res.candidates ?? []) {
              const cand = serializeCandidate(raw);
              if (!cand) continue;
              await pc!.addIceCandidate(cand).catch(() => {});
            }
            if (res.done) hostDone = true;
          } catch {
            break;
          }
        }
      })();

      try {
        const failure = await channelOpen;
        if (failure) throw failure;
      } finally {
        trickleStopped = true;
        wakeCandidate();
        void trickleLoop.catch(() => {});
      }

      if (signal?.aborted) throw abortError();
      settled = true;
      return new PeerClient({
        peerId: peerId!,
        pc: pc!,
        channel: channel!,
        maxChunk,
        pingMs,
        pongMs,
        disconnectGraceMs,
      });
    } catch (error) {
      cleanupFailure();
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  /** Sends one sealed Link RPC request over the DataChannel and waits for its sealed answer. */
  request(
    sessionId: string,
    sealedBody: Uint8Array,
    signal?: AbortSignal,
    onPart?: (part: Uint8Array) => void,
  ): Promise<PeerResponse> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (!this.open) return Promise.reject(new PeerTransportError("Peer DataChannel is closed", true));

    const reqId = (this.nextReqId = (this.nextReqId + 1) >>> 0 || 1);
    const frame = encodeRpcRequest(reqId, sessionId, sealedBody, !!onPart);
    // Leave room for a follow. If queued bytes displace it anyway, signal when that batch drains.
    const reserveFollow = !onPart && this.pending.size === MAX_REQUESTS_PER_PEER - 1 &&
      ![...this.pending.values()].some((request) => request.onPart);
    const bytePressure = this.queuedBytes + frame.length > MAX_ASSEMBLING_BYTES;
    if (reserveFollow || bytePressure || this.pending.size >= MAX_REQUESTS_PER_PEER) {
      const drained = bytePressure && onPart && this.queuedBytes > 0 ? this.sendChain : undefined;
      return Promise.reject(new PeerTransportError("Peer queue full", true, drained));
    }

    return new Promise<PeerResponse>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(reqId)) return;
        if (this.open) this.enqueueSend(encodeCancel(reqId));
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      this.pending.set(reqId, { resolve, reject, onPart, cleanup });
      this.enqueueSend(frame);
    });
  }

  private enqueueSend(frame: Uint8Array) {
    if (!this.open) return;
    const msgId = (this.nextMsgId = (this.nextMsgId + 1) >>> 0 || 1);
    const chunks = encodeChunkFrames(msgId, frame, this.maxChunk);
    this.queuedBytes += frame.length;
    this.sendChain = this.sendChain
      .then(async () => {
        for (const chunk of chunks) {
          if (!this.open) return;
          while (this.open && (this.channel.bufferedAmount ?? 0) > SEND_HIGH_WATER) await this.waitDrain();
          if (!this.open) return;
          this.channel.send(chunk);
        }
      })
      .catch(() => {
        this.close("send-error", false);
      }).finally(() => { this.queuedBytes -= frame.length; });
  }

  private waitDrain(): Promise<void> {
    if (!this.open || (this.channel.bufferedAmount ?? 0) <= SEND_HIGH_WATER) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.channel.removeEventListener?.("bufferedamountlow", finish);
        this.channel.removeEventListener?.("close", finish);
        resolve();
      };
      this.channel.addEventListener("bufferedamountlow", finish);
      this.channel.addEventListener("close", finish);
      const timer = setTimeout(finish, 50);
      unrefTimer(timer);
    });
  }

  // Check the deadline only when the timer fires. Reply fragments prove liveness
  // without allocating a new timer or sending a ping for each fragment.
  private schedulePing(delay: number) {
    this.pingTimer = setTimeout(() => {
      if (!this.open) return;
      const remaining = this.pingMs - (Date.now() - this.lastHeard);
      if (remaining <= 0) this.sendPing();
      this.schedulePing(remaining > 0 ? Math.min(this.pingMs, remaining) : this.pingMs);
    }, delay);
    unrefTimer(this.pingTimer);
  }

  private sendPing() {
    if (!this.open || this.pongTimer) return;
    const id = (this.nextPingId = (this.nextPingId + 1) >>> 0 || 1);
    this.enqueueSend(encodePing(FRAME_PING, id));
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined;
      if (!this.closed) this.close("ping-timeout", false);
    }, this.pongMs);
    unrefTimer(this.pongTimer);
  }

  private clearPong() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private handlePacket(raw: unknown) {
    if (this.closed) return;
    this.lastHeard = Date.now();
    this.clearPong();
    let frame: Uint8Array | null;
    try {
      frame = this.assembler.push(raw);
    } catch {
      this.close("malformed", false);
      return;
    }
    if (!frame || !frame.byteLength) return;
    const kind = frame[0];
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

    if (kind === FRAME_BYE) {
      this.close("remote-bye", false);
      return;
    }
    if (kind === FRAME_PING) {
      if (frame.byteLength === 5) this.enqueueSend(encodePing(FRAME_PONG, view.getUint32(1, false)));
      return;
    }
    if (kind === FRAME_PONG) return;

    if (kind === FRAME_FOLLOW_PART) {
      if (frame.byteLength < 5) {
        this.close("short-part", false);
        return;
      }
      const reqId = view.getUint32(1, false);
      const entry = this.pending.get(reqId);
      if (!entry?.onPart) return;
      try {
        entry.onPart(frame.subarray(5));
      } catch (error) {
        this.pending.delete(reqId);
        entry.cleanup();
        if (this.open) this.enqueueSend(encodeCancel(reqId));
        entry.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }

    if (kind === FRAME_RPC_RES) {
      if (frame.byteLength < 7) {
        this.close("short-answer", false);
        return;
      }
      const reqId = view.getUint32(1, false);
      const status = view.getUint16(5, false);
      const body = frame.slice(7);
      const entry = this.pending.get(reqId);
      if (!entry) return;
      this.pending.delete(reqId);
      entry.cleanup();
      const response: PeerResponse = {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        json: async () => JSON.parse(UTF8_DECODER.decode(body)),
      };
      entry.resolve(response);
      return;
    }

    this.close("unknown-frame", false);
  }

  /** Closes the DataChannel and PeerConnection cleanly, rejecting any in-flight requests. */
  close(reason = "close", sendBye = true) {
    if (this.closed) return;
    this.closed = true;
    this.isOpen = false;
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = undefined;
    }
    this.clearPong();
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
    }
    if (sendBye && this.channel.readyState === "open") {
      try {
        for (const chunk of encodeChunkFrames((this.nextMsgId = (this.nextMsgId + 1) >>> 0 || 1), new Uint8Array([FRAME_BYE]), this.maxChunk)) {
          this.channel.send(chunk);
        }
      } catch {}
    }
    const err = new PeerTransportError("Peer DataChannel closed (" + reason + ")", false);
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(err);
    }
    this.pending.clear();
    this.assembler.clear();
    try {
      this.channel.close();
    } catch {}
    try {
      void this.pc.close();
    } catch {}
    for (const fn of [...this.onCloseCallbacks]) {
      try { fn(reason); } catch {}
    }
    this.onCloseCallbacks.clear();
  }
}
