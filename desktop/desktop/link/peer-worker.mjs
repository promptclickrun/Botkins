// ICE, DTLS, SCTP, chunking and pongs run independently of the workspace. Only
// session identifiers, signaling and sealed bytes cross this boundary, never Link keys.
import { dispatch, LinkTransport } from "./transport.mjs";
import { PeerHost } from "./peer.mjs";
import { Failure } from "./tools.mjs";

export class WorkerPeerHost extends PeerHost {
  pending = new Map();
  sequence = 0;

  constructor(options) {
    super(options);
    this.transport = options.transport ?? new LinkTransport();
  }

  start() {
    const { gatherMs, handshakeMs, disconnectGraceMs, maxPeers } = this;
    const worker = this.worker = this.transport.open("peer", { gatherMs, handshakeMs, disconnectGraceMs, maxPeers });
    dispatch(worker, request => this.serve(request));
    worker.on("message", message => {
      if (this.worker !== worker || message.request) return;
      const { id, peer, log, error, value } = message;
      if (log) return this.log(log);
      if (peer) {
        if (peer.closed) this.peers.delete(peer.id);
        else this.peers.set(peer.id, peer);
        return;
      }
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      clearTimeout(call.timer);
      if (error) call.reject(new Failure(error));
      else call.resolve(value);
    });
    worker.on("error", error => this.reset(worker, error.message));
    worker.on("exit", () => this.reset(worker, "Peer transport stopped."));
    return worker;
  }

  reset(worker, reason) {
    if (this.worker !== worker) return;
    this.worker = null;
    this.peers.clear();
    if (reason) this.log("peer: " + reason);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Failure("The peer connection closed."));
    }
    this.pending.clear();
    return worker.terminate();
  }

  async call(method, session, input) {
    if (this.closing) throw new Failure("The peer connection closed.");
    if (this.pending.size >= 128) throw new Failure("Peer transport is busy.");
    const policy = method === "offer" ? this.resolvedPolicy() : undefined;
    if (policy && !policy.enabled) throw new Failure("Peer connections are disabled on this computer.");
    if (!this.worker && !policy) {
      if (method === "closePeer") return { closed: false };
      throw new Failure("That peer connection is no longer active.");
    }
    const worker = this.worker ?? this.start();
    const id = ++this.sequence;
    const owner = session && { id: session.id, deviceId: session.deviceId };
    const call = Promise.withResolvers();
    worker.postMessage({ id, method, owner, input, policy });
    call.timer = setTimeout(() => this.reset(worker, "Peer transport timed out."), method === "closeAll" ? 1000 : this.handshakeMs + 5000);
    call.timer.unref();
    this.pending.set(id, call);
    return call.promise;
  }

  offer(session, input) { return this.call("offer", session, input); }
  candidate(session, input) { return this.call("candidate", session, input); }
  closePeer(session, input) { return this.call("closePeer", session, input); }
  closeSession(id) { this.worker?.postMessage({ method: "closeSession", id }); }
  closeDevice(id) { this.worker?.postMessage({ method: "closeDevice", id }); }
  async closeAll() {
    if (this.closing) return this.closing;
    const worker = this.worker;
    if (!worker) return;
    this.closing = this.call("closeAll").catch(error => this.log("peer: " + error.message))
      .finally(() => this.reset(worker)).finally(() => { this.closing = null; });
    return this.closing;
  }
}

export function runPeer(channel, options) {
  const loaded = import("werift").then(({ RTCPeerConnection }) => createPeer(channel, options, RTCPeerConnection));
  channel.once("close", () => void loaded.then(peer => peer.closeAll(), () => {}));
  channel.on("message", async ({ id, method, owner, input, policy }) => {
    if (!method) return;
    try {
      const transport = await loaded;
      if (method === "closeSession" || method === "closeDevice") return transport[method](id);
      if (method === "offer") {
        transport.explicitIceServers = policy.iceServers;
        transport.iceTransportPolicy = policy.iceTransportPolicy;
      }
      const value = await transport[method](owner, input);
      channel.postMessage({ id, value });
    } catch (error) {
      channel.postMessage({ id, error: error instanceof Failure ? error.message : "Peer connection setup failed." });
    }
  });
}

function createPeer(channel, options, RTCPeerConnection) {
  let inFlight = 0, pendingBytes = 0;
  return new PeerHost({
    ...options, RTCPeerConnection, fromEnv: false, allowDefaultStun: false,
    log: log => channel.postMessage({ log }),
    onPeer: ({ id, sessionId, deviceId, open, closed }) => channel.postMessage({ peer: { id, sessionId, deviceId, open, closed } }),
    async serve({ session, from, body, push, gone }) {
      if (inFlight >= 64 || pendingBytes + body.length > 24 * 1024 * 1024) return { status: 429, body: Buffer.from('{"error":"busy"}') };
      inFlight++;
      pendingBytes += body.length;
      try {
        return await channel.serve({ route: "rpc", session, from, body, push, gone });
      } finally {
        inFlight--;
        pendingBytes -= body.length;
      }
    },
  });
}
