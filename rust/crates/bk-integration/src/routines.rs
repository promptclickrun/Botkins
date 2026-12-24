//! Turn-facing ports of the routines feature.

use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_compute::host::{Compute, Request};
use bk_core::{Ask, Asking, Turn, Workspace};
use bk_engine::TurnEngine;
use bk_plugins::script_commands::{Typed, invocation_lines};
use bk_routines::outside::{Alone, Frames, GoOn, Outside, Proactive, SecureInputs, Spaces};
use bk_secure::tools::Hub;
use bk_state::{Chat, State};
use bk_tools::ToolsFeature;

type ScriptSource = dyn Fn(&Workspace, &str) -> Result<String> + Send + Sync;

/// What the link knows of the paired devices, filled in once the link is there.
pub type LinkFacts = Arc<OnceLock<Box<dyn Fn() -> Value + Send + Sync>>>;

pub struct RoutineOutside {
    engine: Weak<TurnEngine>,
    secure: Weak<Hub>,
    script_source: Option<Box<ScriptSource>>,
    spaces: Option<Arc<bk_spaces::Spaces>>,
    pages: Option<Arc<dyn Frames>>,
    widgets: Option<Arc<dyn bk_routines::outside::Widgets>>,
    checks: Option<crate::proactive::Checks>,
    following: Option<Weak<bk_following::Following>>,
    channels: Option<Arc<crate::channels::WorkflowChannels>>,
    link: LinkFacts,
    workflows: Weak<bk_workflows::Workflows>,
    inbox: Weak<bk_inbox::install::Hub>,
    compute: Option<Arc<Compute>>,
}

impl RoutineOutside {
    pub fn new(engine: Weak<TurnEngine>, secure: Weak<Hub>) -> Self {
        let (link, workflows, inbox) = (LinkFacts::default(), Weak::new(), Weak::new());
        Self {
            engine,
            secure,
            script_source: None,
            spaces: None,
            pages: None,
            widgets: None,
            checks: None,
            following: None,
            channels: None,
            link,
            workflows,
            inbox,
            compute: None,
        }
    }

    /// Scripts run under a lease of this compute, when the program that supervises them is here.
    pub fn with_compute(mut self, compute: &Arc<Compute>) -> Self {
        self.compute = (cfg!(unix) && bk_compute::launch::Helper::beside().exe.is_file()).then(|| compute.clone());
        self
    }

    /// Workflows that start at a place, and the owner's to-dos whose reminders come due.
    pub fn with_work(mut self, workflows: &Arc<bk_workflows::Workflows>, inbox: &Arc<bk_inbox::install::Hub>) -> Self {
        (self.workflows, self.inbox) = (Arc::downgrade(workflows), Arc::downgrade(inbox));
        self
    }

    /// The paired devices a routine may notify.
    pub fn with_link_facts(mut self, link: LinkFacts) -> Self {
        self.link = link;
        self
    }

    pub fn with_following(mut self, following: &Arc<bk_following::Following>) -> Self {
        if following.enabled() {
            self.following = Some(Arc::downgrade(following));
        }
        self
    }

    pub fn with_channels(mut self, channels: Arc<crate::channels::WorkflowChannels>) -> Self {
        self.channels = Some(channels);
        self
    }

    pub fn with_widgets(mut self, widgets: Arc<dyn bk_routines::outside::Widgets>) -> Self {
        self.widgets = Some(widgets);
        self
    }

    pub fn with_spaces(mut self, spaces: &Arc<bk_spaces::Spaces>) -> Self {
        self.spaces = Some(spaces.clone());
        self
    }

    pub fn with_frames(mut self, pages: Arc<dyn Frames>) -> Self {
        self.pages = Some(pages);
        self
    }

    pub fn with_checks(mut self, checks: crate::proactive::Checks) -> Self {
        self.checks = Some(checks);
        self
    }

    /// Reads the full source of a named command, not the command's menu description.
    pub fn with_script_source(mut self, read: impl Fn(&Workspace, &str) -> Result<String> + Send + Sync + 'static) -> Self {
        self.script_source = Some(Box::new(read));
        self
    }

    fn hub(&self) -> Result<Arc<Hub>> {
        self.secure.upgrade().ok_or_else(|| Error::new("Unlock saved credentials on this computer first."))
    }

    fn engine(&self) -> Result<Arc<TurnEngine>> {
        self.engine.upgrade().ok_or_else(|| Error::new("This host can't start a routine's model turn."))
    }

