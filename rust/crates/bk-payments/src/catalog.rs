//! What a storefront's catalog says, cut down to public fields and opaque handles
//! (`catalog`, `globalCatalog` and the checks around them in `merchant-tools.mjs`).
//!
//! Nothing of a checkout, an error string, a browser reply, HTML or a link is passed on.

use std::{collections::HashMap, sync::LazyLock};

use base64::Engine;
use bk_base::{Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use regex::Regex;

use crate::{
    storefront::{CHANGED, check, sure},
    util::{safe_int, strict_eq},
};

/// How long a merchant handle and an offer key last.
pub const TTL: i64 = 30 * 60_000;
const SPACE: &str = r"\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?i)[<>@\p{{C}}]|://|www\.|(?-u:\b)(?:key|token)=|(?:[0-9][{SPACE}().+-]*){{9}}")).expect("a fixed pattern"));
pub static PRODUCT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gid://shopify/Product/[1-9][0-9]{0,19}$").expect("a fixed pattern"));
pub static VARIANT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$").expect("a fixed pattern"));
static UPID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^gid://shopify/p/[a-zA-Z0-9_-]{1,128}$").expect("a fixed pattern"));
static QUERY_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\?key=[0-9A-Za-z_%+=/-]{1,1024}$").expect("a fixed pattern"));
static CURSOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9A-Za-z_+/=-]{1,4096}$").expect("a fixed pattern"));
static COUNTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z]{2}$").expect("a fixed pattern"));
static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z]{3}$").expect("a fixed pattern"));
static DOMAIN: LazyLock<Regex> = LazyLock::new(|| crate::storefront::DOMAIN.clone());

const IMAGE_TYPES: [(&str, &str); 3] = [("image/jpeg", "ffd8ff"), ("image/png", "89504e470d0a1a0a"), ("image/webp", "52494646")];

/// A word of a catalog a person may read: short, no link, address, number or markup.
pub fn label(value: Option<&Value>) -> String {
    match value.and_then(Value::as_str) {
        Some(text) if js::len(text) <= 160 && !LABEL.is_match(text) => js::trim(text).to_owned(),
        _ => String::new(),
    }
}

pub fn amount(value: Option<&Value>) -> bool {
    value.and_then(safe_int).is_some_and(|number| number >= 0)
}

pub fn currency(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|code| CODE.is_match(code))
}

/// `{ name, label }` of a selected option.
pub fn pair(option: &Value) -> Value {
    json!({"name": label(option.get("name")), "label": label(option.get("label"))})
}

/// A list a storefront gives, or empty when it gives none.
fn rows(value: Option<&Value>) -> Result<&[Value]> {
    match value {
        None | Some(Value::Null) => Ok(&[]),
        Some(Value::Array(rows)) => Ok(rows),
        Some(_) => Err(crate::storefront::stop(crate::storefront::BAD)),
    }
}

/// The options of a product, each with its values.
pub fn options_of(source: &Value) -> Result<Value> {
    let mut options = Vec::new();
    for option in rows(source.get("options"))?.iter().take(8) {
        let mut values = Vec::new();
        for value in option.get("values").and_then(Value::as_array).ok_or_else(|| crate::storefront::stop(crate::storefront::BAD))?.iter().take(80) {
            let available = match value.get("available") {
                Some(Value::Bool(yes)) => Value::Bool(*yes),
                _ => Value::Null,
            };
            values.push(json!({"label": label(value.get("label")), "available": available}));
        }
        options.push(json!({"name": label(option.get("name")), "values": values}));
    }
    Ok(Value::Array(options))
}

/// One variant of a product as it was read.
#[derive(Clone, Debug, PartialEq)]
pub struct Variant {
    pub id: String,
    pub price: i64,
    pub currency: String,
    pub available: bool,
}

/// What a session has read of the catalog.
#[derive(Clone, Debug, Default)]
pub struct Read {
    pub products: HashMap<String, Value>,
    pub variants: HashMap<String, Variant>,
}

/// A storefront product, remembered by the session and given to the bot.
pub fn product(read: &mut Read, source: &Value) -> Result<Value> {
    sure(source.text("id").is_some_and(|id| PRODUCT.is_match(id)))?;
    let options = options_of(source)?;
    let mut variants = Vec::new();
    for variant in rows(source.get("variants"))?.iter().take(80) {
        let id = variant.text("id");
        sure(id.is_some_and(|id| VARIANT.is_match(id)) && amount(variant.at("price").get("amount")) && currency(variant.at("price").get("currency")))?;
        let mut shown = Vec::new();
        for option in rows(variant.get("options"))?.iter().take(8) {
            shown.push(pair(option));
        }
        let price = variant.at("price").get("amount").and_then(safe_int).unwrap_or_default();
        let money = variant.at("price").text("currency").unwrap_or_default();
        let available = variant.at("availability").get("available") == Some(&Value::Bool(true));
        let id = id.unwrap_or_default().to_owned();
        read.variants.insert(id.clone(), Variant { id: id.clone(), price, currency: money.to_owned(), available });
        variants
            .push(json!({"variantId": id, "title": label(variant.get("title")), "options": shown, "price": price, "currency": money, "available": available}));
    }
    read.products.insert(source.text("id").unwrap_or_default().to_owned(), options.clone());
    Ok(json!({"productId": source.at("id").clone(), "title": label(source.get("title")), "options": options, "variants": variants}))
}

