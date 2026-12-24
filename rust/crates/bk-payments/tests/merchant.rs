//! The merchant tools against a scripted Shopify storefront (`merchant-tools.test.mjs`): what is
//! asked, in what order and with what bodies, and what stops a session.

mod common;

use std::sync::{Arc, Mutex};

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_payments::{
    agent_env::{Tab, Turn},
    host::Fut,
    http::{Reply, Request},
    merchant::{Browser, Merchant, MerchantEnv, Opened},
    storefront::{Net, Pinned},
};
use tokio_util::sync::CancellationToken;

const VERSION: &str = "2026-08-25";
const SHOP: &str = "coffee.myshopify.com";
const STORE: &str = "coffee.example.com";
const PRODUCT: &str = "gid://shopify/Product/1001";
const VARIANT: &str = "gid://shopify/ProductVariant/2001";
const CART: &str = "gid://shopify/Cart/abc?key=privateCart";
const CHECKOUT: &str = "gid://shopify/Checkout/abc?key=privateCheckout";

fn ucp(caps: &[&str]) -> Value {
    let mut map = bk_base::Map::new();
    for cap in caps {
        map.put(&format!("dev.ucp.shopping.{cap}"), json!([{"version": VERSION}]));
    }
    json!({"version": VERSION, "capabilities": map})
}

fn link() -> String {
    format!("https://{STORE}/checkouts/c/abc?key=privateCheckout")
}

/// What a test changes in an answer before it goes out.
type Modifier = Box<dyn Fn(&str, &mut Value) + Send>;

/// What a seller was asked: method, path, headers and body.
type Asked = (String, String, Vec<(String, String)>, Option<Value>);

/// A change to a cart as the storefront reads it back.
type Change = (&'static str, fn(&mut Value));

/// A storefront: its address, its status and what it says.
struct Server {
    addresses: Vec<String>,
    endpoint: String,
    code: u16,
    status: String,
    lines: Vec<Value>,
    live_url: Option<String>,
    modify: Option<Modifier>,
    sent: Vec<(String, String, String, Option<Value>)>,
}

struct Shopify(Mutex<Server>);

impl Shopify {
    fn answer(&self, name: Option<&str>, arguments: &Value) -> Value {
        let mut server = self.0.lock().expect("a lock");
        let product = json!({"id": PRODUCT, "title": "Coffee", "options": [{"name": "Size", "values": [{"label": "12 oz", "available": true}]}],
            "variants": [{"id": VARIANT, "title": "12 oz", "options": [{"name": "Size", "label": "12 oz"}], "price": {"amount": 1899, "currency": "USD"}, "availability": {"available": true}}]});
        let Some(name) = name else {
            return json!({"ucp": {"version": VERSION, "capabilities": ucp(&["catalog.search", "catalog.lookup", "cart", "checkout"])["capabilities"].clone(),
                "services": {"dev.ucp.shopping": [{"version": VERSION, "transport": "mcp", "endpoint": server.endpoint.clone()}]}}});
        };
        if name == "search_catalog" {
            return json!({"ucp": ucp(&["catalog.search"]), "products": [product], "pagination": {"has_next_page": false}});
        }
        if name == "get_product" {
            return json!({"ucp": ucp(&["catalog.lookup"]), "product": product});
        }
        if let Some(cart) = arguments.get("cart") {
            server.lines = cart.list("line_items").iter().map(|row| json!({"id": "gid://shopify/CartLine/1?cart=privateCart", "item": {"id": row.at("item").at("id").clone(), "title": "privateBuyer", "price": 1899}, "quantity": row.at("quantity").clone()})).collect();
        }
        let subtotal: i64 = server.lines.iter().map(|line| line.at("item").at("price").as_i64().unwrap_or(0) * line.at("quantity").as_i64().unwrap_or(0)).sum();
        let resource = json!({"currency": "USD", "line_items": server.lines.clone(), "messages": [], "totals": [{"type": "subtotal", "amount": subtotal}, {"type": "total", "amount": subtotal}], "continue_url": link()});
        if name.ends_with("_cart") {
            let mut cart = resource;
            cart.put("ucp", ucp(&["cart"]));
            cart.put("id", CART);
            return json!({"cart": cart});
        }
        let mut checkout = resource;
        checkout.put("ucp", json!({"version": VERSION, "capabilities": ucp(&["checkout"])["capabilities"].clone(), "status": "success"}));
        checkout.put("status", server.status.clone());
        checkout.put("id", CHECKOUT);
        checkout.put(
            "messages",
            json!([{"type": "error", "severity": "requires_buyer_input", "code": "redirect_to_checkout_required", "content": "privateBuyer"},
            {"type": "error", "severity": "recoverable", "code": "delivery_phone_number_required"}]),
        );
        checkout.put("totals", json!([{"type": "subtotal", "amount": subtotal}, {"type": "fulfillment", "amount": 300}, {"type": "tax", "amount": 120}, {"type": "total", "amount": subtotal + 420}]));
        checkout
    }
}

impl Pinned for Shopify {
    fn lookup<'a>(&'a self, _host: &'a str) -> Fut<'a, Result<Vec<String>>> {
        Box::pin(async move { Ok(self.0.lock().expect("a lock").addresses.clone()) })
    }

    fn send<'a>(&'a self, host: &'a str, address: &'a str, request: Request) -> Fut<'a, Result<Reply>> {
        Box::pin(async move {
            let path = request.url.split_once(host).map_or(String::new(), |(_, path)| path.to_owned());
            let body: Option<Value> = request.body.as_ref().and_then(|body| serde_json::from_slice(body).ok());
            self.0.lock().expect("a lock").sent.push((host.to_owned(), address.to_owned(), format!("{} {path}", request.method), body.clone()));
            let name = body.as_ref().map(|body| body.at("params").text("name").unwrap_or("").to_owned());
            let arguments = body.as_ref().map(|body| body.at("params").at("arguments").clone()).unwrap_or(Value::Null);
            let mut data = self.answer(name.as_deref(), &arguments);
            let code = self.0.lock().expect("a lock").code;
            if let (Some(name), Some(modify)) = (&name, &self.0.lock().expect("a lock").modify) {
                modify(name, &mut data);
            }
            let payload = match &body {
                Some(body) => {
                    json!({"jsonrpc": "2.0", "id": body.at("id").clone(), "result": {"structuredContent": data, "content": [{"text": "privateBuyer"}]}})
                }
                None => data,
            };
            Ok(Reply {
                status: code,
                headers: vec![
                    ("content-type".into(), "application/json; charset=utf-8".into()),
                    ("location".into(), "https://elsewhere.example.org".into()),
                    ("retry-after".into(), "15".into()),
                ],
                body: js::stringify(&payload).into_bytes(),
            })
        })
    }
}

