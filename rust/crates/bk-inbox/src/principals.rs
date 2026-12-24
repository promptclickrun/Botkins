//! External principals: agents outside Botkins that enrolled with an invitation. Follows
//! `external-agents/principals.mjs`.
//!
//! The host's own record of who they are and what they may do, kept in `external-principals.db`
//! (SQLite, WAL, this user only), which the JavaScript host opens as well. It holds one-use,
//! expiring invitations (only a hash of the code), principals (a stable id, a profile it gave
//! itself, a role and its own overrides), credentials (several per principal, each only a hash),
//! the owner's roles beside the built-in templates, and an audit log that never holds a secret.
//!
//! Nothing here is cached: each decision reads the current rows, so a policy change or a revocation
//! applies to the next call, also one already queued. A [`Caller`] comes only from
//! [`Principals::authenticate`], so no request field can name a principal.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use bk_base::{Json, Map, Value, js, json, now_ms};
use hmac::{Hmac, KeyInit, Mac};
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::Sha256;
use std::sync::LazyLock;

use crate::{
    fault::{Done, Fault},
    identity::{AGENT_ID, IDENTITY_FIELDS, external_agent_from, identity_field},
    policy::{self, DEFAULT_TEMPLATE, Decision, Policy, bots_with, clean_policy, decide, template_of, templates},
    util::{self, base64url, from_base64url, random_base64url, random_hex, same_bytes, sha256_hex},
};

pub const PRINCIPALS_DB: &str = "external-principals.db";
pub const SCHEMA_VERSION: i64 = 1;
/// An invitation lasts at least, by default, and at most this long, in milliseconds.
pub const INVITATION_MIN: i64 = 10 * 60_000;
pub const INVITATION_DEFAULT: i64 = 24 * 60 * 60_000;
pub const INVITATION_MAX: i64 = 30 * 24 * 60 * 60_000;
pub const MAX_ACTIVE_CREDENTIALS: i64 = 10;
pub const MAX_PENDING_INVITATIONS: i64 = 100;
pub const MAX_ROLES: i64 = 100;
pub const MAX_ROLE_NAME: usize = 40;
pub const MAX_NOTE: usize = 120;
pub const MAX_DELEGATION_DEPTH: usize = 8;
pub const MAX_AUDIT_PAGE: i64 = 500;
const INVITE_PREFIX: &str = "bkinv1_";
const TOKEN_PREFIX: &str = "bkx1.";

static CREDENTIAL_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^xc_[0-9a-f]{24}$").expect("a fixed pattern"));
static ROLE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^xr_[0-9a-f]{20}$").expect("a fixed pattern"));
static INVITATION_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^xi_[0-9a-f]{20}$").expect("a fixed pattern"));
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}]").expect("a fixed pattern"));

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  policy TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  role_id TEXT NOT NULL,
  overrides TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'rotated', 'revoked')),
  created_at INTEGER NOT NULL,
  replaced_by TEXT,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS credentials_principal ON credentials(principal_id);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role_id TEXT NOT NULL,
  overrides TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  principal_id TEXT,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  principal_id TEXT,
  target TEXT,
  detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_principal ON audit(principal_id, seq);
";

/// The time, in milliseconds since 1970. Tests hold it.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// The system clock.
pub fn system_clock() -> Clock {
    Arc::new(now_ms)
}

/// Who did something that is written in the audit log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Actor {
    /// The owner, from this computer's window, or from a paired device of theirs.
    Owner { device_id: Option<String> },
    /// An external agent, by its own id.
    External(String),
}

impl Actor {
    /// The owner at this computer.
    pub fn owner() -> Self {
        Self::Owner { device_id: None }
    }

    /// The owner on one of their devices. A device id that is empty or longer than 80 characters
    /// is not kept.
    pub fn owner_on(device_id: &str) -> Self {
        Self::Owner { device_id: (!device_id.is_empty() && js::len(device_id) <= 80).then(|| device_id.to_owned()) }
    }

    fn to_value(&self) -> Value {
        match self {
            Self::Owner { device_id: Some(id) } => json!({"kind": "owner", "deviceId": id}),
            Self::Owner { device_id: None } => json!({"kind": "owner"}),
            Self::External(principal) => json!({"kind": "external", "principalId": principal}),
        }
    }
}

/// An agent that signed in with a credential. Only [`Principals::authenticate`] makes one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caller {
    principal_id: String,
    credential_id: String,
}

impl Caller {
    pub fn principal_id(&self) -> &str {
        &self.principal_id
    }

    pub fn credential_id(&self) -> &str {
        &self.credential_id
    }
}

/// What an enrollment, an issued credential or a rotation gives: the token is shown once and never kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issued {
    pub principal_id: String,
    pub credential_id: String,
    pub token: String,
}

impl Issued {
    /// `{ principalId, credentialId, token }`.
    pub fn to_value(&self) -> Value {
        json!({"principalId": self.principal_id, "credentialId": self.credential_id, "token": self.token})
    }
}

