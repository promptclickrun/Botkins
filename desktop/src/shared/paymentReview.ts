// An A2UI event can request a review, never provide the destination or grant consent.
export type WalletReview = {
  scheduled?: boolean;
  review: string;
  agent: string;
  merchant: string;
  origin: string;
  processor?: string;
  delivery: string;
  disclosures?: string[];
  total: string;
  items: { label: string; detail: string; amount: string }[];
  costs: { label: string; amount: string }[];
  cards: { key: string; brand: string; last4: string; nickname?: string; unavailable?: string }[];
};

export type WalletSheet = { view: WalletReview; decide: (card: string | null) => void };

export function initialWalletCard(view: WalletReview) {
  return view.cards.length === 1 && !view.cards[0].unavailable ? view.cards[0].key : null;
}

// The host includes the processor in Markdown for older clients. Show its
// exact origin once as wrapping, non-interactive text. Keep other terms intact.
export function walletNotices(view: WalletReview) {
  const legacy = "Your card details go to `" + view.processor + "`. Approve only if you trust this payment site.";
  return view.disclosures?.filter(line => !view.processor || line !== legacy) ?? [];
}

export function walletItem(item: WalletReview["items"][number]) {
  return item.detail === `1 × ${item.amount}` ? { ...item, label: `1 × ${item.label}`, detail: "" } : item;
}

export async function reviewWallet(
  send: (context: Record<string, unknown>) => Promise<{ route: string; walletReview?: WalletReview } | null>,
  show: (sheet: WalletSheet | null) => void,
) {
  const result = await send({ openWallet: true });
  const view = result?.walletReview;
  if (result?.route !== "payment" || !view?.review || !view.cards.length) throw new Error("Reopen this order in Wallet.");
  const card = await new Promise<string | null>(decide => show({ view, decide }));
  show(null);
  await send(card ? { review: view.review, decision: "approve", card, ...(view.processor && { processor: view.processor }) }
    : { review: view.review, decision: "deny" });
}

export function isLinkReview(id: string, component: string, name: string) {
  return id.startsWith("payment_approval_") && component === "payment_review" && name === "payment_review";
}

export function linkReviewDestination(reply: unknown): string | undefined {
  if (!reply || typeof reply !== "object" || !("route" in reply) || reply.route !== "payment" || !("reviewUrl" in reply)) return;
  if (typeof reply.reviewUrl === "string") {
    try {
      const url = new URL(reply.reviewUrl);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        ["link.com", "app.link.com", "login.link.com"].includes(url.hostname)) return url.href;
    } catch { /* Do not show the provider URL in the error. */ }
  }
  throw new Error("Could not verify the Link review page. Check this request in Link.");
}
