// Network I/O runs in the Link process. Signing, failover, replay and encrypted RPC dispatch
// stay with RelayHost. A blocked workspace cannot delay pings or expire a live seat.
import { LinkTransport } from "./transport.mjs";

const MAX_PENDING = 16 * 1024 * 1024;
const MAX_FRAMES = 512;
const bytes = data => typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;

export class RelaySocket {
  constructor(url, protocols, transport = new LinkTransport()) {
    const worker = this.worker = transport.open("relay", { url, protocols });
    this.outgoing = 0;
    this.buffered = 0;
    const finish = code => {
      if (this.worker !== worker) return;
      this.worker = null;
      clearTimeout(this.closing);
      void worker.terminate();
      this.onclose?.({ code });
    };
    worker.on("message", ({ type, data, written }) => {
      if (this.worker !== worker) return;
      if (type === "open") this.onopen?.();
      else if (type === "close") finish(data);
      else if (type === "rtt") this.rtt?.(data);
      else if (type === "buffered") {
        this.outgoing -= written;
        this.buffered = data;
      } else if (type === "frame") {
        worker.postMessage({ type: "received", size: bytes(data) });
        this.onmessage?.({ data });
      }
    });
    worker.on("error", () => finish(1006));
    worker.on("exit", () => finish(1006));
  }

  get bufferedAmount() {
    return this.outgoing + this.buffered;
  }

  heartbeat(interval, timeout, onRtt) {
    this.rtt = onRtt;
    this.worker?.postMessage({ type: "heartbeat", interval, timeout });
  }

  send(data) {
    if (!this.worker || this.closing) throw new Error("The relay socket is closed.");
    const size = bytes(data);
    if (this.bufferedAmount + size > MAX_PENDING) throw new Error("The relay socket is busy.");
    this.outgoing += size;
    this.worker.postMessage({ type: "send", data });
  }

  close(code = 1000) {
    if (!this.worker || this.closing) return;
    this.worker.postMessage({ type: "close", code });
    this.closing = setTimeout(() => this.worker?.terminate(), 1000);
    this.closing.unref();
  }
}

export function runSocket(channel, { url, protocols }) {
  let incoming = 0, frames = 0;
  let socket;
  try { socket = new WebSocket(url, protocols); }
  catch { return channel.postMessage({ type: "close", data: 1006 }); }
  socket.binaryType = "arraybuffer";
  let beat, dead, sent, drain, ended;
  const end = code => {
    if (ended) return;
    ended = true;
    clearInterval(beat);
    clearTimeout(dead);
    clearTimeout(drain);
    channel.postMessage({ type: "close", data: code });
  };
  channel.once("close", () => {
    end(1000);
    socket.close();
  });
  function buffered(written = 0) {
    clearTimeout(drain);
    channel.postMessage({ type: "buffered", data: socket.bufferedAmount, written });
    if (socket.bufferedAmount) drain = setTimeout(buffered, 20);
  }
  socket.onopen = () => channel.postMessage({ type: "open" });
  socket.onclose = ({ code }) => end(code);
  socket.onerror = () => end(1006);
  socket.onmessage = ({ data }) => {
    clearTimeout(dead);
    const started = sent;
    sent = null;
    if (data === "pong") {
      if (started != null) channel.postMessage({ type: "rtt", data: performance.now() - started });
      return;
    }
    const size = bytes(data);
    if ((incoming += size) > MAX_PENDING || ++frames > MAX_FRAMES) {
      socket.close(4010);
      return end(4010);
    }
    channel.postMessage({ type: "frame", data });
  };
  channel.on("message", ({ type, data, interval, timeout, code, size }) => {
    if (ended) return;
    if (type === "received") {
      incoming -= size;
      frames--;
    } else if (type === "close") {
      clearInterval(beat);
      try { socket.close(code); } catch { socket.close(); }
    } else if (type === "heartbeat") {
      clearInterval(beat);
      beat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN || sent != null) return;
        sent = performance.now();
        socket.send("ping");
        dead = setTimeout(() => { socket.close(); end(1006); }, timeout);
      }, interval);
    } else if (type === "send") {
      if (socket.readyState !== WebSocket.OPEN) return end(1006);
      socket.send(data);
      buffered(bytes(data));
    }
  });
}