/// A role: a built-in template, or one of the owner's.
#[derive(Clone, Debug)]
pub struct Role {
    pub id: String,
    pub name: String,
    pub template: bool,
    pub policy: Policy,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Role {
    pub fn to_value(&self) -> Value {
        if self.template {
            json!({"id": self.id, "name": self.name, "template": true, "policy": self.policy.to_value()})
        } else {
            json!({"id": self.id, "name": self.name, "policy": self.policy.to_value(), "createdAt": self.created_at, "updatedAt": self.updated_at})
        }
    }
}

/// Where a sealed record of who started a piece of work is read.
#[derive(Clone, Debug, PartialEq)]
pub struct Provenance {
    pub principal_id: String,
    pub credential_id: String,
    pub origin: Option<String>,
    pub chain: Vec<String>,
    pub at: Value,
}

impl Provenance {
    /// `{ principalId, credentialId, origin, chain, at }`.
    pub fn to_value(&self) -> Value {
        json!({"principalId": self.principal_id, "credentialId": self.credential_id, "origin": self.origin, "chain": self.chain, "at": self.at})
    }
}

struct Row {
    id: String,
    profile: String,
    role_id: String,
    overrides: String,
    status: String,
    origin: String,
    created_at: i64,
    updated_at: i64,
    revoked_at: Option<i64>,
}

fn principal_row(db: &Connection, id: &str) -> Done<Option<Row>> {
    if !AGENT_ID.is_match(id) {
        return Ok(None);
    }
    Ok(db
        .query_row("SELECT id, profile, role_id, overrides, status, origin, created_at, updated_at, revoked_at FROM principals WHERE id = ?", [id], |row| {
            Ok(Row {
                id: row.get(0)?,
                profile: row.get(1)?,
                role_id: row.get(2)?,
                overrides: row.get(3)?,
                status: row.get(4)?,
                origin: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
                revoked_at: row.get(8)?,
            })
        })
        .optional()?)
}

fn parse(text: &str) -> Option<Value> {
    serde_json::from_str(text).ok()
}

fn parse_or(text: &str, fallback: Value) -> Value {
    parse(text).unwrap_or(fallback)
}

fn as_policy(value: Option<&Value>, partial: bool) -> Done<Policy> {
    clean_policy(value, partial).map_err(|error| Fault::agent("BAD_POLICY", error.0))
}

fn clean_profile(fields: &Value, require_name: bool) -> Done<Map> {
    let Some(map) = fields.as_object() else {
        return Err(Fault::bad("Give the agent's profile as an object with a name, and a role, an about, a source or an emoji if you like."));
    };
    if map.keys().any(|key| !IDENTITY_FIELDS.contains(&key.as_str())) {
        return Err(Fault::bad("A profile holds a name, a role, an about, a source and an emoji, and nothing else. The id is minted by this computer."));
    }
    let mut profile = Map::new();
    for field in IDENTITY_FIELDS {
        if let Some(value) = identity_field(field, map.at(field)).map_err(Fault::bad)? {
            profile.insert(field.into(), value.into());
        }
    }
    if require_name && !profile.contains_key("name") {
        return Err(Fault::bad("Give the agent a name. It is the name its messages go out under."));
    }
    Ok(profile)
}

fn refusal(code: &'static str, reason: &str) -> Decision {
    Decision::refused(code, reason)
}

fn invitation_closed() -> Decision {
    refusal("invitation_closed", "That invitation is not valid, has expired, or was already used.")
}

fn secret_hash(secret: &str) -> String {
    sha256_hex(format!("botkins-external-credential-v1:{secret}"))
}

fn invite_hash(code: &str) -> String {
    sha256_hex(format!("botkins-external-invite-v1:{code}"))
}

type Listener = Arc<dyn Fn() + Send + Sync>;

/// The principal store for one data folder.
pub struct Principals {
    path: PathBuf,
    db: Mutex<Connection>,
    now: Clock,
    key: Vec<u8>,
    listeners: Mutex<Vec<(u64, Listener)>>,
    next_listener: AtomicU64,
}

/// Keeps a listener until it is dropped.
pub struct Subscription {
    principals: std::sync::Weak<Principals>,
    id: u64,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if let Some(principals) = self.principals.upgrade() {
            principals.listeners.lock().retain(|(id, _)| *id != self.id);
        }
    }
}

impl Principals {
    /// Opens (or creates) the principal store in this data folder. `on_change` is told after every
    /// committed change, so the host can recheck pending work.
    pub fn open(dir: &Path, now: Clock) -> Done<Arc<Self>> {
        fs::create_dir_all(dir)?;
        let path = dir.join(PRINCIPALS_DB);
        let fresh = !path.exists();
        let db = Connection::open(&path)?;
        db.busy_timeout(std::time::Duration::from_millis(5000))?;
        if fresh {
            util::restrict_file(&path);
        }
        db.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
        db.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        let key = {
            db.execute_batch("BEGIN IMMEDIATE")?;
            let made = (|| -> Done<String> {
                db.execute_batch(SCHEMA_SQL)?;
                let version: Option<String> = db.query_row("SELECT value FROM meta WHERE key = 'schema'", [], |row| row.get(0)).optional()?;
                if let Some(version) = version
                    && js::parse_number(&version) > SCHEMA_VERSION as f64
                {
                    return Err(Fault::agent("NEWER_SCHEMA", format!("{} was written by a newer Botkins. Update Botkins to use it.", path.display())));
                }
                db.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', ?)", [SCHEMA_VERSION.to_string()])?;
                db.execute("INSERT OR IGNORE INTO meta (key, value) VALUES ('provenance_key', ?)", [random_hex(32)])?;
                Ok(db.query_row("SELECT value FROM meta WHERE key = 'provenance_key'", [], |row| row.get(0))?)
            })();
            match made {
                Ok(key) => {
                    db.execute_batch("COMMIT")?;
                    key
                }
                Err(error) => {
                    let _ = db.execute_batch("ROLLBACK");
                    return Err(error);
                }
            }
        };
        Ok(Arc::new(Self { path, db: Mutex::new(db), now, key: unhex(&key), listeners: Mutex::new(Vec::new()), next_listener: AtomicU64::new(1) }))
    }

    /// Where the store is kept.
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn now(&self) -> i64 {
        (self.now)()
    }

    /// Calls `listener` after every committed change.
    pub fn on_change(self: &Arc<Self>, listener: impl Fn() + Send + Sync + 'static) -> Subscription {
        let id = self.next_listener.fetch_add(1, Ordering::SeqCst);
        self.listeners.lock().push((id, Arc::new(listener)));
        Subscription { principals: Arc::downgrade(self), id }
    }

    /// Takes every listener away.
    pub fn close(&self) {
        self.listeners.lock().clear();
    }

    /// Runs `work` in one write transaction, then tells the listeners, with nothing held.
    fn tx<T>(&self, work: impl FnOnce(&Connection) -> Done<T>) -> Done<T> {
        let result = {
            let db = self.db.lock();
            db.execute_batch("BEGIN IMMEDIATE")?;
            match work(&db) {
                Ok(value) => {
                    db.execute_batch("COMMIT")?;
                    Ok(value)
                }
                Err(error) => {
                    let _ = db.execute_batch("ROLLBACK");
                    Err(error)
                }
            }
        };
        if result.is_ok() {
            let listeners: Vec<Listener> = self.listeners.lock().iter().map(|(_, listener)| listener.clone()).collect();
            for listener in listeners {
                listener();
            }
        }
        result
    }

    fn read<T>(&self, work: impl FnOnce(&Connection) -> Done<T>) -> Done<T> {
        work(&self.db.lock())
    }

    fn audit(&self, db: &Connection, actor: &Actor, action: &str, principal: Option<&str>, target: Option<&str>, detail: Value) -> Done<()> {
        db.execute(
            "INSERT INTO audit (at, actor, action, principal_id, target, detail) VALUES (?, ?, ?, ?, ?, ?)",
            params![self.now(), actor.to_value().to_string(), action, principal, target, detail.to_string()],
        )?;
        Ok(())
    }

    // ── roles ───────────────────────────────────────────────────────────────────────────────────

    fn custom_role(&self, db: &Connection, id: &str) -> Done<Option<Role>> {
        let row: Option<(String, String, String, i64, i64)> = db
            .query_row("SELECT id, name, policy, created_at, updated_at FROM roles WHERE id = ?", [id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
            })
            .optional()?;
        let Some((id, name, policy, created_at, updated_at)) = row else { return Ok(None) };
        let stored = parse_or(&policy, json!({}));
        Ok(Some(Role { id, name, template: false, policy: as_policy(Some(&stored), false)?, created_at, updated_at }))
    }

