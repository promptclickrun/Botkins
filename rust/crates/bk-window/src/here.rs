//! The window's calls that this computer answers itself while another computer is in use, because the
//! person is here: a file dialog, a live voice call, a recording and a skill file that was picked, which
//! goes to the computer it was picked for or nowhere. It follows `desktop/desktop/remote-window.mjs`.
//!
//! [`Router::here`] gives `None` for any other call, which then goes on as the router sends it.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, json};
use bk_fleet::{
    DIALOG_CALLS, Route, RouteOptions,
    host_call::Answer,
    owner_args, parse_scoped_id,
    remote_live::{BeginOptions, PENDING_GONE, SWITCHED, StartOptions, TranscriptOptions},
    route_unified_call, update_host,
};
use bk_methods::methods::AVATAR_METHODS;
use bk_team::settings_sync::{AVATAR_MODEL_CAP, requires_avatar_capability};

use crate::call::{DICTATION_SWITCHED, Dictation, LOCAL_LIVE, PICKED_ELSEWHERE, PreviewSession, Router, arg, is_true};

const LIVE: [&str; 5] = ["beginLiveVoice", "startLiveVoice", "liveVoiceTranscript", "liveVoiceTool", "endLiveVoice"];

fn value(answer: Value) -> Result<Option<Answer>> {
    Ok(Some(Answer::Value(answer)))
}

fn begin_options(options: &Value) -> BeginOptions {
    BeginOptions { provider: options.text("provider").map(str::to_owned), azure_origin: options.text("azureOrigin").map(str::to_owned) }
}

/// An object's own fields without one key (`const { key, ...rest } = object`).
fn without(object: &Value, key: &str) -> Map {
    let mut rest = object.as_object().cloned().unwrap_or_default();
    rest.shift_remove(key);
    rest
}

impl Router {
    /// `Some(answer)` when this computer answers the call itself; `None` when the call goes on.
    pub(crate) async fn here(&self, name: &str, args: &[Value], settings_host: &str) -> Result<Option<Answer>> {
        if AVATAR_METHODS.contains(&name) {
            return self.avatar(name, args).await;
        }
        let plan = name == "chat.a2uiAction"
            && args
                .get(1)
                .and_then(|action| action.text("name"))
                .is_some_and(|action| matches!(action, "plan_read" | "plan_save" | "plan_change" | "plan_accept"));
        if plan || name == "artifacts.saveMarkdown" || (name == "artifacts.read" && args.len() == 3) {
            return self.guarded_file(name, args, plan).await;
        }
        let promotion = name == "goalCreate" && args.len() == 2;
        if name == "inboxTodos" || promotion {
            return self.guarded_todos(name, args, settings_host, promotion).await;
        }
        if name == "speak" && args.get(1).is_some_and(|options| is_true(options.at("hostId"))) && !self.fleet.is_unified() {
            let options = arg(args, 1);
            let host = options.text("hostId").unwrap_or_default().to_owned();
            let using = self.fleet.in_use();
            if host != using.as_ref().and_then(|using| using.text("id")).unwrap_or(LOCAL_LIVE) {
                return Err(Error::new("You switched computers. Play the voice sample again."));
            }
            let request = vec![arg(args, 0), Value::Object(without(&options, "hostId"))];
            return Ok(Some(if using.is_some() { self.fleet.call(name, request).await? } else { self.run_local(name, request).await? }));
        }
        if name == "previewLiveVoice" {
            return value(self.preview_voice(args, settings_host).await?);
        }
        self.answer(name, args, settings_host).await
    }

    /// A bot's picture or description is free text. It binds to the bot's computer, never the Settings host.
    async fn avatar(&self, name: &str, args: &[Value]) -> Result<Option<Answer>> {
        let first = arg(args, 0);
        let host = first.text("hostId").unwrap_or_default().to_owned();
        let request = Value::Object(without(&first, "hostId"));
        let unified = self.fleet.is_unified();
        let using = self.fleet.in_use();
        let current = using.as_ref().and_then(|using| using.text("id")).unwrap_or(LOCAL_LIVE);
        if host.is_empty() || (!unified && host != current) {
            return Err(Error::new("The computer changed. Reopen Bot Studio."));
        }
        if host == LOCAL_LIVE {
            return Ok(Some(self.run_local(name, vec![request]).await?));
        }
        let bound = if unified { self.fleet.bind_host(&host)? } else { self.fleet.bind()? };
        let capable = |capability: &str| bound.capabilities().iter().any(|held| held == capability);
        if !capable("generated-avatars-v1") || (requires_avatar_capability(name, args) && !capable(AVATAR_MODEL_CAP)) {
            return Err(Error::new(update_host(&bound.name())));
        }
        value(bound.call(name, vec![request]).await?)
    }

