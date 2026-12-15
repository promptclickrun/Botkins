// The engine multiplexes all sessions on one stream. In particular a patch preview can
// contain the entire file. Never rescan the prefix on every network read, or retain an
// unbounded partial frame. Skip through the empty line, not into the middle of another event.
import { setImmediate as yieldLoop } from "node:timers/promises";

const EVENT_BYTES = 8 * 1024 * 1024;
const RESPONSE_BYTES = 32 * 1024 * 1024;

// An end event can contain the last part of a section even after several deltas.
// An append-only consumer cannot apply a rewrite. Never replay it as a suffix.
export function missingText(streamed, final) {
  return typeof final === "string" && final.startsWith(streamed) ? final.slice(streamed.length) : "";
}

export async function readEvents(body, receive, oversized, limit = EVENT_BYTES) {
  let bytes = Buffer.allocUnsafe(Math.min(8192, limit));
  let used = 0, line = 0, last = -1, drained = 0, skipping = false;
  let dispatched = 0;
  for await (const chunk of body) {
    for (let start = 0; start < chunk.length;) {
      const nl = chunk.indexOf(10, start);
      const end = nl === -1 ? chunk.length : nl;
      const count = end - start;
      line += count;
      if (count) last = chunk[end - 1];
      const blank = nl !== -1 && (line === 0 || (line === 1 && last === 13));
      if (blank) {
        if (!skipping && used) {
          const text = bytes.toString("utf8", 0, used);
          const data = text.startsWith("data:") && text.indexOf("\n") === text.length - 1
            ? text.slice(5).trim()
            : text.split("\n").filter(s => s.startsWith("data:")).map(s => s.slice(5).trim()).join("");
          if (data) {
            receive(data);
            // Thousands of tiny events can fit in one read, well below the byte budget.
            if (++dispatched === 64) { dispatched = 0; await yieldLoop(); }
          }
        }
        skipping = false;
        used = 0;
      } else if (!skipping) {
        const part = chunk.subarray(start, nl === -1 ? end : end + 1);
        const needed = used + part.length;
        if (needed > limit) {
          skipping = true;
          used = 0;
          oversized();
        } else {
          if (needed > bytes.length) {
            const next = Buffer.allocUnsafe(Math.min(limit, Math.max(needed, bytes.length * 2)));
            next.set(bytes.subarray(0, used));
            bytes = next;
          }
          bytes.set(part, used);
          used = needed;
        }
      }
      if (nl !== -1) line = 0;
      start = end + 1;
    }
    drained += chunk.length;
    if (drained >= 1024 * 1024) { drained = 0; await yieldLoop(); }
  }
}

// Resync and ordinary requests use the other side of the same API. Check the actual
// decompressed bytes, including for chunked responses. Leaving the iterator cancels fetch.
export async function responseText(response) {
  if (!response.body?.[Symbol.asyncIterator]) return response.text();
  let size = 0, bytes = Buffer.alloc(0);
  for await (const chunk of response.body) {
    const needed = size + chunk.byteLength;
    if (needed > RESPONSE_BYTES) throw new Error("The engine response was too large (over 32 MiB). Start a new session or reduce the file size.");
    if (needed > bytes.length) {
      const next = Buffer.allocUnsafe(Math.min(RESPONSE_BYTES, Math.max(needed, 8192, bytes.length * 2)));
      next.set(bytes.subarray(0, size));
      bytes = next;
    }
    bytes.set(chunk, size);
    size = needed;
  }
  return bytes.toString("utf8", 0, size);
}
