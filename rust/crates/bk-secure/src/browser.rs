//! Choosing the open browser tab a fill goes to (`desktop/desktop/secure-input.mjs`:
//! `#liveBrowsers`, `#resolveBrowserTarget` and what they stand on), and what the browser crate gives.
//!
//! A value goes only to the tab and origin that were pinned when the person approved. A tab that
//! moved to another origin, or to another subdomain of the same site, is never filled: the error
//! says where it went so the bot can ask again for the right address.

use bk_base::{Json, JsonMut, Map, Result, Value, js, refuse};
use bk_core::{BoxFuture, unavailable};
use bk_credentials::secret::Secret;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{outcome::SecureFailure, text::clean_line};

/// Who a browser call is made for.
#[derive(Clone, Debug, Default)]
pub struct BrowserCall {
    pub bot_id: String,
    pub chat_id: String,
    /// A routine or workflow: no person is there.
    pub unattended: bool,
    /// A team member's turn, not the owner's.
    pub member: bool,
}

/// One input of a page to fill, with the value it gets.
pub struct FillField {
    pub key: String,
    pub name: Option<String>,
    pub id: Option<String>,
    pub selector: Option<String>,
    pub reference: Option<String>,
    pub kind: String,
    pub source: Option<String>,
    pub auto_map: bool,
    pub value: Secret,
}

/// A fill of the tab that was pinned. The browser crate writes it onto the wire.
pub struct FillRequest {
    pub tab_id: Value,
    pub origin: String,
    pub destinations: Option<Vec<String>>,
    pub doc_token: Option<String>,
    pub auto_map: bool,
    pub fields: Vec<FillField>,
    /// `false`, `true` or `{ ref?, selector?, buttonText?, pressEnter? }`.
    pub submit: Value,
    pub allow_local_http: bool,
}

/// A card for a hosted payment form, which only the built-in browser fills and never submits.
pub struct HostedCard {
    pub number: Secret,
    pub cvc: Secret,
    pub exp_month: u32,
    pub exp_year: u32,
}

/// The browser that is connected: Botkins' extension in a person's own browser, and the built-in one.
pub trait Browser: Send + Sync {
    /// The browsers that can be used now, each `{ id, kind, name, profile, connected, enabled, running }`.
    fn list(&self, _call: &BrowserCall) -> BoxFuture<Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
    /// The open tabs of a browser: `{ tabs: [{ id, url, title }] }`.
    fn tabs(&self, _browser: &str, _call: &BrowserCall) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(unavailable("Listing the open tabs")) })
    }
    /// Binds a tab of the built-in browser to its origin and gives the token of its document.
    fn bind_tab(&self, _browser: &str, _tab: i64, _origin: &str, _allow_local_http: bool, _call: &BrowserCall) -> BoxFuture<Result<Option<String>>> {
        Box::pin(async { Ok(None) })
    }
    /// Whether values can be filled into a tab at all.
    fn can_fill(&self) -> bool {
        false
    }
    /// Fills the tab. What comes back is `{ filled, missing, submitted?, submitRefused?, … }`.
    fn secure_fill(&self, _device: &str, _request: FillRequest, _call: &BrowserCall, _cancel: CancellationToken) -> BoxFuture<Result<Value, SecureFailure>> {
        Box::pin(async { Err(SecureFailure::new("The browser bridge is not ready.")) })
    }
    /// Reads a checkout page for a saved card: the processor, the order and its total.
    fn payment_inspect(&self, _device: &str, _request: Value, _call: &BrowserCall) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(unavailable("Reviewing a checkout")) })
    }
    /// Fills the hosted card form the review described, without submitting it.
    fn payment_card_fill(
        &self,
        _device: &str,
        _plan: Value,
        _card: HostedCard,
        _call: &BrowserCall,
        _cancel: CancellationToken,
    ) -> BoxFuture<Result<Value, SecureFailure>> {
        Box::pin(async { Err(SecureFailure::new("The browser bridge is not ready.")) })
    }
}

/// A browser tab a fill is pinned to.
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved {
    pub device_id: String,
    /// "native" (the built-in browser) or "extension".
    pub kind: &'static str,
    pub browser_label: String,
    pub tab_id: Value,
    pub tab_title: String,
    pub origin: String,
    pub doc_token: Option<String>,
}

