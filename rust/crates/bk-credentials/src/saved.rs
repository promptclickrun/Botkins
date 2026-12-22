//! Settings › Credentials on this computer: the saved credentials and password managers that the
//! phone link already keeps, for the app's own page (`desktop/desktop/savedcredentials.mjs`).
//!
//! Every call goes straight to the link's [`Credentials`] and gives back plain data: labels, names
//! and states, never a value. A value typed in here goes one way, into the encrypted store; a master
//! password goes to its manager's tool and is dropped. Nothing here logs, keeps or returns either.
//! What fails arrives as one plain sentence (the store's own [`Failure`] messages already are).
//!
//! The same store answers a bot's question: the page answers with `{ $credential: id }` in place of
//! text, and [`SavedCredentials::respond_args`] swaps the value in, on this computer, just before
//! the answer reaches the workspace, exactly as the link does for a phone's answer.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

use bk_base::{Error, Json, Map, Value, js, json::json};

use crate::{credentials::Credentials, grants::CredentialGrants, secret::Secret, tools::Failure, util::lock};

pub const NOT_READY: &str = "Saved credentials aren't ready yet. Try again in a moment.";
pub const LOCKED: &str = "The saved credentials are locked on this computer, so they can't be changed right now. Quit and reopen Botkins, and allow it to use the keychain when it asks.";
const WENT_WRONG: &str = "Something went wrong with the saved credentials. Try again.";

const MANAGERS: [&str; 3] = ["onepassword", "bitwarden", "protonpass"];
const KINDS: [&str; 6] = ["api-key", "login", "note", "totp", "payment-card", "id-card"];
/// What the page may see of each thing. Anything else a store or a tool hands back is left out.
const ENTRY: [&str; 17] = [
    "id",
    "name",
    "kind",
    "username",
    "website",
    "aliases",
    "notes",
    "source",
    "reference",
    "hasTotp",
    "card",
    "idCard",
    "fields",
    "copied",
    "copiedFrom",
    "createdAt",
    "updatedAt",
];
const CHOICE: [&str; 9] = ["id", "name", "kind", "source", "linked", "username", "website", "reference", "hasTotp"];
const STATUS: [&str; 14] =
    ["id", "name", "state", "version", "account", "message", "canUnlock", "setup", "source", "expiresAt", "sharedVaults", "step", "code", "unsupported"];

/// The fields of `object` that are there, among `keys`, in the order of `keys`.
fn keep(object: &Value, keys: &[&str]) -> Value {
    Value::Object(keys.iter().filter(|key| object.has(key)).map(|key| ((*key).to_owned(), object.at(key).clone())).collect::<Map>())
}

/// A text cut to `limit` units; anything else is nothing.
fn short(value: &Value, limit: usize) -> Value {
    value.as_str().map_or(Value::Null, |text| js::head(text, limit).into())
}

/// Puts a field in only when it is there.
fn defined(out: &mut Map, key: &str, value: Value) {
    if !value.is_null() {
        out.insert(key.to_owned(), value);
    }
}

/// Whether a value holds a credential reference anywhere (`{ "$credential": … }`).
pub fn holds_reference(value: &Value) -> bool {
    fn walk(value: &Value, depth: usize) -> bool {
        match value {
            _ if depth > 64 => false,
            Value::Object(fields) => fields.contains_key("$credential") || fields.values().any(|inner| walk(inner, depth + 1)),
            Value::Array(items) => items.iter().any(|inner| walk(inner, depth + 1)),
            _ => false,
        }
    }
    walk(value, 0)
}

/// A failure as the page shows it: the store's own sentence, or a plain one of ours.
fn plain(error: Failure) -> Failure {
    if error.is_plain() { Failure::new(WENT_WRONG) } else { error }
}

fn manager_id(value: &Value) -> Result<&str, Failure> {
    value.as_str().filter(|id| MANAGERS.contains(id)).ok_or_else(|| Failure::new("That password manager isn't supported."))
}

