//! A call of a paired device: whether its person may make it, what of it is theirs to say, who does
//! it, and what of the answer they may see.
//!
//! The rules are all in `bk-team` and the shapes of the calls in `bk-methods`. Here they are asked in
//! the order the JavaScript link asks them, so the same call gets the same refusal.
//!
//! Follows `rpc`, `dispatch` and `dispatchChecked` in desktop/desktop/link/server.mjs.

use std::{collections::HashMap, panic::AssertUnwindSafe, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse};
use bk_core::{BoxFuture, Call, Caller, Device, OWNER, Workspace, ai_sharing, aside};
use bk_engine::TurnEngine;
use bk_methods::{
    context::{Context, Uploads},
    device_call::{Backend, Step, Target, device_call},
    folders::FolderGate,
    methods::{MEMBER_CATALOG_ADD, is_remote_method},
    remote::remote_args,
};
use bk_state::{Doc, Docs};
use bk_team::{
    authorize::{authorize, member_in_chat, member_request},
    filter::{filter_parts, without_proactive_alerts},
    roles::{page_allowed, role_of_member},
    space_rules::{panel_of_frame, space_can},
    task_roles::{TaskContext, member_can_access_task},
    team_events::operation,
    work::{is_geofence_routine_chat, member_page, member_tree, member_workflows},
};
use futures_util::FutureExt;
use tokio_util::sync::CancellationToken;

use crate::{
    found::{Found, names},
    member::{everybodys_flags, own_preferences, view_after},
    session::Session,
    side::{Principal, Side},
    summaries::{CHAT_PAGE, Looks},
    sync::{Asking, LinkSync, Push, Via},
};

/// Large things on their way slow a reply on the same way down.
const BULK: [&str; 7] =
    ["artifacts.read", "link.device.file", "exportChatText", "exportChatPdf", "exportChatDocx", "link.upload", "botMemoryImportUploadChunk"];
/// The calls that make a chat and answer its id.
const MAKES_CHAT: [&str; 6] = ["createChat", "createGroupChat", "createTopicChannel", "forkChat", "startProjectChat", "projectChat"];
const MAX_FRAME_HTML: usize = 300_000;
const MAX_FRAME_DATA: usize = 200_000;
/// The longest sentence of an error.
const MAX_ERROR: usize = 600;

const GONE_VIEW: &str = "This view no longer exists.";

/// The arguments of a call with the saved credentials put in where it names one, and what they are:
/// nothing of them goes back to a device.
#[derive(Default)]
pub struct Filled {
    pub args: Vec<Value>,
    pub secrets: Vec<String>,
}

/// What a call needs of the Link's own side, beside what a device is shown.
pub trait Desk: Side {
    /// Writes what was done in the team's log.
    fn audit(&self, person: &str, what: &str, about: Option<&str>);
    /// Keeps a member's own view of the bots and chats.
    fn keep_view(&self, member: &str, view: Value) -> Result<()>;
    /// A member chose anew whether bots answer their reactions at once.
    fn reactions_chosen(&self, _member: &str) {}
    /// Puts saved credentials in at the places of a call that take one, and refuses them elsewhere.
    fn fill_in(&self, method: &str, args: Vec<Value>) -> BoxFuture<Result<Filled>>;
    fn uploads(&self) -> Option<Arc<dyn Uploads>> {
        None
    }
    /// Whether a line of a voice call is said by the voice that this device runs in this chat.
    fn owns_voice_line(&self, _device: &str, _member: Option<&str>, _args: &[Value]) -> bool {
        false
    }
    /// A custom view as its bot wrote it, and its data. Nothing when it is gone.
    fn frame(&self, _id: &str) -> Option<(String, Value)> {
        None
    }
    /// The chat a view's answer goes to.
    fn frame_chat(&self, _id: &str) -> Option<String> {
        None
    }
    /// A call about a space was answered: what is kept beside the spaces follows.
    fn space_called(&self, _person: &str, _method: &str, _args: &[Value], _answer: &Value) -> Result<()> {
        Ok(())
    }
    /// A space's content as a person is sent it.
    fn space_content(&self, _principal: &Principal, answer: Value) -> Value {
        answer
    }
    /// A chat was deleted: its invitations and everyone's marks on it go too.
    fn chat_deleted(&self, _chat: &str) {}
    /// A person sent what they were typing.
    fn stops_typing(&self, _chat: &str, _person: &str) {}
    /// Forgets the device, which asked for it itself. It has its answer first.
    fn unpair(&self, _device: &str) {}
    /// The folders a device may name.
    fn folders(&self) -> Arc<Folders>;
}

