//! Which site a saved credential belongs to (`mobile/link-host/domain-match.mjs`).
//!
//! Two operations that are kept apart on purpose. Discovery ([`site_match_score`], [`registrable_domain`])
//! matches a page against the saved websites by registrable domain, so `www.example.com` finds a login
//! saved for `example.com` but `evil-example.com` and `example.com.evil.com` don't, and tenants of a
//! shared host (`*.github.io`) stay apart. Pinning ([`pin_origin`], [`origin_matches`]) is exact
//! scheme, ASCII host and port, used for standing grants and filling.

use std::net::IpAddr;

use bk_base::{Value, js};
use url::Url;

/// Common multi-label public suffixes and shared hosting platforms where each tenant owns one label below.
const MULTI_LABEL_SUFFIXES: &[&str] = &[
    // Country-code second-level domains
    "co.uk",
    "org.uk",
    "gov.uk",
    "ac.uk",
    "me.uk",
    "net.uk",
    "ltd.uk",
    "plc.uk",
    "sch.uk",
    "com.au",
    "net.au",
    "org.au",
    "edu.au",
    "gov.au",
    "asn.au",
    "id.au",
    "co.nz",
    "net.nz",
    "org.nz",
    "govt.nz",
    "ac.nz",
    "geek.nz",
    "gen.nz",
    "co.jp",
    "ne.jp",
    "or.jp",
    "ac.jp",
    "go.jp",
    "ed.jp",
    "gr.jp",
    "com.br",
    "net.br",
    "org.br",
    "gov.br",
    "edu.br",
    "art.br",
    "com.mx",
    "org.mx",
    "gob.mx",
    "edu.mx",
    "net.mx",
    "co.in",
    "net.in",
    "org.in",
    "gov.in",
    "ac.in",
    "edu.in",
    "res.in",
    "co.za",
    "org.za",
    "gov.za",
    "ac.za",
    "net.za",
    "web.za",
    "co.kr",
    "or.kr",
    "ne.kr",
    "go.kr",
    "ac.kr",
    "re.kr",
    "com.sg",
    "net.sg",
    "org.sg",
    "gov.sg",
    "edu.sg",
    "com.hk",
    "net.hk",
    "org.hk",
    "gov.hk",
    "edu.hk",
    "com.tw",
    "net.tw",
    "org.tw",
    "gov.tw",
    "edu.tw",
    "com.cn",
    "net.cn",
    "org.cn",
    "gov.cn",
    "edu.cn",
    "com.tr",
    "net.tr",
    "org.tr",
    "gov.tr",
    "edu.tr",
    "com.ar",
    "net.ar",
    "org.ar",
    "gob.ar",
    "edu.ar",
    "com.co",
    "net.co",
    "org.co",
    "gov.co",
    "edu.co",
    "com.pe",
    "net.pe",
    "org.pe",
    "gob.pe",
    "edu.pe",
    "com.ua",
    "net.ua",
    "org.ua",
    "gov.ua",
    "edu.ua",
    "com.pl",
    "net.pl",
    "org.pl",
    "gov.pl",
    "edu.pl",
    "co.il",
    "org.il",
    "gov.il",
    "ac.il",
    "net.il",
    "co.id",
    "or.id",
    "ac.id",
    "go.id",
    "web.id",
    "com.my",
    "net.my",
    "org.my",
    "gov.my",
    "edu.my",
    "com.ph",
    "net.ph",
    "org.ph",
    "gov.ph",
    "edu.ph",
    "com.vn",
    "net.vn",
    "org.vn",
    "gov.vn",
    "edu.vn",
    "com.eg",
    "net.eg",
    "org.eg",
    "gov.eg",
    "edu.eg",
    "com.ng",
    "net.ng",
    "org.ng",
    "gov.ng",
    "edu.ng",
    "com.pk",
    "net.pk",
    "org.pk",
    "gov.pk",
    "edu.pk",
    "com.sa",
    "net.sa",
    "org.sa",
    "gov.sa",
    "edu.sa",
    "com.es",
    "nom.es",
    "org.es",
    "gob.es",
    "edu.es",
    "co.th",
    "or.th",
    "ac.th",
    "go.th",
    "in.th",
    "com.fr",
    "asso.fr",
    "gouv.fr",
    // Shared multi-tenant hosting suffixes (public suffix list private section)
    "github.io",
    "gitlab.io",
    "netlify.app",
    "vercel.app",
    "pages.dev",
    "workers.dev",
    "herokuapp.com",
    "appspot.com",
    "azurewebsites.net",
    "cloudfront.net",
    "fly.dev",
    "render.com",
    "onrender.com",
    "railway.app",
    "web.app",
    "firebaseapp.com",
    "s3.amazonaws.com",
    "amazonaws.com",
    "myshopify.com",
    "blogspot.com",
    "wordpress.com",
    "zendesk.com",
    "okta.com",
    "auth0.com",
    "us.auth0.com",
    "eu.auth0.com",
];

