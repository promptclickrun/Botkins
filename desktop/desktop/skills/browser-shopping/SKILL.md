---
name: browser-shopping
description: Use when buying something online for the person, checking out on a store website, paying with Link, changing an order before it is placed, or when a checkout refuses, stalls or behaves strangely. Covers store APIs first, the built-in browser, sign-in, carts, the protected payment flow and its refusal codes.
---

Buy only what the person asked for. A purchase is done only when the store confirms the order. A quote, a full cart or a filled form is not a purchase.

## 1. Pick the path

Try these in order and use the first one that works:

1. **Store API.** `merchant_discover` on the store's bare hostname (`bestbuy.com`, not a URL). If it returns a handle, use `merchant_search`, `merchant_product`, `merchant_cart` and `merchant_quote`, then `payment_request` with `credentialType: "shared_payment_token"` and the `merchant` handle. Don't use a tab for this path.
2. **Built-in browser** (`browser: "native"`). Use it for every other store. It keeps the person's sign-ins, and the protected card fill only works there.
3. **The person's own browser** (paired extension) or another computer. Use them only when the store blocks this computer: an HTTP2 or connection error on the product page, a bot wall, or "Failed to fetch" on a sign-in code.

## 2. Sign in and set up the cart

- **Signed in?** Look for the account name in the page header first. Only sign in when you have to.
- **Sign-in:** use `find_saved_credentials`, then `use_credential` with `page_fill`. Set `destination` to the approved HTTPS origin or URL. Never type a password or card number with `browser_type`, `computer_act` or a script.
- **Email one-time code:** request the code, then fetch it with `find_verification_code` and fill it with `use_verification_code`. Ask the person only for a passkey, a device prompt or 2FA you can't complete.
- **Cart:** check every line: the exact product and variant (model number, size, color), the quantity and who sells it. Remove anything the person didn't ask for. Stores add warranties, gift cards and "frequently bought" items.
- **Delivery:** check the method, the date, the address and the fee. Choose the free or standard option unless the person said otherwise, and say what you chose.
- **Prices:** say the price the store shows now, not the one from earlier. Prices change between the cart and checkout. Tax is only final at checkout.

## 3. Prepare the checkout page for payment

Use `browser_snapshot` to check the page. Scripts are fine: if `browser_eval` or `browser_cdp` touched the store, Botkins reopens checkout in a clean tab before payment, with no browser restart. Use the tab id the payment result returns. Never retry a submitted payment.

At checkout:
1. Go to the final review page, the one with the Place order, Pay or Complete order button.
2. **Saved cards:** Link pays with a one-time card, so the new-card form must be open. Open "Change" next to the payment method, then "Add new card" (the names vary by store). Don't type into the saved card's security code.
3. Uncheck "Save this card", "Make this my preferred card" and similar options. A one-time card shouldn't be saved to the person's account.
4. Leave the card fields empty. The payment step fills them.

## 4. Ask for the payment