fn text<'a>(value: &'a Value, what: &str) -> Result<&'a str, Failure> {
    value.as_str().filter(|text| !text.is_empty() && js::len(text) <= 200).ok_or_else(|| Failure::new(format!("That {what} isn't valid.")))
}

/// A manager's state for the page: its words, an install hint as it is given, nothing else.
fn status(value: &Value) -> Value {
    let mut out = keep(value, &STATUS);
    let install = value.at("install");
    if let Some(url) = install.text("url").filter(|url| url.starts_with("https://")) {
        let mut hint = Map::new();
        hint.insert("url".into(), url.into());
        if let Some(command) = install.filled("command") {
            hint.insert("command".into(), command.into());
        }
        if let Some(fields) = out.as_object_mut() {
            fields.insert("install".into(), Value::Object(hint));
        }
    }
    out
}

/// What the grants' own errors say, or a plain sentence when they have nothing to say.
fn grant_failure(error: &Error) -> Failure {
    Failure::new(if error.is_system() { "That grant isn't valid." } else { js::head(error.message(), 200) })
}

/// The page's calls. `get` gives the link's [`Credentials`], or nothing before the link is made.
pub struct SavedCredentials {
    get: Box<dyn Fn() -> Option<Arc<Credentials>> + Send + Sync>,
    grants: Option<Arc<Mutex<CredentialGrants>>>,
}

impl SavedCredentials {
    pub fn new(get: Box<dyn Fn() -> Option<Arc<Credentials>> + Send + Sync>, grants: Option<Arc<Mutex<CredentialGrants>>>) -> Self {
        Self { get, grants }
    }

    fn store(&self) -> Result<Arc<Credentials>, Failure> {
        (self.get)().ok_or_else(|| Failure::new(NOT_READY))
    }

    /// The link's own store, for a phone's calls: they go to it without the page's checks.
    pub fn credentials(&self) -> Result<Arc<Credentials>, Failure> {
        self.store()
    }

    /// The standing grants, when this host keeps them.
    pub fn grant_store(&self) -> Option<&Arc<Mutex<CredentialGrants>>> {
        self.grants.as_ref()
    }

    /// A store that can be changed. A locked one says why in words that fit this computer.
    fn changeable(&self) -> Result<Arc<Credentials>, Failure> {
        let store = self.store()?;
        if store.locked() { Err(Failure::new(LOCKED)) } else { Ok(store) }
    }

    fn grants(&self) -> Result<&Arc<Mutex<CredentialGrants>>, Failure> {
        self.grants.as_ref().ok_or_else(|| Failure::new(NOT_READY))
    }

    // ── Saved credentials ───────────────────────────────────────────────────────────────────

    /// `{ locked, entries }`: names, kinds and where each comes from. Never a value.
    pub fn list(&self) -> Result<Value, Failure> {
        let store = self.store()?;
        let entries: Vec<Value> = store.list().iter().map(|entry| keep(entry, &ENTRY)).collect();
        Ok(json!({ "locked": store.locked(), "entries": entries }))
    }

    /// The unified searchable choices (saved and ready password managers) and the managers' states, for workflow steps.
    pub async fn workflow_choices(&self, input: &Value) -> Result<Value, Failure> {
        let query = input.text("query").map_or("", |query| js::head(query, 200));
        let refresh = input.at("refresh") == &Value::Bool(true);
        let store = self.store()?;
        let answer = store.workflow_choices(&json!({ "query": query, "refresh": refresh })).await;
        let items: Vec<Value> = answer.list("items").iter().map(|item| keep(item, &CHOICE)).collect();
        let managers: Vec<Value> = answer.list("managers").iter().map(status).collect();
        Ok(json!({ "locked": answer.yes("locked"), "items": items, "managers": managers }))
    }

    /// Adds one typed in here, or changes one (`id`). `value` null or left out keeps the saved value. Returns the id.
    pub fn save(&self, input: &Value) -> Result<String, Failure> {
        if !input.is_object() {
            return Err(Failure::new("That credential can't be saved."));
        }
        let clean = keep(input, &["id", "name", "kind", "username", "website", "aliases", "notes", "value", "totpSecret", "card", "idCard", "fields"]);
        if clean.has("kind") && !clean.at("kind").as_str().is_some_and(|kind| KINDS.contains(&kind)) {
            return Err(Failure::new("That kind of credential isn't supported."));
        }
        self.changeable()?.save(&clean).map_err(plain)
    }

