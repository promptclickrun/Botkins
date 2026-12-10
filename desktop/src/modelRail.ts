/**
 * The model picker's provider rail: one button per provider down the side of the list, after
 * T3 Code's ModelPickerSidebar (MIT, Copyright (c) 2026 T3 Tools Inc.; see THIRD-PARTY-NOTICES.txt).
 * Picking a provider shows only its models; "All" (no pick) shows every provider. A search always
 * spans every provider.
 */

export type RailProvider = { provider: string; name: string };

/** Each provider once, in the catalog's order. */
export function railProviders(
  models: readonly { provider?: string; providerName?: string }[],
  nameOf: (provider: string) => string,
): RailProvider[] {
  const out: RailProvider[] = [];
  for (const m of models) {
    const provider = m.provider ?? "";
    if (out.some((p) => p.provider === provider)) continue;
    out.push({ provider, name: m.providerName ?? nameOf(provider) });
  }
  return out;
}

/** The provider groups the list shows, and whether that is a single provider picked on the rail. */
export function railFilter<G extends { provider: string }>(
  groups: G[],
  pick: string | undefined,
  searching: boolean,
): { groups: G[]; only: boolean } {
  if (pick === undefined || searching) return { groups, only: false };
  const picked = groups.filter((g) => g.provider === pick);
  return picked.length ? { groups: picked, only: true } : { groups, only: false };
}

/** The rail button an arrow key (or Home/End) moves to, or -1 for any other key. */
export function railStep(index: number, count: number, key: string): number {
  if (key === "ArrowDown") return Math.min(count - 1, index + 1);
  if (key === "ArrowUp") return Math.max(0, index - 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}
