//! This computer as the side that gives a bot up: `bk_convert::source::Source` over the workspace. Follows the parts of
//! `node-convert.mjs` that `runConversion` calls on `ws`.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Result, Value, json, now_ms};
use bk_convert::source::{ExportOptions, Exported, Removal, Restored, Revision, Source};
use bk_state::State;

use crate::{
    export::{self, Request},
    frames::Copies,
    inspect::{NodeFacts, inspect},
    local::Local,
    notes::{NOT_SAVED, durable, unsaved},
    remove, restore, routines,
    view::View,
};

impl Local {
    /// The name the node host was given here, empty until it has one (`ws.nodeHost.name`).
    fn own_name(&self) -> String {
        self.node().map(|node| node.name()).unwrap_or_default()
    }

    /// The name the window is offered for this computer: the node host's, else the Link's, else the system's. Only the
    /// calls of the app fall back this far; a plan and a bundle use the node host's own name (`runtime.mjs`).
    pub(crate) fn suggested_name(&self) -> String {
        [self.own_name(), self.hooks.link_name(), self.hooks.computer_name()].into_iter().find(|name| !name.is_empty()).unwrap_or_else(|| "Node Host".into())
    }

    /// Makes a bundle from a state that is already held.
    fn bundle(&self, state: &State, bot: &str, host: &Value, prior: &Value, options: &ExportOptions) -> Result<Exported> {
        let view = View::new(&self.ws, state, self.hooks.as_ref());
        let node_name = self.own_name();
        let request = Request { bot, host, prior_routines: prior, schema_version: options.schema_version, node_name: &node_name, now: now_ms() };
        let mut sources: HashMap<String, PathBuf> = HashMap::new();
        let copies = match &options.frame_blob_snapshot_dir {
            Some(dir) => {
                std::fs::create_dir_all(dir).map_err(crate::fsx::io)?;
                Some(Copies { dir, sources: &mut sources })
            }
            None => None,
        };
        export::export_bot(&view, &self.frames(), &request, copies)
    }
}

#[async_trait]
impl Source for Local {
    fn dir(&self) -> &Path {
        self.ws.dir()
    }

    fn inventory(&self) -> Value {
        let (shared, last) = self.node().map(|node| node.with(|data| (data.shared.clone(), data.jobs.last().cloned()))).unwrap_or_default();
        let state = self.ws.read();
        inspect(&View::new(&self.ws, &state, self.hooks.as_ref()), &NodeFacts { shared_projects: shared, last_job: last }, now_ms())
    }

    fn node_name(&self) -> String {
        self.own_name()
    }

    fn server_id(&self) -> String {
        self.hooks.server_id()
    }

    fn has_bot(&self, bot_id: &str) -> bool {
        self.ws.read().bot(bot_id).is_some()
    }

    fn removal_pending(&self, bot_id: &str) -> bool {
        remove::pending(self.ws.dir(), bot_id)
    }

    async fn durable(&self) -> Result<()> {
        durable(&self.ws).await.map_err(|error| unsaved(error, NOT_SAVED))
    }

    fn bot_has_continuity_data(&self, bot_id: &str) -> bool {
        let state = self.ws.read();
        export::has_continuity_data(&View::new(&self.ws, &state, self.hooks.as_ref()), bot_id)
    }

    fn export_bot(&self, bot_id: &str, host: &Value, prior_routines: &Value, options: &ExportOptions) -> Result<Exported> {
        // A panel rollback that was cut short is finished first, so the files are the ones the page shows.
        let frames = self.frames();
        let mut state = self.ws.write();
        let ids: Vec<String> = {
            let view = View::new(&self.ws, &state, self.hooks.as_ref());
            let panels = view.bot_panels(bot_id);
            let chats = view.owned_chats(bot_id);
            view.frame_entries(bot_id, &panels, &chats).iter().filter_map(|entry| entry.text("id").map(str::to_owned)).collect()
        };
        for id in ids {
            frames.recover_pending_rollback(&mut state, &id)?;
        }
        self.bundle(&state, bot_id, host, prior_routines, options)
    }

    fn disable_routines(&self, bot_id: &str) -> Value {
        routines::disable(&mut self.ws.write(), bot_id)
    }

