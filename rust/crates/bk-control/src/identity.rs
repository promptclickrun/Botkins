//! Who this command line sends as, when it is not the person. Follows
//! `desktop/desktop/terminal/identity.mjs`.
//!
//! An agent that lives outside Botkins reaches a bot through `botkins chat`, and without this its
//! messages would look like the owner's own. So one identity may be set for this host
//! (`botkins identity set …`), and every message the control socket sends then carries it as the
//! message's `from`, unless the caller says not to (`--no-identity`):
//!
//! ```text
//! { kind: "agent", agentId: "agent_" + 32 lowercase hex, name, role?, about?, source?, emoji?, hostName?, via: "external" }
//! ```
//!
//! That is the whole marker. The id is minted here, on the first set, and never taken from a
//! caller, so a rename keeps it and a caller cannot borrow another agent's. The identity lives in
//! `<dataDir>/agent-identity.json`, this user only (0600, written atomically). Clearing takes the
//! name and the rest away and keeps the id in the file, so setting an identity again later is the
//! same agent coming back. A broken file must never turn an agent's message into the owner's.

use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{
    Error, Json, Map, Result, Value, js, json,
    os::{self, DirBuilderExt, MetadataExt, OpenOptionsExt},
};
use parking_lot::Mutex;
use regex::Regex;

pub const AGENT_IDENTITY_FILE: &str = "agent-identity.json";
/// The fields an identity holds, and how long each may be (in characters, as JavaScript counts them).
const LIMITS: [(&str, usize); 6] = [("name", 60), ("role", 80), ("about", 240), ("source", 40), ("emoji", 16), ("hostName", 60)];
/// What a caller may set. `hostName` is this computer's own name at the moment a message is sent,
/// so it is never set or kept.
pub const IDENTITY_FIELDS: [&str; 5] = ["name", "role", "about", "source", "emoji"];
const LABELS: [(&str, &str); 6] = [
    ("name", "The agent's name"),
    ("role", "The agent's role"),
    ("about", "The about text"),
    ("source", "The source"),
    ("emoji", "The emoji"),
    ("hostName", "This computer's name"),
];

/// An outside agent's id, as this file mints it and as a message's `from` carries it.
pub static AGENT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^agent_[0-9a-f]{32}$").expect("a fixed pattern"));
/// Characters that are not shown as they are: control and format characters, line separators,
/// invisible fillers, variation selectors and the tag block.
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
        .expect("a fixed pattern")
});
static BRACKETS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\[\]<>]").expect("a fixed pattern"));

/// A refusal in plain words, with a code a script can test.
fn refusal(message: impl Into<String>, code: &str) -> Error {
    Error::coded(code, message)
}

/// A field the host does not know has no limit: in JavaScript the comparison with `undefined` is never true.
fn limit_of(field: &str) -> Option<usize> {
    LIMITS.iter().find(|(name, _)| *name == field).map(|(_, limit)| *limit)
}

fn label_of(field: &str) -> &'static str {
    LABELS.iter().find(|(name, _)| *name == field).map_or("That", |(_, label)| label)
}

/// One field, checked: the text trimmed, or nothing when there is none (nothing, or nothing but
/// spaces). Anything else that is wrong is refused in plain words, never fixed up quietly.
pub fn identity_field(field: &str, value: &Value) -> Result<Option<String>> {
    if value.is_null() {
        return Ok(None);
    }
    let label = label_of(field);
    let Some(given) = value.as_str() else { return Err(refusal(format!("{label} is text, in one line."), "BAD_ARGUMENT")) };
    let text = js::trim(given);
    if text.is_empty() {
        return Ok(None);
    }
    if let Some(limit) = limit_of(field).filter(|limit| js::len(text) > *limit) {
        return Err(refusal(format!("{label} is too long: {limit} characters at most."), "BAD_ARGUMENT"));
    }
    if BRACKETS.is_match(text) {
        return Err(refusal(
            format!(
                "{label} can't hold [, ], < or >. Brackets are how a message says who sent it and where a quoted conversation ends, so a name with them could look like somebody else or close the quote early."
            ),
            "BAD_ARGUMENT",
        ));
    }
    if UNSHOWN.is_match(text) {
        return Err(refusal(
            format!("{label} can't hold control characters, marks that turn text around, or characters that take no room. It is one line of plain text."),
            "BAD_ARGUMENT",
        ));
    }
    Ok(Some(text.to_owned()))
}

