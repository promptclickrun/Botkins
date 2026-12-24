//! What is kept of guest links, and the checks every request goes through.
//!
//! Follows the store half of desktop/desktop/guests.mjs. A link stays the JSON object it is in the
//! file, fields in the order the JavaScript host gives them, so a file either host wrote reads and
//! writes the same.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicUsize},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Json, Map, Value, json, now_ms};
use bk_core::{
    GuestLink, Workspace,
    channel::{Channel, channel_of},
};
use bk_state::State;
use indexmap::IndexMap;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::{Answer, DAY, Guests, Parts, refused, send::Upload};

/// How long a link that ended is still listed.
const KEEP_ENDED: i64 = 30 * DAY;

/// A link as it is in the file.
pub(crate) type Link = Map;

#[derive(Default)]
pub(crate) struct Kept {
    /// Where a link points: `{ url, room, key }`. The phone link says it and it is kept; null while the relay is off.
    pub address: Value,
    pub links: Vec<Link>,
    /// A guest's last message ids, so one sent again after a lost answer is not said twice.
    pub sent: HashMap<String, Vec<String>>,
    /// Files that are not sent yet, by upload id.
    pub uploads: IndexMap<String, Upload>,
    pub rates: IndexMap<String, Vec<i64>>,
    /// Whether the timer that sweeps uploads runs.
    pub sweeping: bool,
}

/// SHA-256 of the parts joined by NUL, as base64url.
pub(crate) fn digest(parts: &[&str]) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(parts.join("\0").as_bytes()))
}

/// What is stored of a link's secret, and all that is ever compared.
pub fn secret_hash(secret: &str) -> String {
    digest(&["botkins-guest-v1", secret])
}

/// Equal, taking the same time wherever they differ.
pub(crate) fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

/// Random bytes as base64url.
pub(crate) fn random<const N: usize>() -> String {
    URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<N>())
}

pub(crate) fn id_of(link: &Link) -> &str {
    link.text("id").unwrap_or_default()
}

fn number(link: &Link, key: &str) -> Option<f64> {
    link.get(key).and_then(Value::as_f64)
}

/// "off", "expired" or "on".
pub(crate) fn state_of(link: &Link, now: i64) -> &'static str {
    if link.truthy("off") {
        "off"
    } else if number(link, "expiresAt").is_some_and(|at| at <= now as f64) {
        "expired"
    } else {
        "on"
    }
}

/// The channel a link is for.
pub(crate) fn channel_for<'a>(state: &'a State, link: &Link) -> Option<Channel<'a>> {
    channel_of(state, link.text("ref").unwrap_or_default())
}

/// Why nobody gets in through this link now, or "". An archived channel lets its guests in again once it is back.
pub(crate) fn closed(state: &State, link: &Link, now: i64) -> &'static str {
    let Some(channel) = channel_for(state, link) else { return "gone" };
    match state_of(link, now) {
        "on" if channel.chat.is_some_and(|chat| chat.archived == Some(true)) => "archived",
        "on" => "",
        other => other,
    }
}

impl Kept {
    pub fn link(&self, id: &str) -> Option<&Link> {
        self.links.iter().find(|link| id_of(link) == id)
    }

    pub fn link_mut(&mut self, id: &str) -> Option<&mut Link> {
        self.links.iter_mut().find(|link| id_of(link) == id)
    }

    /// The link behind a request, or the refusal that says why not.
    pub fn live(&self, ws: &Workspace, id: &str) -> Answer<&Link> {
        let Some(link) = self.link(id) else { return refused("gone") };
        match closed(&ws.read(), link, now_ms()) {
            "" => Ok(link),
            "off" => refused("off"),
            "expired" => refused("expired"),
            "archived" => refused("archived"),
            _ => refused("gone"),
        }
    }
}

fn load(file: &Path) -> (Value, Vec<Link>) {
    let read = || -> Result<Option<Value>, String> {
        match std::fs::read_to_string(file) {
            Ok(text) => serde_json::from_str(&text).map(Some).map_err(|error| error.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    };
    match read() {
        Ok(Some(kept)) => {
            let links = kept.list("links").iter().filter_map(|link| link.as_object().cloned()).collect();
            (kept.at("address").clone(), links)
        }
        Ok(None) => (Value::Null, Vec::new()),
        Err(error) => {
            // Unreadable means nobody gets in. Say it: the owner's links are gone.
            tracing::error!("Guest links could not be read: {error}");
            (Value::Null, Vec::new())
        }
    }
}

impl Guests {
    pub(crate) fn open(ws: &Arc<Workspace>, parts: Parts) -> Self {
        let file = ws.dir().join("guest-links.json");
        let (address, links) = load(&file);
        let guests =
            Self { parts, file, folder: ws.dir().join("guests"), kept: Mutex::new(Kept { address, links, ..Kept::default() }), waiting: AtomicUsize::new(0) };
        {
            let mut kept = guests.kept.lock();
            guests.drop_leftovers(ws, &mut kept);
            guests.prune(ws, &mut kept);
            publish(ws, &kept);
        }
        guests
    }

    /// Writes the file, and tells the rest of the host who reads which chat through a link.
    pub(crate) fn save(&self, ws: &Workspace, kept: &Kept) -> bk_base::Result<()> {
        publish(ws, kept);
        let value = json!({ "v": 1, "address": kept.address, "links": kept.links.iter().cloned().map(Value::Object).collect::<Vec<_>>() });
        bk_credentials::atomic::write_if_changed(&self.file, bk_base::js::stringify_indented(&value, 1).as_bytes())?;
        Ok(())
    }

    /// Links that ended a while ago go. The files their guests sent stay: they are in the channel's conversation.
    pub(crate) fn prune(&self, ws: &Workspace, kept: &mut Kept) {
        let before = kept.links.len();
        let cutoff = (now_ms() - KEEP_ENDED) as f64;
        kept.links.retain(|link| number(link, "off").or_else(|| number(link, "expiresAt")).is_some_and(|ended| ended > cutoff));
        if kept.links.len() != before
            && let Err(error) = self.save(ws, kept)
        {
            tracing::warn!("Guest links could not be kept: {error}");
        }
    }

    pub(crate) fn link_folder(&self, link: &str) -> PathBuf {
        self.folder.join(link)
    }
}

/// Who reads a chat through a link, for the rest of the host (who is in a chat is decided there).
fn publish(ws: &Workspace, kept: &Kept) {
    let links = kept
        .links
        .iter()
        .filter(|link| !link.truthy("off"))
        .map(|link| GuestLink {
            link: id_of(link).to_owned(),
            channel: link.text("ref").unwrap_or_default().to_owned(),
            until: number(link, "expiresAt").unwrap_or(f64::INFINITY),
        })
        .collect();
    ws.set_guest_links(links);
}
