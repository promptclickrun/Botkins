// Lazy-loaded WebRTC peer adapter for the phone app, backed by the existing `react-native-webrtc`
// native module. A build or test environment without the native module returns null instead of
// crashing, so LinkClient falls back cleanly to the relay.
import type { DataChannelLike, PeerAdapter, PeerCandidate, PeerConnectionLike, PeerOptions } from "@/link/peer";

type NativeWebRTCModule = {
  RTCPeerConnection: new (config?: Record<string, unknown>) => {
    readonly connectionState?: string;
    readonly iceConnectionState?: string;
    readonly iceGatheringState?: string;
    readonly localDescription?: { type?: string | null; sdp?: string } | null;
    createDataChannel(label: string, init?: { ordered?: boolean }): {
      readonly readyState: string;
      readonly bufferedAmount?: number;
      bufferedAmountLowThreshold?: number;
      binaryType?: string;
      send(data: ArrayBuffer): void;
      close(): void;
      addEventListener(type: string, listener: (event: unknown) => void): void;
      removeEventListener?(type: string, listener: (event: unknown) => void): void;
    };
    createOffer(options?: Record<string, unknown>): Promise<{ type?: string | null; sdp: string }>;
    setLocalDescription(description: unknown): Promise<void>;
    setRemoteDescription(description: unknown): Promise<void>;
    addIceCandidate(candidate: unknown): Promise<void>;
    close(): void;
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener?(type: string, listener: (event: unknown) => void): void;
  };
  RTCSessionDescription?: new (init: { type: string; sdp: string }) => unknown;
  RTCIceCandidate?: new (init: PeerCandidate) => unknown;
};

function toExactArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) {
    return data.buffer;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

/** Wraps a `react-native-webrtc`-shaped module as a platform-neutral PeerAdapter. */
export function adaptWebRTCModule(mod: NativeWebRTCModule | null | undefined): PeerAdapter | null {
  if (!mod || typeof mod.RTCPeerConnection !== "function") return null;
  const { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate } = mod;
  return {
    createPeerConnection(config) {
      const pc = new RTCPeerConnection({
        iceServers: config.iceServers,
        ...(config.iceTransportPolicy && { iceTransportPolicy: config.iceTransportPolicy }),
      });
      const wrapped: PeerConnectionLike = {
        get connectionState() { return pc.connectionState; },
        get iceConnectionState() { return pc.iceConnectionState; },
        get iceGatheringState() { return pc.iceGatheringState; },
        get localDescription() { return pc.localDescription; },
        createDataChannel(label, init): DataChannelLike {
          const dc = pc.createDataChannel(label, init);
          return {
            get readyState() { return dc.readyState; },
            get bufferedAmount() { return dc.bufferedAmount; },
            get bufferedAmountLowThreshold() { return dc.bufferedAmountLowThreshold; },
            set bufferedAmountLowThreshold(value) { dc.bufferedAmountLowThreshold = value; },
            get binaryType() { return dc.binaryType; },
            set binaryType(value) { dc.binaryType = value; },
            send(data) { dc.send(toExactArrayBuffer(data)); },
            close() { dc.close(); },
            addEventListener(type, listener) { dc.addEventListener(type, listener); },
            removeEventListener(type, listener) { dc.removeEventListener?.(type, listener); },
          };
        },
        createOffer(options) {
          return pc.createOffer(options ?? {});
        },
        setLocalDescription(description) {
          return pc.setLocalDescription(RTCSessionDescription ? new RTCSessionDescription(description) : description);
        },
        setRemoteDescription(description) {
          return pc.setRemoteDescription(RTCSessionDescription ? new RTCSessionDescription(description) : description);
        },
        addIceCandidate(candidate) {
          return pc.addIceCandidate(RTCIceCandidate ? new RTCIceCandidate(candidate) : candidate);
        },
        close() {
          pc.close();
        },
        addEventListener(type, listener) {
          pc.addEventListener(type, listener);
        },
        removeEventListener(type, listener) {
          pc.removeEventListener?.(type, listener);
        },
      };
      return wrapped;
    },
  };
}

let cachedAdapter: PeerAdapter | null | undefined;

/** Loads `react-native-webrtc` lazily once and returns a PeerAdapter, or null when unavailable. */
export function nativePeerAdapter(): PeerAdapter | null {
  if (cachedAdapter !== undefined) return cachedAdapter;
  try {
    const mod = require("react-native-webrtc") as NativeWebRTCModule;
    cachedAdapter = adaptWebRTCModule(mod);
  } catch {
    cachedAdapter = null;
  }
  return cachedAdapter;
}

/** Ready-to-pass `LinkClient` peer options for the phone app, or `false` when WebRTC is unavailable. */
export function nativePeerOptions(overrides: Omit<PeerOptions, "adapter"> = {}): PeerOptions | false {
  if (overrides.enabled === false) return false;
  const adapter = nativePeerAdapter();
  if (!adapter) return false;
  return { ...overrides, adapter };
}
