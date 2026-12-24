// The one place the phone asks the computer for each provider's plan and limits ("provider-usage-v1").
// The computer reads them from the providers with the sign-ins it already has; the phone never asks
// a provider itself and never sees a token. Screens read `useProviderUsage()`, and while one shows the
// limits they are asked for again as they age.
import { useEffect } from "react";
import { AppState } from "react-native";
import { create } from "zustand";
import { useModalCovered } from "@/ui/cover";
import { useOnShow } from "@/ui/useOnShow";
import { onComputerChange, useApp } from "./store";
import { cleanUsage, cleanUsageEntry } from "@/features/models/limits";
import { CHATGPT_BANKED_RESETS_CAP } from "@/features/models/resetCredits";
import type { ConsumeResetCreditOptions, ConsumeResetCreditResult, ProviderUsage } from "@/link/types";
import { usePart } from "./hooks";
import { api, callHost, hostView } from "./link";
import { usePrefs } from "./prefs";

type State = {
  /** The last answer. Undefined until the first one arrives. */
  items?: ProviderUsage[];
  /** When the last answer arrived on this phone. */
  fetchedAt?: number;
  loading: boolean;
  /** One sentence when the last ask failed. `items` are then the last ones that arrived, if any. */
  error?: string;
};
// (Named like a hook: the React Compiler treats a call as one only by its name, and would otherwise skip it on some renders.)
const useUsageStore = create<State>(() => ({ loading: false }));
// Plans and limits are one computer's accounts.
onComputerChange(() => {
  loadSeq++;
  asking = null;
  loadedHost = undefined;
  useUsageStore.setState({ loading: false }, true);
});

/** An answer this fresh is not asked for again by a screen that opens, unless its numbers are old. */
const FRESH_MS = 60_000;
/** Numbers older than this are read again, on the computer (desktop/providerusage.mjs) and here. */
export const USAGE_STALE_MS = 2 * 60_000;
/** The computer answers with its old numbers and reads behind the answer: when to ask for the new ones. */
const FOLLOW_UPS = [3_000, 5_000, 10_000];

/** Whether some provider's numbers are older than `most`, however recently the answer arrived. */
export const usageOld = (items: ProviderUsage[] | undefined, most = USAGE_STALE_MS) =>
  !!items?.some((item) => item.updatedAt !== undefined && Date.now() - item.updatedAt >= most);
let asking: Promise<void> | null = null;
let loadedHost: string | null | undefined = undefined;
let loadSeq = 0;

/**
 * Asks the computer. `refresh` has it read the providers again now, not answer from what it has. A
 * `quiet` ask shows no spinner, and if it fails the last numbers stay as they are.
 */
export function loadProviderUsage(refresh = false, hostId?: string | null, quiet = false): Promise<void> {
  if (asking && loadedHost === hostId && !refresh) return asking;
  const seq = ++loadSeq;
  const hostChanged = loadedHost !== hostId;
  loadedHost = hostId;
  if (hostChanged) useUsageStore.setState({ loading: true }, true);
  else if (!quiet) useUsageStore.setState({ loading: true });
  const req = hostId ? callHost<ProviderUsage[]>(hostId, "providerUsage", ...(refresh ? [{ refresh: true }] : [])) : api.providerUsage(refresh ? { refresh: true } : undefined);
  const next = req
    .then(
      (raw) => {
        if (seq !== loadSeq) return;
        failed = false;
        useUsageStore.setState({ items: cleanUsage(raw), fetchedAt: Date.now(), loading: false, error: undefined });
      },
      (error: unknown) => {
        if (seq !== loadSeq) return;
        failed = true;
        if (quiet && useUsageStore.getState().items) useUsageStore.setState({ loading: false });
        else useUsageStore.setState({ loading: false, error: error instanceof Error && error.message ? error.message : "Couldn't load the limits." });
      },
    )
    .finally(() => {
      if (asking === next) asking = null;
    });
  asking = next;
  return next;
}

/* ------------------------------------------------------------------ while the limits are on screen */

