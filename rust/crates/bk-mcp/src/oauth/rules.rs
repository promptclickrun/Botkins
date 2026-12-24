//! The rules of a sign-in that need no network: how far inside the person's network an address is, which
//! addresses a sign-in may contact, what an answer says about the account, and the sentences for refusals.
//!
//! Follows the pure functions of `desktop/desktop/oauth.mjs`.

use std::sync::LazyLock;

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bk_base::{Error, Json, Result, Value, js};
use regex::Regex;
use url::Url;

/// Where the browser hands the sign-in back. A fixed port, so it can be registered by hand too.
pub const REDIRECT_PORT: u16 = 47823;

/// What a sign-in says when a sign-in to a tool that cannot use another port ended it to take its port.
pub const ENDED_FOR_PORT: &str = "This sign-in was ended: a sign-in to another tool needed its port. Start it again.";

/// The return address Botkins makes for a port.
pub fn redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}/callback")
}

/// The port in a return address that Botkins made, or 0 for any other address.
pub fn kept_port(address: &str) -> u16 {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^http://127\.0\.0\.1:([0-9]{1,5})/callback$").expect("a fixed pattern"));
    let Some(port) = PATTERN.captures(address).and_then(|found| found[1].parse::<u32>().ok()) else { return 0 };
    if port > 0 && port < 65536 && redirect_uri(port as u16) == address { port as u16 } else { 0 }
}

/// How far inside the person's network a host is: 2 this computer, 1 the local network (private and link-local
/// addresses, names without a dot, .local and .internal), 0 anywhere else. Only what the address itself says is
/// used; names are not looked up.
pub fn zone(hostname: &str) -> u8 {
    let host = hostname.strip_prefix('[').unwrap_or(hostname);
    let host = host.strip_suffix(']').unwrap_or(host).to_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host == "::1" || host.starts_with("127.") {
        return 2;
    }
    let private_172 = host.strip_prefix("172.").is_some_and(|rest| {
        let bytes = rest.as_bytes();
        bytes.len() >= 3 && bytes[2] == b'.' && matches!((bytes[0], bytes[1]), (b'1', b'6'..=b'9') | (b'2', b'0'..=b'9') | (b'3', b'0' | b'1'))
    });
    let unique_local = host.len() >= 5 && {
        let bytes = host.as_bytes();
        bytes[0] == b'f' && matches!(bytes[1], b'c' | b'd') && bytes[2].is_ascii_hexdigit() && bytes[3].is_ascii_hexdigit() && bytes[4] == b':'
    };
    if host.starts_with("10.")
        || host.starts_with("192.168.")
        || private_172
        || host.starts_with("169.254.")
        || host.starts_with("0.")
        || unique_local
        || host.starts_with("fe80:")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || (!host.contains('.') && !host.contains(':'))
    {
        return 1;
    }
    0
}

/// An address Botkins may contact during a sign-in. It carries tokens, so it is https (plain http only on this
/// computer, for a server that is itself on this computer). A server never sends Botkins further inside the
/// network than the server is itself (`limit` is its zone).
pub fn endpoint(value: &str, what: &str, limit: u8) -> Result<String> {
    let Ok(url) = Url::parse(value) else { return Err(Error::new(format!("The server gave an invalid {what}."))) };
    let place = zone(url.host_str().unwrap_or(""));
    if url.scheme() != "https" && !(url.scheme() == "http" && place == 2 && limit == 2) {
        return Err(Error::new(format!("The {what} isn't a secure (https) address, so Botkins won't send a sign-in there.")));
    }
    if place > limit {
        return Err(Error::new(format!("The {what} points inside your own network or computer, which this server isn't allowed to ask for.")));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Error::new(format!("The server gave an invalid {what}.")));
    }
    Ok(url.as_str().to_owned())
}

