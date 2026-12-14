export function splitWallet<T extends { source: string; kind: string }>(entries: readonly T[]) {
  const cards: T[] = [];
  const remaining: T[] = [];
  for (const entry of entries) {
    if (entry.source === "vault" && entry.kind === "payment-card") cards.push(entry);
    else remaining.push(entry);
  }
  return { cards, remaining };
}
