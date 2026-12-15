// The subscription app-server negotiates the SDP. All computer events use
// the ordered data channel, never an audio track or a second API connection.
import { EventEmitter } from "node:events";
import { RTCPeerConnection } from "werift";

const failure = () => new Error("The subscription real-time channel closed.");

export function chatGPTEvents(voice, { signal, system }) {
  signal.throwIfAborted();
  const socket = new EventEmitter();
  const lifetime = new AbortController();
  const pc = new RTCPeerConnection({ iceServers: [], iceUseDefaultStunServer: false });
  pc.addTransceiver("audio", { direction: "recvonly" });
  const channel = pc.createDataChannel("oai-events", { ordered: true });
  let session,
    ended = false;
  socket.readyState = 0;
  Object.defineProperty(socket, "bufferedAmount", { get: () => channel.bufferedAmount });
  function close() {
    if (ended) return;
    ended = true;
    socket.readyState = 3;
    signal.removeEventListener("abort", close);
    lifetime.abort();
    if (session) void voice.stopComputer(session.id).catch(() => {});
    void pc.close().catch(() => {});
    socket.emit("close");
  }
  socket.terminate = close;
  socket.send = (text, callback) => {
    const limit = pc.sctpTransport?.remoteMaxMessageSize ?? 65536;
    if (
      ended ||
      signal.aborted ||
      channel.readyState !== "open" ||
      typeof text !== "string" ||
      Buffer.byteLength(text) > Math.min(limit || 4000000, 4000000)
    )
      throw failure();
    channel.send(text);
    callback?.();
  };
  signal.addEventListener("abort", close, { once: true });
  pc.connectionStateChange.subscribe((state) => {
    if (["disconnected", "failed", "closed"].includes(state)) close();
  });
  channel.stateChanged.subscribe((state) => {
    if (ended) return;
    if (state === "open") {
      socket.readyState = 1;
      socket.emit("open");
    } else if (state === "closed" || state === "closing") close();
  });
  channel.onMessage.subscribe((message) => {
    if (ended) return;
    if (typeof message !== "string" || Buffer.byteLength(message) > 2000000) return close();
    socket.emit("message", Buffer.from(message), false);
  });
  async function start() {
    await pc.setLocalDescription(await pc.createOffer());
    if (ended) return;
    session = await voice.computer({
      sdp: pc.localDescription.sdp,
      instructions: system,
      signal: lifetime.signal,
      onClose: close,
    });
    if (ended) return voice.stopComputer(session.id);
    await pc.setRemoteDescription({ type: "answer", sdp: session.sdp });
  }
  void start().catch(close);
  return socket;
}