    /// A plan, a markdown file or a file read that names the view it was made in: refused when the window
    /// shows another computer now, before and after the call.
    async fn guarded_file(&self, name: &str, args: &[Value], plan: bool) -> Result<Option<Answer>> {
        let changed = || Error::new(if plan { "The computer changed. Reopen the plan." } else { "The computer changed. Reopen the file." });
        let unified = self.fleet.is_unified();
        let using = self.fleet.in_use();
        let id = arg(args, 0);
        let scoped = if unified { id.as_str().and_then(parse_scoped_id) } else { None };
        let target = match (&scoped, &using) {
            (Some(scoped), _) => scoped.host_id.clone(),
            (None, Some(using)) => using.text("id").unwrap_or_default().to_owned(),
            (None, None) => LOCAL_LIVE.to_owned(),
        };
        let guard = arg(args, 2);
        if args.len() != 3
            || !self.same_view(guard.at("selection"))
            || guard.at("unified").as_bool() != Some(unified)
            || guard.text("hostId") != Some(target.as_str())
            || using.as_ref().is_some_and(|using| using.text("state") != Some("online"))
        {
            return Err(changed());
        }
        let bound = match (&scoped, &using) {
            (Some(_), _) => Some(self.fleet.bind_host(&target)?),
            (None, Some(_)) => Some(self.fleet.bind()?),
            (None, None) => None,
        };
        let capability = if plan {
            "chat-plan-v1"
        } else if name == "artifacts.saveMarkdown" {
            "markdown-files-v1"
        } else {
            "artifacts-v1"
        };
        if let Some(bound) = bound.as_ref().filter(|bound| !bound.capabilities().iter().any(|held| held == capability)) {
            return Err(Error::new(update_host(&bound.name())));
        }
        let call = vec![scoped.map_or(id, |scoped| Value::String(scoped.raw_id)), arg(args, 1)];
        let answer = match &bound {
            Some(bound) => Answer::Value(bound.call(name, call).await?),
            None => self.run_local(name, call).await?,
        };
        if !self.same_view(guard.at("selection")) || bound.as_ref().is_some_and(|bound| !bound.still()) {
            return Err(changed());
        }
        Ok(Some(answer))
    }

    /// `inboxTodos` and the promotion of a goal: the guard is used up here, and neither it nor a caller's
    /// person travels on to the computer.
    async fn guarded_todos(&self, name: &str, args: &[Value], settings_host: &str, promotion: bool) -> Result<Option<Answer>> {
        let using = self.fleet.in_use();
        let unified = self.fleet.is_unified();
        let target = match &using {
            Some(using) => using.text("id").unwrap_or_default().to_owned(),
            None if unified => settings_host.to_owned(),
            None => LOCAL_LIVE.to_owned(),
        };
        let guard = arg(args, 1);
        if args.len() != 2
            || !self.same_view(guard.at("selection"))
            || guard.text("hostId") != Some(target.as_str())
            || using.as_ref().is_some_and(|using| using.text("state") != Some("online"))
            || (promotion && (unified || using.as_ref().is_some_and(|using| using.yes("member"))))
        {
            return Err(Error::new(if promotion { "The computer changed. Reopen Following up." } else { "The computer changed. Reopen My to-dos." }));
        }
        let bound = match &using {
            Some(_) => Some(self.fleet.bind()?),
            None if target == LOCAL_LIVE => None,
            None => Some(self.fleet.bind_host(&target)?),
        };
        let capability = if promotion { "continuous-improvement-v1" } else { "inbox-todos-v1" };
        if let Some(bound) = bound.as_ref().filter(|bound| !bound.capabilities().iter().any(|held| held == capability)) {
            return Err(Error::new(update_host(&bound.name())));
        }
        let call = vec![arg(args, 0)];
        let answer = match &bound {
            Some(bound) => Answer::Value(bound.call(name, call).await?),
            None => self.run_local(name, call).await?,
        };
        if !self.same_view(guard.at("selection")) || bound.as_ref().is_some_and(|bound| !bound.still()) {
            return Err(Error::new(if promotion { "Check Goals on the original computer." } else { "Reopen My to-dos on that computer." }));
        }
        Ok(Some(answer))
    }