/// The selection the bot made of a product's options: each name and label is one the product has.
pub fn selection_fits(options: &Value, selected: &Value) -> bool {
    selected.as_array().is_some_and(|chosen| {
        chosen.len() <= 8
            && chosen.iter().all(|pick| {
                json::truthy(pick.at("name"))
                    && json::truthy(pick.at("label"))
                    && options.as_array().is_some_and(|options| {
                        options.iter().any(|option| {
                            strict_eq(option.at("name"), pick.at("name"))
                                && option.list("values").iter().any(|value| strict_eq(value.at("label"), pick.at("label")))
                        })
                    })
            })
    })
}

fn is_true(value: Option<&Value>) -> bool {
    value.is_some_and(json::truthy)
}

/// A Shopify catalog id: a universal product, a product or a variant.
pub fn catalog_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|id| UPID.is_match(id) || PRODUCT.is_match(id) || VARIANT.is_match(id))
}

/// An id without the query key of the catalog. The key is never shown or sent to a seller.
pub fn public_id(value: Option<&Value>) -> String {
    value.and_then(Value::as_str).map(|id| QUERY_KEY.replace(id, "").into_owned()).unwrap_or_default()
}

fn cursor_ok(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|cursor| CURSOR.is_match(cursor))
}

/// The `catalog` argument of a global search (`lookup` false) or lookup (`lookup` true).
pub fn global_request(args: &Value, lookup: bool) -> Result<Value> {
    let arg = |name: &str| args.get(name);
    let mut catalog = Map::new();
    if let Some(country) = arg("country") {
        check(country.as_str().is_some_and(|code| COUNTRY.is_match(code)), "Use a two-letter uppercase country code.")?;
        catalog.put("context", json!({"address_country": country.clone()}));
        catalog.put("filters", json!({"ships_to": {"country": country.clone()}}));
    }
    if lookup {
        check(catalog_id(arg("id")), "Use a Shopify catalog ID from global search.")?;
        catalog.put("id", args.at("id").clone());
        if let Some(selected) = arg("selected") {
            let fine = selected.as_array().is_some_and(|rows| {
                rows.len() <= 8
                    && rows.iter().all(|pick| {
                        json::truthy(pick.at("name"))
                            && json::truthy(pick.at("label"))
                            && label(pick.get("name")) == js::string(pick.at("name"))
                            && label(pick.get("label")) == js::string(pick.at("label"))
                    })
            });
            sure(fine)?;
            catalog.put("selected", Value::Array(selected.as_array().map(|rows| rows.iter().map(pair).collect()).unwrap_or_default()));
        }
        return Ok(Value::Object(catalog));
    }
    let (query, like, image) = (arg("query"), arg("likeId"), arg("image"));
    check(
        (is_true(query) || is_true(like) || is_true(image)) && !(is_true(like) && is_true(image)),
        "Provide product keywords, one similar item or a public product image.",
    )?;
    if let Some(query) = query {
        let text = label(Some(query));
        check(
            !text.is_empty() && query.as_str() == Some(text.as_str()) && js::len(&text) <= 100,
            "Use product keywords only, never personal details or links.",
        )?;
        catalog.put("query", query.clone());
    }
    if let Some(like) = like {
        check(catalog_id(Some(like)), "Use a Shopify catalog ID for similarity.")?;
        catalog.put("like", json!([{"id": like.clone()}]));
    }
    if let Some(image) = image {
        let kind = image.text("contentType");
        let data = image.get("data").and_then(Value::as_str);
        let known = kind.and_then(|kind| IMAGE_TYPES.iter().find(|(name, _)| *name == kind)).map(|(_, magic)| *magic);
        sure(known.is_some() && data.is_some_and(|data| js::len(data) <= 1_400_000))?;
        let (data, kind, magic) = (data.unwrap_or_default(), kind.unwrap_or_default(), known.unwrap_or_default());
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).ok();
        let fine = bytes.as_ref().is_some_and(|bytes| {
            let head: String = bytes.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
            head.starts_with(magic) && (kind != "image/webp" || bytes.get(8..12) == Some(b"WEBP".as_slice()))
        });
        check(fine, "Use a public JPEG, PNG or WebP image in base64.")?;
        catalog.put("like", json!([{"image": {"content_type": kind, "data": data}}]));
    }
    let (min, max) = (arg("minPrice"), arg("maxPrice"));
    if min.is_some() || max.is_some() {
        let low = min.and_then(safe_int);
        let high = max.and_then(safe_int);
        check(
            (min.is_none() || amount(min)) && (max.is_none() || amount(max)) && low.unwrap_or(0) <= high.unwrap_or(9_007_199_254_740_991),
            "Use nonnegative integer prices in minor units, minimum first.",
        )?;
        let mut price = Map::new();
        if let Some(min) = min {
            price.put("min", min.clone());
        }
        if let Some(max) = max {
            price.put("max", max.clone());
        }
        let mut filters = catalog.at("filters").as_object().cloned().unwrap_or_default();
        filters.put("price", Value::Object(price));
        catalog.put("filters", Value::Object(filters));
    }
    let limit = arg("limit").map_or(Some(8), safe_int).filter(|limit| (1..=50).contains(limit));
    check(limit.is_some() && arg("cursor").is_none_or(|cursor| cursor_ok(Some(cursor))), "Use limit 1–50 and the returned cursor.")?;
    let mut pagination = Map::new();
    pagination.put("limit", limit.unwrap_or(8));
    if let Some(cursor) = arg("cursor") {
        pagination.put("cursor", cursor.clone());
    }
    catalog.put("pagination", Value::Object(pagination));
    Ok(Value::Object(catalog))
}

