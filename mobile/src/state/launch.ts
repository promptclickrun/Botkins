// How a cold launch hands over from the splash screen, and when the link banner speaks. Plain logic
// with no React Native imports, so tests/launch-smooth.test.ts runs it.
//
// A launch with a boot cache (`hydrated`) draws the last session on the first frame: nothing here
// shows. A launch without one (first boot after pairing, a cleared cache, a computer never cached)
// keeps a cover that looks like the native splash screen until the link syncs, then cuts once to
// the app. Connecting is normal on launch and on a short reconnect, so it is not said at once.
import type { LinkState } from "@/link/client";

/** After this long the cover says it is taking longer than usual. */
export const LAUNCH_SLOW_MS = 3000;
/** After this long the cover lets go whatever the link is doing: an offline phone is never held on it. */
export const LAUNCH_TIMEOUT_MS = 6000;
/** The cover's status line waits this long, so a quick connect shows no words at all. */
export const LAUNCH_STATUS_DELAY_MS = 600;
/** The cover's one fade out. None under Reduce Motion. */
export const LAUNCH_FADE_MS = 180;
/** How long `link === "connecting"` lasts before the banner says so. */
export const LINK_BANNER_GRACE_MS = 4000;

/** The splash screen's color (app.config.ts, expo-splash-screen backgroundColor). */
export const SPLASH_BACKGROUND = "#A83519";
/** The splash mark's width (app.config.ts, expo-splash-screen imageWidth). */
export const SPLASH_IMAGE_WIDTH = 200;

export type LaunchFacts = {
  paired: boolean;
  hydrated: boolean;
  synced: boolean;
  link: LinkState;
  /** Unified view: the saved Home bot's computer is still connecting (waitingForHomeBot). */
  waitingHome?: boolean;
  /** Time since the cover went up. */
  elapsedMs: number;
};

/** Whether a launch starts under the cover: paired, with nothing cached and nothing live yet. */
export function launchCovered({ paired, hydrated, synced }: Pick<LaunchFacts, "paired" | "hydrated" | "synced">): boolean {
  return paired && !hydrated && !synced;
}

/**
 * Whether the cover still holds. It lets go when the app has something to draw (live, or cached),
 * when the computer can't be reached or removed this phone (the app says so better), or after
 * LAUNCH_TIMEOUT_MS. In unified view it holds a moment longer while the Home bot's computer connects.
 */
export function launchHolds(facts: LaunchFacts): boolean {
  if (!facts.paired || facts.hydrated) return false;
  if (facts.link === "offline" || facts.link === "revoked") return false;
  if (facts.elapsedMs >= LAUNCH_TIMEOUT_MS) return false;
  if (facts.synced) return !!facts.waitingHome;
  return true;
}

/** The cover's quiet status line, or nothing while a quick connect may still finish. */
export function launchStatus({ elapsedMs, unified, name }: { elapsedMs: number; unified: boolean; name?: string }): string | undefined {
  if (elapsedMs < LAUNCH_STATUS_DELAY_MS) return undefined;
  if (elapsedMs >= LAUNCH_SLOW_MS) return "Taking longer than usual…";
  return unified || !name ? "Connecting to your computers…" : "Connecting to " + name + "…";
}

export type LinkBannerKind = "none" | "connecting" | "offline" | "revoked" | "restarting";
/** How a banner looks: calm for a slow connect, amber for one that failed, red for a removed phone. */
export type LinkBannerTone = "calm" | "info" | "warning" | "danger";

/**
 * What the link banner says. Connecting is said only once it has lasted LINK_BANNER_GRACE_MS;
 * offline, revoked and a restarting computer are said at once.
 */
export function linkBanner({ link, synced, restarting, connectingForMs }: { link: LinkState; synced: boolean; restarting: boolean; connectingForMs: number }): LinkBannerKind {
  if (link === "online" || (link === "connecting" && synced)) return "none";
  if (restarting && link !== "revoked") return "restarting";
  if (link === "revoked") return "revoked";
  if (link === "offline") return "offline";
  return connectingForMs >= LINK_BANNER_GRACE_MS ? "connecting" : "none";
}

export function linkBannerTone(kind: LinkBannerKind): LinkBannerTone | undefined {
  if (kind === "connecting") return "calm";
  if (kind === "restarting") return "info";
  if (kind === "offline") return "warning";
  if (kind === "revoked") return "danger";
  return undefined;
}