    fn restore_routines(&self, prior: &Value) {
        routines::restore(&mut self.ws.write(), prior);
    }

    async fn remove_bot(&self, bot_id: &str) -> Result<bool> {
        Ok(remove::remove_bot(self, bot_id, &|_| true).await? == Removal::Removed)
    }

    async fn remove_bot_at(&self, bot_id: &str, revision: &Revision<'_>) -> Result<Removal> {
        let options = ExportOptions { schema_version: revision.schema_version, frame_blob_snapshot_dir: None };
        let still = |state: &State| {
            self.bundle(state, bot_id, revision.host, revision.prior_routines, &options)
                .is_ok_and(|now| bk_convert::transfer::source_fingerprint_of(&now.payload) == revision.fingerprint)
        };
        remove::remove_bot(self, bot_id, &still).await
    }

    fn keep_bot(&self, bot_id: &str) {
        let mut state = self.ws.write();
        if state.bot(bot_id).is_none() {
            return;
        }
        state.settings_mut().put("teamwork", true);
        if let Some(bot) = state.bot_mut(bot_id) {
            bot.hidden = Some(false);
            bot.extra.insert("teamwork".into(), json!(true));
        }
    }

    fn goal_dir(&self, goal_id: &str) -> Result<PathBuf> {
        bk_spaces::goal_workspaces::goal_dir_path(self.ws.dir(), goal_id)
    }

    fn assert_no_symlinks(&self, path: &Path) -> Result<()> {
        bk_spaces::goal_workspaces::assert_no_symlinks_in_data(self.ws.dir(), path).map(|_| ())
    }

    fn find_job(&self, id: &str) -> Option<Value> {
        self.node().ok()?.with(|data| data.jobs.iter().find(|job| job.text("id") == Some(id)).cloned())
    }

    fn resumable_job(&self) -> Option<Value> {
        self.node().ok()?.with(|data| data.jobs.iter().rev().find(|job| matches!(job.text("status"), Some("failed" | "paused" | "running"))).cloned())
    }

    fn save_job(&self, job: &Value) {
        let Ok(node) = self.node() else { return };
        node.with(|data| match data.jobs.iter_mut().find(|held| held.text("id") == job.text("id")) {
            Some(held) => *held = job.clone(),
            None => data.jobs.push(job.clone()),
        });
        node.save();
    }

    fn node_host_view(&self) -> Value {
        self.node().map(|node| node.view_now()).unwrap_or(Value::Null)
    }

    fn setup_node_host(&self, name: &str) {
        if let Ok(node) = self.node() {
            let _ = node.setup(&json!(name));
        }
    }

    fn share_project(&self, project_id: &str) -> Result<()> {
        self.node()?.share_project(project_id, true).map(|_| ())
    }

    async fn finish_link(&self, name: &str) {
        self.hooks.finish_link(name).await;
        self.hooks.announce();
    }

    fn flush_save(&self) {
        if let Ok(node) = self.node() {
            node.save();
        }
    }

    fn export_state_json(&self) -> Option<String> {
        Some(restore::state_json(&self.ws.read()))
    }

    fn prepare_frames_backup(&self) {
        let _ = self.frames().prepare_backup();
    }

    fn onboarded(&self) -> bool {
        self.ws.read().settings().yes("onboarded")
    }

    fn bot_count(&self) -> usize {
        self.ws.read().bots().len()
    }

    fn chat_count(&self) -> usize {
        self.ws.read().chats().len()
    }

    fn active_turns(&self) -> usize {
        self.ws.active.all().len()
    }

    fn used_since(&self, at: i64) -> bool {
        if self.active_turns() > 0 {
            return true;
        }
        let state = self.ws.read();
        let written = |chat: &bk_state::Chat| chat.messages.iter().next_back().is_some_and(|message| message.time.is_some_and(|time| time >= at));
        // The newest run is the first.
        state.runs().iter().next().is_some_and(|run| run.time >= at) || state.chats().iter().any(written)
    }

    fn close_frames(&self) {
        self.frames().close_all();
    }

    fn restore_workspace(&self, snapshot_dir: &Path, unreachable_bots: &[String], snapshot_id: &str) -> Result<Restored> {
        restore::restore_workspace(self, snapshot_dir, unreachable_bots, snapshot_id)
    }
}