#[derive(Default)]
struct Env {
    calls: Mutex<Vec<String>>,
    opened: Mutex<Vec<(String, String)>>,
    hidden: Mutex<Vec<String>>,
    private: Mutex<bool>,
    server: Mutex<Option<Arc<Shopify>>>,
}

impl MerchantEnv for Env {
    fn private_owner(&self, _: &Turn) -> bool {
        *self.private.lock().expect("a lock")
    }
    fn turn_live(&self, _: &Turn) -> bool {
        true
    }
    fn browser_ready(&self) -> bool {
        true
    }
    fn browsers<'a>(&'a self, _: &'a Turn, _: &'a CancellationToken) -> Fut<'a, Result<Vec<Browser>>> {
        Box::pin(async move {
            self.calls.lock().expect("a lock").push("browser_list".into());
            Ok(vec![Browser { id: "device".into(), name: None, connected: true, enabled: true, visible: true, headless: false }])
        })
    }
    fn open<'a>(&'a self, _: &'a Turn, device: &'a str, url: &'a str, _: &'a CancellationToken) -> Fut<'a, Result<Opened>> {
        Box::pin(async move {
            self.calls.lock().expect("a lock").push("browser_open".into());
            self.opened.lock().expect("a lock").push((device.to_owned(), url.to_owned()));
            Ok(Opened { tab_id: Some(9), url: link() })
        })
    }
    fn tabs<'a>(&'a self, _: &'a Turn, _: &'a str, _: &'a CancellationToken) -> Fut<'a, Result<Vec<Tab>>> {
        Box::pin(async move {
            self.calls.lock().expect("a lock").push("browser_tabs".into());
            let live = self.server.lock().expect("a lock").as_ref().and_then(|server| server.0.lock().expect("a lock").live_url.clone());
            Ok(vec![Tab { id: 9, url: live.unwrap_or_else(link), payment_locked: false }])
        })
    }
    fn remember_secrets(&self, secrets: &[String], _: i64) {
        self.hidden.lock().expect("a lock").extend(secrets.iter().cloned());
    }
}

struct Fixture {
    merchant: Arc<Merchant>,
    server: Arc<Shopify>,
    env: Arc<Env>,
    turn: Turn,
    handle: Mutex<Option<String>>,
}