    /// A voice preview: WebRTC is prepared in the window, and its later messages have only a session id.
    async fn preview_voice(&self, args: &[Value], settings_host: &str) -> Result<Value> {
        let options = arg(args, 0);
        let options = if options.is_object() { options } else { json!({}) };
        let (prepare, stop, sdp, id) =
            (is_true(options.at("prepare")), is_true(options.at("stop")), is_true(options.at("sdp")), options.text("id").filter(|id| !id.is_empty()));
        let mut session = self.window.lock().0.preview.clone();
        if prepare || (!stop && !sdp && id.is_none()) {
            let route = if self.fleet.is_unified() {
                let available = self.fleet.online_hosts();
                Some(route_unified_call("previewLiveVoice", args, &RouteOptions { settings_host, available_host_ids: Some(&available) })?)
            } else {
                None
            };
            if let Some(Route::Unavailable { error, .. }) = &route {
                return Err(Error::new(if error.is_empty() { "Computer is not connected.".to_owned() } else { error.clone() }));
            }
            let bound = match &route {
                Some(Route::Remote { host_id, .. }) => Some(self.fleet.bind_host(host_id)?),
                _ if self.fleet.in_use().is_some() => Some(self.fleet.bind()?),
                _ => None,
            };
            let bot_id = match &route {
                Some(Route::Remote { args, .. } | Route::Local { args }) => args.first().map_or(Value::Null, |first| first.at("botId").clone()),
                Some(_) => Value::Null,
                None => options.at("botId").clone(),
            };
            session = Some(Arc::new(PreviewSession::new(bound, bot_id)));
        }
        let session = match session {
            Some(session) if id.is_none() || id == session.id().as_deref() => session,
            _ if stop => return Ok(Value::Null),
            _ => return Err(Error::new("That voice preview is no longer active.")),
        };
        if prepare {
            self.window.lock().0.preview = Some(session.clone());
            if session.remote.is_some() {
                self.local.peer_to_peer(true);
                return Ok(Value::Null);
            }
        }
        let finish = || {
            let mut window = self.window.lock();
            if window.0.preview.as_ref().is_some_and(|held| Arc::ptr_eq(held, &session)) {
                window.0.preview = None;
                drop(window);
                if session.remote.is_some() {
                    self.local.peer_to_peer(false);
                }
            }
        };
        let request = if is_true(options.at("botId")) {
            let mut changed = options.as_object().cloned().unwrap_or_default();
            changed.insert("botId".into(), session.bot_id.clone());
            vec![Value::Object(changed)]
        } else {
            args.to_vec()
        };
        let answered = match &session.remote {
            Some(bound) => bound.call("previewLiveVoice", request).await,
            None => self.run_local("previewLiveVoice", request).await.map(Answer::into_json),
        };
        match &answered {
            Ok(result) if result.text("kind") == Some("webrtc") => session.set_id(result.text("id").map(str::to_owned)),
            Err(_) => finish(),
            Ok(_) => {}
        }
        if stop {
            finish();
        }
        answered
    }

