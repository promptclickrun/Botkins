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
  return pathname === "/" || pathname === "/face" || pathname === "/brief" || pathname === "/conversation" || pathname === "/welcome";
}

// ---- The first bot, after device access ----
// The person's path is explicit state: the starters, a starter picked and waiting on a chat model
// ("pending"), or provider setup with the draft kept. What shows follows from it and the target
// computer's readiness, so a model list arriving never moves the screen by itself.

export type Draft = { starter?: string };
export type FirstBotPhase = { at: "starters"; last?: Draft } | { at: "pending"; draft: Draft } | { at: "provider"; draft: Draft | null };
export type Readiness = { state: "loading" | "ready" | "starting" | "no-provider" | "no-models" | "failed" };
export type FirstBotView = "starters" | "checking" | "check-failed" | "provider" | "owner-help" | "open";

/**
 * What the first-bot step shows. A pick opens New bot only once the target computer lists a chat
 * model. Unknown models wait, and a failed read offers Try again. Without a model, the owner gets
 * provider setup and anyone else is asked to get help from the owner. Provider setup stays until its
 * own Continue or Back.
 */
export function firstBotView(phase: FirstBotPhase, ready: Readiness, owner: boolean, readError: boolean): FirstBotView {
  if (phase.at === "starters") return "starters";
  // The owner's setup stays until its own Continue or Back. A member's help screen follows the models:
  // their Check again re-evaluates the kept pick for the same computer.
  if (phase.at === "provider" && owner) return "provider";
  if (ready.state === "ready") return "open";
  if (ready.state === "loading" || ready.state === "starting") return readError ? "check-failed" : "checking";
  return owner ? "provider" : "owner-help";
}

/** Readiness for someone who isn't the computer's owner: only the models they can see count. */
export function memberReadiness(models: readonly { id: string; available?: boolean; provider?: string }[] | undefined, isChat: (m: { id: string; available?: boolean; provider?: string }) => boolean): Readiness {
  if (!models) return { state: "loading" };
  return models.some(isChat) ? { state: "ready" } : { state: "no-provider" };
}

/** New bot's route params for a draft started in setup. */
export const newBotParams = (draft: Draft) => ({ ...(draft.starter && { starter: draft.starter }), firstRun: "1" });
