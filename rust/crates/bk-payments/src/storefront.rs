//! The way to a storefront: only public Shopify addresses, the checked address pinned on the
//! connection, and every reply read with a limit (`request` and `publicAddress` of
//! `merchant-tools.mjs`).

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_cards::link_preview::is_private_address;
use regex::Regex;
use zeroize::Zeroizing;

use crate::{
    acp::{Call, Hooks, Transport, acp_key},
    host::{Fut, Host},
    http::{Reply, Request},
};

pub const BAD: &str = "The store did not return a verifiable Shopify UCP response. Stop here.";
pub const CHANGED: &str = "The merchant adjusted the items, price or checkout. Stop and ask the buyer to review.";
pub const DENIED: &str = "Merchant tools require a live, private, interactive owner chat.";
pub const GLOBAL: &str = "catalog.shopify.com";
const MCP: &str = "/api/ucp/mcp";
const REPLY_LIMIT: usize = 2 * 1024 * 1024;
const REQUEST_TIME: Duration = Duration::from_secs(15);

/// A refusal with words for the bot (`MerchantError`).
pub fn stop(message: &str) -> Error {
    Error::coded("merchant", message)
}

/// Refuses with `message` unless `ok`.
pub fn check(ok: bool, message: &str) -> Result<()> {
    if ok { Ok(()) } else { Err(stop(message)) }
}

/// Refuses with the words for a reply that can't be verified unless `ok`.
pub fn sure(ok: bool) -> Result<()> {
    check(ok, BAD)
}

pub static SHOP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$").expect("a fixed pattern"));
pub static DOMAIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$").expect("a fixed pattern"));
static LOCAL_NAMES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:local|localhost|internal|test|invalid|example|onion|arpa|lan)$").expect("a fixed pattern"));
static SHARED_EDGE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^23\.227\.38\.[0-9]+$").expect("a fixed pattern"));
static JSON_TYPE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^application/json[ \t\n\r\x0b\x0c\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*(?:;|$)")
        .expect("a fixed pattern")
});

/// The network as the storefront layer needs it: the addresses of a name, and one request to a
/// checked address (the name stays for the certificate).
pub trait Pinned: Send + Sync {
    /// The IPv4 addresses of `host`.
    fn lookup<'a>(&'a self, host: &'a str) -> Fut<'a, Result<Vec<String>>>;
    /// Sends `request` to `address` as `host`.
    fn send<'a>(&'a self, host: &'a str, address: &'a str, request: Request) -> Fut<'a, Result<Reply>>;
}

/// The real network.
pub struct Direct;

impl Pinned for Direct {
    fn lookup<'a>(&'a self, host: &'a str) -> Fut<'a, Result<Vec<String>>> {
        Box::pin(async move {
            let found = tokio::net::lookup_host((host, 443)).await.map_err(|error| Error::coded("network_error", error.to_string()))?;
            Ok(found.filter(SocketAddr::is_ipv4).map(|found| found.ip().to_string()).collect())
        })
    }

    fn send<'a>(&'a self, host: &'a str, address: &'a str, request: Request) -> Fut<'a, Result<Reply>> {
        Box::pin(async move {
            let ip: Ipv4Addr = address.parse().map_err(|_| Error::new("Not an address."))?;
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .resolve(host, SocketAddr::new(IpAddr::V4(ip), 443))
                .build()
                .map_err(|error| Error::coded("network_error", error.without_url().to_string()))?;
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| Error::new("Unknown request method."))?;
            let mut builder = client.request(method, &request.url).timeout(request.timeout);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let mut response = builder.send().await.map_err(|error| Error::coded("network_error", error.without_url().to_string()))?;
            let status = response.status().as_u16();
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|error| Error::coded("network_error", error.without_url().to_string()))? {
                if body.len() + chunk.len() > request.max_body {
                    return Err(Error::coded("too_large", "The reply is larger than allowed."));
                }
                body.extend_from_slice(&chunk);
            }
            Ok(Reply { status, headers, body })
        })
    }
}

/// Requests to storefronts and to merchants' own checkouts.
pub struct Net {
    pinned: Arc<dyn Pinned>,
    host: Arc<dyn Host>,
}

impl Net {
    pub fn new(pinned: Arc<dyn Pinned>, host: Arc<dyn Host>) -> Self {
        Self { pinned, host }
    }