/// Which folders of this computer a device may name, as the folder browser shows them.
pub struct Folders {
    pub home: String,
    pub allowed: Box<dyn Fn(Value) -> BoxFuture<Result<bk_methods::folders::AllowedFolder>> + Send + Sync>,
}

impl FolderGate for Folders {
    fn home(&self) -> String {
        self.home.clone()
    }

    fn platform(&self) -> &str {
        if cfg!(target_os = "macos") {
            "darwin"
        } else if cfg!(windows) {
            "win32"
        } else {
            "linux"
        }
    }

    fn allowed(&self, path: &Value) -> impl Future<Output = Result<bk_methods::folders::AllowedFolder>> + Send {
        (self.allowed)(path.clone())
    }
}

tokio::task_local! {
    static CAME: (Via, String);
}

/// How the call of a device that is being made now came. Nothing outside of one.
pub fn came_by() -> Option<Via> {
    CAME.try_with(|(via, _)| *via).ok()
}

/// The session of the call that is being made now.
pub fn session_of_call() -> Option<String> {
    CAME.try_with(|(_, session)| session.clone()).ok()
}

/// A call as it came.
pub struct Came {
    pub session: Arc<Session>,
    pub seq: Option<u64>,
    pub via: Via,
    /// Fires when nobody waits for the answer any more.
    pub gone: CancellationToken,
    /// The way a follow is sent what is new, when there is one.
    pub push: Option<Arc<dyn Push>>,
}

pub struct Dispatch {
    ws: Arc<Workspace>,
    engine: Arc<TurnEngine>,
    sync: Arc<LinkSync>,
    desk: Arc<dyn Desk>,
}

/// What becomes of a member's call before it is made.
enum Theirs {
    /// It is made with these arguments.
    Made(Vec<Value>),
    /// It is done: only their own view changed.
    Done,
}

impl Dispatch {
    pub fn new(ws: Arc<Workspace>, engine: Arc<TurnEngine>, sync: Arc<LinkSync>, desk: Arc<dyn Desk>) -> Arc<Self> {
        Arc::new(Self { ws, engine, sync, desk })
    }

    /// Answers a call as the device reads it: `{ "r": answer }` or `{ "e": { message, status? } }`.
    pub async fn answer(self: &Arc<Self>, came: Came, method: &str, args: Vec<Value>) -> String {
        let bulk = BULK.contains(&method);
        if bulk {
            came.session.watch.lock().bulk_in_flight += 1;
            *self.sync.bulk.lock() += 1;
        }
        let session = came.session.clone();
        // A fault in one call is that call's: the device is told, and goes on.
        let calling = CAME.scope((came.via, came.session.id.clone()), self.call(came, method, args));
        let answered = AssertUnwindSafe(calling).catch_unwind().await.unwrap_or_else(|_| Err(Error::system("the call panicked")));
        if bulk {
            let mut watch = session.watch.lock();
            watch.bulk_in_flight = watch.bulk_in_flight.saturating_sub(1);
            watch.last_bulk = Some(now_ms());
            let mut all = self.sync.bulk.lock();
            *all = all.saturating_sub(1);
        }
        match answered {
            Ok(text) => format!("{{\"r\":{text}}}"),
            Err(error) => {
                if error.is_system() {
                    tracing::warn!(method, "link: {}", error.message());
                }
                let mut said = json!({"message": js::head(error.shown(), MAX_ERROR)});
                // An upload that clashes or finds no room says so, for a device that tries again.
                said.set("status", bk_linkextras::status_of(&error));
                js::stringify(&json!({"e": said}))
            }
        }
    }

