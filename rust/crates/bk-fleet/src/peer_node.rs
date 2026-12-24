//! The peer path's settings for this app as a client. It follows the part of
//! `desktop/desktop/remote/peer-node.mjs` that is not WebRTC itself.
//!
//! The JS wraps `werift`, a pure-JS WebRTC, behind the link client's `PeerAdapter`. Nothing here is
//! WebRTC: a program that has a [`PeerConnector`] hands it in, and without one the peer path is off,
//! as it is in JS when `werift` isn't installed. What is kept is how the person's environment
//! (`BOTKINS_PEER*`) shapes the peer options.

use std::sync::Arc;

use bk_base::js;
use bk_base::json::{Map, Value};
use bk_linkclient::peer::{PeerConnector, PeerOptions};

fn is_false(value: Option<&str>) -> bool {
    value.is_some_and(|value| matches!(js::trim(value).to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no"))
}

fn split_csv(raw: Option<&str>) -> Vec<Value> {
    raw.map(|raw| raw.split(',').map(js::trim).filter(|item| !item.is_empty()).map(|item| Value::String(item.to_owned())).collect()).unwrap_or_default()
}

/// Optional client peer configuration read from environment variables (`env` says one's value).
///
/// `BOTKINS_PEER` and `BOTKINS_PEER_DEFAULT_STUN` turn the path or the default STUN off,
/// `BOTKINS_PEER_ICE_POLICY` is `all` or `relay`, `BOTKINS_PEER_ICE_SERVERS` is a JSON list that wins over
/// `BOTKINS_PEER_STUN`, `BOTKINS_PEER_TURN`, `BOTKINS_PEER_TURN_USER` and `BOTKINS_PEER_TURN_CREDENTIAL`.
/// A malformed JSON list is ignored rather than failing the start.
pub fn node_peer_config_from_env(env: &dyn Fn(&str) -> Option<String>) -> Map {
    let mut out = Map::new();
    if is_false(env("BOTKINS_PEER").as_deref()) {
        out.insert("enabled".into(), Value::Bool(false));
    }
    if is_false(env("BOTKINS_PEER_DEFAULT_STUN").as_deref()) {
        out.insert("allowDefaultStun".into(), Value::Bool(false));
    }
    if let Some(policy) = env("BOTKINS_PEER_ICE_POLICY").map(|policy| js::trim(&policy).to_owned())
        && (policy == "all" || policy == "relay")
    {
        out.insert("iceTransportPolicy".into(), Value::String(policy));
    }
    if let Some(raw) = env("BOTKINS_PEER_ICE_SERVERS").map(|raw| js::trim(&raw).to_owned()).filter(|raw| !raw.is_empty()) {
        if let Ok(Value::Array(servers)) = serde_json::from_str::<Value>(&raw) {
            out.insert("iceServers".into(), Value::Array(servers));
        }
        return out;
    }
    let (stun, turn) = (split_csv(env("BOTKINS_PEER_STUN").as_deref()), split_csv(env("BOTKINS_PEER_TURN").as_deref()));
    if !stun.is_empty() || !turn.is_empty() {
        let mut list = Vec::new();
        if !stun.is_empty() {
            list.push(serde_json::json!({ "urls": stun }));
        }
        if !turn.is_empty() {
            let mut server = Map::new();
            server.insert("urls".into(), Value::Array(turn));
            for (key, name) in [("username", "BOTKINS_PEER_TURN_USER"), ("credential", "BOTKINS_PEER_TURN_CREDENTIAL")] {
                if let Some(held) = env(name).filter(|held| !held.is_empty()) {
                    server.insert(key.into(), Value::String(held));
                }
            }
            list.push(Value::Object(server));
        }
        out.insert("iceServers".into(), Value::Array(list));
    }
    out
}

/// The process's own environment.
pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// What `nodePeerOptions` gave: the peer path off, or its settings.
#[derive(Clone, Debug, PartialEq)]
pub enum PeerChoice {
    /// `false`: disabled, or nothing to run it with.
    Off,
    /// The merged settings (`iceServers`, `iceTransportPolicy`, `allowDefaultStun` and whatever else the caller set).
    On(Map),
}

/// Ready-to-use peer settings for remote desktop. `options` is what the caller asks (`false` turns it off,
/// an object overrides the environment, `fromEnv: false` ignores the environment); `connector` is what
/// can run WebRTC, if the program has one.
pub fn node_peer_choice(options: &Value, env: &dyn Fn(&str) -> Option<String>, has_connector: bool) -> PeerChoice {
    if *options == Value::Bool(false) {
        return PeerChoice::Off;
    }
    let given = options.as_object();
    let mut merged = if given.and_then(|given| given.get("fromEnv")) == Some(&Value::Bool(false)) { Map::new() } else { node_peer_config_from_env(env) };
    for (key, value) in given.into_iter().flatten() {
        merged.insert(key.clone(), value.clone());
    }
    if merged.get("enabled") == Some(&Value::Bool(false)) || !has_connector {
        return PeerChoice::Off;
    }
    merged.shift_remove("fromEnv");
    PeerChoice::On(merged)
}

/// The client's peer options for a choice: the connector runs the path when the choice is on.
pub fn node_peer_options(choice: &PeerChoice, connector: Option<Arc<dyn PeerConnector>>) -> PeerOptions {
    match (choice, connector) {
        (PeerChoice::On(_), Some(connector)) => PeerOptions { enabled: true, connector: Some(connector), ..PeerOptions::default() },
        _ => PeerOptions { enabled: false, connector: None, ..PeerOptions::default() },
    }
}