fn fixture() -> Fixture {
    let server = Arc::new(Shopify(Mutex::new(Server {
        addresses: vec!["23.227.38.74".into()],
        endpoint: format!("https://{SHOP}/api/ucp/mcp"),
        code: 200,
        status: "requires_escalation".into(),
        lines: Vec::new(),
        live_url: None,
        modify: None,
        sent: Vec::new(),
    })));
    let env = Arc::new(Env::default());
    *env.private.lock().expect("a lock") = true;
    *env.server.lock().expect("a lock") = Some(server.clone());
    let home = common::Home::new();
    let net = Arc::new(Net::new(server.clone(), home.clone()));
    let merchant = Merchant::new(home, env.clone(), net, None);
    let turn = Turn { chat_id: "c".into(), bot_id: "b".into(), bot_name: "Bot".into(), fork_id: "main".into(), run_id: "r".into(), task: 1 };
    Fixture { merchant, server, env, turn, handle: Mutex::new(None) }
}

impl Fixture {
    async fn run(&self, name: &str, mut args: Value) -> Result<Value> {
        if !name.starts_with("merchant_global") && name != "merchant_discover" {
            args.put("merchant", self.handle.lock().expect("a lock").clone().unwrap_or_default());
        }
        let answer = self.merchant.call_tool(&self.turn, name, &args).await?;
        for hidden in ["privateCart", "privateCheckout", "privateBuyer", "access_token"] {
            assert!(!answer.contains(hidden), "{hidden} leaked in {answer}");
        }
        let parsed: Value = serde_json::from_str(&answer).expect("json");
        if let Some(handle) = parsed.text("merchant") {
            *self.handle.lock().expect("a lock") = Some(handle.to_owned());
        }
        Ok(parsed)
    }

    async fn prepare(&self) {
        self.run("merchant_discover", json!({"store": STORE})).await.expect("discovered");
        self.run("merchant_search", json!({"query": "coffee"})).await.expect("searched");
        self.run("merchant_cart", json!({"action": "set", "lines": [{"variantId": VARIANT, "quantity": 2}]})).await.expect("cart");
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.server.0.lock().expect("a lock").sent.iter().map(|(host, _, line, _)| (host.clone(), line.clone())).collect()
    }

    fn rpc(&self) -> Vec<Value> {
        self.server.0.lock().expect("a lock").sent.iter().filter_map(|(_, _, _, body)| body.clone()).collect()
    }
}

fn names(rpc: &[Value]) -> Vec<String> {
    rpc.iter().map(|call| call.at("params").text("name").unwrap_or("").to_owned()).collect()
}

#[tokio::test]
async fn discovery_is_fixed_https_on_the_pinned_edge_and_the_rpc_is_canonical() {
    let f = fixture();
    f.run("merchant_discover", json!({"store": STORE})).await.expect("found");
    let found = f.run("merchant_search", json!({"query": "coffee"})).await.expect("searched");
    assert_eq!(&found["products"][0]["variants"][0]["price"], &json!(1899));
    let selected = json!([{"name": "Size", "label": "12 oz"}]);
    let detail = f.run("merchant_product", json!({"productId": PRODUCT, "selected": selected.clone()})).await.expect("product");
    assert_eq!(&detail["variants"][0]["variantId"], &json!(VARIANT));
    assert_eq!(
        f.requests(),
        vec![(STORE.into(), "GET /.well-known/ucp".into()), (SHOP.into(), "POST /api/ucp/mcp".into()), (SHOP.into(), "POST /api/ucp/mcp".into())]
    );
    assert_eq!(f.server.0.lock().expect("a lock").sent[0].1, "23.227.38.74");
    let rpc = f.rpc();
    assert_eq!(rpc[0].at("params").at("arguments").at("catalog"), &json!({"query": "coffee", "pagination": {"limit": 8}}));
    assert_eq!(rpc[1].at("params").at("arguments").at("catalog"), &json!({"id": PRODUCT, "selected": selected}));
    for call in &rpc {
        assert_eq!(call.at("method"), &json!("tools/call"));
        assert_eq!(call.at("params").at("arguments").at("meta"), &json!({"ucp-agent": {"profile": "https://botkins.app/.well-known/ucp"}}));
    }
    assert!(f.run("merchant_product", json!({"productId": PRODUCT, "selected": [{"name": "Size", "label": "arbitrary"}]})).await.is_err());
    assert!(f.run("merchant_search", json!({"query": "secret@example.com"})).await.is_err());
    let line = json!({"variantId": VARIANT, "quantity": 2});
    assert!(f.run("merchant_cart", json!({"action": "set", "lines": [line.clone(), line]})).await.is_err());
    assert!(f.run("merchant_cart", json!({"action": "set", "lines": [{"variantId": format!("{VARIANT}1"), "quantity": 2}]})).await.is_err());
    assert_eq!(f.rpc().len(), 2, "what is refused never leaves the host");
}

