//! Which ICE servers a peer connection may ask, and what a phone is told about them. It follows the
//! first half of `mobile/link-host/peer.mjs`.
//!
//! The one rule that matters: no server is asked unless the person configured it, or the host is
//! on the default Botkins relay, where Cloudflare's STUN is the default. A host with peer switched
//! off, with no relay, or with a relay of its own gets none.

use std::sync::LazyLock;

use bk_base::{Json, Map, Result, Value, js};
use regex::Regex;

use crate::failure;

/// The capability a host advertises when it accepts peer signaling.
pub const PEER_CAPABILITY: &str = "peer-v1";
/// The STUN server used only on the default relay.
pub const DEFAULT_STUN_URL: &str = "stun:stun.cloudflare.com:3478";
/// The relay whose hosts may use [`DEFAULT_STUN_URL`].
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";
/// The label of the one data channel a peer carries.
pub const PEER_CHANNEL_LABEL: &str = "botkins-link";
/// The version of the peer protocol, told to a phone in `link.peer.config`.
pub const PEER_PROTOCOL: u32 = 1;

const MAX_ICE_SERVERS: usize = 8;
const MAX_URLS_PER_SERVER: usize = 8;

/// An ICE server URL: `stun:`, `stuns:`, `turn:` or `turns:`, a host or `[v6]`, a port and a transport. ASCII only, as in the app.
static ICE_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^(stuns?|turns?):(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?(?:\?transport=(udp|tcp))?$").expect("a fixed pattern")
});

/// One entry of the `iceServers` list, after it has been checked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IceServer {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

impl IceServer {
    /// A server with no credentials.
    pub fn open(urls: Vec<String>) -> Self {
        Self { urls, username: None, credential: None }
    }

    /// The server as the app writes it: `{ urls, username?, credential? }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("urls".into(), Value::from(self.urls.clone()));
        if let Some(username) = &self.username {
            out.insert("username".into(), username.clone().into());
        }
        if let Some(credential) = &self.credential {
            out.insert("credential".into(), credential.clone().into());
        }
        Value::Object(out)
    }

    /// Whether any URL is a TURN one (only those may carry credentials).
    pub fn has_turn(&self) -> bool {
        self.urls.iter().any(|url| {
            let url = url.to_ascii_lowercase();
            url.starts_with("turn:") || url.starts_with("turns:")
        })
    }
}

/// Whether the connection may use every kind of candidate, or only a relay's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IcePolicy {
    All,
    Relay,
}

impl IcePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Relay => "relay",
        }
    }
}

/// What the host resolved: whether peers are on, and the servers a connection may ask.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resolved {
    pub enabled: bool,
    pub ice_servers: Vec<IceServer>,
    pub policy: Option<IcePolicy>,
}

impl Resolved {
    /// `{ enabled, iceServers, iceTransportPolicy? }`.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("enabled".into(), self.enabled.into());
        out.insert("iceServers".into(), Value::Array(self.ice_servers.iter().map(IceServer::to_json).collect()));
        if let Some(policy) = self.policy {
            out.insert("iceTransportPolicy".into(), policy.as_str().into());
        }
        Value::Object(out)
    }
}