impl Resolved {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.put("deviceId", self.device_id.as_str());
        out.put("kind", self.kind);
        out.put("browserLabel", self.browser_label.as_str());
        out.put("tabId", self.tab_id.clone());
        out.put("tabTitle", self.tab_title.as_str());
        out.put("origin", self.origin.as_str());
        if let Some(token) = &self.doc_token {
            out.put("docToken", token.as_str());
        }
        Value::Object(out)
    }

    pub fn is_native(&self) -> bool {
        self.kind == "native"
    }
}

/// What looking for a tab found.
#[derive(Clone, Debug, PartialEq)]
pub enum Found {
    One(Resolved),
    /// Several tabs are open on the origin: up to eight, as the bot may name one.
    Ambiguous(Vec<Value>),
}

/// How a tab is looked for.
#[derive(Clone, Copy, Debug, Default)]
pub struct Looking {
    pub allow_ambiguous: bool,
    pub for_use_credential: bool,
    pub allow_local_http: bool,
}

const TWO_LABEL_TLDS: [&str; 18] = [
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "edu.au", "co.jp", "ne.jp", "or.jp", "co.nz", "co.in", "com.br", "com.mx", "com.sg",
    "com.hk", "com.tw",
];

/// The part of a host that a site owns (`registrableDomain` of the secure inputs: a short list of
/// two-label suffixes, and nothing for an address or `localhost`).
fn site_of(hostname: &str) -> String {
    let host = hostname.to_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host);
    let digits = host.split('.').count() == 4 && host.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    if host.is_empty() || host == "localhost" || digits || host.contains(':') {
        return String::new();
    }
    let parts: Vec<&str> = host.split('.').filter(|part| !part.is_empty()).collect();
    if parts.len() < 2 {
        return String::new();
    }
    let last_two = parts[parts.len() - 2..].join(".");
    if parts.len() >= 3 && TWO_LABEL_TLDS.contains(&last_two.as_str()) { parts[parts.len() - 3..].join(".") } else { last_two }
}

/// `new URL(url).origin`, or nothing.
fn url_origin(url: Option<&str>) -> String {
    url.filter(|url| !url.is_empty()).and_then(|url| Url::parse(url).ok()).map_or_else(String::new, |url| url.origin().ascii_serialization())
}

fn is_same_site_other_subdomain(expected: &str, candidate: &str) -> bool {
    if expected.is_empty() || candidate.is_empty() || expected == candidate {
        return false;
    }
    let (Ok(a), Ok(b)) = (Url::parse(expected), Url::parse(candidate)) else { return false };
    if a.scheme() != b.scheme() || a.port() != b.port() || a.host_str() == b.host_str() {
        return false;
    }
    let (site_a, site_b) = (site_of(a.host_str().unwrap_or_default()), site_of(b.host_str().unwrap_or_default()));
    !site_a.is_empty() && site_a == site_b
}

/// What a browser is called to the person.
pub fn browser_label(device: &Value) -> String {
    let name = clean_line(device.text("name"), 80);
    if !name.is_empty() {
        return name;
    }
    let parts: Vec<String> =
        [clean_line(device.text("browser"), 40), clean_line(device.text("profile"), 60)].into_iter().filter(|part| !part.is_empty()).collect();
    let joined = parts.join(" ");
    if !joined.is_empty() {
        return joined;
    }
    let id = clean_line(device.text("id"), 40);
    if id.is_empty() { "Connected browser".to_owned() } else { id }
}