#[tokio::test]
async fn arbitrary_names_private_or_mixed_addresses_foreign_endpoints_redirects_and_rate_limits_are_refused() {
    let f = fixture();
    for host in [
        "localhost",
        "https://coffee.myshopify.com",
        "127.0.0.1",
        "foo@coffee.myshopify.com",
        "foo.local",
        "coffee.myshopify.com:443",
        "coffee.myshopify.com/other",
        "coffee.myshopify.com?x=1",
    ] {
        assert!(f.run("merchant_discover", json!({"store": host})).await.is_err(), "{host}");
    }
    f.server.0.lock().expect("a lock").addresses = vec!["8.8.8.8".into()];
    assert!(f.run("merchant_discover", json!({"store": STORE})).await.is_err());
    f.server.0.lock().expect("a lock").addresses.push("192.168.0.1".into());
    assert!(f.run("merchant_discover", json!({"store": SHOP})).await.is_err());
    assert!(f.requests().is_empty());
    f.server.0.lock().expect("a lock").addresses = vec!["23.227.38.74".into()];
    f.server.0.lock().expect("a lock").endpoint = "https://evil.example.org/api/ucp/mcp".into();
    assert!(f.run("merchant_discover", json!({"store": STORE})).await.is_err());
    f.server.0.lock().expect("a lock").code = 302;
    assert!(f.run("merchant_discover", json!({"store": STORE})).await.is_err());
    f.server.0.lock().expect("a lock").code = 429;
    let limited = f.run("merchant_discover", json!({"store": STORE})).await.expect_err("limited");
    assert!(limited.message().contains("15 seconds"), "{}", limited.message());
    assert_eq!(f.requests().len(), 3, "nothing is retried");
    assert!(f.rpc().is_empty());
}

#[tokio::test]
async fn an_absolute_replacement_and_its_readback_make_repeated_sets_idempotent() {
    let f = fixture();
    f.prepare().await;
    let again = f.run("merchant_cart", json!({"action": "set", "lines": [{"variantId": VARIANT, "quantity": 2}]})).await.expect("same");
    assert_eq!(again.at("final"), &json!(false));
    let changed = f.run("merchant_cart", json!({"action": "set", "lines": [{"variantId": VARIANT, "quantity": 3}]})).await.expect("changed");
    assert_eq!(changed.at("verified"), &json!(true));
    assert_eq!(&changed["lines"][0]["quantity"], &json!(3));
    assert_eq!(names(&f.rpc()), ["search_catalog", "create_cart", "get_cart", "get_cart", "get_cart", "update_cart", "get_cart"]);
    assert_eq!(f.rpc()[5].at("params").at("arguments").at("id"), &json!(CART));
    assert_eq!(f.rpc()[5].at("params").at("arguments").at("cart"), &json!({"line_items": [{"item": {"id": VARIANT}, "quantity": 3}]}));
    f.run("merchant_cart", json!({"action": "set", "lines": []})).await.expect("emptied");
    let empty = f.run("merchant_quote", json!({})).await.expect_err("empty");
    assert!(empty.message().contains("empty"));
}

#[tokio::test]
async fn any_adjustment_in_the_readback_stops_the_session() {
    let changes: Vec<Change> = vec![
        ("quantity", |cart| cart["line_items"][0]["quantity"] = json!(1)),
        ("price", |cart| cart["line_items"][0]["item"]["price"] = json!(1900)),
        ("substitution", |cart| cart["line_items"][0]["item"]["id"] = json!(format!("{VARIANT}1"))),
        ("warning", |cart| cart.put("messages", json!([{"type": "warning", "code": "out_of_stock"}]))),
    ];
    for (what, change) in changes {
        let f = fixture();
        f.run("merchant_discover", json!({"store": STORE})).await.expect("found");
        f.run("merchant_search", json!({"query": "coffee"})).await.expect("searched");
        f.server.0.lock().expect("a lock").modify = Some(Box::new(move |name, data| {
            if name == "get_cart" {
                change(&mut data["cart"]);
            }
        }));
        let set = || f.run("merchant_cart", json!({"action": "set", "lines": [{"variantId": VARIANT, "quantity": 2}]}));
        let first = set().await.expect_err(what);
        assert!(first.message().contains("adjusted"), "{what}: {}", first.message());
        assert!(set().await.expect_err(what).message().contains("stopped"), "{what}");
        assert!(f.run("merchant_quote", json!({})).await.expect_err(what).message().contains("stopped"));
        assert_eq!(f.rpc().len(), 3, "{what}");
    }
}