/// Decodes base64url as Node does: what isn't in the alphabet is skipped, padding is optional.
pub fn lenient_base64url(text: &str) -> Vec<u8> {
    let mut clean: String = text
        .chars()
        .filter_map(|c| match c {
            '+' => Some('-'),
            '/' => Some('_'),
            c if c.is_ascii_alphanumeric() || c == '-' || c == '_' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    URL_SAFE_NO_PAD.decode(clean.as_bytes()).unwrap_or_default()
}

/// The claims of a JWT's payload, read and not verified.
fn claims_of(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1).unwrap_or("");
    serde_json::from_slice(&lenient_base64url(payload)).ok()
}

/// The account that the sign-in server says the person signed in as: the `email` claim of the `id_token` of the
/// token answer (a JWT), trimmed and cut to 120 characters. No other claim is used: a name or a user name is
/// chosen by the person who owns the account, so it can say anything, even the name of somebody else. The payload
/// is read and not verified: it is the server's own word, shown as that. Null when the answer has no email.
pub fn account_of(reply: &Value) -> Option<String> {
    let token = reply.text("id_token").filter(|token| js::len(token) <= 20_000)?;
    if token.split('.').count() != 3 {
        return None;
    }
    let claims = claims_of(token)?;
    let email = js::trim(claims.text("email")?);
    (!email.is_empty()).then(|| js::head(email, 120).to_owned())
}

/// `String(a).replace(/\/+$/, "") === String(b).replace(/\/+$/, "")`.
pub fn same_address(a: &str, b: &str) -> bool {
    a.trim_end_matches('/') == b.trim_end_matches('/')
}

const ENTRA_HOSTS: [&str; 3] = ["login.microsoftonline.com", "login.microsoftonline.us", "login.partner.microsoftonline.cn"];

static GUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").expect("a fixed pattern"));

/// Whether text is a GUID.
pub fn is_guid(text: &str) -> bool {
    GUID.is_match(text)
}

/// `origin` as the sign-in rules write it.
pub fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The shared Entra path ("organizations") of a sign-in server address, or none when it isn't one.
fn entra_shared(issuer: &Url) -> Option<&'static str> {
    if issuer.scheme() != "https" || !ENTRA_HOSTS.contains(&issuer.host_str().unwrap_or("")) || issuer.port().is_some() {
        return None;
    }
    match issuer.path().trim_end_matches('/') {
        "/common/v2.0" => Some("common"),
        "/organizations/v2.0" => Some("organizations"),
        "/consumers/v2.0" => Some("consumers"),
        _ => None,
    }
}

/// Whether `doc` is Entra's own description of the shared sign-in address `issuer`: its issuer is the template on
/// the same host, and it signs in and hands out tokens under the shared path that was asked.
pub fn entra_describes(doc: &Value, issuer: &Url) -> bool {
    let Some(tenant) = entra_shared(issuer).filter(|_| doc.is_object()) else { return false };
    let origin = origin_of(issuer);
    let base = format!("{origin}/{tenant}/oauth2/v2.0/");
    doc.text("issuer") == Some(&format!("{origin}/{{tenantid}}/v2.0"))
        && doc.text("authorization_endpoint") == Some(&format!("{base}authorize"))
        && doc.text("token_endpoint") == Some(&format!("{base}token"))
}

/// Whether `named` is an organization's own Entra issuer on the host of the shared `issuer` ("…/<tenant id>/v2.0").
pub fn entra_tenant_issuer(named: &str, issuer: &str) -> bool {
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(https://[^/]+)/([^/]+)/v2\.0/?$").expect("a fixed pattern"));
    let Some(found) = PATTERN.captures(named) else { return false };
    Url::parse(issuer).is_ok_and(|issuer| found[1] == origin_of(&issuer)) && is_guid(&found[2])
}

/// Checks an Entra `id_token` when the token answer has one: it must name a real organization (`tid`, a GUID) and
/// be issued by that organization on the host that was asked. The payload is read, not verified.
pub fn check_entra_id_token(reply: &Value, issuer: &str) -> Result<()> {
    let Some(token) = reply.text("id_token") else { return Ok(()) };
    let claims = claims_of(token);
    let tid = claims.as_ref().and_then(|claims| claims.text("tid"));
    let origin = Url::parse(issuer).map(|issuer| origin_of(&issuer)).unwrap_or_default();
    let good = tid.is_some_and(|tid| is_guid(tid) && claims.as_ref().and_then(|claims| claims.text("iss")) == Some(&format!("{origin}/{tid}/v2.0")));
    if good { Ok(()) } else { Err(Error::new("Microsoft's answer didn't name a real organization for this account. The sign-in is over. Start it again.")) }
}

/// The text before the first sentence break of a refusal: after a full stop and a space, at a line end, or at "Trace ID:".
fn first_sentence(text: &str) -> &str {
    let mut previous: Option<char> = None;
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    for (at, (index, c)) in chars.iter().enumerate() {
        let rest = &text[*index..];
        let breaks = (previous == Some('.') && js::is_space(*c))
            || *c == '\n'
            || (*c == '\r' && chars.get(at + 1).is_some_and(|(_, next)| *next == '\n'))
            || rest.starts_with("Trace ID:");
        if breaks {
            return &text[..*index];
        }
        previous = Some(*c);
    }
    text
}

/// A plain sentence for a refusal from Microsoft's sign-in, which names its reason with an AADSTS number. The
/// number stays in the sentence so an administrator can look it up. None when there is no number.
pub fn entra_reason(text: &str, name: &str) -> Option<String> {
    static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"AADSTS([0-9]+)").expect("a fixed pattern"));
    static LEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^.*?AADSTS[0-9]+:\s*").expect("a fixed pattern"));
    let code = CODE.captures(text)?.get(1)?.as_str().to_owned();
    let tag = format!(" (AADSTS{code})");
    let known = match code.as_str() {
        "50011" => Some(format!("Microsoft won't send this sign-in back to Botkins: the Microsoft app that {name} uses doesn't list Botkins' return address")),
        "65001" => Some(format!(
            "Your organization hasn't agreed to let this app use {name} for your account yet. An administrator can grant consent, or you can when your organization allows it"
        )),
        "65004" => Some(format!("You declined the permissions {name} asked for, so the sign-in stopped")),
        "90094" | "90095" => Some(format!("An administrator of your organization has to approve {name} before you can sign in")),
        "50105" => Some(format!("Your account isn't assigned to {name} in your organization. Ask an administrator to add you")),
        "53003" => Some("Your organization's access policies blocked this sign-in".to_owned()),
        "50020" => Some(format!("This account can't sign in to {name}. Use a work or school account of an organization that uses it")),
        "700016" => Some(format!("The Microsoft app that {name} uses isn't available in your organization")),
        "7000218" => Some(format!(
            "The Microsoft app that {name} uses doesn't allow sign-in with a code. Enter a client ID of an app registration that allows public client flows"
        )),
        _ => None,
    };
    let reason = known.unwrap_or_else(|| {
        let stripped = LEAD.replace(text, "");
        let first = js::head(js::trim(first_sentence(&stripped)), 200);
        let first = first.strip_suffix('.').unwrap_or(first);
        format!("Microsoft refused the sign-in to {name}{}", if first.is_empty() { String::new() } else { format!(": {first}") })
    });
    Some(format!("{reason}{tag}."))
}