/// An offer of a seller that a product can be verified and bought from.
#[derive(Clone, Debug)]
pub struct Offer {
    pub domain: String,
    pub product_id: String,
    pub variant_id: String,
    pub chat_id: String,
    pub bot_id: String,
    pub expires: i64,
}

/// The offers given to the bot, newest last. The oldest goes when there are too many.
#[derive(Debug, Default)]
pub struct Offers(Vec<(String, Offer)>);

impl Offers {
    pub fn find(&self, key: &str) -> Option<&Offer> {
        self.0.iter().find(|(known, _)| known == key).map(|(_, offer)| offer)
    }

    fn add(&mut self, key: String, offer: Offer) {
        if self.0.len() >= 4000 {
            self.0.remove(0);
        }
        self.0.push((key, offer));
    }
}

/// A product of the global catalog with its offers, and the keys that let the bot verify one.
pub fn summarize(product: &Value, offers: &mut Offers, chat_id: &str, bot_id: &str) -> Result<Value> {
    let id = public_id(product.get("id"));
    sure(UPID.is_match(&id) || PRODUCT.is_match(&id))?;
    let mut listed = Vec::new();
    for variant in rows(product.get("variants"))?.iter().take(80) {
        let domain = variant.at("seller").text("domain").map(str::to_lowercase);
        let product_id = public_id(variant.get("seller_product_id"));
        let variant_id = public_id(variant.get("id"));
        sure(VARIANT.is_match(&variant_id))?;
        sure(domain.as_deref().is_none_or(|domain| domain.is_empty() || (js::len(domain) <= 253 && DOMAIN.is_match(domain))))?;
        let priced = amount(variant.at("price").get("amount")) && currency(variant.at("price").get("currency"));
        let mut offer = Map::new();
        if let Some(domain) = &domain {
            offer.put("domain", domain.clone());
        }
        offer.put("seller", label(variant.at("seller").get("name")));
        offer.put("variantId", variant_id.clone());
        offer.put("title", label(variant.get("title")));
        offer.put("options", Value::Array(rows(variant.get("options"))?.iter().take(8).map(pair).collect()));
        offer.put("available", variant.at("availability").get("available").filter(|available| available.is_boolean()).cloned().unwrap_or(Value::Null));
        offer.put("price", if priced { variant.at("price").at("amount").clone() } else { Value::Null });
        offer.put("currency", if priced { variant.at("price").at("currency").clone() } else { Value::Null });
        if let Some(domain) = domain.filter(|domain| !domain.is_empty()).filter(|_| PRODUCT.is_match(&product_id)) {
            let key = uuid();
            offer.put("productId", product_id.clone());
            offer.put("offerKey", key.clone());
            offers.add(key, Offer { domain, product_id, variant_id, chat_id: chat_id.to_owned(), bot_id: bot_id.to_owned(), expires: now_ms() + TTL });
        }
        listed.push(Value::Object(offer));
    }
    Ok(json!({"productId": id, "title": label(product.get("title")), "options": options_of(product)?,
        "selected": rows(product.get("selected"))?.iter().take(8).map(pair).collect::<Vec<_>>(), "offers": listed}))
}

pub const TOTAL_TYPES: [&str; 8] = ["subtotal", "items_discount", "discount", "fulfillment", "tax", "fee", "duties", "total"];