    async fn review(ws: &Arc<Workspace>, turn: &Arc<Turn>, title: &str, detail: &str) -> Result<bool> {
        check_turn(ws, turn)?;
        let asking = Asking {
            chat: turn.chat_id.clone(),
            bot: turn.speaking(),
            turn: Some(turn.clone()),
            view: Map::from_iter([
                ("kind".into(), "permission".into()),
                ("review".into(), true.into()),
                ("title".into(), title.into()),
                ("detail".into(), detail.into()),
            ]),
            cancel: turn.cancel.clone(),
            ..Asking::default()
        };
        let answer = ws.asks.approval(ws, asking).await;
        check_turn(ws, turn)?;
        Ok(answer.text("action") == Some("approve"))
    }
}

fn check_turn(ws: &Workspace, turn: &Arc<Turn>) -> Result<()> {
    let _state = ws.read();
    if ws.is_closing() || turn.cancel.is_cancelled() || !ws.active.is(turn) || !turn.is_live() {
        return Err(Error::new("This turn has ended."));
    }
    Ok(())
}

const SCRIPT_ASK: &str = "Let a routine run the script command /";

#[async_trait]
impl Outside for RoutineOutside {
    fn check_notify_channels(&self, state: &State, list: &Value, keep: &Value) -> Result<Value> {
        match &self.channels {
            Some(channels) => channels.check_value_in(state, list, keep),
            None => Alone.check_notify_channels(state, list, keep),
        }
    }

    fn describe_notify_channels(&self, state: &State, list: &Value) -> Value {
        match &self.channels {
            Some(channels) => channels.describe_value_in(state, list),
            None => Alone.describe_notify_channels(state, list),
        }
    }

    fn spaces(&self) -> &dyn Spaces {
        match &self.spaces {
            Some(spaces) => spaces.rules.as_ref(),
            None => Alone.spaces(),
        }
    }

    fn remote(&self, _state: &State, chat: &Chat, run: &str) -> Option<Arc<dyn bk_routines::script::Remote>> {
        let owner = Request {
            run: Some(run.to_owned()),
            chat: Some(chat.id.clone()),
            bot: Some(chat.bot_id.clone()),
            project: chat.project_id.clone(),
            tool: Some("routine".into()),
            ..Request::default()
        };
        Some(Arc::new(crate::scripts::RoutineScript::new(self.compute.as_ref()?.clone(), owner)))
    }

    fn frames(&self) -> &dyn Frames {
        self.pages.as_deref().unwrap_or_else(|| Alone.frames())
    }

    fn widgets(&self) -> &dyn bk_routines::outside::Widgets {
        self.widgets.as_deref().unwrap_or_else(|| Alone.widgets())
    }

    fn proactive(&self) -> &dyn Proactive {
        match &self.checks {
            Some(checks) => checks,
            None => Alone.proactive(),
        }
    }

    fn proactive_check(&self, run: &str) -> Option<Value> {
        self.checks.as_ref()?.for_delivery(run)
    }

    async fn run_private_jobs(&self, ws: &Arc<Workspace>, now: i64) -> usize {
        if ws.is_closing() {
            return 0;
        }
        // The shared clock must stay free to dispatch the next routine while
        // a private check waits for a model. Following owns cancellation.
        self.following.as_ref().and_then(Weak::upgrade).map_or(0, |jobs| jobs.start_due(now).len())
    }

    fn next_private_job(&self, ws: &Workspace) -> Option<i64> {
        if ws.is_closing() {
            return None;
        }
        self.following.as_ref()?.upgrade()?.next_job()
    }

    fn feed_brief(&self, state: &State, person: &str) -> String {
        self.spaces.as_ref().map(|board| board.feed_brief_text(state, person)).unwrap_or_default()
    }

    fn feed_taste(&self, ws: &Workspace, bot: &str) -> String {
        bk_upkeep::feed::read_feed_taste(ws.dir(), bot)
    }

    fn post_card(&self, state: &mut State, bot: &str, card: &Value, space: Option<&str>, person: &str, extra: &Value) -> Result<String> {
        let board = self.spaces.as_ref().ok_or_else(|| Error::new("The board isn't available."))?;
        if person != bk_core::OWNER && space.is_none() {
            return Err(Error::new("That person's space is unavailable."));
        }
        board.post_card(state, bot, card, space, extra)
    }