/// The marker a message carries as its `from`, or nothing when no identity is set. `host_name` is
/// the name of the computer the message was sent from; one that does not fit the rule above (too
/// long, brackets in it) is left out rather than cut down, and never stops the message.
pub fn external_agent_from(identity: &Value, host_name: Option<&str>) -> Option<Value> {
    let id = identity.text("agentId").filter(|id| AGENT_ID.is_match(id))?;
    let name = identity.filled("name")?;
    let host = host_name.and_then(|host| identity_field("hostName", &json!(host)).ok().flatten());
    let mut mark = Map::new();
    mark.insert("kind".into(), json!("agent"));
    mark.insert("agentId".into(), json!(id));
    mark.insert("name".into(), json!(name));
    for field in ["role", "about", "source", "emoji"] {
        if let Some(value) = identity.filled(field) {
            mark.insert(field.into(), json!(value));
        }
    }
    if let Some(host) = host {
        mark.insert("hostName".into(), json!(host));
    }
    mark.insert("via".into(), json!("external"));
    Some(Value::Object(mark))
}

/// An outside agent's marker, checked whole, or nothing when it is not one. A field that is too
/// long, holds a second line, a bracket or a character that takes no room, a key the marker does
/// not hold, or an id that is already a bot's or a person's here turns the whole marker away.
pub fn agent_from(raw: &Value, bots: &[Value], team: &Value) -> Option<Value> {
    let fields = raw.as_object()?;
    let id = raw.text("agentId").filter(|id| raw.text("kind") == Some("agent") && AGENT_ID.is_match(id))?;
    let known = |key: &String| matches!(key.as_str(), "kind" | "agentId" | "via") || LIMITS.iter().any(|(name, _)| name == key);
    if !fields.keys().all(known) {
        return None;
    }
    let ids_of = |items: &[Value]| items.iter().filter_map(|item| item.text("id").map(str::to_owned)).collect::<Vec<_>>();
    let taken = ["owner".to_owned()].into_iter().chain(ids_of(bots)).chain(ids_of(team.list("members"))).chain(ids_of(team.list("people")));
    if taken.into_iter().any(|taken| taken == id) {
        return None;
    }
    let wide = |text: &str| BRACKETS.is_match(text) || UNSHOWN.is_match(text);
    let mut marker = Map::new();
    marker.insert("kind".into(), json!("agent"));
    marker.insert("agentId".into(), json!(id));
    for (field, limit) in LIMITS {
        let value = raw.at(field);
        if value.is_null() {
            continue;
        }
        let text = js::trim(value.as_str()?);
        if text.is_empty() {
            continue;
        }
        if js::len(text) > limit || wide(text) {
            return None;
        }
        marker.insert(field.into(), json!(text));
    }
    marker.get("name")?;
    marker.insert("via".into(), json!("external"));
    Some(Value::Object(marker))
}

/// What the file holds, as far as it can be read.
struct Saved {
    /// The id worth keeping, also when the rest is not an identity.
    agent_id: Option<String>,
    identity: Option<Value>,
    /// Why the file is not an identity that can be used.
    problem: Option<String>,
    /// The file is there but can't be read at all: nothing may be written over it blind, or the id
    /// in it would be lost without anybody being told.
    unreadable: bool,
}

/// This host's agent identity, read from the file each time it is asked for (so a set from one
/// command line is seen by the next message, with nothing kept in memory to go stale).
pub struct AgentIdentity {
    folder: Box<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    log: Box<dyn Fn(&str) + Send + Sync>,
    /// One line for one bad file, not one for every message sent while it sits there.
    complained: Mutex<Option<String>>,
}

