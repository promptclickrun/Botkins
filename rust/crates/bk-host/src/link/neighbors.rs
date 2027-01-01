//! What the people, devices and settings of the Link ask of the rest of the host.
//!
//! Follows `status`, `removeDevice` and the smaller hooks of desktop/desktop/link/server.mjs.

use std::sync::Arc;

use bk_base::{Error, Map, Result, Value, json};
use bk_core::BoxFuture;
use bk_linkhost::neighbors::{DesktopRoute, Neighbors, gadget_defaults};
use bk_teamwork::peers::Peers;

use super::{Around, meta};

/// Everything around the Link, for `bk-linkhost`.
pub struct Rest(pub Arc<Around>);

impl Neighbors for Rest {
    fn push_view(&self, device: &str) -> Option<Value> {
        self.0.push()?.with(|push| push.view(device))
    }

    fn push_status(&self) -> Value {
        self.0.push().map_or_else(|| json!([]), |push| push.with(|push| push.status()))
    }

    fn push_wants(&self, device: &Value, kind: &str, bot: Option<&str>) -> bool {
        self.0.push().is_some_and(|push| push.with(|push| push.wants(device, kind, bot.map(Value::from).as_ref())))
    }

    fn push_notify(&self, device: &str, content: Value) -> bool {
        self.0.push().is_some_and(|push| push.with(|push| push.notify(device, &content, false, 3600, None)))
    }

    fn end_activity(&self, device: &str, chat: &str) {
        if let Some(push) = self.0.push() {
            push.with(|push| push.end_activity(device, chat));
        }
    }

    fn team_join(&self, request: &Value) {
        if let Some(notices) = self.0.notices() {
            notices.join_request(request);
        }
    }

    /// All that is kept for a device goes with it.
    fn forget_device(&self, device: &str) {
        if let Some(extras) = self.0.extras() {
            extras.forget_device(device);
        }
        if let Some(push) = self.0.push() {
            push.with(|push| push.forget(device));
        }
        if let Some(sync) = self.0.sync() {
            sync.forget_device(device);
        }
        if let Some(screen) = self.0.screen() {
            screen.device_removed(device);
        }
        for forget in self.0.on_forget.lock().iter() {
            forget(device);
        }
    }

    fn forget_typing_person(&self, person: &str) {
        if let Some(extras) = self.0.extras() {
            extras.forget_person(person);
        }
    }

    fn clear_typing(&self, chat: &str, person: Option<&str>) {
        let Some(extras) = self.0.extras() else { return };
        match person {
            Some(person) => extras.clear_typing(chat, person),
            None => extras.forget_chat(chat),
        }
    }

    fn gadget_view(&self, device: &Map) -> Value {
        match self.0.extras() {
            Some(extras) => extras.gadgets.device_view(&Value::Object(device.clone())),
            None => json!({"settings": gadget_defaults()}),
        }
    }

    fn configure_gadget(&self, id: &str, patch: &Value) -> Result<()> {
        self.0.extras_now()?.gadgets.configure(&json!(id), patch)
    }

    fn gadget_wifi(&self, id: &str, change: &Value) -> Result<Value> {
        self.0.extras_now()?.gadgets.queue_wifi(&json!(id), change)
    }

    fn restart_gadget(&self, id: &str) -> Result<Value> {
        self.0.extras_now()?.gadgets.restart(&json!(id)).map(|()| Value::Null)
    }

    fn screen_mode_changed(&self) {
        if let Some(screen) = self.0.screen() {
            screen.mode_changed();
        }
    }

    fn screen_viewers(&self) -> Vec<Value> {
        let viewers = self.0.screen().map(|screen| screen.screen().viewers()).unwrap_or_default();
        viewers.into_iter().map(|(device, since)| json!({"deviceId": device, "since": since})).collect()
    }

    fn screen_status(&self, status: &Value, devices: &[Value]) -> Value {
        bk_screen::screen_status(status, self.0.screen_granted(), devices)
    }

    fn request_screen_permission(&self, kind: &str) -> BoxFuture<Result<()>> {
        let (screen, link, kind) = (self.0.screen(), self.0.link(), kind.to_owned());
        Box::pin(async move {
            let screen = screen.ok_or_else(|| Error::new("This computer's app doesn't support that yet."))?;
            screen.screen().request_permission(&kind).await?;
            if let Some(link) = link {
                link.status_changed();
            }
            Ok(())
        })
    }

    /// Opens the page of System Settings where macOS allows the local network, then announces again.
    fn allow_local_network(&self) -> BoxFuture<Result<()>> {
        const PANE: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork";
        let (ws, gate) = (self.0.ws(), self.0.gate());
        Box::pin(async move {
            let ws = ws.ok_or_else(|| Error::new("This computer's app doesn't support that yet."))?;
            ws.host.open_external(PANE).await?;
            if let Some(gate) = gate {
                gate.edge.announce_again();
            }
            Ok(())
        })
    }

    fn peer_status(&self) -> Value {
        self.0.gate().map(|gate| gate.edge.peers()).unwrap_or_default()
    }

    fn desktop_calendar_bots(&self, device: &str, person: &str) -> Vec<String> {
        self.0.extras().map_or_else(Vec::new, |extras| extras.device.desktop_calendar_bots(device, person))
    }

    fn desktop_route(&self, pin: String) -> BoxFuture<DesktopRoute> {
        let peers = super::there(&self.0.peers);
        Box::pin(async move {
            let Some(peers) = peers else { return DesktopRoute::Profile };
            // Directory failures say nothing about direct connectivity or a need for relay.
            let Ok(hosts) = peers.hosts(true).await else { return DesktopRoute::Profile };
            // The directory supplies the only possible destination. Never use a caller's address.
            let Some(host) = hosts.iter().find(|host| host.pin.as_deref() == Some(pin.as_str())) else {
                return DesktopRoute::Profile;
            };
            let probe = bk_node::sharing::route_probe();
            match peers.call(&host.server_id, "capabilities", probe, Some(&pin)).await {
                Ok(Value::Bool(true)) => DesktopRoute::Ready,
                _ => DesktopRoute::Unreachable,
            }
        })
    }

    /// The relay is brought in line with what is set whenever anything of the Link changed.
    fn apply_relay(&self) {
        if let Some(gate) = self.0.gate() {
            bk_linkhost::Edge::configure(&*gate);
        }
    }

    fn nearby(&self) -> String {
        self.0.gate().map_or_else(|| "off".to_owned(), |gate| gate.nearby())
    }

    fn display(&self) -> Value {
        self.0.ws().map_or_else(|| json!({"available": false}), |ws| ws.host.display())
    }

    fn headless(&self) -> bool {
        self.0.ws().is_some_and(|ws| ws.host.headless())
    }

    fn capabilities(&self) -> Vec<String> {
        meta::said(&self.0).into_iter().map(str::to_owned).collect()
    }
}
