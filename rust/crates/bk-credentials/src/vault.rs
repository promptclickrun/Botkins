//! The credential vault (`desktop/desktop/vault.mjs`): every secret the desktop app keeps (MCP server
//! keys, header and environment values, OAuth tokens and client secrets), encrypted, and nowhere else.
//!
//! ```text
//! <data>/vault.json   { version, key, entries: { id: { label, kind, owner, createdAt, updatedAt, iv, tag, data } } }
//! ```
//!
//! Each entry is sealed with AES-256-GCM under the vault's own 256-bit key. The entry's id is bound
//! into the seal, so one entry's cipher text can't be passed off as another's. The vault key itself is
//! wrapped by the operating system (the macOS Keychain or Windows DPAPI) in the installed app, and
//! by the host key in the terminal host (see [`crate::keystore`]). A development or test run has no
//! keychain to ask, so its key sits in `<data>/vault.key`, readable by this user only.
//!
//! The app's page never receives a secret: it gets the list of entries (what each is and who uses
//! it) and can replace or remove one. The workspace file holds references (`vault:<id>`), not values.

use std::{collections::HashSet, fs, path::PathBuf, sync::Arc};

use bk_base::{Json, Map, Result, Value, js, json, refuse};
use zeroize::Zeroizing;

use crate::{
    atomic::write_atomic,
    collate::locale_compare,
    encoding::{b64, open_aes, seal_aes, unb64},
    keystore::{KeyStore, write_private},
    secret::{Key, Secret},
};

/// What a stored reference starts with.
pub const REF: &str = "vault:";
const MAX_ENTRIES: usize = 2000;
const MAX_SECRET: usize = 64_000;

/// Whether a value is a vault reference.
pub fn is_ref(value: &str) -> bool {
    value.starts_with(REF)
}

/// Why a vault is shut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The file can't be read.
    Damaged,
    /// The installed app's vault, in a development run.
    InstalledApp,
    /// The key isn't available to this run.
    Key,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Damaged => "damaged",
            Self::InstalledApp => "installed-app",
            Self::Key => "key",
        }
    }
}

/// The vault of one data folder.
pub struct Vault {
    file: PathBuf,
    key_file: PathBuf,
    key_store: Option<Arc<dyn KeyStore>>,
    entries: Map,
    key: Option<Key>,
    /// The vault key as the app wrapped it under its earlier name. It stays in the file as it is,
    /// beside this app's own wrapping, so an earlier version still opens the vault.
    earlier: Option<String>,
    locked: bool,
    reason: Option<Reason>,
    revision: u64,
}