/// Characters a URL or a credential may not hold: the C0 controls and DEL.
pub(crate) fn has_control(text: &str) -> bool {
    text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// Checks one STUN or TURN URL and gives it trimmed.
fn clean_ice_url(raw: &Value) -> Result<String> {
    let Some(raw) = raw.as_str() else { return Err(failure("ICE server URL must be text.")) };
    let url = js::trim(raw);
    if url.is_empty() || js::len(url) > 256 || has_control(url) {
        return Err(failure("That ICE server URL isn't valid."));
    }
    let Some(found) = ICE_URL.captures(url) else { return Err(failure("ICE server URLs must use stun:, stuns:, turn:, or turns:.")) };
    if let Some(port) = found.get(3) {
        // Five digits at most, so it always parses.
        let port: u32 = port.as_str().parse().unwrap_or(0);
        if !(1..=65_535).contains(&port) {
            return Err(failure("That ICE server port isn't valid."));
        }
    }
    Ok(url.to_owned())
}

/// Checks a list of `RTCIceServer`s and tidies it.
pub fn clean_ice_servers(input: &Value) -> Result<Vec<IceServer>> {
    let Some(list) = input.as_array() else { return Err(failure("ICE servers must be a list.")) };
    if list.len() > MAX_ICE_SERVERS {
        return Err(failure("Too many ICE servers configured."));
    }
    let mut out = Vec::new();
    for entry in list {
        let Some(entry) = entry.as_object() else { return Err(failure("Each ICE server must be an object.")) };
        let raw_urls: Option<Vec<Value>> = match (entry.at("urls"), entry.at("url")) {
            (Value::Array(urls), _) => Some(urls.clone()),
            (Value::String(url), _) | (_, Value::String(url)) => Some(vec![Value::String(url.clone())]),
            _ => None,
        };
        let Some(raw_urls) = raw_urls.filter(|urls| !urls.is_empty() && urls.len() <= MAX_URLS_PER_SERVER) else {
            return Err(failure("Each ICE server must list 1 to 8 URLs."));
        };
        let urls = raw_urls.iter().map(clean_ice_url).collect::<Result<Vec<_>>>()?;
        let mut server = IceServer::open(urls);
        let has_turn = server.has_turn();
        for field in ["username", "credential"] {
            let value = entry.at(field);
            if value.is_null() || value.as_str() == Some("") {
                continue;
            }
            if !has_turn {
                return Err(failure("ICE credentials are allowed only on TURN servers."));
            }
            let Some(text) = value.as_str().filter(|text| js::len(text) <= 512 && !has_control(text)) else {
                return Err(failure(&format!("That TURN {field} isn't valid.")));
            };
            if field == "username" {
                server.username = Some(text.to_owned());
            } else {
                server.credential = Some(text.to_owned());
            }
        }
        out.push(server);
    }
    Ok(out)
}

/// `"all"` or `"relay"`; nothing when the value is absent, null or empty.
pub fn clean_ice_policy(value: &Value) -> Result<Option<IcePolicy>> {
    match value {
        Value::Null => Ok(None),
        Value::String(text) if text.is_empty() => Ok(None),
        Value::String(text) if text == "all" => Ok(Some(IcePolicy::All)),
        Value::String(text) if text == "relay" => Ok(Some(IcePolicy::Relay)),
        _ => Err(failure("ICE transport policy must be \"all\" or \"relay\".")),
    }
}

fn split_csv(raw: &Value) -> Vec<String> {
    raw.as_str().map_or_else(Vec::new, |text| text.split(',').map(js::trim).filter(|part| !part.is_empty()).map(str::to_owned).collect())
}

/// Servers from the separate `stun` and `turn` options.
fn servers_from_stun_turn(stun: &Value, turn: &Value) -> Result<Vec<IceServer>> {
    let mut list: Vec<Value> = Vec::new();
    let stun_urls: Vec<Value> = match stun {
        Value::Array(urls) => urls.clone(),
        other => split_csv(other).into_iter().map(Value::from).collect(),
    };
    if !stun_urls.is_empty() {
        list.push(serde_json::json!({ "urls": stun_urls }));
    }
    if bk_base::json::truthy(turn) {
        let entries = match turn {
            Value::Array(entries) => entries.clone(),
            other => vec![other.clone()],
        };
        for item in entries {
            match &item {
                Value::String(_) => {
                    let urls = split_csv(&item);
                    if !urls.is_empty() {
                        list.push(serde_json::json!({ "urls": urls }));
                    }
                }
                // An array is an object in JavaScript too; it is refused later as "Each ICE server must be an object."
                Value::Object(_) | Value::Array(_) => list.push(item),
                _ => return Err(failure("TURN configuration isn't valid.")),
            }
        }
    }
    clean_ice_servers(&Value::Array(list))
}

fn is_false_env(value: &str) -> bool {
    matches!(js::trim(value).to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no")
}

/// What the person set in the environment. Each field is only present when it was set.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EnvConfig {
    pub enabled: Option<bool>,
    pub allow_default_stun: Option<bool>,
    pub policy: Option<IcePolicy>,
    pub ice_servers: Option<Vec<IceServer>>,
}

impl EnvConfig {
    /// As the app writes it: only the fields that are set.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        if let Some(enabled) = self.enabled {
            out.insert("enabled".into(), enabled.into());
        }
        if let Some(allow) = self.allow_default_stun {
            out.insert("allowDefaultStun".into(), allow.into());
        }
        if let Some(policy) = self.policy {
            out.insert("iceTransportPolicy".into(), policy.as_str().into());
        }
        if let Some(servers) = &self.ice_servers {
            out.insert("iceServers".into(), Value::Array(servers.iter().map(IceServer::to_json).collect()));
        }
        Value::Object(out)
    }
}

