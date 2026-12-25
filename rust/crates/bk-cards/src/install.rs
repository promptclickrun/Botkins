//! Puts the cards in the host: the services other crates ask for, the traits of `bk-core` they answer
//! (`Surfaces`, `Artifacts`), the tools of the bots, what the apps are shown (`artifacts`), and the calls of
//! `runtime.mjs` that belong to cards, views, side panes, files and link previews.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bk_base::{Error, Json, Result, Value, js, json, now_ms, refuse};
use bk_core::{BoxFuture, Call, Feature, Registry, Sent, Surfaces, Tool, ToolSource, Turn, Workspace};
use bk_state::{Run, State};
use parking_lot::Mutex;

use crate::a2ui_host::{A2ui, Outcome};
use crate::apps::Apps;
use crate::artifact_events::ArtifactEvents;
use crate::artifact_files::{chunk, file_details, open_chat_path, thumbnail};
use crate::artifacts::{Artifacts, Ctx};
use crate::frames::Frames;
use crate::link_preview::{HttpFetch, LinkPreviews};
use crate::seams::Seams;
use crate::sidepane::SidePane;
use crate::surfaces;

/// One answer from a frame every five seconds, six a minute in all.
const ANSWER_GAP_MS: i64 = 5_000;
const ANSWERS_PER_MINUTE: usize = 6;
/// After a No, the same view stays quiet for a minute.
const LINK_QUIET_MS: i64 = 60_000;

/// What the host keeps for cards, views, apps, side panes and files. Give it to whatever needs more than a call.
pub struct Cards {
    /// The cards of a chat, and what a person does with them.
    pub a2ui: Arc<A2ui>,
    /// Custom views (html blocks).
    pub frames: Arc<Frames>,
    /// Small apps in their own windows.
    pub apps: Arc<Apps>,
    /// The panels beside a chat.
    pub side_pane: Arc<SidePane>,
    /// Link previews.
    pub previews: Arc<LinkPreviews>,
    /// The files chats show.
    pub artifacts: Arc<Artifacts>,
    /// What keeps that index up to date.
    pub events: Arc<ArtifactEvents>,
    answers: Mutex<HashMap<String, i64>>,
    quiet: Mutex<HashMap<String, i64>>,
    asking: AtomicBool,
}

/// Puts cards in the host with none of the other features around them.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Result<Arc<Cards>> {
    install_with(ws, registry, Seams::default())
}

/// Puts cards in the host, with what the features around them give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, seams: Seams) -> Result<Arc<Cards>> {
    let artifacts = Arc::new(Artifacts::new(ws)?);
    let events = Arc::new(ArtifactEvents::new(artifacts.clone(), seams.clone()));
    let a2ui = Arc::new(A2ui::new(seams.clone()));
    let frames = Arc::new(Frames::new(ws.dir()));
    let me = Arc::new(Cards {
        a2ui: a2ui.clone(),
        frames: frames.clone(),
        apps: Arc::new(Apps::new(ws.dir())),
        side_pane: Arc::new(SidePane::new(None, seams.checkout.clone())),
        previews: Arc::new(LinkPreviews::new(Arc::new(HttpFetch::new()))),
        artifacts: artifacts.clone(),
        events: events.clone(),
        answers: Mutex::new(HashMap::new()),
        quiet: Mutex::new(HashMap::new()),
        asking: AtomicBool::new(false),
    });
    ws.services.put(frames);
    ws.services.put(me.apps.clone());
    ws.services.put(me.side_pane.clone());
    ws.services.put(me.previews.clone());
    ws.services.put(artifacts);
    ws.services.put(a2ui.clone());
    ws.services.put(me.clone());
    ws.put_artifacts(events);
    ws.put_surfaces(a2ui);
    ws.add_feature(me.clone());
    registry.tools(Arc::new(CardTools { cards: me.clone() }));
    registry.adds("dismissedCards", |sending| crate::dismiss::told(sending.ws, sending.bot, &sending.turn.chat_id));
    me.register(registry);
    Ok(me)
}

impl Surfaces for A2ui {
    fn attach(&self, state: &mut State, chat: &str, run: &str, bot: Option<&str>, from: usize) {
        if let Some((chat, run)) = state.chat_and_run_mut(chat, run) {
            surfaces::attach_run_surfaces(chat, run, bot, from);
            surfaces::attach_legacy_cards(chat, run, bot, from);
        }
    }

    fn are_pending(&self, run: &Run) -> bool {
        surfaces::has_pending(run) || !run.extra.list("cards").is_empty()
    }
}