    /// The address of a public Shopify storefront, checked. A custom domain counts only on
    /// Shopify's shared edge.
    pub async fn public_address(&self, host: &str, allow_public_host: bool) -> Result<String> {
        check(js::len(host) <= 253 && DOMAIN.is_match(host) && !LOCAL_NAMES.is_match(host), "Use a public Shopify store hostname only.")?;
        let records = self.pinned.lookup(host).await.map_err(|_| stop(BAD))?;
        let fine = |address: &str| {
            address.parse::<Ipv4Addr>().is_ok()
                && !is_private_address(address)
                && (allow_public_host || SHOP.is_match(host) || host == "shop.app" || SHARED_EDGE.is_match(address))
        };
        check(!records.is_empty() && records.iter().all(|address| fine(address)), "Unsupported storefront. Use the store's canonical myshopify.com name.")?;
        Ok(records[0].clone())
    }

    /// One request. `rpc` is a UCP call, `acp` a call of a merchant's own checkout, neither the
    /// storefront's profile.
    pub async fn request(&self, hooks: &Hooks<'_>, host: &str, rpc: Option<&Value>, acp: Option<&Call>) -> Result<Value> {
        let global = host == GLOBAL
            && rpc.is_some()
            && acp.is_none()
            && ["search_catalog", "get_product"].contains(&rpc.map_or("", |rpc| rpc.at("params").text("name").unwrap_or("")));
        if rpc.is_some() {
            check(global || SHOP.is_match(host), BAD)?;
        }
        let address = self.public_address(host, acp.is_some() || global).await?;
        (hooks.active)()?;
        let body = match acp {
            Some(call) => call.body.as_ref().map(js::stringify),
            None => rpc.map(js::stringify),
        };
        let mut headers: Vec<(String, String)> = vec![("Accept".into(), "application/json".into()), ("User-Agent".into(), "Botkins/1.0".into())];
        if let Some(call) = acp {
            check(acp_key(host).as_deref() == Some(call.key.as_str()), BAD)?;
            let token = self.host.vault().get(&call.key).filter(|token| !token.is_empty()).map(Zeroizing::new);
            let token = token.ok_or_else(|| stop("Reconnect this ACP merchant."))?;
            for (name, value) in &call.headers {
                headers.push((name.clone(), value.clone()));
            }
            headers.push(("Authorization".into(), format!("Bearer {}", token.as_str())));
        }
        if let Some(body) = &body {
            headers.push(("Content-Type".into(), "application/json".into()));
            headers.push(("Content-Length".into(), body.len().to_string()));
        }
        if acp.is_some_and(|call| call.complete)
            && let Some(before) = hooks.before
        {
            before()?;
        }
        let path = acp.map_or(if rpc.is_some() { MCP } else { "/.well-known/ucp" }, |call| call.path.as_str());
        let mut request = Request::new(if body.is_some() { "POST" } else { "GET" }, format!("https://{host}{path}")).timeout(REQUEST_TIME);
        request.headers = headers;
        request.max_body = REPLY_LIMIT;
        request.body = body.map(String::into_bytes);
        let sent = tokio::select! {
            sent = self.pinned.send(host, &address, request) => sent,
            () = hooks.cancel.cancelled() => Err(Error::new("The request was stopped.")),
        };
        let reply = match sent {
            Err(error) if error.code() == Some("too_large") => return Err(stop(BAD)),
            other => other?,
        };
        let sent_body = acp.is_some_and(|call| call.body.is_some());
        if reply.status == 429 {
            if acp.is_some() {
                return Err(stop("ACP rate limit. Stop here."));
            }
            let seconds = js::to_number(&json!(reply.header("retry-after").unwrap_or("")));
            let wait = seconds.fract() == 0.0 && seconds > 0.0 && seconds <= 9_007_199_254_740_991.0;
            return Err(stop(&if wait {
                format!("Shopify rate limit. Wait at least {seconds} seconds.")
            } else {
                "Shopify rate limit. Stop and try later.".into()
            }));
        }
        let wanted = if sent_body && acp.is_some_and(|call| !call.complete) { 201 } else { 200 };
        check(
            reply.status == wanted && reply.header("content-type").is_some_and(|kind| JSON_TYPE.is_match(kind)),
            if acp.is_some() { "The ACP merchant refused the request. Stop here." } else { BAD },
        )?;
        (hooks.active)()?;
        serde_json::from_slice(&reply.body).map_err(|_| Error::new("The reply is not JSON."))
    }
}

impl Transport for Net {
    fn send<'a>(&'a self, host: &'a str, call: Call, hooks: &'a Hooks<'a>) -> Fut<'a, Result<Value>> {
        Box::pin(async move { self.request(hooks, host, None, Some(&call)).await })
    }
}
