# How Botkins places an order

This describes the implementation on this branch. See [provider support](payment-providers.md) for the difference between an available merchant API and a connected buyer account.

## Find a seller across Shopify stores

In a private owner chat with Shopping enabled, `merchant_global_search` searches Shopify's [Global Catalog](https://shopify.dev/docs/agents/catalog/global-catalog) without a store domain, a Shop sign-in or a separate API key. For example, use `{"query":"leather camera bag","country":"US","maxPrice":20000}` for a US search up to $200. Repeat the same filters with the returned `cursor` for another page. Check each offer's currency before comparing prices. The catalog finds sellers through products, not a directory of every store.

Use `merchant_global_product` with the result's `productId` as `id` to compare variants. For a selected offer, call `merchant_discover` with the offer's `domain` as `store` and `protocol: "ucp"`. Pass the resulting `merchant` and the offer's own `productId` and `offerKey` to `merchant_product`. The group ID from global search is not the seller's product ID. Check the exact variant, availability and price again before making a cart. If an offer lacks these fields, search the verified storefront instead. Catalog results do not establish Shop Pay eligibility or authorize spending.

## Pick a checkout route

| Route | Who completes the purchase? | Evidence |
| --- | --- | --- |
| Connected ACP merchant with a final quote and a compatible Stripe handler | Botkins sends the approved Link token directly to the merchant. | A matching merchant order, never the Link authorization alone. |
| Verified checkout in the built-in browser | Botkins can submit the exact order after the owner approves the selected saved card in Wallet or approves a Link spend. | The merchant receipt must match the checkout, currency and amount. |
| Shopify UCP catalog, cart and quote | For eligible stores, a connected Shop account supports direct completion through Shop MCP. Otherwise use the merchant checkout. | A quote is unpaid, even when marked final. |
| Shopify WebMCP in the native browser | The buyer selects a payment method on the page. Wallet reviews the selected method on a supported final step. | A completed checkout with a matching merchant order. |
| Unsupported form or merchant verification | The owner takes control of the original tab. | Read fresh state after handback. Do not submit a second order. |

## Hosted card fields and manual checkout

Some stores put the card fields in one or more frames from a separate payment site. For a Wallet purchase in the built-in browser, check that site in the Wallet sheet before you approve. Botkins checks the visible fields in the checkout tab, the exact HTTPS recipient, the order and the total again before paying. A new recipient needs a new review. Link and standalone fill keep their existing processor rules.

For a USD checkout with a visible order summary, Botkins can read the items even if the store supplies no checkout ID. Each quantity and price must account for the subtotal. Shipping and tax, less any discount, must bring that subtotal to the final amount. If the summary is ambiguous, Botkins stops before review. A changed item or shipping rate needs a new review even when the total stays the same.

For these summaries, Botkins keeps free-form product details and coupon codes out of the Link request. It checks the selected shipping rate against the summary and stops on conflicting totals or recurring billing terms.

For a loading card form, Wallet checks again once before review. If a regular checkout step is missing, `checkout_recovery` gives the bot the same tab and a specific next step. The bot can fix the form and verify the order without opening Screen or retrying a payment. `merchant_continue` also leaves the tab usable.

### After approval

On a phone, **Review in Link** closes the sheet and opens the verified destination in Link or the system browser. Returning to chat without a decision leaves the same request available. Opening the page alone grants no permission to pay.

Wallet records the owner's decision in `review`. Both Wallet and Link report `approval` when the decision is known. For Wallet, `dispatched` means the request reached the browser. It does not mean the browser submitted the order. `failureStage` and `reason` explain where a request stopped. A matching receipt sets `ordered: true`.

Each approval applies to one payment. While a review is open, identical calls return that review. After it ends, a new purchase request opens its own review, even for the same cart or a different payment method. No prior receipt, order lookup or duplicate confirmation is required. `retry: false` applies only to the original handle.

Keep the checkout open. A new request can use the same page after a partial fill or submission. Only the payment tool can use the protected fields. A browser refresh, a new tab and a browser restart are not required. A scheduled order does not block an immediate purchase.

Some stores briefly remove the accessible total while a hosted card field updates. If the visible summary still matches, the built-in browser pauses and checks the order again before continuing. It never repeats a field write or a submission. `total_unreadable` means Botkins could not verify the total. `amount_mismatch` means the amount differed from the approved price. After card entry starts, `pageTotal: null` protects payment data and does not identify the failure.

The built-in browser checks briefly for a delayed confirmation after submission. If the browser submitted the order but the store did not return a receipt, the result is `submitted`. A lost response can leave `submitted: false` and `submissionUnknown: true`. Use `payment_status` with the original handle to check that payment. This does not submit it again.

