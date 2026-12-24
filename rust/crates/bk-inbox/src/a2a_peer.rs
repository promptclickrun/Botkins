//! How the host reaches an A2A peer a bot may ask: the peers the person configured in a private file,
//! the check of a peer's agent card, and one JSON-RPC call (a single answer or a stream of events).
//! Follows `external-agents/a2a-peer.mjs`. A peer is the person's own choice, so its endpoint may be
//! on a private network; what it answers is data and is checked before anything is used.

use std::time::Duration;

use bk_base::{Json, Value, js, json};
use reqwest::{Client, Response, Url, header};
use tokio_util::sync::CancellationToken;

use crate::{a2a::VERSION, contract::is_ref};

/// The most bytes of one answer or event.
const MAX_BYTES: usize = 36 * 1024 * 1024;
/// The most bytes of an agent card.
const CARD_LIMIT: usize = 256 * 1024;

/// A peer the person configured.
#[derive(Clone, Debug, PartialEq)]
pub struct PeerProfile {
    /// The bot that asks the peer.
    pub bot_id: String,
    /// The credential the peer connection acts as: an enrolled principal's token.
    pub token: String,
    pub endpoint: String,
    /// What the peer wants as a bearer token.
    pub bearer: Option<String>,
    /// The peer's skill to call.
    pub skill: Option<String>,
    /// Whether sending the same message twice is safe for the peer.
    pub idempotent_send: bool,
}

