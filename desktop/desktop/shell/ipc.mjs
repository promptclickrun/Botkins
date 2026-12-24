// The shell's connection to the Botkins host (rust/crates/bk-ipc, which this follows byte for byte).
//
// A frame is a four-byte big-endian length, then that many bytes. Most frames are one JSON envelope.
// A frame that carries bytes begins with a zero byte, then a four-byte big-endian length of the
// envelope, the envelope, and the bytes as they are. The envelope has a `kind`:
//
//   request  { kind, id, method, params }              answered by exactly one reply with the same id
//   reply    { kind, id, ok, value | error, code?, data? }
//   event    { kind, id, method, params }              told, never answered
//   abort    { kind, id }                              asks the other side to stop the request with that id
//
// Requests and events share one counter, which starts at 1: id 0 never appears. A request that is
// never answered is not left waiting: when the connection ends, each one fails with DISCONNECTED.
//
// Order: what one side sends is handled by the other in the order it was sent. Events run one at a
// time. A reply reaches its caller, and a request's handler starts, only after every event sent
// before it has been handled. Requests run side by side once started, so a handler that must be
// seen before the event behind it has to do that part before its first `await`.
//
// This file imports nothing of Electron.

/** The largest frame either side accepts. */
export const MAX_FRAME = 128 * 1024 * 1024;
const WITH_BYTES = 0;

/**
 * What a failed request is: words a person may read, an optional machine code, and more for whoever
 * acts on it. Its name stays "Error": Electron puts the name before the words when it hands an error
 * to a page, and the pages take off that one.
 */
export class RpcError extends Error {
  constructor(message, code, data) {
    super(message);
    if (code !== undefined && code !== null) this.code = code;
    if (data !== undefined && data !== null) this.data = data;
  }
}

/** The one sentence for a request that was under way when the connection ended. */
export const GONE_UNDER_WAY = "Botkins restarted while this was under way, so it may not have finished.";
/** The one sentence for a request made while there is no connection. */
export const NOT_CONNECTED = "Botkins is starting up. Try again in a moment.";

export const goneUnderWay = () => new RpcError(GONE_UNDER_WAY, "DISCONNECTED");
export const notConnected = () => new RpcError(NOT_CONNECTED, "DISCONNECTED");
export const cancelled = () => new RpcError("The request was cancelled.", "CANCELLED");

/** An answer with bytes beside its value. A handler returns one to send bytes back. */
export class Answer {
  constructor(value, bytes) {
    this.value = value;
    this.bytes = bytes;
  }
}

const toBuffer = (bytes) => {
  if (!bytes) return Buffer.alloc(0);
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof ArrayBuffer) return Buffer.from(bytes);
  if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError("Bytes must be a Buffer or a typed array.");
};

/** An envelope, and the bytes behind it if there are any, as the body of one frame (without the length prefix). */
export function encodeBody(envelope, bytes) {
  const json = Buffer.from(JSON.stringify(envelope), "utf8");
  const extra = toBuffer(bytes);
  if (extra.length === 0) return json;
  const head = Buffer.alloc(5);
  head[0] = WITH_BYTES;
  head.writeUInt32BE(json.length, 1);
  return Buffer.concat([head, json, extra]);
}

