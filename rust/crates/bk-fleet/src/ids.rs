//! Scoped ids and the checks that go with choosing a computer, following the first part of
//! `desktop/desktop/unified-hosts.mjs`.
//!
//! Local entities keep their raw ids. Another computer's entities are given reversible, URL-safe
//! ids of the form `rh~<encodedHostId>~<rawId>`, so every surface can tell whose a thing is.

use bk_base::js;
use bk_base::json::{Json, Value};
use bk_base::{Error, Result};

/// The id of this computer in the unified view.
pub const LOCAL_HOST_ID: &str = "local";
/// What a scoped id starts with.
pub const SCOPED_PREFIX: &str = "rh~";
/// The calls that follow Settings for host-wide learning. A bot's own switch follows its scoped id.
pub const LEARNING_POLICY_METHODS: [&str; 2] = ["learningPolicy", "setLearningPolicy"];
/// What a merged built-in space's id starts with.
pub const MERGED_BUILTIN_PREFIX: &str = "unified~builtin~";
const MERGEABLE_BUILTINS: [&str; 4] = ["today", "feed", "ideas", "goals"];

/// A scoped id taken apart.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Scoped {
    /// The computer that owns it.
    pub host_id: String,
    /// Its id on that computer.
    pub raw_id: String,
}

/// The computer Settings applies to in the unified view: the chosen remote while it is still in the
/// view (`remotes` are the rows of the view, each `{ host: { id }, snapshot }`), else this computer.
pub fn active_settings_host_id(chosen: Option<&str>, remotes: &[Value]) -> String {
    match chosen {
        Some(chosen) if !chosen.is_empty() && chosen != LOCAL_HOST_ID => {
            if remotes.iter().any(|entry| entry.at("host").text("id") == Some(chosen)) {
                chosen.to_owned()
            } else {
                LOCAL_HOST_ID.to_owned()
            }
        }
        _ => LOCAL_HOST_ID.to_owned(),
    }
}

/// What Settings shows of the chosen computer, or nothing when it is not in the view. Only Settings
/// follows the selector; the merged chat surface keeps its own local defaults.
pub fn settings_view_for(chosen: &str, remotes: &[Value]) -> Option<Value> {
    let entry = remotes.iter().find(|entry| entry.at("host").text("id") == Some(chosen))?;
    let snapshot = entry.at("snapshot");
    let mut view = bk_base::Map::new();
    view.insert("host".into(), entry.at("host").clone());
    for key in ["settings", "team", "adminMode", "mcpServers", "plugins", "skills", "providers", "remotePhones", "macTools"] {
        if snapshot.has(key) {
            view.insert(key.into(), snapshot.at(key).clone());
        }
    }
    if bk_base::json::truthy(snapshot.at("hooks")) {
        view.insert("hooks".into(), snapshot.at("hooks").clone());
    }
    let proactive = snapshot.at("proactive");
    if bk_base::json::truthy(proactive) {
        let mut kept = bk_base::Map::new();
        for key in ["enabled", "chatMode"] {
            if proactive.has(key) {
                kept.insert(key.into(), proactive.at(key).clone());
            }
        }
        view.insert("proactive".into(), Value::Object(kept));
    }
    Some(Value::Object(view))
}

/// A host selection or setting may have changed while a dialog or snapshot was pending. A guard can
/// veto a write, never redirect it.
pub fn check_settings_target(guard: &Value, host: &str, settings: &Value, member: bool) -> Result<()> {
    if guard.text("host") != Some(host) {
        return Err(Error::new("The selected computer changed. Reopen this setting and try again."));
    }
    let area = guard.at("area");
    if !bk_base::json::truthy(area) {
        return Ok(());
    }
    if member {
        return Err(Error::new("You no longer have permission to undo this change."));
    }
    let current = match area.as_str() {
        Some("quietHours") => settings.at("notifications").at("quietHours"),
        Some("general") => settings,
        Some(area) => settings.at(area),
        None => &Value::Null,
    };
    let key = guard.text("key").unwrap_or("");
    // `!==` on an object is identity: only what is plain can still be the same.
    let same = current
        .as_object()
        .is_some_and(|object| object.get(key).is_some_and(|held| !held.is_object() && !held.is_array() && guard.has("after") && held == guard.at("after")));
    if !same {
        return Err(Error::new("This setting changed elsewhere. Nothing was undone."));
    }
    Ok(())
}

