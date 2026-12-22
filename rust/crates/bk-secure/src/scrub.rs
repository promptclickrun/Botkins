//! What is hidden from everything that is kept or shown (`desktop/desktop/workspace.mjs`:
//! `vaultSecrets`, `activeSecrets`, `outputScrubber`, `scrubOutput`).
//!
//! Every secret of the vault, the gateway's own secret, the bridges' secrets and the secrets just
//! used are taken out of a tool's output before it is kept or goes to a model. The secrets of the
//! vault are read once for each revision of it, not for each text.

use std::sync::{Arc, OnceLock};

use bk_base::{Json, Value, js};
use bk_credentials::{
    credentials::{scrub_text, scrubber_for},
    secret::Secret,
    vault::Vault,
};
use bk_state::Scrub;
use parking_lot::Mutex;

use crate::inputs::SecureInputs;

/// Fields of a saved JSON record that hold a secret on their own.
const SECRET_FIELDS: [&str; 15] = [
    "accessToken",
    "refreshToken",
    "access_token",
    "refresh_token",
    "id_token",
    "idToken",
    "clientSecret",
    "client_secret",
    "private_key",
    "privateKey",
    "apiKey",
    "api_key",
    "token",
    "password",
    "secret",
];
const MIN_LEN: usize = 6;

/// A scrubber for a batch of texts, with the key of the set of secrets it hides.
pub struct OutputScrubber {
    pub key: String,
    scrub: Box<dyn Fn(&str) -> String + Send + Sync>,
}

impl OutputScrubber {
    pub fn scrub(&self, text: &str) -> String {
        (self.scrub)(text)
    }
}

type Held = (u64, Arc<Vec<Secret>>);

/// The secrets the host holds, and what hides them.
pub struct Scrubbing {
    vault: Arc<Mutex<Vault>>,
    /// The gateway's secret and the bridges' secrets.
    extras: Box<dyn Fn() -> Vec<String> + Send + Sync>,
    inputs: OnceLock<Arc<SecureInputs>>,
    vault_cache: Mutex<Option<Held>>,
}

fn add(out: &mut Vec<Secret>, value: &str) {
    if js::len(value) >= MIN_LEN && !out.iter().any(|held| held.expose() == value) {
        out.push(Secret::new(value));
    }
}

/// The token of `Bearer <token>`, case-insensitively (`/^Bearer\s+(\S+)$/i`).
fn bearer_token(value: &str) -> Option<&str> {
    let (word, tail) = js::trim(value).split_once(js::is_space)?;
    let token = js::trim_start(tail);
    (word.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.chars().any(js::is_space)).then_some(token)
}

impl Scrubbing {
    pub fn new(vault: Arc<Mutex<Vault>>, extras: Box<dyn Fn() -> Vec<String> + Send + Sync>) -> Arc<Self> {
        Arc::new(Self { vault, extras, inputs: OnceLock::new(), vault_cache: Mutex::new(None) })
    }

    /// Lets what was just used be hidden as well. Once, when the host starts.
    pub fn with_inputs(&self, inputs: Arc<SecureInputs>) {
        let _ = self.inputs.set(inputs);
    }

    /// Every secret of the vault: whole, the token of a `Bearer` value, and each secret field of a
    /// JSON record. Read again only when the vault changed.
    pub fn vault_secrets(&self) -> Arc<Vec<Secret>> {
        let vault = self.vault.lock();
        if vault.locked() {
            *self.vault_cache.lock() = None;
            return Arc::new(Vec::new());
        }
        let revision = vault.revision();
        if let Some((cached, values)) = &*self.vault_cache.lock()
            && *cached == revision
        {
            return values.clone();
        }
        let mut out: Vec<Secret> = Vec::new();
        for entry in vault.list() {
            let Some(value) = entry.text("id").and_then(|id| vault.get(id)) else { continue };
            let text = value.expose();
            add(&mut out, text);
            if let Some(token) = bearer_token(text) {
                add(&mut out, token);
            }
            if text.starts_with('{')
                && let Ok(parsed) = serde_json::from_str::<Value>(text)
            {
                for field in SECRET_FIELDS {
                    if let Some(found) = parsed.at(field).as_str() {
                        add(&mut out, found);
                    }
                }
                for field in ["clientSecret", "client_secret"] {
                    if let Some(found) = parsed.at("registration").at(field).as_str() {
                        add(&mut out, found);
                    }
                }
            }
        }
        let values = Arc::new(out);
        *self.vault_cache.lock() = Some((revision, values.clone()));
        values
    }

    /// The vault's secrets, the gateway's secret and the bridges' secrets.
    pub fn active_secrets(&self) -> Vec<Secret> {
        let mut out: Vec<Secret> = self.vault_secrets().iter().cloned().collect();
        for extra in (self.extras)() {
            add(&mut out, &extra);
        }
        out
    }

    /// The text with every active secret and every recently used one taken out.
    pub fn scrub_output(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let secrets = self.active_secrets();
        let list: Vec<&str> = secrets.iter().map(Secret::expose).collect();
        let mut out = if list.is_empty() { text.to_owned() } else { scrub_text(text, &list) };
        if let Some(inputs) = self.inputs.get() {
            out = inputs.scrub_recent(&out);
        }
        out
    }

    /// A scrubber that resolves the secrets once, for texts in a batch (a snapshot's rows), and a key
    /// that changes when the set of secrets does.
    pub fn output_scrubber(&self) -> OutputScrubber {
        let secrets = self.active_secrets();
        let list: Vec<&str> = secrets.iter().map(Secret::expose).collect();
        let compiled = scrubber_for(&list);
        let recent_key = self.inputs.get().map_or(0, |inputs| inputs.recent_scrub_key());
        let has_recent = self.inputs.get().is_some_and(|inputs| inputs.has_recent_secrets());
        let inputs = self.inputs.get().cloned();
        let matcher = compiled.clone();
        OutputScrubber {
            key: format!("{}:{recent_key}", compiled.id),
            scrub: Box::new(move |text| {
                if text.is_empty() {
                    return String::new();
                }
                let out = matcher.replace(text);
                match (&inputs, has_recent) {
                    (Some(inputs), true) => inputs.scrub_recent(&out),
                    _ => out,
                }
            }),
        }
    }

    /// What the store takes secrets out of what it keeps with: the text, or nothing when it had none.
    pub fn store_scrub(self: &Arc<Self>) -> Scrub {
        let me = self.clone();
        Arc::new(move |text| {
            let out = me.scrub_output(text);
            (out != text).then_some(out)
        })
    }
}