/// A web address that passed [`parse_web_url`].
#[derive(Clone, Debug)]
pub struct WebUrl(Url);

impl WebUrl {
    /// `url.hostname`: an IPv6 address keeps its brackets.
    pub fn hostname(&self) -> &str {
        self.0.host_str().unwrap_or("")
    }
    /// `url.origin`.
    pub fn origin(&self) -> String {
        self.0.origin().ascii_serialization()
    }
    /// `url.protocol`: "https:".
    pub fn protocol(&self) -> String {
        format!("{}:", self.0.scheme())
    }
    /// `url.href`.
    pub fn href(&self) -> &str {
        self.0.as_str()
    }
}

/// Options of [`parse_web_url`].
#[derive(Clone, Copy, Default)]
pub struct ParseOptions {
    pub allow_http: bool,
    pub allow_bare_host: bool,
}

/// Whether the text begins with a scheme and its colon: `^[a-z][a-z0-9+.-]*:`.
fn begins_with_scheme(text: &str) -> bool {
    let mut chars = text.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    for c in chars {
        match c {
            ':' => return true,
            c if c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-') => {}
            _ => return false,
        }
    }
    false
}

fn has_scheme_with_slashes(text: &str) -> bool {
    text.find(':').is_some_and(|at| begins_with_scheme(&text[..=at]) && text[at + 1..].starts_with("//"))
}

/// Strips the brackets of an IPv6 literal and the dots after a host name; lower case.
fn bare_host(hostname: &str) -> String {
    let host = js::trim(hostname).to_lowercase();
    let host = host.trim_end_matches('.');
    match host.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        Some(inner) => inner.to_owned(),
        None => host.to_owned(),
    }
}

fn is_ip(host: &str) -> bool {
    host.parse::<IpAddr>().is_ok()
}

/// A web address or bare host as a URL (a bare host is taken as `https://`). Nothing for other
/// schemes, an address with a name or password in it, or no host.
pub fn parse_web_url(input: &str, options: ParseOptions) -> Option<WebUrl> {
    let raw = js::trim(input);
    if raw.is_empty() || raw.chars().any(js::is_space) {
        return None;
    }
    let mut candidate = raw.to_owned();
    if !has_scheme_with_slashes(&candidate) {
        if !options.allow_bare_host || begins_with_scheme(&candidate) {
            return None; // javascript:, data:, chrome-extension:, and the like
        }
        candidate = format!("https://{candidate}");
    }
    let parsed = Url::parse(&candidate).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some_and(|password| !password.is_empty()) {
        return None;
    }
    if parsed.scheme() != "https" && !(options.allow_http && parsed.scheme() == "http") {
        return None;
    }
    parsed.host_str().filter(|host| !host.is_empty())?;
    Some(WebUrl(parsed))
}

/// The exact origin (`scheme://ascii-host[:port]`) a grant is pinned to. Only `https:`, and with
/// `allow_local_http` also `http:` on localhost.
pub fn pin_origin(input: &str, allow_local_http: bool) -> Option<String> {
    let parsed = parse_web_url(input, ParseOptions { allow_http: allow_local_http, allow_bare_host: false })?;
    if parsed.0.scheme() == "http" {
        let host = bare_host(parsed.hostname());
        if host != "localhost" && host != "127.0.0.1" && host != "::1" {
            return None;
        }
    }
    Some(parsed.origin())
}

