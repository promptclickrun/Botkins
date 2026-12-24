//! What the owner's own window does with spaces goes through the link, as a device's calls do (the
//! window's `spaces.*` handlers of `runtime.mjs`).

use std::sync::{Arc, Weak};

use bk_base::{Json, Value, json};
use bk_core::Workspace;
use bk_linkhost::{LinkHost, Principal};
use bk_team::views::OWNER;

use super::devices::kept;

pub(super) struct WindowSpaces(pub(super) Weak<LinkHost>);

impl bk_integration::spaces::LinkSide for WindowSpaces {
    fn content(&self, ws: &Arc<Workspace>, answer: Value) -> Value {
        match self.0.upgrade() {
            Some(link) => link.space_content(&Principal::owner(false), &answer, &ws.read()),
            None => answer,
        }
    }

    fn made(&self, id: &str) {
        let Some(link) = self.0.upgrade() else { return };
        // The owner's own order, without the members' spaces: those are not the owner's to arrange by this.
        let mine = link.spaces_for(OWNER, false);
        let order: Vec<Value> = mine.iter().map(|space| space.at("id").clone()).collect();
        let mut pinned: Vec<Value> = mine.iter().filter(|space| space.yes("pinned")).map(|space| space.at("id").clone()).collect();
        pinned.push(Value::from(id));
        kept("the pin of a new space", link.arrange_spaces(OWNER, &json!({"order": order, "pinned": pinned})).map(|()| true));
    }

    fn removed(&self, id: &str) {
        if let Some(link) = self.0.upgrade() {
            kept("the sharing of a deleted space", link.space_removed(id).map(|()| true));
        }
    }

    fn inherited(&self, from: &str, to: &str) {
        if let Some(link) = self.0.upgrade() {
            kept("the sharing of a moved panel", link.inherit_space(from, to).map(|()| true));
        }
    }

    fn event(&self, event: &Value) -> bool {
        let (Some(link), Ok(runtime)) = (self.0.upgrade(), tokio::runtime::Handle::try_current()) else { return false };
        // Said while the state is held: the alerts read it, so they are told from elsewhere.
        let event = event.clone();
        runtime.spawn_blocking(move || link.space_event(&event));
        true
    }
}
