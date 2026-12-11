// Plain logic for collecting push decryption keys across local, pooled, and profile pairings.
// No React Native imports so unit tests run directly in Node and push.ts avoids importing profile.ts.
import { sha256 } from "@noble/hashes/sha2.js";
import { type Pairing, pushKeyOf } from "@/link/client";

export type PushKeyEntry = { host: string; key: string };
export type PushKeyDiagnosticExpected = {
  serverId: string;
  deviceId: string;
  host: string;
  account: string;
  fingerprint: string;
};

type PairingSource = {
  active?: Pairing | null;
  pooled?: readonly Pairing[];
  local?: readonly Pairing[];
  profile?: readonly Pairing[];
};

const toBase64 = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

/** First 4 bytes of SHA-256 of `key` as 8 lowercase hex characters (never returns the raw key). */
export function pushKeyFingerprint(key: Uint8Array): string {
  const digest = sha256(key);
  let out = "";
  for (let i = 0; i < 4; i++) out += digest[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Keychain account name written by BotkinsActivityModule.savePushKeys for an entry's `host`. */
export const pushKeyAccount = (host: string) => "key:" + host;

/** Extracts `<serverId>` from `"key:<serverId>"` or `"key:<serverId>:<deviceId>"` (matches Sealed.swift). */
export function parsePushKeyHost(account: string): string | null {
  if (!account.startsWith("key:")) return null;
  const rest = account.slice(4);
  if (!rest) return null;
  const sep = rest.indexOf(":");
  const host = sep >= 0 ? rest.slice(0, sep) : rest;
  return host || null;
}

/** True when `pairing` holds the cryptographic fields needed to derive its push key. */
export function hasPushKeyMaterial(pairing: Partial<Pairing> | null | undefined): pairing is Pairing {
  return (
    !!pairing &&
    typeof pairing.serverId === "string" &&
    pairing.serverId.length > 0 &&
    typeof pairing.serverKey === "string" &&
    pairing.serverKey.length > 0 &&
    typeof pairing.deviceId === "string" &&
    pairing.deviceId.length > 0 &&
    typeof pairing.secretKey === "string" &&
    pairing.secretKey.length > 0
  );
}

/**
 * Deduplicates pairings by `(serverId, deviceId)` with highest-priority source first:
 * active pairing > live pooled pairings > local pairings > profile pairings.
 * Keeping distinct `deviceId` pairings for the same `serverId` ensures local and profile pairings
 * for one computer never overwrite each other's push decryption key in the shared keychain group.
 */
export function collectPushPairings({ active, pooled = [], local = [], profile = [] }: PairingSource): Pairing[] {
  const seen = new Set<string>();
  const out: Pairing[] = [];
  const add = (pairing: Pairing | null | undefined) => {
    if (!pairing?.serverId) return;
    const identity = pairing.serverId + "\0" + (pairing.deviceId ?? "");
    if (seen.has(identity)) return;
    seen.add(identity);
    out.push(pairing);
  };
  add(active);
  for (const item of pooled) add(item);
  for (const item of local) add(item);
  for (const item of profile) add(item);
  return out;
}

/**
 * Derives keychain entries (`{ host, key }`) for every pairing that has key material.
 * The highest-priority pairing for each `serverId` owns `"key:<serverId>"`; any additional pairing
 * for the same host with a different `deviceId` is kept under `"key:<serverId>:<deviceId>"`.
 */
export function buildPushKeyEntries(pairings: readonly Pairing[]): PushKeyEntry[] {
  const entries: PushKeyEntry[] = [];
  const primaryTaken = new Set<string>();
  for (const pairing of pairings) {
    if (!hasPushKeyMaterial(pairing)) continue;
    const slot = primaryTaken.has(pairing.serverId) ? pairing.serverId + ":" + pairing.deviceId : pairing.serverId;
    primaryTaken.add(pairing.serverId);
    entries.push({ host: slot, key: toBase64(pushKeyOf(pairing)) });
  }
  return entries;
}

/** Non-secret diagnostic summary of the keys expected in BotkinsKeychainGroup for `pairings`. */
export function buildPushKeyDiagnostics(pairings: readonly Pairing[]): PushKeyDiagnosticExpected[] {
  const rows: PushKeyDiagnosticExpected[] = [];
  const primaryTaken = new Set<string>();
  for (const pairing of pairings) {
    if (!hasPushKeyMaterial(pairing)) continue;
    const host = primaryTaken.has(pairing.serverId) ? pairing.serverId + ":" + pairing.deviceId : pairing.serverId;
    primaryTaken.add(pairing.serverId);
    rows.push({
      serverId: pairing.serverId,
      deviceId: pairing.deviceId,
      host,
      account: pushKeyAccount(host),
      fingerprint: pushKeyFingerprint(pushKeyOf(pairing)),
    });
  }
  return rows;
}

/** Guard decision before writing push keys to BotkinsKeychainGroup (never wipes when locked/unbooted, or on empty manual sync). */
export function planPushKeySync(input: {
  booted: boolean;
  storageLocked: boolean;
  wanted: boolean;
  requireWanted: boolean;
  allowEmpty: boolean;
  pairings: readonly Pairing[];
}): { run: true; entries: PushKeyEntry[] } | { run: false; error: string | null } {
  if (input.requireWanted && !input.wanted) return { run: false, error: null };
  if (!input.booted) return { run: false, error: "Paired computers are still loading." };
  if (input.storageLocked) return { run: false, error: "Protected storage is still locked. Unlock your phone and try again." };
  const entries = buildPushKeyEntries(input.pairings);
  if (entries.length === 0 && (!input.allowEmpty || input.pairings.length > 0)) {
    return { run: false, error: "No paired computer has key material yet." };
  }
  return { run: true, entries };
}

/** Parses stored `{ wanted?: boolean }` JSON without throwing on corrupt values. */
export function parseWantedFlag(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    return (JSON.parse(raw) as { wanted?: boolean } | null)?.wanted === true;
  } catch {
    return false;
  }
}

// Lightweight hook so profile.ts can publish profile pairings without push.ts importing expo-network.
let profilePairingsReader: () => Pairing[] = () => [];
const profilePairingsListeners = new Set<() => void>();

export function registerProfilePairingsSource(read: () => Pairing[]): void {
  profilePairingsReader = read;
}

export function notifyProfilePairingsChanged(): void {
  for (const listener of profilePairingsListeners) listener();
}

export function readProfilePairings(): Pairing[] {
  return profilePairingsReader();
}

export function onProfilePairingsChanged(listener: () => void): () => void {
  profilePairingsListeners.add(listener);
  return () => {
    profilePairingsListeners.delete(listener);
  };
}