    fn mark_card(&self, state: &mut State, card: &str, fields: &Value) {
        if let Some(board) = &self.spaces {
            board.mark_card(state, card, fields);
        }
    }

    fn owner_client_zone(&self, _: &Workspace) -> Option<String> {
        self.engine.upgrade()?.owner_zone()
    }

    async fn validate_model(&self, _: &Arc<Workspace>, choice: &Value) -> Result<Value> {
        let catalog = self.engine()?.models(&Map::new()).await?;
        let named = |key| {
            choice.filled("model").and_then(|id| {
                catalog.iter().find(|entry| {
                    entry.text(key) == Some(id)
                        && ["provider", "source"].iter().all(|field| choice.filled(field).is_none_or(|value| entry.text(field) == Some(value)))
                })
            })
        };
        let model = named("id")
            .or_else(|| named("resolvedModel"))
            .filter(|model| model.truthy("available"))
            .ok_or_else(|| Error::new("That model is unavailable in your account."))?;
        let effort = choice.at("reasoningEffort");
        if !effort.is_null() && !model.list("efforts").contains(effort) {
            return Err(Error::new(format!("That thinking level is unavailable for {}.", model.text("name").unwrap_or_default())));
        }
        let mut kept = Map::new();
        kept.set("model", model.text("id"));
        kept.set("provider", model.filled("provider"));
        kept.set("source", model.filled("source"));
        kept.set("reasoningEffort", choice.filled("reasoningEffort"));
        Ok(Value::Object(kept))
    }

