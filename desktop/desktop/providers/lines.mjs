import { setImmediate as yieldLoop } from "node:timers/promises";

export const MAX_LINE_BYTES = 32 * 1024 * 1024;

// Split bytes on LF before decoding. Pulling from the stream applies backpressure
// during a yield; one missing newline must not let a child fill the host heap.
export async function* providerLines(input, limit = MAX_LINE_BYTES) {
  let parts = [], size = 0, count = 0, read = 0;
  for await (const data of input) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size > limit) throw new Error("The model provider sent an oversized message.");
      if (end < 0) {
        if (parts.length === 1024) parts = [Buffer.concat(parts)];
        parts.push(part);
        break;
      }
      const bytes = parts.length ? Buffer.concat([...parts, part], size) : part;
      yield bytes.toString("utf8", 0, bytes.at(-1) === 13 ? size - 1 : size);
      read += size;
      size = 0;
      parts = [];
      start = end + 1;
      if (++count >= 64 || read >= 1024 * 1024) {
        count = read = 0;
        await yieldLoop();
      }
    }
  }
  if (size) yield Buffer.concat(parts, size).toString("utf8");
}

export async function readProvider(child, receive) {
  try {
    for await (const line of providerLines(child.stdout)) if (line) receive(line);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}