/// Whether two addresses have the same pinned origin.
pub fn origin_matches(actual_url: &str, pinned_origin: &str, allow_local_http: bool) -> bool {
    match (pin_origin(actual_url, allow_local_http), pin_origin(pinned_origin, allow_local_http)) {
        (Some(actual), Some(expected)) => actual == expected,
        _ => false,
    }
}

/// The registrable domain (eTLD+1) of a host name or address. An IP address and `localhost` are
/// their own, so they never match another host.
pub fn registrable_domain(input: &str) -> Option<String> {
    let raw = js::trim(input);
    if raw.is_empty() {
        return None;
    }
    let parsed = parse_web_url(raw, ParseOptions { allow_http: true, allow_bare_host: true })?;
    let host = bare_host(parsed.hostname());
    if host.is_empty() {
        return None;
    }
    if host == "localhost" || is_ip(&host) {
        return Some(host);
    }
    let labels: Vec<&str> = host.split('.').filter(|label| !label.is_empty()).collect();
    if labels.len() < 2 {
        return None;
    }
    let last = |count: usize| labels[labels.len() - count..].join(".");
    let known = |suffix: String| MULTI_LABEL_SUFFIXES.contains(&suffix.as_str());
    // Three-label private suffixes first (s3.amazonaws.com, us.auth0.com), then two.
    if labels.len() >= 4 && known(last(3)) {
        return Some(last(4));
    }
    if labels.len() >= 3 && known(last(2)) {
        return Some(last(3));
    }
    if known(last(2)) {
        return None; // a bare public suffix such as "co.uk" is not a site
    }
    Some(last(2))
}

/// Hosting, tunnel and account services where every customer has a name below the same domain, or a
/// part of one. A lasting choice for one of these names never covers another: they belong to others.
const SHARED_HOSTS: &[&str] = &[
    "github.io",
    "github.dev",
    "githubpreview.dev",
    "gitlab.io",
    "netlify.app",
    "vercel.app",
    "now.sh",
    "pages.dev",
    "workers.dev",
    "r2.dev",
    "trycloudflare.com",
    "cloudflarestorage.com",
    "herokuapp.com",
    "appspot.com",
    "run.app",
    "cloudfunctions.net",
    "web.app",
    "firebaseapp.com",
    "firebaseio.com",
    "googleusercontent.com",
    "azurewebsites.net",
    "azurestaticapps.net",
    "azurecontainerapps.io",
    "azurefd.net",
    "azure-api.net",
    "azure.com",
    "windows.net",
    "cloudfront.net",
    "amazonaws.com",
    "awsapprunner.com",
    "amplifyapp.com",
    "on.aws",
    "fly.dev",
    "render.com",
    "onrender.com",
    "railway.app",
    "ondigitalocean.app",
    "digitaloceanspaces.com",
    "linodeobjects.com",
    "backblazeb2.com",
    "supabase.co",
    "supabase.in",
    "neon.tech",
    "convex.cloud",
    "convex.site",
    "hf.space",
    "huggingface.cloud",
    "modal.run",
    "runpod.net",
    "proxy.runpod.net",
    "replit.app",
    "replit.dev",
    "repl.co",
    "glitch.me",
    "deno.dev",
    "val.run",
    "csb.app",
    "stackblitz.io",
    "webcontainer.io",
    "gitpod.io",
    "pythonanywhere.com",
    "surge.sh",
    "ngrok.io",
    "ngrok.app",
    "ngrok.dev",
    "ngrok-free.app",
    "ngrok-free.dev",
    "loca.lt",
    "lhr.life",
    "localhost.run",
    "serveo.net",
    "ts.net",
    "nip.io",
    "sslip.io",
    "duckdns.org",
    "dyndns.org",
    "ddns.net",
    "pipedream.net",
    "beeceptor.com",
    "hookdeck.com",
    "myshopify.com",
    "blogspot.com",
    "wordpress.com",
    "wixsite.com",
    "webflow.io",
    "framer.app",
    "notion.site",
    "bubbleapps.io",
    "weebly.com",
    "zendesk.com",
    "okta.com",
    "auth0.com",
    "atlassian.net",
    "sharepoint.com",
    "salesforce.com",
    "force.com",
    "service-now.com",
];

