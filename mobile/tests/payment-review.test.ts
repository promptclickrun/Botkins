import test from "node:test";
import assert from "node:assert/strict";
import { isLinkReview, linkReviewDestination, reviewWallet } from "../../desktop/src/shared/paymentReview";

test("Wallet opens only from a host payment response and a dismissal denies once", async () => {
  const calls: Record<string, unknown>[] = [];
  const view = { review: "one", cards: [{ key: "choice", brand: "Visa", last4: "1111" }], agent: "Test", merchant: "Books", origin: "https://books.example", items: [], costs: [], delivery: "Pickup", total: "$5 USD" };
  await assert.rejects(reviewWallet(async () => ({ route: "bot", walletReview: view }), () => assert.fail()), /Wallet/);
  await reviewWallet(async context => {
    calls.push(context);
    return { route: "payment", walletReview: view };
  }, sheet => {
    if (!sheet) return;
    assert.deepEqual(calls, [{ openWallet: true }]);
    sheet.decide(null);
    sheet.decide("choice");
  });
  assert.deepEqual(calls[1], { review: "one", decision: "deny" });
  assert.equal(calls.length, 2);
});

test("#1129 Wallet approval acknowledges the processor shown by the host only on Pay", async () => {
  const processor = "https://fields.example";
  const view = { review: "one", cards: [{ key: "choice", brand: "Visa", last4: "1111" }], agent: "Test", merchant: "Books",
    origin: "https://books.example", processor, disclosures: [`Card details go to ${processor}.`], items: [], costs: [], delivery: "Pickup", total: "$5 USD" };
  for (const card of ["choice", null]) {
    const calls: Record<string, unknown>[] = [];
    await reviewWallet(async context => {
      calls.push(context);
      return { route: "payment", walletReview: view };
    }, sheet => sheet?.decide(card));
    assert.deepEqual(calls, [{ openWallet: true }, card ? { review: "one", decision: "approve", card, processor } : { review: "one", decision: "deny" }]);
  }
});

test("only the host review action returns an HTTPS Link destination to the tapping device", () => {
  assert.equal(isLinkReview("payment_approval_abc", "payment_review", "payment_review"), true);
  assert.equal(isLinkReview("merchant", "payment_review", "payment_review"), false);
  assert.equal(isLinkReview("payment_approval_abc", "payment_cancel", "payment_review"), false);
  const reviewUrl = "https://app.link.com/approve/example";
  assert.equal(linkReviewDestination({ route: "payment", reviewUrl }), reviewUrl);
  assert.equal(linkReviewDestination({ route: "bot", reviewUrl }), undefined);
  assert.equal(linkReviewDestination({ route: "payment" }), undefined);
  for (const url of ["http://link.com", "https://app.link.com.example", "https://example@link.com", "https://link.com:8888/", "invalid"]) {
    assert.throws(() => linkReviewDestination({ route: "payment", reviewUrl: url }), /verify the Link/);
  }
});
