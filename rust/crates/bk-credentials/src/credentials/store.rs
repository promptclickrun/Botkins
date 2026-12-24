//! The file `credentials.json`: the list of saved credentials and the key that seals their values
//! (the `Vault` class of `mobile/link-host/credentials.mjs`).
//!
//! The file is written whole, readable only by the person. Each value is AES-256-GCM under one random
//! data key. The data key is wrapped with the key store the app passes in (its keychain), and when
//! there is none it sits in the file, which is fine for development only. When a wrapped key can't be
//! opened in this run the store is locked: the list still shows, nothing can be read or changed, and
//! the file is left exactly as it is.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Json, Map, Value, js, json, random_bytes};
use zeroize::Zeroizing;

use crate::{
    atomic::write_atomic,
    encoding::{b64u, open_aes, seal_aes, unb64},
    keystore::{KeyStore, make_private_dir},
    secret::{Key, Secret},
    tools::Failure,
    util::is_number,
};

pub(super) const LOCKED: &str = "The saved credentials are locked on this computer.";

pub(super) struct Store {
    dir: PathBuf,
    file: PathBuf,
    wrap: Option<Arc<dyn KeyStore>>,
    pub entries: Vec<Value>,
    /// The Proton Pass connection's record (`undefined` is none).
    pub proton: Option<Value>,
    key: Option<Key>,
    pub locked: Option<String>,
    /// Counts what changed the entries or the Proton Pass record.
    pub revision: u64,
}

impl Store {
    pub fn load_from(dir: &Path, wrap: Option<Arc<dyn KeyStore>>) -> Self {
        let mut store =
            Self { dir: dir.to_owned(), file: dir.join("credentials.json"), wrap, entries: Vec::new(), proton: None, key: None, locked: None, revision: 0 };
        store.load();
        store
    }

    fn load(&mut self) {
        let bytes = match fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(error) => {
                // No file yet is a new store. A file that can't be read is left alone.
                if error.kind() == std::io::ErrorKind::NotFound {
                    self.key = Some(Key::random());
                } else {
                    self.locked = Some("The saved credentials can't be read.".into());
                }
                return;
            }
        };
        let text = Zeroizing::new(String::from_utf8_lossy(&bytes).into_owned());
        let saved: Value = match serde_json::from_str::<Value>(&text) {
            Ok(saved) if is_number(saved.at("version"), 1.0) && saved.at("key").is_string() && saved.at("entries").is_array() => saved,
            _ => return self.lock_shut(),
        };
        // The list is shown even when the key can't be opened: only reading and changing need it.
        self.entries = saved.list("entries").iter().filter(|entry| entry.text("id").is_some() && entry.text("name").is_some()).cloned().collect();
        self.proton = saved.has("proton").then(|| saved.at("proton").clone());
        let stored = saved.text("key").unwrap_or_default();
        let key = if json::truthy(saved.at("wrapped")) {
            self.wrap.as_ref().and_then(|wrap| wrap.unwrap(stored)).and_then(|plain| Key::from_slice(&unb64(plain.expose())))
        } else {
            Key::from_slice(&unb64(stored))
        };
        match key {
            Some(key) => self.key = Some(key),
            None => self.lock_shut(),
        }
    }

    fn lock_shut(&mut self) {
        self.locked = Some(LOCKED.into());
    }

    /// Writes the file. Fails when the store is locked, so one that couldn't be opened is never overwritten.
    pub fn persist(&self) -> Result<(), Failure> {
        if self.locked.is_some() {
            return Err(Failure::new(LOCKED));
        }
        let key = self.key.as_ref().ok_or_else(|| Failure::new(LOCKED))?;
        let plain = Zeroizing::new(b64u(key.bytes()));
        let stored = match &self.wrap {
            Some(wrap) => wrap.wrap(&plain).map_err(|_| Failure::new("The computer's keychain didn't answer, so nothing was saved."))?,
            None => plain.to_string(),
        };
        let mut body = Map::new();
        body.insert("version".into(), 1.into());
        body.insert("key".into(), stored.into());
        if self.wrap.is_some() {
            body.insert("wrapped".into(), true.into());
        }
        body.insert("entries".into(), Value::Array(self.entries.clone()));
        if let Some(proton) = &self.proton {
            body.insert("proton".into(), proton.clone());
        }
        let text = Zeroizing::new(js::stringify_indented(&Value::Object(body), 1));
        make_private_dir(&self.dir).map_err(|error| Failure::plain(error.to_string()))?;
        write_atomic(&self.file, text.as_bytes()).map_err(|error| Failure::plain(error.to_string()))
    }

    /// Replaces the entries and writes them. A write that fails leaves the list as it was.
    pub fn commit(&mut self, entries: Vec<Value>) -> Result<(), Failure> {
        self.revision += 1;
        let before = std::mem::replace(&mut self.entries, entries);
        self.persist().inspect_err(|_| self.entries = before)
    }

    /// The value as stored: nonce, cipher text and tag. The entry's id is bound in, so a value can't
    /// be moved to another entry.
    pub fn seal(&self, id: &str, value: &str) -> Result<String, Failure> {
        let key = self.key.as_ref().ok_or_else(|| Failure::plain("There is no key."))?;
        let nonce: [u8; 12] = random_bytes();
        let mut sealed = nonce.to_vec();
        sealed.extend(seal_aes(key.bytes(), &nonce, value.as_bytes(), id.as_bytes()));
        Ok(b64u(&sealed))
    }

    /// The text of a stored value. `suffix` is what follows the entry's id in what the value is bound to.
    pub fn open(&self, id: &str, cipher: Option<&str>, suffix: &str) -> Result<Secret, Failure> {
        let key = self.key.as_ref().ok_or_else(|| Failure::new(LOCKED))?;
        let cant = || Failure::new("The saved value can't be opened.");
        let cipher = cipher.filter(|text| !text.is_empty()).ok_or_else(cant)?;
        let bytes = unb64(cipher);
        if bytes.len() < 12 + 16 {
            return Err(cant());
        }
        let aad = format!("{id}{suffix}");
        let plain = open_aes(key.bytes(), &bytes[..12], &bytes[12..], aad.as_bytes()).ok_or_else(cant)?;
        Ok(Secret::new(String::from_utf8_lossy(&plain).into_owned()))
    }
}
