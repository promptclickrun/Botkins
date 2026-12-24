//! The keys the person gave for key providers (`harness.keys`), held in memory for the gateway.
//!
//! The workspace tells all of them each time. They are never written to disk and never shown: not by
//! `Debug`, not in a log, not in an answer.

use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock},
};

use serde_json::Value;

/// The keys by provider id. Clones share the same keys, so the gateway's setup reads what the host
/// was told.
#[derive(Clone, Default)]
pub struct Keys(Arc<RwLock<BTreeMap<String, String>>>);

impl Keys {
    /// The key for a provider, if the person gave one.
    pub fn get(&self, provider: &str) -> Option<String> {
        self.0.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(provider).cloned()
    }

    /// Replaces every key with what `harness.keys` carries (`{ keys: { provider: key } }`). A provider
    /// with no text, or one that isn't text, has no key.
    pub fn replace(&self, params: &Value) {
        let keys = params
            .get("keys")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(provider, key)| key.as_str().filter(|key| !key.is_empty()).map(|key| (provider.clone(), key.to_owned())))
            .collect();
        *self.0.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = keys;
    }
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let providers: Vec<String> = self.0.read().unwrap_or_else(|poisoned| poisoned.into_inner()).keys().cloned().collect();
        f.debug_struct("Keys").field("providers", &providers).finish()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn keys_are_replaced_as_a_whole_and_never_shown() {
        let keys = Keys::default();
        let shared = keys.clone();
        keys.replace(&json!({"keys": {"openrouter": "sk-secret-1", "openai-api": "", "foundry": 3}}));
        assert_eq!(shared.get("openrouter").as_deref(), Some("sk-secret-1"));
        assert_eq!(shared.get("openai-api"), None);
        assert_eq!(shared.get("foundry"), None);
        keys.replace(&json!({"keys": {"foundry": "sk-secret-2"}}));
        assert_eq!(shared.get("openrouter"), None, "all keys come each time");
        assert_eq!(shared.get("foundry").as_deref(), Some("sk-secret-2"));
        let shown = format!("{keys:?}");
        assert!(shown.contains("foundry") && !shown.contains("sk-secret"), "{shown}");
    }
}