    fn role_by_id(&self, db: &Connection, id: &str) -> Done<Option<Role>> {
        if let Some(template) = template_of(id) {
            return Ok(Some(Role {
                id: template.id.into(),
                name: template.name.into(),
                template: true,
                policy: template.policy,
                created_at: 0,
                updated_at: 0,
            }));
        }
        if ROLE_ID.is_match(id) { self.custom_role(db, id) } else { Ok(None) }
    }

    fn require_role(&self, db: &Connection, id: Option<&Value>) -> Done<Role> {
        let wanted = match id {
            None | Some(Value::Null) => Value::from(DEFAULT_TEMPLATE),
            Some(value) => value.clone(),
        };
        let found = match wanted.as_str() {
            Some(text) => self.role_by_id(db, text)?,
            None => None,
        };
        found.ok_or_else(|| Fault::agent("NO_ROLE", format!("There is no role {}.", js::string(&wanted))))
    }

    /// The built-in templates, then the owner's roles.
    pub fn list_roles(&self) -> Done<Vec<Role>> {
        self.read(|db| {
            let mut roles: Vec<Role> = templates()
                .into_iter()
                .map(|t| Role { id: t.id.into(), name: t.name.into(), template: true, policy: t.policy, created_at: 0, updated_at: 0 })
                .collect();
            let ids: Vec<String> = db.prepare("SELECT id FROM roles ORDER BY created_at, id")?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
            for id in ids {
                if let Some(role) = self.custom_role(db, &id)? {
                    roles.push(role);
                }
            }
            Ok(roles)
        })
    }

    /// Creates a role (no id) or replaces one. Every principal on it is governed by the new policy
    /// at its next call. `role` is `{ id?, name, policy }`.
    pub fn save_role(&self, role: &Value, actor: &Actor) -> Done<Role> {
        if !role.is_object() && !role.is_array() {
            return Err(Fault::bad("Give the role as { id?, name, policy }."));
        }
        if role.text("id").is_some_and(|id| template_of(id).is_some()) {
            return Err(Fault::agent("BUILTIN", "A built-in template can't be changed. Save a role of your own instead."));
        }
        let name = role.text("name").map(js::trim).unwrap_or_default();
        if name.is_empty() || js::len(name) > MAX_ROLE_NAME || UNSHOWN.is_match(name) {
            return Err(Fault::bad(format!("Give the role a name of up to {MAX_ROLE_NAME} characters.")));
        }
        let policy = as_policy(role.get("policy"), false)?;
        self.tx(|db| {
            let time = self.now();
            match role.get("id") {
                None => {
                    let count: i64 = db.query_row("SELECT COUNT(*) FROM roles", [], |row| row.get(0))?;
                    if count >= MAX_ROLES {
                        return Err(Fault::agent("TOO_MANY", format!("There are already {MAX_ROLES} roles.")));
                    }
                    let id = format!("xr_{}", random_hex(10));
                    db.execute(
                        "INSERT INTO roles (id, name, policy, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                        params![id, name, policy.to_value().to_string(), time, time],
                    )?;
                    self.audit(db, actor, "role.create", None, Some(&id), json!({"name": name, "policy": policy.to_value()}))?;
                    self.custom_role(db, &id)?.ok_or_else(|| Fault::Internal("a role that was just made is gone".into()))
                }
                Some(given) => {
                    let id = given.as_str().unwrap_or_default();
                    let before = self
                        .custom_role(db, id)?
                        .filter(|_| given.is_string())
                        .ok_or_else(|| Fault::agent("NO_ROLE", format!("There is no role {}.", js::string(given))))?;
                    db.execute("UPDATE roles SET name = ?, policy = ?, updated_at = ? WHERE id = ?", params![name, policy.to_value().to_string(), time, id])?;
                    self.audit(
                        db,
                        actor,
                        "role.update",
                        None,
                        Some(id),
                        json!({"name": name, "before": before.policy.to_value(), "after": policy.to_value()}),
                    )?;
                    self.custom_role(db, id)?.ok_or_else(|| Fault::Internal("a role that was just changed is gone".into()))
                }
            }
        })
    }

    /// Deletes a role nobody uses: not an active principal and not an open invitation.
    pub fn delete_role(&self, id: &str, actor: &Actor) -> Done<bool> {
        if template_of(id).is_some() {
            return Err(Fault::agent("BUILTIN", "A built-in template can't be deleted."));
        }
        self.tx(|db| {
            if self.custom_role(db, id)?.is_none() {
                return Err(Fault::agent("NO_ROLE", format!("There is no role {id}.")));
            }
            let users: i64 = db.query_row("SELECT COUNT(*) FROM principals WHERE role_id = ? AND status = 'active'", [id], |row| row.get(0))?;
            let open: i64 = db.query_row(
                "SELECT COUNT(*) FROM invitations WHERE role_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
                params![id, self.now()],
                |row| row.get(0),
            )?;
            if users != 0 || open != 0 {
                return Err(Fault::agent(
                    "IN_USE",
                    format!("That role is in use by {users} agent(s) and {open} open invitation(s). Move them to another role first."),
                ));
            }
            db.execute("DELETE FROM roles WHERE id = ?", [id])?;
            self.audit(db, actor, "role.delete", None, Some(id), json!({}))?;
            Ok(true)
        })
    }

    // ── invitations ─────────────────────────────────────────────────────────────────────────────

