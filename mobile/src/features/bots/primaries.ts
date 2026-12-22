// The saved primary bots, checked as they are read back. No React Native, so prefs.ts can use it.
import type { KeptPrimary } from "./botSpace";
export type { KeptPrimary };

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

export function readPrimaries(saved: unknown): Record<string, KeptPrimary> | undefined {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
  const kept = Object.entries(saved).flatMap(([scope, value]): [string, KeptPrimary][] => {
    const { id, name, hostId } = (value ?? {}) as Partial<KeptPrimary>;
    return scope.length <= 240 && text(id, 350) && text(name, 200) ? [[scope, { id, name, ...(text(hostId, 200) && { hostId }) }]] : [];
  });
  return kept.length ? Object.fromEntries(kept.slice(0, 50)) : undefined;
}