impl AgentIdentity {
    /// `folder` says where `agent-identity.json` lives, read each time: a host built without paths
    /// has no identity, and only a set says so out loud.
    pub fn new(folder: impl Fn() -> Option<PathBuf> + Send + Sync + 'static, log: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self { folder: Box::new(folder), log: Box::new(log), complained: Mutex::new(None) }
    }

    pub fn file(&self) -> Option<PathBuf> {
        (self.folder)().filter(|folder| !folder.as_os_str().is_empty()).map(|folder| folder.join(AGENT_IDENTITY_FILE))
    }

    fn invalid(&self, path: &Path, why: &str, mark: &str, agent_id: Option<String>) -> Saved {
        let said = format!("{} {why} {mark}", path.display());
        let problem =
            format!("The agent identity in {} {why}. Fix the file, set or clear the identity, or use --no-identity to send as yourself.", path.display());
        let mut complained = self.complained.lock();
        if complained.as_deref() != Some(said.as_str()) {
            *complained = Some(said);
            (self.log)(&problem);
        }
        Saved { agent_id, identity: None, problem: Some(problem), unreadable: false }
    }

    fn read(&self) -> Saved {
        let none = Saved { agent_id: None, identity: None, problem: None, unreadable: false };
        let Some(path) = self.file() else { return none };
        let entry = match os::lstat(&path) {
            Ok(entry) => entry,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return none,
            Err(error) => return Saved { unreadable: true, ..self.invalid(&path, &format!("can't be read ({})", code_of(&error)), &code_of(&error), None) },
        };
        if !entry.is_file() {
            return Saved { unreadable: true, ..self.invalid(&path, "is not a regular file", &entry.mode().to_string(), None) };
        }
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => return Saved { unreadable: true, ..self.invalid(&path, &format!("can't be read ({})", code_of(&error)), &code_of(&error), None) },
        };
        let size = bytes.len().to_string();
        let Some(saved) = std::str::from_utf8(&bytes).ok().and_then(|text| serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(text)).ok())
        else {
            return self.invalid(&path, "is not valid UTF-8 JSON", &size, None);
        };
        let Some(agent_id) = saved.text("agentId").filter(|id| AGENT_ID.is_match(id)).map(str::to_owned) else {
            return self.invalid(&path, "holds no agent id this version knows", &size, None);
        };
        let keys: Vec<&String> = saved.as_object().map(|fields| fields.keys().collect()).unwrap_or_default();
        if keys.len() == 1 {
            return Saved { agent_id: Some(agent_id), identity: None, problem: None, unreadable: false };
        }
        if keys.iter().any(|key| key.as_str() != "agentId" && !IDENTITY_FIELDS.contains(&key.as_str())) {
            return self.invalid(&path, "holds an unknown field", &size, Some(agent_id));
        }
        let built = (|| -> Result<Value> {
            let mut identity = Map::new();
            identity.insert("agentId".into(), json!(agent_id));
            for field in IDENTITY_FIELDS {
                let value = identity_field(field, saved.at(field))?;
                if field == "name" && value.is_none() {
                    return Err(Error::new("no name"));
                }
                if let Some(value) = value {
                    identity.insert(field.into(), json!(value));
                }
            }
            Ok(Value::Object(identity))
        })();
        match built {
            Ok(identity) => {
                *self.complained.lock() = None;
                Saved { agent_id: Some(agent_id), identity: Some(identity), problem: None, unreadable: false }
            }
            Err(_) => self.invalid(&path, "holds an invalid name or profile field", &size, Some(agent_id)),
        }
    }

    fn write(&self, identity: &Value) -> Result<()> {
        let Some(path) = self.file() else { return Err(refusal("This copy of Botkins has no data folder to keep an agent identity in.", "UNSUPPORTED")) };
        let saved = (|| -> std::io::Result<()> {
            if let Some(folder) = path.parent() {
                std::fs::DirBuilder::new().recursive(true).mode(0o700).create(folder)?;
            }
            write_atomic(&path, format!("{}\n", js::stringify_indented(identity, 2)).as_bytes())
        })();
        saved.map_err(|error| refusal(format!("The agent identity could not be saved in {}: {error}.", path.display()), "IDENTITY_NOT_SAVED"))?;
        *self.complained.lock() = None;
        Ok(())
    }

    fn readable(&self) -> Result<Saved> {
        let state = self.read();
        if state.unreadable {
            let path = self.file().unwrap_or_default();
            return Err(refusal(
                format!(
                    "The agent identity in {} can't be read, so it was left as it is rather than written over. Look at that file's permissions, then try again.",
                    path.display()
                ),
                "IDENTITY_NOT_SAVED",
            ));
        }
        Ok(state)
    }

    /// Only a missing or explicitly cleared identity permits an ordinary person send.
    pub fn get(&self) -> Result<Option<Value>> {
        let state = self.read();
        match state.problem {
            Some(problem) => Err(refusal(problem, "IDENTITY_INVALID")),
            None => Ok(state.identity),
        }
    }

    /// Sets the identity and answers it. A name is always needed. A field that is named changes, one
    /// given as "" or null is taken away, and one left out stays as it was, so a rename keeps the
    /// role and the rest. The id is the one already in the file, or a new one minted here.
    pub fn set(&self, fields: &Value) -> Result<Value> {
        let Some(given_fields) = fields.as_object() else {
            return Err(refusal("Give the agent identity as an object with a name, and a role, an about, a source or an emoji if you like.", "BAD_ARGUMENT"));
        };
        if given_fields.keys().any(|key| !IDENTITY_FIELDS.contains(&key.as_str())) {
            return Err(refusal(
                "An agent identity holds a name, a role, an about, a source and an emoji, and nothing else. Its id is minted here, and it is not a bot of this workspace.",
                "BAD_ARGUMENT",
            ));
        }
        let mut given = Map::new();
        for field in IDENTITY_FIELDS {
            if given_fields.contains_key(field) {
                given.insert(field.into(), identity_field(field, fields.at(field))?.map_or(Value::Null, Value::String));
            }
        }
        if given.at("name").is_null() {
            return Err(refusal("Give the agent a name. It is the name its messages go out under.", "BAD_ARGUMENT"));
        }
        let before = self.readable()?;
        let mut identity = Map::new();
        identity.insert("agentId".into(), json!(before.agent_id.unwrap_or_else(|| format!("agent_{}", hex(&bk_base::random_bytes::<16>())))));
        for field in IDENTITY_FIELDS {
            let value =
                if given.contains_key(field) { given.at(field).clone() } else { before.identity.as_ref().map_or(Value::Null, |own| own.at(field).clone()) };
            if !value.is_null() {
                identity.insert(field.into(), value);
            }
        }
        let identity = Value::Object(identity);
        self.write(&identity)?;
        Ok(identity)
    }

    /// Takes the identity away, so messages go out as the person again, and keeps the id in the
    /// file: setting one later is the same agent. A file with no id worth keeping goes altogether.
    pub fn clear(&self) -> Result<Option<Value>> {
        let Some(path) = self.file() else { return Ok(None) };
        let state = self.readable()?;
        match state.agent_id {
            Some(agent_id) => self.write(&json!({"agentId": agent_id}))?,
            None => {
                match std::fs::remove_file(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(refusal(format!("The agent identity in {} could not be taken away: {error}.", path.display()), "IDENTITY_NOT_SAVED"));
                    }
                }
                *self.complained.lock() = None;
            }
        }
        Ok(None)
    }
}

fn code_of(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "EACCES".into(),
        std::io::ErrorKind::NotFound => "ENOENT".into(),
        _ => error.raw_os_error().map_or_else(|| "an error".into(), |code| format!("errno {code}")),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Writes a file whole and puts it in place in one rename, readable by this user only.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let temp = PathBuf::from(format!("{}.{}.{}.tmp", path.display(), std::process::id(), bk_base::uuid()));
    let written = (|| {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
        file.write_all(data)?;
        file.sync_all()?;
        // Windows can hold the file for a moment, and won't rename one that is still open here.
        drop(file);
        os::rename(&temp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}
