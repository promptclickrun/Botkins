// ICE, DTLS, SCTP, chunking and pongs run independently of the workspace. Only
// session identifiers, signaling and sealed bytes cross this boundary, never Link keys.
import { MessageChannel, Worker, parentPort, workerData } from "node:worker_threads";
import { PeerHost } from "./peer.mjs";
import { Failure } from "./tools.mjs";

export class WorkerPeerHost extends PeerHost {
  pending = new Map();
  sequence = 0;

  start() {
    const { gatherMs, handshakeMs, disconnectGraceMs, maxPeers } = this;
    const worker = this.worker = new Worker(new URL(import.meta.url), {
      execArgv: [], workerData: { peerTransport: true, gatherMs, handshakeMs, disconnectGraceMs, maxPeers },
    });
    worker.on("message", message => {
      if (this.worker !== worker) return message.port?.close();
      const { id, peer, log, port, error, value } = message;
      if (port) return void this.dispatch(message);
      if (log) return this.log(log);
      if (peer) {
        if (peer.closed) this.peers.delete(peer.id);
        else this.peers.set(peer.id, peer);
        return;
      }
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (!this.pending.size) worker.unref();
      clearTimeout(call.timer);
      if (error) call.reject(new Failure(error));
      else call.resolve(value);
    });
    worker.on("error", error => this.reset(worker, error.message));
    worker.on("exit", () => this.reset(worker, "Peer transport stopped."));
    worker.unref();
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
    worker.ref();
    call.timer = setTimeout(() => this.reset(worker, "Peer transport timed out."), method === "closeAll" ? 1000 : this.handshakeMs + 5000);
    call.timer.unref();
    this.pending.set(id, call);
    return call.promise;
  }

  async dispatch({ port, session, body, from, state, follow }) {
    const controller = new AbortController();
    const gone = Promise.withResolvers();
    port.once("close", () => { controller.abort(); gone.resolve(); });
    const push = follow ? {
      closed: controller.signal,
      ready: () => Atomics.load(state, 0) === 1,
      send: part => {
        if (Atomics.compareExchange(state, 0, 1, 0) === 1) port.postMessage({ part });
      },
    } : undefined;
    try {
      if (Atomics.load(state, 0) === -1) return;
      const { status, body: answer } = await this.serve({ route: "rpc", session, from, body: Buffer.from(body), push, gone: gone.promise });
      port.postMessage({ status, body: answer });
    } catch (error) {
      this.log("peer: rpc error: " + error.message);
      port.postMessage({ status: 500, body: Buffer.from('{"error":"failed"}') });
    } finally {
      port.close();
    }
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

if (workerData?.peerTransport) void runTransport();

async function runTransport() {
  // Load before accepting offers so revocation cannot overtake the first async import.
  const { RTCPeerConnection } = await import("werift");
  let inFlight = 0, pendingBytes = 0;
  const transport = new PeerHost({
    ...workerData, RTCPeerConnection, fromEnv: false, allowDefaultStun: false,
    log: log => parentPort.postMessage({ log }),
    onPeer: ({ id, sessionId, deviceId, open, closed }) => parentPort.postMessage({ peer: { id, sessionId, deviceId, open, closed } }),
    async serve({ session, from, body, push, gone }) {
      if (inFlight >= 64 || pendingBytes + body.length > 24 * 1024 * 1024) return { status: 429, body: Buffer.from('{"error":"busy"}') };
      inFlight++;
      pendingBytes += body.length;
      const { port1, port2 } = new MessageChannel();
      const state = new Int32Array(new SharedArrayBuffer(4));
      const result = Promise.withResolvers();
      let timer;
      // Give the host one push credit at a time, only while the channel can drain.
      function credit() {
        if (push.closed.aborted) return;
        if (push.ready()) Atomics.store(state, 0, 1);
        else timer = setTimeout(credit, 20);
      }
      if (push) credit();
      port1.on("message", ({ status, body, part }) => {
        if (part) {
          push.send(Buffer.from(part));
          credit();
        } else result.resolve({ status, body: Buffer.from(body) });
      });
      port1.once("close", () => result.resolve({ status: 503 }));
      try {
        parentPort.postMessage({ port: port2, session, from, body, state, follow: !!push }, [port2]);
        return await Promise.race([result.promise, gone]);
      } finally {
        Atomics.store(state, 0, -1);
        clearTimeout(timer);
        port1.close();
        inFlight--;
        pendingBytes -= body.length;
      }
    },
  });
  parentPort.on("message", async ({ id, method, owner, input, policy }) => {
    if (method === "closeSession" || method === "closeDevice") return transport[method](id);
    try {
      if (method === "offer") {
        transport.explicitIceServers = policy.iceServers;
        transport.iceTransportPolicy = policy.iceTransportPolicy;
      }
      const value = await transport[method](owner, input);
      parentPort.postMessage({ id, value });
    } catch (error) {
      parentPort.postMessage({ id, error: error instanceof Failure ? error.message : "Peer connection setup failed." });
    }
  });
}