/// Why a call to a peer did not give a result.
#[derive(Debug)]
pub enum PeerError {
    /// The peer, or what it said, does not follow the protocol: asking again will not help.
    Protocol(&'static str),
    /// What the peer sent is not JSON.
    Syntax,
    /// The peer was not there or not ready: ask again later.
    Transient(String),
    /// The call was stopped.
    Aborted,
}

fn field_ok(map: &bk_base::Map, key: &str, check: impl Fn(&Value) -> bool) -> bool {
    map.get(key).is_none_or(check)
}

/// One profile of the peers file, checked as the schema checks it (nothing else allowed).
fn profile(value: &Value) -> Option<PeerProfile> {
    let map = value.as_object()?;
    if map.keys().any(|key| !["botId", "token", "endpoint", "bearer", "skill", "idempotentSend"].contains(&key.as_str())) {
        return None;
    }
    let bot_id = map.get("botId")?.as_str().filter(|id| is_ref(id, 256))?;
    let token = map.get("token")?.as_str().filter(|token| !token.is_empty())?;
    let endpoint = map.get("endpoint")?.as_str().filter(|endpoint| Url::parse(endpoint).is_ok())?;
    let bearer_ok = field_ok(map, "bearer", |bearer| bearer.as_str().is_some_and(|text| !text.is_empty() && !text.chars().any(js::is_space)));
    let skill_ok = field_ok(map, "skill", |skill| skill.as_str().is_some_and(|id| is_ref(id, 256)));
    let flag_ok = field_ok(map, "idempotentSend", Value::is_boolean);
    (bearer_ok && skill_ok && flag_ok).then(|| PeerProfile {
        bot_id: bot_id.to_owned(),
        token: token.to_owned(),
        endpoint: endpoint.to_owned(),
        bearer: map.get("bearer").and_then(Value::as_str).map(str::to_owned),
        skill: map.get("skill").and_then(Value::as_str).map(str::to_owned),
        idempotent_send: map.get("idempotentSend").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// The peers of the file `BOTKINS_A2A_PEERS_FILE` names (none when it is not set). The file must be
/// private to this user. The error is what to tell the person.
pub fn configured_peers() -> Result<Vec<PeerProfile>, String> {
    let Some(path) = std::env::var_os("BOTKINS_A2A_PEERS_FILE").filter(|path| !path.is_empty()) else { return Ok(Vec::new()) };
    let info = std::fs::metadata(&path).map_err(|error| error.kind().to_string())?;
    #[cfg(unix)]
    let shared = {
        use std::os::unix::fs::PermissionsExt;
        info.permissions().mode() & 0o077 != 0
    };
    #[cfg(not(unix))]
    let shared = false;
    if !info.is_file() || shared {
        return Err("Use a private A2A peer file.".into());
    }
    let text = std::fs::read_to_string(&path).map_err(|error| error.kind().to_string())?;
    let invalid = || "Invalid A2A peer configuration.".to_owned();
    let parsed: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    parsed.as_array().ok_or_else(invalid)?.iter().map(|item| profile(item).ok_or_else(invalid)).collect()
}

/// What a peer's answers are read through.
pub struct PeerTransport {
    url: Url,
    client: Client,
    bearer: Option<String>,
    skill: Option<String>,
}

/// The events of one call, read one at a time.
pub struct Events {
    id: String,
    response: Option<Response>,
    stream: bool,
    buffer: Vec<u8>,
    data: Vec<String>,
    size: usize,
    single: Option<Value>,
}

impl PeerTransport {
    /// A transport to the endpoint: https, or http on this computer.
    pub fn new(endpoint: &str, bearer: Option<String>, skill: Option<String>) -> Result<Self, PeerError> {
        let url = Url::parse(endpoint).map_err(|_| PeerError::Protocol("Use HTTPS or loopback for the A2A endpoint."))?;
        let loopback = url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]"));
        if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() || !(url.scheme() == "https" || loopback)
        {
            return Err(PeerError::Protocol("Use HTTPS or loopback for the A2A endpoint."));
        }
        let client = bk_trust::client()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|error| PeerError::Transient(error.to_string()))?;
        Ok(Self { url, client, bearer, skill })
    }

    fn headers(&self, mut request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(bearer) = &self.bearer {
            request = request.header(header::AUTHORIZATION, format!("Bearer {bearer}"));
        }
        request.header("a2a-version", VERSION)
    }

    /// Reads the card; whether the peer streams.
    pub async fn discover(&self, stop: &CancellationToken) -> Result<bool, PeerError> {
        let card_url = self.url.join("/.well-known/agent-card.json").map_err(|_| PeerError::Protocol("Incompatible A2A card."))?;
        let send = self.headers(self.client.get(card_url)).timeout(Duration::from_secs(10)).send();
        let response = tokio::select! {
            () = stop.cancelled() => return Err(PeerError::Aborted),
            response = send => response.map_err(|error| PeerError::Transient(error.to_string()))?,
        };
        let status = response.status();
        if !status.is_success() {
            if status.as_u16() < 500 && status.as_u16() != 429 {
                return Err(PeerError::Protocol("Card access refused."));
            }
            return Err(PeerError::Transient(format!("Card unavailable ({}).", status.as_u16())));
        }
        let card = read_json(response, CARD_LIMIT, stop).await?;
        let list = |key: &str| card.at(key).as_array().cloned().unwrap_or_default();
        let incompatible = card.text("protocolVersion") != Some(VERSION)
            || card.get("preferredTransport").filter(|kind| !kind.is_null()).is_some_and(|kind| kind.as_str() != Some("JSONRPC"))
            || card.at("url").as_str() != Some(self.url.as_str())
            || list("skills").is_empty()
            || self.skill.as_deref().is_some_and(|skill| !list("skills").iter().any(|item| item.text("id") == Some(skill)))
            || !list("defaultInputModes").iter().any(|mode| mode.as_str() == Some("text/plain"))
            || !list("defaultOutputModes").iter().any(|mode| mode.as_str() == Some("text/plain"))
            || card.at("capabilities").get("extensions").filter(|extensions| bk_base::json::truthy(extensions)).is_some_and(|extensions| {
                extensions.as_array().is_none_or(|list| list.iter().any(|item| item.get("required").is_some_and(bk_base::json::truthy)))
            });
        if incompatible {
            return Err(PeerError::Protocol("Incompatible A2A card."));
        }
        Ok(card.at("capabilities").get("streaming").and_then(Value::as_bool) == Some(true))
    }

    /// Calls a method; the events come back one at a time.
    pub async fn rpc(&self, method: &str, params: &Value, stop: &CancellationToken) -> Result<Events, PeerError> {
        let id = bk_base::uuid();
        let stream = method == "message/stream";
        let body = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string();
        let request = self
            .headers(self.client.post(self.url.clone()))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, if stream { "text/event-stream" } else { "application/json" })
            .body(body);
        let response = tokio::select! {
            () = stop.cancelled() => return Err(PeerError::Aborted),
            response = request.send() => response.map_err(|error| PeerError::Transient(error.to_string()))?,
        };
        let status = response.status();
        if !status.is_success() {
            if status.as_u16() < 500 && status.as_u16() != 429 {
                return Err(PeerError::Protocol("A2A request refused."));
            }
            return Err(PeerError::Transient(format!("A2A unavailable ({}).", status.as_u16())));
        }
        if stream && !response.headers().get(header::CONTENT_TYPE).and_then(|kind| kind.to_str().ok()).is_some_and(|kind| kind.starts_with("text/event-stream"))
        {
            return Err(PeerError::Protocol("Expected SSE."));
        }
        if stream {
            return Ok(Events { id, response: Some(response), stream: true, buffer: Vec::new(), data: Vec::new(), size: 0, single: None });
        }
        let value = read_json(response, MAX_BYTES, stop).await?;
        Ok(Events { id, response: None, stream: false, buffer: Vec::new(), data: Vec::new(), size: 0, single: Some(value) })
    }
}

async fn read_json(mut response: Response, limit: usize, stop: &CancellationToken) -> Result<Value, PeerError> {
    let mut bytes = Vec::new();
    loop {
        let chunk = tokio::select! {
            () = stop.cancelled() => return Err(PeerError::Aborted),
            chunk = response.chunk() => chunk.map_err(|error| PeerError::Transient(error.to_string()))?,
        };
        let Some(chunk) = chunk else { break };
        if bytes.len() + chunk.len() > limit {
            return Err(PeerError::Protocol("A2A response too large."));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).map_err(|_| PeerError::Syntax)
}

impl Events {
    fn check(&self, item: Value) -> Result<Value, PeerError> {
        let valid = item.text("jsonrpc") == Some("2.0")
            && item.at("id").as_str() == Some(self.id.as_str())
            && item.get("result").is_some_and(bk_base::json::truthy)
            && !item.get("error").is_some_and(bk_base::json::truthy);
        if !valid {
            return Err(PeerError::Protocol("Invalid A2A response or RPC error."));
        }
        Ok(item.at("result").clone())
    }

    /// The next event, or none when the peer has said everything.
    pub async fn next(&mut self, stop: &CancellationToken) -> Result<Option<Value>, PeerError> {
        if !self.stream {
            return self.single.take().map(|item| self.check(item)).transpose();
        }
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                let line = String::from_utf8_lossy(&line[..line.len() - 1]).into_owned();
                let line = line.strip_suffix('\r').unwrap_or(&line);
                if let Some(rest) = line.strip_prefix("data:") {
                    self.data.push(js::trim_start(rest).to_owned());
                    self.size += js::len(line);
                }
                if self.size > MAX_BYTES {
                    return Err(PeerError::Protocol("A2A event too large."));
                }
                if line.is_empty() && !self.data.is_empty() {
                    let text = self.data.join("\n");
                    self.data.clear();
                    self.size = 0;
                    let item = serde_json::from_str(&text).map_err(|_| PeerError::Syntax)?;
                    return self.check(item).map(Some);
                }
            }
            let Some(response) = self.response.as_mut() else { return Ok(None) };
            let chunk = tokio::select! {
                () = stop.cancelled() => return Err(PeerError::Aborted),
                chunk = response.chunk() => chunk.map_err(|error| PeerError::Transient(error.to_string()))?,
            };
            let Some(chunk) = chunk else {
                self.response = None;
                return Ok(None);
            };
            self.buffer.extend_from_slice(&chunk);
            if self.buffer.len() + self.size > MAX_BYTES {
                return Err(PeerError::Protocol("A2A event too large."));
            }
        }
    }
}
