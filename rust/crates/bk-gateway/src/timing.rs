//! Per-session turn-timing hooks for the Botkins harness. Follows
//! `desktop/desktop/harness/botkins-timing.mjs`.
//!
//! Every model request Botkins makes passes through the gateway, so the gateway reports the moment a
//! request goes upstream and the moment the upstream's headers arrive back to the owning session,
//! which forwards the first of each per turn.

use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};

use bk_base::Value;

use crate::cache_writes::CacheWriteSplit;

/// What the gateway tells a session about a request.
#[derive(Clone, Debug, PartialEq)]
pub enum Timing {
    /// The request goes upstream (ms).
    Request(i64),
    /// The upstream's headers arrived (ms).
    Response(i64),
    /// `{ tools, chars, tokens }` of the tool schemas sent in full.
    ToolSchema(Value),
    /// The tokens of the system prompt, the tools and the subagents.
    ContextBreakdown(Value),
    /// Anthropic's own split of the answer's cache writes.
    CacheWrites(CacheWriteSplit),
    /// The model that answers for one that stands for others (Copilot's "auto").
    Answers(String),
}

/// A session's timing callback.
pub type TimingHook = Arc<dyn Fn(Timing) + Send + Sync>;

/// Each live Botkins session's timing callback and cache retention, by its bridge name.
#[derive(Default)]
pub struct BotkinsTimings {
    by_bridge: RwLock<HashMap<String, TimingHook>>,
    retention: RwLock<HashMap<String, String>>,
}

impl BotkinsTimings {
    /// Gives a session its timing hook.
    pub fn set(&self, bridge: &str, hook: TimingHook) {
        self.by_bridge.write().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(bridge.to_owned(), hook);
    }

    /// Takes a session's hook away; given `hook`, only while it is still the session's.
    pub fn delete(&self, bridge: &str, hook: Option<&TimingHook>) {
        let mut held = self.by_bridge.write().unwrap_or_else(|poisoned| poisoned.into_inner());
        if hook.is_none_or(|hook| held.get(bridge).is_some_and(|own| Arc::ptr_eq(own, hook))) {
            held.remove(bridge);
        }
    }

    /// A session's timing hook, if it has one.
    pub fn get(&self, bridge: &str) -> Option<TimingHook> {
        self.by_bridge.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(bridge).cloned()
    }

    /// Sets how long the session's prompt cache lives: `short` or `long`.
    pub fn set_retention(&self, bridge: &str, retention: &str) {
        if !bridge.is_empty() {
            self.retention.write().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(bridge.to_owned(), retention.to_owned());
        }
    }

    /// How long a session keeps its prompt cache: `short` or `long`.
    pub fn get_retention(&self, bridge: &str) -> Option<String> {
        self.retention.read().unwrap_or_else(|poisoned| poisoned.into_inner()).get(bridge).cloned()
    }

    /// Forgets a session's cache retention.
    pub fn delete_retention(&self, bridge: &str) {
        self.retention.write().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(bridge);
    }

    /// Forgets every hook and retention.
    pub fn clear(&self) {
        self.by_bridge.write().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
        self.retention.write().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }
}
