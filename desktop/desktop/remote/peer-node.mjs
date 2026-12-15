// Node.js WebRTC peer adapter for Botkins remote desktop clients ("peer-v1"), backed by pure-JS
// `werift`. Lazy-imports `werift` only when a relay session actually negotiates peer, and always
// passes `iceUseDefaultStunServer: false` so werift never contacts an unconfigured STUN server.
import { createRequire } from "node:module";

let weriftResolvable;
let weriftPromise = null;

function isFalseEnv(value) {
  return typeof value === "string" && /^(0|false|off|no)$/i.test(value.trim());
}

function splitCsv(raw) {
  return typeof raw === "string" ? raw.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

/** Synchronous check for whether `werift` is installed, without importing it at boot. */
export function hasNodePeer() {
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

function toNodeBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

/** Wraps `werift` (or an injected PeerConnection class) as a LinkClient `PeerAdapter`. */
export function createNodePeerAdapter({ RTCPeerConnection: CustomPeerConnection } = {}) {
  return {
    async createPeerConnection(config) {
      const PeerConnection = CustomPeerConnection ?? (await loadWerift());
      const pc = new PeerConnection({
        iceServers: config.iceServers,
        ...(config.iceTransportPolicy && { iceTransportPolicy: config.iceTransportPolicy }),
        // Never allow werift's built-in default STUN server when iceServers is empty.
        iceUseDefaultStunServer: false,
      });
      return {
        get connectionState() { return pc.connectionState; },
        get iceConnectionState() { return pc.iceConnectionState; },
        get iceGatheringState() { return pc.iceGatheringState; },
        get localDescription() { return pc.localDescription; },
        createDataChannel(label, init) {
          const dc = pc.createDataChannel(label, init);
          return {
            get readyState() { return dc.readyState; },
            get bufferedAmount() { return dc.bufferedAmount; },
            get bufferedAmountLowThreshold() { return dc.bufferedAmountLowThreshold; },
            set bufferedAmountLowThreshold(value) { dc.bufferedAmountLowThreshold = value; },
            get binaryType() { return dc.binaryType; },
            set binaryType(value) { dc.binaryType = value; },
            send(data) { dc.send(toNodeBuffer(data)); },
            close() { dc.close(); },
            addEventListener(type, listener) { dc.addEventListener(type, listener); },
            removeEventListener(type, listener) { dc.removeEventListener?.(type, listener); },
          };
        },
        createOffer(options) {
          return pc.createOffer(options);
        },
        setLocalDescription(description) {
          return pc.setLocalDescription(description);
        },
        setRemoteDescription(description) {
          return pc.setRemoteDescription(description);
        },
        addIceCandidate(candidate) {
          return pc.addIceCandidate(candidate);
        },
        close() {
          return pc.close();
        },
        addEventListener(type, listener) {
          pc.addEventListener(type, listener);
        },
        removeEventListener(type, listener) {
          pc.removeEventListener?.(type, listener);
        },
      };
    },
  };
}

/** Optional client peer configuration read from environment variables. */
export function nodePeerConfigFromEnv(env = process.env) {
  const out = {};
  if (isFalseEnv(env?.BOTKINS_PEER)) out.enabled = false;
  if (isFalseEnv(env?.BOTKINS_PEER_DEFAULT_STUN)) out.allowDefaultStun = false;
  const policy = env?.BOTKINS_PEER_ICE_POLICY?.trim();
  if (policy === "all" || policy === "relay") out.iceTransportPolicy = policy;
  const rawJson = env?.BOTKINS_PEER_ICE_SERVERS?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) out.iceServers = parsed;
    } catch {
      // Malformed env override is ignored rather than crashing desktop startup.
    }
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
    out.iceServers = list;
  }
  return out;
}

/** Ready-to-pass `LinkClient` peer options for remote desktop, or `false` when disabled or unavailable. */
export function nodePeerOptions(options = {}) {
  if (options === false) return false;
  const envCfg = options?.fromEnv === false ? {} : nodePeerConfigFromEnv();
  const merged = { ...envCfg, ...(options && typeof options === "object" ? options : {}) };
  if (merged.enabled === false) return false;
  if (merged.adapter) return merged;
  if (typeof merged.RTCPeerConnection === "function") {
    const { RTCPeerConnection, fromEnv: _fromEnv, ...rest } = merged;
    return { ...rest, adapter: createNodePeerAdapter({ RTCPeerConnection }) };
  }
  if (!hasNodePeer()) return false;
  const { fromEnv: _fromEnv, ...rest } = merged;
  return { ...rest, adapter: createNodePeerAdapter() };
}
