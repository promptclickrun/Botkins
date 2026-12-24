//! The computer being converted uses the same Link and vault as the node host.
use std::sync::{Arc, Weak};

use async_trait::async_trait;
use bk_base::{Json, json};
use bk_bundles::{Hooks, VaultView};
use bk_node::ports::Link;
use bk_secure::vault::SharedVault;
use bk_teamwork::peers::Peers;
use bk_voice::context::VoiceContext;

pub struct ConversionHooks {
    vault: Weak<SharedVault>,
    peers: Weak<dyn Peers>,
    link: Weak<dyn Link>,
    voice: Weak<VoiceContext>,
}

impl ConversionHooks {
    /// NodeHost retains the Link adapter, and Bundles retains the peers.
    pub fn new(vault: &Arc<SharedVault>, peers: &Arc<dyn Peers>, link: &Arc<dyn Link>, voice: &Arc<VoiceContext>) -> Arc<Self> {
        Arc::new(Self { vault: Arc::downgrade(vault), peers: Arc::downgrade(peers), link: Arc::downgrade(link), voice: Arc::downgrade(voice) })
    }
}

#[async_trait]
impl Hooks for ConversionHooks {
    fn vault(&self) -> VaultView {
        let Some(vault) = self.vault.upgrade() else { return VaultView { locked: true, ..Default::default() } };
        let (locked, metadata) = {
            let store = vault.0.lock();
            (store.locked(), store.list())
        };
        let entries = metadata
            .into_iter()
            .filter_map(|item| {
                let id = item.text("id")?;
                Some((id.to_owned(), json!({"label":item.at("label"), "kind":item.at("kind"), "owner":item.at("owner")})))
            })
            .collect();
        VaultView { entries, locked }
    }

    // Let Bundles enumerate wiki paths without reading page bodies into the wiki search index.
    fn server_id(&self) -> String {
        self.peers.upgrade().map(|peers| peers.self_id()).unwrap_or_default()
    }

    fn link_name(&self) -> String {
        self.link.upgrade().map(|link| link.name()).unwrap_or_default()
    }

    fn computer_name(&self) -> String {
        self.link.upgrade().map(|link| link.computer_name()).unwrap_or_default()
    }

    fn schedule_voice_context(&self, bot_id: &str) {
        if let Some(voice) = self.voice.upgrade() {
            voice.schedule_voice_context(bot_id);
        }
    }

    async fn finish_link(&self, name: &str) {
        let Some(link) = self.link.upgrade().filter(|link| link.available()) else { return };
        if link.name() != name {
            link.set_name(name);
        }
        if !link.enabled() {
            // As in node-convert.mjs, a failed network start does not roll back a completed move.
            let _ = link.enable().await;
        }
    }

    fn announce(&self) {
        if let Some(link) = self.link.upgrade() {
            link.announce();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_core::BoxFuture;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

    #[derive(Default)]
    struct Local {
        available: AtomicBool,
        enabled: AtomicBool,
        name: Mutex<String>,
        renames: AtomicUsize,
        starts: AtomicUsize,
        announcements: AtomicUsize,
    }

    impl Peers for Local {
        fn self_id(&self) -> String {
            "local-id".into()
        }
    }

    impl Link for Local {
        fn available(&self) -> bool {
            self.available.load(SeqCst)
        }
        fn enabled(&self) -> bool {
            self.enabled.load(SeqCst)
        }
        fn name(&self) -> String {
            self.name.lock().clone()
        }
        fn computer_name(&self) -> String {
            "fixture".into()
        }
        fn set_name(&self, name: &str) {
            self.renames.fetch_add(1, SeqCst);
            *self.name.lock() = name.to_owned();
        }
        fn enable(&self) -> BoxFuture<bk_base::Result<()>> {
            self.starts.fetch_add(1, SeqCst);
            self.enabled.store(true, SeqCst);
            Box::pin(async { Ok(()) })
        }
        fn announce(&self) {
            self.announcements.fetch_add(1, SeqCst);
        }
    }

    fn hooks(local: &Arc<Local>) -> ConversionHooks {
        ConversionHooks {
            vault: Weak::new(),
            voice: Weak::new(),
            peers: Arc::downgrade(&(local.clone() as Arc<dyn Peers>)),
            link: Arc::downgrade(&(local.clone() as Arc<dyn Link>)),
        }
    }

    #[tokio::test]
    async fn only_finish_can_rename_or_enable_the_live_unlocked_link() {
        let local = Arc::new(Local::default());
        let hooks = hooks(&local);
        assert_eq!(hooks.server_id(), "local-id");
        assert_eq!(hooks.computer_name(), "fixture");
        hooks.finish_link("New name").await;
        assert_eq!(hooks.link_name(), "");
        assert_eq!(local.starts.load(SeqCst), 0);
        local.available.store(true, SeqCst);
        hooks.finish_link("New name").await;
        hooks.finish_link("New name").await;
        hooks.announce();
        assert_eq!(hooks.link_name(), "New name");
        assert_eq!(local.renames.load(SeqCst), 1);
        assert_eq!(local.starts.load(SeqCst), 1);
        assert_eq!(local.announcements.load(SeqCst), 1);
        drop(local);
        hooks.finish_link("stale").await;
        assert!(hooks.server_id().is_empty() && hooks.link_name().is_empty());
    }

    #[test]
    fn live_vault_metadata_excludes_secrets_and_is_not_cached() {
        let dir = tempfile::tempdir().unwrap();
        let store = bk_credentials::vault::Vault::new(dir.path(), None).unwrap();
        let vault = Arc::new(SharedVault(Arc::new(Mutex::new(store)), Arc::new(|| {})));
        let mut hooks = hooks(&Arc::new(Local::default()));
        hooks.vault = Arc::downgrade(&vault);
        assert!(hooks.vault().entries.is_empty());
        let meta = json!({"label":"Fixture","kind":"token","owner":"testing"});
        let reference = vault.0.lock().put("synthetic-test-value", &meta, None).unwrap();
        let id = bk_credentials::vault::Vault::id(&reference).unwrap();
        let view = hooks.vault();
        assert!(!view.locked);
        assert_eq!(view.entries.len(), 1);
        assert_eq!(view.entries.get(id), Some(&meta));
        drop(vault);
        assert!(hooks.vault().locked && hooks.vault().entries.is_empty());
    }
}
