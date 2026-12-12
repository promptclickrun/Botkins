// The one place the phone asks the computer for each provider's plan and limits ("provider-usage-v1").
// The computer reads them from the providers with the sign-ins it already has; the phone never asks
// a provider itself and never sees a token. Screens read `useProviderUsage()`.
import { useEffect } from "react";
import { create } from "zustand";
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

/** An answer this fresh is not asked for again by a screen that opens. */
const FRESH_MS = 60_000;
let asking: Promise<void> | null = null;
let loadedHost: string | null | undefined = undefined;
let loadSeq = 0;

/** Asks the computer. `refresh` has it read the providers again now, not answer from what it has. */
export function loadProviderUsage(refresh = false, hostId?: string | null): Promise<void> {
  if (asking && loadedHost === hostId && !refresh) return asking;
  const seq = ++loadSeq;
  const hostChanged = loadedHost !== hostId;
  loadedHost = hostId;
  if (hostChanged) useUsageStore.setState({ loading: true }, true);
  else useUsageStore.setState({ loading: true });
  const req = hostId ? callHost<ProviderUsage[]>(hostId, "providerUsage", ...(refresh ? [{ refresh: true }] : [])) : api.providerUsage(refresh ? { refresh: true } : undefined);
  const next = req
    .then(
      (raw) => {
        if (seq !== loadSeq) return;
        useUsageStore.setState({ items: cleanUsage(raw), fetchedAt: Date.now(), loading: false, error: undefined });
      },
      (error: unknown) => {
        if (seq !== loadSeq) return;
        useUsageStore.setState({ loading: false, error: error instanceof Error && error.message ? error.message : "Couldn't load the limits." });
      },
    )
    .finally(() => {
      if (asking === next) asking = null;
    });
  asking = next;
  return next;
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

/** Each provider's plan and limits, asked for when a screen that shows them opens and the last answer is old. */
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
  useEffect(() => {
    if (!canRead || !visible) return;
    const { fetchedAt, loading } = useUsageStore.getState();
    if (loadedHost !== effectiveHost || (!loading && (!fetchedAt || Date.now() - fetchedAt > FRESH_MS))) {
      void loadProviderUsage(false, effectiveHost);
    }
  }, [canRead, effectiveHost, visible]);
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
  loadSeq++;
  asking = null;
  loadedHost = undefined;
  useUsageStore.setState({ items: undefined, fetchedAt: undefined, loading: false, error: undefined }, true);
};
