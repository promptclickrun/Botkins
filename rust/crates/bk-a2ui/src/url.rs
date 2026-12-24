//! Which links a card may carry and open. The spelling of an address is checked before any URL
//! parser can repair it (controls, credentials, empty ports and numeric hosts are all refused), then
//! the host's own policy may narrow what is left but never widen it. Follows `a2ui-url.mjs`.

use std::sync::{Arc, LazyLock};

use bk_base::js;
use regex::Regex;
use serde_json::{Value, json};

use crate::util::Map;

use crate::util::{A2uiError, Result};

/// Where a link is used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UrlContext {
    Media,
    Navigation,
    Embed,
}

impl UrlContext {
    pub const ALL: [UrlContext; 3] = [UrlContext::Media, UrlContext::Navigation, UrlContext::Embed];

    pub fn as_str(self) -> &'static str {
        match self {
            UrlContext::Media => "media",
            UrlContext::Navigation => "navigation",
            UrlContext::Embed => "embed",
        }
    }

    /// The context a name stands for; none for any other name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|context| context.as_str() == name)
    }
}

/// The host's own say over links: it may drop a link or rewrite it, never allow what the baseline refuses.
pub trait UrlPolicy: Send + Sync {
    /// The link to use, or none to block it.
    fn sanitize(&self, raw: &str, context: UrlContext) -> Option<String>;
}

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($source).expect("fixed pattern"));
    };
}

pattern!(UNSAFE, r"[\p{White_Space}\p{Cf}\p{Cc}\\]");
pattern!(RASTER, r"^(?i-u:data:image/(?:png|jpeg|jpg|webp|gif);base64,)[A-Za-z0-9+/=]+$");
pattern!(LOCAL_MEDIA, r"^(?i-u:(?:/(?:media|artifacts|api/media)/|http://(?:127\.0\.0\.1|localhost)(?::[0-9]+)?/(?:media|artifacts|api/media|files)/))");
pattern!(AUTHORITY, r"^(\[[0-9a-fA-F:.]+\]|[^:/?#@\[\]]+)(?::(0|[1-9][0-9]{0,4}))?$");
pattern!(WEB, r"^(?i-u:(https?)://)([^/?#]+)");
pattern!(HTTPS, r"^(?i-u:https:)");
pattern!(SCHEME, r"^[A-Za-z][A-Za-z0-9+.\-]*:");
pattern!(DATA_TYPE, r"^(?i-u:data:)([!$%&'*+.^_`|~A-Za-z0-9\-]+/[!$%&'*+.^_`|~A-Za-z0-9\-]+)(?:;[^#,]*)?,");
pattern!(SPACE_LINK, r"^(?i-u:botkins://space/)([^/?#]+)(?:\?(?i-u:panel=)([^&#]+))?$");
pattern!(MEDIA_LINK, r"^(?i-u:botkins-media://[a-z0-9._~-]+)(?:[/?#]|$)");
pattern!(TRAVERSAL, r"(?i-u:\.\.|%2e|%2f|%5c|%25)");
pattern!(INTERNAL_LINK, r"^(?i-u:(?:data:image/|botkins://space/|botkins-media://))");
pattern!(NUMERIC_LABEL, r"^(?i-u:(?:[0-9]+|0x[0-9a-f]*))$");
pattern!(OCTET, r"^(?:0|[1-9][0-9]{0,2})$");
pattern!(BAD_HOST_CHAR, r"[^\x21-\x7e]|[#%/:<>?@\[\\\]^|]");
pattern!(DOTTED_QUAD, r"^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$");
pattern!(RESERVED_NAME, r"(?:^|\.)(?:localhost|local|localdomain|internal|lan|home|home\.arpa|corp|intranet)$");
pattern!(PUBLIC_V6, r"^\[[23][0-9a-f]{3}:");
pattern!(HOST_RULE_BAD, r"[*%]|\.(?::[0-9]+)?$");
pattern!(SPACE_BAD, r"[/\\\p{Cc}\p{Cf}]");
pattern!(PANEL_BAD, r"[\p{Cc}\p{Cf}]");