/// The totals of a cart or checkout that are known, in minor units.
pub fn totals_of(resource: &Value) -> Result<Vec<Value>> {
    let mut rows_out = Vec::new();
    for row in rows(resource.get("totals"))? {
        let Some(kind) = row.text("type").filter(|kind| TOTAL_TYPES.contains(kind)) else { continue };
        let number = row.get("amount").and_then(safe_int);
        sure(number.is_some() && (kind != "total" || number >= Some(0)))?;
        rows_out.push(json!({"type": kind, "amount": number.unwrap_or_default()}));
    }
    Ok(rows_out)
}

/// The line the bot wants of a cart.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub variant_id: String,
    pub quantity: i64,
    pub price: i64,
    pub currency: String,
}

impl Line {
    pub fn to_value(&self) -> Value {
        json!({"variantId": self.variant_id.clone(), "quantity": self.quantity, "price": self.price, "currency": self.currency.clone()})
    }
}

/// The complete cart the bot wants, read against what the session has seen.
pub fn expected_lines(read: &Read, has_cart: bool, lines: Option<&Value>) -> Result<Vec<Line>> {
    let rows = lines.and_then(Value::as_array).filter(|rows| rows.len() <= 20 && (has_cart || !rows.is_empty()));
    check(rows.is_some(), "Provide the complete desired cart.")?;
    let mut expected: Vec<Line> = Vec::new();
    for line in rows.unwrap_or(&Vec::new()) {
        let found = line.text("variantId").and_then(|id| read.variants.get(id));
        let quantity = line.get("quantity").and_then(safe_int).filter(|quantity| (1..=99).contains(quantity));
        check(
            found.is_some_and(|variant| variant.available && !expected.iter().any(|known| known.variant_id == variant.id)) && quantity.is_some(),
            "Use each available variant from this catalog once, with a quantity of 1 to 99.",
        )?;
        let variant = found.cloned().unwrap_or(Variant { id: String::new(), price: 0, currency: String::new(), available: false });
        expected.push(Line { variant_id: variant.id, quantity: quantity.unwrap_or_default(), price: variant.price, currency: variant.currency });
    }
    let mut kinds: Vec<&str> = expected.iter().map(|line| line.currency.as_str()).collect();
    kinds.sort_unstable();
    kinds.dedup();
    check(kinds.len() <= 1, "Use a single currency per cart.")?;
    Ok(expected)
}

static ADJUSTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)stock|item_|adjust|quantity|discount|price|unavailable").expect("a fixed pattern"));

/// What a cart or checkout holds against what was asked for. `checkout` allows the messages a
/// checkout may carry. Returns `{ currency, lines, totals }`.
pub fn verify(resource: &Value, expected: &[Line], checkout: bool) -> Result<Value> {
    if let Some(expires) = resource.get("expires_at").filter(|expires| !expires.is_null()) {
        check(expires.as_str().and_then(bk_base::time::parse).is_some_and(|at| at > now_ms()), "This session has expired. Stop here.")?;
    }
    let items = resource.get("line_items").and_then(Value::as_array).filter(|items| items.len() == expected.len());
    check(currency(resource.get("currency")) && items.is_some(), CHANGED)?;
    let mut seen: Vec<&str> = Vec::new();
    for line in items.unwrap_or(&Vec::new()) {
        let item = line.at("item");
        let want = item.text("id").and_then(|id| expected.iter().find(|line| line.variant_id == id));
        check(
            want.is_some_and(|want| {
                !seen.contains(&want.variant_id.as_str())
                    && line.get("quantity").and_then(safe_int) == Some(want.quantity)
                    && item.get("price").and_then(safe_int) == Some(want.price)
                    && resource.text("currency") == Some(want.currency.as_str())
            }),
            CHANGED,
        )?;
        seen.push(item.text("id").unwrap_or_default());
    }
    for message in rows(resource.get("messages"))? {
        let code = message.get("code").map_or_else(|| "undefined".to_owned(), js::string);
        let severity = message.text("severity");
        let named = severity.is_some_and(|severity| ["requires_buyer_input", "requires_buyer_review"].contains(&severity))
            || ["redirect_to_checkout_required", "checkout_completion_ineligible", "missing_shipping_address", "delivery_phone_number_required"]
                .contains(&code.as_str())
            || (message.text("type") == Some("warning") && code == "checkout_summary");
        check(checkout && severity != Some("unrecoverable") && !ADJUSTED.is_match(&code) && named, CHANGED)?;
    }
    let totals = totals_of(resource)?;
    sure(totals.iter().filter(|row| row.text("type") == Some("total")).count() <= 1)?;
    Ok(json!({"currency": resource.at("currency").clone(), "lines": expected.iter().map(Line::to_value).collect::<Vec<_>>(), "totals": totals}))
}