#[tokio::test]
async fn a_buyer_required_checkout_is_handed_to_the_exact_device_and_tab_once() {
    let f = fixture();
    f.prepare().await;
    let summary = f.run("merchant_quote", json!({})).await.expect("quoted");
    assert_eq!(summary.at("final"), &json!(false));
    assert_eq!(summary.at("buyerRequired"), &json!(true));
    assert_eq!(f.rpc().last().expect("a call").at("params").at("arguments").at("checkout"), &json!({"cart_id": CART, "line_items": []}));
    let handed = f.run("merchant_continue", json!({"browser": "device"})).await.expect("handed");
    assert_eq!(handed.at("tabId"), &json!(9));
    assert_eq!(handed.at("origin"), &json!(format!("https://{STORE}")));
    assert_eq!(handed.at("submitted"), &json!(false));
    let last = f.rpc().last().cloned().expect("a call");
    assert_eq!(last.at("params").at("name"), &json!("get_checkout"));
    assert_eq!(last.at("params").at("arguments").at("id"), &json!(CHECKOUT));
    assert_eq!(*f.env.calls.lock().expect("a lock"), ["browser_list", "browser_open", "browser_tabs"]);
    assert_eq!(*f.env.opened.lock().expect("a lock"), [("device".to_owned(), link())]);
    assert!(f.env.hidden.lock().expect("a lock").contains(&link()), "the link is kept out of later text");
    assert!(f.run("merchant_continue", json!({})).await.expect_err("once").message().contains("stopped"));
}

#[tokio::test]
async fn a_different_page_in_the_tab_is_not_a_handoff() {
    let f = fixture();
    f.prepare().await;
    f.run("merchant_quote", json!({})).await.expect("quoted");
    f.server.0.lock().expect("a lock").live_url = Some(format!("https://{STORE}/checkouts/c/other?key=privateCheckout"));
    let moved = f.run("merchant_continue", json!({"browser": "device"})).await.expect_err("changed");
    assert_eq!(moved.message(), "The checkout tab changed. Stop here.");
}

#[tokio::test]
async fn a_final_quote_with_buyer_input_still_needed_is_not_final() {
    let f = fixture();
    f.prepare().await;
    f.server.0.lock().expect("a lock").status = "ready_for_complete".into();
    let quoted = f.run("merchant_quote", json!({})).await.expect("quoted");
    assert_eq!(quoted.at("final"), &json!(false), "a checkout that still wants the buyer is never final");
    assert_eq!(quoted.at("buyerRequired"), &json!(true));
}

#[tokio::test]
async fn handles_do_not_cross_chats_and_nothing_runs_outside_a_private_owner_turn() {
    let f = fixture();
    f.prepare().await;
    let other = Turn { chat_id: "other".into(), ..f.turn.clone() };
    let handle = f.handle.lock().expect("a lock").clone().expect("a handle");
    let stolen = f.merchant.call_tool(&other, "merchant_search", &json!({"merchant": handle, "query": "coffee"})).await.expect_err("refused");
    assert_eq!(stolen.message(), "Discover this merchant first. Handles expire after 30 minutes.");
    *f.env.private.lock().expect("a lock") = false;
    assert!(f.merchant.tools_for(&f.turn, false).is_empty());
    assert_eq!(f.merchant.tools_for(&f.turn, true).len(), 8);
    let denied = f.run("merchant_search", json!({"query": "coffee"})).await.expect_err("denied");
    assert_eq!(denied.message(), "Merchant tools require a live, private, interactive owner chat.");
}

#[tokio::test]
async fn the_tools_are_the_eight_with_their_words_and_marks() {
    let f = fixture();
    let tools = f.merchant.tools_for(&f.turn, false);
    let marks: Vec<(&str, bool)> = tools.iter().map(|tool| (tool.name, tool.read_only)).collect();
    assert_eq!(
        marks,
        [
            ("merchant_global_search", true),
            ("merchant_global_product", true),
            ("merchant_discover", true),
            ("merchant_search", true),
            ("merchant_product", true),
            ("merchant_cart", false),
            ("merchant_quote", false),
            ("merchant_continue", false)
        ]
    );
    assert_eq!(
        tools[2].parameters,
        json!({"type": "object", "properties": {"store": {"type": "string"}, "protocol": {"type": "string", "enum": ["acp", "ucp"]}}, "required": ["store"], "additionalProperties": false})
    );
}

/// A merchant's own checkout: one session that answers as the protocol says.
struct Seller {
    address: String,
    session: Mutex<Value>,
    seen: Mutex<Vec<Asked>>,
}