impl Feature for Cards {
    fn start(&self, ws: &Arc<Workspace>) {
        {
            let mut state = ws.write();
            self.frames.start(&mut state);
            self.frames.recover_all_pending_rollbacks(&mut state);
            self.apps.start(&mut state);
        }
        self.events.restore(ws);
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, state: &mut State, chats: &[String]) {
        self.apps.remove_chats(state, chats);
        // The pages a chat's cards showed go with it.
        for chat in chats {
            self.frames.remove_owner(state, &format!("chat:{chat}"), &[]);
            self.artifacts.pages().versions.forget_chat(chat);
        }
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.frames.close_all();
        Box::pin(async {})
    }
}

/// The tools of cards, apps and side panes.
struct CardTools {
    cards: Arc<Cards>,
}

impl ToolSource for CardTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let state = ws.read();
        // A panel's refresh only updates its panel.
        let panel = turn.run(&state, |run| run.panel_id.as_deref().is_some_and(|panel| !panel.is_empty())).unwrap_or(false);
        let mut tools = self.cards.a2ui.tools(panel);
        if !panel {
            tools.extend(self.cards.apps.tools());
            tools.extend(self.cards.side_pane.tools(&state, turn));
            tools.push(crate::page_check::tool(&self.cards));
        }
        tools
    }
}

/// Watches a turn an action started, so a failure is logged and not lost.
fn follow(sent: Option<Sent>) {
    let Some(sent) = sent else { return };
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(async move {
            if let Err(error) = sent.finished().await {
                tracing::error!("Workspace turn: {}", error.message());
            }
        });
    }
}

fn actor_of(call: &Call) -> String {
    match call.caller.member() {
        Some(member) => format!("member:{member}"),
        None => "owner".to_owned(),
    }
}

/// What a call answers, with the turn it started watched in the background.
fn answered(outcome: Result<Outcome>) -> Result<Value> {
    let outcome = outcome?;
    follow(outcome.sent);
    Ok(outcome.answer)
}

fn only_owner_device(call: &Call, refusal: &str) -> Result<()> {
    let by_a_screen_only = call.caller.device.as_ref().is_some_and(|device| device.kind == "gadget" || device.kind == "browser");
    if !call.caller.is_owner() || by_a_screen_only {
        refuse!("{refusal}");
    }
    Ok(())
}

fn href(raw: &Value) -> Result<url::Url> {
    url::Url::parse(&js::string(raw)).map_err(|_| Error::new("Invalid URL"))
}

