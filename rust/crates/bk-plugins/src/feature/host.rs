//! The plugins' and the hooks' view of the computer they are on: the workspace, with the parts it can't answer asked of [`Extras`].

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
};

use async_trait::async_trait;
use bk_base::{Map, Result, Value, json};
use bk_core::Workspace;

use super::services::{Extras, NoExtras};
use crate::{
    hooks::HooksHost,
    plugins::{LinkedFolder, PluginHost, Plugins, SignInOptions},
    runtime::SharedStops,
};

/// A reference to a vault entry begins with this.
const REF: &str = "vault:";

/// The computer the plugins and hooks of a workspace are on.
pub(crate) struct WorkspaceHost {
    ws: Weak<Workspace>,
    dir: PathBuf,
    /// The plugins that this host belongs to, once they are open: the hooks share their count of blocks.
    plugins: OnceLock<Plugins>,
}

impl WorkspaceHost {
    pub(crate) fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), dir: ws.dir().to_path_buf(), plugins: OnceLock::new() })
    }

    pub(crate) fn belongs_to(&self, plugins: Plugins) {
        let _ = self.plugins.set(plugins);
    }

    fn workspace(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    fn extras(&self) -> Arc<dyn Extras> {
        self.workspace().and_then(|ws| ws.get::<dyn Extras>()).unwrap_or_else(|| Arc::new(NoExtras))
    }
}

fn id_of(reference: &str) -> &str {
    reference.strip_prefix(REF).unwrap_or(reference)
}

#[async_trait]
impl PluginHost for WorkspaceHost {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }

    fn bot_ids(&self) -> Vec<String> {
        self.workspace().map(|ws| ws.read().bots().iter().map(|bot| bot.id.clone()).collect()).unwrap_or_default()
    }

    fn vault_locked(&self) -> bool {
        self.workspace().is_none_or(|ws| ws.vault().is_locked())
    }

    fn vault_get(&self, reference: &str) -> Result<Value> {
        Ok(self.workspace().and_then(|ws| ws.vault().get(id_of(reference))).map_or(Value::Null, Value::String))
    }

    fn vault_put(&self, value: &str, label: &str, kind: &str, owner: &str) -> Result<String> {
        let Some(ws) = self.workspace() else { return Err(super::services::unsupported()) };
        let id = bk_base::uuid();
        let mut about = Map::new();
        about.insert("label".into(), json!(label));
        about.insert("kind".into(), json!(kind));
        about.insert("owner".into(), json!(owner));
        ws.vault().put(&id, value, about)?;
        Ok(format!("{REF}{id}"))
    }

    fn vault_has(&self, reference: &str) -> bool {
        match self.extras().vault_has(reference) {
            Some(has) => has,
            None => self.workspace().is_some_and(|ws| ws.vault().get(id_of(reference)).is_some()),
        }
    }

    fn vault_remove(&self, reference: &str) {
        if let Some(ws) = self.workspace() {
            ws.vault().remove(id_of(reference));
        }
    }

    fn vault_prune(&self, owner: &str, keep: &HashSet<String>) {
        if let Some(ws) = self.workspace() {
            ws.vault().prune(owner, keep);
        }
        self.extras().vault_prune(owner, keep);
    }

    fn linked_folders(&self) -> Vec<LinkedFolder> {
        self.extras().linked_folders()
    }

    fn remove_folder(&self, id: &str) {
        self.extras().remove_folder(id);
    }

    fn notify(&self) {
        if let Some(ws) = self.workspace() {
            ws.mark("plugins");
        }
    }

    fn release_server_sessions(&self, plugin_id: Option<&str>) {
        self.extras().release_server_sessions(plugin_id);
    }

    async fn forget_plugin(&self, id: &str) {
        self.extras().forget_plugin(id).await;
    }

    fn mcp_token(&self, id: &str, name: &str, config: &Value) -> Option<Value> {
        self.extras().mcp_token(id, name, config)
    }

    fn plugin_note(&self, chat_id: &str, line: &str) {
        self.extras().plugin_note(chat_id, line);
    }

    fn hill_climber_enabled(&self, bot_id: &str) -> bool {
        self.extras().hill_climber_enabled(bot_id)
    }

    fn oauth_status(&self, server: &Value) -> Value {
        self.extras().oauth_status(server)
    }

    fn oauth_cancel(&self, id: &str) {
        self.extras().oauth_cancel(id);
    }

    fn oauth_entry(&self, server: &Value) -> String {
        self.extras().oauth_entry(server)
    }

    async fn oauth_sign_out(&self, server: &Value) -> Result<()> {
        self.extras().oauth_sign_out(server).await
    }

    fn oauth_answer(&self, id: &str, address: &str) {
        self.extras().oauth_answer(id, address);
    }

    async fn oauth_sign_in(&self, server: &Value, client: Option<Value>, options: &SignInOptions) -> Result<()> {
        self.extras().oauth_sign_in(server, client, options).await
    }

    async fn oauth_token(&self, server: &Value, options: &Value) -> Result<Value> {
        self.extras().oauth_token(server, options).await
    }

    fn oauth_read(&self, server: &Value) -> Option<Value> {
        self.extras().oauth_read(server)
    }

    fn warn(&self, line: &str) {
        tracing::warn!("{line}");
    }
}

impl HooksHost for WorkspaceHost {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }

    fn notify(&self) {
        if let Some(ws) = self.workspace() {
            ws.mark("hooks");
        }
    }

    fn active_secrets(&self) -> Option<Vec<String>> {
        let ws = self.workspace()?;
        Some(ws.every_feature().iter().flat_map(|feature| feature.secrets()).collect())
    }

    fn plugin_note(&self, chat_id: &str, line: &str) {
        self.extras().plugin_note(chat_id, line);
    }

    fn stops_for(&self, chat_id: &str) -> Option<SharedStops> {
        self.plugins.get().map(|plugins| plugins.stops_for(chat_id))
    }
}
