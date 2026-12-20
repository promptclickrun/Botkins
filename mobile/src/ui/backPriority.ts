// Pure priority queue for dismissing overlays and handling back in a deterministic order:
// open drawer or side pane first -> open sheet or modal -> screen route guard -> tab root or stack pop.
// Zero React Native imports so tests exercise the exact ordering directly in Node.

export type BackLayerKind = "pane" | "sheet" | "route" | "tab";

const LAYER_WEIGHT: Record<BackLayerKind, number> = {
  pane: 300,
  sheet: 200,
  route: 100,
  tab: 0,
};

export type BackLayer = {
  id: string;
  kind: BackLayerKind;
  seq: number;
  /** Returns false to decline handling and fall through to lower layers; void or true consumes back. */
  onBack: () => boolean | void;
};

export function createBackRegistry() {
  let seq = 0;
  const layers = new Map<string, BackLayer>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  return {
    register(id: string, kind: BackLayerKind, onBack: () => boolean | void) {
      const existing = layers.get(id);
      layers.set(id, { id, kind, seq: existing?.kind === kind ? existing.seq : ++seq, onBack });
      notify();
    },

    unregister(id: string) {
      if (!layers.delete(id)) return;
      notify();
    },

    hasActive(): boolean {
      return layers.size > 0;
    },

    ordered(): BackLayer[] {
      return [...layers.values()].sort((a, b) => {
        const diff = LAYER_WEIGHT[b.kind] - LAYER_WEIGHT[a.kind];
        return diff !== 0 ? diff : b.seq - a.seq;
      });
    },

    /**
     * Dispatches back in strict priority order: pane -> sheet -> route -> tab -> fallbackPop.
     * Returns true if a registered layer or fallbackPop handled the action.
     */
    dispatch(fallbackPop?: () => boolean): boolean {
      for (const layer of this.ordered()) {
        const result = layer.onBack();
        if (result !== false) return true;
      }
      return fallbackPop ? fallbackPop() : false;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    clear() {
      if (layers.size === 0) return;
      layers.clear();
      notify();
    },
  };
}