/// Binds writes to the bot's computer or, for host-wide changes, the Settings computer. Never
/// redirects a retry after switching computers. The last argument is the computer the person saw; it
/// is taken off `args`.
pub fn check_learning_target(args: &mut Vec<Value>, mut target: String, unified: bool) -> Result<()> {
    if args.len() != 2 {
        return Err(Error::new("Name the computer this learning change is for."));
    }
    let expected = args.pop().unwrap_or(Value::Null);
    if unified && bk_base::json::truthy(args[0].at("agent")) {
        if args[0].has("learn") || args[0].has("showUpdates") {
            return Err(Error::new("Change the bot's learning switch separately."));
        }
        target = host_of_id(args[0].at("agent").text("botId").unwrap_or(""));
    }
    if expected.as_str() != Some(target.as_str()) {
        return Err(Error::new("The selected computer changed. Nothing was saved there."));
    }
    Ok(())
}

/// Virtual space id for a merged built-in space across computers.
pub fn merged_builtin_space_id(builtin: &str) -> String {
    format!("{MERGED_BUILTIN_PREFIX}{builtin}")
}

/// `unified~builtin~<kind>` back into the kind, or nothing.
pub fn parse_merged_builtin_space_id(id: &str) -> Option<&str> {
    let kind = id.strip_prefix(MERGED_BUILTIN_PREFIX)?;
    MERGEABLE_BUILTINS.contains(&kind).then_some(kind)
}

/// Whether the id is a merged built-in space's.
pub fn is_merged_builtin_space_id(id: &str) -> bool {
    parse_merged_builtin_space_id(id).is_some()
}

/// Only built-in today/feed/ideas/goals spaces with `mine: true` merge across computers. Never by name.
pub fn is_mergeable_builtin_space(space: &Value) -> bool {
    space.at("mine") == &Value::Bool(true) && space.text("builtin").is_some_and(|builtin| MERGEABLE_BUILTINS.contains(&builtin))
}

/// Prefixes `raw_id` with `host_id` when that is another computer. Idempotent: a scoped id or a local
/// one comes back as it is.
pub fn scope_id(host_id: &str, raw_id: &str) -> String {
    if raw_id.is_empty() || host_id.is_empty() || host_id == LOCAL_HOST_ID || raw_id.starts_with(SCOPED_PREFIX) {
        return raw_id.to_owned();
    }
    format!("{SCOPED_PREFIX}{}~{raw_id}", js::encode_component(host_id).replace('~', "%7E"))
}

/// A scoped id back into its computer and its own id, or nothing for a local or unscoped id.
pub fn parse_scoped_id(id: &str) -> Option<Scoped> {
    let rest = id.strip_prefix(SCOPED_PREFIX)?;
    let sep = rest.find('~')?;
    // The JS counts UTF-16 units: the host part must have something, and so must what follows.
    let before = js::len(&rest[..sep]);
    let after = js::len(&rest[sep + 1..]);
    if before == 0 || after == 0 {
        return None;
    }
    let host_id = js::decode_component(&rest[..sep])?;
    let raw_id = rest[sep + 1..].to_owned();
    if host_id.is_empty() || raw_id.is_empty() {
        return None;
    }
    Some(Scoped { host_id, raw_id })
}

/// Strips the computer's prefix if there is one.
pub fn unscope_id(id: &str) -> String {
    parse_scoped_id(id).map_or_else(|| id.to_owned(), |parsed| parsed.raw_id)
}

/// The computer an id belongs to (`"local"` when unscoped).
pub fn host_of_id(id: &str) -> String {
    parse_scoped_id(id).map_or_else(|| LOCAL_HOST_ID.to_owned(), |parsed| parsed.host_id)
}

/// Whether the id belongs to another computer.
pub fn is_scoped_id(id: &str) -> bool {
    parse_scoped_id(id).is_some()
}
