//! Where a call of the window's page goes. It follows the body of `ipcMain.handle` in
//! `desktop/desktop/main.mjs`, and `remote-window.mjs`, which answers the calls that this computer
//! answers itself while another one is in use.
//!
//! A call goes to the computer it was meant for, or to none. What the person chose when the call was
//! made (the guards the page puts last in the arguments) is checked against what is chosen now, and
//! taken off before the call goes on; a window that switches while a call waits never sends it to
//! the other computer.

use std::{collections::HashMap, sync::Arc};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{
    Host,
    ai_sharing::{self, AI_OFF_ERROR, carries_to_ai},
};
use bk_fleet::{
    HERE, LOCAL_HOST_ID, Route, RouteOptions, SYNCED_SETTINGS, check_learning_target, check_settings_target,
    host_call::Answer,
    parse_merged_builtin_space_id,
    remote_dialogs::{Bound, DialogOptions, RemoteDialogs},
    remote_live::{Listener, LiveBound, LiveOptions, RemoteLive, Unsub},
    rescope_result, route_unified_call, split_preferences,
};
use bk_methods::methods::{SHOP_WALLET_METHODS, WALLET_PROFILE_METHODS};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

use crate::{
    fleet::{HostDialogs, HostPrinter},
    seams::{Fleet, Local},
};

/// What a dictation says when the window moved to another computer while it was recorded.
pub const DICTATION_SWITCHED: &str = "You switched computers, so the recording wasn't sent. Try again.";
/// What a skill file's upload says when it was picked for another computer than the one shown.
pub const PICKED_ELSEWHERE: &str = "You switched computers, so nothing was sent. Choose the file again.";
pub(crate) const LOCAL_LIVE: &str = "local";

/// The calls the dictation window may make.
pub const DICTATION_CALLS: [&str; 8] =
    ["snapshot", "voiceSettings", "beginDictation", "endDictation", "transcribe", "holdDictateComplete", "holdDictatePhase", "holdDictateStatus"];

pub(crate) fn arg(args: &[Value], at: usize) -> Value {
    args.get(at).cloned().unwrap_or(Value::Null)
}

