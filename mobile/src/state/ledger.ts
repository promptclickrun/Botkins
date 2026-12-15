// Resource ledger for diagnosing battery and wakeups on a real phone.
// Tracks active and recently stopped app-owned animation loops, timers, polls, sockets,
// screen feeds, keep-awake locks, and mic sessions, and counts what the link and the native
// surfaces cost (messages, bytes, decrypt and parse time, store commits, Live Activity updates,
// Watch snapshots, widget reloads). Never stores message content or tokens.
// On in development, and in any build when the person turns on Settings › About › Energy readout
// (src/state/energy.ts wires that switch here). Off pays nothing: trackResource() returns a shared
// frozen no-op, and count() and measure() return at once.

export type ResourceKind = "animation" | "timer" | "poll" | "socket" | "feed" | "keep-awake" | "mic";

export type ResourceEntry = {
  id: number;
  kind: ResourceKind;
  owner: string;
  hostId?: string;
  reason: string;
  startedAt: number;
  stoppedAt: number | null;
  ticks: number;
  lastFailure?: string;
};

export type ResourceHandle = {
  bump: (count?: number) => void;
  fail: (reason: string) => void;
  release: () => void;
};

export type LedgerSnapshot = {
  enabled: boolean;
  totalActive: number;
  activeByKind: Record<ResourceKind, number>;
  counters: Record<ResourceKind, number>;
  /** Counts and times (ms) since `since`. */
  metrics: Record<LedgerMetric, number>;
  since: number;
  active: ResourceEntry[];
  recentStopped: ResourceEntry[];
};

const ALL_KINDS: readonly ResourceKind[] = ["animation", "timer", "poll", "socket", "feed", "keep-awake", "mic"];
const MAX_RECENT = 60;

const NOOP: ResourceHandle = Object.freeze({
  bump() {},
  fail() {},
  release() {},
});

/** What the ledger counts that isn't a resource with a start and a stop. Times are milliseconds. */
export type LedgerMetric =
  | "linkMessages"
  | "linkBytes"
  | "linkWakes"
  | "linkWakeMs"
  | "linkHedgeFailures"
  | "linkWakeFailures"
  | "linkDirectOpens"
  | "linkDirectOpenMs"
  | "linkRelayOpens"
  | "linkRelayOpenMs"
  | "linkPeerAttempts"
  | "linkPeerUpgrades"
  | "linkPeerSetupFailures"
  | "linkPeerTimeouts"
  | "linkPeerProofFailures"
  | "linkPeerDrops"
  | "linkPeerFallbacks"
  | "decryptMs"
  | "parseMs"
  | "storeCommits"
  | "liveActivityUpdates"
  | "watchSnapshots"
  | "widgetReloads";

export const LEDGER_METRICS: readonly LedgerMetric[] = Object.keys(emptyMetrics()) as LedgerMetric[];

let overrideEnabled: boolean | undefined;
/** The person's switch (Settings › About › Energy readout). */
let switchOn = false;
/** When counting began: the switch turned on, or the last reset. */
let since = Date.now();
const metrics: Record<LedgerMetric, number> = emptyMetrics();
const clock: () => number = typeof performance !== "undefined" && typeof performance.now === "function" ? () => performance.now() : () => Date.now();

function emptyMetrics(): Record<LedgerMetric, number> {
  return {
    linkMessages: 0, linkBytes: 0, linkWakes: 0, linkWakeMs: 0, linkHedgeFailures: 0, linkWakeFailures: 0,
    linkDirectOpens: 0, linkDirectOpenMs: 0, linkRelayOpens: 0, linkRelayOpenMs: 0,
    linkPeerAttempts: 0, linkPeerUpgrades: 0, linkPeerSetupFailures: 0, linkPeerTimeouts: 0,
    linkPeerProofFailures: 0, linkPeerDrops: 0, linkPeerFallbacks: 0,
    decryptMs: 0, parseMs: 0, storeCommits: 0, liveActivityUpdates: 0, watchSnapshots: 0, widgetReloads: 0,
  };
}
let nextId = 1;
const activeMap = new Map<number, ResourceEntry>();
const recentStopped: ResourceEntry[] = [];
const counters: Record<ResourceKind, number> = emptyCounts();

