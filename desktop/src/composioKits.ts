// The Composio apps by slug, for a chat that draws their logos. The computer keeps the catalog, and it is
// read once, the first time a call needs it. The Apps screen (MarketApps.tsx) has its own, with accounts.
import { useEffect, useSyncExternalStore } from "react";
import type { ComposioKit, ComposioKits } from "./shared/composioMark";

const NONE: ComposioKits = new Map();
let kits = NONE;
let loading = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

async function load() {
  const api = window.botkins;
  // An older computer that is used from afar has no catalog to give.
  if (loading || kits.size || typeof api["composio.catalog"] !== "function") return;
  loading = true;
  try {
    const { toolkits } = await api["composio.catalog"]();
    kits = new Map(toolkits.map(({ slug, name, logo }): [string, ComposioKit] => [slug, { slug, name, logo }]));
    for (const listener of listeners) listener();
  } catch {
    // The call keeps its plain mark, and the next one tries again.
  } finally {
    loading = false;
  }
}

export function useComposioKits(wanted: boolean): ComposioKits {
  const now = useSyncExternalStore(subscribe, () => kits, () => kits);
  useEffect(() => {
    if (wanted) void load();
  }, [wanted]);
  return now;
}
