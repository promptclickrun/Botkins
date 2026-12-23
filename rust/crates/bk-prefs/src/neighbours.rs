//! What the settings and the bots ask of the rest of the host, where `bk-core` has no feature trait
//! for it.
//!
//! Follows the side effects of `setPreferences` in workspace.mjs and runtime.mjs, and the calls
//! `agents.mjs` and `installBot` make on the other parts of the workspace. Every method has the
//! answer of a host without that part, so a part that is not wired in leaves its effect out and
//! nothing else changes. Whoever wires the host gives a real one.

use std::{future::Future, pin::Pin, sync::Arc};

use bk_base::{Result, Value};
use bk_core::{BoxFuture, Workspace};
use bk_state::{Bot, Chat, State};

/// A step that waits.
pub type Later = Pin<Box<dyn Future<Output = ()> + Send>>;

/// A session to delete at a provider: its id, and the provider that keeps it (the default one when
/// not named).
pub type Session = (String, Option<String>);

/// The parts of the host that settings and bots reach.
pub trait Neighbours: Send + Sync {
    // ── what a preference change reaches ─────────────────────────────────────────────────────────

    /// Whether this computer can download Botkins' own engine now (`canDownloadBotkins`).
    fn can_download_botkins(&self) -> bool {
        false
    }
    /// Whether Botkins' provider already has a main engine installed (`providers.byId.get(BOTKINS)?.mainEngine`).
    fn botkins_has_main_engine(&self) -> bool {
        false
    }
    /// Begins moving the harness defaults to the newer ones (`migrateHarnessDefaults`), after the
    /// settings were saved. Its failure is not shown.
    fn migrate_harness_defaults(&self, _ws: &Arc<Workspace>) {}
    /// The Decision model of `settings` can be used for live computer use: it exists, and its
    /// endpoint is HTTPS or loopback. Says why not (`checkDecisionModel`, `decisionEndpoint`).
    fn check_decision_model(&self, _settings: &Value) -> Result<()> {
        Ok(())
    }
    /// The patch to save: while the learning policy is in force an older client's "selfImprovement" is never consent
    /// (`LearningPolicy.legacyPatch`).
    fn legacy_preferences(&self, _ws: &Arc<Workspace>, patch: &Value) -> Result<Value> {
        Ok(patch.clone())
    }
    /// AI sharing was turned off on this computer: running replies end now, and open conversations close.
    fn ai_sharing_denied(&self, _ws: &Arc<Workspace>) {}
    /// Computer use or live computer use was turned on or off: sessions under way end.
    fn computer_use_changed(&self, _ws: &Arc<Workspace>) {}
    /// Live reactions were turned on or off: the reactions that waited go on for the owner.
    fn reactions_changed(&self, _ws: &Arc<Workspace>) {}
    /// Device simulators were turned off: the ones that run close.
    fn close_simulators(&self, _ws: &Arc<Workspace>) {}
    /// Cache warming or the engine of Botkins' harness changed.
    fn warming_changed(&self, _ws: &Arc<Workspace>) {}
    /// The person's own prices (`pricing.overrides`, or nothing) were saved.
    fn prices_changed(&self, _ws: &Arc<Workspace>, _overrides: &Value) {}
    /// How many replies may be shown or kept at most changed.
    fn replies_changed(&self, _ws: &Arc<Workspace>) {}
    /// Proactive, the time zones or the quiet hours changed.
    fn proactive_changed(&self, _ws: &Arc<Workspace>) {}
    /// Creator review was turned on for tasks that exist.
    fn apply_creator_review_migration(&self, _ws: &Arc<Workspace>) {}
    /// Tool loading changed: what sessions began with is out of date. `deferred` says whether the
    /// tool loading of the effective harness is "deferred", so that apps are warmed.
    fn tool_loading_changed(&self, _ws: &Arc<Workspace>, _deferred: bool) {}
    /// What is shared of the person's continuity changed. `share` and `parts` say which of the two.
    fn continuity_changed(&self, _ws: &Arc<Workspace>, _share: bool, _parts: bool) {}
    /// Whether a handoff or checkout holds the native browser's tab, so its display or profile
    /// cannot change now.
    fn native_browser_busy(&self) -> bool {
        false
    }
    /// The native browser was turned off or its display or profile changed: it closes.
    fn close_native_browser(&self, _ws: &Arc<Workspace>) {}
    /// The native browser was turned on or off: the tools the bots have are made again.
    fn rebuild_tool_catalog(&self, _ws: &Arc<Workspace>) {}
    /// Reads again what starts with the computer, after a refusal.
    fn refresh_background(&self) {}

    // ── what a bot reaches ───────────────────────────────────────────────────────────────────────

