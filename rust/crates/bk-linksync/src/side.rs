//! What the Link keeps beside the workspace, as far as the devices see it.

use std::{collections::BTreeSet, sync::Arc};

use bk_base::{Value, json};
use bk_core::{BoxFuture, OWNER};
use bk_team::filter::Extra;
use tokio::sync::watch;

/// Who makes a call, or looks.
#[derive(Clone, Debug, PartialEq)]
pub struct Principal {
    /// As the rules of `bk-team` read it: `{ kind: "owner", admin? }` or `{ kind: "member",
    /// memberId, name, groupId }`.
    pub value: Value,
}

impl Principal {
    pub fn owner(admin: bool) -> Self {
        Self { value: if admin { json!({"kind": "owner", "admin": true}) } else { json!({"kind": "owner"}) } }
    }

    pub fn is_owner(&self) -> bool {
        self.value["kind"] == OWNER
    }

    pub fn is_admin(&self) -> bool {
        self.is_owner() && self.value["admin"] == true
    }

    pub fn member(&self) -> Option<&str> {
        self.value["memberId"].as_str().filter(|_| !self.is_owner())
    }

    /// "owner", or the member's id.
    pub fn person(&self) -> &str {
        self.member().unwrap_or(OWNER)
    }
}

/// The few parts that a gadget or a browser extension follows, in place of everybody's.
#[derive(Clone, Debug, Default)]
pub struct Small {
    pub parts: Vec<SmallPart>,
    /// The chats whose reply it is sent as text.
    pub texts: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct SmallPart {
    pub name: &'static str,
    pub value: Value,
    /// It holds a secret for this device: only this text, which says when it differs, is kept of it.
    pub secret: Option<String>,
}

/// The Link's own side. None of it is called with the state held.
pub trait Side: Send + Sync {
    /// Whose device it is. Nothing when it isn't paired any more, or its member left the team.
    fn principal(&self, device: &str) -> Option<Principal>;
    /// "phone", "desktop", "gadget" or "browser".
    fn device_kind(&self, device: &str) -> Option<String>;
    /// The team as it is kept.
    fn team(&self) -> Arc<Value>;
    /// Goes up whenever anything that is asked here changed.
    fn revision(&self) -> u64;
    /// Tells of each change of [`Side::revision`].
    fn changes(&self) -> watch::Receiver<u64>;
    /// A device was there just now.
    fn heard(&self, _device: &str) {}

    /// One of the parts that are the Link's: "meta", "team", "phones", "host", "asks", "voice",
    /// "credentials", "typing", as an owner's device with admin mode on has it. Null when there is
    /// none.
    fn part(&self, _name: &str) -> Value {
        Value::Null
    }
    /// The paired devices of a member, as the "team" part of theirs lists them.
    fn member_devices(&self, _member: &str) -> Value {
        Value::Null
    }
    /// The chats that each person's sections take by their rules: `{ person: { chat: [section] } }`.
    /// `touched` are the chats that changed since it was asked last, or nothing when any may have.
    fn section_matches(&self, _touched: Option<&BTreeSet<String>>) -> Arc<Value> {
        Arc::new(json!({}))
    }
    /// The app's list of spaces as the parts are made from it now: what is put out elsewhere of a
    /// space that changed follows.
    fn spaces_seen(&self, records: &[Value]);
    /// The spaces as a person has them, from the app's own list.
    fn spaces_of(&self, records: &[Value], _person: &str) -> Vec<Value> {
        records.to_vec()
    }
    /// Gives what a cut of the parts for this person needs beside them.
    fn with_extra(&self, records: Option<&[Value]>, _person: &str, cut: &mut dyn FnMut(&Extra<'_>)) {
        cut(&Extra { spaces: records, ..Extra::default() });
    }
    /// What a gadget or a browser extension follows. `part` gives the value of any part of the
    /// owner's. Nothing for every other device.
    fn small_view(&self, _device: &str, _part: &dyn Fn(&str) -> Value) -> Option<Small> {
        None
    }
    /// A person's own four spaces are there before their device is first sent its parts.
    fn ready_spaces(&self, _person: &str) -> BoxFuture<()> {
        Box::pin(async {})
    }
}
