// The computer's own Botkins and its updates, as the computer's page shows them ("app-update-v1";
// docs/link-contract.md). The words are the desktop app's own (Settings › About). Plain logic with no
// React Native imports: tests/app-update.test.ts runs it.
import type { AppUpdate } from "@/link/types";

export const UPDATE_CAPABILITY = "app-update-v1";
/**
 * How long the phone treats the computer as restarting for an update it started, at most. The
 * computer gives up on an install that never started after 10 minutes and says why; this is longer,
 * so the phone is still waiting when that sentence comes.
 */
export const RESTART_MS = 12 * 60_000;
/** How long the link's banner says "restarting to update" before it goes back to its usual words. */
export const RESTART_BANNER_MS = 2 * 60_000;

/** The update is under way or being looked for: the buttons wait. */
export const updateBusy = (update: AppUpdate | undefined) => !!update && (update.status === "checking" || update.status === "downloading" || update.status === "restarting");

/** A computer says which versions are previews. One from before that names them `X.Y.Z-preview.N`. */
const isPreview = (version: string | undefined, said?: boolean) => !!said || !!version?.includes("-preview.");

/** What the "Preview builds" switch means, and why none is offered when that is so. */
export const previewLine = (update: AppUpdate) => "Get new versions before they are finished, so they may have bugs." + (update.previewNote ? " " + update.previewNote : "");

/** The alert before going back to an earlier version: what can't be promised is said before the yes. */
export const goBackQuestion = (name: string, back: NonNullable<AppUpdate["back"]>) => ({
  title: "Go back to Botkins " + back.version + " on " + name + "?",
  message: "Botkins on " + name + " restarts. " + (back.warning ?? "Your data stays as it is now."),
});

/** "Data copy": where the last one is, or how the one after the release that changed the host goes. Null when there is nothing to say. */
export function copyLine(update: AppUpdate, name: string): string | null {
  if (update.dataCopy?.state === "saving") return "Botkins is copying your data from the version before on " + name + ". You can go on working.";
  if (update.dataCopy) return update.dataCopy.message || "No copy of your data was saved on " + name + ".";
  return update.backup ? "A copy of your earlier data is on " + name + ": " + update.backup : null;
}

/** The line under "Updates": the computer's own sentence when it has one, else the desktop app's words. */
export function updateLine(update: AppUpdate | undefined): string {
  if (!update) return "";
  if (update.message && (update.status === "error" || update.status === "available" || update.status === "idle")) return update.message;
  switch (update.status) {
    case "current":
      return "You’re up to date.";
    case "available":
      if (!isPreview(update.latest, update.latestIsPreview)) return "Version " + update.latest + " is available.";
      // One this copy can't install is taken on the computer, which copies the data as it opens the page.
      return "Preview " + update.latest + " is available." + (update.canInstall ? "" : " Get it from Settings › About on the computer, which copies your data first.");
    case "checking":
      return "Checking GitHub…";
    case "downloading":
      return "Downloading update…";
    case "restarting":
      return "Restarting after the current request…";
    case "error":
      return "Botkins couldn't check for updates.";
    default:
      return "Botkins checks GitHub Releases automatically.";
  }
}

/** The page's button: install what is there when this copy can, else look for it. */
export function updateButton(update: AppUpdate | undefined): { kind: "install" | "check"; title: string; disabled: boolean } {
  const install = update?.status === "available" && update.canInstall;
  return { kind: install ? "install" : "check", title: install ? "Update and restart" : "Check for updates", disabled: !update || updateBusy(update) };
}

/**
 * How the last install ended, in a sentence (`last`, kept across the restart). An install that
 * worked can carry a note from the computer (`message` with `ok: true`): it follows the result.
 */
export function lastLine(last: AppUpdate["last"]): string | null {
  if (!last) return null;
  if (last.ok) return "Updated from " + last.from + " to " + last.to + "." + (last.message ? " " + last.message : "");
  return last.message || "The update to " + last.to + " didn't finish, so " + last.from + " is back.";
}

/** The alert before installing: what happens, in one sentence. */
export const installQuestion = (name: string, latest: string | undefined, current?: string, said?: Pick<AppUpdate, "latestIsPreview" | "currentIsPreview">) => ({
  title: "Update Botkins on " + name + "?",
  message: "Botkins on " + name + " restarts to install " + (latest ? (isPreview(latest, said?.latestIsPreview) ? "preview " : "version ") + latest : "the update") + ". " +
    (isPreview(latest, said?.latestIsPreview) && current && !isPreview(current, said?.currentIsPreview) ? "It saves a copy of your data first. " : "") + "Its bots stop for a moment and pick up where they were.",
});

/**
 * A restart this phone started, for one computer. `since` is the phone's own clock, for its own
 * waits; `before` is the `last.at` the computer showed before the install, so a `last` is told
 * apart from an older one without comparing two clocks.
 */
export type PendingRestart = { serverId: string; since: number; from: string; to?: string; before?: string };

/** Whether a restart this phone started still counts: the same computer, and not too long ago. */
export const restartPending = (pending: PendingRestart | null | undefined, serverId: string | undefined, now: number) =>
  !!pending && !!serverId && pending.serverId === serverId && now - pending.since < RESTART_MS;

/** What the link's banner says while the computer can't be reached: "restarting" at first, then its usual words. */
export type RestartStage = "restarting" | "waiting";

/**
 * What the phone does at each look while a restart it started is pending: forget it (another
 * computer is in use), give up (it has been too long), or wait and, once the computer answers,
 * ask how the install ended.
 */
export function restartStep(pending: PendingRestart, serverId: string | undefined, now: number): { kind: "drop" } | { kind: "gave-up" } | { kind: "wait"; stage: RestartStage } {
  if (!serverId || pending.serverId !== serverId) return { kind: "drop" };
  if (!restartPending(pending, serverId, now)) return { kind: "gave-up" };
  return { kind: "wait", stage: now - pending.since < RESTART_BANNER_MS ? "restarting" : "waiting" };
}

/** What the phone says when it stops waiting without having heard how the install ended. */
export const gaveUpLine = (name: string, online: boolean) =>
  online ? "The update on " + name + " hasn't finished yet." : "Botkins on " + name + " hasn't come back since the update started.";

/**
 * What to tell the person once the computer answers again after a restart this phone started: how
 * the install ended (`last` names the version it went to), or that it hasn't ended yet.
 */
export function afterRestart(pending: PendingRestart, update: AppUpdate): { done: boolean; ok?: boolean; text?: string } {
  if (update.status === "downloading" || update.status === "restarting") return { done: false };
  const last = update.last;
  // The `last` the computer already showed before this install says nothing about it.
  if (!last || last.at === pending.before) {
    if (update.current !== pending.from) return { done: true, ok: true, text: "Botkins is now " + update.current + "." };
    return { done: true, ok: false, text: update.message || "The update didn't finish." };
  }
  return { done: true, ok: last.ok, text: lastLine(last) ?? undefined };
}