pub(crate) fn is_true(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// A computer nobody is using, as live voice asks for one.
struct Nobody;

#[async_trait]
impl Bound for Nobody {
    fn host_id(&self) -> String {
        String::new()
    }
    fn still(&self) -> bool {
        false
    }
    async fn call(&self, _name: &str, _args: Vec<Value>) -> Result<Value> {
        Err(Error::new("No other computer is in use."))
    }
}

impl LiveBound for Nobody {
    fn name(&self) -> String {
        String::new()
    }
    fn capabilities(&self) -> Vec<String> {
        Vec::new()
    }
    fn member_id(&self) -> Option<String> {
        None
    }
    fn chat(&self, _chat_id: &str) -> Option<Value> {
        None
    }
    fn follow(&self, _chat_id: &str) {}
    fn on_change(&self, _listener: Listener) -> Unsub {
        Box::new(|| {})
    }
    fn live_provider(&self, _bot_id: &str) -> Option<String> {
        None
    }
    fn ai_off(&self) -> bool {
        false
    }
}

/// A recording that was bound to a computer when it began.
pub(crate) struct Dictation {
    pub(crate) host: String,
    pub(crate) bound: Option<Arc<dyn LiveBound>>,
    pub(crate) destination: Value,
    pub(crate) stop: Option<Unsub>,
}

/// A live voice preview, prepared in the window. It is shared by reference: a later message finds it by its id.
pub(crate) struct PreviewSession {
    /// The other computer it runs on, or none when it runs on this one.
    pub(crate) remote: Option<Arc<dyn LiveBound>>,
    /// The bot it is for, as the computer knows it.
    pub(crate) bot_id: Value,
    id: Mutex<Option<String>>,
}

impl PreviewSession {
    pub(crate) fn new(remote: Option<Arc<dyn LiveBound>>, bot_id: Value) -> Self {
        Self { remote, bot_id, id: Mutex::new(None) }
    }

    pub(crate) fn id(&self) -> Option<String> {
        self.id.lock().clone()
    }

    pub(crate) fn set_id(&self, id: Option<String>) {
        *self.id.lock() = id;
    }
}

#[derive(Default)]
pub(crate) struct Window {
    pub(crate) settings_host: String,
    pub(crate) viewing: Option<String>,
    /// The computer each pending call was begun on: "local" for this one, else its id.
    pub(crate) begun_on: HashMap<String, String>,
    pub(crate) dictations: HashMap<String, Dictation>,
    pub(crate) preview: Option<Arc<PreviewSession>>,
}

/// Routes the calls of the window's page.
pub struct Router {
    pub(crate) fleet: Arc<dyn Fleet>,
    pub(crate) local: Arc<dyn Local>,
    pub(crate) window: Arc<Mutex<WindowSlot>>,
    pub(crate) live: RemoteLive,
    pub(crate) dialogs: RemoteDialogs,
    unified_dialogs: Mutex<HashMap<String, Arc<RemoteDialogs>>>,
    host: Arc<dyn Host>,
}

/// What the window itself keeps: the computer that Settings applies to, the chat it shows.
pub struct WindowSlot(pub(crate) Window);

impl Default for WindowSlot {
    fn default() -> Self {
        Self(Window { settings_host: LOCAL_HOST_ID.to_owned(), ..Window::default() })
    }
}

impl Router {
    pub fn new(fleet: Arc<dyn Fleet>, local: Arc<dyn Local>, host: Arc<dyn Host>) -> Result<Arc<Self>> {
        let bind_live = {
            let fleet = fleet.clone();
            Arc::new(move || fleet.bind().unwrap_or_else(|_| Arc::new(Nobody) as Arc<dyn LiveBound>))
        };
        let ended: bk_fleet::remote_live::Ended = {
            let local = local.clone();
            Arc::new(move |session, reason| {
                local.peer_to_peer(false);
                local.tell("live-voice", json!({ "sessionId": session, "type": "ended", "reason": reason }));
            })
        };
        // Words for the voice of a call to say when nobody speaks: the page holds its connection.
        let say: bk_fleet::remote_live::Say = {
            let local = local.clone();
            Arc::new(move |session, text, run_id| {
                let mut said = json!({ "sessionId": session, "type": "say", "text": text });
                if let Some(run) = run_id {
                    said.put("runId", run);
                }
                local.tell("live-voice", said);
                true
            })
        };
        let mut live = LiveOptions::new(bind_live, Arc::new(bk_fleet::live_endpoints::HttpOffers::new()?));
        live.ended = ended;
        live.say = say;
        let dialogs = dialog_options(&fleet, &host, None);
        Ok(Arc::new(Self {
            fleet,
            local,
            window: Arc::new(Mutex::new(WindowSlot::default())),
            live: RemoteLive::new(live),
            dialogs: RemoteDialogs::new(dialogs),
            unified_dialogs: Mutex::default(),
            host,
        }))
    }

    /// The computer that Settings and host-scoped actions apply to in the unified view.
    pub fn settings_host(&self) -> String {
        self.window.lock().0.settings_host.clone()
    }

    pub fn set_settings_host(&self, id: &str) {
        self.window.lock().0.settings_host = id.to_owned();
    }

    /// The chat the page says it shows.
    pub fn viewing(&self) -> Option<String> {
        self.window.lock().0.viewing.clone()
    }

    pub fn set_viewing(&self, chat: Option<String>) {
        self.window.lock().0.viewing = chat;
    }

    pub(crate) fn unified_dialogs(&self, host: &str) -> Arc<RemoteDialogs> {
        let mut held = self.unified_dialogs.lock();
        held.entry(host.to_owned()).or_insert_with(|| Arc::new(RemoteDialogs::new(dialog_options(&self.fleet, &self.host, Some(host.to_owned()))))).clone()
    }

    /// A call on this computer, as the person at the window.
    pub(crate) async fn run_local(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
        self.local.call(name, args).await
    }

    pub(crate) async fn local_value(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        Ok(self.run_local(name, args).await?.into_json())
    }

    pub(crate) fn same_view(&self, selection: &Value) -> bool {
        selection.as_u64().is_some_and(|selection| selection == self.fleet.selection())
    }

    /// One call of the window's page. `from` is the window it came from (`main`, `quick` or
    /// `dictation`): the shell has checked that the page is its own.
    pub async fn call(&self, from: &str, name: &str, args: Vec<Value>, cancel: &CancellationToken) -> Result<Answer> {
        // In this order: a call that was given up before it began is not made.
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(Error::new("The call was cancelled.")),
            answer = self.route(from, name, args) => answer,
        }
    }

    async fn route(&self, from: &str, name: &str, mut args: Vec<Value>) -> Result<Answer> {
        let allowed = match from {
            "main" | "quick" => true,
            "dictation" => DICTATION_CALLS.contains(&name),
            _ => false,
        };
        if !allowed {
            return Err(Error::new("Unknown window"));
        }
        if from != "main" && matches!(name, "localDevice" | "link.team.setDeviceEnrollment") {
            return Err(Error::new("Open Settings in the main window."));
        }
        if from != "main" && (WALLET_PROFILE_METHODS.contains(&name) || SHOP_WALLET_METHODS.contains(&name)) {
            return Err(Error::new("Open Wallet in the main window."));
        }
        // Nothing a person writes, says or shares here leaves for an AI provider, on this computer or
        // another, before they allowed it in this window.
        if carries_to_ai(name, &args) && self.local.settings().text(ai_sharing::SETTING) != Some("allow") {
            return Err(Error::new(AI_OFF_ERROR));
        }
        let settings_host = self.settings_host();
        // While another computer is in use, calls about this window itself stay here; a call that this
        // computer answers for the person (a dialog, a live voice, a picked file) is answered here too.
        if let Some(answer) = self.here(name, &args, &settings_host).await? {
            return Ok(answer);
        }
        let using = self.fleet.in_use();
        let using_id = using.as_ref().and_then(|using| using.text("id")).map(str::to_owned);
        let unified = self.fleet.is_unified();
        if name == "link.team.setDeviceEnrollment" {
            let target = using_id.as_deref().unwrap_or(if unified { &settings_host } else { LOCAL_HOST_ID });
            let server = if target == LOCAL_HOST_ID { self.local.server_id() } else { Some(target.to_owned()) };
            if server.is_none() || arg(&args, 2).as_str() != server.as_deref() {
                return Err(Error::new("The selected computer changed. Choose the member again."));
            }
            if using_id.is_some() {
                let bound = self.fleet.bind()?;
                if bound.host_id() != target {
                    return Err(Error::new("The selected computer changed. Choose the member again."));
                }
                return Ok(Answer::Value(bound.call(name, args).await?));
            }
        }
        if name == "providerCliSetup" || name == "installProvider" {
            let expected = arg(&args, if name == "providerCliSetup" { 2 } else { 1 });
            let target = using_id.clone().unwrap_or_else(|| if unified { settings_host.clone() } else { LOCAL_HOST_ID.to_owned() });
            if expected.as_str() != Some(target.as_str()) {
                return Err(Error::new("The selected computer changed. Reopen this setting and try again."));
            }
            args.pop();
            if using_id.is_some() {
                return Ok(Answer::Value(self.fleet.bind()?.call(name, args).await?));
            }
            if target != LOCAL_HOST_ID {
                return Ok(Answer::Value(self.fleet.bind_host(&target)?.call(name, args).await?));
            }
            return self.run_local(name, args).await;
        }
        if name == "chat.a2uiAction" && args.get(1).is_some_and(|action| action.text("name") == Some("payment_wallet")) {
            let target = if args.len() == 3 { args.pop().unwrap_or(Value::Null) } else { Value::Bool(false) };
            // The computer and the view the order was reviewed in, said in full (main.mjs compares each with `!==`).
            let same_host = match (target.get("hostId"), &using_id) {
                (Some(Value::String(held)), Some(id)) => held == id,
                (Some(Value::Null), None) => true,
                _ => false,
            };
            if !same_host || target.get("unified").and_then(Value::as_bool) != Some(unified) {
                return Err(Error::new("The computer changed. Review this order again."));
            }
            if using_id.is_some() {
                return Ok(Answer::Value(self.fleet.bind()?.call(name, args).await?));
            }
        }
        // A stale Studio dialog must never send the draft to a newly selected host. Only the local
        // window supplies the guard: it is taken off before the call is routed.
        if (name == "market.recipeDraftPreview" && args.len() == 2) || (name == "market.recipeDraftInstall" && args.len() == 3) {
            let expected = args.pop().unwrap_or(Value::Null);
            let target = using_id.clone().unwrap_or_else(|| if unified { settings_host.clone() } else { LOCAL_HOST_ID.to_owned() });
            if expected.as_str() != Some(target.as_str()) {
                return Err(Error::new("The selected computer changed. Reopen the recipe to review it there."));
            }
        }
        if name == "setLearningPolicy" {
            let target = using_id.clone().unwrap_or_else(|| if unified { settings_host.clone() } else { LOCAL_HOST_ID.to_owned() });
            check_learning_target(&mut args, target, using_id.is_none() && unified)?;
        }
        if ((name == "setPreferences" || name == "workspacePrune") && args.len() == 2) || (name == "clearCache" && args.len() == 1) {
            let guard = args.pop().unwrap_or(Value::Null);
            if is_true(&guard) {
                let target = using_id.clone().unwrap_or_else(|| if unified { settings_host.clone() } else { LOCAL_HOST_ID.to_owned() });
                let local = self.local.settings();
                let own = target == LOCAL_HOST_ID || guard.text("area").is_some_and(|area| SYNCED_SETTINGS.contains(&area));
                let shown = if using.is_some() {
                    self.fleet.using_settings(&local)
                } else if own {
                    local
                } else {
                    self.fleet.host_settings(&target).unwrap_or(Value::Null)
                };
                let member = using.as_ref().is_some_and(|using| using.yes("member"))
                    || self.fleet.hosts().iter().any(|host| host.text("id") == Some(target.as_str()) && host.yes("member"));
                check_settings_target(&guard, &target, &shown, member)?;
            }
        }
        if using.is_some() && !HERE.contains(&name) {
            if name != "setPreferences" {
                return self.fleet.call(name, args).await;
            }
            let bound = self.fleet.bind()?;
            let (own, theirs) = split_preferences(&arg(&args, 0));
            if let Some(own) = own {
                self.run_local(name, vec![Value::Object(own)]).await?;
            }
            return Ok(Answer::Value(sync_remote_preferences(&*bound, theirs).await?));
        }
        if unified && !HERE.contains(&name) {
            return self.unified(name, args, &settings_host).await;
        }
        self.run_local(name, args).await
    }

    /// The call in the unified view: to the computer that owns what it names, ids unscoped and the
    /// answer scoped again.
    async fn unified(&self, name: &str, args: Vec<Value>, settings_host: &str) -> Result<Answer> {
        // Usage exports: the save dialog stays here, the export comes from the computer Settings applies to.
        if (name == "exportUsage" || name == "saveUsageExport") && settings_host != LOCAL_HOST_ID {
            let answer = self.unified_dialogs(settings_host).call(name, Some(args)).await?;
            return Ok(Answer::Value(answer));
        }
        if name == "setPreferences" {
            return self.unified_preferences(args, settings_host).await;
        }
        let merged = |id: &Value| id.as_str().is_some_and(|id| parse_merged_builtin_space_id(id).is_some());
        let first = arg(&args, 0);
        let second = arg(&args, 1);
        let is_merged_call = name == "link.spaces.arrange"
            || (name == "link.spaces.here" && (first.is_null() || merged(&first)))
            || ((name == "spaces.read" || name == "link.spaces.seen" || name == "link.spaces.notify") && merged(&first))
            || ((name == "spaces.newPanel" || name == "spaces.ask") && first.is_object() && merged(first.at("spaceId")))
            || (name == "spaces.movePanel" && second.is_object() && merged(second.at("spaceId")));
        if is_merged_call {
            return self.merged_space_call(name, args, settings_host).await;
        }
        let available = self.fleet.online_hosts();
        let route = route_unified_call(name, &args, &RouteOptions { settings_host, available_host_ids: Some(&available) })?;
        match route {
            Route::Unavailable { error, .. } => Err(Error::new(if error.is_empty() { "Computer is not connected.".to_owned() } else { error })),
            Route::Remote { host_id, name: routed, args } => {
                let answer = self.fleet.call_host(&host_id, &routed, args).await?;
                Ok(Answer::Value(rescope_result(name, &host_id, &answer.into_json())))
            }
            Route::Fanout { calls } => {
                let mut first = None;
                let work = calls.into_iter().map(|call| async move {
                    if call.host_id == LOCAL_HOST_ID {
                        return self.run_local(&call.name, call.args).await;
                    }
                    let answer = self.fleet.call_host(&call.host_id, &call.name, call.args).await?;
                    Ok(Answer::Value(rescope_result(&call.name, &call.host_id, &answer.into_json())))
                });
                for answer in futures_util::future::join_all(work).await {
                    let answer = answer?;
                    first.get_or_insert(answer);
                }
                Ok(first.unwrap_or(Answer::Value(Value::Null)))
            }
            Route::Local { args } => self.run_local(name, args).await,
        }
    }

    /// Settings in the unified view: this computer's own, the synced ones everywhere.
    async fn unified_preferences(&self, args: Vec<Value>, target: &str) -> Result<Answer> {
        let patch = if arg(&args, 0).is_object() { arg(&args, 0) } else { json!({}) };
        let synced: Map = patch
            .as_object()
            .map(|patch| patch.iter().filter(|(key, _)| SYNCED_SETTINGS.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect())
            .unwrap_or_default();
        let others = |except: Option<&str>| -> Vec<String> { self.fleet.online_hosts().into_iter().filter(|id| Some(id.as_str()) != except).collect() };
        let sync_to = |hosts: Vec<String>| {
            let synced = synced.clone();
            async move {
                if synced.is_empty() {
                    return;
                }
                let work = hosts.into_iter().map(|host| {
                    let synced = synced.clone();
                    async move {
                        let _ = self.fleet.call_host(&host, "setPreferences", vec![Value::Object(synced)]).await;
                    }
                });
                futures_util::future::join_all(work).await;
            }
        };
        if target == LOCAL_HOST_ID {
            let answer = self.run_local("setPreferences", args).await?;
            sync_to(others(None)).await;
            return Ok(answer);
        }
        let (own, theirs) = split_preferences(&patch);
        let bound = theirs.is_some().then(|| self.fleet.bind_host(target)).transpose()?;
        if let Some(own) = own {
            self.run_local("setPreferences", vec![Value::Object(own)]).await?;
        }
        if target != self.settings_host() {
            return Err(Error::new("The selected computer changed. Reopen this setting and try again."));
        }
        let answer = match &bound {
            Some(bound) => sync_remote_preferences(&**bound, theirs).await?,
            None => Value::Null,
        };
        sync_to(others(Some(target))).await;
        Ok(Answer::Value(answer))
    }
}

/// The local copy of a display-only patch is already saved, including on older or read-only hosts.
async fn sync_remote_preferences(bound: &dyn Bound, patch: Option<Map>) -> Result<Value> {
    let Some(patch) = patch else { return Ok(Value::Null) };
    let keys: Vec<String> = patch.keys().cloned().collect();
    match bound.call("setPreferences", vec![Value::Object(patch)]).await {
        Ok(answer) => Ok(answer),
        Err(error) => {
            if keys.iter().any(|key| !SYNCED_SETTINGS.contains(&key.as_str())) {
                return Err(error);
            }
            tracing::warn!("Display preferences were saved here but could not sync to the other computer.");
            Ok(Value::Null)
        }
    }
}

fn dialog_options(fleet: &Arc<dyn Fleet>, host: &Arc<dyn Host>, unified: Option<String>) -> DialogOptions {
    let fleet = fleet.clone();
    let bind: Arc<dyn Fn() -> Arc<dyn Bound> + Send + Sync> = Arc::new(move || {
        let bound = match &unified {
            Some(id) => fleet.bind_host(id),
            None => fleet.bind(),
        };
        match bound {
            Ok(bound) => Arc::new(Held(bound)) as Arc<dyn Bound>,
            Err(_) => Arc::new(Nobody) as Arc<dyn Bound>,
        }
    });
    let documents = host.clone();
    DialogOptions {
        bind,
        dialogs: Arc::new(HostDialogs(host.clone())),
        documents: Arc::new(move || documents.documents()),
        pdf: Some(Arc::new(HostPrinter(host.clone()))),
        skill: Arc::new(|path| {
            let picked = bk_plugins::skill_import::picked_skill(path)?;
            Ok(json!({ "filename": picked.filename, "data": picked.data }))
        }),
    }
}

/// A held computer as the dialogs take it.
struct Held(Arc<dyn LiveBound>);

#[async_trait]
impl Bound for Held {
    fn host_id(&self) -> String {
        self.0.host_id()
    }
    fn still(&self) -> bool {
        self.0.still()
    }
    async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        self.0.call(name, args).await
    }
}