impl Pinned for Seller {
    fn lookup<'a>(&'a self, _host: &'a str) -> Fut<'a, Result<Vec<String>>> {
        Box::pin(async move { Ok(vec![self.address.clone()]) })
    }

    fn send<'a>(&'a self, _host: &'a str, _address: &'a str, request: Request) -> Fut<'a, Result<Reply>> {
        Box::pin(async move {
            let path = request.url.split_once(".example.com").map_or(String::new(), |(_, path)| path.to_owned());
            let body: Option<Value> = request.body.as_ref().and_then(|body| serde_json::from_slice(body).ok());
            self.seen.lock().expect("a lock").push((request.method.to_owned(), path.clone(), request.headers.clone(), body));
            let status = if request.method == "POST" && path == "/checkout_sessions" { 201 } else { 200 };
            Ok(Reply {
                status,
                headers: vec![("content-type".into(), "application/json".into())],
                body: js::stringify(&self.session.lock().expect("a lock")).into_bytes(),
            })
        })
    }
}

fn session() -> Value {
    json!({"id": "cs_1", "status": "ready_for_payment", "currency": "usd",
        "line_items": [{"id": "li_1", "name": "Coffee", "item": {"id": "sku_1", "name": "Coffee", "unit_amount": 1899}, "quantity": 1, "unit_amount": 1899, "totals": [{"type": "total", "amount": 1899}]}],
        "totals": [{"type": "subtotal", "amount": 1899}, {"type": "fulfillment", "amount": 300}, {"type": "total", "amount": 2199}],
        "capabilities": {"payment": {"handlers": [{"id": "h1", "name": "dev.acp.tokenized.card", "psp": "stripe", "requires_delegate_payment": false, "requires_pci_compliance": false,
            "config": {"psp": "stripe", "business_profile": "profile_abc", "environment": "test"}}]}},
        "fulfillment_options": [{"id": "ship1", "type": "shipping", "title": "Ground"}],
        "selected_fulfillment_options": [{"option_id": "ship1", "type": "shipping", "item_ids": ["li_1"]}],
        "fulfillment_details": {"address": {"city": "Town", "postal_code": "12345", "line_one": "1 Main", "country": "US"}}, "messages": []})
}

fn acp_fixture(address: &str) -> (Fixture, Arc<Seller>) {
    let seller = Arc::new(Seller { address: address.into(), session: Mutex::new(session()), seen: Mutex::new(Vec::new()) });
    let env = Arc::new(Env::default());
    *env.private.lock().expect("a lock") = true;
    let home = common::Home::new();
    let key = bk_payments::acp::acp_key(STORE).expect("a key");
    bk_core::Vault::put(home.vault.as_ref(), &key, "acp_secret_token", bk_base::Map::new()).expect("kept");
    let net = Arc::new(Net::new(seller.clone(), home.clone()));
    let merchant = Merchant::new(home, env.clone(), net, None);
    let turn = Turn { chat_id: "c".into(), bot_id: "b".into(), bot_name: "Bot".into(), fork_id: "main".into(), run_id: "r".into(), task: 1 };
    let unused = Arc::new(Shopify(Mutex::new(Server {
        addresses: vec![],
        endpoint: String::new(),
        code: 200,
        status: String::new(),
        lines: vec![],
        live_url: None,
        modify: None,
        sent: vec![],
    })));
    (Fixture { merchant, server: unused, env, turn, handle: Mutex::new(None) }, seller)
}

