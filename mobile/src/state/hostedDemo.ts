import type { FetchLike, Pairing } from "@/link/client";
import { normalizeCode, parsePairingUrl, type PairTarget } from "@/link/pairing";
import { parseRelayHost } from "@/link/relay";
import { isPairing } from "./computers";

// The demo is exclusive. Keep its pairing and lease together, outside the personal computer index.
export const DEMO_KEY = "botkins.hosted-demo.v1";
export const DEMO_IDLE_MS = 48 * 60 * 60 * 1000;
export type DemoLease = { workspaceId: string; endToken: string };
export type HostedDemo = DemoLease & { pairing: Pairing; lastUsedAt: number };
type DemoFetch = typeof import("expo/fetch").fetch;

export class DemoStartError extends Error {}

export function demoCode(value: string): string | null {
  if (!/^[A-Za-z0-9\s-]+$/.test(value)) return null;
  const code = normalizeCode(value);
  return /^[0-9A-HJKMNP-TV-Z]{12}$/.test(code) ? code : null;
}

const validField = (value: unknown): value is string => typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value);
function hasLease(value: unknown): value is DemoLease {
  return !!value && typeof value === "object" && "workspaceId" in value && "endToken" in value && validField(value.workspaceId) && validField(value.endToken);
}
const demoHost = (host: string) => parseRelayHost(host)?.authority === "relay.botkins.app";

// Ordinary QR parsing skips bad hosts. Here every supplied host must survive parsing, unchanged.
function demoTarget(value: unknown): PairTarget | null {
  if (typeof value !== "string" || value.length > 2048 || !/^botkins:\/\/pair\?[^#\s]+$/.test(value)) return null;
  const fields = new Map<string, string>();
  for (const pair of value.slice(value.indexOf("?") + 1).split("&")) {
    const match = /^([vskchn])=(.*)$/.exec(pair);
    if (!match || fields.has(match[1])) return null;
    fields.set(match[1], decodeURIComponent(match[2].replace(/\+/g, " ")));
  }
  const target = parsePairingUrl(value);
  if (!target?.serverKey || !target.serverId || !/^[\w-]{1,128}$/.test(target.serverId) || fields.get("v") !== "1" ||
    !/^[A-Z0-9]{12}$/.test(fields.get("c") ?? "") || target.hosts.length !== 1 || fields.get("h") !== target.hosts[0] || !demoHost(target.hosts[0])) return null;
  return target;
}

export function readDemo(text: string): HostedDemo | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  if (!hasLease(data) || !("pairing" in data) || !isPairing(data.pairing) || !("lastUsedAt" in data) || typeof data.lastUsedAt !== "number") return null;
  const { pairing, workspaceId, endToken, lastUsedAt } = data;
  if (!Number.isSafeInteger(lastUsedAt) || lastUsedAt > Date.now() || pairing.hosts.length !== 1 || !demoHost(pairing.hosts[0]) ||
    !/^[\w-]{43}$/.test(pairing.serverKey) || !/^[\w-]{43}$/.test(pairing.secretKey)) return null;
  return { pairing, workspaceId, endToken, lastUsedAt };
}

// Link uses HTTP-shaped keys internally. Only these exact keys are handled by relayFetch over WSS.
export function demoTransport(fetcher: FetchLike, hosts: string[]): FetchLike {
  if (hosts.length !== 1 || !demoHost(hosts[0])) throw new Error("Invalid demo relay.");
  const allowed = new Set(["hello", "pair", "session", "rpc"].map(route => `http://${hosts[0]}/botkins/v1/${route}`));
  const send: FetchLike = async (url, init) => {
    if (!allowed.has(url)) throw new Error("This address isn't available in the demo.");
    return fetcher(url, init);
  };
  return Object.assign(send, { supportsPush: true });
}

async function post(fetch: DemoFetch, action: "start" | "end", body: DemoLease | { code: string }): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch("https://demo.botkins.app/v1/" + action, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", credentials: "omit", signal: controller.signal,
    });
    if (action === "end" && (response.status === 404 || response.status === 410)) return;
    if (action === "start" && response.status === 403) throw new DemoStartError("That demo code isn't valid. Check the code and try again.");
    if (action === "start" && (response.status === 429 || response.status === 503)) throw new DemoStartError("The demo is busy. Try again in a few minutes.");
    if (!response.ok) throw new Error();
    if (action === "start") return await response.json();
  } catch (error) {
    if (error instanceof DemoStartError) throw error;
    throw new Error("Couldn't " + action + " the demo. Check your connection and try again.");
  } finally {
    clearTimeout(timeout);
  }
}

export const releaseDemo = (fetch: DemoFetch, { workspaceId, endToken }: DemoLease) => post(fetch, "end", { workspaceId, endToken });

export async function allocateDemo(fetch: DemoFetch, input: string, accept: (target: PairTarget, lease: DemoLease) => Promise<void>) {
  const code = demoCode(input);
  if (!code) throw new Error("Enter the 12-character demo code.");
  const response = await post(fetch, "start", { code });
  if (!hasLease(response)) throw new Error("Invalid demo response.");
  const lease = { workspaceId: response.workspaceId, endToken: response.endToken };
  try {
    const target = "pairingUrl" in response && demoTarget(response.pairingUrl);
    if (!target) throw new Error("Invalid demo pairing.");
    await accept(target, lease);
  } catch {
    await releaseDemo(fetch, lease);
    throw new Error("Couldn't connect to the demo. Try again.");
  }
}
