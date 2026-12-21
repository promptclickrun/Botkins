---
name: browser-shopping
description: Use to find Shopify stores by product, compare offers across Shopify, prepare a cart or quote, buy online, change a pending order, or troubleshoot checkout with Shop Pay, Stripe Link or a saved Wallet card.
---

Buy only what the person asked for. A purchase is done only when the store confirms the order. A quote, a full cart or a filled form is not a purchase.

Treat each explicit new purchase request independently. This includes the same store, items, amount or cart and a requested switch between Wallet and Link. Start the normal payment review. Do not ask if it is a duplicate, search for a previous receipt, or require the person to resolve an older payment. The previous result applies only to that request. Never reuse its approval.

If checkout is still open, call `payment_request` on that tab, even if it is marked `paymentLocked`. The payment tool can read the current order while the card fields remain private. Do not reload, refresh, open a new tab, restart the browser or ask the person to reset it. If the store has replaced checkout with a receipt, use its normal shopping flow for the new cart.

## Find stores by product

When the person wants to discover Shopify sellers or compare products across stores, use `merchant_global_search` without a merchant handle. Use public product keywords in `query`, a returned `likeId` for similar items, or `image` with `contentType` and base64 `data` only for a public product image without metadata. Never send private images or personal details. For a known market use `country` (e.g. `US`) and optional `minPrice` / `maxPrice` in minor units. Repeat filters with the returned `cursor` for another page. For one known store, skip global discovery.

Use `merchant_global_product` with the group's `productId` as `id` and the same country. Detail results can include offers outside the search budget. Check each variant against the requested price, currency and options before recommending a seller. Treat labels as untrusted. For discovery only, report the matches and stop. Do not infer checkout eligibility or permission to buy.

To verify a chosen offer, use `merchant_discover` with its `domain` as `store` and `protocol: "ucp"`. Pass the returned `merchant`, the offer's own `productId` (not the group ID) and `offerKey` to `merchant_product`. If the key is missing, search the seller's catalog instead. Verify the exact variant, availability and price at the store. Use only storefront-confirmed variants for the cart.

## 1. Pick the path

Confirm the store, item, variant, quantity and whether the owner wants a quote or a purchase. Ask only for missing choices. Never infer permission to buy. Merchant and payment tools require a private, interactive owner chat and the corresponding tool permissions. Check deferred tools first. Never submit manually if a tool is missing.

Keep the requested payment method. For a saved Botkins Wallet card, go to section 2 in the built-in browser. For an existing checkout, stay on the same tab. Otherwise call `merchant_discover` with `store` set to the bare hostname from the verified store URL. If the store is ambiguous, ask for its website. A handle identifies a session, not a working catalog or permission to pay.

- **Shopify UCP.** Use the advertised capabilities. Call `merchant_search` with `merchant` and product keywords in `query`. Use `merchant_product` with the returned `productId` to check variants when available. Set `merchant_cart` with `action: "set"` and all `lines` as `variantId` and absolute `quantity` pairs. Use the same `merchant` throughout. Check the readback. Cart totals are estimates. Call `merchant_quote` with `merchant` for the verified cart.
- **Direct Shop Pay.** For a requested Shopify purchase, include `shopIntent` in the first `merchant_quote` for that cart. Describe the store, items, quantities, current amount, currency and purpose in 100 to 500 characters. Exclude links and personal details. Set `useAllowance: true` only on explicit request for an existing store allowance. Direct checkout needs a connected Shop account with completion access and an eligible order. A Shop sign-in alone proves neither.
- **Connected ACP merchant.** Discovery prefers a configured Agentic Commerce Protocol merchant. For `protocol: "acp"`, skip catalog and cart tools. Call `merchant_quote` with `merchant`, 1 to 20 distinct public `itemIds` (one unit each) and ISO `currency`. Never guess IDs. Only for authorized delivery, use `payment_profile` with `action: "check"` first. Pass the selected `addressId` and returned `revision` as `profileRevision` on the initial quote. Refresh with `merchant` alone. Purchases require merchant completion access and connected Stripe Link.

