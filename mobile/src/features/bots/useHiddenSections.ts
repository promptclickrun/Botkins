import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { fingerprint } from "@/state/fingerprint";
import { setPrefs, usePrefs, usePrefsReady } from "@/state/prefs";
import { type AppState, useApp } from "@/state/store";
import { parseScopedId } from "@/state/unified";

function sourceOf(state: AppState) {
  return {
    pairing: state.pairing,
    sections: state.parts.sections,
    hosts: state.unified ? state.unifiedHosts : undefined,
    meta: state.unified ? undefined : state.parts.meta,
  };
}

// Use the same key when a computer is viewed alone or beside another. Merged meta can
// be from a different host, and a member waiting for identity must never borrow owner settings.
function sectionKey({ pairing, hosts, meta }: ReturnType<typeof sourceOf>, id: string) {
  if (!pairing) return;
  const scoped = parseScopedId(id);
  const host = scoped?.hostId ?? pairing.serverId;
  const joined = hosts?.find(item => item.id === host);
  if (hosts ? !joined?.included : host !== pairing.serverId || meta?.serverId !== host) return;
  const member = joined ? joined.memberId : meta?.you?.kind === "member" ? meta.you.memberId : undefined;
  if (!member && (joined ? joined.member : pairing.member)) return;
  return fingerprint(JSON.stringify([host, member ? "member:" + member : "owner", scoped?.rawId ?? id]));
}

/** A local display choice. No change to a shared section, its members or the computer's order. */
export function useHiddenSections() {
  const source = useApp(useShallow(sourceOf));
  const saved = usePrefs(prefs => prefs.hiddenBotSections);
  const hidden = useMemo<ReadonlySet<string>>(() => {
    const result = new Set<string>();
    if (!saved.length) return result;
    const keys = new Set(saved);
    for (const { id } of source.sections ?? []) {
      const key = sectionKey(source, id);
      if (key && keys.has(key)) result.add(id);
    }
    return result;
  }, [source, saved]);

  const toggle = useCallback((id: string) => {
    const key = sectionKey(source, id);
    // A native menu may still be open when the user switches computers.
    const current = sourceOf(useApp.getState());
    if (!key || !usePrefsReady.getState() || !current.sections?.some(item => item.id === id) || sectionKey(current, id) !== key) return;
    const keys = new Set(usePrefs.getState().hiddenBotSections);
    if (!keys.delete(key)) keys.add(key);
    setPrefs({ hiddenBotSections: [...keys] });
  }, [source]);

  return { hidden, toggle };
}