    pub fn remove(&self, id: &Value) -> Result<(), Failure> {
        let id = text(id, "credential")?;
        self.changeable()?.remove(id).map_err(plain)?;
        if let Some(grants) = &self.grants {
            lock(grants).revoke_for_credential(id).map_err(|error| Failure::plain(error.message()))?;
        }
        Ok(())
    }

    /// Explicitly copies a manager's item into the vault, marked as a copy.
    pub async fn copy(&self, input: &Value) -> Result<String, Failure> {
        if !input.is_object() {
            return Err(Failure::new("That field can't be copied."));
        }
        manager_id(input.at("manager"))?;
        self.changeable()?.copy_from_manager(&keep(input, &["manager", "vaultId", "itemId", "fieldId", "name"])).await.map_err(plain)
    }

    // ── Standing grants and the audit log (facts only, never values) ────────────────────────

    pub fn list_grants(&self, filter: &Value) -> Result<Vec<Value>, Failure> {
        let Some(grants) = &self.grants else { return Ok(Vec::new()) };
        lock(grants).list_grants(filter).map_err(|error| Failure::plain(error.message()))
    }

    pub fn set_grant(&self, input: &Value) -> Result<Value, Failure> {
        let grants = self.grants()?;
        if !input.is_object() {
            return Err(Failure::new("That grant can't be saved."));
        }
        let mut owned = input.as_object().cloned().unwrap_or_default();
        owned.insert("isOwnerPrivateChat".into(), true.into());
        lock(grants).set_grant(&Value::Object(owned)).map(|grant| grant.unwrap_or(Value::Null)).map_err(|error| grant_failure(&error))
    }

    pub fn revoke_grant(&self, id: &Value) -> Result<bool, Failure> {
        let grants = self.grants()?;
        let id = text(id, "grant")?;
        lock(grants).revoke(Some(id)).map_err(|error| Failure::plain(error.message()))
    }

    pub fn audit(&self, options: &Value) -> Vec<Value> {
        self.grants.as_ref().map(|grants| lock(grants).list_audit(options)).unwrap_or_default()
    }

    /// Whether the credential can be read right now: `{ ok, message? }`. The value is read and dropped on the computer.
    pub async fn check(&self, id: &Value) -> Result<Value, Failure> {
        let id = text(id, "credential")?;
        let result = self.store()?.check(id).await;
        Ok(if result.yes("ok") {
            json!({ "ok": true })
        } else {
            let message = result.text("message").map_or_else(|| "It can't be read right now.".to_owned(), |message| js::head(message, 300).to_owned());
            json!({ "ok": false, "message": message })
        })
    }

    // ── Password managers ───────────────────────────────────────────────────────────────────

    /// Each manager's state, and the one thing to do next. `refresh` looks again now.
    pub async fn managers(&self, refresh: &Value) -> Result<Vec<Value>, Failure> {
        let list = self.store()?.managers(refresh == &Value::Bool(true)).await;
        Ok(list.iter().map(status).collect())
    }

    pub async fn proton_pass(&self, method: &str, input: &Value) -> Result<Value, Failure> {
        self.store()?.proton_pass(method, input).await.map_err(plain)
    }

    /// Bitwarden: the master password goes to its tool and is dropped. Returns the new state.
    pub async fn unlock(&self, manager: &Value, password: &Secret) -> Result<Value, Failure> {
        let manager = manager_id(manager)?;
        if password.is_empty() {
            return Err(Failure::new("Enter the master password."));
        }
        Ok(status(&self.store()?.unlock(manager, password).await.map_err(plain)?))
    }

    pub async fn lock(&self, manager: &Value) -> Result<Value, Failure> {
        let manager = manager_id(manager)?;
        Ok(status(&self.store()?.lock(manager).await.map_err(plain)?))
    }