    /// Makes the call. The answer is JSON.
    async fn call(self: &Arc<Self>, came: Came, method: &str, args: Vec<Value>) -> Result<String> {
        let logged = method;
        let person = self.desk.principal(&came.session.device).map_or_else(|| OWNER.to_owned(), |principal| principal.person().to_owned());
        let answer = self.checked(came, method, &args).await?;
        if !self.desk.team().list("members").is_empty() {
            let value = if operation(logged, &args, None).is_some() { serde_json::from_str(&answer).ok() } else { None };
            if let Some((what, about)) = operation(logged, &args, value.as_ref()) {
                self.desk.audit(&person, &what, Some(&*about).filter(|about| !about.is_empty()));
            }
        }
        Ok(answer)
    }

    async fn checked(self: &Arc<Self>, came: Came, method: &str, args: &[Value]) -> Result<String> {
        let device = came.session.device.clone();
        // A device whose member is gone gets nothing, and never the owner's rights.
        let Some(principal) = self.desk.principal(&device) else { refuse!("This device is no longer on the team.") };
        let kind = self.desk.device_kind(&device);
        let team = self.desk.team();
        let follows = method == "link.follow";
        let news = follows || matches!(method, "link.sync" | "link.unfollow");
        let refusal = {
            let state = self.ws.read();
            let found = Found::new(&self.ws, &self.engine, &state, kind.as_deref(), principal.person());
            authorize(&principal.value, &team, if news { "link.sync" } else { method }, args, &found)
        };
        if !refusal.is_empty() {
            if let Some(member) = principal.member()
                && operation(method, args, None).is_some()
            {
                self.desk.audit(member, &format!("Denied · {method}"), None);
            }
            refuse!("{refusal}");
        }
        if news {
            return self.news(came, method, args).await;
        }
        // Each device asks its own person. What this computer was told is changed on it.
        if method == "setPreferences" && args.first().and_then(Value::as_object).is_some_and(|patch| patch.contains_key(ai_sharing::SETTING)) {
            refuse!("Change AI sharing on that computer.");
        }
        let mut args = args.to_vec();
        if method == "recordVoiceLine" && args.get(4).is_some_and(|said| !said.is_null()) {
            // Only the device that runs this voice says what it said in this chat.
            if !self.desk.owns_voice_line(&device, principal.member(), &args) {
                refuse!("This transcript doesn't belong to this voice session.");
            }
            let said = &args[4];
            let mut line = Map::new();
            line.set("role", said.get("role").cloned());
            line.set("afterVoiceId", said.get("afterVoiceId").cloned());
            line.set("runId", said.get("runId").filter(|run| run.as_str().is_some_and(|run| !run.is_empty())).cloned());
            args[4] = Value::Object(line);
        }
        if let Some(member) = principal.member() {
            args = match self.theirs(&principal, member, method, args)? {
                Theirs::Made(args) => args,
                Theirs::Done => return Ok("null".into()),
            };
        }
        match method {
            "link.messages" => return aside(|| self.messages(&came.session, &principal, &args)),
            "link.step" => {
                // The same as the window's own.
                let answer = self.make(&principal, &device, kind, "stepDetail", args, &came.gone).await?;
                return Ok(js::stringify(&answer));
            }
            "link.frame.page" => return self.frame_page(&args),
            "link.frame.chat" => {
                let id = frame_id(&args)?;
                return Ok(js::stringify(&json!({"chatId": self.desk.frame_chat(id)})));
            }
            "link.unpair" => {
                // It is forgotten before it is answered, so that nothing it says next finds it half there: the answer
                // is sealed with the session in hand. A direct peer connection closes with it, so there it goes after.
                if came.via == Via::Peer {
                    let desk = self.desk.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        desk.unpair(&device);
                    });
                } else {
                    self.desk.unpair(&device);
                }
                return Ok("true".into());
            }
            "link.setLook" => {
                let answer = self.make(&principal, &device, kind, "setLook", args, &came.gone).await?;
                drop(answer);
                return Ok("null".into());
            }
            _ => {}
        }
        if method.starts_with("link.") || matches!(method, "setMyAvatar") {
            if !self.ws.registry().has(method) {
                refuse!("This computer's app doesn't support that yet.");
            }
            let Filled { args, .. } = self.desk.fill_in(method, args).await?;
            let answer = self.make(&principal, &device, kind, method, args, &came.gone).await?;
            return Ok(js::stringify(&answer));
        }
        if !is_remote_method(method) {
            refuse!("That can't be done from a phone.");
        }
        self.remote(&came, &principal, &team, kind.as_deref(), method, args).await
    }

    /// `link.sync`, `link.follow` and `link.unfollow`.
    async fn news(&self, came: Came, method: &str, args: &[Value]) -> Result<String> {
        let nothing = json!({});
        let request = args.first().filter(|request| request.is_object()).unwrap_or(&nothing);
        let asking = Asking { session: came.session, seq: came.seq, via: came.via, gone: came.gone };
        match (method, came.push) {
            ("link.follow", Some(push)) => self.sync.follow(asking, request, &*push).await,
            ("link.follow", None) => refuse!("A follow needs a relay socket or a stream."),
            ("link.unfollow", _) => Ok(self.sync.unfollow(&asking)),
            _ => self.sync.sync(asking, request).await,
        }
    }

    /// Makes a call of a feature's, as this person on this device.
    async fn make(&self, principal: &Principal, device: &str, kind: Option<String>, method: &str, args: Vec<Value>, gone: &CancellationToken) -> Result<Value> {
        let device = Device { id: device.to_owned(), kind: kind.unwrap_or_else(|| "phone".into()) };
        let caller = Caller { person: principal.person().to_owned(), device: Some(device) };
        self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args: args.into(), caller, cancel: gone.clone() }).await
    }

    // ── what a member says ──────────────────────────────────────────────────────────────────────

    /// What of a member's call is made. Who did something, and how a task is worked on, is never
    /// theirs to say.
    fn theirs(&self, principal: &Principal, member: &str, method: &str, args: Vec<Value>) -> Result<Theirs> {
        let team = self.desk.team();
        let state = self.ws.read();
        let id = args.first().and_then(Value::as_str).unwrap_or_default();
        match method {
            "moveTask" => {
                let task = state.docs(Docs::Tasks).iter().find(|task| task.text("id") == Some(id));
                if member_can_access_task(task, Some(member), &TaskContext::default()) {
                    return Ok(Theirs::Made(args));
                }
                let mut by = json!({"by": member});
                by.set("note", args.get(2).and_then(|given| given.get("note")).cloned());
                let at = |index: usize| args.get(index).cloned().unwrap_or_default();
                Ok(Theirs::Made(vec![at(0), at(1), by]))
            }
            "saveTask" => {
                let mut task = args.first().cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
                task.put("status", "later");
                Ok(Theirs::Made(vec![task]))
            }
            "setChatFlags" | "markChatsRead" | "reorderBots" => {
                // Whoever archives their own Main chat retires it for everyone it belongs to: that is them alone.
                let own_main = || state.chat(id).is_some_and(|chat| chat.is_main() && chat.created_by.as_deref() == Some(member));
                if method == "setChatFlags" && args.get(1).is_some_and(|flags| flags.yes("archived")) && own_main() {
                    return Ok(Theirs::Made(args));
                }
                let view = view_after(&state, &team, member, method, &args)?;
                drop(state);
                self.keep_view(member, view)?;
                Ok(Theirs::Done)
            }
            "setPreferences" => {
                let Some(patch) = args.first().and_then(Value::as_object) else { return Ok(Theirs::Made(args)) };
                let (own, rest) = own_preferences(patch)?;
                if own.is_empty() {
                    return Ok(Theirs::Made(args));
                }
                let reactions = own.at("chatDisplay").get("realtimeReactions").is_some();
                let view = view_after(&state, &team, member, method, &[Value::Object(own)])?;
                drop(state);
                self.keep_view(member, view)?;
                if reactions {
                    self.desk.reactions_chosen(member);
                }
                Ok(if rest.is_empty() { Theirs::Done } else { Theirs::Made(vec![Value::Object(rest)]) })
            }
            "setBotFlags" => {
                let view = view_after(&state, &team, member, method, &args)?;
                drop(state);
                self.keep_view(member, view)?;
                let shared = everybodys_flags(args.get(1));
                let id = args.first().cloned().unwrap_or_default();
                Ok(if shared.is_empty() { Theirs::Done } else { Theirs::Made(vec![id, Value::Object(shared)]) })
            }
            // A view on a panel follows its panel: its bot and its space have to be theirs to see.
            // Any other is a chat's, and its people's. It is found by the panel's blocks, never by
            // looking through what people wrote.
            "link.frame.page" | "link.frame.chat" => {
                let panels = Value::Array(state.docs(Docs::Panels).to_vec());
                let theirs = match panel_of_frame(&panels, args.first()) {
                    Some(panel) => {
                        let bots: Value = state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect();
                        let cut = filter_parts(&json!({"panels": [panel], "bots": bots}), &principal.value, &team, &bk_team::filter::Extra::default());
                        let space = state.docs(Docs::Spaces).iter().find(|space| space.at("id") == panel.at("spaceId"));
                        let can = space_can(&team, space, member, false);
                        !cut.list("panels").is_empty() && can.is_some_and(|can| can != "view" || !panel.truthy("hidden"))
                    }
                    None => {
                        let chat = args.first().and_then(Value::as_str).and_then(|id| self.desk.frame_chat(id));
                        let theirs = |id: &str| state.chat(id).is_some_and(|chat| member_in_chat(&team, &Value::Object(chat.to_map()), member));
                        chat.is_none_or(|chat| theirs(&chat))
                    }
                };
                if !theirs {
                    refuse!("{GONE_VIEW}");
                }
                Ok(Theirs::Made(args))
            }
            _ => Ok(Theirs::Made(args)),
        }
    }

    fn keep_view(&self, member: &str, view: Option<Value>) -> Result<()> {
        view.map_or(Ok(()), |view| self.desk.keep_view(member, view))
    }

    // ── what the Link answers itself ────────────────────────────────────────────────────────────

    /// An earlier page of a chat.
    fn messages(&self, session: &Session, principal: &Principal, args: &[Value]) -> Result<String> {
        let id = js::string(args.first().unwrap_or(&Value::Null));
        let number = |index: usize| args.get(index).map(js::to_number).filter(|number| number.is_finite());
        let limit = number(2).filter(|limit| *limit != 0.0).unwrap_or(CHAT_PAGE as f64).clamp(1.0, 200.0) as usize;
        let before = number(1).map(|before| before.max(0.0) as usize);
        let member = principal.member().is_some();
        let (chat, page) = {
            // A phone goes back through a chat page by page, and everyone would wait for each of them.
            let state = self.ws.snapshot();
            let chat = state.chat(&id).map(|chat| Value::Object(chat.to_map()));
            if member && chat.as_ref().is_some_and(is_geofence_routine_chat) {
                refuse!("Only the owner can view a geofence routine chat.");
            }
            (chat, Looks { ws: &self.ws, state: &state }.page(&id, before, limit, member, HashMap::new()))
        };
        let mut page = page.map_or(Value::Null, |page| page.made(&self.engine, &self.ws));
        // An owner without admin mode reads no alerts in the chats of others.
        let hides = principal.is_owner() && !principal.is_admin();
        if let Some(chat) = chat.filter(|chat| hides && !bk_team::views::in_chat(&self.desk.team(), chat, OWNER)) {
            let cut = without_proactive_alerts(&json!({"messages": page.at("messages"), "schedules": chat.at("schedules")}), None);
            page.put("messages", cut.at("messages").clone());
        }
        let page = if session.is_light() { bk_linkextras::light_part(&page) } else { page };
        Ok(js::stringify(&page))
    }

    /// A custom view as its bot wrote it, and its data. The device draws it itself, in a page that
    /// has no network and can't be left. Nothing of the computer goes with it.
    fn frame_page(&self, args: &[Value]) -> Result<String> {
        let id = frame_id(args)?;
        let Some((html, data)) = self.desk.frame(id).filter(|(html, _)| !js::trim(html).is_empty()) else { refuse!("{GONE_VIEW}") };
        if js::len(&html) > MAX_FRAME_HTML || js::len(&js::stringify(&data)) > MAX_FRAME_DATA {
            refuse!("This view is too large for a phone.");
        }
        Ok(js::stringify(&json!({"html": html, "data": data})))
    }

    // ── the app's own calls ─────────────────────────────────────────────────────────────────────

    async fn remote(
        self: &Arc<Self>,
        came: &Came,
        principal: &Principal,
        team: &Arc<Value>,
        kind: Option<&str>,
        method: &str,
        args: Vec<Value>,
    ) -> Result<String> {
        let device = &came.session.device;
        let uploads = self.desk.uploads();
        let resumes = method == "respond" && principal.is_owner() && !matches!(kind, Some("gadget" | "browser"));
        let known = {
            let (ws, team) = (self.ws.clone(), team.clone());
            move || names(&ws.read(), &team)
        };
        let checked = {
            let context = Context {
                device_id: Some(device),
                uploads: uploads.as_deref(),
                state: Some(&known),
                principal: Some(&principal.value),
                device_kind: kind,
                gadget: kind == Some("gadget"),
                browser: kind == Some("browser"),
                resume_device: resumes.then_some(device),
            };
            remote_args(method, &args, &context)?
        };
        let Filled { args: checked, mut secrets } = self.desk.fill_in(method, checked).await?;
        // What is given inside a channel's own settings is a secret like the saved ones.
        let given = match method {
            "channelAdd" => checked.first(),
            "channelUpdate" => checked.get(1),
            _ => None,
        };
        let inline = given.and_then(|given| given.at("secrets").as_object()).into_iter().flat_map(Map::values).filter_map(Value::as_str);
        secrets.extend(inline.filter(|secret| js::len(secret) >= 4).map(str::to_owned));

        // A member's own account goes by a name that an older app refuses.
        let name = if method == "mcpCatalog.add" && principal.member().is_some() { MEMBER_CATALOG_ADD } else { method };
        let backend = Host {
            dispatch: self.clone(),
            principal: principal.clone(),
            device: device.clone(),
            kind: kind.map(str::to_owned),
            team: team.clone(),
            gone: came.gone.clone(),
        };
        let folders = self.desk.folders();
        let answer = {
            // Without the uploads and the state: they were read, and this waits.
            let context = Context {
                device_id: Some(device),
                principal: Some(&principal.value),
                device_kind: kind,
                gadget: kind == Some("gadget"),
                browser: kind == Some("browser"),
                resume_device: resumes.then_some(device),
                ..Context::default()
            };
            device_call(&backend, &*folders, name, &checked, &context).await
        };
        if !secrets.is_empty() {
            // Nothing of a value goes back, whatever the app says.
            let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
            let hide = |text: &str| bk_credentials::credentials::scrub_text(text, &secrets);
            return match answer {
                Ok(answer) => Ok(js::stringify(&bk_credentials::credentials::scrub(&answer, &secrets))),
                Err(error) if error.is_system() => Err(error),
                Err(error) => Err(Error::new(hide(error.message()))),
            };
        }
        let answer = answer?;
        // The menu reads the totals alone.
        if method == "projectChanges" && checked.get(2).and_then(Value::as_str) == Some("counts") && answer.truthy("repo") {
            let mut counts = answer;
            counts.put("files", json!([]));
            return Ok(js::stringify(&counts));
        }
        let answer = match principal.member() {
            Some(member) => self.for_member(member, method, answer)?,
            None => answer,
        };
        self.after(principal, &came.session, method, &checked, &answer)?;
        let answer = if method == "spaces.read" { self.desk.space_content(principal, answer) } else { answer };
        Ok(js::stringify(&answer))
    }

    /// An answer as a member is given it: the same rules as for the parts they are sent.
    fn for_member(&self, member: &str, method: &str, answer: Value) -> Result<Value> {
        let team = self.desk.team();
        let nothing = json!({});
        let role = role_of_member(&team, member).unwrap_or(&nothing);
        Ok(match method {
            "childWorkDetail" if answer.yes("delegated") && answer.has("requests") => {
                let mut answer = answer;
                let requests = self.ws.asks.visible(&self.ws, &self.ws.read());
                let chat = answer.at("chatId").clone();
                if let Some(Value::Array(ids)) = answer.get_mut("requests") {
                    ids.retain(|id| requests.iter().any(|ask| ask.at("id") == id && ask.at("chatId") == &chat && member_request(ask, member)));
                }
                answer
            }
            "workflowsList" => {
                let state = self.ws.read();
                let reads =
                    |id: &Value| id.as_str().and_then(|id| state.chat(id)).is_some_and(|chat| member_in_chat(&team, &Value::Object(chat.to_map()), member));
                let (workflows, runs) = member_workflows(role, answer.list("workflows"), answer.list("runs"), &reads);
                json!({"workflows": workflows, "runs": runs})
            }
            "wikiTree" => member_tree(role, &answer)?,
            "wikiPage" | "saveWikiPage" => member_page(role, Some(&answer))?,
            "mentionables" if answer.truthy("wiki") => {
                let mut answer = answer;
                let pages: Vec<Value> = answer.list("wiki").iter().filter(|page| page_allowed(Some(role), page.text("path"))).cloned().collect();
                answer.put("wiki", pages);
                answer
            }
            "projectArtifacts" => {
                json!({"items": answer.list("items").iter().filter(|item| item.text("kind") != Some("folder")).map(file).collect::<Vec<_>>()})
            }
            "artifacts.read" => {
                let mut answer = answer;
                let shown = file(answer.at("artifact"));
                answer.put("artifact", shown);
                answer
            }
            _ => answer,
        })
    }

    /// What follows from a call that was answered.
    fn after(&self, principal: &Principal, session: &Session, method: &str, args: &[Value], answer: &Value) -> Result<()> {
        let first = args.first().map(js::string).unwrap_or_default();
        if method.starts_with("spaces.") {
            self.desk.space_called(principal.person(), method, args, answer)?;
        }
        match method {
            "deleteChat" => self.desk.chat_deleted(&first),
            "send" => {
                self.desk.stops_typing(&first, principal.person());
                self.sync.hurry(session, &first);
            }
            // A chat a member begins was read by them from the start.
            _ => {
                if let (Some(member), true, Some(chat)) = (principal.member(), MAKES_CHAT.contains(&method), answer.as_str().filter(|id| !id.is_empty())) {
                    let team = self.desk.team();
                    let view =
                        bk_team::views::with_chat_flags(&bk_team::views::view_of(&team, member), chat, Some(&json!({"unread": false})), Some(now_ms() as f64));
                    self.desk.keep_view(member, view)?;
                }
            }
        }
        Ok(())
    }
}