    async fn classify(&self, ws: &Arc<Workspace>, instructions: &str, prompt: &str, model: Value, timeout_ms: u64) -> Result<Option<String>> {
        let ask = Ask {
            purpose: "routine-advisory",
            model,
            instructions: instructions.into(),
            prompt: prompt.into(),
            timeout: Some(Duration::from_millis(timeout_ms)),
            cancel: ws.closing().child_token(),
            ..Ask::default()
        };
        match self.engine()?.ask_model(ws, ask).await {
            Ok(reply) => Ok(Some(reply.text.trim().to_owned())),
            Err(error) if error.code() == Some("ETIMEDOUT") => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn messages_added(&self, ws: &Arc<Workspace>, chat: &str) {
        ws.artifacts().said(ws, chat);
    }

    fn open_requests(&self, ws: &Workspace) -> Vec<Value> {
        ws.asks.views()
    }

    fn clear_tool_scopes(&self, ws: &Arc<Workspace>, chat: &str, schedule: Option<i64>) {
        if let Some(feature) = ws.get::<ToolsFeature>() {
            let ids = std::iter::once(chat.to_owned()).chain(schedule.map(|id| id.to_string())).collect::<Vec<_>>();
            feature.tools.clear_routine_tool_scopes(&mut ws.write(), &ids);
        }
    }

    fn secure_inputs(&self) -> &dyn SecureInputs {
        self
    }

    async fn delete_chat(&self, ws: &Arc<Workspace>, chat: &str) -> Result<()> {
        self.engine()?.delete_chat(ws, chat).await
    }

    fn notify_data(&self, _: &Workspace) -> Value {
        self.link.get().map_or(Value::Null, |facts| facts())
    }

    async fn workflows_on_geofence(&self, _: &Arc<Workspace>, event: &Value) -> Vec<Value> {
        self.workflows.upgrade().map_or_else(Vec::new, |workflows| workflows.on_geofence(event.at("label"), event.at("event"), event.at("at")))
    }

    fn stage_inbox_todos(&self, ws: &Arc<Workspace>, now: i64) -> bool {
        self.inbox.upgrade().is_some_and(|inbox| inbox.todos.stage_due(ws, now).is_some())
    }

    fn next_inbox_todo(&self, ws: &Workspace) -> Option<i64> {
        self.inbox.upgrade()?.todos.next_due(&ws.read())
    }

    fn may_use_credential(&self, ws: &Arc<Workspace>, state: &State, turn: &Arc<Turn>, bot: &str) -> bool {
        let Some(feature) = ws.get::<ToolsFeature>() else { return false };
        let ask = bk_tools::decide::Ask { bot, tool_name: "use_credential", tool: None, catalog: None, allow_multi_execute_outer: false, listing: None };
        let reads = bk_tools::tools::Reads { data: feature.tools.data(), state };
        bk_tools::prepare::with_scene(ws, state, turn, &bk_tools::decide::Task::of(turn), |scene| bk_tools::decide::evaluate(scene, &reads, &ask)).allowed
    }

    fn script_invocation(&self, ws: &Workspace, text: &str) -> Option<String> {
        if !bk_base::js::trim(text).starts_with('/') {
            return None;
        }
        let scripts = ws.scripts();
        let state = ws.read();
        let found = state.chats().iter().find_map(|chat| scripts.command_in(&state, chat, text))?;
        let name = found.filled("name")?;
        // The routine tool carries this value through to the review title. Keep the arguments so
        // the review covers the whole invocation, not only the command's name.
        Some(found.filled("args").map_or_else(|| name.to_owned(), |args| format!("{name} {args}")))
    }

    async fn ask_to_schedule(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, what: &str, mut about: Vec<String>) -> Result<bool> {
        let invocation = what.strip_prefix(SCRIPT_ASK).and_then(|text| text.strip_suffix('?')).ok_or_else(|| Error::new("Unknown script command."))?;
        let (name, args) = invocation.split_once(' ').unwrap_or((invocation, ""));
        let source = self.script_source.as_ref().ok_or_else(|| Error::new("This command's script can't be reviewed on this host."))?;
        let script = source(ws, name)?;
        let title = format!("{SCRIPT_ASK}{name}?");
        about.push(String::new());
        about.extend(invocation_lines(&Typed { name: name.to_owned(), args: args.to_owned() }, Some(&script)));
        if !Self::review(ws, turn, &title, &about.join("\n")).await? {
            return Ok(false);
        }
        if source(ws, name)? != script {
            return Err(Error::new("The script command changed. Review it again before scheduling it."));
        }
        check_turn(ws, turn)?;
        Ok(true)
    }

    async fn review_script(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, title: &str, detail: &str) -> Result<bool> {
        Self::review(ws, turn, title, detail).await
    }

    fn follow_up(&self, ws: &Arc<Workspace>, state: &mut State, held: &Arc<Turn>) -> Result<GoOn> {
        self.engine()?.follow_up(ws, state, held)
    }
}

#[async_trait]
impl SecureInputs for RoutineOutside {
    fn checked(&self, ws: &Workspace, bot: &str, input: &Value) -> Result<Value> {
        crate::routine_inputs::checked(&*self.hub()?, ws, &ws.read(), bot, input)
    }

    fn key_of(&self, _: &Workspace, id: &str) -> Option<(String, String)> {
        crate::routine_inputs::key_of(&*self.hub().ok()?, id)
    }

    fn approve(&self, ws: &Workspace, state: &State, chat: &str, bot: &str, entry: &Value, previous: Option<&Value>) -> Result<()> {
        crate::routine_inputs::approve(&*self.hub()?, ws, state, chat, bot, entry, previous)
    }

    async fn read(&self, ws: &Arc<Workspace>, chat: &str, entry: &Value) -> Result<String> {
        crate::routine_inputs::read(&*self.hub()?, ws, chat, entry).await
    }

    fn drop_grant(&self, _: &Workspace, chat: &str, bot: &str, entry: &Value) {
        if entry.at("scriptInput").is_null() {
            return;
        }
        let Some(hub) = self.secure.upgrade() else { return };
        let Some(grants) = &hub.grants else { return };
        // This is also called with the workspace state held, and after the chat was deleted.
        let chat = Chat { id: chat.into(), bot_id: bot.into(), ..Chat::default() };
        let binding = bk_routines::input::scope(&chat, entry);
        let tuple = json!({
            "botId": binding.bot_id, "credentialId": binding.credential_id,
            "destination": binding.destination, "operation": binding.operation, "level": "ask",
        });
        if let Err(error) = grants.lock().unwrap_or_else(|poison| poison.into_inner()).set_grant(&tuple) {
            tracing::warn!(%error, "a routine's input grant was not removed");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{future::Future, pin::Pin, task::Context};

    use bk_core::{Answer, Begin, BoxFuture, Headless, OWNER, Opening, Registry, Responder, ToolSource, Use};
    use bk_credentials::grants::{CredentialGrants, GrantsOptions};
    use bk_engine::Harness;
    use bk_proto::RpcError;
    use bk_routines::{routines::Routines, tools::RoutineTools};
    use bk_state::{Bot, Message, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct NoHarness;

    impl Harness for NoHarness {
        fn call(&self, method: &'static str, _: Value, _: CancellationToken) -> BoxFuture<std::result::Result<Value, RpcError>> {
            panic!("unexpected harness call {method}");
        }
    }

    struct World {
        ws: Arc<Workspace>,
        turn: Arc<Turn>,
        _dir: tempfile::TempDir,
    }

    fn world() -> World {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .unwrap();
        let turn = next_turn(&ws);
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
            let mut chat = Chat { id: "chat".into(), bot_id: "bot".into(), ..Chat::default() };
            chat.messages.push(Message {
                role: "user".into(),
                text: Some("Summarize the result".into()),
                time: Some(11),
                run_id: Some("run".into()),
                ..Message::default()
            });
            state.push_chat(chat);
            state.add_run(Run {
                id: "run".into(),
                chat_id: "chat".into(),
                bot_id: Some("bot".into()),
                time: 10,
                status: "Working".into(),
                extra: Map::from_iter([("recovery".into(), json!({"extra": "Script output"}))]),
                ..Run::default()
            });
            assert!(ws.active.begin(&mut state, &turn));
        }
        World { ws, turn, _dir: dir }
    }

    fn next_turn(ws: &Arc<Workspace>) -> Arc<Turn> {
        Turn::new(ws, Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() })
    }

    #[tokio::test]
    async fn only_an_enabled_private_watch_can_wake_the_shared_routine_clock() {
        for enabled in [false, true] {
            let World { ws, turn: _, _dir } = world();
            let mut registry = Registry::default();
            let following = bk_following::install(
                &ws,
                &mut registry,
                bk_following::Options { enabled: Some(enabled), upkeep: crate::reviewer::Reviewer::new(&ws), exclusions: None, keep: Default::default() },
            );
            let outside = RoutineOutside::new(Weak::new(), Weak::new()).with_following(&following);
            assert_eq!(outside.next_private_job(&ws), None);
            let later = bk_base::now_ms() + 3_600_000;
            let host_id = ws.read().key(bk_following::matters::FIELD).at("hostId").clone();
            let result = following
                .mutate(
                    &ws,
                    &json!({
                        "version":1, "hostId":host_id, "type":"track",
                        "idempotencyKey":"fixture", "expectedRevision":0, "botId":"bot", "sourceId":"chat:chat:11",
                        "title":"Receipt", "next":"Check the statement", "nextCheckAt":later,
                    }),
                )
                .unwrap();
            assert_eq!(result.text("status"), Some(if enabled { "applied" } else { "unsupported" }));
            assert_eq!(outside.next_private_job(&ws), enabled.then_some(later));
            assert_eq!(outside.run_private_jobs(&ws, later - 1).await, 0);
            assert_eq!(outside.run_private_jobs(&ws, later).await, usize::from(enabled));
            assert_eq!(outside.run_private_jobs(&ws, later).await, 0);
            ws.closing().cancel();
            assert_eq!(outside.next_private_job(&ws), None);
            assert_eq!(outside.run_private_jobs(&ws, i64::MAX).await, 0);
        }
    }

    fn raised(ws: &Workspace, request: Pin<&mut impl Future>) -> Value {
        assert!(request.poll(&mut Context::from_waker(std::task::Waker::noop())).is_pending());
        let cards = ws.asks.views();
        assert_eq!(cards.len(), 1);
        assert!(cards[0].yes("review"));
        cards.into_iter().next().unwrap()
    }

    fn respond(ws: &Arc<Workspace>, card: &Value, response: Value) -> Result<Value> {
        let person = Responder { person: OWNER.into(), local: true, human: true, device: None };
        ws.asks.respond(ws, card.text("id").unwrap(), response, &person)
    }

    #[tokio::test]
    async fn review_requires_reading_and_honors_denial_and_dismissal() {
        let World { ws, turn, _dir } = world();
        let outside = RoutineOutside::new(Weak::new(), Weak::new());
        for action in ["deny", "cancel", "approve"] {
            let request = outside.review_script(&ws, &turn, "Review a routine", "Script:\nprintf 'reviewed'");
            tokio::pin!(request);
            let card = raised(&ws, request.as_mut());
            assert_eq!(card.text("detail"), Some("Script:\nprintf 'reviewed'"));
            assert!(respond(&ws, &card, json!({"action": "approve"})).is_err());
            respond(&ws, &card, json!({"action": action, "reviewed": true})).unwrap();
            assert_eq!(request.await.unwrap(), action == "approve");
            assert!(ws.asks.views().is_empty());
        }
    }

    #[tokio::test]
    async fn routine_create_writes_nothing_after_refusal_or_a_stale_approval() {
        let World { ws, turn, _dir } = world();
        let outside = Arc::new(RoutineOutside::new(Weak::new(), Weak::new()));
        let tools = RoutineTools::new(Routines::new(outside));
        let tool = tools.tools(&ws, &turn).into_iter().find(|tool| tool.name == "routine_create").unwrap();
        let used = Use {
            ws: ws.clone(),
            turn: turn.clone(),
            call_id: "create".into(),
            args: json!({"name": "Daily status", "cadence": "daily", "time": "09:00", "timezone": "UTC", "script": "printf 'ready'"}),
            cancel: turn.cancel.child_token(),
        };
        let refused = tool.run(used.clone());
        tokio::pin!(refused);
        let card = raised(&ws, refused.as_mut());
        respond(&ws, &card, json!({"action": "deny"})).unwrap();
        assert_eq!(refused.await.unwrap(), Answer::Text("The person declined.".into()));
        assert!(Routines::list(&ws.read(), None).is_empty());

        let request = tool.run(used);
        tokio::pin!(request);
        let card = raised(&ws, request.as_mut());
        respond(&ws, &card, json!({"action": "approve", "reviewed": true})).unwrap();
        let replacement = next_turn(&ws);
        assert!(ws.active.hand_on(&mut ws.write(), &turn, &replacement));
        assert_eq!(request.await.unwrap_err().message(), "This turn has ended.");
        assert!(ws.active.is(&replacement));
        assert!(Routines::list(&ws.read(), None).is_empty());
    }

    #[tokio::test]
    async fn with_approve_all_a_script_routine_is_saved_with_no_card() {
        let World { ws, turn, _dir } = world();
        ws.write().settings_mut().put("approval", "all");
        let outside = Arc::new(RoutineOutside::new(Weak::new(), Weak::new()).with_script_source(|_, _| Ok("echo deploying".into())));
        let tools = RoutineTools::new(Routines::new(outside.clone())).tools(&ws, &turn);
        let run = |name: &str, args: Value| {
            let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: name.into(), args, cancel: turn.cancel.child_token() };
            tools.iter().find(|tool| tool.name == name).unwrap().run(used)
        };
        let made = run("routine_create", json!({"name": "Daily status", "cadence": "daily", "time": "09:00", "timezone": "UTC", "script": "printf 'ready'"}));
        let made = match made.await.unwrap() {
            Answer::Text(text) => serde_json::from_str(&text).unwrap(),
            Answer::Whole(made) | Answer::Json(made) => made,
        };
        assert_eq!(made.text("script"), Some("printf 'ready'"));
        run("routine_update", json!({"id": made.at("id"), "script": "echo changed"})).await.unwrap();
        assert_eq!(Routines::list(&ws.read(), None)[0].1.text("script"), Some("echo changed"));
        // As with a routine that types a script command.
        assert!(outside.ask_to_schedule(&ws, &turn, "Let a routine run the script command /deploy now?", vec![]).await.unwrap());
        assert!(ws.asks.views().is_empty(), "no card");

        // Someone else's message in the same chat is still asked.
        let author = Some(Map::from_iter([("memberId".into(), "sam".into())]));
        let theirs = Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() };
        let theirs = Turn::new(&ws, Begin { sender: bk_core::Sender { author, ..Default::default() }, ..theirs });
        assert!(ws.active.hand_on(&mut ws.write(), &turn, &theirs));
        let request = outside.review_script(&ws, &theirs, "Review", "Script");
        tokio::pin!(request);
        let card = raised(&ws, request.as_mut());
        respond(&ws, &card, json!({"action": "deny"})).unwrap();
        assert!(!request.await.unwrap());
    }

    #[tokio::test]
    async fn stopping_the_turn_removes_the_review_card() {
        let World { ws, turn, _dir } = world();
        let outside = RoutineOutside::new(Weak::new(), Weak::new());
        let request = outside.review_script(&ws, &turn, "Review", "Script");
        tokio::pin!(request);
        let card = raised(&ws, request.as_mut());
        turn.cancel.cancel();
        assert!(request.await.is_err());
        assert!(ws.asks.views().is_empty());
        assert!(respond(&ws, &card, json!({"action": "approve", "reviewed": true})).is_err());
    }

    #[tokio::test]
    async fn schedule_review_shows_the_command_and_refuses_a_changed_script() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let World { ws, turn, _dir } = world();
        let changed = Arc::new(AtomicBool::new(false));
        let script_changed = changed.clone();
        let absent = RoutineOutside::new(Weak::new(), Weak::new());
        let title = "Let a routine run the script command /refresh a b?";
        assert!(absent.ask_to_schedule(&ws, &turn, title, vec![]).await.is_err());
        assert!(ws.asks.views().is_empty());
        let outside = absent.with_script_source(move |_, name| {
            assert_eq!(name, "refresh");
            Ok(if script_changed.load(Ordering::Relaxed) { "printf 'changed'\n" } else { "printf 'reviewed'\n" }.into())
        });
        for change in [false, true] {
            let request = outside.ask_to_schedule(&ws, &turn, title, vec!["Routine: Daily update".into()]);
            tokio::pin!(request);
            let card = raised(&ws, request.as_mut());
            let detail = card.text("detail").unwrap();
            assert!(detail.starts_with("Routine: Daily update\n"));
            assert!(detail.contains("\"a b\""));
            assert!(detail.ends_with("printf 'reviewed'\n"));
            changed.store(change, Ordering::Relaxed);
            respond(&ws, &card, json!({"action": "approve", "reviewed": true})).unwrap();
            match change {
                false => assert!(request.await.unwrap()),
                true => assert!(request.await.unwrap_err().message().contains("changed")),
            }
        }
    }

