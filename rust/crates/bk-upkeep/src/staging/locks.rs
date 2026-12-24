//! One lock per name, taken in the order the names are given, so two passes that need the same
//! bot and the owner never wait on each other in turn (`OrderedLockManager` of `upkeep.mjs`).

use std::{collections::HashMap, sync::Arc};

use parking_lot::Mutex;
use tokio::sync::Mutex as Gate;

/// The locks of upkeep.
#[derive(Default)]
pub struct Locks {
    held: Mutex<HashMap<String, Arc<Gate<()>>>>,
}

impl Locks {
    /// A set of locks with none taken.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_for(&self, key: &str) -> Arc<Gate<()>> {
        self.held.lock().entry(key.to_owned()).or_default().clone()
    }

    /// The keys without repeats, as they are taken: the bots' sorted, then others sorted, then the owner's.
    pub fn normalize(keys: &[String]) -> Vec<String> {
        let mut unique: Vec<String> = Vec::new();
        for key in keys.iter().filter(|key| !key.is_empty()) {
            if !unique.contains(key) {
                unique.push(key.clone());
            }
        }
        let mut bots: Vec<String> = unique.iter().filter(|key| key.starts_with("bot:")).cloned().collect();
        let mut others: Vec<String> = unique.iter().filter(|key| !key.starts_with("bot:") && *key != "owner").cloned().collect();
        bots.sort();
        others.sort();
        bots.extend(others);
        if unique.iter().any(|key| key == "owner") {
            bots.push("owner".into());
        }
        bots
    }

    /// Takes the locks in the order given (already normalised) and holds them until the guards drop.
    pub async fn take(&self, keys: &[String]) -> Vec<tokio::sync::OwnedMutexGuard<()>> {
        let mut guards = Vec::with_capacity(keys.len());
        for key in keys {
            guards.push(self.lock_for(key).lock_owned().await);
        }
        guards
    }

    /// Takes the locks in the order given, runs `work` (plain, synchronous file work), and lets them go.
    pub async fn with<R>(&self, keys: &[String], work: impl FnOnce() -> R) -> R {
        let gates: Vec<Arc<Gate<()>>> = keys.iter().map(|key| self.lock_for(key)).collect();
        let mut guards = Vec::with_capacity(gates.len());
        for gate in &gates {
            guards.push(gate.lock().await);
        }
        let out = work();
        drop(guards);
        out
    }
}
