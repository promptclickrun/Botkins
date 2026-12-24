// Writes the scripts that run inside a page, exactly as the JavaScript host sends them (`fn.toString()`), to scripts/*.js,
// and what they hash to to tests/golden/scripts.json. The Rust test compares both with the module's own text.
//
//   /opt/homebrew/opt/node@24/bin/node rust/crates/bk-checkout/tests/scripts.mjs
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { internals } from "./internals.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const browser = (name) => import(join(root, "desktop/desktop/browser", name));
const fillDom = await browser("secure-fill-dom.mjs");
const link = await browser("link-webmcp.mjs");
const proof = await browser("order-proof.mjs");
const summary = await browser("native-order-summary.mjs");
const pay = await internals(root, "native-payments.mjs", ["mirrored", "submitGroup", "orderAction", "checkoutDocument", "linkMerchant", "protectedMerchant", "nativeProof", "protectedDocument"]);
const profile = await internals(root, "profile-fill.mjs", ["fillDocument"]);
const shop = await internals(root, "shop-webmcp.mjs", ["runDocumentShopCheckout"]);

const scripts = {
  secure_fill: fillDom.secureFillIsolatedFn.toString(),
  secret_status: fillDom.secretStatusIsolatedFn.toString(),
  is_secret_element: fillDom.isSecretElementIsolatedFn.toString(),
  order_proof: proof.orderProof.toString(),
  native_order_summary: summary.nativeOrderSummary.toString(),
  link_webmcp: link.prepareDocumentLink.toString(),
  mirrored: pay.mirrored.toString(),
  submit_group: pay.submitGroup.toString(),
  order_action: pay.orderAction.toString(),
  checkout_document: pay.checkoutDocument.toString(),
  link_merchant: pay.linkMerchant.toString(),
  fill_document: profile.fillDocument.toString(),
  shop_document: shop.runDocumentShopCheckout.toString(),
};
const composites = { protected_merchant: pay.protectedMerchant, native_proof: pay.nativeProof, protected_document: pay.protectedDocument };

mkdirSync(join(here, "../scripts"), { recursive: true });
mkdirSync(join(here, "golden"), { recursive: true });
const hash = (text) => createHash("sha256").update(text).digest("hex");
const out = { scripts: {}, composites: {} };
for (const [name, text] of Object.entries(scripts)) {
  writeFileSync(join(here, "../scripts", `${name}.js`), text);
  out.scripts[name] = hash(text);
}
for (const [name, text] of Object.entries(composites)) out.composites[name] = { hash: hash(text), length: text.length };
writeFileSync(join(here, "golden/scripts.json"), JSON.stringify(out));
console.log(JSON.stringify(out, null, 1));
