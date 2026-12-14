// An A2UI event can request a review, never provide the destination or grant consent.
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