    /// Dialogs, live voice, recordings and picked files, while another computer is in use or a file belongs to one.
    async fn answer(&self, name: &str, args: &[Value], settings_host: &str) -> Result<Option<Answer>> {
        let using = self.fleet.in_use();
        let using_id = using.as_ref().and_then(|using| using.text("id")).map(str::to_owned);
        // A click on the microphone or Live voice belongs to the view it was made in: a switch in the time the
        // window spent reading settings or making a chat refuses it before anything is bound or sent.
        if (name == "beginLiveVoice" && !self.same_view(arg(args, 1).at("selection")))
            || (name == "beginDictation" && !self.same_view(arg(args, 0).at("selection")))
        {
            return Err(Error::new(if name == "beginLiveVoice" { SWITCHED } else { DICTATION_SWITCHED }));
        }
        if using.is_some() && DIALOG_CALLS.iter().any(|(dialog, _)| *dialog == name) {
            return value(self.dialogs.call(name, Some(args.to_vec())).await?);
        }
        let target = match &using_id {
            Some(id) => id.clone(),
            None if settings_host != LOCAL_LIVE && self.fleet.is_unified() => settings_host.to_owned(),
            None => LOCAL_LIVE.to_owned(),
        };
        if using.is_none() && target != LOCAL_LIVE && (name == "pickSkillUpload" || name == "importMcpServerFile") {
            return value(self.unified_dialogs(&target).call(name, Some(args.to_vec())).await?);
        }
        // The voice settings of the computer a call is with: the window names it, and a call to its bot runs there.
        if name == "voiceSettings"
            && let Some(host) = arg(args, 0).text("hostId")
        {
            if using.is_some() || !self.fleet.is_unified() {
                return Ok(None);
            }
            if host == LOCAL_LIVE {
                return Ok(Some(self.run_local(name, Vec::new()).await?));
            }
            return Ok(Some(self.fleet.call_host(host, name, Vec::new()).await?));
        }
        // In the unified view a live voice belongs to the computer that has the chat.
        let there = (using.is_none() && self.fleet.is_unified() && LIVE.contains(&name)).then(|| arg(args, 0).as_str().and_then(parse_scoped_id)).flatten();
        match name {
            "beginLiveVoice" if there.is_some() => {
                let Some(there) = there else { return Ok(None) };
                let handle = self.live.begin_on(self.fleet.bind_call(&there.host_id)?, &there.raw_id, &begin_options(&arg(args, 1)))?;
                self.window.lock().0.begun_on.insert(handle.clone(), there.host_id);
                return value(json!({ "handle": handle }));
            }
            "beginLiveVoice" => return self.begin_live(args, using_id).await.map(Some),
            "beginDictation" => return self.begin_dictation(args, using_id.as_deref()).await.map(Some),
            "endDictation" => {
                let held = arg(args, 0).as_str().and_then(|handle| self.window.lock().0.dictations.remove(handle));
                if let Some(stop) = held.and_then(|held| held.stop) {
                    stop();
                }
                return value(Value::Null);
            }
            "transcribe" if arg(args, 3).get("handle").is_some() => return self.transcribe(args, using.is_some()).await.map(Some),
            // A recording with no binding is never sent to another computer: the window always binds one first.
            "transcribe" if using.is_some() => return Err(Error::new(DICTATION_SWITCHED)),
            _ => {}
        }
        if name == "startLiveVoice" && !is_true(arg(args, 1).at("prepare")) {
            let handle = arg(args, 1).text("handle").unwrap_or_default().to_owned();
            let Some(began) = self.window.lock().0.begun_on.remove(&handle) else { return Err(Error::new(PENDING_GONE)) };
            // Begun on this computer: it goes on here only while this computer is still the one shown.
            if began == LOCAL_LIVE {
                if using.is_some() {
                    return Err(Error::new(SWITCHED));
                }
                return Ok(Some(self.run_local(name, vec![arg(args, 0), Value::Object(without(&arg(args, 1), "handle"))]).await?));
            }
            if using_id.as_deref().or(there.as_ref().map(|there| there.host_id.as_str())) != Some(began.as_str()) {
                return Err(Error::new(SWITCHED));
            }
        }
        if name == "endLiveVoice" {
            let began = arg(args, 0).as_str().and_then(|handle| self.window.lock().0.begun_on.remove(handle));
            if let Some(began) = began {
                if began != LOCAL_LIVE {
                    self.live.end(arg(args, 0).as_str().unwrap_or_default()).await;
                }
                return value(Value::Null);
            }
        }
        if using.is_some() && LIVE.contains(&name) {
            return self.live_call(name, args).await.map(Some);
        }
        if let Some(there) = there {
            // The start names the chat, by the id it has on its own computer.
            let mut own = args.to_vec();
            own[0] = Value::String(there.raw_id);
            return self.live_call(name, &own).await.map(Some);
        }
        if LIVE.contains(&name) {
            // What follows names the session. With no name, every call ends: those there, and then this computer's.
            let session = arg(args, 0);
            let session = session.as_str().unwrap_or_default();
            if self.live.knows(session) {
                return self.live_call(name, args).await.map(Some);
            }
            if name == "endLiveVoice" && session.is_empty() {
                self.live.end("").await;
            }
        }
        // A skill file holds the computer it was picked on ("local" for this one): its upload and replace
        // step go there or nowhere.
        if name == "skills.upload" && arg(args, 0).get("hostId").is_some() {
            let first = arg(args, 0);
            let file = Value::Object(without(&first, "hostId"));
            let Some(picked) = first.text("hostId").filter(|picked| *picked == target) else { return Err(Error::new(PICKED_ELSEWHERE)) };
            if picked == LOCAL_LIVE {
                return Ok(Some(self.run_local(name, vec![file]).await?));
            }
            return Ok(Some(if using.is_some() {
                self.fleet.call(name, vec![file]).await?
            } else {
                self.fleet.bind_host(picked)?.call(name, vec![file]).await.map(Answer::Value)?
            }));
        }
        if using.is_none() && name == "pickSkillUpload" {
            return self.picked_here(name, args.to_vec()).await.map(Some);
        }
        if using.is_none() && name == "pickMemoryImportZip" {
            if let Some(scoped) = arg(args, 0).as_str().and_then(parse_scoped_id) {
                // A bot of another computer in the unified view: the zip is picked here and sent straight to that computer.
                return value(self.unified_dialogs(&scoped.host_id).call("pickMemoryImportZip", Some(vec![Value::String(scoped.raw_id)])).await?);
            }
            return self.picked_here(name, args.to_vec()).await.map(Some);
        }
        if name == "botMemoryImportParse" && arg(args, 1).get("hostId").is_some() {
            return self.memory_parse(name, args, using_id.as_deref()).await.map(Some);
        }
        Ok(None)
    }

    /// The file a dialog on this computer gave, marked as picked here.
    async fn picked_here(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
        let file = self.local_value(name, args).await?;
        Ok(Answer::Value(match file {
            Value::Object(mut file) => {
                file.insert("hostId".into(), LOCAL_LIVE.into());
                Value::Object(file)
            }
            other => other,
        }))
    }

