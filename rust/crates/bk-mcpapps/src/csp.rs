//! The policy a view runs under, and the rules about which tools a view or a model may use.
//!
//! Follows `viewCsp`, `publicHost`, `viewOf` and `visibilityOf` of `desktop/desktop/mcp-apps.mjs`. A view may
//! reach only the https (and, for connections, wss) hosts its server declared, cut to the ones that name a
//! host on the internet.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json};
use regex::Regex;

/// The most origins of each kind a view keeps.
pub const MAX_DOMAINS: usize = 16;

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9.]+$").expect("a fixed pattern"));
static LOCAL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.(local|lan|internal|localhost|home\.arpa|test|invalid)$").expect("a fixed pattern"));
static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r":[0-9]+$").expect("a fixed pattern"));
static HTTPS_ORIGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(https)://(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:[0-9]{1,5})?$").expect("a fixed pattern"));
static CONNECT_ORIGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(https|wss)://(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:[0-9]{1,5})?$").expect("a fixed pattern"));

/// What a view may reach, and the header that says so.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ViewCsp {
    pub resource_domains: Vec<String>,
    pub connect_domains: Vec<String>,
    pub header: String,
}

impl ViewCsp {
    /// As the card keeps it: `{ resourceDomains, connectDomains, header }`.
    pub fn to_value(&self) -> Value {
        json!({ "resourceDomains": self.resource_domains, "connectDomains": self.connect_domains, "header": self.header })
    }
}

/// Whether an origin names a host on the internet: not an address, not a name that only means something on this
/// network, and a wildcard only under a name of at least two labels (never `https://*.co.uk` or `https://*.com`).
fn public_host(origin: &str) -> bool {
    let host = origin.split("://").nth(1).unwrap_or("");
    let host = PORT.replace(host, "");
    let name = host.strip_prefix("*.").unwrap_or(&host);
    if ADDRESS.is_match(name) || LOCAL_NAME.is_match(name) || name == "localhost" {
        return false;
    }
    let labels: Vec<&str> = name.split('.').collect();
    if host.starts_with("*.") && (labels.len() < 2 || (labels.len() == 2 && js::len(labels[0]) <= 3 && js::len(labels[1]) <= 3)) {
        return false;
    }
    labels.len() >= 2
}

/// The origins of a declared list that a view may keep, in order, at most [`MAX_DOMAINS`].
fn origins(list: &Value, shape: &Regex) -> Vec<String> {
    let kept: Vec<String> = list
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(Value::as_str)
        .filter(|item| js::len(item) <= 200)
        .map(|item| js::trim(item).trim_end_matches('/').to_lowercase())
        .filter(|item| shape.is_match(item) && public_host(item))
        .map(|item| drop_default_port(&item))
        .take(MAX_DOMAINS)
        .collect();
    let mut once: Vec<String> = Vec::with_capacity(kept.len());
    for item in kept {
        if !once.contains(&item) {
            once.push(item);
        }
    }
    once
}

/// `https://host:443` is `https://host`, and so is `wss://host:443`.
fn drop_default_port(origin: &str) -> String {
    let secure = origin.starts_with("https://") || origin.starts_with("wss://");
    match origin.strip_suffix(":443") {
        Some(rest) if secure && rest.split("://").nth(1).is_some_and(|host| !host.is_empty() && !host.contains('/')) => rest.to_owned(),
        _ => origin.to_owned(),
    }
}

/// The view's content security policy: what the server declared, cut to what Botkins allows. Scripts and styles
/// may be inline, and maps and 3D views may compile code and start workers they made themselves. There are no nested
/// frames, no forms sent anywhere and no base URL.
pub fn view_csp(declared: &Value) -> ViewCsp {
    let resource_domains = origins(declared.at("resourceDomains"), &HTTPS_ORIGIN);
    let connect_domains = origins(declared.at("connectDomains"), &CONNECT_ORIGIN);
    let from = |base: &str| std::iter::once(base).chain(resource_domains.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
    let header = [
        "default-src 'none'".to_owned(),
        format!("script-src {}", from("'unsafe-inline' 'unsafe-eval' blob:")),
        format!("worker-src {}", from("blob:")),
        format!("style-src {}", from("'unsafe-inline'")),
        format!("img-src {}", from("data: blob:")),
        format!("font-src {}", from("data:")),
        format!("media-src {}", from("data: blob:")),
        format!("connect-src {}", if connect_domains.is_empty() { "'none'".to_owned() } else { connect_domains.join(" ") }),
        "form-action 'none'".to_owned(),
        "base-uri 'none'".to_owned(),
        "frame-src 'none'".to_owned(),
        "object-src 'none'".to_owned(),
        "sandbox allow-scripts".to_owned(),
    ]
    .join("; ");
    ViewCsp { resource_domains, connect_domains, header }
}

/// The view a tool declares: its `ui://` address.
pub fn view_of(tool: &Value) -> Option<String> {
    bk_mcp::hub::view_of(tool)
}

/// Who may call a tool: the model, the view, or both (the default).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Visibility {
    pub model: bool,
    pub app: bool,
}

/// Who a tool says may call it.
pub fn visibility_of(tool: &Value) -> Visibility {
    let list = tool.at("_meta").at("ui").at("visibility");
    let valid: Vec<&str> =
        list.as_array().map(Vec::as_slice).unwrap_or_default().iter().filter_map(Value::as_str).filter(|item| matches!(*item, "model" | "app")).collect();
    if valid.is_empty() { Visibility { model: true, app: true } } else { Visibility { model: valid.contains(&"model"), app: valid.contains(&"app") } }
}

/// An origin as scheme, host (with a leading `*.` for a wildcard) and port (empty when there is none).
fn origin_parts(origin: &str) -> (&str, &str, &str) {
    let (scheme, host) = origin.split_once("://").unwrap_or((origin, ""));
    match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()) => (scheme, name, port),
        _ => (scheme, host, ""),
    }
}

/// Whether an address is within one of the origins: the same scheme, port and host, a wildcard standing for any name under it.
pub fn within<S: AsRef<str>>(origins: impl IntoIterator<Item = S>, address: &str) -> bool {
    let Ok(url) = url::Url::parse(address) else { return false };
    let port = url.port().map(|port| port.to_string()).unwrap_or_default();
    let hostname = url.host_str().unwrap_or_default().to_lowercase();
    origins.into_iter().any(|origin| {
        let (scheme, name, wanted) = origin_parts(origin.as_ref());
        if url.scheme() != scheme || port != wanted {
            return false;
        }
        match name.strip_prefix("*.") {
            Some(suffix) => hostname.ends_with(&format!(".{suffix}")) && js::len(&hostname) > js::len(name) - 1,
            None => hostname == name.to_lowercase(),
        }
    })
}