    pub async fn vaults(&self, manager: &Value) -> Result<Vec<Value>, Failure> {
        let manager = manager_id(manager)?;
        let vaults = self.store()?.vaults(manager).await.map_err(plain)?;
        Ok(vaults
            .iter()
            .map(|vault| {
                let mut out = Map::new();
                defined(&mut out, "id", short(vault.at("id"), 200));
                defined(&mut out, "name", short(vault.at("name"), 200));
                if vault.at("count").is_number() {
                    out.insert("count".into(), vault.at("count").clone());
                }
                Value::Object(out)
            })
            .collect())
    }

    pub async fn items(&self, manager: &Value, vault_id: &Value, query: &Value) -> Result<Vec<Value>, Failure> {
        let manager = manager_id(manager)?;
        text(vault_id, "vault")?;
        let query = query.as_str().map(|query| js::head(query, 100)).filter(|query| !query.is_empty()).map_or(Value::Null, Value::from);
        let items = self.store()?.items(manager, vault_id, &query).await.map_err(plain)?;
        Ok(items
            .iter()
            .map(|item| {
                let mut out = Map::new();
                for key in ["id", "title", "subtitle"] {
                    defined(&mut out, key, short(item.at(key), 200));
                }
                Value::Object(out)
            })
            .collect())
    }

    /// One item and its fields, as labels only.
    pub async fn item(&self, manager: &Value, vault_id: &Value, item_id: &Value) -> Result<Value, Failure> {
        let manager = manager_id(manager)?;
        text(vault_id, "vault")?;
        text(item_id, "item")?;
        let item = self.store()?.item(manager, vault_id, item_id).await.map_err(plain)?;
        let fields: Vec<Value> = item
            .list("fields")
            .iter()
            .filter_map(|field| {
                let (id, label) = (short(field.at("id"), 200), short(field.at("label"), 200));
                (crate::util::filled_text(&id) && crate::util::filled_text(&label))
                    .then(|| json!({ "id": id, "label": label, "secret": field.at("secret") == &Value::Bool(true) }))
            })
            .collect();
        let mut out = Map::new();
        for key in ["id", "title", "subtitle"] {
            defined(&mut out, key, short(item.at(key), 200));
        }
        out.insert("fields".into(), fields.into());
        Ok(Value::Object(out))
    }

    /// Saves a field of a manager's item as a credential that is read from there each time. Returns the id.
    pub async fn link(&self, input: &Value) -> Result<String, Failure> {
        if !input.is_object() {
            return Err(Failure::new("That field can't be linked."));
        }
        manager_id(input.at("manager"))?;
        self.changeable()?.link(&keep(input, &["manager", "vaultId", "itemId", "fieldId", "name"])).await.map_err(plain)
    }

    // ── Answering a bot ─────────────────────────────────────────────────────────────────────

    /// The arguments of a call with every `{ $credential: id }` in them replaced by the value, read
    /// now on this computer. Arguments without one pass on as they are. A reference anywhere else is refused.
    pub async fn plugin_args(&self, method: &str, args: &Value) -> Result<Value, Failure> {
        if !holds_reference(args) {
            return Ok(args.clone());
        }
        Ok(self.store()?.resolve(method, args).await.map_err(plain)?.args)
    }

    /// The arguments of a `respond` call, with the references in the answer filled in.
    pub async fn respond_args(&self, args: &Value) -> Result<Value, Failure> {
        self.plugin_args("respond", args).await
    }
}

/// Where a trial run (a data folder of its own: the tests, a development copy) looks for the
/// password managers' tools: only in the folders it names (`BOTKINS_TOOL_PATH`), and nowhere when it
/// names none. So a test never starts the person's real 1Password, Bitwarden or Proton Pass.
pub fn trial_tool_dirs(tool_path: &str) -> Vec<PathBuf> {
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    tool_path.split(delimiter).filter(|dir| std::path::Path::new(dir).is_absolute()).map(PathBuf::from).collect()
}