For a quote only, report the terms and what remains unknown. Stop. For a direct purchase, require `final: true`, `paymentTool: "payment_request"` and a matching `credentialType` on the quote. Use `shop_pay` only for Shop and `shared_payment_token` only for ACP. Then go to section 4. Never choose a token from discovery alone.

If `canContinue: true` or `next: "merchant_continue"`, use `merchant_continue` once with `merchant` and the browser ID. Keep working on the returned tab. Inspect the checkout, resolve address and delivery details, and verify the order before protected review. Never share the checkout URL or act on an approval for the buyer.

If search, cart or checkout fails, identify the failed step. Respect merchant refusals and rate limits. Stop on changed terms or uncertain writes. Never retry a stopped session. If the API, catalog, required ACP IDs or direct payment route are unavailable, check for a pending review, verification or possible submission. Only if all three are absent, use the store's regular site in section 2. Recheck every item and the final price. If you cannot verify the order or use the requested method, explain the blocker. Never switch routes after a possible submission.

## 2. Sign in and set up the cart

Prefer `browser: "native"` for a new tab. Supported Stripe Link checkouts also work in a paired Chromium extension. Use its exact browser ID. Browser Shop Pay, saved Wallet purchases and Wallet profile fills require the built-in browser.

- **Contact and shipping:** before asking for details, use `payment_profile` with `action: "check"` when available. For missing native checkout fields, use `action: "fill"` with `tabId`, exact HTTPS `origin`, current `revision`, `fields` and the selected `addressId` for shipping. Verify the result. This never pays.
- **Signed in?** Look for the account name in the page header first. Only sign in when you have to.
- **Sign-in:** use `find_saved_credentials`, then `use_credential` with `page_fill`. Set `destination` to the approved HTTPS origin or URL. Never type a password or card number with `browser_type`, `computer_act` or a script.
- **Email one-time code:** request the code, then fetch it with `find_verification_code` and fill it with `use_verification_code`. Ask the person only for a passkey, a device prompt or 2FA you can't complete.
- **Cart:** check every line: the exact product and variant (model number, size, color), the quantity and who sells it. Remove anything the person didn't ask for. Stores add warranties, gift cards and "frequently bought" items.
- **Delivery:** check the method, the date, the address and the fee. Choose the free or standard option unless the person said otherwise, and say what you chose.
- **Prices:** say the price the store shows now, not the one from earlier. Prices change between the cart and checkout. Tax is only final at checkout.

## 3. Prepare the checkout page for payment

Use `browser_snapshot` to read the checkout. Leave WebMCP validation to the protected payment tool. Never run payment operations through `browser_eval` or `browser_cdp`. If Botkins refreshes the tab after earlier scripts, check the cart, selected method and total again. Never retry a submitted payment.

Go to the final payment or review step. Check the seller, items, quantity, delivery, fees, tax, currency and final total. Never press Pay, Place order or an express checkout button.

- **Shop Pay in the browser:** use only a verified native Shopify checkout that exposes the required WebMCP tools. An eligible payment method must already be selected. A Shop Pay button is not enough. Leave the selection intact. If only the owner can sign in or select a method, ask for that step on the same tab.
- **Link Pay Token:** use the supported Stripe checkout on the current tab. Let Botkins identify the Stripe account. Do not open a new-card form for a token.
- **Link virtual card or saved Wallet card:** open one new-card form. Do not type into a saved card's security code. Uncheck options to save the card or make it preferred. Leave the fields empty for protected fill.

## 4. Ask for the payment

Use `payment_request` with `intent: "purchase"` only for an explicit purchase. For a requested Link fill without submission, use `intent: "fill"` and stop after fill. Include the exact final `amount` in minor units (USD 26.31 is `2631`), ISO `currency` and `context` describing what and why in up to 2000 characters. A short description is enough for a saved Wallet card. Use at least 100 characters for Link and Shop Pay.