impl Vault {
    /// Opens the vault of a data folder, or starts one. `key_store` is the system's secret storage;
    /// without one the key is kept in a file beside the vault.
    pub fn new(dir: impl Into<PathBuf>, key_store: Option<Arc<dyn KeyStore>>) -> Result<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir)?;
        let mut vault = Self {
            file: dir.join("vault.json"),
            key_file: dir.join("vault.key"),
            key_store,
            entries: Map::new(),
            key: None,
            earlier: None,
            locked: false,
            reason: None,
            revision: 0,
        };
        vault.load();
        Ok(vault)
    }

    /// "keychain" when the operating system guards the vault key, "file" for a development run.
    pub fn protection(&self) -> &'static str {
        if self.key_store.is_some() { "keychain" } else { "file" }
    }

    /// Whether a vault is here that this run can't open. It is then left exactly as it is: nothing
    /// is read from it, written to it or removed from it until the person resets it.
    pub fn locked(&self) -> bool {
        self.locked
    }

    pub fn reason(&self) -> Option<Reason> {
        self.reason
    }

    /// A counter bumped whenever entries or the lock state change (lets caches invalidate cheaply).
    pub fn revision(&self) -> u64 {
        self.revision
    }

    fn load(&mut self) {
        if !self.file.exists() {
            return self.fresh();
        }
        let saved: Value = fs::read_to_string(&self.file).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null);
        let key = if json::truthy(&saved) { self.unwrap_key(saved.at("key")) } else { None };
        if let (Some(key), Some(entries)) = (key, saved.object("entries")) {
            self.key = Some(key);
            self.entries = entries.clone();
            self.revision += 1;
            let stored = saved.at("key");
            if let Some(store) = self.key_store.clone().filter(|_| stored.text("by") == Some("os"))
                && let Some(data) = stored.text("data")
            {
                let own = stored.text("botkins").is_some();
                let helped = store.earlier(data);
                if own || helped {
                    self.earlier = Some(data.to_owned());
                }
                // Opened with the earlier keychain entry's help, and this app's own wrapping is
                // missing or no longer opens (its keychain entry was removed, say): it is
                // written, beside the earlier one.
                let own_opens =
                    own && stored.text("botkins").and_then(|wrapped| store.unwrap(wrapped)).is_some_and(|text| key_from_text(text.expose()).is_some());
                if helped && !own_opens {
                    let _ = self.save();
                }
            }
            // A vault made by a development run is taken over by the installed app: its key moves to the keychain.
            if self.key_store.is_some() && stored.text("by") == Some("file") && self.save().is_ok() {
                let _ = fs::remove_file(&self.key_file);
            }
            return;
        }
        // The file can't be read, or its key isn't available to this run (the installed app's vault
        // in a development run, another computer, a keychain that didn't answer). It may open again
        // later, so it stays untouched.
        self.locked = true;
        self.reason = Some(if !json::truthy(&saved) {
            Reason::Damaged
        } else if saved.at("key").text("by") == Some("os") && self.key_store.is_none() {
            Reason::InstalledApp
        } else {
            Reason::Key
        });
        self.entries = saved.object("entries").cloned().unwrap_or_default();
        self.revision += 1;
    }

    /// Starts an empty vault with a new key. When that can't be saved, the vault stays locked.
    fn fresh(&mut self) {
        self.key = Some(Key::random());
        self.entries = Map::new();
        self.earlier = None;
        self.locked = false;
        self.reason = None;
        if let Err(error) = self.save() {
            self.locked = true;
            self.reason = Some(Reason::Key);
            tracing::error!("Credential vault: {}", error.message());
        }
        self.revision += 1;
    }

    /// Sets a vault that can't be opened aside (it is renamed, not deleted) and starts an empty one.
    /// Only the person asks for this: everything that was stored has to be entered again.
    pub fn reset(&mut self) -> bool {
        if !self.locked {
            return false;
        }
        if self.file.exists() {
            let name = self.file.to_string_lossy();
            let aside = match name.strip_suffix(".json") {
                Some(stem) => format!("{stem}.unreadable-{}.json", bk_base::now_ms()),
                None => name.to_string(),
            };
            let _ = fs::rename(&self.file, aside);
        }
        self.fresh();
        !self.locked
    }

    fn unwrap_key(&self, stored: &Value) -> Option<Key> {
        match stored.text("by") {
            Some("os") => {
                let store = self.key_store.as_ref()?;
                // This app's own wrapping first, then the one from before the rename.
                for data in [stored.at("botkins"), stored.at("data")] {
                    if let Some(key) = data.as_str().and_then(|data| store.unwrap(data)).and_then(|text| key_from_text(text.expose())) {
                        return Some(key);
                    }
                }
                None
            }
            Some("file") => {
                let text = Zeroizing::new(fs::read_to_string(&self.key_file).ok()?);
                Key::from_slice(&unb64(js::trim(&text)))
            }
            _ => None,
        }
    }

    fn save(&self) -> Result<()> {
        if self.locked {
            return Ok(());
        }
        let Some(vault_key) = &self.key else { return Ok(()) };
        let encoded = Zeroizing::new(b64(vault_key.bytes()));
        let key = if let Some(store) = &self.key_store {
            let wrapped = store.wrap(&encoded)?;
            match &self.earlier {
                Some(earlier) => json!({ "by": "os", "data": earlier, "botkins": wrapped }),
                None => json!({ "by": "os", "data": wrapped }),
            }
        } else {
            let current = fs::read_to_string(&self.key_file).ok().map(Zeroizing::new);
            if current.as_ref().is_none_or(|text| js::trim(text) != encoded.as_str()) {
                write_private(&self.key_file, format!("{}\n", encoded.as_str()).as_bytes())?;
            }
            json!({ "by": "file" })
        };
        let body = json!({ "version": 1, "key": key, "entries": self.entries });
        write_atomic(&self.file, js::stringify(&body).as_bytes())?;
        Ok(())
    }

    /// A vault reference as stored in the workspace file.
    pub fn reference(id: &str) -> String {
        format!("{REF}{id}")
    }

    /// The id a reference or a bare id names, when it is one.
    pub fn id(reference: &str) -> Option<&str> {
        let id = reference.strip_prefix(REF).unwrap_or(reference);
        (1..=80).contains(&id.len()).then_some(id).filter(|id| id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'))
    }

    /// Stores a secret and returns its reference. With `id`, replaces that entry's secret. `meta`
    /// holds `label`, `kind` and `owner`: what the person sees, the kind of credential, and the thing
    /// that uses it (such as "mcp:<server id>").
    pub fn put(&mut self, secret: &str, meta: &Value, id: Option<&str>) -> Result<String> {
        if secret.is_empty() || js::len(secret) > MAX_SECRET {
            refuse!("Invalid secret");
        }
        if self.locked {
            refuse!(
                "{}",
                if self.reason == Some(Reason::InstalledApp) {
                    "This copy of Botkins can't open the credential vault, which belongs to the installed app. Keys and sign-ins can't be saved from here."
                } else {
                    "Botkins can't open its credential vault on this computer, so it can't save this. Reset the vault in Settings › Credential Vault, then enter your keys again."
                }
            );
        }
        let id = match id.filter(|id| !id.is_empty()) {
            Some(id) => match Self::id(id) {
                Some(id) => id.to_owned(),
                None => refuse!("Invalid vault entry"),
            },
            None => bk_base::uuid(),
        };
        let exists = self.exists(&id);
        if !exists && self.entries.len() >= MAX_ENTRIES {
            refuse!("The vault is full.");
        }
        let Some(key) = &self.key else { refuse!("Invalid vault entry") };
        let nonce = bk_base::random_bytes::<12>();
        let sealed = seal_aes(key.bytes(), &nonce, secret.as_bytes(), id.as_bytes());
        let (data, tag) = sealed.split_at(sealed.len() - 16);
        let now = bk_base::now_ms();
        let old = self.entries.get(&id).cloned().unwrap_or(Value::Null);
        let text = |key: &str, fallback: &str, limit: usize| {
            let chosen = match (meta.at(key), old.at(key)) {
                (Value::Null, Value::Null) => fallback.to_owned(),
                (Value::Null, held) => js::string(held),
                (given, _) => js::string(given),
            };
            Value::from(js::head(&chosen, limit))
        };
        let mut entry = Map::new();
        entry.insert("label".into(), text("label", "Credential", 200));
        entry.insert("kind".into(), text("kind", "secret", 40));
        entry.insert("owner".into(), text("owner", "", 200));
        // The creation time is kept as it was (whatever it is) when the entry had one.
        entry.insert("createdAt".into(), if old.at("createdAt").is_null() { Value::from(now) } else { old.at("createdAt").clone() });
        entry.insert("updatedAt".into(), Value::from(now));
        entry.insert("iv".into(), Value::from(b64(&nonce)));
        entry.insert("tag".into(), Value::from(b64(tag)));
        entry.insert("data".into(), Value::from(b64(data)));
        self.entries.insert(id.clone(), Value::Object(entry));
        // The entry changed in memory even when saving it fails, so readers that cache by revision must hear of it.
        let saved = self.save();
        self.revision += 1;
        saved?;
        Ok(Self::reference(&id))
    }

    fn exists(&self, id: &str) -> bool {
        self.entries.get(id).is_some_and(json::truthy)
    }

    /// The secret behind a reference, or nothing when there is none or it can't be read.
    pub fn get(&self, reference: &str) -> Option<Secret> {
        let id = Self::id(reference)?;
        let entry = self.entries.get(id).filter(|entry| json::truthy(entry))?;
        let key = self.key.as_ref().filter(|_| !self.locked)?;
        let (iv, tag, data) = (unb64(entry.text("iv")?), unb64(entry.text("tag")?), unb64(entry.text("data")?));
        if tag.len() != 16 {
            return None;
        }
        let mut sealed = Zeroizing::new(data.to_vec());
        sealed.extend_from_slice(&tag);
        let plain = open_aes(key.bytes(), &iv, &sealed, id.as_bytes())?;
        Some(Secret::new(String::from_utf8_lossy(&plain).into_owned()))
    }

    pub fn has(&self, reference: &str) -> bool {
        Self::id(reference).is_some_and(|id| self.exists(id))
    }

    /// Removes an entry. Whether there was one.
    pub fn remove(&mut self, reference: &str) -> Result<bool> {
        let Some(id) = Self::id(reference).map(str::to_owned) else { return Ok(false) };
        if self.locked || !self.exists(&id) {
            return Ok(false);
        }
        let Some(entry) = self.entries.shift_remove(&id) else { return Ok(false) };
        if let Err(error) = self.save() {
            self.entries.insert(id, entry);
            return Err(error);
        }
        self.revision += 1;
        Ok(true)
    }

    /// Removes every entry of an owner that `keep` (a set of references) doesn't name.
    pub fn prune(&mut self, owner: &str, keep: &HashSet<String>) -> Result<usize> {
        if self.locked {
            return Ok(0);
        }
        let doomed: Vec<String> = self
            .entries
            .iter()
            .filter(|(id, entry)| entry.text("owner") == Some(owner) && !keep.contains(&Self::reference(id)))
            .map(|(id, _)| id.clone())
            .collect();
        for id in &doomed {
            self.entries.shift_remove(id);
        }
        if !doomed.is_empty() {
            let saved = self.save();
            self.revision += 1;
            saved?;
        }
        Ok(doomed.len())
    }

    /// What the app's page may see: every entry without its secret, by label.
    pub fn list(&self) -> Vec<Value> {
        let mut items: Vec<Value> = self
            .entries
            .iter()
            .map(|(id, entry)| {
                let text = |key: &str| Value::from(if entry.at(key).is_null() { String::new() } else { js::string(entry.at(key)) });
                let mut item = Map::new();
                item.insert("id".into(), Value::from(id.as_str()));
                item.insert("label".into(), text("label"));
                item.insert("kind".into(), text("kind"));
                item.insert("owner".into(), text("owner"));
                for key in ["createdAt", "updatedAt"] {
                    if entry.has(key) {
                        item.insert(key.into(), entry.at(key).clone());
                    }
                }
                Value::Object(item)
            })
            .collect();
        items.sort_by(|a, b| locale_compare(a.text("label").unwrap_or(""), b.text("label").unwrap_or("")));
        items
    }
}

/// `keyFrom` of the vault: the text of a 32-byte key in base64.
fn key_from_text(text: &str) -> Option<Key> {
    if text.is_empty() {
        return None;
    }
    Key::from_slice(&unb64(text))
}