fn is_unsafe(raw: &str) -> bool {
    UNSAFE.is_match(raw)
}

/// A host and the port the address gave, if it gave one.
struct Authority {
    host: String,
    port: Option<String>,
}

/// The canonical host and the port a person wrote. `URL.host` alone loses the difference between a
/// default port and none.
fn parse_authority(authority: &str) -> Option<Authority> {
    let parts = AUTHORITY.captures(authority)?;
    let port = parts.get(2).map(|port| port.as_str().to_owned());
    if port.as_deref().and_then(|port| port.parse::<u32>().ok()).is_some_and(|port| port > 65535) {
        return None;
    }
    let mut host = parts[1].to_owned();
    if !host.starts_with('[') {
        host = js::decode_component(&host)?;
        if BAD_HOST_CHAR.is_match(&host) {
            return None;
        }
        if host.ends_with('.') {
            host.pop();
        }
        let labels: Vec<&str> = host.split('.').collect();
        if labels.contains(&"") {
            return None;
        }
        let last = labels.last().copied().unwrap_or("");
        if NUMERIC_LABEL.is_match(last)
            && (labels.len() != 4 || labels.iter().any(|label| !OCTET.is_match(label) || label.parse::<u32>().is_ok_and(|n| n > 255)))
        {
            return None;
        }
    }
    // The URL parser validates a literal IPv6 address and compresses it, IPv4-mapped ones included.
    // It must never repair an ambiguous address.
    let parsed = url::Url::parse(&format!("https://{host}/")).ok()?;
    Some(Authority { host: parsed.host_str()?.to_lowercase(), port })
}

/// A web address cut into parts.
struct WebAddress {
    host: String,
    port: String,
    default_port: &'static str,
}

fn web_address(raw: &str) -> Option<WebAddress> {
    let parts = WEB.captures(raw)?;
    let parsed = parse_authority(&parts[2])?;
    let scheme = parts[1].to_ascii_lowercase();
    let default_port = if scheme == "https" { "443" } else { "80" };
    Some(WebAddress { host: parsed.host, port: parsed.port.unwrap_or_else(|| default_port.to_owned()), default_port })
}

/// What a log may say of a link: never an unknown scheme, credentials, path, query or data.
pub fn redact_a2ui_url(raw: &Value) -> String {
    let Some(text) = raw.as_str() else { return "relative".into() };
    let Some(found) = SCHEME.find(text) else { return "relative".into() };
    let scheme = found.as_str().to_ascii_lowercase();
    if scheme == "http:" || scheme == "https:" {
        return match (!is_unsafe(text)).then(|| web_address(text)).flatten() {
            Some(addr) => format!("{scheme}//{}{}", addr.host, if addr.port == addr.default_port { String::new() } else { format!(":{}", addr.port) }),
            None => scheme,
        };
    }
    if scheme == "data:" {
        return match (!is_unsafe(text)).then(|| DATA_TYPE.captures(text)).flatten() {
            Some(found) => format!("data:{}", found[1].to_ascii_lowercase()),
            None => scheme,
        };
    }
    if ["javascript:", "vbscript:", "file:", "blob:", "ftp:", "mailto:", "tel:"].contains(&scheme.as_str()) { scheme } else { "other:".into() }
}

/// A link into a space of this app, with its panel if it names one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceLink {
    pub space: String,
    pub panel: Option<String>,
}

impl SpaceLink {
    /// `{space}` or `{space, panel}`.
    pub fn to_value(&self) -> Value {
        match &self.panel {
            Some(panel) => json!({ "space": self.space, "panel": panel }),
            None => json!({ "space": self.space }),
        }
    }
}