/** The screens showing limits, the latest last, and the one timer that asks for it. */
const viewers: { host: string | null | undefined }[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let followed = 0;
/** The last ask didn't arrive: the next one waits its full turn. */
let failed = false;
let front: { remove(): void } | undefined;

/** Sets the next ask: soon while the computer is still reading, else when the numbers are due. */
function next() {
  clearTimeout(timer);
  const viewer = viewers.at(-1);
  if (!viewer || AppState.currentState !== "active") return;
  const { items, error } = useUsageStore.getState();
  const soon = !failed && !error && loadedHost === viewer.host && usageOld(items) && followed < FOLLOW_UPS.length;
  timer = setTimeout(() => {
    followed = soon ? followed + 1 : 0;
    void loadProviderUsage(false, viewer.host, true).then(next);
  }, soon ? FOLLOW_UPS[followed] : USAGE_STALE_MS);
}

/** Reads for a screen that has just come to show limits, then keeps them current until it stops. */
function watch(host: string | null | undefined) {
  const viewer = { host };
  viewers.push(viewer);
  front ??= AppState.addEventListener("change", (state) => {
    clearTimeout(timer);
    const latest = viewers.at(-1);
    followed = 0;
    if (state === "active" && latest) void loadProviderUsage(false, latest.host, true).then(next);
  });
  followed = 0;
  const { fetchedAt, items } = useUsageStore.getState();
  if (loadedHost !== host || !fetchedAt || Date.now() - fetchedAt > FRESH_MS || usageOld(items)) void loadProviderUsage(false, host, !!items && loadedHost === host).then(next);
  else next();
  return () => {
    viewers.splice(viewers.indexOf(viewer), 1);
    if (viewers.length) return next();
    clearTimeout(timer);
    front?.remove();
    front = undefined;
  };
}

/** Redeems a banked reset credit on the target host and updates cached limits immediately. */
export async function consumeProviderResetCredit(
  options: ConsumeResetCreditOptions,
  hostId?: string | null,
): Promise<ConsumeResetCreditResult> {
  const result = hostId
    ? await callHost<ConsumeResetCreditResult>(hostId, "consumeProviderResetCredit", options)
    : await api.consumeProviderResetCredit(options);
  const cleaned = result?.usage ? cleanUsageEntry(result.usage) : undefined;
  if (cleaned && loadedHost === hostId) {
    useUsageStore.setState((prev) => {
      const existing = prev.items ?? [];
      const found = existing.some((item) => item.provider === cleaned.provider);
      const nextItems = found
        ? existing.map((item) => (item.provider === cleaned.provider ? cleaned : item))
        : [...existing, cleaned];
      return { items: nextItems, fetchedAt: Date.now(), error: undefined };
    });
  }
  if (loadedHost === hostId) await loadProviderUsage(false, hostId).catch(() => {});
  return cleaned ? { outcome: result.outcome, usage: cleaned } : result;
}

export type ProviderUsageView = State & {
  /** Source of the limits and the provider list displayed beside them. */
  hostId: string | null | undefined;
  /** False on a computer that can't say (an older app). Undefined until the computer has said what it can do. */
  supported: boolean | undefined;
  /** True when the owner is viewing a computer that advertises "chatgpt-banked-resets-v1". */
  canRedeemResetCredits?: boolean;
  refresh(): Promise<void>;
  /** Redeems a banked reset credit for a provider on this computer and refreshes limits. */
  consumeResetCredit?(options: ConsumeResetCreditOptions): Promise<ConsumeResetCreditResult>;
  /** A provider's entry, by its id. */
  of(provider: string): ProviderUsage | undefined;
};

/** Each provider's plan and limits, kept current while `visible` and the screen can be seen. */
export function useProviderUsage(hostId?: string | null, visible = true): ProviderUsageView {
  const defaultMeta = usePart("meta");
  const defaultPairing = useApp((s) => s.pairing);
  useApp((s) => s.unifiedHosts);
  const settingsHost = usePrefs((s) => s.settingsHost);
  const effectiveHost = hostId === undefined ? settingsHost : hostId;
  const targetView = effectiveHost ? hostView(effectiveHost) : undefined;
  const targetMeta = effectiveHost ? targetView?.parts.meta : defaultMeta;
  const targetPairing = effectiveHost ? targetView?.pairing : defaultPairing;
  const capabilities = targetMeta?.capabilities;
  const supported = capabilities ? capabilities.includes("provider-usage-v1") : undefined;
  const isMember = targetMeta?.you?.kind === "member" || !!targetPairing?.member;
  const canRead = !!supported && !isMember;
  const canRedeemResetCredits = canRead && !!capabilities?.includes(CHATGPT_BANKED_RESETS_CAP);
  const state = useUsageStore();
  const onShow = useOnShow(visible, true);
  const covered = useModalCovered(visible);
  const watching = canRead && onShow && !covered;
  useEffect(() => (watching ? watch(effectiveHost) : undefined), [watching, effectiveHost]);
  // Another computer's answer never shows for this one, not even for the render before the ask.
  const current = canRead && loadedHost === effectiveHost ? state : { loading: false };
  return {
    ...current,
    hostId: effectiveHost,
    supported,
    canRedeemResetCredits,
    refresh: () => canRead ? loadProviderUsage(true, effectiveHost) : Promise.reject(new Error("Plans and limits are unavailable on this computer.")),
    consumeResetCredit: canRedeemResetCredits ? (options) => consumeProviderResetCredit(options, effectiveHost) : undefined,
    of: (provider) => current.items?.find((item) => item.provider === provider),
  };
}

/**
 * The last answer as it stands, outside a screen (the widgets' snapshot, src/state/widgets.ts): the
 * computer Settings applies to's own, never one read for a picker of a bot on another computer.
 */
export const providerUsageNow = (): State => {
  const state = useUsageStore.getState();
  // Loaded for no computer in particular, or for the one Settings applies to (null is the primary).
  const own = loadedHost === undefined || (loadedHost ?? null) === (usePrefs.getState().settingsHost ?? null);
  return own ? state : { loading: false };
};
/** Calls `listener` whenever the answer changes. Returns a function that stops it. */
export const watchProviderUsage = (listener: () => void) => useUsageStore.subscribe(listener);

/** Forgets what was loaded (another computer was paired). */
export const resetProviderUsage = () => {
  followed = 0;
  loadSeq++;
  asking = null;
  loadedHost = undefined;
  useUsageStore.setState({ items: undefined, fetchedAt: undefined, loading: false, error: undefined }, true);
};
