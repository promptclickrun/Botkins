// Plain logic for collecting push decryption keys across local, pooled, and profile pairings.
// No React Native imports so unit tests run directly in Node and push.ts avoids importing profile.ts.
import { type Pairing, pushKeyOf } from "@/link/client";

export type PushKeyEntry = { host: string; key: string };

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
 * Deduplicates pairings by `serverId` with highest-priority source winning:
 * active pairing > live pooled pairings > local pairings > profile pairings.
 */
export function collectPushPairings({ active, pooled = [], local = [], profile = [] }: PairingSource): Pairing[] {
  const seen = new Set<string>();
  const out: Pairing[] = [];
  const add = (pairing: Pairing | null | undefined) => {
    if (!pairing?.serverId || seen.has(pairing.serverId)) return;
    seen.add(pairing.serverId);
    out.push(pairing);
  };
  add(active);
  for (const item of pooled) add(item);
  for (const item of local) add(item);
  for (const item of profile) add(item);
  return out;
}

/** Derives keychain entries (`{ host, key }`) for every pairing that has key material. */
export function buildPushKeyEntries(pairings: readonly Pairing[]): PushKeyEntry[] {
  const entries: PushKeyEntry[] = [];
  for (const pairing of pairings) {
    if (!hasPushKeyMaterial(pairing)) continue;
    entries.push({ host: pairing.serverId, key: toBase64(pushKeyOf(pairing)) });
  }
  return entries;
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