/// The only link grammar for going inside the app. Whether the person may open that space is decided elsewhere.
pub fn parse_space_deep_link(raw: &Value) -> Option<SpaceLink> {
    let raw = raw.as_str()?;
    if js::len(raw) > 2048 || is_unsafe(raw) {
        return None;
    }
    let parts = SPACE_LINK.captures(raw)?;
    let space = js::decode_component(&parts[1])?;
    let panel = match parts.get(2) {
        Some(panel) => Some(js::decode_component(&panel.as_str().replace('+', " "))?),
        None => None,
    };
    if space.is_empty() || space != js::trim(&space) || space == "." || space == ".." || SPACE_BAD.is_match(&space) {
        return None;
    }
    if let Some(panel) = panel.as_ref().filter(|panel| !panel.is_empty())
        && (panel != js::trim(panel) || PANEL_BAD.is_match(panel))
    {
        return None;
    }
    Some(SpaceLink { space, panel: panel.filter(|panel| !panel.is_empty()) })
}

/// What a link is checked for besides its spelling.
#[derive(Clone, Copy, Default)]
pub struct UrlOptions<'a> {
    pub policy: Option<&'a dyn UrlPolicy>,
    pub allow_data_image: bool,
    pub allow_deep_link: bool,
}

fn baseline(raw: &str, context: UrlContext, allow_data_image: bool, allow_deep_link: bool) -> bool {
    if raw.is_empty() || js::len(raw) > 4096 || is_unsafe(raw) {
        return false;
    }
    if HTTPS.is_match(raw) {
        return web_address(raw).is_some();
    }
    if context == UrlContext::Navigation {
        return allow_deep_link && parse_space_deep_link(&Value::String(raw.to_owned())).is_some();
    }
    if context != UrlContext::Media {
        return false;
    }
    if allow_data_image {
        return RASTER.is_match(raw);
    }
    // Only inline audio and video use this app's own transport. These are not general relative
    // links, and they may not be turned into outside navigation.
    let path = raw.split(['?', '#']).next().unwrap_or("");
    if TRAVERSAL.is_match(path) {
        return false;
    }
    if MEDIA_LINK.is_match(raw) {
        return true;
    }
    LOCAL_MEDIA.is_match(raw) && (raw.starts_with('/') || web_address(raw).is_some())
}

/// The link to use, or none when it is refused. The host's policy can narrow or rewrite, never opt
/// out of the baseline.
pub fn apply_a2ui_url_policy(raw: &Value, context: UrlContext, options: UrlOptions<'_>) -> Option<String> {
    let text = raw.as_str()?;
    if !baseline(text, context, options.allow_data_image, options.allow_deep_link) {
        return None;
    }
    let Some(policy) = options.policy else { return Some(text.to_owned()) };
    let result = policy.sanitize(text, context)?;
    (result == text || baseline(&result, context, options.allow_data_image, options.allow_deep_link)).then_some(result)
}

/// Whether a link may be followed (or, with `allow_data_image`, shown as an image).
pub fn is_safe_a2ui_url(raw: &Value, allow_data_image: bool, allow_deep_link: bool) -> bool {
    let context = if allow_data_image { UrlContext::Media } else { UrlContext::Navigation };
    raw.as_str().is_some_and(|raw| baseline(raw, context, allow_data_image, allow_deep_link))
}

/// Whether a link may be played as media.
pub fn is_safe_a2ui_media_url(raw: &Value) -> bool {
    raw.as_str().is_some_and(|raw| baseline(raw, UrlContext::Media, false, false))
}

