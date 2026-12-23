import type { ModelInfo } from "./types";

type MatchableModel = Pick<ModelInfo, "name" | "id" | "providerName" | "group" | "description">;
type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Case-insensitive search across a model's name, id, provider, service group, and description. */
export function modelMatchesQuery(m: MatchableModel, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [m.name, m.id, m.providerName, m.group, m.description].some((s) => s?.toLowerCase().includes(q));
}

/** Read the saved list of folded provider ids, returning an empty list on missing or invalid data. */
export function readFoldedProviders(storage: StorageLike | null | undefined, key: string): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Save the list of folded provider ids; ignores storage failures (private mode / quota). */
export function writeFoldedProviders(providers: readonly string[], storage: StorageLike | null | undefined, key: string): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify([...providers]));
  } catch {
    // Storage may be unavailable.
  }
}

/** Toggle one provider between folded and open. */
export function toggleProviderFold(folded: readonly string[], provider: string): string[] {
  return folded.includes(provider) ? folded.filter((p) => p !== provider) : [...folded, provider];
}