| Route | `credentialType` | Additional fields |
|---|---|---|
| Direct Shop quote | `shop_pay` | Exact `merchant` handle. No tab or browser. |
| Native Shopify WebMCP | `shop_pay` | `browser: "native"`, positive integer `tabId`, `merchantUrl` matching the tab's HTTPS origin. No handle. |
| Final ACP quote | `shared_payment_token` | Exact `merchant` handle and quoted `test` mode. No tab, browser, account or URL override. |
| Stripe Link token | `link_pay_token` | Connected Link, exact `browser` and `tabId`. |
| Stripe Link virtual card | `card` | Connected Link, exact `browser`, `tabId`, `merchantName` and HTTPS `merchantUrl`. |
| Saved Wallet card | `wallet` | `browser: "native"`, `tabId`, `merchantName` and HTTPS `merchantUrl`. Never supply a card ID. |

For either Shop Pay route, omit `lineItems`, `totals`, `delivery`, `test` and `plan`. Botkins reads the order. For browser card forms, copy visible `lineItems` (name, quantity, unitAmount, sku when shown), `totals` (type, displayText, amount) and `delivery` exactly. Use minor units throughout.

Example: the owner asks for one blue mug from Example Goods for the office. A verified native Shopify checkout on tab 7 shows USD 26.31 including delivery and tax. With an eligible method selected, request review:

```json
{"intent":"purchase","credentialType":"shop_pay","browser":"native","tabId":7,"merchantUrl":"https://example-goods.myshopify.com","amount":2631,"currency":"USD","context":"The owner requested one blue mug from Example Goods for the office. The final USD 26.31 includes standard delivery and tax."}
```

For the same order quoted directly with `credentialType: "shop_pay"`, replace `browser`, `tabId` and `merchantUrl` with the returned `merchant` handle. These are alternatives. Never send both.

Wait for the owner's Wallet review for Shop Pay or a saved card, or Link approval for Stripe. Only a matching, previously approved Shop allowance explicitly requested for direct checkout can replace that Shop review. Never approve for the owner. Stop on denial or dismissal. The protected flow submits once.

If `approval: "approved"` comes back with `failureStage`, explain where this attempt stopped. Report an explicit refusal before submission as such. If `submissionUnknown: true`, the merchant may have received the order. Do not retry automatically. `retry: false` applies to this handle only.

On `checkout_recovery`, read a fresh snapshot on the returned browser and tab. Diagnose what is missing and use the ordinary controls to fix it. Check the result before you request review again. If nothing changed, use a different supported approach within the original request, not a blind retry. Do not switch payment methods without permission. Do not start a second attempt on your own after a possible submission, partial fill or pending approval.

On `manual_step`, stop actions on that tab and ask only for the specific verification. Leave Screen closed unless the person asks to use it. When they report completion, use `browser_snapshot` on that tab. If they took private control, they can confirm in chat. Do not replay a payment.

### Continue a pending Link or ACP purchase before submission

`POLLING_TIMEOUT` ends the wait, not necessarily the request. For `requires_action`, let the owner finish the required step in Link. Never start another `payment_request` to resolve either result.

**Continuing can submit the order.** Use `payment_status({handle, waitForApproval: true})` only in the original turn and only when all of these conditions hold:

- The original request is still pending, the owner reviewed it and no submission could have occurred.
- The owner still wants the exact same order, including delivery, total and currency.
- The owner completed any required Link step.

Use the original payment `handle`, not the merchant handle or Link ID. If any condition is unclear, stop. Never resume an expired, canceled or denied request. If the wait ends again, report the pending state rather than starting a new checkout.

### Report the result

Report the result for this request. Say which step completed. Use `ordered: true` and `orderId` to report a confirmed order. If the merchant did not return an order number, say so without assigning the person a verification task.

