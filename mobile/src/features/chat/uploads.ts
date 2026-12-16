// Files a person attaches to a message: picked on the phone, sent to the computer in route-aware
// adaptive parts with `link.upload`, then named in `send`'s attachments.
import * as Crypto from "expo-crypto";
import { File, FileMode } from "expo-file-system";
import type { LinkClient } from "@/link/client";
import type { UploadedFile } from "@/link/types";
import { attachmentLink, holdBackgroundLink } from "@/state/link";

export const MAX_FILES = 10;

export type Attachment = {
  key: string;
  name: string;
  uri: string;
  size: number;
  kind: "image" | "video" | "file";
  /** 0 to 1. */
  progress: number;
  status: "uploading" | "done" | "failed";
  paused?: boolean;
  /** Where the computer saved it, once uploaded. */
  path?: string;
  error?: string;
};

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CODES = new Uint8Array(64);
for (let i = 0; i < 64; i++) CODES[i] = ALPHABET.charCodeAt(i);
const PAD = "=".charCodeAt(0);

/** Standard base64 with padding, built in a byte buffer so a 3 MB part stays quick. */
export function toBase64(bytes: Uint8Array): string {
  const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  let o = 0;
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[o++] = CODES[n >> 18];
    out[o++] = CODES[(n >> 12) & 63];
    out[o++] = CODES[(n >> 6) & 63];
    out[o++] = CODES[n & 63];
  }
  const left = bytes.length - i;
  if (left > 0) {
    const n = (bytes[i] << 16) | (left === 2 ? bytes[i + 1] << 8 : 0);
    out[o++] = CODES[n >> 18];
    out[o++] = CODES[(n >> 12) & 63];
    out[o++] = left === 2 ? CODES[(n >> 6) & 63] : PAD;
    out[o++] = PAD;
  }
  let text = "";
  for (let start = 0; start < out.length; start += 8192) text += String.fromCharCode.apply(null, out.subarray(start, start + 8192) as unknown as number[]);
  return text;
}

/** The size of a picked file, when the picker didn't say. */
export function sizeOf(uri: string): number {
  try {
    return new File(uri).size;
  } catch {
    return 0;
  }
}

/** Sends a file over a specific LinkClient in adaptive parts without mutating foreground app state. */
export async function uploadWithLink(
  link: Pick<LinkClient, "uploadFile">,
  uri: string,
  name: string,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
  onPaused?: (paused: boolean) => void,
): Promise<UploadedFile> {
  signal?.throwIfAborted();
  const file = new File(uri);
  const handle = file.open(FileMode.ReadOnly);
  try {
    return await link.uploadFile({
      name, size: handle.size ?? file.size, uploadId: Crypto.randomUUID(), signal, onProgress, onPaused,
      read: (_offset, count) => handle.readBytes(count), encode: toBase64,
    });
  } finally {
    handle.close();
  }
}

// A paused computer must not hold up attachments to another computer in Unified.
const queues = new WeakMap<LinkClient, Promise<unknown>>();

export async function upload(uri: string, name: string, options: {
  target?: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
  onPaused?: (paused: boolean) => void;
} = {}): Promise<UploadedFile> {
  const link = attachmentLink(options.target);
  const run = async () => {
    options.signal?.throwIfAborted();
    if (link !== attachmentLink(options.target)) throw new Error("The computer changed. Attach the file again.");
    let release: (() => void) | undefined = holdBackgroundLink("upload");
    try {
      return await uploadWithLink(link, uri, name, options.signal, options.onProgress, paused => {
        if (paused) {
          release?.();
          release = undefined;
        } else release ??= holdBackgroundLink("upload");
        options.onPaused?.(paused);
      });
    } finally {
      release?.();
    }
  };
  const next = (queues.get(link) ?? Promise.resolve()).then(run, run);
  queues.set(link, next);
  try {
    return await next;
  } finally {
    if (queues.get(link) === next) queues.delete(link);
  }
}