#[cfg(test)]
mod tests {
    //! Which computer a call reaches, and that a call the person did not mean to make reaches none.

    use std::sync::Arc;

    use async_trait::async_trait;
    use bk_base::{Result, Value, json};
    use bk_fleet::{host_call::Answer, remote_live::LiveBound};
    use parking_lot::Mutex;
    use tokio_util::sync::CancellationToken;

    use super::{DICTATION_CALLS, Router};
    use crate::seams::{Fleet, Local};

    #[derive(Default)]
    struct World {
        using: Mutex<Option<Value>>,
        online: Vec<String>,
        unified: bool,
        log: Mutex<Vec<Value>>,
        /// This window's settings, when they aren't those of a person who allowed AI sharing.
        settings: Mutex<Option<Value>>,
    }

    struct Fake(Arc<World>);

    #[async_trait]
    impl Fleet for Fake {
        fn in_use(&self) -> Option<Value> {
            self.0.using.lock().clone()
        }
        fn is_unified(&self) -> bool {
            self.0.unified
        }
        fn selection(&self) -> u64 {
            0
        }
        fn included_hosts(&self) -> Vec<String> {
            Vec::new()
        }
        fn online_hosts(&self) -> Vec<String> {
            self.0.online.clone()
        }
        fn hosts(&self) -> Vec<Value> {
            Vec::new()
        }
        fn host_settings(&self, _id: &str) -> Option<Value> {
            None
        }
        fn using_settings(&self, own: &Value) -> Value {
            own.clone()
        }
        async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["using", name, args]));
            Ok(Answer::Value(Value::Null))
        }
        async fn call_host(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["host", host, name, args]));
            Ok(Answer::Value(Value::Null))
        }
        fn bind(&self) -> Result<Arc<dyn LiveBound>> {
            Err(bk_base::Error::new("No computer in use."))
        }
        fn bind_host(&self, _host: &str) -> Result<Arc<dyn LiveBound>> {
            Err(bk_base::Error::new("No computer in use."))
        }
        fn snapshot(&self, own: &Value) -> Value {
            own.clone()
        }
        fn unified_entries(&self, _own: &Value) -> Vec<(Value, Value)> {
            Vec::new()
        }
        fn unified_status(&self) -> Vec<Value> {
            Vec::new()
        }
        fn unified_enabled(&self) -> bool {
            false
        }
    }

    #[async_trait]
    impl Local for Fake {
        async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["local", name, args]));
            Ok(Answer::Value(Value::Null))
        }
        fn spaces(&self) -> Value {
            json!([])
        }
        fn settings(&self) -> Value {
            self.0.settings.lock().clone().unwrap_or_else(|| json!({"aiSharing": "allow"}))
        }
        fn server_id(&self) -> Option<String> {
            None
        }
        fn peer_to_peer(&self, _on: bool) {}
        fn tell(&self, _channel: &str, _value: Value) {}
    }

    struct Quiet;

    impl bk_core::Host for Quiet {
        fn documents(&self) -> std::path::PathBuf {
            "/docs".into()
        }
    }

    fn router(world: &Arc<World>) -> Arc<Router> {
        let fake = Arc::new(Fake(world.clone()));
        Router::new(fake.clone(), fake, Arc::new(Quiet)).expect("a router")
    }

    async fn call(router: &Router, from: &str, name: &str, args: Vec<Value>) -> Result<Answer> {
        router.call(from, name, args, &CancellationToken::new()).await
    }

    #[tokio::test]
    async fn nothing_leaves_this_window_for_ai_before_its_person_allowed_it_whichever_computer_it_shows() {
        for using in [None, Some(json!({"id": "studio", "name": "Studio", "state": "online"}))] {
            for settings in [json!({}), json!({"aiSharing": null}), json!({"aiSharing": "deny"})] {
                let world = Arc::new(World { using: Mutex::new(using.clone()), settings: Mutex::new(Some(settings)), ..World::default() });
                let router = router(&world);
                for from in ["main", "quick"] {
                    for (name, args) in [("send", vec![json!("chat"), json!("Hello.")]), ("transcribe", vec![json!("AAAA")]), ("runRoutine", vec![json!("r")])]
                    {
                        assert_eq!(call(&router, from, name, args).await.map(drop).expect_err("held").message(), bk_core::ai_sharing::AI_OFF_ERROR, "{name}");
                    }
                }
                assert!(world.log.lock().is_empty(), "no computer heard of it");
                // Reading, stopping and a plain yes or no are never held.
                for (name, args) in [("stop", vec![json!("chat")]), ("respond", vec![json!("card"), json!({"action": "approve"})])] {
                    call(&router, "main", name, args).await.expect("not held");
                }
                assert_eq!(world.log.lock().len(), 2);
            }
        }
    }

    #[tokio::test]
    async fn a_window_that_is_not_the_main_one_makes_only_the_calls_it_may() {
        let world = Arc::new(World::default());
        let router = router(&world);
        assert_eq!(call(&router, "other", "snapshot", vec![]).await.unwrap_err().to_string(), "Unknown window");
        for name in ["deleteChat", "setPreferences", "send"] {
            assert!(!DICTATION_CALLS.contains(&name));
            assert_eq!(call(&router, "dictation", name, vec![]).await.unwrap_err().to_string(), "Unknown window", "{name}");
        }
        assert!(world.log.lock().is_empty(), "nothing was sent: {:?}", world.log.lock());
        call(&router, "dictation", "voiceSettings", vec![]).await.expect("a call it may make");
        assert_eq!(world.log.lock().len(), 1);
    }

    #[tokio::test]
    async fn a_wallet_call_is_made_in_the_main_window_only() {
        let world = Arc::new(World::default());
        let router = router(&world);
        let wallet = bk_methods::methods::WALLET_PROFILE_METHODS[0];
        assert_eq!(call(&router, "quick", wallet, vec![]).await.unwrap_err().to_string(), "Open Wallet in the main window.");
        assert!(world.log.lock().is_empty());
        call(&router, "main", wallet, vec![]).await.expect("the main window");
        assert_eq!(world.log.lock().len(), 1);
    }

    #[tokio::test]
    async fn a_call_goes_to_the_computer_in_use_and_not_to_this_one() {
        let world = Arc::new(World::default());
        let router = router(&world);
        call(&router, "main", "deleteChat", vec![json!("c1")]).await.expect("this computer");
        *world.using.lock() = Some(json!({ "id": "h1" }));
        call(&router, "main", "deleteChat", vec![json!("c1")]).await.expect("the other computer");
        let log = world.log.lock().clone();
        assert_eq!(log, vec![json!(["local", "deleteChat", ["c1"]]), json!(["using", "deleteChat", ["c1"]])]);
    }

    #[tokio::test]
    async fn the_guard_of_a_setting_that_belongs_to_a_computer_decides_where_it_goes() {
        let world = Arc::new(World::default());
        let router = router(&world);
        // The page chose "h1" when the call was made, but this computer is the one shown now.
        let stale = call(&router, "main", "providerCliSetup", vec![json!("p"), json!({}), json!("h1")]).await.unwrap_err();
        assert_eq!(stale.to_string(), "The selected computer changed. Reopen this setting and try again.");
        assert!(world.log.lock().is_empty());
        call(&router, "main", "providerCliSetup", vec![json!("p"), json!({}), json!("local")]).await.expect("the computer it was meant for");
        assert_eq!(world.log.lock().clone(), vec![json!(["local", "providerCliSetup", ["p", {}]])]);
    }

    #[tokio::test]
    async fn a_recipe_draft_for_another_computer_is_not_sent_to_this_one() {
        let world = Arc::new(World::default());
        let router = router(&world);
        let error = call(&router, "main", "market.recipeDraftPreview", vec![json!({ "draft": 1 }), json!("h1")]).await.unwrap_err();
        assert_eq!(error.to_string(), "The selected computer changed. Reopen the recipe to review it there.");
        assert!(world.log.lock().is_empty());
        call(&router, "main", "market.recipeDraftPreview", vec![json!({ "draft": 1 }), json!("local")]).await.expect("the right computer");
        assert_eq!(world.log.lock().clone(), vec![json!(["local", "market.recipeDraftPreview", [{ "draft": 1 }]])]);
    }

    #[tokio::test]
    async fn the_detail_of_another_computers_step_is_asked_of_that_computer() {
        let world = Arc::new(World { online: vec!["h1".into()], unified: true, ..World::default() });
        let router = router(&world);
        call(&router, "main", "stepDetail", vec![json!("rh~h1~c1"), json!("rh~h1~r1"), json!("s1")]).await.expect("a step there");
        call(&router, "main", "childWorkDetail", vec![json!("rh~h1~c1"), json!("w1")]).await.expect("a helper there");
        call(&router, "main", "stepDetail", vec![json!("c2"), json!("r2"), json!("s2")]).await.expect("a step here");
        assert_eq!(
            world.log.lock().clone(),
            vec![
                json!(["host", "h1", "stepDetail", ["c1", "r1", "s1"]]),
                json!(["host", "h1", "childWorkDetail", ["c1", "w1"]]),
                json!(["local", "stepDetail", ["c2", "r2", "s2"]]),
            ]
        );
    }

    #[tokio::test]
    async fn a_wallet_order_reviewed_on_another_computer_is_not_placed() {
        let world = Arc::new(World::default());
        let router = router(&world);
        let order = |target: Value| vec![json!("c1"), json!({ "name": "payment_wallet" }), target];
        for target in
            [json!(null), json!({}), json!({ "hostId": null }), json!({ "hostId": "h1", "unified": false }), json!({ "hostId": null, "unified": true })]
        {
            let error = call(&router, "main", "chat.a2uiAction", order(target.clone())).await.unwrap_err();
            assert_eq!(error.to_string(), "The computer changed. Review this order again.", "{target}");
        }
        assert!(world.log.lock().is_empty());
        call(&router, "main", "chat.a2uiAction", order(json!({ "hostId": null, "unified": false }))).await.expect("the computer it was reviewed on");
        assert_eq!(world.log.lock().clone(), vec![json!(["local", "chat.a2uiAction", ["c1", { "name": "payment_wallet" }]])]);
    }

    #[tokio::test]
    async fn a_call_that_was_cancelled_makes_no_call() {
        let world = Arc::new(World::default());
        let router = router(&world);
        let cancel = CancellationToken::new();
        cancel.cancel();
        let error = router.call("main", "deleteChat", vec![json!("c1")], &cancel).await.unwrap_err();
        assert_eq!(error.to_string(), "The call was cancelled.");
        assert!(world.log.lock().is_empty());
    }

    #[tokio::test]
    async fn the_settings_host_is_this_computer_until_the_person_picks_another() {
        let world = Arc::new(World::default());
        let router = router(&world);
        assert_eq!(router.settings_host(), "local");
        router.set_settings_host("h1");
        assert_eq!(router.settings_host(), "h1");
        assert_eq!(router.viewing(), None);
        router.set_viewing(Some("c9".into()));
        assert_eq!(router.viewing().as_deref(), Some("c9"));
    }
}