Bank and merchant verification can still require you. A `manual_step` pauses only the affected tab. Tell the bot when you finish. Before you take control, a new instruction in the same chat or `payment_cancel` with `handoff.id` releases the tab. If you took private control, you can confirm you're finished in the same chat when the bot requests a fresh snapshot. Use the same device or the local app. You don't need to reopen Screen. The browser still checks for private fields, and resuming never approves a payment.

## Shop and store limits

Use the built-in browser without a Shop connection. On a supported Shopify checkout, select a payment method and return control to Botkins. Review the final order and masked card in Wallet. A page that still requires buyer interaction stays with the buyer.

When the distributor has [enabled Shop](shop-client.md), choose **Connect Shop** and sign in on Shop's site. In a private owner chat, `merchant_quote` accepts `shopIntent` for a requested purchase. A direct quote returns `credentialType: shop_pay` and `paymentTool: payment_request`. Pass the handle, currency and amount to that tool. A browser purchase instead uses `browser: native`, the original `tabId` and `merchantUrl`. Never place a second order after a lost response.

For eligible accounts, use **Add store** in Wallet. Select a recent store or enter its Shopify domain. Describe the purchases and set a per-order cap and a weekly, monthly or nonrenewing budget. Approve the terms in Shop. A pending request cannot pay. Weekly periods start Monday at 00:00 UTC. Monthly periods start on the first at 00:00 UTC. Unconfirmed charges count against the allowance across resets. Refunds do not automatically replenish it.

Only explicitly requested purchases in a private owner chat can use `useAllowance: true`. Shop evaluates the purpose. Botkins checks the store, currency, card, individual maximum and budget. This does not start an unattended reorder routine. Stop using a permission on this computer in Wallet. Remove it in Shop to revoke it at the provider.

## Verify a Shop order

Shop order status is available on demand. After an uncertain Shop Pay submission, Shop also checks at 10 and 30 minutes. A receipt must match the checkout ID, amount and currency, with a completed status and merchant order ID. Cancellation and refund updates depend on what the merchant returns.

For release verification, run `node --test desktop/test/shop*.test.mjs desktop/test/{merchant-tools,link-shopping}.test.mjs integrations/shop-exchange/*.test.mjs` from the repository root. The local exchange, merchant and browser fixtures use synthetic orders. For a separately authorized live check, record the approved total, verify exactly one merchant order against Wallet, then compare the merchant and Wallet states after any separately authorized cancellation or refund. Never use a second payment as a status check.

## Contact and shipping

Save contact details and one or more delivery addresses in Wallet on the computer that will place the order. A paired owner device can manage the same profile on that host. `payment_profile` with `action: check` returns availability, revision and address choices. Choose the intended ID or use the default. If there is no suitable address, edit Wallet before continuing.

For a requested browser purchase, use `action: fill` with the current revision, native tab ID, exact HTTPS origin and `fields` set to `contact`, `shipping` or `both`. This fills empty fields only. Recheck delivery and total after filling. For a connected ACP merchant, pass `addressId` and `profileRevision` on the initial `merchant_quote`. A changed address needs a new quote. Neither action pays.

## One-order plans

Only an interactive private owner chat can propose a plan. Supply `intent: purchase`, `credentialType: wallet`, a verified native checkout and `plan` on `payment_request`. The owner reviews the exact merchant, contents, total, delivery, timing or named agent, and card. Choosing **Approve for later** saves one order. **Cancel plan** withdraws it before execution. A chat reply does not grant authority.

`maxAmount` is an integer in merchant minor units and must equal the reviewed total. `executeAt` and `expiresAt` are ISO timestamps with an explicit time zone. A scheduled plan starts within 30 days and normally expires 15 minutes after its scheduled time. The computer must be running and the original checkout must still be available. Changes to the order or card require another review. This is not a standing budget or a recurring charge.

To delegate one order, specify the enrolled agent's `principalId`. With no start time the default window is 12 hours. On the existing authenticated external transport, `POST /v1/purchases/plans` with `{}` lists that caller's plans. `POST /v1/purchases/execute` accepts only `{ "id": "<plan UUID>" }`. An agent cannot supply a new merchant, price, account or address. The host consumes the plan before attempting execution. A failed attempt does not create a new permission.

## What happens after submission

For saved Wallet cards and Stripe Link, the host retains the result for 30 days. It does not schedule receipt checks or send reminders. A restart does not change a recorded refusal into an unknown submission. An unknown result stays unknown unless a matching receipt arrives. The status record contains no cart, checkout tab or payment credentials.

See `desktop/test/link-shopping.test.mjs`, `payment-followup.test.mjs`, `merchant-tools.test.mjs`, `checkout-handoff.test.mjs` and `profile-fill.test.mjs` for isolated checkout and recovery scenarios. These tests do not establish merchant acceptance or consumer protection coverage.
