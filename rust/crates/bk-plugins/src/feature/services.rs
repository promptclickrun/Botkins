//! What this feature needs of parts of the host that no trait of `bk-core` names.
//!
//! The JavaScript host reached each of these through `ws.integrations`, `ws.mcpApps`, `ws.hillClimber`
//! and the like. Here whoever keeps them puts a trait object in `ws.services` (`ws.services.put::<dyn
//! Integrations>(…)`); this feature asks for it when a call needs it and, where there is none, answers
//! as the trait's defaults do: a call that can't do without it says that it is not supported on this host.

use std::{collections::HashSet, path::PathBuf, sync::Arc};

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json};
use bk_core::Workspace;
use bk_state::{Bot, State};
use tokio_util::sync::CancellationToken;

use crate::{
    plugins::{Callback, LinkedFolder, SignInOptions},
    skills_catalog::SkillIntegrations,
};

/// The answer of a call that needs a part that this host doesn't have.
pub fn unsupported() -> Error {
    Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")
}

/// What `addFromFolder` found: a folder of skills, which was added, or a plugin, which goes the plugins' way.
#[derive(Clone, Debug, PartialEq)]
pub enum Added {
    /// The skills were added: what the call answers.
    Skills(Value),
    /// The folder is a plugin (`error.code === "PLUGIN_FOLDER"`): its path.
    Plugin(String),
}

/// The skills half of `integrations.mjs`: the shared skills, each bot's own, the folders they come from, and the script commands.
/// Whoever ports the rest of `integrations.mjs` (the tool servers) implements it.
pub trait Integrations: SkillIntegrations {
    /// `{ directories, disabled }` for a bot, as a session's spec has them (`skillsFor`).
    fn skills_for(&self, _state: &State, _bot: &Bot, _member: bool) -> Value {
        json!({"directories": [], "disabled": []})
    }
    /// The skills, each `{ name, path, … }`, and the folders they were added from (`skills()` and `folders()`).
    fn skills(&self) -> Vec<Value> {
        Vec::new()
    }
    /// `{ folders, … }` as `folders()` gives it, which the page of skills shows after the skills.
    fn folders(&self) -> Value {
        json!({})
    }
    fn read_skill(&self, _name: &Value) -> Result<Value> {
        Err(unsupported())
    }
    fn save_skill(&self, _data: &Value) -> Result<Value> {
        Err(unsupported())
    }
    fn remove_skill(&self, _name: &Value) -> Result<Value> {
        Err(unsupported())
    }
    fn set_skill_enabled(&self, _name: &Value, _enabled: bool) -> Result<Value> {
        Err(unsupported())
    }
    fn remove_folder(&self, _id: &Value) -> Result<Value> {
        Err(unsupported())
    }
    /// Adds a folder of skills for the bots (`addFromFolder`). A plugin's folder is told apart, not added.
    fn add_from_folder(&self, _path: &str, _bots: &Value) -> Result<Added> {
        Err(unsupported())
    }
    /// The script commands, each `{ name, description, enabled, hint?, options?, unavailable? }`.
    fn script_commands(&self) -> Vec<Value> {
        Vec::new()
    }
    /// [`script_commands`](Self::script_commands) for a caller that holds the state: it is read from there, not asked for again.
    fn script_commands_in(&self, _state: &State) -> Vec<Value> {
        self.script_commands()
    }
    /// The saved script of a command: `{ name, script, … }` (`readScriptCommand`).
    fn read_script_command(&self, _name: &Value) -> Result<Value> {
        Err(unsupported())
    }
    fn save_script_command(&self, _data: &Value) -> Result<Value> {
        Err(unsupported())
    }
    /// A command that can run now: `{ name, script }`, or nothing.
    fn runnable_script(&self, _name: &str) -> Option<Value> {
        None
    }
    /// The names that scripts are saved under, including the ones that are off (`skillState.scripts`).
    fn script_names(&self) -> Vec<String> {
        Vec::new()
    }
}

/// What a script command's text is run with. The caller has chosen the program that runs it (the person's shell).
#[derive(Clone, Debug)]
pub struct ScriptOptions {
    /// Where it works.
    pub cwd: PathBuf,
    /// What it reads on standard input: the words typed after the command.
    pub input: String,
    /// Its whole environment.
    pub env: Vec<(String, String)>,
    /// Who it runs for, as the compute layer is told: `{ run, chat, bot, project, tool, interactive }`.
    pub owner: Value,
    /// Ends it, and what it started. A time-out there is none.
    pub cancel: CancellationToken,
}

