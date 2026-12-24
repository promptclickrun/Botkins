//! What is hidden from everything that is kept or shown (`desktop/desktop/workspace.mjs`:
//! `vaultSecrets`, `activeSecrets`, `outputScrubber`, `scrubOutput`).
//!
//! Every secret of the vault, the logins the person saved, the gateway's own secret, the bridges'
//! secrets and the secrets just used are taken out of a tool's output before it is kept or goes to a
//! model. The secrets of the vault and the saved logins are read once for each revision of them, not
//! for each text.

use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Json, js};
use bk_credentials::{
    credentials::{Credentials, Hidden, scrub_text, scrubber_for, secret_parts},
    secret::Secret,
    vault::Vault,
};
use bk_state::Scrub;
use parking_lot::Mutex;

use crate::inputs::SecureInputs;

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
/// The saved credentials, once the link has made them.
pub type Saved = Arc<dyn Fn() -> Option<Arc<Credentials>> + Send + Sync>;

/// What every active secret was put together from, and what came of it.
struct Active {
    vault: Arc<Vec<Secret>>,
    saved: Option<Arc<Hidden>>,
    extras: Vec<String>,
    all: Arc<Vec<Secret>>,
}

/// The secrets the host holds, and what hides them.
pub struct Scrubbing {
    vault: Arc<Mutex<Vault>>,
    /// The gateway's secret and the bridges' secrets.
    extras: Box<dyn Fn() -> Vec<String> + Send + Sync>,
    inputs: OnceLock<Arc<SecureInputs>>,
    saved: OnceLock<Saved>,
    /// It was said in the log that some saved logins can't be read.
    unread: AtomicBool,
    vault_cache: Mutex<Option<Held>>,
    active: Mutex<Option<Active>>,
}

fn add(out: &mut Vec<Secret>, value: &str) {
    if js::len(value) >= MIN_LEN && !out.iter().any(|held| held.expose() == value) {
        out.push(Secret::new(value));
    }
}

impl Scrubbing {
    pub fn new(vault: Arc<Mutex<Vault>>, extras: Box<dyn Fn() -> Vec<String> + Send + Sync>) -> Arc<Self> {
        Arc::new(Self {
            vault,
            extras,
            inputs: OnceLock::new(),
            saved: OnceLock::new(),
            unread: AtomicBool::new(false),
            vault_cache: Mutex::new(None),
            active: Mutex::new(None),
        })
    }

    /// Lets what was just used be hidden as well. Once, when the host starts.
    pub fn with_inputs(&self, inputs: Arc<SecureInputs>) {
        let _ = self.inputs.set(inputs);
    }

    /// Lets the logins the person saved be hidden as well. Once, when the host starts.
    pub fn with_saved(&self, saved: Saved) {
        let _ = self.saved.set(saved);
    }

    /// The saved logins to hide: the person's own store, beside the vault. What can't be read is left out and said once in the
    /// log. It never holds up or fails a turn.
    fn saved_logins(&self) -> Option<Arc<Hidden>> {
        let hidden = self.saved.get().and_then(|saved| saved()).map(|credentials| credentials.secrets_to_hide());
        let unread = hidden.as_ref().is_some_and(|hidden| hidden.unread);
        if !self.unread.swap(unread, Ordering::Relaxed) && unread {
            tracing::warn!("Some saved logins can't be read right now, so tool output that shows one can't have it hidden.");
        }
        hidden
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
            for part in secret_parts(value.expose()) {
                add(&mut out, part.expose());
            }
        }
        let values = Arc::new(out);
        *self.vault_cache.lock() = Some((revision, values.clone()));
        values
    }

    /// The vault's secrets, the saved logins, the gateway's secret and the bridges' secrets. The same list until one of them changes.
    pub fn active_secrets(&self) -> Arc<Vec<Secret>> {
        let (vault, saved, extras) = (self.vault_secrets(), self.saved_logins(), (self.extras)());
        let mut active = self.active.lock();
        if let Some(held) = &*active
            && Arc::ptr_eq(&held.vault, &vault)
            && held.saved.as_ref().map(Arc::as_ptr) == saved.as_ref().map(Arc::as_ptr)
            && held.extras == extras
        {
            return held.all.clone();
        }
        let mut out = Vec::clone(&vault);
        for value in saved.iter().flat_map(|saved| &saved.values) {
            add(&mut out, value.expose());
        }
        for extra in &extras {
            add(&mut out, extra);
        }
        let all = Arc::new(out);
        *active = Some(Active { vault, saved, extras, all: all.clone() });
        all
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
