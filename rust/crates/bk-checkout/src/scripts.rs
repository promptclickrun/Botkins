//! The scripts that run inside a checkout page.
//!
//! Each is the JavaScript host's own text, byte for byte (`Function.prototype.toString` of the function in
//! `desktop/desktop/browser/`), kept in `scripts/`. They have no closure over anything: every value they need
//! is a separate argument of the call, never written into their source. A test hashes them against the
//! JavaScript modules.

use std::sync::LazyLock;

/// `secureFillIsolatedFn` of `secure-fill-dom.mjs`: inspects, binds, fills and submits a form in the isolated world.
pub const SECURE_FILL: &str = include_str!("../scripts/secure_fill.js");
/// `secretStatusIsolatedFn` of `secure-fill-dom.mjs`.
pub const SECRET_STATUS: &str = include_str!("../scripts/secret_status.js");
/// `isSecretElementIsolatedFn` of `secure-fill-dom.mjs`.
pub const IS_SECRET_ELEMENT: &str = include_str!("../scripts/is_secret_element.js");
/// `orderProof` of `order-proof.mjs`: reads the order on the page and compares it with the one approved.
pub const ORDER_PROOF: &str = include_str!("../scripts/order_proof.js");
/// `nativeOrderSummary` of `native-order-summary.mjs`: reads a checkout's own summary.
pub const NATIVE_ORDER_SUMMARY: &str = include_str!("../scripts/native_order_summary.js");
/// `prepareDocumentLink` of `link-webmcp.mjs`: finds the two Link tools of the page's document.
pub const LINK_WEBMCP: &str = include_str!("../scripts/link_webmcp.js");
/// `mirrored` of `native-payments.mjs`.
pub const MIRRORED: &str = include_str!("../scripts/mirrored.js");
/// `submitGroup` of `native-payments.mjs`.
pub const SUBMIT_GROUP: &str = include_str!("../scripts/submit_group.js");
/// `orderAction` of `native-payments.mjs`.
pub const ORDER_ACTION: &str = include_str!("../scripts/order_action.js");
/// `checkoutDocument` of `native-payments.mjs`: inspects a frame and fills or submits it.
pub const CHECKOUT_DOCUMENT: &str = include_str!("../scripts/checkout_document.js");
/// `linkMerchant` of `native-payments.mjs`: the two fixed Link operations of a merchant's WebMCP.
pub const LINK_MERCHANT: &str = include_str!("../scripts/link_merchant.js");
/// `fillDocument` of `profile-fill.mjs`: fills the contact and address fields.
pub const FILL_DOCUMENT: &str = include_str!("../scripts/fill_document.js");
/// `runDocumentShopCheckout` of `shop-webmcp.mjs`: one Shop checkout operation in the top document.
pub const SHOP_DOCUMENT: &str = include_str!("../scripts/shop_document.js");

/// `protectedMerchant`: the Link operations of the merchant, with the finder of its two tools.
pub static PROTECTED_MERCHANT: LazyLock<String> =
    LazyLock::new(|| format!("function(href, origin) {{ return ({LINK_MERCHANT}).call(this, href, origin, {LINK_WEBMCP}); }}"));

/// `nativeProof`: the order proof, with what it needs of a native checkout.
pub static NATIVE_PROOF: LazyLock<String> = LazyLock::new(|| {
    format!(
        "function(options, target) {{ return ({ORDER_PROOF})(options, target, {MIRRORED}, {ORDER_ACTION}, {SUBMIT_GROUP},\n  options.nativeCard ? {NATIVE_ORDER_SUMMARY} : null); }}"
    )
});

/// `protectedDocument`: the inspection of one frame, with the order proof.
pub static PROTECTED_DOCUMENT: LazyLock<String> =
    LazyLock::new(|| format!("function(options) {{ return ({CHECKOUT_DOCUMENT})(options, {}, {MIRRORED}, {ORDER_ACTION}, {SUBMIT_GROUP}); }}", *NATIVE_PROOF));

/// The isolated world the checkout reads and fills a page in, apart from the page's own scripts.
pub const PROTECTED_WORLD: &str = "Botkins protected checkout";

/// The small scripts that only return what the page holds, as the JavaScript passes them.
pub const RETURN_DOCUMENT: &str = "function() { return document; }";