impl Cards {
    fn register(self: &Arc<Self>, registry: &mut Registry) {
        macro_rules! call {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.call($name, move |$call| {
                    let $me = $me.clone();
                    async move { $body }
                });
            }};
        }
        macro_rules! answer {
            ($name:literal, |$me:ident, $call:ident| $body:expr) => {{
                let $me = self.clone();
                registry.answer($name, move |$call| {
                    let $me = &$me;
                    $body
                });
            }};
        }

        // ── cards ──

        call!("chat.cardAction", |me, call| {
            let chat = call.args.string(0);
            if call.args.text(2) == Some("a2ui") {
                if !call.caller.is_owner() {
                    refuse!("Only the owner can use this card action.");
                }
                let given = call.args.at(3);
                let mut payload = given.as_object().cloned().unwrap_or_default();
                let named = call.args.at(1).as_str().map(js::trim).filter(|target| !target.is_empty());
                if let (Some(target), false) = (named, given.truthy("surfaceId")) {
                    payload.insert("surfaceId".into(), Value::from(target));
                }
                return answered(me.a2ui.action(&call.ws, &chat, &Value::Object(payload), "owner"));
            }
            answered(me.a2ui.card_action(&call.ws, &chat, call.args.at(1), &js::string(call.args.at(2)), &actor_of(&call)))
        });
        call!("chat.a2uiAction", |me, call| {
            let payload = call.args.at(1);
            if payload.at("name").as_str().map(js::trim) == Some("payment_wallet") {
                only_owner_device(&call, "Only the owner can review Wallet purchases from a phone or computer.")?;
            }
            answered(me.a2ui.action(&call.ws, &call.args.string(0), payload, &actor_of(&call)))
        });
        call!("chat.a2uiFunction", |me, call| {
            // What waits for the bot's answer is not needed here: the turn the call started is watched.
            let outcome = me.a2ui.function(&call.ws, &call.args.string(0), call.args.at(1), &actor_of(&call))?;
            follow(outcome.sent);
            Ok(outcome.answer)
        });
        call!("chat.a2uiPatchData", |me, call| me.a2ui.patch_data(&call.ws, &call.args.string(0), call.args.at(1), &actor_of(&call)));

        // ── views and apps ──

        answer!("frameAnswer", |me, call| me.frame_answer(call));
        call!("frameOpenLink", |me, call| me.frame_open_link(&call).await);
        call!("openLink", |_me, call| {
            let target = href(call.args.at(0))?;
            if !["http", "https"].contains(&target.scheme()) {
                refuse!("Unsupported link");
            }
            call.ws.host.open_external(target.as_str()).await?;
            Ok(Value::Null)
        });
        answer!("frames.page", |me, call| {
            let state = call.ws.read();
            let id = call.args.text(0).unwrap_or_default();
            Ok(json!({"html": me.frames.html(&state, id)?, "data": me.frames.data(&state, id)?}))
        });
        answer!("frames.chatFor", |_me, call| {
            let state = call.ws.read();
            Ok(Frames::chat_for(&state, call.args.text(0).unwrap_or_default())?.map_or(Value::Null, Value::from))
        });
        answer!("sidePane", |me, call| {
            let panel = Some(call.args.at(2)).filter(|panel| !panel.is_null()).map(js::string);
            me.side_pane.act(&call.ws, &call.args.string(0), &call.args.string(1), panel.as_deref())?;
            Ok(Value::Null)
        });

        // ── files ──

        registry.show("artifacts", &["artifacts"], {
            let me = self.clone();
            move |_, _| json!({ "revision": me.artifacts.revision() })
        });
        {
            let me = self.clone();
            registry.work("artifacts.list", move |call| {
                let listed = {
                    let state = call.ws.read();
                    me.artifacts.list(&Ctx { ws: &call.ws, state: &state }, call.args.at(0))
                };
                me.artifacts.flush(&call.ws);
                listed
            });
        }
        {
            let me = self.clone();
            registry.work("artifacts.read", move |call| {
                let read = {
                    let state = call.ws.read();
                    me.artifacts.read(&Ctx { ws: &call.ws, state: &state }, call.args.text(0).unwrap_or_default(), given(call, 1), call.caller.member())
                };
                me.artifacts.flush(&call.ws);
                read
            });
        }
        {
            let me = self.clone();
            registry.work("artifacts.saveMarkdown", move |call| {
                only_owner_device(call, "Only the owner can save Markdown from a phone or computer.")?;
                let saved = {
                    let state = call.ws.read();
                    me.artifacts.save_markdown(&Ctx { ws: &call.ws, state: &state }, call.args.text(0).unwrap_or_default(), given(call, 1))
                };
                me.artifacts.flush(&call.ws);
                saved
            });
        }
        {
            let me = self.clone();
            registry.work("artifacts.resolve", move |call| {
                let resolved = {
                    let state = call.ws.read();
                    me.artifacts.resolve(&Ctx { ws: &call.ws, state: &state }, call.args.at(0), call.caller.member())
                };
                me.artifacts.flush(&call.ws);
                resolved
            });
        }
        call!("artifacts.thumbnail", |me, call| {
            me.artifacts.thumbnail(&call.ws, call.args.text(0).unwrap_or_default(), given(&call, 1), call.caller.member()).await
        });
        answer!("inspectChatPaths", |_me, call| {
            let Some(paths) = call.args.at(0).as_array().filter(|paths| paths.len() <= 20) else { refuse!("Check up to 20 paths.") };
            Ok(Value::Array(paths.iter().map(|path| path.as_str().and_then(file_details).map_or(Value::Null, |info| Value::Object(info.public()))).collect()))
        });
        call!("openChatPath", |_me, call| {
            // Left out, the file is opened; anything else that is no word of the two is refused.
            let action = call.args.0.get(1).map_or(Some("open"), Value::as_str).unwrap_or_default().to_owned();
            open_chat_path(&*call.ws.host, call.args.text(0).unwrap_or_default(), &action).await?;
            Ok(Value::Null)
        });
        call!("thumbnailChatPath", |_me, call| {
            let Some(info) = call.args.text(0).and_then(file_details) else { return Ok(Value::Null) };
            let size = Some(call.args.at(1)).filter(|size| !size.is_null()).cloned().unwrap_or(json!(160));
            thumbnail(&info, &size, &*call.ws.host).await
        });
        answer!("previewChatPath", |_me, call| {
            let Some(info) = call.args.text(0).and_then(file_details) else { refuse!("This file or folder is unavailable.") };
            let mut artifact = info.public();
            artifact.insert("id".into(), Value::from(info.path.as_str()));
            artifact.insert("botId".into(), Value::from(""));
            artifact.insert("source".into(), Value::from("tool"));
            artifact.insert("time".into(), Value::from(0));
            chunk(&info, &Value::Object(artifact), given(call, 1))
        });

        // ── link previews ──

        call!("linkPreview", |me, call| {
            if !call.ws.read().settings().truthy("linkPreviews") {
                return Ok(Value::Null);
            }
            Ok(me.previews.preview(&Value::from(js::string(call.args.at(0)))).await.unwrap_or(Value::Null))
        });
    }

    /// A view hands text to its chat's message box, where the person reviews and sends it.
    fn frame_answer(&self, call: &Call) -> Result<Value> {
        let id = call.args.string(0);
        let text = match call.args.at(1) {
            Value::String(text) if !js::trim(text).is_empty() => text.as_str(),
            _ => refuse!("Send a non-empty answer."),
        };
        // Answers become ordinary message text: never a command.
        if js::trim_start(text).starts_with('/') {
            refuse!("An answer can't start with a slash command.");
        }
        let now = now_ms();
        let (panel, chat, own) = {
            let state = call.ws.read();
            let panel = Frames::panel_of(&state, &id)?;
            let chat = Frames::chat_for(&state, &id)?;
            if panel.is_none() && chat.is_none() {
                refuse!("This view's chat no longer exists.");
            }
            let own =
                panel.is_some() && chat.as_deref().is_some_and(|chat| state.chat(chat).is_none_or(|chat| chat.created_by.as_deref().is_none_or(str::is_empty)));
            (panel, chat, own)
        };
        {
            let mut answers = self.answers.lock();
            let recent = answers.values().filter(|time| now - **time < 60_000).count();
            if now - answers.get(&id).copied().unwrap_or(0) < ANSWER_GAP_MS || recent >= ANSWERS_PER_MINUTE {
                refuse!("Wait a moment before sending another answer.");
            }
            answers.insert(id, now);
        }
        let text = js::head(text, 32_000);
        let sent = match &panel {
            Some(panel) => {
                let mut fields = bk_base::Map::new();
                fields.insert("panelId".into(), panel.at("id").clone());
                if let Some(space) = panel.get("spaceId") {
                    fields.insert("spaceId".into(), space.clone());
                }
                if let (true, Some(chat)) = (own, &chat) {
                    fields.insert("chatId".into(), Value::from(chat.as_str()));
                }
                fields.insert("text".into(), Value::from(text));
                Value::Object(fields)
            }
            None => json!({"chatId": chat, "text": text}),
        };
        call.ws.host.window_send("prefill", sent);
        Ok(Value::Null)
    }

    /// A view asks to open a web page: the person decides, one question at a time.
    async fn frame_open_link(&self, call: &Call) -> Result<Value> {
        let id = call.args.string(0);
        let (frame, bot) = {
            let state = call.ws.read();
            let frame = Frames::get(&state, &id)?;
            let bot = state.bots().iter().find(|bot| Some(bot.id.as_str()) == frame.text("botId")).map(|bot| bot.name.clone());
            (frame, bot)
        };
        let _ = frame;
        let url = match call.args.at(1) {
            Value::String(url) if bk_base::js::after(url, "http://").or_else(|| bk_base::js::after(url, "https://")).is_some() => url.as_str(),
            _ => refuse!("Only web links can be opened."),
        };
        // What is shown is exactly what is opened.
        let target = href(&Value::from(url))?.to_string();
        let now = now_ms();
        if self.asking.load(Ordering::SeqCst) || now < self.quiet.lock().get(&id).copied().unwrap_or(0) {
            return Ok(Value::Bool(false));
        }
        if self.asking.swap(true, Ordering::SeqCst) {
            return Ok(Value::Bool(false));
        }
        let _reset = Reset(&self.asking);
        let detail = if js::len(&target) > 600 { format!("{}… ({} characters)", js::head(&target, 600), js::len(&target)) } else { target.clone() };
        let response = call
            .ws
            .host
            .ask(json!({
                "type": "question",
                "buttons": ["Open in browser", "Cancel"],
                "defaultId": 1,
                "cancelId": 1,
                "message": format!("A view from {} wants to open a web page.", bot.as_deref().unwrap_or("a bot")),
                "detail": detail,
            }))
            .await?;
        if response == 0 {
            call.ws.host.open_external(&target).await?;
        } else {
            self.quiet.lock().insert(id, now_ms() + LINK_QUIET_MS);
        }
        Ok(Value::Bool(response == 0))
    }
}

/// Lets the next question be asked, however the last one ended.
struct Reset<'a>(&'a AtomicBool);

impl Drop for Reset<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// An options argument, or none when it is missing or null.
fn given(call: &Call, index: usize) -> Option<&Value> {
    Some(call.args.at(index)).filter(|options| !options.is_null())
}