#[tokio::test]
async fn an_acp_quote_creates_once_compares_every_refresh_and_binds_the_exact_order() {
    let (f, seller) = acp_fixture("23.227.38.74");
    let found = f.run("merchant_discover", json!({"store": STORE, "protocol": "acp"})).await.expect("found");
    assert_eq!(found.at("protocol"), &json!("acp"));
    let quote = f.run("merchant_quote", json!({"itemIds": ["sku_1"], "currency": "USD"})).await.expect("quoted");
    assert_eq!(quote.at("final"), &json!(true));
    assert_eq!(quote.at("paymentTool"), &json!("payment_request"));
    assert_eq!(quote.at("credentialType"), &json!("shared_payment_token"));
    assert_eq!(quote.at("amount"), &json!(2199));
    assert_eq!(quote.at("test"), &json!(true));
    assert_eq!(quote.at("buyerRequired"), &json!(false));
    {
        let seen = seller.seen.lock().expect("a lock");
        assert_eq!((seen[0].0.as_str(), seen[0].1.as_str()), ("POST", "/checkout_sessions"));
        assert_eq!(seen[0].3, Some(json!({"line_items": [{"id": "sku_1"}], "currency": "usd", "capabilities": {}})));
        assert_eq!((seen[1].0.as_str(), seen[1].1.as_str()), ("GET", "/checkout_sessions/cs_1"));
        let header = |name: &str| seen[0].2.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
        assert_eq!(header("Authorization").as_deref(), Some("Bearer acp_secret_token"));
        assert_eq!(header("API-Version").as_deref(), Some("2026-04-17"));
        assert!(header("Idempotency-Key").is_some() && header("Request-Id").is_some());
        assert!(seen[1].2.iter().all(|(key, _)| key != "Idempotency-Key"), "a read has no key");
    }
    // A refresh asks the same session, never a new one, and may not name items again.
    f.run("merchant_quote", json!({})).await.expect("refreshed");
    assert!(f.run("merchant_quote", json!({"itemIds": ["sku_1"], "currency": "USD"})).await.is_err());
    assert_eq!(seller.seen.lock().expect("a lock").iter().filter(|seen| seen.0 == "POST").count(), 1, "one checkout only");
    // The merchant moved a price: the quote is no longer the one the buyer saw.
    seller.session.lock().expect("a lock")["line_items"][0]["totals"][0]["amount"] = json!(1800);
    let moved = f.run("merchant_quote", json!({})).await.expect_err("changed");
    assert_eq!(moved.message(), "ACP quote unavailable or changed. Check the item IDs and currency. Stop here.");
}

#[tokio::test]
async fn an_acp_merchant_on_a_private_address_never_gets_the_key() {
    let (f, seller) = acp_fixture("10.0.0.5");
    f.run("merchant_discover", json!({"store": STORE, "protocol": "acp"})).await.expect("found");
    let refused = f.run("merchant_quote", json!({"itemIds": ["sku_1"], "currency": "USD"})).await.expect_err("refused");
    assert!(refused.message().contains("ACP quote unavailable"));
    assert!(seller.seen.lock().expect("a lock").is_empty(), "nothing was sent");
}

#[tokio::test]
async fn disconnecting_an_acp_merchant_ends_its_handles() {
    let (f, _) = acp_fixture("23.227.38.74");
    f.run("merchant_discover", json!({"store": STORE, "protocol": "acp"})).await.expect("found");
    f.merchant.disconnect_acp(STORE);
    let gone = f.run("merchant_quote", json!({"itemIds": ["sku_1"], "currency": "USD"})).await.expect_err("gone");
    assert_eq!(gone.message(), "Discover this merchant first. Handles expire after 30 minutes.");
    assert!(f.run("merchant_discover", json!({"store": STORE, "protocol": "acp"})).await.is_ok(), "the credential is what ends it, and that is the host's");
}

#[tokio::test]
async fn an_acp_quote_without_a_connected_merchant_is_refused() {
    let seller = Arc::new(Seller { address: "23.227.38.74".into(), session: Mutex::new(session()), seen: Mutex::new(Vec::new()) });
    let env = Arc::new(Env::default());
    *env.private.lock().expect("a lock") = true;
    let home = common::Home::new();
    let merchant = Merchant::new(home.clone(), env, Arc::new(Net::new(seller, home)), None);
    let turn = Turn { chat_id: "c".into(), bot_id: "b".into(), ..Turn::default() };
    let refused = merchant.call_tool(&turn, "merchant_discover", &json!({"store": STORE, "protocol": "acp"})).await.expect_err("refused");
    assert_eq!(refused.message(), "Connect this merchant with payments acp-connect first.");
}

fn completed(order: Value) -> Value {
    let mut done = session();
    done["status"] = json!("completed");
    done["order"] = order;
    done
}