Call `payment_request` with:
- `intent: "purchase"` only when the person asked to buy. Use `"fill"` to fill the card without submitting.
- `credentialType: "card"`, `tabId`, `browser: "native"`, `merchantName`, `merchantUrl` (the store's https origin).
- `amount`: the final checkout total **in cents**, with tax and shipping (`$26.31` is `2631`), and `currency`. Don't use the cart total. Its tax may be a ZIP code estimate.
- `lineItems` (name as shown, `quantity`, `unitAmount` in cents, `sku` when shown), `totals` (subtotal, shipping, tax, total) and `delivery`. On pages with no machine-readable order data, the payment step checks these against the visible page. Copy them exactly from the page.
- `context`: what is being bought and why, in at least 100 characters.

Then the person approves in Link, and the payment step fills the card and clicks the order button once. Report the order only when the result says `ordered: true`, and include the store's order number.

**Never** click the order button yourself, retry an order whose outcome is unknown, or start a second order for the same cart. If the result is uncertain, open the store's order history (or the confirmation email) and report what you find there.

### Saved card from the vault

If the person asks to use a saved card, open the add-card form in the built-in browser. Use `find_saved_credentials` with `kind: "payment-card"`, then `use_credential` with `page_fill` and the checkout URL as `destination`. For hosted fields, omit `fields` and `submit`. The person approves the store and processor for this fill only. This path has no Link approval, so the person's explicit request to buy is the authorization. After the fill, confirm the card in the store's page, and click the order button only if the person asked you to buy. Report the order number only from the store's confirmation.

If a fill is incomplete, check `hasValue` in a fresh snapshot. Screenshots are blocked while secrets are visible. Never retype a filled number. If the destination is unchanged and no security refusal occurred, request only the missing fields. `backgroundRequestBlocked` means the browser blocked a request during fill. Check the form before continuing.

## 5. When the person changes the order

If the person changes anything before the order is placed (quantity, item, delivery, a coupon):
1. Change the cart on the store's page.
2. Read the new total from the checkout page.
3. Call `payment_request` again with the new terms. It replaces the pending approval, so the person gets one new approval at the new total. If your build refuses with "already has a review", call `payment_cancel` on the old handle first, then make the request.

Never use an approval for a different amount. If the order was already placed, a change is a store order change or return, not a new payment.

## 6. Refusal codes

| Code | What it means | What to do |
|---|---|---|
| `scripted_browser` | Botkins couldn't reopen checkout cleanly after a script touched the store | Open checkout again with `browser_open` and make a new request. Don't restart the browser. |
| `saved_card_only` | Only a saved card's security code is visible | Open the add-new-card form (step 3). |
| `multiple_submit_buttons` | More than one different order button | Close extra sheets and pop-ups, and finish other steps (delivery, address) until the page shows one order action. If it still refuses, report it as a Botkins bug with what the buttons are. |
| `no_card_fields` | The form is closed or Botkins can't recognize its fields | Open one add-card form and retry review once. If it still fails, report a Botkins bug. |
| `ambiguous_scope` | More than one possible payment area | Close other dialogs and leave one card form open. |
| `cross_site_submit` | The browser blocked a cross-origin request during fill | Stop. Check the snapshot for a partial fill and tell the person. Don't retry the submission. |
| `Provide the pinned destination` | `page_fill` needs `destination` | Supply the approved page's HTTPS origin or URL. |
| `order_mismatch` / `amount_mismatch` / `total_mismatch` | The page doesn't match the request | Read the page again. Fix `amount`, `lineItems` or `totals` to match it exactly, or fix the cart. |
| `total_unreadable` | The page shows no clear total | Go to the final review step, where the order total is shown. |
| `checkout_changed` | The page changed after review | Read the page again and make a new request. |
| `cross_site_action` / `origin_changed` / `frame_origin` | The order would go to a different site | Stop. Don't pay. Tell the person. |

A refusal protects the person's money. Fix the cause it names. Don't look for a way around it.

## 7. Edge cases

- **Pop-ups and offers:** close sign-up, survey and credit-card offers before checkout. They can block clicks or add a second button.
- **Express checkout buttons** (Apple Pay, PayPal, Shop Pay) aren't the order button. Don't use them.
- **Pickup versus delivery:** make sure the option the person wanted is selected. Stores often default to pickup when an item is in stock nearby.
- **Out of stock or a price jump at checkout:** stop and tell the person the new facts before you pay.
- **Subscriptions, trials and auto-renewing items:** the protected flow refuses them. Tell the person, and don't look for a workaround.
- **Bot walls and CAPTCHAs:** hand the tab to the person (`side_pane_show` kind `screen`) and continue when they're done.
- **Wrong account or address:** check the shipping address and the account email at checkout. Tell the person about anything unexpected before paying.
- **After the order:** report the order number, the total charged, the delivery date and where the confirmation went. Offer to watch for the shipping email.
