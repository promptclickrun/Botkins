//! What the Link's own people, devices and team code needs from the rest of the host.
//!
//! In the JavaScript host the `LinkHost` object holds `push`, `screen`, `gadgets`, `uploads`, `peer`
//! and the others itself, and `removeDevice` or `status` reach into them. Here those parts are other
//! crates, wired by whoever builds the host, so this one trait is every place where they meet. Each
//! method has an answer that does nothing, so the pieces work, with less, when one is not wired in.

use bk_base::{Error, Map, Result, Value, json};
use bk_core::BoxFuture;

/// Whether the enrolled desktop answered over the owner's existing peer connection.
#[derive(serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopRoute {
    Ready,
    Unreachable,
    Profile,
}

/// A gadget's settings before the person changes any (`GADGET_DEFAULTS` of gadget.mjs).
pub fn gadget_defaults() -> Value {
    json!({"volume": 60, "mic": "normal", "mute": false, "brightness": 80, "dimAfter": 30, "offAfter": 300})
}

/// The rest of the host, as the Link meets it.
pub trait Neighbors: Send + Sync {
    // ── push ────────────────────────────────────────────────────────────────────────────────────

    /// What a device is set to be told: `{ routines, … }`, or nothing when it has no notifications.
    fn push_view(&self, _device: &str) -> Option<Value> {
        None
    }
    /// `[{ deviceId, name, prefs, … }]` of the phones that get notifications (`push.status()`).
    fn push_status(&self) -> Value {
        json!([])
    }
    /// Ends a chat's card on a phone's lock screen.
    /// Whether that device wants a push of this kind (and for this bot).
    fn push_wants(&self, _device: &Value, _kind: &str, _bot: Option<&str>) -> bool {
        false
    }
    /// Sends one sealed push to a device. Answers whether it went.
    fn push_notify(&self, _device: &str, _content: Value) -> bool {
        false
    }
    fn end_activity(&self, _device: &str, _chat_id: &str) {}
    /// A request to join the team: owners' phones are told, and so is the computer.
    fn team_join(&self, _request: &Value) {}

    // ── what a device set up ────────────────────────────────────────────────────────────────────

    /// A device is gone: its screen stream, uploads, push record, tools, browser state, gadget and
    /// screen grants, peer connections and typing end with it.
    fn forget_device(&self, _device: &str) {}
    /// A member left: what they were typing ends.
    fn forget_typing_person(&self, _person: &str) {}
    /// A person or a whole chat stops typing (a chat's people changed).
    fn clear_typing(&self, _chat_id: &str, _person: Option<&str>) {}

    // ── gadgets (gadget.mjs) ────────────────────────────────────────────────────────────────────

    /// A gadget as the device list shows it: board, firmware, bot, settings, Wi-Fi names, waiting changes.
    fn gadget_view(&self, device: &Map) -> Value {
        let mut view = Map::new();
        for key in ["board", "firmware", "botId"] {
            if let Some(held) = device.get("gadget").and_then(|gadget| gadget.get(key)).filter(|held| !held.is_null()) {
                view.insert(key.into(), held.clone());
            }
        }
        view.insert("settings".into(), gadget_defaults());
        Value::Object(view)
    }
    /// Changes a gadget's settings (`link.gadgets.configure`).
    fn configure_gadget(&self, _id: &str, _patch: &Value) -> Result<()> {
        Err(unavailable())
    }
    /// Queues a Wi-Fi change for a gadget.
    fn gadget_wifi(&self, _id: &str, _change: &Value) -> Result<Value> {
        Err(unavailable())
    }
    /// Asks a gadget to restart.
    fn restart_gadget(&self, _id: &str) -> Result<Value> {
        Err(unavailable())
    }

    // ── the screen ──────────────────────────────────────────────────────────────────────────────

    /// The level changed: every open ticket ends and the streams look again.
    fn screen_mode_changed(&self) {}
    /// Who is watching the screen: `[{ deviceId, since }]`.
    fn screen_viewers(&self) -> Vec<Value> {
        Vec::new()
    }
    /// What Settings › Phone shows of the screen (`screenStatus` of screenshare.mjs): the level, who set
    /// it, the viewers, and what the system has allowed.
    fn screen_status(&self, status: &Value, _devices: &[Value]) -> Value {
        let mut shown = status.clone();
        if shown.get("viewers").is_none() {
            shown["viewers"] = json!([]);
        }
        shown
    }
    /// Asks the system for Screen Recording or Accessibility and opens the page where it is switched on.
    fn request_screen_permission(&self, _kind: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(unavailable()) })
    }

    // ── peers, the relay and the network ────────────────────────────────────────────────────────

    /// `peer.status()`.
    fn peer_status(&self) -> Value {
        Value::Null
    }
    /// Active Calendar choices for a desktop already verified to belong to this person.
    fn desktop_calendar_bots(&self, _device: &str, _person: &str) -> Vec<String> {
        Vec::new()
    }
    /// Ask one pinned peer for reachability only. Keep the owner's directory on this host.
    fn desktop_route(&self, _pin: String) -> BoxFuture<DesktopRoute> {
        Box::pin(async { DesktopRoute::Profile })
    }
    /// Starts, restarts or stops the relay link so that it matches the saved settings.
    fn apply_relay(&self) {}
    /// Whether this computer is announced on the local network: "off", "starting", "on", "blocked" or "failed".
    fn nearby(&self) -> String {
        "off".into()
    }
    /// Opens the page of System Settings where macOS allows the local network.
    fn allow_local_network(&self) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }

    // ── the app ─────────────────────────────────────────────────────────────────────────────────

    /// The screen a headless host draws on: `{ available, … }`.
    fn display(&self) -> Value {
        json!({"available": false})
    }
    /// A host with no window of its own (a server): only then may a phone set the screen's level.
    fn headless(&self) -> bool {
        false
    }
    /// What a phone can ask this computer for beyond the app's own calls (`meta().capabilities`).
    fn capabilities(&self) -> Vec<String> {
        Vec::new()
    }
    /// Whether another part of the host (the node host) goes by this computer's name: told when it changes.
    fn renamed(&self, _name: &str) {}
}

fn unavailable() -> Error {
    Error::new("This computer's app doesn't support that yet.")
}

/// Nothing wired in.
pub struct Alone;

impl Neighbors for Alone {}
