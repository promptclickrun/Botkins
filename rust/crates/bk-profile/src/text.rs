//! The small text rules of the profile (`profile.mjs`: `text`, `avatarText`, `safeCode`, `hostView`, `sessionView`).
//!
//! Lengths are JavaScript's: a limit of 32 is 32 UTF-16 units.

use bk_base::{Json, Value, js, json};

/// The most a name, a label or an address may be.
pub(crate) const LIMIT: usize = 120;
/// The most an email may be.
pub(crate) const EMAIL_LIMIT: usize = 254;
/// The most a profile's name may be.
pub(crate) const PROFILE_NAME_LIMIT: usize = 60;
/// The avatars a profile may choose, the empty one included.
pub const PROFILE_AVATARS: [&str; 9] = ["", "🌱", "🌊", "🌙", "☀️", "🦊", "🐈", "🌻", "🪐"];

/// A text with something in it, trimmed and cut to `max`; nothing for anything else.
pub(crate) fn text(value: &Value, max: usize) -> String {
    match value.as_str().map(js::trim) {
        Some(trimmed) if !trimmed.is_empty() => js::head(trimmed, max).to_owned(),
        _ => String::new(),
    }
}

/// An avatar: text of at most 32 units without control characters.
pub(crate) fn avatar_text(value: &Value) -> String {
    text(value, 32).chars().filter(|c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}')).collect()
}

/// A short code: letters, digits, `_` and `-` only.
pub(crate) fn safe_code(value: &Value) -> String {
    text(value, 64).chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-')).collect()
}

/// A computer of the profile's directory, as the window and the profile service see it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostView {
    pub server_id: String,
    pub server_key: String,
    pub name: String,
    /// Where it can be reached, at most 16.
    pub hosts: Vec<String>,
    /// A team member's computer.
    pub member: bool,
}

impl HostView {
    /// As the window shows it: `{ serverId, serverKey, name, hosts, member? }`.
    pub fn to_value(&self) -> Value {
        let mut view = json!({"serverId": self.server_id, "serverKey": self.server_key, "name": self.name, "hosts": self.hosts});
        if self.member {
            view["member"] = Value::Bool(true);
        }
        view
    }

    /// What the profile service is told of it.
    pub fn to_profile_host(&self) -> bk_linkclient::enroll::ProfileHost {
        bk_linkclient::enroll::ProfileHost {
            server_id: self.server_id.clone(),
            server_key: self.server_key.clone(),
            name: self.name.clone(),
            hosts: self.hosts.clone(),
            member: self.member.then_some(true),
        }
    }

    /// The text that says whether a binding is still current: the same host with the same key, name and addresses.
    pub(crate) fn fingerprint(&self) -> String {
        js::stringify(&json!({"serverKey": self.server_key, "name": self.name, "hosts": self.hosts, "member": self.member}))
    }
}

/// `hostView`: a computer that has an id and a key, with its text cut to size.
pub fn host_view(host: &Value) -> Option<HostView> {
    if !host.is_object() && !host.is_array() {
        return None;
    }
    let server_id = text(host.at("serverId"), 128);
    let server_key = text(host.at("serverKey"), 256);
    if server_id.is_empty() || server_key.is_empty() {
        return None;
    }
    let name = text(host.at("name"), LIMIT);
    Some(HostView {
        server_id,
        server_key,
        name: if name.is_empty() { "Computer".to_owned() } else { name },
        hosts: host.texts("hosts").into_iter().take(16).map(str::to_owned).collect(),
        member: host.yes("member"),
    })
}

/// `sessionView`, which is also `publicProfile`: the person's identity without the token.
pub fn public_profile(session: &Value) -> Option<Value> {
    if !session.is_object() && !session.is_array() {
        return None;
    }
    let first = session.at("profileId");
    let profile_id = text(if first.is_null() { session.at("id") } else { first }, 160);
    if profile_id.is_empty() {
        return None;
    }
    let name = text(session.at("name"), LIMIT);
    let mut view = json!({"profileId": profile_id, "name": if name.is_empty() { "Botkins profile".to_owned() } else { name }});
    for (key, max) in [("email", EMAIL_LIMIT), ("avatar", 32), ("deviceId", 160)] {
        let value = text(session.at(key), max);
        if !value.is_empty() {
            view[key] = Value::String(value);
        }
    }
    Some(view)
}

/// The address of the hosted page for a sign-in attempt, or nothing without an id.
pub(crate) fn start_url(attempt: &Value) -> String {
    let id = text(attempt.at("id"), 200);
    if id.is_empty() { String::new() } else { format!("{}/#{}", bk_linkclient::profile::PROFILE_ORIGIN, js::encode_component(&id)) }
}
