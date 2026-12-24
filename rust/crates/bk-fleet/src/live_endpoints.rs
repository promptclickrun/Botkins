//! Where a live voice from this window may send the microphone, when another computer started the
//! session. It follows `desktop/desktop/live-endpoints.mjs`.
//!
//! Pairing proves that computer is who it says; it doesn't prove the address it hands back is the
//! voice provider's. So this computer checks every address against the provider the session is with,
//! and does the WebRTC offer and answer itself, over that provider's TLS, with the short-lived secret
//! the other computer minted (`live-endpoint-v1`). The other computer never sees the offer, and so
//! can't choose who gets the audio. A session whose provider, kind or address doesn't match is
//! refused before any audio leaves.

use std::sync::OnceLock;

use async_trait::async_trait;
use bk_base::json::{Map, Value};
use bk_base::{Error, Result, js, json};
use regex::Regex;
use url::Url;

/// What the person is told when the session's address isn't the provider's.
pub const WRONG_PLACE: &str = "The live voice's address isn't the voice provider's, so nothing was sent. Check Settings › Voice on that computer.";

fn azure_host() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$").expect("a fixed pattern")
    })
}

fn elevenlabs_host() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9-]+\.elevenlabs\.io$").expect("a fixed pattern"))
}

/// The hosts each provider's live voice is at. Azure is the person's own resource on Azure's domains.
fn host_is(provider: &str, host: &str) -> bool {
    match provider {
        "openai" => host == "api.openai.com",
        "azure" => azure_host().is_match(host),
        "gemini" => host == "generativelanguage.googleapis.com",
        "elevenlabs" => host == "api.elevenlabs.io" || elevenlabs_host().is_match(host),
        _ => false,
    }
}

/// The session kinds each provider's live voice comes as (`None` for a provider not known).
fn kinds(provider: &str) -> Option<&'static str> {
    match provider {
        "openai" | "azure" => Some("openai-ws"),
        "gemini" => Some("gemini-ws"),
        "elevenlabs" => Some("elevenlabs-ws"),
        _ => None,
    }
}

/// `new URL(String(value))`, which fails for anything but an absolute address.
fn parse(value: Option<&Value>) -> Option<Url> {
    Url::parse(&value.map_or_else(|| "undefined".to_owned(), js::string)).ok()
}

/// `address`'s origin when it is `scheme` (`"wss"` or `"https"`), else `None`.
fn origin_of(address: Option<&Value>, scheme: &str) -> Option<String> {
    let url = parse(address)?;
    (url.scheme() == scheme).then(|| url.origin().ascii_serialization().to_lowercase())
}

/// Whether `address` is a secure (`wss` or `https`) address of `provider`'s, with no user or password in it.
pub fn provider_address(provider: &str, address: Option<&Value>, scheme: &str) -> bool {
    let Some(url) = parse(address) else { return false };
    url.scheme() == scheme
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|host| host_is(provider, &host.to_lowercase()))
}

/// Checks a session another computer started for this window: its provider is one this window can talk
/// to by itself, its kind fits that provider, and every address in it is that provider's. An OpenAI or
/// Azure session must carry `calls`, the provider's own address for the offer.
pub fn check_session(session: &Value, webrtc: bool, azure_origin: Option<&str>) -> Result<()> {
    let wrong = || Error::new(WRONG_PLACE);
    let provider = session.get("provider").and_then(Value::as_str).ok_or_else(wrong)?;
    let kind = session.get("kind").and_then(Value::as_str);
    if kinds(provider).is_none() || kinds(provider) != kind {
        return Err(wrong());
    }
    if !provider_address(provider, session.get("url"), "wss") {
        return Err(wrong());
    }
    // Azure: the person's own resource, the one chosen in Settings › Voice, and no other Azure resource.
    if provider == "azure" {
        let chosen = azure_origin.and_then(|origin| origin_of(Some(&Value::String(origin.to_owned())), "https")).ok_or_else(wrong)?;
        if origin_of(session.get("url"), "wss").as_deref() != Some(&chosen.replacen("https:", "wss:", 1)) {
            return Err(wrong());
        }
        if webrtc && origin_of(session.get("calls"), "https").as_deref() != Some(&chosen) {
            return Err(wrong());
        }
    }
    if kind == Some("openai-ws") {
        if session.get("token").and_then(Value::as_str).is_none_or(|token| token.is_empty()) {
            return Err(wrong());
        }
        if webrtc && !provider_address(provider, session.get("calls"), "https") {
            return Err(wrong());
        }
        if webrtc && !parse(session.get("calls")).is_some_and(|calls| calls.path().ends_with("/realtime/calls")) {
            return Err(wrong());
        }
    }
    Ok(())
}