#[tokio::test]
async fn a_bound_acp_quote_is_sent_once_with_the_one_time_token_and_its_receipt_is_the_order_that_was_quoted() {
    let (f, seller) = acp_fixture("23.227.38.74");
    let found = f.run("merchant_discover", json!({"store": STORE, "protocol": "acp"})).await.expect("found");
    let handle = found.text("merchant").expect("a handle").to_owned();
    f.run("merchant_quote", json!({"itemIds": ["sku_1"], "currency": "USD"})).await.expect("quoted");
    let bound = f.merchant.bind_purchase(&handle, &f.turn, false).expect("bound");
    bound.reserve().expect("reserved");
    assert_eq!(bound.network_id(), "profile_abc");
    assert!(bound.test());
    let cancel = CancellationToken::new();
    let order = bound.inspect("review", &cancel).await.expect("the order now");
    assert_eq!(order.at("amount"), &json!(2199));
    assert_eq!(order.at("merchantName"), &json!(STORE));
    // While the buyer decides, the model can't touch this checkout.
    let busy = f.run("merchant_quote", json!({})).await.expect_err("bound");
    assert_eq!(busy.message(), "This checkout is bound to payment review. Use payment_status.");
    *seller.session.lock().expect("a lock") = completed(json!({"id": "order_77", "checkout_session_id": "cs_1", "total": 2199}));
    let claimed = Mutex::new(0);
    let receipt = bound
        .complete("tok_1", "key-1", &cancel, &|| {
            *claimed.lock().expect("a lock") += 1;
            Ok(())
        })
        .await
        .expect("sent");
    assert_eq!(*claimed.lock().expect("a lock"), 1, "the claim is written once, before the request leaves");
    assert_eq!(receipt.at("orderId"), &json!("order_77"));
    assert_eq!(receipt.at("verified"), &json!(true));
    assert_eq!(receipt.at("amount"), &json!(2199));
    let seen = seller.seen.lock().expect("a lock");
    let last = seen.last().expect("a request");
    assert_eq!((last.0.as_str(), last.1.as_str()), ("POST", "/checkout_sessions/cs_1/complete"));
    assert_eq!(last.2.iter().find(|(key, _)| key == "Idempotency-Key").map(|(_, value)| value.as_str()), Some("key-1"));
    assert_eq!(last.3, Some(json!({"payment_data": {"handler_id": "h1", "instrument": {"type": "card", "credential": {"type": "spt", "token": "tok_1"}}}})));
    drop(seen);
    // The quote is spent: nothing binds it again.
    assert!(f.merchant.bind_purchase(&handle, &f.turn, false).is_err());
}

#[tokio::test]
async fn a_lost_acp_completion_reply_leaves_the_quote_spent_and_only_a_read_can_settle_it() {
    struct Drops(Arc<Seller>);
    impl Pinned for Drops {
        fn lookup<'a>(&'a self, host: &'a str) -> Fut<'a, Result<Vec<String>>> {
            self.0.lookup(host)
        }
        fn send<'a>(&'a self, host: &'a str, address: &'a str, request: Request) -> Fut<'a, Result<Reply>> {
            Box::pin(async move {
                let lost = request.url.ends_with("/complete");
                let reply = self.0.send(host, address, request).await;
                if lost { Err(bk_base::Error::new("Lost response")) } else { reply }
            })
        }
    }
    let seller = Arc::new(Seller { address: "23.227.38.74".into(), session: Mutex::new(session()), seen: Mutex::new(Vec::new()) });
    let env = Arc::new(Env::default());
    *env.private.lock().expect("a lock") = true;
    let home = common::Home::new();
    bk_core::Vault::put(home.vault.as_ref(), &bk_payments::acp::acp_key(STORE).expect("a key"), "acp_secret_token", bk_base::Map::new()).expect("kept");
    let merchant = Merchant::new(home.clone(), env.clone(), Arc::new(Net::new(Arc::new(Drops(seller.clone())), home)), None);
    let turn = Turn { chat_id: "c".into(), bot_id: "b".into(), ..Turn::default() };
    let found = merchant.call_tool(&turn, "merchant_discover", &json!({"store": STORE, "protocol": "acp"})).await.expect("found");
    let handle = serde_json::from_str::<Value>(&found).expect("json").text("merchant").expect("a handle").to_owned();
    merchant.call_tool(&turn, "merchant_quote", &json!({"merchant": handle, "itemIds": ["sku_1"], "currency": "USD"})).await.expect("quoted");
    let bound = merchant.bind_purchase(&handle, &turn, false).expect("bound");
    bound.reserve().expect("reserved");
    let cancel = CancellationToken::new();
    assert!(bound.complete("tok_1", "key-1", &cancel, &|| Ok(())).await.is_err());
    let sent = seller.seen.lock().expect("a lock").iter().filter(|seen| seen.1.ends_with("/complete")).count();
    assert_eq!(sent, 1);
    assert!(merchant.bind_purchase(&handle, &turn, false).is_err(), "a spent quote is never sent again");
    // The one thing left is to read the checkout back, from a receipt-only binding.
    *seller.session.lock().expect("a lock") = completed(json!({"id": "order_77", "checkout_session_id": "cs_1"}));
    let reader = merchant.bind_purchase(&handle, &turn, true).expect("a receipt binding");
    let receipt = reader.receipt(std::time::Duration::from_secs(2)).await.expect("read back");
    assert_eq!(receipt.at("orderId"), &json!("order_77"));
    assert_eq!(seller.seen.lock().expect("a lock").iter().filter(|seen| seen.1.ends_with("/complete")).count(), 1, "reading is a GET");
}