function emptyCounts(): Record<ResourceKind, number> {
  return {
    animation: 0,
    timer: 0,
    poll: 0,
    socket: 0,
    feed: 0,
    "keep-awake": 0,
    mic: 0,
  };
}

const isDev = () => typeof __DEV__ !== "undefined" && Boolean(__DEV__);

/** Enabled in dev builds, when the person's switch is on, or when flipped for tests. Off pays nothing. */
export function isLedgerEnabled(): boolean {
  if (overrideEnabled !== undefined) return overrideEnabled;
  return switchOn || isDev();
}

/** For tests: forces the ledger on or off; undefined goes back to the switch and __DEV__. */
export function setLedgerEnabled(enabled: boolean | undefined): void {
  overrideEnabled = enabled;
}

/** The person's switch. Turning it on starts a fresh count; turning it off drops what was kept. */
export function setLedgerSwitch(on: boolean): void {
  if (on === switchOn) return;
  switchOn = on;
  if (!isDev()) resetLedger();
}

export function ledgerSwitch(): boolean {
  return switchOn;
}

/** Adds to a count (or a time in ms). Nothing when the ledger is off. */
export function count(metric: LedgerMetric, amount = 1): void {
  if (!isLedgerEnabled()) return;
  metrics[metric] += amount;
}

/** Runs `work` and adds the time it took to `metric`. When the ledger is off it only runs `work`. */
export function measure<T>(metric: "decryptMs" | "parseMs", work: () => T): T {
  if (!isLedgerEnabled()) return work();
  const start = clock();
  try {
    return work();
  } finally {
    metrics[metric] += clock() - start;
  }
}

export function resetLedger(): void {
  if (!isLedgerEnabled()) activeMap.clear();
  recentStopped.length = 0;
  for (const kind of ALL_KINDS) counters[kind] = 0;
  for (const metric of LEDGER_METRICS) metrics[metric] = 0;
  since = Date.now();
  // A fresh interval does not stop a running animation, timer or connection.
  for (const entry of activeMap.values()) {
    entry.startedAt = since;
    entry.ticks = 0;
    delete entry.lastFailure;
  }
}

function sanitizeLabel(value: string): string {
  // Keep only short metadata; never allow multiline payloads or large blobs into the ledger.
  return value.replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
}

export function trackResource(kind: ResourceKind, owner: string, reason: string, hostId?: string): ResourceHandle {
  if (!isLedgerEnabled()) return NOOP;
  const id = nextId++;
  const entry: ResourceEntry = {
    id,
    kind,
    owner: sanitizeLabel(owner),
    ...(hostId ? { hostId: sanitizeLabel(hostId) } : {}),
    reason: sanitizeLabel(reason),
    startedAt: Date.now(),
    stoppedAt: null,
    ticks: 0,
  };
  activeMap.set(id, entry);
  counters[kind] += 1;

  let released = false;
  return {
    bump(count = 1) {
      if (released) return;
      entry.ticks += count;
    },
    fail(errorCode: string) {
      entry.lastFailure = sanitizeLabel(errorCode);
    },
    release() {
      if (released) return;
      released = true;
      // A handle from before counting was switched off no longer belongs to this collection.
      if (!activeMap.delete(id)) return;
      entry.stoppedAt = Date.now();
      recentStopped.push({ ...entry });
      if (recentStopped.length > MAX_RECENT) recentStopped.shift();
    },
  };
}

export function ledgerSnapshot(): LedgerSnapshot {
  const activeByKind = emptyCounts();
  const active: ResourceEntry[] = [];
  for (const entry of activeMap.values()) {
    activeByKind[entry.kind] += 1;
    active.push({ ...entry });
  }
  return {
    enabled: isLedgerEnabled(),
    totalActive: active.length,
    activeByKind,
    counters: { ...counters },
    metrics: { ...metrics },
    since,
    active,
    recentStopped: recentStopped.map((entry) => ({ ...entry })),
  };
}

// Expose a read-only diagnostic hook in dev builds for Xcode / Metro / Safari inspector checks.
if (typeof globalThis !== "undefined" && typeof __DEV__ !== "undefined" && __DEV__) {
  (globalThis as Record<string, unknown>).__BOTKINS_LEDGER__ = {
    snapshot: ledgerSnapshot,
    reset: resetLedger,
    setEnabled: setLedgerEnabled,
  };
}