/// A file as a member is told of it: not where it is on the computer, nor of which bot or chat.
fn file(file: &Value) -> Value {
    let mut shown = Map::new();
    for key in ["id", "name", "kind", "mime", "size", "time", "pageVersions"] {
        shown.set(key, file.get(key).cloned());
    }
    shown.insert("botId".into(), "".into());
    shown.insert("path".into(), "".into());
    shown.set("source", file.get("source").cloned());
    shown.set("version", file.get("version").filter(|version| version.is_string()).cloned());
    Value::Object(shown)
}

fn frame_id(args: &[Value]) -> Result<&str> {
    let is_id = |id: &&str| id.len() == 36 && id.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-'));
    args.first().and_then(Value::as_str).filter(is_id).ok_or_else(|| Error::new(GONE_VIEW))
}

/// The workspace, as `bk-methods` decides a device's call with it.
struct Host {
    dispatch: Arc<Dispatch>,
    principal: Principal,
    device: String,
    kind: Option<String>,
    team: Arc<Value>,
    gone: CancellationToken,
}

impl Host {
    fn doc(&self, docs: Docs, id: &Value) -> Option<Value> {
        self.dispatch.ws.read().docs(docs).iter().find(|doc| doc.at("id") == id).cloned()
    }
}

/// The app's call that does the same as one of the workspace's own.
fn named(op: &str) -> &str {
    match op {
        "tasks.save" => "saveTask",
        "tasks.move" => "moveTask",
        "mentions.candidates" => "mentionables",
        "panels.routines.createWithModel" => "createRoutine",
        "panels.routines.updateWithModel" => "updateRoutine",
        "panels.routines.duplicate" => "duplicateRoutine",
        "workflows.runManual" => "workflowRun",
        "workflows.retryRun" => "workflowRetryRun",
        "workflows.replayLastGithubEvent" => "workflowGithubReplayLast",
        "workflows.create" => "workflowCreate",
        "workflows.update" => "workflowUpdate",
        own => own,
    }
}

