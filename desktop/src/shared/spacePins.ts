// Canonical per-person pinned space order logic shared between desktop and phone (Continuity 13).
// Pure platform-neutral TypeScript: no React, React Native, Electron, or DOM imports.

export type PinnableSpace = {
  id: string;
  pinned: boolean;
  pinRank?: number;
  builtin?: string;
  mine?: boolean;
  hostId?: string;
  merged?: { sources: { hostId: string; rawSpaceId: string }[] };
};

export type SpaceArrangement = {
  order: string[];
  pinned: string[];
};

const HOST_ID_SEP = "~";

function stripHostPrefix(id: string, hostId?: string): string {
  if (hostId && id.startsWith(hostId + HOST_ID_SEP)) {
    return id.slice(hostId.length + HOST_ID_SEP.length);
  }
  const idx = id.indexOf(HOST_ID_SEP);
  if (idx > 0 && !id.startsWith("unified~")) return id.slice(idx + 1);
  return id;
}

/**
 * Canonical cross-host identifier for a space in `pinOrder`, matching `spaceView` in `link-host/team.mjs`:
 * - Merged built-in or the person's own built-in: `builtin:<kind>`
 * - Single-host space with known host id: `host:<hostId>:<rawId>`
 * - Fallback: raw `space.id`
 */
export function canonicalSpacePinKey(space: PinnableSpace, defaultHostId?: string): string {
  if ((space.merged || space.mine !== false) && space.builtin) {
    return "builtin:" + space.builtin;
  }
  const host = space.hostId ?? defaultHostId;
  if (host && host !== "local") {
    return "host:" + host + ":" + stripHostPrefix(space.id, space.hostId);
  }
  return space.id;
}

/**
 * Build the canonical cross-host `pinOrder` array corresponding to `pinnedIds` in order.
 */
export function buildCanonicalPinOrder(
  spaces: readonly PinnableSpace[],
  pinnedIds: readonly string[],
  defaultHostId?: string,
): string[] {
  const byId = new Map(spaces.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of pinnedIds) {
    const space = byId.get(id);
    const key = space ? canonicalSpacePinKey(space, defaultHostId) : id;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * Canonical pin/unpin arrangement for `link.spaces.arrange`:
 * pinned spaces first in exact pinned order, followed by remaining spaces in their current order.
 */
export function arrangeSpacePin(
  spaces: readonly Pick<PinnableSpace, "id" | "pinned">[],
  id: string,
  pin: boolean,
): SpaceArrangement {
  const pinned = spaces.filter((s) => s.pinned && s.id !== id).map((s) => s.id);
  if (pin) pinned.push(id);
  const pinnedSet = new Set(pinned);
  const rest = spaces.map((s) => s.id).filter((one) => !pinnedSet.has(one));
  return { order: [...pinned, ...rest], pinned };
}

/**
 * Canonical drag-reorder among pinned spaces before or after `target`.
 * Returns null if the order would not change or either id is not pinned.
 */
export function arrangeSpaceMove(
  spaces: readonly Pick<PinnableSpace, "id" | "pinned">[],
  id: string,
  target: string,
  after: boolean,
): SpaceArrangement | null {
  const pinned = spaces.filter((s) => s.pinned).map((s) => s.id);
  if (id === target || !pinned.includes(id) || !pinned.includes(target)) return null;
  const next = pinned.filter((one) => one !== id);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, id);
  if (next.every((one, i) => one === pinned[i])) return null;
  const nextSet = new Set(next);
  const rest = spaces.map((s) => s.id).filter((one) => !nextSet.has(one));
  return { order: [...next, ...rest], pinned: next };
}

/**
 * Canonical step move (`-1` earlier / `+1` later) within a space's group.
 * Set `pinnedOnly: true` for sidebar pin controls that only reorder pinned spaces.
 */
export function arrangeSpaceStep(
  spaces: readonly Pick<PinnableSpace, "id" | "pinned">[],
  id: string,
  delta: -1 | 1,
  options: { pinnedOnly?: boolean } = {},
): SpaceArrangement | null {
  const target = spaces.find((s) => s.id === id);
  if (!target) return null;
  if (options.pinnedOnly && !target.pinned) return null;
  const pinned = spaces.filter((s) => s.pinned).map((s) => s.id);
  const rest = spaces.filter((s) => !s.pinned).map((s) => s.id);
  const group = target.pinned ? [...pinned] : [...rest];
  const from = group.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= group.length) return null;
  [group[from], group[to]] = [group[to]!, group[from]!];
  const nextPinned = target.pinned ? group : pinned;
  const nextRest = target.pinned ? rest : group;
  return { order: [...nextPinned, ...nextRest], pinned: nextPinned };
}

/**
 * Canonical sort for unified multi-host merged spaces:
 * 1. Pinned spaces always come before unpinned spaces.
 * 2. Among pinned spaces, sort by synced `pinRank` ascending (ties preserve original order).
 * 3. Unpinned spaces keep their relative order after pinned spaces.
 */
/**
 * Shared confirmation dialog body for "Share a snapshot?" across desktop and phone.
 * Reflects whether ANY HTML frame in the panel has SQLite enabled (matching `panelHasSqliteFrames`).
 */
export function snapshotConfirmBody(panel: { title: string; sqlite?: boolean }): string {
  if (panel.sqlite) {
    return (
      "Export static HTML for " +
      panel.title +
      "? Current panel data and a read-only copy of its saved database table rows are baked into the file, with no live database or bridge access."
    );
  }
  return "Export static HTML for " + panel.title + " with current data baked in. The snapshot has no live database or bridge access.";
}

export function sortMergedSpaceList<T extends { pinned: boolean; pinRank?: number }>(spaces: readonly T[]): T[] {
  return spaces
    .map((space, index) => ({ space, index }))
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.space.pinned)) - Number(Boolean(a.space.pinned));
      if (pinDiff !== 0) return pinDiff;
      if (a.space.pinned && b.space.pinned) {
        const ra = typeof a.space.pinRank === "number" ? a.space.pinRank : Infinity;
        const rb = typeof b.space.pinRank === "number" ? b.space.pinRank : Infinity;
        if (ra !== rb) return ra - rb;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.space);
}
