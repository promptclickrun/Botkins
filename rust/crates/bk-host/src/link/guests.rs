//! The workspace's half of guest links (bk-guests) as the gate asks for it (mobile/link-host/server.mjs
//! hands each request to `backend.guests`).

use std::sync::{Arc, Weak};

use bk_base::{Value, json};
use bk_core::{BoxFuture, Workspace};
use bk_guests::Guests;

pub(super) struct Door {
    pub ws: Weak<Workspace>,
    pub guests: Arc<Guests>,
}

/// What a guest is told when the workspace is gone.
fn gone() -> Value {
    json!({ "refused": "gone" })
}

impl bk_gate::GuestHost for Door {
    fn address(&self, address: Value) {
        if let Some(ws) = self.ws.upgrade() {
            self.guests.set_address(&ws, &address);
        }
    }

    fn enter(&self, asked: Value) -> BoxFuture<Value> {
        let answer = self.ws.upgrade().map_or_else(gone, |ws| Guests::answered(self.guests.enter(&ws, &asked)));
        Box::pin(async move { answer })
    }

    fn call(&self, who: Value, op: String, args: Value) -> BoxFuture<Value> {
        let (ws, guests) = (self.ws.upgrade(), self.guests.clone());
        Box::pin(async move {
            match ws {
                Some(ws) => Guests::answered(guests.call(&ws, &who, &op, &args).await),
                None => gone(),
            }
        })
    }
}