impl Backend for Host {
    fn state(&self) -> Value {
        let state = self.dispatch.ws.read();
        let mut known = names(&state, &self.team);
        known.put("projects", state.docs(Docs::Projects).to_vec());
        known.put("skills", state.key("skills").clone());
        known.put("chats", state.chats().iter().map(|chat| Value::Object(chat.to_map())).collect::<Vec<_>>());
        known
    }

    fn team(&self) -> Option<Value> {
        Some((*self.dispatch.desk.team()).clone())
    }

    fn answered_chat(&self, request: &Value) -> Option<Value> {
        let ws = &self.dispatch.ws;
        ws.asks.visible(ws, &ws.read()).iter().find(|ask| ask.at("id") == request).map(|ask| ask.at("chatId").clone())
    }

    fn workflows(&self) -> Option<Vec<Value>> {
        Some(self.dispatch.ws.read().docs(Docs::Workflows).to_vec())
    }

    fn workflow_runs(&self) -> Option<Value> {
        Some(self.dispatch.ws.read().docs(Docs::WorkflowRuns).to_vec().into())
    }

    fn workflow_run(&self, id: &Value) -> Option<Value> {
        self.doc(Docs::WorkflowRuns, id)
    }

    fn server(&self, id: &Value) -> Option<Value> {
        let state = self.dispatch.ws.read();
        let field = self.dispatch.ws.registry().shown().iter().find(|field| field.name == "mcpServers")?;
        (field.make)(&self.dispatch.ws, &state).as_array()?.iter().find(|server| server.at("id") == id).cloned()
    }

