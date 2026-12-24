//! What a conversion needs from the rest of the app: the other computers, and the workspace that
//! gives up its bots. The conversion itself (what is sent in which order, what is checked before
//! anything is deleted) is in this crate; making a bundle from a workspace, removing a bot and the
//! saved state are the workspace's, so they stay behind these traits.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

use async_trait::async_trait;
use bk_base::{Result, Value};

/// The code of the error for a computer that cannot be reached now.
pub const OFFLINE_CODE: &str = "TEAMWORK_OFFLINE";

/// A computer of the owner and what is needed to reach it.
#[derive(Clone, Debug, PartialEq)]
pub struct RemoteHost {
    pub server_id: String,
    pub pin: Option<String>,
}

/// The owner's other computers, as teamwork reaches them.
#[async_trait]
pub trait Remote: Send + Sync {
    /// Whether this computer is linked to the owner's profile now.
    fn available(&self) -> bool;
    /// The owner's computers, with the pin of each.
    async fn hosts(&self) -> Result<Vec<RemoteHost>>;
    /// What each computer says of itself, `{ serverId, name, role, online, unavailable, paused,
    /// migrationReceiptVersion, capabilities, bots }`.
    async fn capable_hosts(&self) -> Result<Vec<Value>>;
    /// One operation on one computer. A computer that cannot be reached ends with code [`OFFLINE_CODE`].
    async fn call(&self, server: &str, operation: &str, payload: Value, pin: Option<&str>) -> Result<Value>;
}

/// How a bundle is made.
pub struct ExportOptions {
    /// 2 for a target that takes continuity data and goals, 1 for an older one.
    pub schema_version: i64,
    /// A folder inside the data folder where panel databases are copied, so they cannot change while they are sent.
    /// None when the bundle is only made to be fingerprinted.
    pub frame_blob_snapshot_dir: Option<PathBuf>,
}

/// A bundle made from a bot.
pub struct Exported {
    pub payload: Value,
    pub manifest: Value,
    /// Where each panel asset of the bundle waits to be read, by `frame_blob_key`.
    pub frame_blob_sources: HashMap<String, PathBuf>,
}

/// The bot as it was when the destination read it back.
pub struct Revision<'a> {
    /// The fingerprint of the exported payload.
    pub fingerprint: &'a str,
    /// What the export was given, so the same export can be made again.
    pub host: &'a Value,
    pub prior_routines: &'a Value,
    pub schema_version: i64,
}

/// What a conditional removal did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    Removed,
    /// There was no such bot any more.
    Gone,
    /// The bot is not what was verified: nothing was removed.
    Changed,
}

/// What a workspace that gives up its bots tells and does.
#[async_trait]
pub trait Source: Send + Sync {
    fn dir(&self) -> &Path;
    /// What `inspectLocalWorkspace` reports: bots with their counts, and what is shared.
    fn inventory(&self) -> Value;
    /// The name this computer has as a node host.
    fn node_name(&self) -> String;
    /// The server id of this computer in the Link.
    fn server_id(&self) -> String {
        String::new()
    }
    /// Whether a bot with that id is here.
    fn has_bot(&self, bot_id: &str) -> bool;
    fn bot_has_continuity_data(&self, bot_id: &str) -> bool;
    /// The bundle of one bot, with what the source host and the routines it had said.
    fn export_bot(&self, bot_id: &str, host: &Value, prior_routines: &Value, options: &ExportOptions) -> Result<Exported>;
    /// Turns off every routine of a bot; what each was (`[{ chatId, scheduleId, enabled }]`).
    fn disable_routines(&self, bot_id: &str) -> Value;
    fn restore_routines(&self, prior: &Value);
    /// Removes a bot with its chats, files and memory; whether there was one. It is on disk when this returns `Ok`, and one
    /// that a stop cut short is finished.
    async fn remove_bot(&self, bot_id: &str) -> Result<bool>;
    /// Whether a removal of this bot was begun and has not reached its end. It has to be finished: the bot here is no longer
    /// whole, and the destination has the copy that counts.
    fn removal_pending(&self, _bot_id: &str) -> bool {
        false
    }
    /// Waits until everything changed so far, the jobs included, is on this computer's disk; an error when it cannot be.
    async fn durable(&self) -> Result<()> {
        Ok(())
    }
    /// Removes a bot only while it is still the one that was exported and verified at the destination. A workspace that can
    /// check and remove in one step should do so; this default checks just before it removes. As `remove_bot`, it is on disk
    /// when this returns `Ok`.
    async fn remove_bot_at(&self, bot_id: &str, revision: &Revision<'_>) -> Result<Removal> {
        let options = ExportOptions { schema_version: revision.schema_version, frame_blob_snapshot_dir: None };
        let now = self.export_bot(bot_id, revision.host, revision.prior_routines, &options)?;
        if crate::transfer::source_fingerprint_of(&now.payload) != revision.fingerprint {
            return Ok(Removal::Changed);
        }
        Ok(if self.remove_bot(bot_id).await? { Removal::Removed } else { Removal::Gone })
    }
    /// A bot that stays here is shown and shared with teammates.
    fn keep_bot(&self, bot_id: &str);
    /// `goalDirPath`: the folder of a goal, with no link on the way.
    fn goal_dir(&self, goal_id: &str) -> Result<PathBuf>;
    /// `assertNoSymlinksInData`.
    fn assert_no_symlinks(&self, path: &Path) -> Result<()>;

    fn find_job(&self, id: &str) -> Option<Value>;
    /// The latest job that failed, paused or was running.
    fn resumable_job(&self) -> Option<Value>;
    /// Keeps a job, new or changed, and saves.
    fn save_job(&self, job: &Value);
    /// What the apps see of the node host settings.
    fn node_host_view(&self) -> Value;
    fn setup_node_host(&self, name: &str);
    fn share_project(&self, project_id: &str) -> Result<()>;
    /// Gives the Link this computer's new name and turns it on, when it is set up and not locked.
    async fn finish_link(&self, _name: &str) {}

    /// Writes what is only in memory to disk.
    fn flush_save(&self);
    /// The state as portable JSON when it lives in a database; none when `workspace.json` is the state.
    fn export_state_json(&self) -> Option<String>;
    /// Makes the panel databases ready to be copied.
    fn prepare_frames_backup(&self) {}
    fn onboarded(&self) -> bool;
    fn bot_count(&self) -> usize;
    fn chat_count(&self) -> usize;
    /// How many turns run now.
    fn active_turns(&self) -> usize;
    /// Whether anybody wrote in a chat, or a bot began to work, since then.
    fn used_since(&self, _at: i64) -> bool {
        false
    }
    fn close_frames(&self) {}
    /// Replaces the state with the one in a snapshot, pauses the routines of the bots whose destination could not be
    /// told, marks the jobs of the snapshot undone and saves.
    fn restore_workspace(&self, snapshot_dir: &Path, unreachable_bots: &[String], snapshot_id: &str) -> Result<Restored>;
}

/// What a restored workspace has.
pub struct Restored {
    pub bots: usize,
    pub chats: usize,
    pub node_host: Value,
    /// The routines paused because their destination could not be told, `[{ botId, routineName }]`.
    pub paused_to_prevent_dupes: Vec<Value>,
}