/// Whether a link is an https address on the public internet. Recipes have always required one.
pub fn is_safe_public_https_url(raw: &Value) -> bool {
    let Some(text) = raw.as_str() else { return false };
    if !baseline(text, UrlContext::Navigation, false, false) || js::len(text) > 2048 {
        return false;
    }
    let Some(address) = web_address(text) else { return false };
    let host = address.host;
    if host.starts_with('[') {
        return PUBLIC_V6.is_match(&host);
    }
    if !host.contains('.') || RESERVED_NAME.is_match(&host) {
        return false;
    }
    if !DOTTED_QUAD.is_match(&host) {
        return true;
    }
    let parts: Vec<f64> = host.split('.').map(js::parse_number).collect();
    let (a, b) = (parts[0], parts[1]);
    !(a == 0.0
        || a == 10.0
        || a == 127.0
        || a >= 224.0
        || (a == 169.0 && b == 254.0)
        || (a == 172.0 && (16.0..=31.0).contains(&b))
        || (a == 192.0 && b == 168.0)
        || (a == 100.0 && (64.0..=127.0).contains(&b))
        || (a == 198.0 && (b == 18.0 || b == 19.0)))
}

/// What a person may be told when a link was blocked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UrlIssue {
    pub context: UrlContext,
    pub severity: &'static str,
    pub surface_id: Option<String>,
    pub message: String,
}

impl UrlIssue {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("code".into(), "URL_BLOCKED".into());
        out.insert("context".into(), self.context.as_str().into());
        out.insert("severity".into(), self.severity.into());
        if let Some(surface_id) = &self.surface_id {
            out.insert("surfaceId".into(), surface_id.clone().into());
        }
        out.insert("message".into(), self.message.clone().into());
        Value::Object(out)
    }
}

/// A local diagnostic for a blocked link. It never holds the link itself.
pub fn a2ui_url_issue(raw: &Value, context: UrlContext, severity: &'static str, surface_id: Option<&str>) -> UrlIssue {
    UrlIssue { context, severity, surface_id: surface_id.map(str::to_owned), message: format!("Blocked {} URL: {}", context.as_str(), redact_a2ui_url(raw)) }
}

/// Says a blocked link to the host's callback, or to the log when it has none. Diagnostics must not
/// stop a card from showing.
pub fn report_a2ui_url_issue(issue: &UrlIssue, callback: Option<&dyn Fn(&UrlIssue)>) {
    match callback {
        Some(callback) => callback(issue),
        None => tracing::warn!("URL_BLOCKED {}", issue.message),
    }
}

/// How a link is opened.
#[derive(Clone, Copy)]
pub struct OpenUrlOptions<'a> {
    pub policy: Option<&'a dyn UrlPolicy>,
    pub on_url_blocked: Option<&'a dyn Fn(&UrlIssue)>,
    pub surface_id: Option<&'a str>,
    /// Whether a link into a space of the app is allowed. It is, unless said otherwise.
    pub allow_deep_link: bool,
}

impl Default for OpenUrlOptions<'_> {
    fn default() -> Self {
        Self { policy: None, on_url_blocked: None, surface_id: None, allow_deep_link: true }
    }
}

/// Why a link could not be opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UrlError {
    pub code: &'static str,
    pub message: String,
}

impl UrlError {
    pub fn to_value(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
    }
}

/// The link to open, or why not. Shared by a person's tap and by a renderer's call after it.
pub fn check_a2ui_open_url(raw: &Value, options: OpenUrlOptions<'_>) -> std::result::Result<String, UrlError> {
    if !raw.is_string() {
        return Err(UrlError { code: "INVALID_ARGS", message: "openUrl requires a string URL.".into() });
    }
    let url = apply_a2ui_url_policy(
        raw,
        UrlContext::Navigation,
        UrlOptions { policy: options.policy, allow_data_image: false, allow_deep_link: options.allow_deep_link },
    );
    if let Some(url) = url {
        return Ok(url);
    }
    let issue = a2ui_url_issue(raw, UrlContext::Navigation, "error", options.surface_id);
    let error = UrlError { code: "EXECUTION_ERROR", message: issue.message.clone() };
    report_a2ui_url_issue(&issue, options.on_url_blocked);
    Err(error)
}

/// How a host rewrites a link its policy allows; none to block it.
pub type Rewrite = Box<dyn Fn(&str) -> Option<String> + Send + Sync>;

struct HostRule {
    host: String,
    port: Option<String>,
    wildcard: bool,
}

