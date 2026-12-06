// A direct follow ("sync-stream-v1"): on the computer's own network or tailnet, the phone's "link.follow"
// call is answered as one long HTTP response whose body is a stream of frames, so the computer pushes
// each change on it instead of the phone sending a new request for every change. The frames are
// [kind u8][length u32 BE][bytes]: 0x07 is one sealed follow part (the same bytes the relay carries),
// 0x02 is the call's answer, [status u16 BE][sealed answer], and ends the stream. Nothing here depends
// on React Native or Node: it needs a fetch whose response has a readable `body` (expo/fetch, Node's).
import type { FetchLike } from "./client";
import { isRelayHost } from "./relay";

export const STREAM_HEADER = "x-botkins-stream";
export const STREAM_FORMAT = "frames-v1";
export const STREAM_TYPE = "application/x-botkins-frames";
const PART = 0x07;
const END = 0x02;
/** A sealed follow part is at most this big (the relay's own limit). */
const MAX_FRAME = 8 * 1024 * 1024;

/** The stream could not be opened: an older computer, or something on the way that won't stream. Poll instead. */
export class StreamUnavailable extends Error {
  constructor(message = "The computer can't stream to this phone") {
    super(message);
    this.name = "StreamUnavailable";
  }
}

type StreamBody = { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> } };
type StreamResponse = { ok: boolean; status: number; headers?: { get(name: string): string | null }; body?: StreamBody | null; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> };

export type StreamFetch = FetchLike & { supportsStream: true };

const URL_SHAPE = /^http:\/\/([^/]+)\/botkins\/v1\/rpc$/;

/**
 * Wraps a fetch so a direct rpc that wants pushed parts (it passes `onPart`) asks for a streamed answer
 * and reads its frames. Every other request goes to `fetcher` untouched. A response that is not a frame
 * stream rejects with `StreamUnavailable`, so the caller can poll instead.
 */
export function streamFetch(fetcher: FetchLike): StreamFetch {
  const send: FetchLike = async (url, init) => {
    const onPart = init?.onPart;
    const match = URL_SHAPE.exec(url);
    if (!onPart || !match || isRelayHost(match[1])) return fetcher(url, init);
    const { onPart: _, ...rest } = init;
    const response = (await fetcher(url, { ...rest, headers: { ...rest.headers, [STREAM_HEADER]: STREAM_FORMAT } })) as StreamResponse;
    const type = response.headers?.get("content-type") ?? "";
    // An older computer answers the follow plainly (it refuses it); hand that answer back as it is.
    if (!type.startsWith(STREAM_TYPE)) {
      if (response.ok && response.status === 200) throw new StreamUnavailable();
      return response;
    }
    if (!response.body) throw new StreamUnavailable();
    return readFrames(response.body, onPart, init?.signal);
  };
  return Object.assign(send, { supportsStream: true as const });
}

/** Reads frames until the answer frame, handing each part to `onPart`. Rejects when the stream ends early. */
async function readFrames(body: StreamBody, onPart: (part: Uint8Array) => void, signal?: AbortSignal) {
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", stop, { once: true });
  let held = new Uint8Array(0);
  try {
    for (;;) {
      while (held.length >= 5) {
        const view = new DataView(held.buffer, held.byteOffset, held.byteLength);
        const kind = held[0];
        const length = view.getUint32(1);
        if (length > MAX_FRAME || (kind !== PART && kind !== END)) throw new Error("The stream is malformed");
        if (held.length < 5 + length) break;
        const bytes = held.slice(5, 5 + length);
        held = held.subarray(5 + length);
        if (kind === PART) {
          onPart(bytes);
          continue;
        }
        if (bytes.length < 2) throw new Error("The stream is malformed");
        const status = (bytes[0] << 8) | bytes[1];
        const answer = bytes.slice(2);
        stop();
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => JSON.parse(new TextDecoder().decode(answer)) as unknown,
          arrayBuffer: async () => answer.buffer.slice(answer.byteOffset, answer.byteOffset + answer.byteLength) as ArrayBuffer,
        };
      }
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done || !value) throw signal?.aborted ? abortError() : new Error("The stream ended early");
      if (!value.length) continue;
      const next = new Uint8Array(held.length + value.length);
      next.set(held);
      next.set(value, held.length);
      held = next;
    }
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

function abortError() {
  const error = new Error("The request was cancelled");
  error.name = "AbortError";
  return error;
}