    /// A one-use invitation, from `{ roleId?, overrides?, note?, ttlMs? }`. The code is answered
    /// here once and kept only as a hash, so it can't be read back: lose it and make another.
    /// Returns the invitation as the owner sees it, and the code.
    pub fn create_invitation(&self, options: &Value, actor: &Actor) -> Done<(Value, String)> {
        let empty = Value::Object(Map::new());
        let options = if options.is_object() { options } else { &empty };
        let role_id = options.get("roleId").cloned();
        let role = self.read(|db| self.require_role(db, role_id.as_ref()))?;
        let own = as_policy(options.get("overrides"), true)?;
        let ttl = match options.get("ttlMs") {
            None => INVITATION_DEFAULT,
            Some(value) => bk_base::json::whole(value).unwrap_or(-1),
        };
        if options.get("ttlMs").is_some_and(|value| bk_base::json::whole(value).is_none()) || !(INVITATION_MIN..=INVITATION_MAX).contains(&ttl) {
            return Err(Fault::bad("An invitation lasts from 10 minutes to 30 days."));
        }
        let note = match options.get("note") {
            None | Some(Value::Null) => None,
            Some(value) => Some(js::trim(&js::string(value)).to_owned()),
        };
        if let Some(text) = note.as_deref().filter(|text| !text.is_empty())
            && (js::len(text) > MAX_NOTE || UNSHOWN.is_match(text))
        {
            return Err(Fault::bad(format!("A note is one line of up to {MAX_NOTE} characters.")));
        }
        let id = self.tx(|db| {
            let time = self.now();
            let open: i64 =
                db.query_row("SELECT COUNT(*) FROM invitations WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?", [time], |row| row.get(0))?;
            if open >= MAX_PENDING_INVITATIONS {
                return Err(Fault::agent("TOO_MANY", format!("There are already {MAX_PENDING_INVITATIONS} open invitations. Revoke some first.")));
            }
            let id = format!("xi_{}", random_hex(10));
            let code = format!("{INVITE_PREFIX}{}", random_base64url(24));
            db.execute(
                "INSERT INTO invitations (id, hash, role_id, overrides, note, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                params![id, invite_hash(&code), role.id, own.to_value().to_string(), note.as_deref().filter(|text| !text.is_empty()), time, time + ttl],
            )?;
            self.audit(db, actor, "invitation.create", None, Some(&id), json!({"roleId": role.id, "overrides": own.to_value(), "expiresAt": time + ttl}))?;
            Ok((id, code))
        })?;
        let invitation = self.invitation(&id.0)?.ok_or_else(|| Fault::Internal("an invitation that was just made is gone".into()))?;
        Ok((invitation, id.1))
    }

    /// An invitation as the owner sees it, or nothing when there is none.
    pub fn invitation(&self, id: &str) -> Done<Option<Value>> {
        self.read(|db| self.invitation_in(db, id))
    }