/// Reads the optional peer settings from the environment (`env` gives a variable's value).
/// Never invents Cloudflare STUN: that is [`resolve_host_ice_servers`]'s decision.
pub fn peer_config_from_env(env: &dyn Fn(&str) -> Option<String>) -> Result<EnvConfig> {
    let get = |name: &str| env(name).filter(|value| !value.is_empty());
    let mut out = EnvConfig::default();
    if get("BOTKINS_PEER").is_some_and(|value| is_false_env(&value)) {
        out.enabled = Some(false);
    }
    if get("BOTKINS_PEER_DEFAULT_STUN").is_some_and(|value| is_false_env(&value)) {
        out.allow_default_stun = Some(false);
    }
    if let Some(policy) = get("BOTKINS_PEER_ICE_POLICY") {
        out.policy = clean_ice_policy(&Value::String(js::trim(&policy).to_owned()))?;
    }
    if let Some(raw) = get("BOTKINS_PEER_ICE_SERVERS").map(|raw| js::trim(&raw).to_owned()).filter(|raw| !raw.is_empty()) {
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else { return Err(failure("BOTKINS_PEER_ICE_SERVERS must be valid JSON.")) };
        out.ice_servers = Some(clean_ice_servers(&parsed)?);
        return Ok(out);
    }
    let stun = split_csv(&Value::from(get("BOTKINS_PEER_STUN").unwrap_or_default()));
    let turn = split_csv(&Value::from(get("BOTKINS_PEER_TURN").unwrap_or_default()));
    if !stun.is_empty() || !turn.is_empty() {
        let mut list = Vec::new();
        if !stun.is_empty() {
            list.push(serde_json::json!({ "urls": stun }));
        }
        if !turn.is_empty() {
            let mut server = Map::new();
            server.insert("urls".into(), turn.into());
            if let Some(user) = get("BOTKINS_PEER_TURN_USER") {
                server.insert("username".into(), user.into());
            }
            if let Some(credential) = get("BOTKINS_PEER_TURN_CREDENTIAL") {
                server.insert("credential".into(), credential.into());
            }
            list.push(Value::Object(server));
        }
        out.ice_servers = Some(clean_ice_servers(&Value::Array(list))?);
    }
    Ok(out)
}

