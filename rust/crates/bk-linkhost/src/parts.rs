//! What the Link tells the rest of the host about its devices and itself, for the parts a device is sent
//! (`next.phones`, `host` and `meta` of `rebuild` in `desktop/desktop/link/server.mjs`).

use bk_base::{Json, JsonMut, Map, Value, json};

use crate::host::LinkHost;

impl LinkHost {
    /// What each paired device set up (never a token): `{ id: { name, kind, platform, presence?, push?, sources } }`.
    pub fn phones_part(&self) -> Value {
        let devices = self.store.read(|data| data.devices.clone());
        let mut out = Map::new();
        for device in &devices {
            let id = device.text("id").unwrap_or_default();
            let mut one = Map::new();
            for key in ["name", "kind", "platform"] {
                if let Some(value) = device.get(key) {
                    one.insert(key.into(), value.clone());
                }
            }
            if device.filled("presenceKey").is_some() {
                one.put("presence", true);
            }
            if let Some(push) = self.neighbors().push_view(id) {
                one.put("push", push);
            }
            one.put("sources", self.store.sources(id));
            out.insert(id.to_owned(), Value::Object(one));
        }
        Value::Object(out)
    }

    /// The `host` part: the screen's level, whether the relay is on, a headless host's display and who set the level last.
    pub fn host_part(&self) -> Value {
        let (screen, set_by) = self.store.read(|data| (data.screen.clone(), data.screen_set_by.clone()));
        let mut out = Map::new();
        out.put("screen", screen);
        out.put("relay", self.relay_settings().is_some());
        if self.neighbors().headless() {
            out.put("headless", true);
            out.put("display", self.neighbors().display());
        }
        if let Some(set_by) = set_by.filter(bk_base::json::truthy) {
            out.put("screenSetBy", set_by);
        }
        Value::Object(out)
    }

    /// This computer's name and server id, which `meta` of every device's parts holds: `{ name, serverId }`.
    pub fn meta_info(&self) -> Value {
        json!({"name": self.store.name(), "serverId": self.store.read(|data| data.server_id.clone())})
    }

    /// The kind of a paired device ("phone", "computer", "gadget", …), as the store keeps it.
    pub fn device_kind(&self, device: &str) -> Option<String> {
        self.store.device(device).and_then(|device| device.text("kind").map(str::to_owned))
    }
}
