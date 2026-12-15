// One network loop per seat. Signing, failover, replay and encrypted RPC dispatch
// stay with RelayHost. A blocked workspace cannot delay pings or expire a live seat.
import { Worker, parentPort, workerData } from "node:worker_threads";

const MAX_PENDING = 16 * 1024 * 1024;
const MAX_FRAMES = 512;
const bytes = data => typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;

export class RelaySocket {
  constructor(url, protocols) {
    // Count both message queues as well as the socket's actual write buffer.
    this.counts = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
    const worker = this.worker = new Worker(new URL(import.meta.url), {
      execArgv: [], workerData: { relaySocket: true, url, protocols, counts: this.counts },
    });
    const finish = code => {
      if (this.worker !== worker) return;
      this.worker = null;
      clearTimeout(this.closing);
      void worker.terminate();
      this.onclose?.({ code });
    };
    worker.on("message", ({ type, data }) => {
      if (this.worker !== worker) return;
      if (type === "open") this.onopen?.();
      else if (type === "close") finish(data);
      else if (type === "rtt") this.rtt?.(data);
      else if (type === "frame") {
        Atomics.sub(this.counts, 2, bytes(data));
        Atomics.sub(this.counts, 3, 1);
        this.onmessage?.({ data });
      }
    });
    worker.on("error", () => finish(1006));
    worker.on("exit", () => finish(1006));
    worker.unref();
  }

  get bufferedAmount() {
    return Atomics.load(this.counts, 0) + Atomics.load(this.counts, 1);
  }

  heartbeat(interval, timeout, onRtt) {
    this.rtt = onRtt;
    this.worker?.postMessage({ type: "heartbeat", interval, timeout });
  }

  send(data) {
    if (!this.worker || this.closing) throw new Error("The relay socket is closed.");
    const size = bytes(data);
    if (this.bufferedAmount + size > MAX_PENDING) throw new Error("The relay socket is busy.");
    Atomics.add(this.counts, 0, size);
    this.worker.postMessage({ type: "send", data });
  }

  close(code = 1000) {
    if (!this.worker || this.closing) return;
    this.worker.postMessage({ type: "close", code });
    this.closing = setTimeout(() => this.worker?.terminate(), 1000);
    this.closing.unref();
  }
}

if (workerData?.relaySocket) {
  const { url, protocols, counts } = workerData;
  const socket = new WebSocket(url, protocols);
  socket.binaryType = "arraybuffer";
  let beat, dead, sent, drain, ended;
  const end = code => {
    if (ended) return;
    ended = true;
    clearInterval(beat);
    clearTimeout(dead);
    clearTimeout(drain);
    parentPort.postMessage({ type: "close", data: code });
    parentPort.close();
  };
  function buffered() {
    clearTimeout(drain);
    Atomics.store(counts, 1, socket.bufferedAmount);
    if (socket.bufferedAmount) drain = setTimeout(buffered, 20);
  }
  socket.onopen = () => parentPort.postMessage({ type: "open" });
  socket.onclose = ({ code }) => end(code);
  socket.onerror = () => end(1006);
  socket.onmessage = ({ data }) => {
    clearTimeout(dead);
    if (data === "pong") {
      if (sent != null) parentPort.postMessage({ type: "rtt", data: performance.now() - sent });
      sent = null;
      return;
    }
    const size = bytes(data);
    if (Atomics.add(counts, 2, size) + size > MAX_PENDING || Atomics.add(counts, 3, 1) >= MAX_FRAMES) {
      socket.close(4010);
      return end(4010);
    }
    parentPort.postMessage({ type: "frame", data }, typeof data === "string" ? [] : [data]);
  };
  parentPort.on("message", ({ type, data, interval, timeout, code }) => {
    if (type === "close") {
      clearInterval(beat);
      socket.close(code);
    } else if (type === "heartbeat") {
      beat = setInterval(() => {
        sent = performance.now();
        socket.send("ping");
        dead = setTimeout(() => { socket.close(); end(1006); }, timeout);
      }, interval);
    } else if (type === "send") {
      socket.send(data);
      buffered();
      Atomics.sub(counts, 0, bytes(data));
    }
  });
}