/// A relay address as its origin, or nothing when it isn't one (`cleanRelayUrl` of `relay.mjs`).
fn relay_origin(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return None;
    }
    let named = !url.username().is_empty() || url.password().is_some();
    if named || url.query().is_some_and(|query| !query.is_empty()) || url.fragment().is_some_and(|hash| !hash.is_empty()) || !matches!(url.path(), "/" | "") {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// Decides which ICE servers this host uses. `options` has the fields of the JavaScript's
/// argument (`enabled`, `iceServers`, `stun`, `turn`, `iceTransportPolicy`, `allowDefaultStun`,
/// `relayEnabled`, `relayUrl`); a field that is missing is `undefined` there, and a `null` is not.
///
/// - Peer off: no servers.
/// - Servers given (`iceServers`, or `stun` and `turn`): exactly those, never Cloudflare's.
/// - Otherwise Cloudflare STUN, only when the relay is on, is the default Botkins relay and the default is allowed.
pub fn resolve_host_ice_servers(options: &Map) -> Result<Resolved> {
    let enabled = if options.has("enabled") { options.truthy("enabled") } else { true };
    if !enabled {
        return Ok(Resolved { enabled: false, ice_servers: Vec::new(), policy: None });
    }
    let policy = clean_ice_policy(options.at("iceTransportPolicy"))?;
    let explicit = options.at("iceServers");
    if !explicit.is_null() {
        return Ok(Resolved { enabled: true, ice_servers: clean_ice_servers(explicit)?, policy });
    }
    if options.has("stun") || options.has("turn") {
        return Ok(Resolved { enabled: true, ice_servers: servers_from_stun_turn(options.at("stun"), options.at("turn"))?, policy });
    }
    let allowed = !options.no("allowDefaultStun");
    let on_default_relay =
        options.truthy("relayEnabled") && options.filled("relayUrl").is_some_and(|url| relay_origin(url).as_deref() == Some(DEFAULT_RELAY_URL));
    if allowed && on_default_relay {
        return Ok(Resolved { enabled: true, ice_servers: vec![IceServer::open(vec![DEFAULT_STUN_URL.to_owned()])], policy });
    }
    Ok(Resolved { enabled: true, ice_servers: Vec::new(), policy })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn servers(value: Value) -> Result<Vec<Value>> {
        clean_ice_servers(&value).map(|list| list.iter().map(IceServer::to_json).collect())
    }

    #[test]
    fn urls_are_checked_in_javascripts_order() {
        assert_eq!(clean_ice_url(&Value::from(3)).unwrap_err().message(), "ICE server URL must be text.");
        assert_eq!(clean_ice_url(&Value::from("  ")).unwrap_err().message(), "That ICE server URL isn't valid.");
        assert_eq!(clean_ice_url(&Value::from("http://x")).unwrap_err().message(), "ICE server URLs must use stun:, stuns:, turn:, or turns:.");
        assert_eq!(clean_ice_url(&Value::from("stun:host:70000")).unwrap_err().message(), "That ICE server port isn't valid.");
        assert_eq!(clean_ice_url(&Value::from("  STUN:host:3478?transport=UDP ")).unwrap(), "STUN:host:3478?transport=UDP");
        assert_eq!(clean_ice_url(&Value::from("turns:[::1]:5349")).unwrap(), "turns:[::1]:5349");
    }

    #[test]
    fn credentials_belong_to_turn_servers_only() {
        let error = servers(serde_json::json!([{ "urls": "stun:a.example", "username": "me" }])).unwrap_err();
        assert_eq!(error.message(), "ICE credentials are allowed only on TURN servers.");
        let kept = servers(serde_json::json!([{ "url": "turn:t.example", "username": "me", "credential": "pw", "extra": 1 }])).unwrap();
        assert_eq!(kept, [serde_json::json!({ "urls": ["turn:t.example"], "username": "me", "credential": "pw" })]);
    }

    #[test]
    fn resolve_follows_the_relay_rules() {
        let on = |relay: &str| serde_json::json!({ "relayEnabled": true, "relayUrl": relay }).as_object().cloned().unwrap();
        assert_eq!(resolve_host_ice_servers(&on("https://relay.botkins.app/")).unwrap().ice_servers.len(), 1);
        assert!(resolve_host_ice_servers(&on("https://relay.example.com")).unwrap().ice_servers.is_empty());
        assert!(resolve_host_ice_servers(&on("not a url")).unwrap().ice_servers.is_empty());
        let mut off = on("https://relay.botkins.app");
        off.insert("allowDefaultStun".into(), false.into());
        assert!(resolve_host_ice_servers(&off).unwrap().ice_servers.is_empty());
        assert!(resolve_host_ice_servers(&Map::new()).unwrap().ice_servers.is_empty());
    }
}