/// The browser a bot named, by id, by name or by profile, when one is meant.
pub fn pick_browser<'a>(browsers: &'a [Value], selector: Option<&str>) -> Option<&'a Value> {
    let query = clean_line(selector, 120);
    if query.is_empty() {
        return None;
    }
    if let Some(found) = browsers.iter().find(|device| device.text("id") == Some(query.as_str())) {
        return Some(found);
    }
    let lower = query.to_lowercase();
    if ["native", "built-in", "built-in chromium", "builtin"].contains(&lower.as_str())
        && let Some(native) = browsers.iter().find(|device| device.text("kind") == Some("native") || device.text("id") == Some("native"))
    {
        return Some(native);
    }
    let of = |device: &Value, key: &str| device.text(key).unwrap_or("").to_lowercase();
    let exact: Vec<&Value> = browsers.iter().filter(|device| of(device, "name") == lower || of(device, "profile") == lower).collect();
    if let [only] = exact.as_slice() {
        return Some(only);
    }
    let partial: Vec<&Value> = browsers.iter().filter(|device| of(device, "name").contains(&lower) || of(device, "profile").contains(&lower)).collect();
    if let [only] = partial.as_slice() { Some(only) } else { None }
}

/// The browsers that can take a fill now, the paired extensions first and the built-in one after.
/// The built-in browser is left out for an unattended turn or a member's.
pub async fn live_browsers(browser: Option<&dyn Browser>, call: &BrowserCall) -> Vec<Value> {
    let Some(browser) = browser else { return Vec::new() };
    let list = browser.list(call).await;
    let eligible = |device: &&Value| {
        device.is_object() && !device.no("connected") && !device.no("enabled") && !(device.text("kind") == Some("native") && (call.unattended || call.member))
    };
    let eligible: Vec<&Value> = list.iter().filter(eligible).collect();
    let (native, extensions): (Vec<&Value>, Vec<&Value>) = eligible.into_iter().partition(|device| device.text("kind") == Some("native"));
    extensions.into_iter().chain(native).cloned().collect()
}

