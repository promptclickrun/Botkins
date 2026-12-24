//! A bug report or a feature request that becomes an issue on the Botkins repo, signed with this
//! computer's relay key (the window's `sendFeedback` and `sendFeedback` of link/server.mjs).
//!
//! The relay opens the issue; this computer never holds a GitHub token. A report holds only what
//! the person wrote and, when they left "You agree to include app analytics for diagnostics"
//! checked, the app, version, platform and the two ids they sent with it. Unchecked, none go.

use std::{sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Map, Result, Value, js, refuse};
use bk_core::Host;
use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

use crate::{
    telemetry::{Env, Telemetry},
    web::{Web, WebRequest},
};

/// How long the relay has to answer.
const TIMEOUT: Duration = Duration::from_secs(20);
/// The longest clip the report may carry, in base64 characters.
const MOST_CLIP: usize = 2_400_000;
/// The longest clip, in seconds (a little over 15, for rounding).
const MOST_SECONDS: f64 = 15.05;

static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9 ._()+-]{1,40}$").expect("a fixed pattern"));
static UUID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").expect("a fixed pattern"));
static HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").expect("a fixed pattern"));
static ISSUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https://github\.com/promptclickrun/Botkins/issues/[0-9]+$").expect("a fixed pattern"));

/// This computer's identity toward the relay: the key it signs with and where the relay is.
pub trait Relay: Send + Sync {
    /// The public half of the relay key.
    fn public_key(&self) -> String;
    /// Signs a message with the relay key.
    fn sign(&self, message: &str) -> String;
    /// The relay's address.
    fn url(&self) -> String;
}

/// What a clip must be before it is published: stripped of names, times and places, and short.
pub trait Clips: Send + Sync {
    /// The clip without what only names, times, places or tags it. `None` when it isn't a clip.
    fn strip(&self, bytes: &[u8]) -> Option<Vec<u8>>;
    /// How long the clip runs, when it is one that is accepted.
    fn seconds(&self, bytes: &[u8]) -> Option<f64>;
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Bytes from base64, as Node reads it: what isn't in the alphabet is skipped, `-` and `_` count as
/// `+` and `/`, and the first `=` ends it.
fn decode(text: &str) -> Vec<u8> {
    let mut clean: String = text
        .chars()
        .take_while(|c| *c != '=')
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    while !clean.len().is_multiple_of(4) {
        clean.push('=');
    }
    STANDARD.decode(clean).unwrap_or_default()
}

/// Sends reports.
pub struct Feedback {
    /// The link's identity. A computer without a link can't send.
    relay: Option<Arc<dyn Relay>>,
    web: Arc<dyn Web>,
    clips: Arc<dyn Clips>,
    telemetry: Arc<Telemetry>,
    host: Arc<dyn Host>,
    env: Arc<dyn Env>,
}

impl Feedback {
    pub fn new(
        relay: Option<Arc<dyn Relay>>,
        web: Arc<dyn Web>,
        clips: Arc<dyn Clips>,
        telemetry: &Arc<Telemetry>,
        host: Arc<dyn Host>,
        env: Arc<dyn Env>,
    ) -> Self {
        Self { relay, web, clips, telemetry: telemetry.clone(), host, env }
    }

    /// Whether clips may be published (`BOTKINS_FEEDBACK_CLIPS=1`): the link then says "feedback-clips-v1".
    pub fn clips_on(&self) -> bool {
        self.env.var("BOTKINS_FEEDBACK_CLIPS").as_deref() == Some("1")
    }

    /// A report from this window. Diagnostics are attached only when the caller says `diagnostics: true`.
    pub async fn from_window(&self, report: &Value) -> Result<Value> {
        if self.relay.is_none() {
            refuse!("Feedback isn't available on this computer.");
        }
        let diagnostics = report.at("diagnostics") == &Value::Bool(true);
        self.telemetry.feature("feedback_sent");
        let mut input = Map::new();
        for key in ["kind", "title", "body"] {
            if let Some(value) = report.get(key) {
                input.insert(key.into(), value.clone());
            }
        }
        input.insert("diagnostics".into(), Value::Bool(diagnostics));
        if diagnostics {
            let info = self.host.info();
            input.insert("app".into(), Value::from(if self.host.headless() { "Botkins Terminal" } else { "Botkins Desktop" }));
            for key in ["version", "platform"] {
                if let Some(value) = info.get(key) {
                    input.insert(key.into(), value.clone());
                }
            }
            if let Value::Object(ids) = self.telemetry.ids() {
                input.extend(ids);
            }
        }
        self.send(&Value::Object(input)).await
    }

    /// A report from a paired device (`link.feedback.send`). A member may not publish a clip.
    pub async fn from_device(&self, report: &Value, member: bool) -> Result<Value> {
        if bk_base::json::truthy(report.at("publicClip")) && member {
            refuse!("Only the owner can publish a clip.");
        }
        self.send(report).await
    }

