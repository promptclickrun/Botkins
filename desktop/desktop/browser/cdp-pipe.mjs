// Chrome DevTools Protocol (CDP) client over Chromium's `--remote-debugging-pipe`
// inherited stdio pipes (FD 3 write, FD 4 read, NUL-delimited UTF-8 JSON-RPC).
//
// Zero TCP port is opened on localhost: only the parent Botkins process holding the
// inherited pipe descriptors can communicate with Chromium.

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BUFFER_BYTES = 24 * 1024 * 1024; // 24 MiB accommodates full-page screenshots safely.

export class CdpError extends Error {
  constructor(message, { code, method, data } = {}) {
    super(message);
    this.name = "CdpError";
    if (code !== undefined) this.code = code;
    if (method !== undefined) this.method = method;
    if (data !== undefined) this.data = data;
  }
}

export class CdpPipeClient {
  /**
   * @param input   Writable stream connected to Chromium's pipe FD 3.
   * @param output  Readable stream connected to Chromium's pipe FD 4.
   * @param onFatal Optional callback invoked if the pipe buffer overflows or framing breaks.
   */
  constructor(input, output, { onFatal = () => {}, maxBufferBytes = MAX_BUFFER_BYTES } = {}) {
    this.input = input;
    this.output = output;
    this.onFatal = onFatal;
    this.maxBufferBytes = maxBufferBytes;
    this.seq = 0;
    this.closed = false;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.pending = new Map(); // id -> { resolve, reject, timer, cleanupAbort, method }
    this.listeners = new Set(); // fn(method, params, sessionId)
    this.closeListeners = new Set();

    const failAll = (reason) => {
      if (this.closed) return;
      this.closed = true;
      const err = reason instanceof Error ? reason : new CdpError(String(reason || "Chromium CDP pipe closed."));
      for (const job of this.pending.values()) {
        clearTimeout(job.timer);
        job.cleanupAbort?.();
        job.reject(err);
      }
      this.pending.clear();
      this.chunks = [];
      this.bufferedBytes = 0;
      for (const fn of [...this.closeListeners]) {
        try { fn(err); } catch {}
      }
      this.closeListeners.clear();
      this.listeners.clear();
    };

    this._failAll = failAll;
    input.on("error", (err) => failAll(err));
    output.on("error", (err) => failAll(err));
    output.on("close", () => failAll(new CdpError("Chromium CDP pipe closed.")));
    output.on("end", () => failAll(new CdpError("Chromium CDP pipe ended.")));
    output.on("data", (chunk) => this._onData(chunk));
  }

  _onData(chunk) {
    if (this.closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (!buf.length) return;
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    if (this.bufferedBytes > this.maxBufferBytes) {
      try { this.onFatal(new CdpError("Chromium CDP message exceeded maximum buffer size.")); } catch {}
      this._failAll(new CdpError("Chromium CDP message exceeded maximum buffer size."));
      return;
    }

    if (buf.indexOf(0) === -1) return;

    const combined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.bufferedBytes);
    let start = 0;
    let nul;
    while ((nul = combined.indexOf(0, start)) !== -1) {
      const slice = combined.subarray(start, nul);
      start = nul + 1;
      if (!slice.length) continue;
      let message;
      try {
        message = JSON.parse(slice.toString("utf8"));
      } catch (err) {
        try { this.onFatal(err); } catch {}
        this._failAll(new CdpError("Malformed JSON frame on Chromium CDP pipe."));
        return;
      }
      this._dispatch(message);
      if (this.closed) return;
    }

    if (start < combined.length) {
      const remainder = Buffer.from(combined.subarray(start));
      this.chunks = [remainder];
      this.bufferedBytes = remainder.length;
    } else {
      this.chunks = [];
      this.bufferedBytes = 0;
    }
  }

  _dispatch(message) {
    if (!message || typeof message !== "object") return;
    if (message.id !== undefined) {
      const job = this.pending.get(message.id);
      if (!job) return;
      this.pending.delete(message.id);
      clearTimeout(job.timer);
      job.cleanupAbort?.();
      if (message.error) {
        const msg = message.error.message || `CDP ${job.method} failed`;
        const detail = message.error.data ? `: ${message.error.data}` : "";
        job.reject(new CdpError(`${msg}${detail}`, { code: message.error.code, method: job.method, data: message.error.data }));
      } else {
        job.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === "string") {
      const params = message.params ?? {};
      const sessionId = message.sessionId ?? null;
      for (const listener of [...this.listeners]) {
        try { listener(message.method, params, sessionId); } catch {}
      }
    }
  }

  /** Sends a CDP command and resolves with its result object. */
  send(method, params = {}, { sessionId, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
    if (this.closed) return Promise.reject(new CdpError(`CDP pipe closed before ${method}.`, { method }));
    if (signal?.aborted) return Promise.reject(new CdpError("Stopped.", { method }));

    const id = ++this.seq;
    const payload = { id, method, params: params ?? {} };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const cleanupAbort = signal
        ? (() => {
            const onAbort = () => {
              if (!this.pending.delete(id)) return;
              clearTimeout(timer);
              reject(new CdpError("Stopped.", { method }));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            return () => signal.removeEventListener("abort", onAbort);
          })()
        : null;

      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanupAbort?.();
        reject(new CdpError(`CDP ${method} timed out after ${timeoutMs}ms.`, { method }));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer, cleanupAbort, method });
      try {
        this.input.write(JSON.stringify(payload) + "\0");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(new CdpError(err?.message || `Failed to write CDP ${method}.`, { method }));
      }
    });
  }

  /** Subscribes to CDP events, optionally filtered to one sessionId (or browser-level when null). */
  onEvent(handler, { sessionId } = {}) {
    const wrapped = (method, params, eventSessionId) => {
      if (sessionId !== undefined && eventSessionId !== sessionId) return;
      handler(method, params, eventSessionId);
    };
    this.listeners.add(wrapped);
    return () => this.listeners.delete(wrapped);
  }

  /** Subscribes to pipe close. */
  onClose(handler) {
    if (this.closed) {
      try { handler(new CdpError("Chromium CDP pipe already closed.")); } catch {}
      return () => {};
    }
    this.closeListeners.add(handler);
    return () => this.closeListeners.delete(handler);
  }

  /** Closes the client and rejects any remaining pending commands. */
  close(reason = "Chromium CDP pipe closed.") {
    this._failAll(new CdpError(reason));
    try { this.input.end?.(); } catch {}
  }
}

/** Creates a CdpPipeClient bound to a spawned Chromium child with stdio[3]/stdio[4] pipes. */
export function attachPipeClient(child) {
  const input = child.stdio?.[3];
  const output = child.stdio?.[4];
  if (!input || !output) {
    throw new CdpError("Chromium process was not spawned with --remote-debugging-pipe stdio descriptors 3 and 4.");
  }
  const client = new CdpPipeClient(input, output, {
    onFatal: () => {
      try { child.kill("SIGKILL"); } catch {}
    },
  });
  child.once("error", (err) => client.close(err?.message || "Chromium process error."));
  child.once("close", () => client.close("Chromium process exited."));
  return client;
}