/// Finds the tab of `origin` that the fill goes to. `target` is `{ browser?, tabId? }` as the bot gave it.
pub async fn resolve_browser_target(
    browser: Option<&dyn Browser>,
    origin: &str,
    target: Option<&Map>,
    call: &BrowserCall,
    looking: Looking,
) -> Result<Option<Found>> {
    let live = live_browsers(browser, call).await;
    let target_value = target.map_or(Value::Null, |target| Value::Object(target.clone()));
    if live.is_empty() {
        if target.is_some() {
            refuse!("No connected browser or built-in Chromium is enabled on this host. Connect an extension or enable the built-in browser and try again.");
        }
        return Ok(None);
    }
    let Some(bridge) = browser else { return Ok(None) };
    let mut browsers: Vec<Value> = live.clone();
    if let Some(wanted) = target_value.text("browser") {
        let Some(picked) = pick_browser(&live, Some(wanted)) else {
            let available: Vec<String> = live.iter().map(|device| format!("{} ({})", browser_label(device), device.text("id").unwrap_or_default())).collect();
            refuse!("Could not match browser \"{wanted}\". Available browsers: {}.", available.join(", "));
        };
        browsers = vec![picked.clone()];
    }
    let mut tabs_by_browser: Vec<(Value, Vec<Value>)> = Vec::new();
    for device in &browsers {
        // The built-in browser is not started only to look for tabs nobody asked about.
        if device.text("kind") == Some("native") && device.no("running") && !target_value.has("browser") && !target_value.has("tabId") {
            continue;
        }
        match bridge.tabs(device.text("id").unwrap_or_default(), call).await {
            Ok(answer) => tabs_by_browser.push((device.clone(), answer.list("tabs").to_vec())),
            Err(_) if target_value.has("browser") => refuse!("Could not list tabs in browser \"{}\". Check that the browser is ready.", browser_label(device)),
            Err(_) => {}
        }
    }
    let build = |device: Value, tab: Value| async move {
        let kind = if device.text("kind") == Some("native") { "native" } else { "extension" };
        let tab_id = tab.at("id").clone();
        let mut doc_token = None;
        if kind == "native" {
            doc_token =
                bridge.bind_tab(device.text("id").unwrap_or_default(), tab_id.as_i64().unwrap_or_default(), origin, looking.allow_local_http, call).await?;
        }
        Ok::<_, bk_base::Error>(Found::One(Resolved {
            device_id: device.text("id").unwrap_or_default().to_owned(),
            kind,
            browser_label: browser_label(&device),
            tab_id,
            tab_title: clean_line(tab.text("title"), 140),
            origin: origin.to_owned(),
            doc_token,
        }))
    };
    if target_value.has("tabId") {
        let wanted = target_value.at("tabId");
        let hits: Vec<(&Value, &Value)> =
            tabs_by_browser.iter().flat_map(|(device, tabs)| tabs.iter().filter(|tab| tab.at("id") == wanted).map(move |tab| (device, tab))).collect();
        let tab_number = js::string(wanted);
        match hits.as_slice() {
            [] => refuse!("Tab {tab_number} is not open or not eligible in the connected browser."),
            [(device, tab)] => {
                let tab_origin = url_origin(tab.text("url"));
                if tab_origin != origin {
                    if looking.for_use_credential && !tab_origin.is_empty() {
                        refuse!(
                            "Tab {} redirected to {}. Re-call use_credential with destination: \"{tab_origin}\".",
                            js::string(tab.at("id")),
                            where_it_is(tab, &tab_origin)
                        );
                    }
                    let place = if tab_origin.is_empty() { "another page" } else { tab_origin.as_str() };
                    refuse!("Tab {} is on {place}, not {origin}.", js::string(tab.at("id")));
                }
                return build((*device).clone(), (*tab).clone()).await.map(Some);
            }
            many => {
                let choices: Vec<String> =
                    many.iter().map(|(device, _)| format!("{} ({})", browser_label(device), device.text("id").unwrap_or_default())).collect();
                refuse!("Tab {tab_number} matches more than one browser ({}). Specify target.browser as well.", choices.join(", "));
            }
        }
    }
    let matches: Vec<(&Value, &Value)> = tabs_by_browser
        .iter()
        .flat_map(|(device, tabs)| tabs.iter().filter(|tab| url_origin(tab.text("url")) == origin).map(move |tab| (device, tab)))
        .collect();
    match matches.as_slice() {
        [] => {}
        [(device, tab)] => return build((*device).clone(), (*tab).clone()).await.map(Some),
        many => {
            let candidates: Vec<Value> = many
                .iter()
                .take(8)
                .map(|(device, tab)| {
                    let mut candidate = Map::new();
                    candidate.put("browser", if device.text("kind") == Some("native") { "native".to_owned() } else { browser_label(device) });
                    candidate.put("tabId", tab.at("id").clone());
                    candidate.put("title", clean_line(tab.text("title"), 140));
                    Value::Object(candidate)
                })
                .collect();
            if looking.allow_ambiguous {
                return Ok(Some(Found::Ambiguous(candidates)));
            }
            let choices: Vec<String> = candidates
                .iter()
                .take(6)
                .map(|candidate| {
                    let title = candidate
                        .text("title")
                        .filter(|title| !title.is_empty())
                        .map(|title| format!(" ({})", clean_line(Some(title), 60)))
                        .unwrap_or_default();
                    format!("browser: \"{}\", tabId: {}{title}", candidate.text("browser").unwrap_or_default(), js::string(candidate.at("tabId")))
                })
                .collect();
            refuse!("Multiple open browser tabs match {origin}. Pass target: {{ browser, tabId }} to choose one: {}.", choices.join("; "));
        }
    }
    // A tab that went to another subdomain of the site (linkedin.com to www.linkedin.com) is named, so the bot can ask for it.
    let mut moved: Vec<(&Value, String)> = Vec::new();
    for (_, tabs) in &tabs_by_browser {
        for tab in tabs {
            let tab_origin = url_origin(tab.text("url"));
            if is_same_site_other_subdomain(origin, &tab_origin) {
                moved.push((tab, tab_origin));
            }
        }
    }
    if let [(tab, tab_origin)] = moved.as_slice() {
        let id = js::string(tab.at("id"));
        if looking.for_use_credential {
            refuse!("Tab {id} redirected to {}. Re-call use_credential with destination: \"{tab_origin}\".", where_it_is(tab, tab_origin));
        }
        refuse!("Tab {id} redirected to {}, not {origin}.", where_it_is(tab, tab_origin));
    }
    if target_value.has("browser") {
        refuse!("No open tab on {origin} in {}.", browser_label(&browsers[0]));
    }
    Ok(None)
}

/// `tab.url || origin`.
fn where_it_is(tab: &Value, origin: &str) -> String {
    tab.filled("url").unwrap_or(origin).to_owned()
}
