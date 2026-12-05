// What Settings › About › Energy readout exports: the resource ledger's snapshot and the latest
// MetricKit figures, as JSON a person can paste into a bug report. Plain logic (no React Native).
//
// Redaction: the export is built from an allow-list of fields, never by copying objects whole.
// A computer's id becomes "computer-1", "computer-2"… Labels (owner, reason, failure) are code
// labels, but each is scrubbed anyway: long hex or base64 runs, emails and URLs become "…", and
// each is cut to 60 characters. Message text, chat titles, tokens and keys have no field here.
import type { LedgerMetric, LedgerSnapshot, ResourceEntry, ResourceKind } from "./ledger";

/** One MetricKit daily payload, as the native module reads it (modules/botkins-activity, EnergyMetrics.swift). */
export type MetricKitFigures = {
  /** The payload's window, ms since 1970. */
  begin: number;
  end: number;
  appVersion?: string;
  cpuSeconds?: number;
  cpuInstructions?: number;
  gpuSeconds?: number;
  /** Average pixel luminance, in APL (0 to 100). */
  displayLuminance?: number;
  foregroundSeconds?: number;
  backgroundSeconds?: number;
  wifiUpBytes?: number;
  wifiDownBytes?: number;
  cellUpBytes?: number;
  cellDownBytes?: number;
  /** Time spent at each signal level: bars, and how many samples landed there. */
  cellBars?: { bars: number; count: number }[];
};

export type EnergyEntry = { kind: ResourceKind; owner: string; reason: string; computer?: string; ticks: number; seconds: number; failure?: string; stopped: boolean };

export type EnergyReport = {
  format: "botkins-energy-v1";
  at: string;
  app: { version?: string; build?: string; platform: string; os?: string };
  ledger: {
    enabled: boolean;
    since: string;
    totalActive: number;
    activeByKind: Record<ResourceKind, number>;
    started: Record<ResourceKind, number>;
    metrics: Record<LedgerMetric, number>;
    entries: EnergyEntry[];
  };
  metricKit: MetricKitFigures | null;
};

const LONG_RUN = /[A-Za-z0-9+/_=-]{24,}/g;
const EMAIL = /[^\s@]+@[^\s@]+/g;
const URL_LIKE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/** A label safe to share: no secrets-shaped runs, no addresses, short. */
export function scrubLabel(value: string): string {
  return value.replace(URL_LIKE, "…").replace(EMAIL, "…").replace(LONG_RUN, "…").replace(/[\r\n\t]+/g, " ").trim().slice(0, 60);
}

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;

/** MetricKit figures checked one by one; anything not a plain number is dropped. Null when unusable. */
export function readMetricKit(raw: unknown): MetricKitFigures | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const begin = finite(source.begin);
  const end = finite(source.end);
  if (begin === undefined || end === undefined) return null;
  const figures: MetricKitFigures = { begin, end };
  if (typeof source.appVersion === "string" && /^[\w.() -]{1,40}$/.test(source.appVersion)) figures.appVersion = source.appVersion;
  for (const key of ["cpuSeconds", "cpuInstructions", "gpuSeconds", "displayLuminance", "foregroundSeconds", "backgroundSeconds", "wifiUpBytes", "wifiDownBytes", "cellUpBytes", "cellDownBytes"] as const) {
    const value = finite(source[key]);
    if (value !== undefined) figures[key] = value;
  }
  if (Array.isArray(source.cellBars)) {
    figures.cellBars = source.cellBars
      .map((bucket) => ({ bars: finite((bucket as { bars?: unknown })?.bars), count: finite((bucket as { count?: unknown })?.count) }))
      .filter((bucket): bucket is { bars: number; count: number } => bucket.bars !== undefined && bucket.count !== undefined)
      .slice(0, 10);
  }
  return figures;
}

export function energyReport(snapshot: LedgerSnapshot, metricKit: unknown, app: EnergyReport["app"], now = Date.now()): EnergyReport {
  const computers = new Map<string, string>();
  const computer = (hostId: string | undefined) => {
    if (!hostId) return undefined;
    let name = computers.get(hostId);
    if (!name) computers.set(hostId, (name = "computer-" + (computers.size + 1)));
    return name;
  };
  const entry = (item: ResourceEntry): EnergyEntry => {
    const out: EnergyEntry = {
      kind: item.kind,
      owner: scrubLabel(item.owner),
      reason: scrubLabel(item.reason),
      ticks: item.ticks,
      seconds: round(Math.max(0, ((item.stoppedAt ?? now) - item.startedAt) / 1000)),
      stopped: item.stoppedAt !== null,
    };
    const named = computer(item.hostId);
    if (named) out.computer = named;
    if (item.lastFailure) out.failure = scrubLabel(item.lastFailure);
    return out;
  };
  const metrics = { ...snapshot.metrics };
  metrics.decryptMs = round(metrics.decryptMs);
  metrics.parseMs = round(metrics.parseMs);
  return {
    format: "botkins-energy-v1",
    at: new Date(now).toISOString(),
    app: {
      ...(app.version ? { version: scrubLabel(app.version) } : {}),
      ...(app.build ? { build: scrubLabel(app.build) } : {}),
      platform: scrubLabel(app.platform),
      ...(app.os ? { os: scrubLabel(app.os) } : {}),
    },
    ledger: {
      enabled: snapshot.enabled,
      since: new Date(snapshot.since).toISOString(),
      totalActive: snapshot.totalActive,
      activeByKind: { ...snapshot.activeByKind },
      started: { ...snapshot.counters },
      metrics,
      entries: [...snapshot.active.map(entry), ...snapshot.recentStopped.map(entry)],
    },
    metricKit: readMetricKit(metricKit),
  };
}

/** Bytes as words ("412 KB"). */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return Math.round(bytes) + " B";
  if (bytes < 1024 * 1024) return round(bytes / 1024) + " KB";
  if (bytes < 1024 ** 3) return round(bytes / 1024 / 1024) + " MB";
  return round(bytes / 1024 ** 3, 2) + " GB";
}

/** Seconds as words ("1 h 4 min", "12 s"). */
export function secondsText(seconds: number): string {
  if (seconds < 60) return round(seconds) + " s";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " min";
  return Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}
