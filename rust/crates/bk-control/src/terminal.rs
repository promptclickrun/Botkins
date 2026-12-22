//! What the control calls need from the program around them.
//!
//! The terminal host (its service, its phone link, its provider sign-ins, its updates, the paired
//! computers) is another package's. A control call that needs one of these takes it through a
//! trait here, each with a default that does nothing and says so: a host without a part answers the
//! calls that need it with the sentence JavaScript has for that.

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Result, Value, json};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::{config, logs::Log, paths::Paths};

fn unsupported<T: Send + 'static>(message: &'static str) -> BoxFuture<Result<T>> {
    Box::pin(async move { Err(Error::coded("UNSUPPORTED", message)) })
}

/// A bot as a portable agent file (`exportAgent`, `previewAgent` and `importAgent` of `bot-export.mjs`). A failure is a sentence the person reads.
pub trait AgentFiles: Send + Sync {
    /// `{ name, file, text, warnings }`. `options` is `{ memory, routines, scripts, userProfile, format? }`.
    fn export(&self, _ws: &Arc<bk_core::Workspace>, _bot: &str, _options: &Value) -> Result<Value> {
        Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
    /// What the file would make, as the command line shows it (`previewView(previewAgent(…))`).
    fn preview(&self, _ws: &Arc<bk_core::Workspace>, _text: &str, _name: Option<&Value>) -> Result<Value> {
        Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
    /// Makes the bot: `{ id, renamed, report }`. With `scripts` the person said yes to the routine scripts the file holds.
    fn import(&self, _ws: &Arc<bk_core::Workspace>, _text: &str, _name: Option<&Value>, _scripts: bool) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
}

/// A host that has no agent files.
pub struct NoAgentFiles;

impl AgentFiles for NoAgentFiles {}

/// The paired phones and the link they use (`runtime.link` of the JavaScript host).
pub trait PhoneLink: Send + Sync {
    /// `link.status()`: `{ enabled, locked?, listening, port, name, pairing, devices, peer, relay }`.
    fn status(&self) -> Value {
        json!({
            "enabled": false, "listening": false, "port": null, "name": "", "pairing": null, "devices": [], "peer": null,
            "relay": {"enabled": false, "connected": false, "url": config::DEFAULT_RELAY_URL}
        })
    }
    /// Every paired device, as the link keeps them (`link.devices()`).
    fn devices(&self) -> Vec<Value> {
        Vec::new()
    }
    /// The addresses a pairing code offers.
    fn hosts(&self) -> Vec<String> {
        Vec::new()
    }
    fn transport_stats(&self) -> Value {
        json!({})
    }
    /// Opens a pairing code, for the link's own few minutes or for this long. Nothing when the link can't.
    fn start_pairing(&self, _ms: Option<i64>) -> BoxFuture<Option<Value>> {
        Box::pin(async { None })
    }
    fn cancel_pairing(&self) {}
    /// A tool of a phone (an alarm). The sentence of a refusal reaches the person as it is.
    fn call_device_tool(&self, _tool: &str, _args: Value, _cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    fn rename_phone(&self, _id: &str, _name: &str) -> Result<()> {
        Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
    fn remove_phone(&self, _id: &str) -> Result<()> {
        Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
    /// The person behind a device. Nothing when this link doesn't keep one.
    fn set_device_person(&self, _id: &str, _person: &str) -> Option<Result<()>> {
        None
    }
    fn reset_phone_relay(&self) {}
    /// Gives this computer a new name for every device. Refuses when the link can't change it now.
    fn rename_host(&self, _name: &str) -> Result<()> {
        Err(Error::coded("UNAVAILABLE", "This host's name can't be changed right now."))
    }
    /// Gadget settings; `None` when this link has no gadgets.
    fn configure_gadget(&self, _id: &str, _settings: &Value) -> Option<Result<()>> {
        None
    }
    fn gadget_wifi(&self, _id: &str, _change: &Value) -> Result<()> {
        Err(Error::coded("UNSUPPORTED", "This version of Botkins has no gadget settings yet."))
    }
    fn restart_gadget(&self, _id: &str) {}
    /// The gadget's settings as the device list shows them.
    fn gadget_view(&self, id: &str) -> Value {
        let listed = self.devices().into_iter().find(|device| device.get("id").and_then(Value::as_str) == Some(id));
        let mut view = bk_base::Map::new();
        view.insert("id".into(), json!(id));
        if let Some(name) = listed.as_ref().and_then(|device| device.get("name")) {
            view.insert("name".into(), name.clone());
        }
        view.insert("connected".into(), json!(listed.as_ref().is_some_and(|device| device.get("connected") == Some(&json!(true)))));
        if let Some(gadget) = listed.as_ref().and_then(|device| device.get("gadget")).and_then(Value::as_object) {
            view.extend(gadget.clone());
        }
        Value::Object(view)
    }
    /// Sets a gadget up over a serial port. `None` when this host has no gadgets.
    fn add_gadget(&self, _port: &str, _name: Option<&str>, _bot: Option<&str>, _wifi: Option<&Value>) -> Option<BoxFuture<Result<Value>>> {
        None
    }
}

/// The phone link of a host that has none.
#[derive(Default)]
pub struct NoLink;
impl PhoneLink for NoLink {}

/// The sessions in which a model provider signs in, and the tokens Botkins keeps (`runtime.signIns`).
pub trait SignIns: Send + Sync {
    /// Whether Botkins keeps a token for this provider.
    fn has_token(&self, _id: &str) -> bool {
        false
    }
    /// The platform's name as Node gives it: "darwin", "linux" or "win32".
    fn platform(&self) -> String {
        match std::env::consts::OS {
            "macos" => "darwin".into(),
            "windows" => "win32".into(),
            other => other.into(),
        }
    }
    /// Whether a provider's command-line tool is installed, and what installing it would run.
    fn install_status(&self, _provider: &Value) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// Installs a provider's tool in a shell, and answers the session that shows its output.
    fn install(&self, _provider: &str) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// What an install session printed after this many lines, waiting a while for more.
    fn read(&self, _session: &str, _after: u64, _cancel: CancellationToken) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    fn input(&self, _session: &str, _line: &Value) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet.")) })
    }
    fn cancel(&self, _session: &str) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// Starts the sign-in of a tool on the web through a browser on any device: `{ session, minutes, already? }`.
    /// `done(again)` is called once, when the person has signed in.
    fn start_tool(&self, _owner: ToolOwner, _id: &str, _name: &str, _hold: bool, _done: Arc<dyn Fn(bool) + Send + Sync>) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// The second step with no terminal: the address the browser was sent back to. Waits for the end of the sign-in.
    fn answer_tool(&self, _id: &str, _address: &Value) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// Ends the open sign-in of a tool, whoever started it.
    fn cancel_tool(&self, _id: &str) -> BoxFuture<Result<Value>> {
        unsupported("That's not supported on this Botkins host yet.")
    }
    /// The tools of a plugin that sign in: `{ id, manifestName, signedIn }`.
    fn plugin_tools(&self, _plugin: &str) -> Vec<Value> {
        Vec::new()
    }
    /// Checks the copy of a plugin before one of its tools signs in (the copy must be the one that was reviewed).
    fn check_plugin_tool(&self, _id: &str) -> Result<()> {
        Ok(())
    }
}

/// Whose tool signs in: one the person added, or one that a plugin has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolOwner {
    Tools,
    Plugins,
}

/// What a host knows of script commands, that the workspace's calls do not give (`script-commands.mjs`).
pub trait Scripting: Send + Sync {
    /// Refuses a name that a bot's model provider already has as a command of its own. `original` is the name of the command being changed.
    fn assert_name(&self, _name: &str, _original: Option<&str>) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// What already invokes a script command of this name: routines, schedules and tasks, each as a line.
    fn what_runs(&self, _name: &str) -> Vec<String> {
        Vec::new()
    }
    /// The script command that a text invokes: `{ name, args }`.
    fn invocation(&self, _text: &str) -> Option<Value> {
        None
    }
    /// What a person is told of an invocation before it may be scheduled: the command, its words and its whole script.
    fn invocation_lines(&self, _invocation: &Value) -> Vec<String> {
        Vec::new()
    }
}

/// What the routines feature knows that the workspace's calls do not give: the rules of a schedule, and how a routine is shown
/// (`routines.mjs`, `cron.mjs`, `channels/types.mjs`). A host without it answers the routine calls with the sentence for a missing part.
pub trait Schedules: Send + Sync {
    /// A routine as the app shows it (`routines().view(chat, entry)`).
    fn view(&self, ws: &Arc<bk_core::Workspace>, chat: &str, entry: &Value) -> Result<Value>;
    /// The checked fields of a routine from what a caller gave (`routines().fields(input, now)`): `{ name, prompt, script?, followUp?, cadence, recurring, cron?, nextAt, timezone }`.
    fn fields(&self, input: &Value, now: i64) -> Result<Value>;
    /// The next time after `after` that a cron line runs, in a zone.
    fn next_time(&self, cron: &str, zone: &Value, after: i64) -> Result<i64>;
    /// Whether a cron line runs no more often than every `min_ms`.
    fn slow_enough(&self, cron: &str, min_ms: i64, zone: &Value) -> bool;
    /// A cadence in words (`describeCadence`).
    fn describe(&self, cadence: &Value) -> Result<String>;
    /// A cadence as the app keeps it: `{ cadence, recurring, cron?, nextAt? }` (`compileCadence`).
    fn compile(&self, cadence: &Value, zone: &Value, now: i64) -> Result<Value>;
    /// Where a result goes, checked (`deliveryField`): null when it goes nowhere special.
    fn delivery(&self, ws: &Arc<bk_core::Workspace>, wanted: &Value, owner: &str, created_by: &str) -> Result<Value>;
    /// Whether a routine notifies, as a caller gave it (`notifyField`): nothing when it was not given.
    fn notify(&self, value: &Value) -> Result<Option<bool>>;
    /// Whether a one-time routine deletes itself (`deleteAfterRunField`).
    fn delete_after_run(&self, value: &Value, cadence: &Value) -> Result<Option<bool>>;
    /// The channel destinations of a routine, checked. Each names a connection by id or label (`channels.checkNotifyTargets`).
    fn notify_channels(&self, ws: &Arc<bk_core::Workspace>, given: &Value, keep: &Value) -> Result<Value>;
    /// Channel destinations in words (`channels.describeNotifyTargets`).
    fn describe_channels(&self, ws: &Arc<bk_core::Workspace>, targets: &Value) -> Value;
    /// Whether two lists of channel destinations are the same (`sameNotifyChannels`).
    fn same_channels(&self, a: &Value, b: &Value) -> bool;
    /// One run of a routine in full (`routineRunDetail`).
    fn run_detail(&self, ws: &Arc<bk_core::Workspace>, chat: &str, run: &str) -> Option<Value>;
    /// Runs a routine now; the answer is the end of the run.
    fn run(&self, ws: &Arc<bk_core::Workspace>, chat: &str) -> BoxFuture<Result<()>>;
    /// Switches a routine on or off.
    fn set_enabled(&self, ws: &Arc<bk_core::Workspace>, chat: &str, enabled: bool) -> Result<()>;
}

/// A host with no script commands.
#[derive(Default)]
pub struct NoScripts;
impl Scripting for NoScripts {}

#[derive(Default)]
pub struct NoSignIns;
impl SignIns for NoSignIns {}

/// This host's updates (`runtime.updates`). Nothing when this copy doesn't update itself.
pub trait Updates: Send + Sync {
    fn status(&self) -> Value;
    fn check(&self) -> BoxFuture<Result<()>>;
    fn install(&self) -> BoxFuture<Result<()>>;
    /// From a preview build to the latest stable release.
    fn go_back(&self) -> BoxFuture<Result<()>>;
}

/// The computers this one is paired with (`service.remote`).
pub trait RemoteHosts: Send + Sync {
    /// Every paired computer: `{ id, name, state?, current, included, … }`.
    fn list(&self) -> Vec<Value>;
    fn is_unified(&self) -> bool {
        false
    }
    fn unified_enabled(&self) -> bool {
        false
    }
    /// The computer this one acts on, when it is not this one.
    fn in_use(&self) -> Option<Value> {
        None
    }
    fn set_unified(&self, _on: bool) {}
    fn set_host_included(&self, _id: &str, _included: bool) {}
    fn use_host(&self, _id: Option<&str>) {}
    /// Renames a computer; whether the new name reached it.
    fn rename(&self, _id: &str, _name: &str) -> BoxFuture<Result<bool>> {
        Box::pin(async { Ok(true) })
    }
    /// What a computer shows of its bots and requests.
    fn live_stats(&self, _id: &str) -> Option<Value> {
        None
    }
    /// The paired computers themselves, which the calls about their bots and chats go through. A host that
    /// wraps them gives them here; without them those calls are refused while another computer is in view.
    fn fleet(&self) -> Option<bk_fleet::RemoteHosts> {
        None
    }
}

/// The paired computers as `bk-fleet` keeps them: a host gives its `RemoteHosts` as it is.
impl RemoteHosts for bk_fleet::RemoteHosts {
    fn list(&self) -> Vec<Value> {
        bk_fleet::RemoteHosts::list(self)
    }
    fn is_unified(&self) -> bool {
        bk_fleet::RemoteHosts::is_unified(self)
    }
    fn unified_enabled(&self) -> bool {
        bk_fleet::RemoteHosts::unified_enabled(self)
    }
    fn in_use(&self) -> Option<Value> {
        bk_fleet::RemoteHosts::in_use(self).ok().flatten()
    }
    fn set_unified(&self, on: bool) {
        bk_fleet::RemoteHosts::set_unified(self, on);
    }
    fn set_host_included(&self, id: &str, included: bool) {
        // The call names a computer of the list, so there is nothing to refuse.
        let _ = bk_fleet::RemoteHosts::set_host_included(self, id, included);
    }
    fn use_host(&self, id: Option<&str>) {
        let _ = bk_fleet::RemoteHosts::use_host(self, id);
    }
    fn rename(&self, id: &str, name: &str) -> BoxFuture<Result<bool>> {
        let (fleet, id, name) = (self.clone(), id.to_owned(), json!(name));
        Box::pin(async move { Ok(bk_fleet::RemoteHosts::rename(&fleet, &id, &name).await?.get("synced") == Some(&json!(true))) })
    }
    fn live_stats(&self, id: &str) -> Option<Value> {
        let followed = self.followed(id)?;
        if followed.state != "online" && followed.bots.is_none() {
            return None;
        }
        Some(json!({"bots": followed.bots.unwrap_or(0), "requests": followed.requests}))
    }
    fn fleet(&self) -> Option<bk_fleet::RemoteHosts> {
        Some(self.clone())
    }
}

/// The hosted profile (`service.profile`): the account this computer is bound to.
pub trait Profile: Send + Sync {
    /// A call of the profile by its control name (`status`, `start`, `finish`, …).
    fn call(&self, name: &str, args: &[Value]) -> BoxFuture<Result<Value>>;
    fn token_set(&self) -> bool {
        false
    }
}

/// The Task Board itself, for what a bot or an outside agent does on it (`workspace.tasks.review` and `.interject`,
/// `workspace.pipelines.decide`). A person's review, update and gate go through the app's own calls and don't need it.
/// [`crate::Board`] is the Rust host's.
pub trait TaskBoard: Send + Sync {
    /// The name of an outside agent of the Inbox, when there is such an agent.
    fn external_name(&self, id: &str) -> Option<String>;
    /// An outside agent as the board takes it, `{ kind: "external", id }`; refused when there is none.
    fn external_actor(&self, id: &str) -> Result<Value>;
    /// A reviewer's decision on a task in Review.
    fn review_as(&self, id: &str, decision: &str, actor: Value, note: &str) -> BoxFuture<Result<()>>;
    /// An update or a correction for a task: `{ update, delivery, deliveryNote? }`.
    fn interject_as(&self, id: &str, text: &str, actor: Value, kind: &str) -> BoxFuture<Result<Value>>;
    /// A decision on a task's open gate.
    fn decide_as(&self, id: &str, decision: &str, actor: Value, note: &str) -> BoxFuture<Result<()>>;
}

/// The host's own parts. Every method has a default that does nothing, so a host gives what it has.
pub trait Terminal: Send + Sync + 'static {
    /// The app's version.
    fn version(&self) -> String;
    /// When the host started, in milliseconds.
    fn started(&self) -> i64;
    /// Where things are kept, when this host keeps them in the terminal's way.
    fn paths(&self) -> Option<Paths> {
        None
    }
    /// The folder `agent-identity.json` lives in.
    fn data_dir(&self) -> Option<PathBuf> {
        self.paths().map(|paths| paths.data_dir)
    }
    /// True for the desktop app's own socket: it has no config file.
    fn in_app(&self) -> bool {
        false
    }
    fn log(&self) -> Arc<Log>;
    fn config(&self) -> Result<Value> {
        Ok(config::defaults())
    }
    /// Saves a whole config and makes the running host agree with it.
    fn set_config(&self, _config: Value) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// What wraps the secrets at rest: `{ source, where }`.
    fn keys(&self) -> Option<Value> {
        None
    }
    /// Stops the host for good.
    fn stop(&self, _reason: &str) {}
    /// Says that something the command line or a dashboard shows changed outside the workspace.
    fn changed(&self) {}
    /// This computer's display name, when it has one.
    fn host_name(&self) -> Option<String> {
        self.link().status().get("name").and_then(Value::as_str).filter(|name| !name.is_empty()).map(str::to_owned)
    }
    fn link(&self) -> Arc<dyn PhoneLink> {
        Arc::new(NoLink)
    }
    fn signins(&self) -> Arc<dyn SignIns> {
        Arc::new(NoSignIns)
    }
    /// The tools in a file of MCP servers, as the app reads it before anything is saved: `{ name, type?, command?, args?, cwd?, url?, env, headers }`.
    fn parse_tools(&self, _json: &str) -> Result<Vec<Value>> {
        Err(Error::coded("UNSUPPORTED", "That's not supported on this Botkins host yet."))
    }
    /// The routines feature's rules, when this host has it.
    fn schedules(&self) -> Option<Arc<dyn Schedules>> {
        None
    }
    fn scripts(&self) -> Arc<dyn Scripting> {
        Arc::new(NoScripts)
    }
    /// A bot as a portable agent file, out and in (`bot-export.mjs`).
    fn agent_files(&self) -> Arc<dyn AgentFiles> {
        Arc::new(NoAgentFiles)
    }
    fn updates(&self) -> Option<Arc<dyn Updates>> {
        None
    }
    fn remote(&self) -> Option<Arc<dyn RemoteHosts>> {
        None
    }
    /// The Task Board, when this host has it. Without it only people review, update and decide gates from the command line.
    fn task_board(&self) -> Option<Arc<dyn TaskBoard>> {
        None
    }
    fn profile(&self) -> Option<Arc<dyn Profile>> {
        None
    }
    /// What a bot's shell finds, asked of this process (`checkReach`).
    fn reach(&self) -> BoxFuture<Value> {
        Box::pin(async { Value::Null })
    }
    /// The script of a script command, for a person to read before it is scheduled.
    fn script_text(&self, _name: &str) -> Option<String> {
        None
    }
    /// The vault of saved credentials as `status` shows it: `{ locked, reason?, entries }`.
    fn vault(&self) -> Value {
        json!({"locked": false, "entries": 0})
    }
    /// The node host (`workspace.nodeHost.view()`).
    fn node_host(&self) -> Value {
        Value::Null
    }
    /// The ids of the projects this computer shares as a node host, also those that are gone.
    fn shared_projects(&self) -> Vec<String> {
        Vec::new()
    }
    /// A hook as it is saved, from what a person gave and the hook it starts from (`normalizeHook` of
    /// the hooks feature). A host that has that feature gives its own rules; this only lays one over the other.
    fn normalize_hook(&self, input: &Value, before: &bk_base::Map) -> Result<bk_base::Map> {
        let mut given = before.clone();
        if let Some(fields) = input.as_object() {
            given.extend(fields.clone());
        }
        Ok(given)
    }
    /// A chat's compaction as `chat.read` shows it: `{ status, startedAt, finishedAt?, error? }`.
    fn compaction(&self, _chat: &str) -> Option<Value> {
        None
    }
    /// What `doctor` and `status` add: the host's health, and the folders it couldn't write to lately.
    fn health(&self) -> Option<Value> {
        None
    }
    fn disk_problems(&self) -> Option<Value> {
        None
    }
}

/// A host with nothing but a log and a version: a stand-in for tests, and the base of a host that
/// adds only what it has.
pub struct Basic {
    version: String,
    started: i64,
    log: Arc<Log>,
    paths: Option<Paths>,
    config: parking_lot::Mutex<Value>,
    schedules: Option<Arc<dyn Schedules>>,
    scripts: Option<Arc<dyn Scripting>>,
    signins: Option<Arc<dyn SignIns>>,
    board: Option<Arc<dyn TaskBoard>>,
    remote: Option<Arc<dyn RemoteHosts>>,
}

impl Basic {
    pub fn new(version: impl Into<String>, log: Arc<Log>, paths: Option<Paths>) -> Self {
        Self {
            version: version.into(),
            started: bk_base::now_ms(),
            log,
            paths,
            config: parking_lot::Mutex::new(config::defaults()),
            schedules: None,
            scripts: None,
            signins: None,
            board: None,
            remote: None,
        }
    }

    /// Adds the routines feature's rules.
    pub fn with_schedules(mut self, schedules: Arc<dyn Schedules>) -> Self {
        self.schedules = Some(schedules);
        self
    }

    /// Adds what the host knows of script commands.
    pub fn with_scripts(mut self, scripts: Arc<dyn Scripting>) -> Self {
        self.scripts = Some(scripts);
        self
    }

    /// Adds the sessions in which a provider or a tool signs in.
    pub fn with_signins(mut self, signins: Arc<dyn SignIns>) -> Self {
        self.signins = Some(signins);
        self
    }

    /// Adds the Task Board.
    pub fn with_task_board(mut self, board: Arc<dyn TaskBoard>) -> Self {
        self.board = Some(board);
        self
    }

    /// Adds the paired computers.
    pub fn with_remote(mut self, remote: Arc<dyn RemoteHosts>) -> Self {
        self.remote = Some(remote);
        self
    }
}

impl Terminal for Basic {
    fn version(&self) -> String {
        self.version.clone()
    }
    fn started(&self) -> i64 {
        self.started
    }
    fn paths(&self) -> Option<Paths> {
        self.paths.clone()
    }
    fn task_board(&self) -> Option<Arc<dyn TaskBoard>> {
        self.board.clone()
    }
    fn remote(&self) -> Option<Arc<dyn RemoteHosts>> {
        self.remote.clone()
    }
    fn log(&self) -> Arc<Log> {
        self.log.clone()
    }
    fn config(&self) -> Result<Value> {
        Ok(self.config.lock().clone())
    }
    fn set_config(&self, next: Value) -> BoxFuture<Result<()>> {
        *self.config.lock() = next;
        Box::pin(async { Ok(()) })
    }
    fn schedules(&self) -> Option<Arc<dyn Schedules>> {
        self.schedules.clone()
    }
    fn scripts(&self) -> Arc<dyn Scripting> {
        self.scripts.clone().unwrap_or_else(|| Arc::new(NoScripts))
    }
    fn signins(&self) -> Arc<dyn SignIns> {
        self.signins.clone().unwrap_or_else(|| Arc::new(NoSignIns))
    }
}