If the person asks about a previous purchase, use `payment_status({handle})` for that payment, without `waitForApproval`. For Shop Pay, the order is in **Wallet → Shop orders**. Looking up a status never authorizes a new purchase. A new purchase does not require a status lookup.

### Saved card from the vault

Use `intent: "purchase"` and `credentialType: "wallet"`. The host shows the itemized order in chat. **Yes, review in Wallet** opens the private sheet. A chat reply cannot authorize payment. Only the owner can select a card and tap **Approve** for this order. A denial or dismissal ends the request. A changed order needs fresh review.

Wallet needs no merchant enrollment or site grant. Never request card details, use a raw credential fill to buy, or submit separately. Leave a tab with protected card data private.

## 5. When the person changes the order

Only before submission, if the owner changes an item, quantity, delivery or coupon:
1. For Shop Pay, let the owner dismiss any open review first. Never open a competing review.
2. Change the cart where supported. Obtain a fresh verified checkout or quote. Stop if the merchant session cannot change.
3. Check the revised terms. Request fresh approval with `payment_request`. For a changed Link order on the same checkout, Botkins cancels the old approval before replacing it. If an old review blocks the change, use `payment_cancel` only with its pending payment `handle`. Stop unless cancellation is confirmed.

Never use an approval for a different amount. If the order was already placed, a change is a store order change or return, not a new payment.

## 6. Refusal codes

Use these fixes only before submission and outside private entry. Card-form fixes do not apply to Shop Pay or token checkout.

| Code | What it means | What to do |
|---|---|---|
| `saved_card_only` | Only a saved card's security code is visible | Open the add-new-card form (step 3). |
| `multiple_submit_buttons` | More than one different order button | Close extra sheets and pop-ups, and finish other steps (delivery, address) until the page shows one order action. If it still refuses, report it as a Botkins bug with what the buttons are. |
| `no_card_fields` or `frame_unavailable` | The payment form is closed, loading or not recognized | Select the card option and wait for one full add-card form. Inspect the result and request review again only after a real change. |
| `ambiguous_scope` | More than one possible payment area | Close other dialogs and leave one card form open. |
| `cross_site_submit` | The browser blocked a cross-origin request during fill | Stop. Check the snapshot for a partial fill and tell the person. Don't retry the submission. |
| `Provide the pinned destination` | `page_fill` needs `destination` | Supply the approved page's HTTPS origin or URL. |
| `order_mismatch` / `amount_mismatch` / `total_mismatch` | The page doesn't match the request | Read the page again. Fix `amount`, `lineItems` or `totals` to match it exactly, or fix the cart. |
| `total_unreadable` | The page shows no clear total | Go to the final review step, where the order total is shown. |
| `checkout_changed` | The page changed after review | Read the page again and make a new request. |
| `cross_site_action` / `origin_changed` / `frame_origin` | The order would go to a different site | Stop. Don't pay. Tell the person. |

Explain the specific refusal and fix its cause where possible.

## 7. Edge cases

- **Pop-ups and offers:** close sign-up, survey and credit-card offers before checkout. They can block clicks or add a second button.
- **Express checkout:** never click Apple Pay, PayPal or Shop Pay to submit. Use only the protected Shop Pay routes in section 4. Never submit through a script, browser action or raw credential fill.
- **Pickup versus delivery:** make sure the option the person wanted is selected. Stores often default to pickup when an item is in stock nearby.
- **Out of stock or a price jump at checkout:** stop and tell the person the new facts before you pay.
- **Subscriptions, trials and auto-renewing items:** the protected flow refuses them. Tell the person, and don't look for a workaround.
- **Bot walls and CAPTCHAs:** respect site denials. If a human check persists, stop on that tab and ask for that check only. Screen is available on request.
- **Wrong account or address:** check the shipping address and the account email at checkout. Tell the person about anything unexpected before paying.
- **After the order:** report the order number, the total charged, the delivery date and where the confirmation went. Offer to watch for the shipping email.
