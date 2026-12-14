import test from "node:test";
import assert from "node:assert/strict";
import { isLinkReview, linkReviewDestination } from "../../desktop/src/shared/paymentReview";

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