    fn task(&self, id: &Value) -> Option<Value> {
        self.doc(Docs::Tasks, id)
    }

    fn bundle_for_bot(&self, bot: &Value, member: &str) -> Option<Value> {
        let state = self.dispatch.ws.read();
        bk_prefs::template_bundle::current_bot_bundle(state.bot(bot.as_str()?)?, state.chats(), member).ok().flatten()
    }

    async fn run(&self, step: Step) -> Result<Value> {
        let method = match &step.target {
            Target::Handler(name) => name.as_str(),
            // The features know a member's call by who makes it.
            Target::Workspace(op) => named(op),
        };
        self.dispatch.make(&self.principal, &self.device, self.kind.clone(), method, step.args, &self.gone).await
    }

    fn created_by(&self, chat: &str, member: &str) {
        let mut state = self.dispatch.ws.write();
        if state.chat(chat).is_some_and(|chat| chat.created_by.as_deref() != Some(member))
            && let Some(chat) = state.chat_mut(chat)
        {
            chat.created_by = Some(member.to_owned());
        }
    }

    fn stamp_receipt(&self, chat: &Value, request: &Value, member: &Value) {
        let mut state = self.dispatch.ws.write();
        let Some(chat) = chat.as_str().and_then(|id| state.chat_mut(id)) else { return };
        // The line of an answer is among the last ones.
        const REACH: usize = 200;
        let from = chat.messages.len().saturating_sub(REACH);
        let of_request = |message: &bk_state::Message| message.extra.at("answer").at("requestId") == request;
        let Some(at) = chat.messages.since(from).rposition(of_request).map(|offset| from + offset) else { return };
        if let Some(message) = chat.messages.get_mut(at) {
            message.extra.insert("author".into(), member.clone());
        }
    }

    fn save(&self) {}
}