    async fn memory_parse(&self, name: &str, args: &[Value], using: Option<&str>) -> Result<Answer> {
        let second = arg(args, 1);
        let picked = second.text("hostId");
        let rest = Value::Object(without(&second, "hostId"));
        let scoped = arg(args, 0).as_str().and_then(parse_scoped_id);
        if let Some(using) = using {
            if picked != Some(using) {
                return Err(Error::new(PICKED_ELSEWHERE));
            }
            return self.fleet.call(name, vec![arg(args, 0), rest]).await;
        }
        if let Some(scoped) = scoped {
            if picked != Some(scoped.host_id.as_str()) {
                return Err(Error::new(PICKED_ELSEWHERE));
            }
            return self.fleet.call_host(&scoped.host_id, name, vec![Value::String(scoped.raw_id), rest]).await;
        }
        if picked != Some(LOCAL_LIVE) {
            return Err(Error::new(PICKED_ELSEWHERE));
        }
        self.run_local(name, vec![arg(args, 0), rest]).await
    }

    /// Before the window opens the microphone it binds the call: to the computer shown now, the chat and
    /// the chosen provider.
    async fn begin_live(&self, args: &[Value], using: Option<String>) -> Result<Answer> {
        let Some(using) = using else {
            let handle = format!("local:{}", bk_base::uuid());
            self.window.lock().0.begun_on.insert(handle.clone(), LOCAL_LIVE.to_owned());
            return Ok(Answer::Value(json!({ "handle": handle })));
        };
        let handle = self.live.begin(arg(args, 0).as_str().unwrap_or_default(), &begin_options(&arg(args, 1)))?;
        self.window.lock().0.begun_on.insert(handle.clone(), using);
        Ok(Answer::Value(json!({ "handle": handle })))
    }

    /// A recording is bound when it starts: to the computer shown then, and to where that computer's speech to
    /// text sends it then (its provider and address, asked of the computer itself, never read from a cache). The
    /// send carries that destination, and the computer refuses it there if it changed.
    async fn begin_dictation(&self, args: &[Value], using: Option<&str>) -> Result<Answer> {
        let chosen = arg(args, 0).at("provider").as_str().unwrap_or_default().to_owned();
        let matches = |destination: &Value| destination.is_object() && destination.text("provider") == Some(chosen.as_str());
        let Some(using) = using else {
            let began = self.local_value("beginDictation", Vec::new()).await?;
            let (handle, destination) = (began.at("handle").clone(), began.at("destination").clone());
            if !matches(&destination) {
                return Err(Error::new(DICTATION_SWITCHED));
            }
            let key = handle.as_str().unwrap_or_default().to_owned();
            self.window.lock().0.dictations.insert(key, Dictation { host: LOCAL_LIVE.to_owned(), bound: None, destination, stop: None });
            return Ok(Answer::Value(json!({ "handle": handle })));
        };
        let bound = self.fleet.bind()?;
        // A computer that can't hold a recording to its destination is not sent one ("stt-destination-v1").
        if !bound.capabilities().iter().any(|held| held == "stt-destination-v1") {
            return Err(Error::new(update_host(&bound.name())));
        }
        let destination = bound.call("link.voice.sttDestination", Vec::new()).await?;
        if !bound.still() || !matches(&destination) {
            return Err(Error::new(DICTATION_SWITCHED));
        }
        let handle = format!("remote:{}", bk_base::uuid());
        let window = self.window.clone();
        let (watched, key) = (bound.clone(), handle.clone());
        let stop = bound.on_change(Arc::new(move || {
            if watched.still() {
                return;
            }
            let held = window.lock().0.dictations.remove(&key);
            // Stopping the watch takes the computer's own lock, which a change may hold: it waits on another thread.
            if let Some(stop) = held.and_then(|held| held.stop) {
                std::thread::spawn(stop);
            }
        }));
        self.window.lock().0.dictations.insert(handle.clone(), Dictation { host: using.to_owned(), bound: Some(bound), destination, stop: Some(stop) });
        Ok(Answer::Value(json!({ "handle": handle })))
    }

    /// A recording that was bound when it began: sent with the destination it was bound to, to that
    /// computer, or not at all.
    async fn transcribe(&self, args: &[Value], using: bool) -> Result<Answer> {
        let handle = arg(args, 3).text("handle").unwrap_or_default().to_owned();
        let held = self.window.lock().0.dictations.remove(&handle);
        let Some(entry) = held else { return Err(Error::new(DICTATION_SWITCHED)) };
        let Dictation { host, bound, destination, stop } = entry;
        if let Some(stop) = stop {
            stop();
        }
        let values: Vec<Value> = args.iter().take(3).cloned().collect();
        if host == LOCAL_LIVE {
            if using {
                return Err(Error::new(DICTATION_SWITCHED));
            }
            let mut call = values;
            call.push(json!({ "expect": destination }));
            return self.run_local("transcribe", call).await;
        }
        let Some(bound) = bound.filter(|bound| bound.still()) else { return Err(Error::new(DICTATION_SWITCHED)) };
        let audio = values.first().and_then(Value::as_str).map(bk_fleet::lenient_base64);
        let mut request = owner_args("transcribe", &values, audio.as_deref())?.into_iter().next().unwrap_or(Value::Null);
        if let Value::Object(request) = &mut request {
            request.insert("expect".into(), destination);
        }
        Ok(Answer::Value(bound.call("link.voice.transcribe", vec![request]).await?))
    }

