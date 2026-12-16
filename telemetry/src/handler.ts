// The HTTP side of botkins-telemetry (index.ts wires it up). No Cloudflare-only imports, so Node tests load it.
// botkins-telemetry: the edge Worker that checks every telemetry batch against contracts/telemetry-v1.json
// (mirrored in schema.ts) and keeps only what passes. See docs/telemetry.md.
//
//   POST /v1/batch   desktop, host and mobile batches. 202 { accepted, dropped }.
//   TelemetryIngest  an RPC entrypoint for botkins-relay's service binding: "relay" events only.
//
// The client address is used for one thing: a keyed hash for the per-network rate limit. It is not
// logged, stored or forwarded. Logs hold fixed codes only.

import { networkKey } from "./network.ts";
import { SCHEMA } from "./schema.ts";
import { store, type AnalyticsDataset } from "./storage.ts";
import { sanitizeEvents, validateBatch } from "./validate.ts";

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface TelemetryEnv {
  // Workers Rate Limiting bindings. A missing one skips that limit (a bare test setup).
  RL_ID?: RateLimiter;
  RL_NET?: RateLimiter;
  // Workers Analytics Engine. Without it events are accepted and dropped.
  ANALYTICS?: AnalyticsDataset;
  // Secret key for the network hash. Without it every sender shares one rate-limit key.
  IP_HASH_KEY?: string;
}

const { limits } = SCHEMA;
const RETRY_AFTER_SECONDS = "60";

class Rejection extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
const reject = (status: number, code: string) => new Rejection(status, code);

export function reply(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(status === 429 ? { "retry-after": RETRY_AFTER_SECONDS } : {}),
    },
  });
}

/** Reads at most `cap` bytes. Anything longer is refused without being read to the end. */
async function readCapped(stream: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      throw reject(413, "telemetry_batch_too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readBody(request: Request): Promise<unknown> {
  const encoding = (request.headers.get("content-encoding") ?? "").trim().toLowerCase() || "identity";
  if (encoding !== "gzip" && encoding !== "identity") throw reject(415, "telemetry_content_type_invalid");
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limits.maxWireBytes) throw reject(413, "telemetry_batch_too_large");
  const wire = await readCapped(request.body, limits.maxWireBytes);
  let bytes = wire;
  if (encoding === "gzip") {
    try {
      const inflated = new Response(wire).body!.pipeThrough(new DecompressionStream("gzip"));
      bytes = await readCapped(inflated, limits.maxDecompressedBytes);
    } catch (error) {
      if (error instanceof Rejection) throw error;
      throw reject(400, "telemetry_batch_invalid");
    }
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw reject(400, "telemetry_batch_invalid");
  }
}

async function allowed(limiter: RateLimiter | undefined, key: string): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    console.warn("telemetry_rate_limiter_unavailable");
    return true;
  }
}

async function handleBatch(request: Request, env: TelemetryEnv): Promise<Response> {
  const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") throw reject(415, "telemetry_content_type_invalid");
  // The address goes no further than this line: a keyed hash of it (the /64 for IPv6) for the limiter.
  const network = await networkKey(env.IP_HASH_KEY, request.headers.get("cf-connecting-ip"));
  if (!network) console.warn("telemetry_network_key_missing");
  if (!(await allowed(env.RL_NET, "net:" + (network ?? "unknown")))) throw reject(429, "telemetry_rate_limited");

  const parsed = validateBatch(await readBody(request), Date.now());
  if (!parsed.ok) throw reject(400, "telemetry_batch_invalid");
  const { batch } = parsed;
  if (!(await allowed(env.RL_ID, "id:" + batch.device))) throw reject(429, "telemetry_rate_limited");
  store(env.ANALYTICS, batch, batch.events);
  return reply({ accepted: batch.events.length, dropped: batch.dropped }, 202);
}

export const worker = {
  async fetch(request: Request, env: TelemetryEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/v1/batch") return reply({ version: 1, error: "not_found" }, 404);
    try {
      return await handleBatch(request, env);
    } catch (error) {
      if (error instanceof Rejection) return reply({ version: 1, error: error.code }, error.status);
      console.error("telemetry_internal_error");
      return reply({ version: 1, error: "telemetry_unavailable" }, 503);
    }
  },
};

/** Keeps the "relay" events that pass, from botkins-relay's service binding. Answers how many were kept. */
export function ingestRelay(env: TelemetryEnv, events: unknown): number {
  if (!Array.isArray(events)) return 0;
  const clean = sanitizeEvents("relay", events.slice(0, limits.maxEvents), Date.now());
  return clean.events.length ? store(env.ANALYTICS, { source: "relay" }, clean.events) : 0;
}