    #[test]
    fn follow_up_hands_over_the_same_run_with_the_callers_state() {
        let World { ws, turn, _dir } = world();
        let engine = TurnEngine::new(&ws, Arc::new(NoHarness));
        let outside = RoutineOutside::new(Arc::downgrade(&engine), Weak::new());
        let mut state = ws.write();
        let _start = outside.follow_up(&ws, &mut state, &turn).unwrap();
        let active = ws.active.get("chat").unwrap();
        assert!(!Arc::ptr_eq(&active, &turn));
        assert_eq!(active.run_id, turn.run_id);
        assert_eq!(state.run(&active.run_id).unwrap().extra.at("recovery").text("extra"), Some("Script output"));
        assert!(outside.follow_up(&ws, &mut state, &turn).is_err());
        assert!(ws.active.is(&active));
    }

    #[test]
    fn clearing_scopes_and_input_grant_leaves_unrelated_grants() {
        let World { ws, turn: _, _dir } = world();
        let mut registry = Registry::default();
        bk_tools::install(&ws, &mut registry);
        let policies = bk_tools::data::Data::new(ws.store().clone());
        for id in ["chat", "42", "other"] {
            policies.set_scope_policy("routine", id, "composio", Some("off"), 1).unwrap();
        }
        let mut hub = Hub::new(Arc::new(bk_secure::inputs::SecureInputs::new()));
        let grants = Arc::new(std::sync::Mutex::new(CredentialGrants::new(GrantsOptions::default())));
        hub.grants = Some(grants.clone());
        let hub = Arc::new(hub);
        let outside = RoutineOutside::new(Weak::new(), Arc::downgrade(&hub));

        let chat = ws.read().chat("chat").unwrap().clone();
        let entry = json!({"id": 42, "script": "old", "scriptInput": {"credentialId": "key", "url": "https://example.org/input"}});
        let changed = json!({"id": 42, "script": "new", "scriptInput": entry.at("scriptInput")});
        let tuple = |entry| {
            let binding = bk_routines::input::scope(&chat, entry);
            json!({"botId": binding.bot_id, "credentialId": binding.credential_id, "destination": binding.destination,
                "operation": binding.operation, "level": "always"})
        };
        let (old, new) = (tuple(&entry), tuple(&changed));
        for grant in [&old, &new] {
            grants.lock().unwrap().set_grant(grant).unwrap().unwrap();
        }
        outside.clear_tool_scopes(&ws, "chat", Some(42));
        for id in ["chat", "42"] {
            assert!(policies.scope_policy("routine", id).as_object().unwrap().is_empty());
        }
        assert_eq!(policies.scope_policy("routine", "other").at("composio").text("scope"), Some("off"));
        {
            let _state = ws.write();
            outside.secure_inputs().drop_grant(&ws, "chat", "bot", &entry);
        }
        let mut grants = grants.lock().unwrap();
        assert!(grants.lookup(&old).unwrap().is_none());
        assert!(grants.lookup(&new).unwrap().is_some());
    }
}
