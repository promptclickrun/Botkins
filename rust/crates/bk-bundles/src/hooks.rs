//! What a move needs from the app that no feature of the workspace shows yet: the vault's labels, the wiki's page list, the
//! name of this computer and the Link. Each has a default that does nothing, so a workspace without them still moves bots.
//! Follows the calls `node-convert.mjs` makes on `ws.vault`, `ws.wiki`, `ws.nodeHost` and `link`.

use async_trait::async_trait;
use bk_base::Map;

/// What the vault shows without its secrets: the entries by id with their label, kind and owner, and whether it is locked.
#[derive(Default, Clone)]
pub struct VaultView {
    pub entries: Map,
    pub locked: bool,
}

/// The things around a workspace that a move reads or does.
#[async_trait]
pub trait Hooks: Send + Sync {
    /// The vault's entries with no secret value, and whether it is locked.
    fn vault(&self) -> VaultView {
        VaultView::default()
    }

    /// The paths of the wiki's pages, or none when the wiki cannot list them; the pages are then found in the wiki folder.
    fn wiki_pages(&self) -> Option<Vec<String>> {
        None
    }

    /// The server id of this computer in the Link.
    fn server_id(&self) -> String {
        String::new()
    }

    /// The name the Link gives this computer, when it has one.
    fn link_name(&self) -> String {
        String::new()
    }

    /// The name of this computer as the system says it.
    fn computer_name(&self) -> String {
        String::new()
    }

    /// Asks for the voice context of a bot to be made again (`ws.memory.scheduleVoiceContext`).
    fn schedule_voice_context(&self, _bot_id: &str) {}

    /// Gives the Link the new name and turns it on, when it is set up and not locked.
    async fn finish_link(&self, _name: &str) {}

    /// Tells the apps the node host changed (`announce`).
    fn announce(&self) {}

    /// Whether the person has finished first-time setup.
    fn onboarded(&self) -> bool {
        true
    }
}

/// The hooks of a workspace that has none of these.
pub struct NoHooks;

impl Hooks for NoHooks {}