/// Runs a script command (`runScript` of `routine-script.mjs`).
#[async_trait]
pub trait ScriptRunner: Send + Sync {
    /// How it ended, as the JavaScript passes it around: `{ exitCode, signal, output, timedOut, stopped, error? }`.
    async fn run(&self, ws: &Arc<Workspace>, script: &str, options: ScriptOptions) -> Value;
}

/// How the harness of a turn takes what plugins give it.
#[derive(Clone, Copy, Debug)]
pub struct Harness {
    /// Whether the harness runs plugin tools and hooks (Pi and Botkins do; the others get skills only).
    pub plugins: bool,
    /// Whether a tool's sign-in is renewed in the middle of a session.
    pub live_oauth: bool,
    /// Whether it asks the person for the settings a plugin's prompts need (the Botkins harness does).
    pub prompts: bool,
}

impl Default for Harness {
    fn default() -> Self {
        Self { plugins: true, live_oauth: true, prompts: true }
    }
}

/// The parts of `PluginHost` that the workspace can't answer itself: the tool servers, their sign-ins, and who keeps what a vault entry is about.
/// Whoever ports `integrations.mjs`, `oauth.mjs` and `mcp-apps.mjs` implements it. Every method does nothing, or refuses, by default.
#[async_trait]
pub trait Extras: Send + Sync {
    /// Whether the vault has an entry under this reference, when the vault itself can say (it need not be unlocked).
    fn vault_has(&self, _reference: &str) -> Option<bool> {
        None
    }
    /// Removes what `owner` kept in the vault, except the references in `keep`.
    fn vault_prune(&self, _owner: &str, _keep: &HashSet<String>) {}
    /// The plugin folders that were linked live: skill settings that name a plugin folder.
    fn linked_folders(&self) -> Vec<LinkedFolder> {
        Vec::new()
    }
    fn remove_folder(&self, _id: &str) {}
    /// Ends the tool connections of one plugin, or of all.
    fn release_server_sessions(&self, _plugin_id: Option<&str>) {}
    /// Takes a plugin's tools out of the tool catalog and stops its programs.
    async fn forget_plugin(&self, _id: &str) {}
    /// The token of a catalog tool (`mcpApps.token`).
    fn mcp_token(&self, _id: &str, _name: &str, _config: &Value) -> Option<Value> {
        None
    }
    /// One line for the activity of a chat (`ws.pluginNote`).
    fn plugin_note(&self, _chat_id: &str, _line: &str) {}
    fn hill_climber_enabled(&self, _bot_id: &str) -> bool {
        false
    }
    /// A tool's sign-in state: `{ signedIn, … }`.
    fn oauth_status(&self, _server: &Value) -> Value {
        json!({"signedIn": false})
    }
    fn oauth_cancel(&self, _id: &str) {}
    /// The vault entry that holds a tool's sign-in.
    fn oauth_entry(&self, _server: &Value) -> String {
        String::new()
    }
    async fn oauth_sign_out(&self, _server: &Value) -> Result<()> {
        Err(unsupported())
    }
    fn oauth_answer(&self, _id: &str, _address: &str) {}
    async fn oauth_sign_in(&self, _server: &Value, _client: Option<Value>, _options: &SignInOptions) -> Result<()> {
        Err(unsupported())
    }
    async fn oauth_token(&self, _server: &Value, _options: &Value) -> Result<Value> {
        Ok(Value::Null)
    }
    fn oauth_read(&self, _server: &Value) -> Option<Value> {
        None
    }
    /// How the harness that this turn runs on takes plugins.
    fn harness(&self, _turn: &bk_core::Turn) -> Harness {
        Harness::default()
    }
    /// Whether a child on this model choice runs on the Botkins harness, which a plugin's profile needs.
    fn runs_profiles(&self, _selection: Option<&Value>) -> bool {
        true
    }
    /// The word for how often a routine runs, for the lines that say what runs (`routineCadence`).
    fn routine_cadence(&self, _ws: &Workspace, _chat_id: &str, _entry: &Value) -> String {
        String::new()
    }
    /// Refuses a script command name that a model provider's own command already has (`assertScriptName`).
    async fn assert_script_name(&self, _ws: &Arc<Workspace>, _name: &str, _original: Option<&str>) -> Result<()> {
        Ok(())
    }
    /// Takes the folder of a call that a paired device made as one the folder browser could have shown, and gives its path.
    async fn allowed_folder(&self, path: &str) -> Result<String> {
        Ok(path.to_owned())
    }
    /// Says what a tool server's sign-in does when it opens a page: the callback that the window gives a sign-in.
    fn sign_in_callbacks(&self, _ws: &Arc<Workspace>) -> (Option<Callback>, Option<Callback>) {
        (None, None)
    }
}

/// What is there when no part gave `Extras`.
pub(crate) struct NoExtras;

impl Extras for NoExtras {}