/// Second-level names that are a registry's own in many countries ("co" of co.ke), for those that
/// the list of suffixes doesn't have.
const REGISTRY_LABELS: &[&str] = &[
    "ac", "asso", "co", "com", "ed", "edu", "gen", "go", "gob", "gouv", "gov", "gub", "id", "in", "info", "ltd", "me", "mil", "ne", "net", "nom", "or", "org",
    "plc", "sch", "web",
];

/// The site that a lasting choice for a web request covers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestSite {
    /// The registrable domain, or the exact host name where a wider one could belong to somebody else.
    pub name: String,
    /// Whether every name below it counts too.
    pub below: bool,
}

/// The site of an `https:` address on the usual port. Nothing for any other address (`localhost`,
/// an IP address, another port): there a lasting choice stays with the exact origin.
pub fn request_site(input: &str) -> Option<RequestSite> {
    let parsed = parse_web_url(input, ParseOptions::default())?;
    let host = bare_host(parsed.hostname());
    if parsed.0.port().is_some() || host == "localhost" || is_ip(&host) || !host.contains('.') {
        return None;
    }
    let under = |shared: &str| host == shared || host.strip_suffix(shared).is_some_and(|rest| rest.ends_with('.'));
    let domain = registrable_domain(&host)?;
    let labels: Vec<&str> = domain.split('.').collect();
    // "co.ke" is no site, whatever `registrable_domain` makes of it.
    let registry = labels.len() == 2 && labels[1].len() == 2 && REGISTRY_LABELS.contains(&labels[0]);
    if registry || SHARED_HOSTS.iter().any(|shared| under(shared)) {
        return Some(RequestSite { name: host, below: false });
    }
    Some(RequestSite { name: domain, below: true })
}

/// The host name of an address or bare host.
pub fn hostname_of(input: &str) -> Option<String> {
    parse_web_url(input, ParseOptions { allow_http: true, allow_bare_host: true }).map(|parsed| bare_host(parsed.hostname()))
}

/// The websites in a field that holds one or more (a list, or one text with commas, semicolons or
/// line breaks between them), trimmed, each once whatever its case.
pub fn extract_site_list(websites: &Value) -> Vec<String> {
    let items: Vec<&Value> = match websites {
        Value::Array(items) => items.iter().collect(),
        value if bk_base::json::truthy(value) => vec![value],
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in items {
        let Some(text) = item.as_str() else { continue };
        for part in text.split(['\r', '\n', ',', ';']) {
            let trimmed = js::trim(part);
            if trimmed.is_empty() || !seen.insert(trimmed.to_lowercase()) {
                continue;
            }
            out.push(trimmed.to_owned());
        }
    }
    out
}

/// How well a page matches the saved websites: 3 the same origin, 2 the same host, 1 the same
/// registrable domain, 0 none.
pub fn site_match_score(target_url: &str, candidates: &Value) -> u8 {
    let options = ParseOptions { allow_http: true, allow_bare_host: true };
    let Some(target) = parse_web_url(target_url, options) else { return 0 };
    let target_host = bare_host(target.hostname());
    let target_domain = registrable_domain(target.href());
    let target_is_ip_or_local = target_host == "localhost" || is_ip(&target_host);
    let mut best = 0;
    for candidate in extract_site_list(candidates) {
        let Some(parsed) = parse_web_url(&candidate, options) else { continue };
        if parsed.origin() == target.origin() && target.protocol() == parsed.protocol() {
            best = best.max(3);
            continue;
        }
        if bare_host(parsed.hostname()) == target_host {
            best = best.max(2);
            continue;
        }
        if target_is_ip_or_local {
            continue;
        }
        if let (Some(target_domain), Some(domain)) = (&target_domain, registrable_domain(parsed.href()))
            && *target_domain == domain
        {
            best = best.max(1);
        }
    }
    best
}

/// [`site_match_score`] for a list of texts.
pub fn site_match_score_of(target_url: &str, candidates: &[&str]) -> u8 {
    site_match_score(target_url, &Value::Array(candidates.iter().map(|text| Value::String((*text).to_owned())).collect()))
}

/// Whether a page matches any of the saved websites.
pub fn site_matches(target_url: &str, candidates: &Value) -> bool {
    site_match_score(target_url, candidates) > 0
}