    /// The folders and files a bot needs to exist (`integrations.initializeBots`). It also gives each bot the switches the defaults for new bots
    /// say (`skillsOff`, `mcpOff`), as the JavaScript does on the bot objects it is given.
    fn initialize_bots(&self, _ws: &Arc<Workspace>, _bots: &mut [Bot]) {}
    /// Writes the skills of the bot's bundle (`integrations.installBotSkills`).
    fn install_bot_skills(&self, _ws: &Arc<Workspace>, _bot: &Bot) -> Result<()> {
        Ok(())
    }
    /// Removes them again (`integrations.removeBotSkills`).
    fn remove_bot_skills(&self, _ws: &Arc<Workspace>, _bot: &Bot) {}
    /// Removes the bot's marketplace skills (`integrations.removeBotCatalogSkills`).
    fn remove_bot_catalog_skills(&self, _ws: &Arc<Workspace>, _bot: &Bot) {}
    /// Removes what the bot learned (`integrations.learnedSkillDirectory`).
    fn remove_learned_skills(&self, _ws: &Arc<Workspace>, _bot: &Bot) {}
    /// Copies the bot's marketplace skills to its copy; false when the source has none on disk.
    fn copy_catalog_skills(&self, _ws: &Arc<Workspace>, _from: &Bot, _to: &Bot) -> bool {
        false
    }
    /// Whether the bot has marketplace skills in its folder (`existsSync(botCatalogDirectory)`).
    fn has_catalog_skills(&self, _ws: &Arc<Workspace>, _bot: &Bot) -> bool {
        false
    }
    /// The learning policy's projection of a bot, in place before the first save.
    fn project_learning(&self, _ws: &Arc<Workspace>, _bot: &mut Bot) {}
    /// What a copy of a bot's tool policy is (`copyBotToolPolicies`).
    fn copy_tool_policies(&self, _ws: &Arc<Workspace>, _from: &str, _to: &str) {}
    /// A routine's chat made for a bundle's routine, paused unless `active`
    /// (`panels.routines.buildChat`, with `fromTemplate`). Without it a bundle's routines are
    /// refused rather than dropped.
    fn routine_chat(&self, _ws: &Arc<Workspace>, _state: &State, _data: &Value, _now: i64, _created_by: Option<&str>, _active: bool) -> Result<Chat> {
        Err(bk_base::Error::new("Routines are not available."))
    }
    /// What goes with chats that are deleted with a bot: their questions, frames, queues, plans,
    /// prompts and the like. `bot` names the bot that is deleted with them.
    fn chats_deleted(&self, _ws: &Arc<Workspace>, _chats: &[String], _bot: Option<&str>) {}
    /// Panels were deleted with their bot: whoever shows them lets go of their frames
    /// (`frames.removeOwner("panel:" + id)`).
    fn panels_deleted(&self, _ws: &Arc<Workspace>, _panels: &[String]) {}
    /// The id of the provider that keeps the sessions of a chat that names none.
    fn default_provider(&self, _ws: &Arc<Workspace>) -> String {
        crate::extra_fields::DEFAULT_HARNESS.to_owned()
    }
    /// A template was exported to a phone or another computer: the file is kept by what it holds
    /// (`artifacts.exported`), for the bot named or the first one.
    fn exported(&self, _ws: &Arc<Workspace>, _file: &Value, _bot: Option<&str>) -> Result<()> {
        Ok(())
    }
    /// A template was saved to a file the person chose: the file is noted as an export of the bot.
    fn export_saved(&self, _ws: &Arc<Workspace>, _path: &std::path::Path, _bot: Option<&str>) {}
    /// Whether a reply of the chat is compacting.
    fn is_compacting(&self, _ws: &Arc<Workspace>, _chat: &str) -> bool {
        false
    }
    /// Deletes sessions at their providers. A session that is not found is fine.
    fn delete_sessions(&self, _ws: &Arc<Workspace>, _sessions: Vec<Session>) -> Later {
        Box::pin(async {})
    }
    /// Agents the person already has with a model provider, as the providers list them.
    fn agents(&self, _ws: &Arc<Workspace>) -> BoxFuture<Vec<Value>> {
        Box::pin(async { Vec::new() })
    }
    /// The proactive agents follow the bots (`proactive.sync`).
    fn bots_changed(&self, _ws: &Arc<Workspace>) {}
    /// The catalogs of what chats may mention are made again.
    fn clear_catalogs(&self, _ws: &Arc<Workspace>) {}
    /// An archived chat came back: the inbox looks for what it held (`inbox.recover`).
    fn chat_recovered(&self, _ws: &Arc<Workspace>) {}
    /// The default profile text a new bot begins with, written to its folder; a failure is only
    /// logged.
    fn write_starter_files(&self, _ws: &Arc<Workspace>, _bot: &str) -> Result<()> {
        Ok(())
    }
}

/// The host without any of them.
#[derive(Default)]
pub struct Alone;

impl Neighbours for Alone {}