    /// Sends one report to the relay. Answers `{ number, url }` for the issue.
    pub async fn send(&self, input: &Value) -> Result<Value> {
        let kind = match input.text("kind") {
            Some(kind @ ("feature" | "bug")) => kind,
            _ => refuse!("Choose a bug report or a feature request."),
        };
        let title = input.text("title").map_or("", js::trim);
        let body = input.text("body").map_or("", js::trim);
        if js::len(title) < 4 || js::len(title) > 120 {
            refuse!("Give it a title of 4 to 120 characters.");
        }
        if js::len(body) < 4 || js::len(body) > 8000 {
            refuse!("Describe it in 4 to 8,000 characters.");
        }
        let label = |key: &str| input.text(key).map(js::trim).filter(|text| LABEL.is_match(text)).map(Value::from);
        let uuid = |key: &str| input.text(key).filter(|text| UUID.is_match(text)).map(Value::from);
        let mut details = Map::new();
        if input.at("diagnostics") == &Value::Bool(true) {
            for (key, value) in [
                ("app", label("app")),
                ("version", label("version")),
                ("platform", label("platform")),
                ("objectId", uuid("objectId")),
                ("deviceId", uuid("deviceId")),
            ] {
                if let Some(value) = value {
                    details.insert(key.into(), value);
                }
            }
        }
        let mut media = None;
        if input.has("publicClip") {
            let clip = input.at("publicClip");
            let base64 = clip.text("base64");
            let allowed = self.clips_on()
                && kind == "bug"
                && clip.at("publish") == &Value::Bool(true)
                && base64.is_some_and(|text| js::len(text) <= MOST_CLIP)
                && HASH.is_match(&js::string(clip.at("confirmedHash")));
            let Some(base64) = base64.filter(|_| allowed) else { refuse!("Review the clip before publishing it.") };
            let confirmed = sha256(js::stringify(&json!([kind, title, body, base64])).as_bytes());
            if confirmed != js::string(clip.at("confirmedHash")) {
                refuse!("Your report changed. Review the clip again.");
            }
            let bytes = self.clips.strip(&decode(base64)).filter(|bytes| self.clips.seconds(bytes).unwrap_or(f64::INFINITY) <= MOST_SECONDS);
            let Some(bytes) = bytes else { refuse!("Use a shorter, silent MP4 clip (up to 15 seconds).") };
            media = Some(STANDARD.encode(&bytes));
            details.shift_remove("objectId");
            details.shift_remove("deviceId");
            details.insert("publicClip".into(), json!({"sha256": sha256(&bytes), "publish": true}));
        }
        let mut made = Map::new();
        made.insert("kind".into(), kind.into());
        made.insert("title".into(), title.into());
        made.insert("body".into(), body.into());
        made.extend(details);
        let report = js::stringify(&Value::Object(made));
        let Some(relay) = &self.relay else { refuse!("Feedback isn't available on this computer.") };
        let time = bk_base::now_ms() / 1000;
        let mut request = Map::new();
        request.insert("v".into(), Value::from(if media.is_some() { 2 } else { 1 }));
        request.insert("key".into(), relay.public_key().into());
        request.insert("time".into(), time.into());
        request.insert("sig".into(), relay.sign(&format!("botkins-feedback-v1:{time}:{report}")).into());
        request.insert("report".into(), report.into());
        if let Some(media) = &media {
            request.insert("media".into(), media.clone().into());
        }
        let url = format!("{}{}", relay.url().trim_end_matches('/'), if media.is_some() { "/v2/feedback" } else { "/v1/feedback" });
        let mut post = WebRequest::new("POST", url, TIMEOUT);
        post.headers.push(("content-type".into(), "application/json".into()));
        post.body = Some(js::stringify(&Value::Object(request)).into_bytes());
        let Ok(response) = self.web.send(post).await else { refuse!("The report couldn't be sent. Check this computer's connection and try again.") };
        let answer = serde_json::from_slice::<Value>(&response.body).ok().filter(Value::is_object).unwrap_or_else(|| json!({}));
        if media.is_some() && (answer.at("clipPublished") != &Value::Bool(true) || !ISSUE.is_match(&js::string(answer.at("url")))) {
            refuse!("Could not confirm publication of the clip. Check GitHub before retrying.");
        }
        if response.status == 201 && answer.at("url").is_string() {
            let mut sent = Map::new();
            if let Some(number) = answer.get("number") {
                sent.insert("number".into(), number.clone());
            }
            sent.insert("url".into(), answer.at("url").clone());
            return Ok(Value::Object(sent));
        }
        match response.status {
            429 => refuse!("Too many reports at once. Try again in a minute."),
            503 => refuse!("Reports can't be sent right now."),
            status => refuse!("The report couldn't be sent ({status})."),
        }
    }
}