/// The value of one parameter in a `WWW-Authenticate` header.
pub fn challenge_param(header: Option<&str>, name: &str) -> Option<String> {
    let pattern = format!(r#"(?i)(?:^|[\s,]){name}\s*=\s*(?:"([^"]*)"|([^\s,]+))"#);
    let found = Regex::new(&pattern).ok()?.captures(header.unwrap_or(""))?;
    found.get(1).or_else(|| found.get(2)).map(|part| part.as_str().to_owned())
}

/// `text` for HTML.
pub fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

/// The page the browser is left on after a sign-in.
pub fn page(title: &str, body: &str) -> String {
    format!(
        "<!doctype html><meta charset=utf-8><title>{t}</title><body style=\"font:16px system-ui;margin:15vh auto;max-width:28rem;text-align:center;color:#1a1420\"><h1 style=\"font-size:1.4rem\">{t}</h1><p>{b}</p></body>",
        t = escape_html(title),
        b = escape_html(body)
    )
}

/// The word in front of a token in the Authorization header. Sign-in servers name it in any case, and some MCP
/// servers only take "Bearer" exactly, so a bearer token is always sent as "Bearer"; any other kind is left as
/// the server named it.
pub fn scheme(token_type: Option<&str>) -> String {
    match token_type.map(js::trim) {
        Some(kind) if !kind.is_empty() && !kind.eq_ignore_ascii_case("bearer") => kind.to_owned(),
        _ => "Bearer".to_owned(),
    }
}

/// Entra renews a sign-in only when `offline_access` was asked for, so it is added to Entra's scopes.
pub fn entra_scope(scope: Option<&str>, entra: bool) -> Option<String> {
    match scope {
        Some(scope) if entra && !scope.is_empty() && !scope.split(js::is_space).any(|part| part == "offline_access") => Some(format!("{scope} offline_access")),
        other => other.map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn a_host_is_placed_by_what_its_address_says() {
        for (host, wanted) in [
            ("localhost", 2),
            ("[::1]", 2),
            ("127.0.0.1", 2),
            ("a.localhost", 2),
            ("10.1.2.3", 1),
            ("172.16.0.1", 1),
            ("172.32.0.1", 0),
            ("192.168.1.1", 1),
            ("169.254.1.1", 1),
            ("fd12:3456::1", 1),
            ("fe80::1", 1),
            ("intranet", 1),
            ("printer.local", 1),
            ("example.com", 0),
            ("8.8.8.8", 0),
        ] {
            assert_eq!(zone(host), wanted, "{host}");
        }
    }

    #[test]
    fn only_secure_addresses_not_further_inside_are_contacted() {
        assert!(endpoint("https://login.test/token", "token address", 0).is_ok());
        assert_eq!(
            endpoint("http://login.test/token", "token address", 0).expect_err("plain").message(),
            "The token address isn't a secure (https) address, so Botkins won't send a sign-in there."
        );
        assert!(endpoint("http://127.0.0.1:1/token", "token address", 2).is_ok());
        assert!(endpoint("http://127.0.0.1:1/token", "token address", 1).is_err());
        assert_eq!(
            endpoint("https://10.0.0.1/x", "token address", 0).expect_err("inside").message(),
            "The token address points inside your own network or computer, which this server isn't allowed to ask for."
        );
        assert_eq!(endpoint("https://u:p@a.test/", "token address", 0).expect_err("credentials").message(), "The server gave an invalid token address.");
        assert_eq!(endpoint("nonsense", "token address", 0).expect_err("invalid").message(), "The server gave an invalid token address.");
    }

    #[test]
    fn the_account_is_the_email_of_the_id_token_only() {
        let payload = URL_SAFE_NO_PAD.encode(br#"{"email":" a@b.test ","name":"Somebody Else"}"#);
        assert_eq!(account_of(&json!({"id_token": format!("x.{payload}.y")})).as_deref(), Some("a@b.test"));
        assert_eq!(account_of(&json!({"id_token":"a.b"})), None);
        assert_eq!(account_of(&json!({})), None);
        let named = URL_SAFE_NO_PAD.encode(br#"{"name":"x"}"#);
        assert_eq!(account_of(&json!({"id_token": format!("x.{named}.y")})), None);
    }

    #[test]
    fn entra_is_trusted_only_on_its_own_hosts_and_paths() {
        let issuer = Url::parse("https://login.microsoftonline.com/organizations/v2.0").expect("a url");
        let doc = json!({"issuer":"https://login.microsoftonline.com/{tenantid}/v2.0","authorization_endpoint":"https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize","token_endpoint":"https://login.microsoftonline.com/organizations/oauth2/v2.0/token"});
        assert!(entra_describes(&doc, &issuer));
        assert!(!entra_describes(&doc, &Url::parse("https://evil.test/organizations/v2.0").expect("a url")));
        assert!(entra_tenant_issuer(
            "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0",
            "https://login.microsoftonline.com/organizations/v2.0"
        ));
        assert!(!entra_tenant_issuer("https://login.microsoftonline.com/not-a-guid/v2.0", "https://login.microsoftonline.com/organizations/v2.0"));
    }

    #[test]
    fn a_refusal_from_microsoft_is_said_in_plain_words_with_its_number() {
        assert_eq!(
            entra_reason("AADSTS65004: User declined to consent.", "Acme").as_deref(),
            Some("You declined the permissions Acme asked for, so the sign-in stopped (AADSTS65004).")
        );
        assert_eq!(
            entra_reason("AADSTS12345: Something odd happened. Trace ID: abc", "Acme").as_deref(),
            Some("Microsoft refused the sign-in to Acme: Something odd happened (AADSTS12345).")
        );
        assert_eq!(entra_reason("nothing", "Acme"), None);
    }

    #[test]
    fn a_challenge_is_read_for_one_parameter() {
        let header = r#"Bearer realm="x", resource_metadata="https://a.test/.well-known/oauth-protected-resource", scope=read"#;
        assert_eq!(challenge_param(Some(header), "resource_metadata").as_deref(), Some("https://a.test/.well-known/oauth-protected-resource"));
        assert_eq!(challenge_param(Some(header), "scope").as_deref(), Some("read"));
        assert_eq!(challenge_param(Some(header), "client_id"), None);
        assert_eq!(challenge_param(None, "scope"), None);
    }

    #[test]
    fn small_rules() {
        assert_eq!(scheme(Some("bearer")), "Bearer");
        assert_eq!(scheme(Some(" DPoP ")), "DPoP");
        assert_eq!(scheme(None), "Bearer");
        assert_eq!(entra_scope(Some("a b"), true).as_deref(), Some("a b offline_access"));
        assert_eq!(entra_scope(Some("a offline_access"), true).as_deref(), Some("a offline_access"));
        assert_eq!(entra_scope(Some("a"), false).as_deref(), Some("a"));
        assert_eq!(kept_port("http://127.0.0.1:47823/callback"), 47823);
        assert_eq!(kept_port("http://127.0.0.1:047823/callback"), 0);
        assert_eq!(kept_port("http://localhost:1/callback"), 0);
        assert!(same_address("https://a.test/", "https://a.test"));
    }
}