/** A whole frame: the length, then the body. */
export function encodeFrame(envelope, bytes, max = MAX_FRAME) {
  const body = encodeBody(envelope, bytes);
  if (body.length > max) throw new RpcError(`A message of ${body.length} bytes is over the ${max} limit.`, "TOO_LARGE");
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** The envelope and bytes of one frame's body. Throws on a body that lies about its length. */
export function decodeBody(body) {
  if (body.length === 0 || body[0] !== WITH_BYTES) return { envelope: JSON.parse(body.toString("utf8")), bytes: Buffer.alloc(0) };
  if (body.length < 5) throw new Error("the envelope is cut off");
  const length = body.readUInt32BE(1);
  const end = 5 + length;
  if (end > body.length) throw new Error("the envelope is cut off");
  return { envelope: JSON.parse(body.subarray(5, end).toString("utf8")), bytes: body.subarray(end) };
}

/** Cuts a stream of chunks into frames. A length over the limit throws, before a byte of the body is kept. */
export class FrameReader {
  constructor(max = MAX_FRAME) {
    this.max = max;
    this.chunks = [];
    this.have = 0;
    this.need = null;
  }
  /** @returns {Buffer[]} the bodies of the frames that are now complete. */
  push(chunk) {
    this.chunks.push(chunk);
    this.have += chunk.length;
    const frames = [];
    for (;;) {
      if (this.need === null) {
        if (this.have < 4) break;
        const head = this.take(4);
        this.need = head.readUInt32BE(0);
        if (this.need > this.max) throw new RangeError(`A frame of ${this.need} bytes is over the ${this.max} limit.`);
      }
      if (this.have < this.need) break;
      frames.push(this.take(this.need));
      this.need = null;
    }
    return frames;
  }
  take(count) {
    if (count === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first.length >= count) {
      const out = first.subarray(0, count);
      if (first.length === count) this.chunks.shift();
      else this.chunks[0] = first.subarray(count);
      this.have -= count;
      return out;
    }
    const joined = Buffer.concat(this.chunks, this.have);
    const out = joined.subarray(0, count);
    const rest = joined.subarray(count);
    this.chunks = rest.length ? [rest] : [];
    this.have -= count;
    return out;
  }
}

const rawOf = (value) => (value === undefined ? null : value);

/**
 * One end of a connection over a duplex stream (a socket, or a pair of pipes in a test).
 *
 * @param stream  { write, on("data"|"close"|"error"), end(), destroy() }
 * @param handlers.request  async (method, params, { bytes, signal, id }) → value | Answer. A throw is the refusal.
 * @param handlers.event    async (method, params, bytes) → void. One at a time, in order.
 * @param handlers.closed   () → void. Once, when nothing more will come.
 */
export class Peer {
  constructor(stream, { request, event, closed, max = MAX_FRAME } = {}) {
    this.stream = stream;
    this.max = max;
    this.handlers = { request, event, closed };
    this.next = 0;
    this.pending = new Map();
    this.running = new Map();
    this.reader = new FrameReader(max);
    this.queue = [];
    this.draining = false;
    this.isClosed = false;
    this.closedPromise = new Promise((resolve) => (this.resolveClosed = resolve));
    this.slow = null;
    stream.on("data", (chunk) => this.onData(chunk));
    stream.on("error", () => this.close());
    // What was read before the end is still acted on: a reply that arrived is never lost to it.
    stream.on("close", () => this.endOfInput());
    stream.on("end", () => this.endOfInput());
  }

  get closed() {
    return this.closedPromise;
  }

  onData(chunk) {
    if (this.isClosed) return;
    let bodies;
    try {
      bodies = this.reader.push(chunk);
    } catch {
      return this.close();
    }
    for (const body of bodies) {
      let decoded;
      try {
        decoded = decodeBody(body);
      } catch {
        return this.close();
      }
      if (!this.sort(decoded.envelope, decoded.bytes)) return this.close();
    }
    this.drain();
  }

  /** What was already read is acted on, and then the peer closes. */
  endOfInput() {
    this.ending = true;
    this.drain();
  }

  /** Sorts one envelope. False when the connection must end. An abort acts at once; the rest wait their turn. */
  sort(envelope, bytes) {
    if (!envelope || typeof envelope !== "object" || !Number.isSafeInteger(envelope.id) || envelope.id <= 0) return false;
    const { id } = envelope;
    switch (envelope.kind) {
      case "abort":
        this.running.get(id)?.abort();
        return true;
      case "reply":
        if (typeof envelope.ok !== "boolean") return false;
        this.queue.push({ reply: envelope, bytes });
        return true;
      case "event":
        if (typeof envelope.method !== "string") return false;
        this.queue.push({ event: envelope, bytes });
        return true;
      case "request": {
        if (typeof envelope.method !== "string" || this.running.has(id)) return false;
        const controller = new AbortController();
        this.running.set(id, controller);
        this.queue.push({ request: envelope, bytes, controller });
        return true;
      }
      default:
        return false;
    }
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const item = this.queue.shift();
        if (item.event) {
          try {
            await this.handlers.event?.(item.event.method, rawOf(item.event.params), item.bytes);
          } catch {
            // An event has no one to refuse it to.
          }
        } else if (item.reply) {
          this.settle(item.reply, item.bytes);
        } else {
          this.start(item);
        }
        if (this.isClosed) return;
      }
    } finally {
      this.draining = false;
    }
    if (this.ending && !this.queue.length) this.close();
  }

  settle(reply, bytes) {
    const waiting = this.pending.get(reply.id);
    if (!waiting) return;
    this.pending.delete(reply.id);
    if (reply.ok) waiting.resolve({ value: rawOf(reply.value), bytes });
    else waiting.reject(new RpcError(reply.error || "The request failed.", reply.code ?? undefined, reply.data ?? undefined));
  }

  /** Starts a request's handler now, in wire order. Its answer is sent when it is done. */
  start({ request, bytes, controller }) {
    const { id } = request;
    let outcome;
    try {
      if (!this.handlers.request) throw new RpcError(`Unknown method: ${request.method}`, "UNKNOWN_METHOD");
      outcome = Promise.resolve(this.handlers.request(request.method, rawOf(request.params), { bytes, signal: controller.signal, id }));
    } catch (error) {
      outcome = Promise.reject(error);
    }
    outcome.then(
      (answer) => {
        this.running.delete(id);
        const out = answer instanceof Answer ? answer : new Answer(answer, null);
        this.send({ kind: "reply", id, ok: true, value: rawOf(out.value) }, out.bytes, () => this.send({ kind: "reply", id, ok: false, error: "The answer was too large to send.", code: "TOO_LARGE" }));
      },
      (error) => {
        this.running.delete(id);
        const reply = { kind: "reply", id, ok: false, error: String(error?.message || "The request failed."), ...(typeof error?.code === "string" && { code: error.code }), ...(error?.data !== undefined && { data: error.data }) };
        this.send(reply);
      },
    );
  }

  send(envelope, bytes, onTooLarge) {
    if (this.isClosed) return false;
    let frame;
    try {
      frame = encodeFrame(envelope, bytes, this.max);
    } catch (error) {
      if (onTooLarge && error.code === "TOO_LARGE") return onTooLarge();
      throw error;
    }
    try {
      this.stream.write(frame);
    } catch {
      this.close();
      return false;
    }
    return true;
  }

  /** Calls `tell` with a request's method when it has waited for its reply for `ms`, once for each. It goes on waiting. */
  onSlow(ms, tell) {
    this.slow = { ms, tell };
  }

  /**
   * Sends a request and waits for its reply value. A `signal` that fires sends an abort and rejects
   * with CANCELLED. A connection that ends first rejects with the one sentence for a call under way.
   * @returns {Promise<any>} the value; with `{ withBytes: true }`, `{ value, bytes }`.
   */
  request(method, params, { bytes, signal, withBytes = false } = {}) {
    if (this.isClosed) return Promise.reject(notConnected());
    if (signal?.aborted) return Promise.reject(cancelled());
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const slow = this.slow && setTimeout(this.slow.tell, this.slow.ms, method);
      slow?.unref?.();
      const forget = () => {
        clearTimeout(slow);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        forget();
        this.send({ kind: "abort", id });
        reject(cancelled());
      };
      this.pending.set(id, {
        resolve: (answer) => {
          forget();
          resolve(withBytes ? answer : answer.value);
        },
        reject: (error) => {
          forget();
          reject(error);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (!this.send({ kind: "request", id, method, params: rawOf(params) }, bytes)) {
          this.pending.delete(id);
          forget();
          reject(notConnected());
        }
      } catch (error) {
        this.pending.delete(id);
        forget();
        reject(error);
      }
    });
  }

  /** Tells the other side something. Never answered. False when it could not be sent. */
  event(method, params, bytes) {
    if (this.isClosed) return false;
    return this.send({ kind: "event", id: ++this.next, method, params: rawOf(params) }, bytes);
  }

  /** Ends the connection: what waits fails, what runs is aborted, and nothing more is read or written. */
  close() {
    if (this.isClosed) return;
    this.isClosed = true;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const entry of waiting) entry.reject(goneUnderWay());
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
    this.queue.length = 0;
    try {
      this.stream.destroy();
    } catch {
      // Already gone.
    }
    try {
      this.handlers.closed?.();
    } finally {
      this.resolveClosed();
    }
  }
}
