import type { LinkTransport } from "./peer";
import { computeRelayPressure, nextTransferChunkBytes, relayPressure, transferYieldMs } from "./relay";
import type { Calls, UploadedFile } from "./types";

export const RELAY_FILE_BYTES = 25 * 1024 * 1024;

export type UploadSource = {
  name: string;
  size: number;
  uploadId: string;
  read(offset: number, count: number): Promise<Uint8Array>;
  encode(bytes: Uint8Array): string;
  signal?: AbortSignal;
  onProgress?(fraction: number): void;
  onPaused?(paused: boolean): void;
};

export function pauseTransfer(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });
}

// A single other bulk request still leaves one bulk slot free. Counting it as congestion
// would pin both uploads at the initial size. Keep socket backlog, ping and RTT backoff.
function uploadPressure() {
  const snapshot = relayPressure();
  return snapshot.bulkInFlight === 1 ? computeRelayPressure({ ...snapshot, bulkInFlight: 0 }).level : snapshot.level;
}

/** Keep only the unacknowledged part in memory, even while waiting for a new path. */
export async function streamUpload(
  source: UploadSource,
  transport: () => LinkTransport | null,
  send: (part: Parameters<Calls["link.upload"]>[0]) => Promise<UploadedFile>,
): Promise<UploadedFile> {
  const { size, name, uploadId, signal } = source;
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`"${name}" is empty or its size is unavailable.`);
  const large = size > RELAY_FILE_BYTES;
  let offset = 0;
  let previous: UploadedFile | undefined;
  let current: number | undefined;
  let rttMs: number | undefined;
  for (;;) {
    const route = transport() === "relay" ? "relay" : "direct";
    const pressure = route === "relay" ? uploadPressure() : 0;
    const delay = transferYieldMs({ route, rttMs, pressure });
    if (delay > 0) await pauseTransfer(delay, signal);
    signal?.throwIfAborted();
    current = nextTransferChunkBytes({ current, route, direction: "upload", attachment: true, rttMs, pressure });
    const count = Math.min(current, size - offset);
    const bytes = await source.read(offset, count);
    signal?.throwIfAborted();
    if (!bytes.length || bytes.length > count) throw new Error(`"${name}" changed while uploading. Attach it again.`);
    const last = offset + bytes.length === size;
    const data = source.encode(bytes);
    const started = Date.now();
    const result = await send({
      ...(previous ? { id: previous.id, ...(previous.acceptsOffset && { offset }) } : { uploadId }),
      ...(large && { totalBytes: size }), name, data, last,
    });
    signal?.throwIfAborted();
    offset += bytes.length;
    if (result.size !== offset || (last ? !result.path : !result.id || (large && !result.acceptsOffset))) {
      throw new Error(`The computer didn't confirm the upload of "${name}". Attach it again.`);
    }
    source.onProgress?.(offset / size);
    if (last) return result;
    previous = result;
    rttMs = Math.max(0, Date.now() - started);
  }
}