    fn invitation_in(&self, db: &Connection, id: &str) -> Done<Option<Value>> {
        if !INVITATION_ID.is_match(id) {
            return Ok(None);
        }
        type Invitation = (String, String, String, Option<String>, i64, i64, Option<i64>, Option<String>, Option<i64>);
        let row: Option<Invitation> = db
            .query_row(
                "SELECT id, role_id, overrides, note, created_at, expires_at, redeemed_at, principal_id, revoked_at FROM invitations WHERE id = ?",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?, row.get(8)?)),
            )
            .optional()?;
        let Some((id, role_id, overrides, note, created_at, expires_at, redeemed_at, principal_id, revoked_at)) = row else { return Ok(None) };
        let time = self.now();
        let state = if revoked_at.is_some() {
            "revoked"
        } else if redeemed_at.is_some() {
            "redeemed"
        } else if expires_at <= time {
            "expired"
        } else {
            "open"
        };
        let mut out = Map::new();
        out.insert("id".into(), id.into());
        out.insert("roleId".into(), role_id.into());
        out.insert("overrides".into(), parse_or(&overrides, json!({})));
        if let Some(note) = note.filter(|note| !note.is_empty()) {
            out.insert("note".into(), note.into());
        }
        out.insert("createdAt".into(), created_at.into());
        out.insert("expiresAt".into(), expires_at.into());
        out.insert("state".into(), state.into());
        if let Some(principal) = principal_id.filter(|id| !id.is_empty()) {
            out.insert("principalId".into(), principal.into());
        }
        Ok(Some(Value::Object(out)))
    }

    pub fn list_invitations(&self) -> Done<Vec<Value>> {
        self.read(|db| {
            let ids: Vec<String> =
                db.prepare("SELECT id FROM invitations ORDER BY created_at, id")?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
            let mut out = Vec::new();
            for id in ids {
                out.push(self.invitation_in(db, &id)?.unwrap_or(Value::Null));
            }
            Ok(out)
        })
    }

    pub fn revoke_invitation(&self, id: &str, actor: &Actor) -> Done<Value> {
        self.tx(|db| {
            let changed =
                db.execute("UPDATE invitations SET revoked_at = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL", params![self.now(), id])?;
            if changed == 0 {
                return Err(Fault::agent("NOT_OPEN", "That invitation is not open."));
            }
            self.audit(db, actor, "invitation.revoke", None, Some(id), json!({}))?;
            Ok(self.invitation_in(db, id)?.unwrap_or(Value::Null))
        })
    }

    // ── enrollment (the external agent's side) ──────────────────────────────────────────────────

    /// Redeems an invitation: a new principal with its own id and first credential. Exactly one
    /// redemption of a code succeeds, also across processes sharing this file. Every other answer
    /// is the same refusal, so a caller can't tell an expired code from a used or unknown one.
    pub fn enroll(&self, code: &Value, fields: &Value) -> Done<Result<Issued, Decision>> {
        let profile = clean_profile(fields, true)?;
        let Some(code) = code.as_str().filter(|code| code.starts_with(INVITE_PREFIX) && js::len(code) <= 80) else { return Ok(Err(invitation_closed())) };
        self.tx(|db| {
            let time = self.now();
            type Open = (String, String, String, Option<i64>, Option<i64>, i64);
            let row: Option<Open> = db
                .query_row("SELECT id, role_id, overrides, redeemed_at, revoked_at, expires_at FROM invitations WHERE hash = ?", [invite_hash(code)], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))
                })
                .optional()?;
            let Some((invitation, role_id, overrides, redeemed, revoked, expires)) = row else { return Ok(Err(invitation_closed())) };
            if redeemed.is_some() || revoked.is_some() || expires <= time {
                return Ok(Err(invitation_closed()));
            }
            let role = if self.role_by_id(db, &role_id)?.is_some() { role_id } else { "xt_none".to_owned() };
            let mut principal = format!("agent_{}", random_hex(16));
            while principal_row(db, &principal)?.is_some() {
                principal = format!("agent_{}", random_hex(16));
            }
            let claimed = db.execute(
                "UPDATE invitations SET redeemed_at = ?, principal_id = ? WHERE id = ? AND redeemed_at IS NULL AND revoked_at IS NULL",
                params![time, principal, invitation],
            )?;
            if claimed != 1 {
                return Ok(Err(invitation_closed()));
            }
            db.execute(
                "INSERT INTO principals (id, profile, role_id, overrides, status, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)",
                params![principal, Value::Object(profile.clone()).to_string(), role, overrides, format!("invitation:{invitation}"), time, time],
            )?;
            let (credential, token) = self.mint_credential(db, &principal, None)?;
            self.audit(
                db,
                &Actor::External(principal.clone()),
                "principal.enroll",
                Some(&principal),
                Some(&invitation),
                json!({"profile": profile, "roleId": role, "credentialId": credential}),
            )?;
            Ok(Ok(Issued { principal_id: principal, credential_id: credential, token }))
        })
    }

    // ── principals ──────────────────────────────────────────────────────────────────────────────

    fn view(&self, db: &Connection, row: &Row) -> Done<Value> {
        let mut out = Map::new();
        out.insert("id".into(), row.id.clone().into());
        out.insert("profile".into(), parse_or(&row.profile, json!({})));
        out.insert("roleId".into(), row.role_id.clone().into());
        out.insert("overrides".into(), parse_or(&row.overrides, json!({})));
        out.insert("status".into(), row.status.clone().into());
        out.insert("origin".into(), row.origin.clone().into());
        out.insert("createdAt".into(), row.created_at.into());
        out.insert("updatedAt".into(), row.updated_at.into());
        if let Some(at) = row.revoked_at {
            out.insert("revokedAt".into(), at.into());
        }
        let mut credentials = Vec::new();
        let mut query = db.prepare("SELECT id, status, created_at, replaced_by, ended_at FROM credentials WHERE principal_id = ? ORDER BY created_at, id")?;
        let rows = query.query_map([&row.id], |c| {
            Ok((c.get::<_, String>(0)?, c.get::<_, String>(1)?, c.get::<_, i64>(2)?, c.get::<_, Option<String>>(3)?, c.get::<_, Option<i64>>(4)?))
        })?;
        for credential in rows {
            let (id, status, created_at, replaced_by, ended_at) = credential?;
            let mut item = Map::new();
            item.insert("id".into(), id.into());
            item.insert("status".into(), status.into());
            item.insert("createdAt".into(), created_at.into());
            if let Some(next) = replaced_by.filter(|next| !next.is_empty()) {
                item.insert("replacedBy".into(), next.into());
            }
            if let Some(at) = ended_at {
                item.insert("endedAt".into(), at.into());
            }
            credentials.push(Value::Object(item));
        }
        out.insert("credentials".into(), Value::Array(credentials));
        Ok(Value::Object(out))
    }

    fn require_principal(&self, db: &Connection, id: &str) -> Done<Row> {
        principal_row(db, id)?.ok_or_else(|| Fault::agent("NO_PRINCIPAL", format!("There is no external agent {id}.")))
    }

    fn require_active(&self, db: &Connection, id: &str) -> Done<Row> {
        let row = self.require_principal(db, id)?;
        if row.status != "active" {
            return Err(Fault::agent("REVOKED", "That external agent was revoked. Enroll it again with a new invitation."));
        }
        Ok(row)
    }

    /// A revoked principal, a role that was deleted, or a file somebody edited badly allows nothing:
    /// never fail open. Overrides that can't be read are not dropped in favour of the role, because
    /// they may hold the principal's own denies.
    fn policy_of_row(&self, db: &Connection, row: Option<&Row>) -> Policy {
        let nothing = || policy::merge(&Policy::empty(), &Policy::default());
        let Some(row) = row.filter(|row| row.status == "active") else { return nothing() };
        let Some(overrides) = parse(&row.overrides).filter(|value| !value.is_null()) else { return nothing() };
        let role = match self.role_by_id(db, &row.role_id) {
            Ok(role) => role.map_or_else(Policy::empty, |role| role.policy),
            Err(_) => return nothing(),
        };
        match clean_policy(Some(&overrides), true) {
            Ok(own) => policy::merge(&role, &own),
            Err(_) => nothing(),
        }
    }

    pub fn list_principals(&self) -> Done<Vec<Value>> {
        self.read(|db| {
            let ids: Vec<String> =
                db.prepare("SELECT id FROM principals ORDER BY created_at, id")?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
            let mut out = Vec::new();
            for id in ids {
                if let Some(row) = principal_row(db, &id)? {
                    out.push(self.view(db, &row)?);
                }
            }
            Ok(out)
        })
    }

    pub fn principal(&self, id: &str) -> Done<Option<Value>> {
        self.read(|db| match principal_row(db, id)? {
            Some(row) => Ok(Some(self.view(db, &row)?)),
            None => Ok(None),
        })
    }

    /// The policy that applies to the principal now: its role, its overrides and every deny.
    /// Nothing once revoked.
    pub fn effective_policy(&self, id: &str) -> Done<Policy> {
        self.read(|db| {
            let row = self.require_principal(db, id)?;
            Ok(self.policy_of_row(db, Some(&row)))
        })
    }

    pub fn set_principal_role(&self, id: &str, role_id: &str, actor: &Actor) -> Done<Value> {
        self.read(|db| self.require_role(db, Some(&Value::from(role_id))))?;
        self.tx(|db| {
            let row = self.require_active(db, id)?;
            db.execute("UPDATE principals SET role_id = ?, updated_at = ? WHERE id = ?", params![role_id, self.now(), id])?;
            self.audit(db, actor, "principal.role", Some(id), Some(role_id), json!({"from": row.role_id, "to": role_id}))?;
            self.view(db, &self.require_principal(db, id)?)
        })
    }

    /// Replaces the principal's own overrides. `{}` takes them all away, so the role alone applies.
    pub fn set_principal_overrides(&self, id: &str, overrides: &Value, actor: &Actor) -> Done<Value> {
        let own = as_policy(Some(overrides), true)?;
        self.tx(|db| {
            let row = self.require_active(db, id)?;
            db.execute("UPDATE principals SET overrides = ?, updated_at = ? WHERE id = ?", params![own.to_value().to_string(), self.now(), id])?;
            self.audit(db, actor, "principal.overrides", Some(id), None, json!({"before": parse_or(&row.overrides, json!({})), "after": own.to_value()}))?;
            self.view(db, &self.require_principal(db, id)?)
        })
    }

    /// Ends the principal for good: every credential stops and every queued piece of its work is
    /// refused at its next check.
    pub fn revoke_principal(&self, id: &str, actor: &Actor) -> Done<Value> {
        self.tx(|db| {
            let row = self.require_principal(db, id)?;
            if row.status == "revoked" {
                return self.view(db, &row);
            }
            let time = self.now();
            db.execute("UPDATE principals SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?", params![time, time, id])?;
            let ended =
                db.execute("UPDATE credentials SET status = 'revoked', ended_at = ? WHERE principal_id = ? AND status != 'revoked'", params![time, id])?;
            self.audit(db, actor, "principal.revoke", Some(id), None, json!({"credentials": ended}))?;
            self.view(db, &self.require_principal(db, id)?)
        })
    }

    fn mint_credential(&self, db: &Connection, principal: &str, replacing: Option<&str>) -> Done<(String, String)> {
        let active: i64 = db.query_row("SELECT COUNT(*) FROM credentials WHERE principal_id = ? AND status = 'active'", [principal], |row| row.get(0))?;
        if active - i64::from(replacing.is_some()) >= MAX_ACTIVE_CREDENTIALS {
            return Err(Fault::agent("TOO_MANY", format!("That agent already has {MAX_ACTIVE_CREDENTIALS} credentials. Revoke one first.")));
        }
        let id = format!("xc_{}", random_hex(12));
        let secret = random_base64url(32);
        db.execute(
            "INSERT INTO credentials (id, principal_id, hash, status, created_at) VALUES (?, ?, ?, 'active', ?)",
            params![id, principal, secret_hash(&secret), self.now()],
        )?;
        let token = format!("{TOKEN_PREFIX}{id}.{secret}");
        Ok((id, token))
    }

    /// Another credential for the same principal, say for a second machine it runs on.
    pub fn issue_credential(&self, id: &str, actor: &Actor) -> Done<Issued> {
        self.tx(|db| {
            self.require_active(db, id)?;
            let (credential, token) = self.mint_credential(db, id, None)?;
            self.audit(db, actor, "credential.issue", Some(id), Some(&credential), json!({}))?;
            Ok(Issued { principal_id: id.to_owned(), credential_id: credential, token })
        })
    }

    /// Revokes one credential: callers using it stop now, and so does work it queued.
    pub fn revoke_credential(&self, credential_id: &str, actor: &Actor) -> Done<Value> {
        self.tx(|db| {
            let found: Option<(String, String)> = if CREDENTIAL_ID.is_match(credential_id) {
                db.query_row("SELECT principal_id, status FROM credentials WHERE id = ?", [credential_id], |row| Ok((row.get(0)?, row.get(1)?))).optional()?
            } else {
                None
            };
            let Some((principal, status)) = found else { return Err(Fault::agent("NO_CREDENTIAL", format!("There is no credential {credential_id}."))) };
            if status == "revoked" {
                return self.view(db, &self.require_principal(db, &principal)?);
            }
            // A credential this one replaced is the same line of access: work queued under it stops too.
            let mut ended = vec![credential_id.to_owned()];
            let mut at = 0;
            while at < ended.len() {
                let next: Vec<String> = db
                    .prepare("SELECT id FROM credentials WHERE replaced_by = ? AND status = 'rotated'")?
                    .query_map([&ended[at]], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                ended.extend(next);
                at += 1;
            }
            let time = self.now();
            for id in &ended {
                db.execute("UPDATE credentials SET status = 'revoked', ended_at = COALESCE(ended_at, ?) WHERE id = ?", params![time, id])?;
            }
            self.audit(db, actor, "credential.revoke", Some(&principal), Some(credential_id), json!({"predecessors": &ended[1..]}))?;
            self.view(db, &self.require_principal(db, &principal)?)
        })
    }

    fn rotate(&self, db: &Connection, credential_id: &str, who: &Actor) -> Done<Issued> {
        let found: Option<(String, String)> = if CREDENTIAL_ID.is_match(credential_id) {
            db.query_row("SELECT principal_id, status FROM credentials WHERE id = ?", [credential_id], |row| Ok((row.get(0)?, row.get(1)?))).optional()?
        } else {
            None
        };
        let Some((principal, status)) = found else { return Err(Fault::agent("NO_CREDENTIAL", format!("There is no credential {credential_id}."))) };
        if status != "active" {
            return Err(Fault::agent("NOT_ACTIVE", "Only an active credential can be rotated."));
        }
        self.require_active(db, &principal)?;
        let (next, token) = self.mint_credential(db, &principal, Some(credential_id))?;
        db.execute("UPDATE credentials SET status = 'rotated', replaced_by = ?, ended_at = ? WHERE id = ?", params![next, self.now(), credential_id])?;
        self.audit(db, who, "credential.rotate", Some(&principal), Some(credential_id), json!({"replacedBy": next}))?;
        Ok(Issued { principal_id: principal, credential_id: next, token })
    }

    /// Replaces one credential with a new one. The old token stops at once; work it queued before
    /// keeps its provenance, because rotating is upkeep and not a sign of misuse (revoke for that).
    pub fn rotate_credential(&self, credential_id: &str, actor: &Actor) -> Done<Issued> {
        self.tx(|db| self.rotate(db, credential_id, actor))
    }

    /// An agent rotates the credential it called with.
    pub fn rotate_own(&self, caller: &Caller) -> Done<Result<Issued, Decision>> {
        self.tx(|db| {
            if let Some(refused) = self.standing(db, &caller.principal_id, &caller.credential_id, false)?.err() {
                return Ok(Err(refused));
            }
            Ok(Ok(self.rotate(db, &caller.credential_id, &Actor::External(caller.principal_id.clone()))?))
        })
    }

    /// An agent changes its own profile. Its id and access stay.
    pub fn set_own_profile(&self, caller: &Caller, fields: &Value) -> Done<Result<Value, Decision>> {
        let profile = clean_profile(fields, true)?;
        self.tx(|db| {
            if let Some(refused) = self.standing(db, &caller.principal_id, &caller.credential_id, false)?.err() {
                return Ok(Err(refused));
            }
            let profile = Value::Object(profile);
            db.execute("UPDATE principals SET profile = ?, updated_at = ? WHERE id = ?", params![profile.to_string(), self.now(), caller.principal_id])?;
            self.audit(db, &Actor::External(caller.principal_id.clone()), "principal.profile", Some(&caller.principal_id), None, json!({"profile": profile}))?;
            Ok(Ok(profile))
        })
    }

    /// Brings a legacy `botkins identity` in as a principal with the same id, so its earlier
    /// messages and this principal are one agent.
    pub fn adopt_legacy_identity(&self, identity: &Value, options: &Value, actor: &Actor) -> Done<Issued> {
        let Some(agent_id) = identity.text("agentId").filter(|id| AGENT_ID.is_match(id)) else {
            return Err(Fault::bad("That is not a Botkins agent identity."));
        };
        let mut fields = Map::new();
        for field in IDENTITY_FIELDS {
            if let Some(value) = identity.get(field) {
                fields.insert(field.into(), value.clone());
            }
        }
        let profile = clean_profile(&Value::Object(fields), true)?;
        let role = self.read(|db| self.require_role(db, options.get("roleId")))?;
        let own = as_policy(options.get("overrides"), true)?;
        self.tx(|db| {
            if principal_row(db, agent_id)?.is_some() {
                return Err(Fault::agent("EXISTS", "That agent is already enrolled."));
            }
            let time = self.now();
            db.execute(
                "INSERT INTO principals (id, profile, role_id, overrides, status, origin, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'legacy-identity', ?, ?)",
                params![agent_id, Value::Object(profile.clone()).to_string(), role.id, own.to_value().to_string(), time, time],
            )?;
            let (credential, token) = self.mint_credential(db, agent_id, None)?;
            self.audit(db, actor, "principal.adopt", Some(agent_id), None, json!({"profile": profile, "roleId": role.id, "credentialId": credential}))?;
            Ok(Issued { principal_id: agent_id.to_owned(), credential_id: credential, token })
        })
    }

    /// The audit log, newest first. Never holds a code, a token or a hash.
    pub fn audit_log(&self, principal: Option<&str>, before: Option<i64>, limit: Option<i64>) -> Done<Vec<Value>> {
        let size = limit.unwrap_or(100).clamp(1, MAX_AUDIT_PAGE);
        self.read(|db| {
            let mut query =
                db.prepare("SELECT seq, at, actor, action, principal_id, target, detail FROM audit WHERE (?1 IS NULL OR principal_id = ?1) AND (?2 IS NULL OR seq < ?2) ORDER BY seq DESC LIMIT ?3")?;
            let rows = query.query_map(params![principal, before, size], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, Option<String>>(4)?, row.get::<_, Option<String>>(5)?, row.get::<_, String>(6)?))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (seq, at, actor, action, principal_id, target, detail) = row?;
                let mut item = Map::new();
                item.insert("seq".into(), seq.into());
                item.insert("at".into(), at.into());
                item.insert("actor".into(), parse_or(&actor, json!({})));
                item.insert("action".into(), action.into());
                if let Some(id) = principal_id.filter(|id| !id.is_empty()) {
                    item.insert("principalId".into(), id.into());
                }
                if let Some(target) = target.filter(|target| !target.is_empty()) {
                    item.insert("target".into(), target.into());
                }
                item.insert("detail".into(), parse_or(&detail, json!({})));
                out.push(Value::Object(item));
            }
            Ok(out)
        })
    }

    // ── at runtime: every operation ─────────────────────────────────────────────────────────────

    /// The live state behind a principal: refused when it or the credential is no longer good.
    fn standing(&self, db: &Connection, principal: &str, credential: &str, allow_rotated: bool) -> Done<Result<Row, Decision>> {
        let Some(row) = principal_row(db, principal)?.filter(|row| row.status == "active") else {
            return Ok(Err(refusal("revoked", "This external agent's access was revoked.")));
        };
        let found: Option<(String, String)> =
            db.query_row("SELECT status, principal_id FROM credentials WHERE id = ?", [credential], |c| Ok((c.get(0)?, c.get(1)?))).optional()?;
        let Some((status, owner)) = found.filter(|(_, owner)| owner == principal) else {
            return Ok(Err(refusal("revoked", "That credential is not this agent's.")));
        };
        let _ = owner;
        if status == "revoked" || (status == "rotated" && !allow_rotated) {
            return Ok(Err(refusal("revoked", "That credential is no longer valid.")));
        }
        Ok(Ok(row))
    }

    /// The caller behind a token, or a refusal. The answer is the only form of caller that
    /// [`authorize`](Self::authorize), [`provenance_for`](Self::provenance_for) and
    /// [`rotate_own`](Self::rotate_own) accept.
    pub fn authenticate(&self, token: Option<&str>) -> Done<Result<Caller, Decision>> {
        let invalid = || refusal("unauthenticated", "That credential is not valid.");
        let Some(token) = token.filter(|token| token.starts_with(TOKEN_PREFIX) && js::len(token) <= 200) else { return Ok(Err(invalid())) };
        let mut parts = token[TOKEN_PREFIX.len()..].split('.');
        let (credential, secret, rest) = (parts.next().unwrap_or_default(), parts.next().unwrap_or_default(), parts.next());
        if !CREDENTIAL_ID.is_match(credential) || secret.is_empty() || rest.is_some() {
            return Ok(Err(invalid()));
        }
        self.read(|db| {
            let row: Option<(String, String, String)> = db
                .query_row("SELECT principal_id, hash, status FROM credentials WHERE id = ?", [credential], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .optional()?;
            let given = unhex(&secret_hash(secret));
            let stored = unhex(row.as_ref().map_or(&"0".repeat(64), |(_, hash, _)| hash));
            if given.len() != stored.len() {
                return Err(Fault::Internal("The stored credential hash has the wrong length.".into()));
            }
            let equal = same_bytes(&given, &stored);
            let Some((principal, _, status)) = row.filter(|_| equal) else { return Ok(Err(invalid())) };
            if status != "active" || self.standing(db, &principal, credential, false)?.is_err() {
                return Ok(Err(invalid()));
            }
            Ok(Ok(Caller { principal_id: principal, credential_id: credential.to_owned() }))
        })
    }

    /// Whether `caller` may do `action` now. Reads the current state every time.
    pub fn authorize(&self, caller: &Caller, action: &str, context: &Value) -> Done<Decision> {
        self.read(|db| {
            Ok(match self.standing(db, &caller.principal_id, &caller.credential_id, false)? {
                Err(refused) => refused,
                Ok(row) => decide(&self.policy_of_row(db, Some(&row)), &caller.principal_id, action, context),
            })
        })
    }

    /// Of `bot_ids` (the bots that exist now), those `caller` holds `grant` for.
    pub fn bots_for(&self, caller: &Caller, grant: &str, bot_ids: &[String]) -> Done<Vec<String>> {
        if !policy::BOT_GRANTS.contains(&grant) {
            return Ok(Vec::new());
        }
        self.read(|db| match self.standing(db, &caller.principal_id, &caller.credential_id, false)? {
            Err(_) => Ok(Vec::new()),
            Ok(row) => Ok(bots_with(&self.policy_of_row(db, Some(&row)), grant, bot_ids)),
        })
    }

    fn seal(&self, payload: &Value) -> String {
        let body = base64url(payload.to_string().as_bytes());
        format!("xprov1.{body}.{}", base64url(&self.mac(&body)))
    }

    fn mac(&self, body: &str) -> Vec<u8> {
        // Any length of key is a key to HMAC.
        let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(&self.key).unwrap_or_else(|_| unreachable!("HMAC takes any key length"));
        mac.update(body.as_bytes());
        mac.finalize().into_bytes().to_vec()
    }

    fn unseal(&self, value: &str) -> Option<Value> {
        if js::len(value) > 4096 {
            return None;
        }
        let mut parts = value.split('.');
        let (tag, body, mac, rest) = (parts.next()?, parts.next().filter(|b| !b.is_empty())?, parts.next().filter(|m| !m.is_empty())?, parts.next());
        if tag != "xprov1" || rest.is_some() {
            return None;
        }
        if !same_bytes(&from_base64url(mac), &self.mac(body)) {
            return None;
        }
        let payload = parse(&String::from_utf8_lossy(&from_base64url(body)))?;
        let has = |key: &str, re: &Regex| payload.text(key).is_some_and(|text| re.is_match(text));
        if payload.at("v") != &json!(1) || !has("principalId", &AGENT_ID) || !has("credentialId", &CREDENTIAL_ID) || !payload.at("chain").is_array() {
            return None;
        }
        if !payload.at("origin").is_null() && !payload.at("origin").is_string() {
            return None;
        }
        Some(payload)
    }

    /// The principal behind a provenance, checked as it stands now: the principal and credential
    /// are still good, the bot the work started with still takes its messages, and every bot it
    /// was handed to still holds the delegate grant. So taking a grant away stops work already
    /// handed on.
    fn provenance_standing(&self, db: &Connection, payload: &Value) -> Done<Result<Policy, Decision>> {
        let (principal, credential) = (payload.text("principalId").unwrap_or_default(), payload.text("credentialId").unwrap_or_default());
        let row = match self.standing(db, principal, credential, true)? {
            Err(refused) => return Ok(Err(refused)),
            Ok(row) => row,
        };
        let policy = self.policy_of_row(db, Some(&row));
        if let Some(origin) = payload.text("origin").filter(|origin| !origin.is_empty()) {
            let decision = decide(&policy, principal, "bot.send", &json!({"botId": origin}));
            if !decision.ok {
                return Ok(Err(decision));
            }
        }
        for bot in payload.list("chain") {
            let decision = decide(&policy, principal, "bot.delegate", &json!({"botId": bot}));
            if !decision.ok {
                return Ok(Err(decision));
            }
        }
        Ok(Ok(policy))
    }

    /// A sealed record of who started a piece of work, to keep with it in queues, helpers and
    /// retries. It holds who, never what they may do: [`recheck`](Self::recheck) reads the current
    /// policy. `bot` is the bot the work starts with: it needs the send grant now, and it counts
    /// as part of the chain so the work can't be handed back to it.
    pub fn provenance_for(&self, caller: &Caller, bot: Option<&str>) -> Done<String> {
        self.read(|db| {
            let row = match self.standing(db, &caller.principal_id, &caller.credential_id, false)? {
                Err(refused) => return Err(Fault::agent("REVOKED", refused.reason)),
                Ok(row) => row,
            };
            if let Some(bot) = bot {
                let decision = decide(&self.policy_of_row(db, Some(&row)), &caller.principal_id, "bot.send", &json!({"botId": bot}));
                if !decision.ok {
                    return Err(Fault::agent(if decision.code == "denied" { "DENIED" } else { "NOT_GRANTED" }, decision.reason));
                }
            }
            Ok(self
                .seal(&json!({"v": 1, "principalId": caller.principal_id, "credentialId": caller.credential_id, "origin": bot, "chain": [], "at": self.now()})))
        })
    }

    /// Who a provenance names, or nothing when it is not one this host sealed.
    pub fn read_provenance(&self, provenance: &str) -> Option<Provenance> {
        let payload = self.unseal(provenance)?;
        Some(Provenance {
            principal_id: payload.text("principalId")?.to_owned(),
            credential_id: payload.text("credentialId")?.to_owned(),
            origin: payload.text("origin").map(str::to_owned),
            chain: payload.texts("chain").into_iter().map(str::to_owned).collect(),
            at: payload.at("at").clone(),
        })
    }

    /// [`authorize`](Self::authorize), for work that continues without the caller. Revocation, or
    /// a grant taken from any bot on the way, stops it.
    pub fn recheck(&self, provenance: &str, action: &str, context: &Value) -> Done<Decision> {
        let Some(payload) = self.unseal(provenance) else { return Ok(refusal("bad_provenance", "That work's origin can't be verified.")) };
        self.read(|db| {
            Ok(match self.provenance_standing(db, &payload)? {
                Err(refused) => refused,
                Ok(policy) => decide(&policy, payload.text("principalId").unwrap_or_default(), action, context),
            })
        })
    }

    /// Hands work on to another bot, keeping who started it. Needs that bot's delegate grant now.
    /// A bot already on the way (the one the work started with included) is refused, so work can't
    /// loop, and so is a chain deeper than [`MAX_DELEGATION_DEPTH`].
    pub fn delegate(&self, provenance: &str, bot: &str) -> Done<Result<String, Decision>> {
        let Some(payload) = self.unseal(provenance) else { return Ok(Err(refusal("bad_provenance", "That work's origin can't be verified."))) };
        self.read(|db| {
            let policy = match self.provenance_standing(db, &payload)? {
                Err(refused) => return Ok(Err(refused)),
                Ok(policy) => policy,
            };
            let decision = decide(&policy, payload.text("principalId").unwrap_or_default(), "bot.delegate", &json!({"botId": bot}));
            if !decision.ok {
                return Ok(Err(decision));
            }
            let chain = payload.list("chain");
            if payload.text("origin") == Some(bot) || chain.iter().any(|held| held.as_str() == Some(bot)) {
                return Ok(Err(refusal("delegation_cycle", "That bot is already working on this.")));
            }
            if chain.len() >= MAX_DELEGATION_DEPTH {
                return Ok(Err(refusal("delegation_depth", "This work has been handed on too many times.")));
            }
            let mut next = payload.clone();
            next.list_mut_chain().push(Value::from(bot));
            Ok(Ok(self.seal(&next)))
        })
    }

    /// The `from` mark a message from this principal carries: the same mark a legacy identity
    /// sends, so every client shows it the same way, as an external agent.
    pub fn message_from(&self, principal: &str, host_name: Option<&str>) -> Done<Option<Value>> {
        self.read(|db| {
            let Some(row) = principal_row(db, principal)? else { return Ok(None) };
            let profile = parse_or(&row.profile, json!({}));
            Ok(external_agent_from(&row.id, &profile, host_name))
        })
    }

    /// Whether a bot may send to the principal now (its Inbox, a webhook push, a question). The
    /// host's own direction: there is no caller, so the principal's status is checked here.
    pub fn may_receive(&self, principal: &str, bot: &str) -> Done<Decision> {
        self.read(|db| {
            let Some(row) = principal_row(db, principal)?.filter(|row| row.status == "active") else {
                return Ok(refusal("revoked", "This external agent's access was revoked."));
            };
            Ok(decide(&self.policy_of_row(db, Some(&row)), principal, "bot.receive", &json!({"botId": bot})))
        })
    }
}

trait Chain {
    fn list_mut_chain(&mut self) -> &mut Vec<Value>;
}

impl Chain for Value {
    fn list_mut_chain(&mut self) -> &mut Vec<Value> {
        use bk_base::JsonMut;
        self.list_mut("chain")
    }
}

/// `Buffer.from(text, "hex")`: pairs of hex digits, up to the first that isn't one.
fn unhex(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.as_chunks::<2>().0 {
        match (char::from(pair[0]).to_digit(16), char::from(pair[1]).to_digit(16)) {
            (Some(high), Some(low)) => out.push((high * 16 + low) as u8),
            _ => break,
        }
    }
    out
}