    /// A live voice call on the computer in use.
    async fn live_call(&self, name: &str, args: &[Value]) -> Result<Answer> {
        let session = arg(args, 0);
        let session = session.as_str().unwrap_or_default();
        Ok(Answer::Value(match name {
            "startLiveVoice" => {
                let options = arg(args, 1);
                if is_true(options.at("prepare")) {
                    self.local.peer_to_peer(true);
                    return Ok(Answer::Value(Value::Null));
                }
                let start = StartOptions {
                    prepare: false,
                    handle: options.text("handle").map(str::to_owned),
                    sdp: options.text("sdp").map(str::to_owned),
                    drives: options.text("place") == Some("car"),
                };
                match self.live.start(session, &start).await {
                    Ok(started) => started.unwrap_or(Value::Null),
                    Err(error) => {
                        self.local.peer_to_peer(false);
                        return Err(error);
                    }
                }
            }
            "liveVoiceTranscript" => {
                if !self.live.has(session) {
                    return Ok(Answer::Value(Value::Null));
                }
                let options = arg(args, 3);
                let mut said = TranscriptOptions::default();
                if let Some(role) = options.text("role") {
                    role.clone_into(&mut said.role);
                }
                said.item = options.text("item").map(str::to_owned);
                said.replace = is_true(options.at("replace"));
                said.started = is_true(options.at("started"));
                said.run_id = options.text("runId").map(str::to_owned);
                self.live.transcript(session, arg(args, 1).as_str(), arg(args, 2).as_bool(), &said).await?
            }
            "liveVoiceTool" => Value::String(self.live.tool(session, arg(args, 1).as_str().unwrap_or_default(), &arg(args, 2)).await?),
            _ => {
                self.local.peer_to_peer(false);
                self.live.end(session).await;
                Value::Null
            }
        }))
    }
}

#[cfg(test)]
mod tests {
    //! The cases of `tests/golden/here.json`: what `desktop/desktop/remote-window.mjs` answers and which calls
    //! it makes on which computer, replayed with fakes on both sides.

    use std::{
        collections::HashMap,
        sync::{
            Arc,
            atomic::{AtomicU64, Ordering},
        },
    };

    use async_trait::async_trait;
    use bk_base::{Json, Result, Value, json};
    use bk_core::BoxFuture;
    use bk_fleet::{
        host_call::Answer,
        remote_dialogs::Bound,
        remote_live::{Listener, LiveBound, Unsub},
    };
    use parking_lot::Mutex;

    use crate::{
        call::Router,
        seams::{Fleet, Local},
    };

    type Log = Arc<Mutex<Vec<Value>>>;

    struct Setup {
        using: Mutex<Option<Value>>,
        unified: bool,
        selection: AtomicU64,
        hosts: Value,
        still: Mutex<HashMap<String, bool>>,
        remote: Value,
        local: Value,
        log: Log,
    }

    impl Setup {
        fn answer(table: &Value, name: &str) -> Value {
            table.get(name).cloned().unwrap_or_else(|| json!({ "ok": name }))
        }
    }

    struct Bounded {
        id: String,
        setup: Arc<Setup>,
    }