impl HostRule {
    fn parse(entry: &str) -> Result<Self> {
        let wildcard = entry.starts_with("*.");
        let suffix = if wildcard { &entry[2..] } else { entry };
        let parsed = (!HOST_RULE_BAD.is_match(suffix) && !is_unsafe(suffix)).then(|| parse_authority(suffix)).flatten();
        match parsed {
            Some(parsed) if !(wildcard && (!parsed.host.contains('.') || DOTTED_QUAD.is_match(&parsed.host))) => {
                Ok(Self { host: parsed.host, port: parsed.port, wildcard })
            }
            _ => Err(A2uiError::new("Invalid A2UI URL allowlist host or port.")),
        }
    }

    fn matches(&self, host: &str, port: &str) -> bool {
        self.port.as_deref().is_none_or(|wanted| wanted == port) && if self.wildcard { host.ends_with(&format!(".{}", self.host)) } else { host == self.host }
    }
}

/// What a host may allow, by context, and how it may rewrite a link it allows.
#[derive(Default)]
pub struct HostUrlPolicyOptions {
    pub media: Vec<String>,
    pub navigation: Vec<String>,
    pub embed: Vec<String>,
    pub rewrite_media: Option<Rewrite>,
    pub rewrite_navigation: Option<Rewrite>,
    pub rewrite_embed: Option<Rewrite>,
}

/// A policy made from the hosts a person's setup allows. A context left out allows no network host.
pub struct HostUrlPolicy {
    contexts: Vec<(UrlContext, Vec<HostRule>, Option<Rewrite>)>,
}

impl HostUrlPolicy {
    /// Trusted host configuration only. An entry that isn't a host (or a `*.` suffix) with an optional port is refused.
    pub fn new(options: HostUrlPolicyOptions) -> Result<Self> {
        let HostUrlPolicyOptions { media, navigation, embed, rewrite_media, rewrite_navigation, rewrite_embed } = options;
        let mut contexts = Vec::new();
        for (context, hosts, rewrite) in
            [(UrlContext::Media, media, rewrite_media), (UrlContext::Navigation, navigation, rewrite_navigation), (UrlContext::Embed, embed, rewrite_embed)]
        {
            let rules = hosts.iter().map(|entry| HostRule::parse(entry)).collect::<Result<Vec<_>>>()?;
            contexts.push((context, rules, rewrite));
        }
        Ok(Self { contexts })
    }
}

impl UrlPolicy for HostUrlPolicy {
    fn sanitize(&self, raw: &str, context: UrlContext) -> Option<String> {
        let (_, rules, rewrite) = self.contexts.iter().find(|(known, _, _)| *known == context)?;
        let denied = match web_address(raw) {
            Some(addr) => !rules.iter().any(|rule| rule.matches(&addr.host, &addr.port)),
            None => !INTERNAL_LINK.is_match(raw),
        };
        if denied {
            return None;
        }
        match rewrite {
            Some(rewrite) => rewrite(raw),
            None => Some(raw.to_owned()),
        }
    }
}

/// A recipe's links: bindings can change after a recipe is expanded, so neither a person's edit nor
/// a host's rewrite may turn a recipe link into an internal destination.
pub struct RecipeUrlPolicy {
    inner: Option<Arc<dyn UrlPolicy>>,
}

impl RecipeUrlPolicy {
    pub fn new(inner: Option<Arc<dyn UrlPolicy>>) -> Self {
        Self { inner }
    }
}

impl UrlPolicy for RecipeUrlPolicy {
    fn sanitize(&self, raw: &str, context: UrlContext) -> Option<String> {
        let public = |link: &str| is_safe_public_https_url(&Value::String(link.to_owned()));
        if context == UrlContext::Navigation && !public(raw) {
            return None;
        }
        let result = match &self.inner {
            Some(inner) => inner.sanitize(raw, context),
            None => Some(raw.to_owned()),
        };
        if context != UrlContext::Navigation || result.as_deref().is_some_and(public) { result } else { None }
    }
}