/// What the provider answered the offer with.
#[derive(Clone, Debug, Default)]
pub struct OfferReply {
    /// A 2xx status.
    pub ok: bool,
    /// The status code.
    pub status: u16,
    /// The body.
    pub text: String,
    /// The `location` header.
    pub location: Option<String>,
}

/// This computer's own way to post the offer, so the TLS certificate is the provider's and not the other computer's.
#[async_trait]
pub trait Offers: Send + Sync {
    /// Posts `sdp` as the form field `sdp` to `url` with `Authorization: Bearer <token>`, refusing any redirect.
    async fn post(&self, url: &str, token: &str, sdp: &str) -> Result<OfferReply>;
}

/// The real thing, over reqwest with its own roots.
pub struct HttpOffers {
    client: reqwest::Client,
}

impl HttpOffers {
    /// A client that follows no redirect.
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(|error| Error::system(error.to_string()))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl Offers for HttpOffers {
    async fn post(&self, url: &str, token: &str, sdp: &str) -> Result<OfferReply> {
        let boundary = format!("----botkins{}", bk_base::uuid().replace('-', ""));
        let body = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"sdp\"\r\n\r\n{sdp}\r\n--{boundary}--\r\n");
        let response = self
            .client
            .post(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
            .body(body)
            .send()
            .await
            .map_err(|_| Error::new("fetch failed"))?;
        let status = response.status();
        // `redirect: "error"` makes the request itself fail.
        if status.is_redirection() {
            return Err(Error::new("fetch failed"));
        }
        let location = response.headers().get("location").and_then(|value| value.to_str().ok()).map(str::to_owned);
        let text = response.text().await.map_err(|_| Error::new("fetch failed"))?;
        Ok(OfferReply { ok: status.is_success(), status: status.as_u16(), text, location })
    }
}

fn call_id() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_.-]{1,100}$").expect("a fixed pattern"))
}

/// The WebRTC offer, sent by this computer to the provider's own address with the short-lived secret,
/// and its answer.
pub async fn exchange_offer(session: &Value, sdp: &str, offers: &dyn Offers, azure_origin: Option<&str>) -> Result<Value> {
    check_session(session, true, azure_origin)?;
    if !sdp.starts_with("v=0") || js::len(sdp) > 100_000 {
        return Err(Error::new("That connection offer isn't valid."));
    }
    let url = session.get("calls").map(js::string).unwrap_or_default();
    let token = session.get("token").map(js::string).unwrap_or_default();
    let reply = offers.post(&url, &token, sdp).await?;
    if !reply.ok {
        return Err(Error::new(format!("The voice provider didn't take the call ({}). Try again.", reply.status)));
    }
    if !reply.text.starts_with("v=0") {
        return Err(Error::new("The voice provider sent back something unexpected."));
    }
    let id = reply
        .location
        .as_deref()
        .and_then(|location| location.split('?').next())
        .and_then(|path| path.split('/').rfind(|part| !part.is_empty()))
        .filter(|id| call_id().is_match(id));
    let mut answer = Map::new();
    if let Some(id) = session.get("id") {
        answer.insert("id".into(), id.clone());
    }
    answer.insert("kind".into(), json!("webrtc"));
    answer.insert("sdp".into(), Value::String(reply.text));
    if let Some(id) = id {
        answer.insert("callId".into(), Value::String(id.to_owned()));
    }
    Ok(Value::Object(answer))
}
