// The phone's guided first launch: which stage is unfinished, read from what the phone kept.
// Plain logic with no React Native imports: tests/onboarding.test.ts runs it.
//
// "new": a fresh installation that has never connected. The first real connection starts setup.
// "access": connected; Device access is next (or was showing when the app closed).
// "next": access was reviewed; the bot list and rights decide where to go.
// "done": finished, skipped, or an installation that was set up before this flow existed.
// "unknown": the keychain couldn't be read. Never treated as a new installation.

export type FirstRunStage = "new" | "access" | "next" | "done" | "unknown";
export type FirstRunRecord = { stage: FirstRunStage; host?: string };

export const FIRST_RUN_KEY = "botkins.firstRun.v1";

/** What the phone kept, at launch. `saved` is the raw value, or an Error when the keychain failed. */
export function readFirstRun(saved: string | null | Error, pairings: number): { record: FirstRunRecord; persist?: string } {
  if (saved instanceof Error) return { record: { stage: "unknown" } };
  if (saved == null) {
    // An installation that was paired before this flow shipped never sees it.
    if (pairings > 0) return { record: { stage: "done" }, persist: JSON.stringify({ v: 1, stage: "done" }) };
    return { record: { stage: "new" } };
  }
  try {
    const value = JSON.parse(saved) as { v?: number; stage?: unknown; host?: unknown };
    if ((value.stage === "access" || value.stage === "next") && typeof value.host === "string" && value.host)
      return { record: { stage: value.stage, host: value.host } };
    return { record: { stage: "done" } };
  } catch {
    // An unreadable record never replays setup.
    return { record: { stage: "done" } };
  }
}

export const encodeFirstRun = (record: FirstRunRecord) => JSON.stringify({ v: 1, stage: record.stage, ...(record.host && { host: record.host }) });

/** A real first connection to `host` starts setup once. A demo never does. */
export function beginsSetup(record: FirstRunRecord, host: string | undefined, demo: boolean): boolean {
  return record.stage === "new" && !!host && !demo;
}

/** Setup that is still open, for the computer the phone uses now. Another computer ends it. */
export function openStage(record: FirstRunRecord, host: string | undefined): "access" | "next" | null {
  if (record.stage !== "access" && record.stage !== "next") return null;
  return host && host === record.host ? record.stage : null;
}

/** Only the plain start screens are replaced by resumed setup. A link or notification keeps its route. */
export function resumesOver(pathname: string): boolean {
  return pathname === "/" || pathname === "/brief" || pathname === "/conversation" || pathname === "/welcome";
}