    #[async_trait]
    impl Bound for Bounded {
        fn host_id(&self) -> String {
            self.id.clone()
        }
        fn still(&self) -> bool {
            self.setup.still.lock().get(&self.id).copied().unwrap_or(true)
        }
        async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
            self.setup.log.lock().push(json!(["bound", self.id, name, args]));
            Ok(Setup::answer(&self.setup.remote, name))
        }
    }

    impl LiveBound for Bounded {
        fn name(&self) -> String {
            self.setup.hosts.at(&self.id).text("name").unwrap_or(&self.id).to_owned()
        }
        fn capabilities(&self) -> Vec<String> {
            self.setup.hosts.at(&self.id).list("caps").iter().filter_map(|cap| cap.as_str().map(str::to_owned)).collect()
        }
        fn member_id(&self) -> Option<String> {
            None
        }
        fn chat(&self, chat_id: &str) -> Option<Value> {
            self.setup.hosts.at(&self.id).at("chats").get(chat_id).cloned()
        }
        fn follow(&self, _chat_id: &str) {}
        fn on_change(&self, _listener: Listener) -> Unsub {
            Box::new(|| {})
        }
        fn live_provider(&self, _bot_id: &str) -> Option<String> {
            self.setup.hosts.at(&self.id).text("live").map(str::to_owned)
        }
        fn ai_off(&self) -> bool {
            false
        }
    }

    struct Fake(Arc<Setup>);

    #[async_trait]
    impl Fleet for Fake {
        fn in_use(&self) -> Option<Value> {
            self.0.using.lock().clone()
        }
        fn is_unified(&self) -> bool {
            self.0.unified
        }
        fn selection(&self) -> u64 {
            self.0.selection.load(Ordering::Relaxed)
        }
        fn included_hosts(&self) -> Vec<String> {
            Vec::new()
        }
        fn online_hosts(&self) -> Vec<String> {
            self.0.hosts.as_object().map(|hosts| hosts.keys().cloned().collect()).unwrap_or_default()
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
            let id = self.in_use().and_then(|using| using.text("id").map(str::to_owned));
            self.0.log.lock().push(json!(["using", id, name, args]));
            Ok(Answer::Value(Setup::answer(&self.0.remote, name)))
        }
        async fn call_host(&self, host: &str, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["host", host, name, args]));
            Ok(Answer::Value(Setup::answer(&self.0.remote, name)))
        }
        fn bind(&self) -> Result<Arc<dyn LiveBound>> {
            let using = self.in_use().ok_or_else(|| bk_base::Error::new("No computer in use."))?;
            Ok(Arc::new(Bounded { id: using.text("id").unwrap_or_default().to_owned(), setup: self.0.clone() }))
        }
        fn bind_host(&self, host: &str) -> Result<Arc<dyn LiveBound>> {
            Ok(Arc::new(Bounded { id: host.to_owned(), setup: self.0.clone() }))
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
            self.0.unified
        }
    }

    #[async_trait]
    impl Local for Fake {
        async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
            self.0.log.lock().push(json!(["local", name, args]));
            Ok(Answer::Value(Setup::answer(&self.0.local, name)))
        }
        fn spaces(&self) -> Value {
            json!([])
        }
        fn settings(&self) -> Value {
            json!({"aiSharing": "allow"})
        }
        fn server_id(&self) -> Option<String> {
            None
        }
        fn peer_to_peer(&self, on: bool) {
            self.0.log.lock().push(json!(["peerToPeer", on]));
        }
        fn tell(&self, channel: &str, value: Value) {
            self.0.log.lock().push(json!(["send", channel, value]));
        }
    }

    /// This computer's window, whose dialogs the person closes without choosing.
    struct Quiet;

    impl bk_core::Host for Quiet {
        fn choose_open(&self, _options: Value) -> BoxFuture<Result<Option<Vec<std::path::PathBuf>>>> {
            Box::pin(async { Ok(None) })
        }
        fn choose_save(&self, _options: Value) -> BoxFuture<Result<Option<std::path::PathBuf>>> {
            Box::pin(async { Ok(None) })
        }
        fn documents(&self) -> std::path::PathBuf {
            "/docs".into()
        }
    }

    /// A handle is random: only what it begins with is compared.
    fn plain(value: Value) -> Value {
        match value {
            Value::Object(mut fields) => {
                if let Some(handle) = fields.get("handle").and_then(Value::as_str) {
                    let kind = handle.split(':').next().unwrap_or_default().to_owned();
                    fields.insert("handle".into(), format!("{kind}:*").into());
                }
                Value::Object(fields)
            }
            other => other,
        }
    }

    #[tokio::test]
    async fn the_calls_of_remote_window_go_where_the_javascript_sends_them() {
        let golden: Vec<Value> = serde_json::from_str(include_str!("../tests/golden/here.json")).expect("the golden file");
        let mut steps = 0;
        for case in &golden {
            let name = case.text("name").unwrap_or_default();
            let setup = Arc::new(Setup {
                using: Mutex::new(Some(case.at("using").clone()).filter(|using| !using.is_null())),
                unified: case.yes("unified"),
                selection: AtomicU64::new(case.whole("selection").unwrap_or(0).unsigned_abs()),
                hosts: case.at("hosts").clone(),
                still: Mutex::new(
                    case.at("hosts").as_object().into_iter().flatten().map(|(id, host)| (id.clone(), host.at("still").as_bool() != Some(false))).collect(),
                ),
                remote: case.at("remote").clone(),
                local: case.at("local").clone(),
                log: Arc::default(),
            });
            let fake = Arc::new(Fake(setup.clone()));
            let router = Router::new(fake.clone(), fake.clone(), Arc::new(Quiet)).expect("a router");
            let settings_host = case.text("settingsHost").unwrap_or("local").to_owned();
            for (step, expected) in case.list("steps").iter().zip(case.list("results")) {
                steps += 1;
                if let Some(selection) = step.at("set").whole("selection") {
                    setup.selection.store(selection.unsigned_abs(), Ordering::Relaxed);
                }
                for (id, still) in step.at("set").at("still").as_object().into_iter().flatten() {
                    setup.still.lock().insert(id.clone(), still.as_bool() != Some(false));
                }
                let call = step.list("call");
                let (called, args) = (call[0].as_str().unwrap_or_default(), call[1..].to_vec());
                setup.log.lock().clear();
                let got = router.here(called, &args, &settings_host).await;
                let log = Value::Array(setup.log.lock().clone());
                let at = format!("{name}: {called}");
                match (&got, expected.get("error")) {
                    (Err(error), Some(want)) => assert_eq!(error.to_string(), want.as_str().unwrap_or_default(), "{at}"),
                    (Ok(None), None) => assert!(!expected.yes("handled"), "{at}: the JavaScript answered it"),
                    (Ok(Some(answer)), None) => {
                        assert!(expected.yes("handled"), "{at}: the JavaScript did not answer it");
                        let Answer::Value(value) = answer else { panic!("{at}: a value") };
                        assert_eq!(plain(value.clone()), plain(expected.at("value").clone()), "{at}");
                    }
                    (got, want) => panic!("{at}: got {got:?}, the JavaScript gave {want:?}"),
                }
                assert_eq!(plain_log(&log), plain_log(expected.at("log")), "{at}: the calls that were made");
            }
        }
        assert!(steps > 60, "{steps} steps");
    }

    /// Two computers in one view: a call with the other one's bot runs there from its first step to its last.
    #[tokio::test]
    async fn in_the_unified_view_a_call_runs_on_the_computer_that_has_the_chat() {
        let setup = Arc::new(Setup {
            using: Mutex::new(None),
            unified: true,
            selection: AtomicU64::new(1),
            hosts: json!({"h1": {"name": "Cloud", "caps": ["live-endpoint-v1"], "live": "gemini", "chats": {"c1": {"botId": "pip", "botName": "Pip", "work": {}}}}}),
            still: Mutex::default(),
            remote: json!({
                "voiceSettings": {"live": {"provider": "gemini"}},
                "link.voice.live": {"id": "s1", "kind": "gemini-ws", "provider": "gemini", "expiresAt": 9_999_999_999_999_u64, "setup": {},
                    "url": "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=t",
                    "input": {"sampleRate": 16000}, "output": {"sampleRate": 24000}},
            }),
            local: json!({}),
            log: Arc::default(),
        });
        let fake = Arc::new(Fake(setup.clone()));
        let router = Router::new(fake.clone(), fake.clone(), Arc::new(Quiet)).expect("a router");
        let scoped = "rh~h1~c1";
        let call = async |name: &str, args: Vec<Value>| {
            setup.log.lock().clear();
            let answer = router.here(name, &args, "local").await;
            (answer.map(|answer| answer.map(Answer::into_json)), Value::Array(setup.log.lock().clone()))
        };

        let (settings, log) = call("voiceSettings", vec![json!({"hostId": "h1"})]).await;
        assert_eq!(settings.expect("settings").expect("answered").at("live").text("provider"), Some("gemini"));
        assert_eq!(log, json!([["host", "h1", "voiceSettings", []]]));

        let begin = vec![json!(scoped), json!({"provider": "gemini", "selection": 1})];
        let (begun, _) = call("beginLiveVoice", begin.clone()).await;
        let handle = begun.expect("begun").expect("answered").at("handle").clone();
        let (started, log) = call("startLiveVoice", vec![json!(scoped), json!({"handle": handle})]).await;
        assert_eq!(started.expect("started").expect("answered").text("id"), Some("s1"));
        assert_eq!(log, json!([["bound", "h1", "link.voice.live", [{"chatId": "c1", "botId": "pip"}]]]), "asked there, by that computer's own id");
        assert!(router.live.has("s1"));

        // What follows names only the session.
        let (_, log) = call("liveVoiceTranscript", vec![json!("s1"), json!("hello"), json!(true), json!({"role": "user"})]).await;
        assert!(log[0][0] == "bound", "written there: {log}");
        let (ended, _) = call("endLiveVoice", vec![json!("s1")]).await;
        assert!(ended.expect("ended").is_some());
        assert!(!router.live.has("s1"));

        // A call that is given up before it started, and one for all of them.
        let (begun, _) = call("beginLiveVoice", begin.clone()).await;
        let handle = begun.expect("begun").expect("answered").at("handle").clone();
        call("endLiveVoice", vec![handle]).await.0.expect("ended");
        assert_eq!(router.live.waiting(), 0);
        call("beginLiveVoice", begin).await.0.expect("begun");
        let (ended, _) = call("endLiveVoice", vec![json!("")]).await;
        assert!(ended.expect("ended").is_none(), "this computer's own calls end too");
        assert_eq!(router.live.waiting(), 0);

        // This computer's own chat stays here.
        let (begun, _) = call("beginLiveVoice", vec![json!("mine"), json!({"provider": "gemini", "selection": 1})]).await;
        let handle = begun.expect("begun").expect("answered").at("handle").clone();
        assert!(handle.as_str().is_some_and(|handle| handle.starts_with("local:")));
        let (_, log) = call("startLiveVoice", vec![json!("mine"), json!({"handle": handle})]).await;
        assert_eq!(log, json!([["local", "startLiveVoice", ["mine", {}]]]));
    }

    fn plain_log(log: &Value) -> Value {
        log.clone()
    }
}
