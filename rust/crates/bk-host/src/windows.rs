//! The windows of the desktop app, in the workspace: what surrounds the state they show, the pages
//! and files they open, and the way it all goes to the shell and back.
//!
//! `bk-window` makes the state and finds the computer a call is meant for. Here is what it asks of
//! the Link, the profile and the cards, as `appSnapshot` and `protocol.handle` of
//! desktop/desktop/main.mjs have it.

use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, os, time::now_ms};
use bk_cards::{
    Cards,
    apps::Apps,
    artifact_files::{self, Details},
    artifacts::Ctx,
    frames::guarded_frame_page,
};
use bk_core::{BoxFuture, Marks, OWNER, Workspace};
use bk_linkextras::{Candidate, qr_path};
use bk_linksync::{inbox::Inbox, turns::Turns};
use bk_mac::feature::Mac;
use bk_mcpapps::Views;
use bk_proto::shell::{self as contract, Facts, Page, Patch, Seen};
use bk_state::{Chat, State};
use bk_team::filter::{Extra, owner_parts};
use bk_window::{Around, Pages, Sections, Sink, Windows};
use bytes::Bytes;
use parking_lot::Mutex;
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use crate::{link::Linked, shell::Shell};

/// The rules an HTML app of a bot is shown under, in a window of its own (desktop/desktop/app-window.mjs).
const APP_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'";

/// What waits for the person in the chats, kept in step with the state as the window has it.
#[derive(Default)]
struct Waiting {
    inbox: Inbox,
    turns: Turns,
}

/// The Link, the profile and the phones, as the window asks for them.
pub struct OwnComputer {
    ws: Weak<Workspace>,
    linked: Weak<Linked>,
    mac: Weak<Mac>,
    revision: Arc<AtomicU64>,
    waiting: Mutex<Waiting>,
    /// The cards on disk were read.
    read: OnceCell<()>,
}

impl OwnComputer {
    pub fn new(ws: &Arc<Workspace>, linked: &Arc<Linked>, mac: &Arc<Mac>) -> Arc<Self> {
        let revision = Arc::new(AtomicU64::new(1));
        let counts = revision.clone();
        linked.host.on_change(Arc::new(move || {
            counts.fetch_add(1, Ordering::Relaxed);
        }));
        Arc::new(Self {
            ws: Arc::downgrade(ws),
            linked: Arc::downgrade(linked),
            mac: Arc::downgrade(mac),
            revision,
            waiting: Mutex::default(),
            read: OnceCell::new(),
        })
    }

    fn linked(&self) -> Result<Arc<Linked>> {
        self.linked.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
    }

    /// Reads which messages have cards that ask something, before a window is shown for the first
    /// time. Later the messages that change are enough.
    async fn read_cards(self: &Arc<Self>) {
        let me = self.clone();
        self.read
            .get_or_init(|| async move {
                let Some(ws) = me.ws.upgrade() else { return };
                let loaded = tokio::task::spawn_blocking(move || Inbox::load(ws.store())).await;
                match loaded {
                    Ok(Ok(inbox)) => me.waiting.lock().inbox = inbox,
                    Ok(Err(error)) => tracing::error!("what waits in the chats could not be read: {error}"),
                    Err(error) => tracing::error!("what waits in the chats could not be read: {error}"),
                }
            })
            .await;
    }
}

impl Around for OwnComputer {
    fn revision(&self) -> u64 {
        self.revision.load(Ordering::Relaxed)
    }

    fn invites(&self) -> HashMap<String, Vec<Value>> {
        let invites = self.linked.upgrade().map(|linked| linked.host.chat_invites()).unwrap_or_default();
        invites.as_object().into_iter().flatten().map(|(chat, people)| (chat.clone(), people.as_array().cloned().unwrap_or_default())).collect()
    }

    fn typing(&self) -> Option<Value> {
        Some(self.linked.upgrade()?.extras.typing_snapshot(&*self.ws.upgrade()?))
    }

    fn team(&self) -> Option<Value> {
        Some(self.linked.upgrade()?.host.team())
    }

    fn phones_revision(&self) -> i64 {
        self.mac.upgrade().map_or(0, |mac| mac.phones_revision() as i64)
    }

    fn local_name(&self) -> String {
        self.linked.upgrade().map(|linked| linked.host.store.name()).filter(|name| !name.is_empty()).unwrap_or_else(|| "This computer".into())
    }

    fn server_id(&self) -> Option<String> {
        Some(self.linked.upgrade()?.host.store.read(|data| data.server_id.clone())).filter(|id| !id.is_empty())
    }

    fn profile(&self, existing: bool) -> Option<Value> {
        Some(self.linked.upgrade()?.profile.manager.status(existing))
    }

    fn spaces(&self, admin: Option<bool>) -> Option<Value> {
        Some(self.linked.upgrade()?.host.spaces_for(OWNER, admin.unwrap_or(true)).into())
    }

    fn has_admin_mode(&self) -> bool {
        true
    }

    fn cut(&self, parts: &Value) -> Result<Value> {
        let linked = self.linked()?;
        let team = linked.host.store.team();
        Ok(linked.host.with_space_context(OWNER, false, |context| {
            owner_parts(
                parts,
                &team,
                &Extra { names: context.names, here: context.here, link_of: context.link_of, leaving: context.leaving, ..Extra::default() },
            )
        }))
    }

    fn sections(&self, state: &State, chats: &[Value]) -> Option<Sections> {
        let linked = self.linked.upgrade()?;
        let (list, of) = linked.extras.sections.held(OWNER);
        let shown = |section: Value| {
            let mut out = json!({"id": section.at("id"), "name": section.at("name")});
            out.set("filters", section.get("filters").filter(|filters| !filters.is_null()).cloned());
            out
        };
        let mut matched = Value::Object(Map::new());
        // Reading what people wrote costs: only where somebody has rules, and only these chats.
        if bk_linkextras::Sections::take_chats_in(&linked.host.store.team()) {
            let candidates: Vec<Candidate> = chats.iter().filter_map(|chat| state.chat(chat.text("id")?)).map(Candidate::of).collect();
            matched = linked.extras.sections.matches(&candidates).get(OWNER).cloned().unwrap_or(matched);
        }
        Some(Sections { list: list.into_iter().map(shown).collect::<Vec<_>>().into(), of, matched })
    }

    fn moved(&self, ws: &Workspace, state: &State, marks: &Marks, first: bool) -> HashSet<String> {
        let mut waiting = self.waiting.lock();
        let Waiting { inbox, turns } = &mut *waiting;
        let moved = turns.follow(ws, state, marks, first);
        if first {
            for chat in state.chats() {
                inbox.look(chat);
            }
        } else {
            for (id, &from) in &marks.state.messages_from {
                if let Some(chat) = state.chat(id) {
                    inbox.look_from(chat, from);
                }
            }
        }
        moved.cards
    }

    fn inbox_actions(&self, state: &State, chat: &Chat) -> Option<Vec<Value>> {
        let waiting = self.waiting.lock();
        let runs = waiting.turns.with_cards(state, &HashSet::from([chat.id.clone()])).remove(&chat.id).unwrap_or_default();
        Some(waiting.inbox.rows(chat, &runs, &waiting.turns)).filter(|rows| !rows.is_empty())
    }

    fn external(&self, ws: &Workspace, request: &Value) -> bool {
        bk_core::people::asked_by_an_agent(ws, request)
    }

    fn rename_host(&self, name: &str) -> Result<String> {
        let linked = self.linked()?;
        linked.host.rename_host(&name.into())?;
        Ok(linked.host.store.name())
    }

    fn start_pairing(&self) -> BoxFuture<Result<Value>> {
        let linked = self.linked();
        Box::pin(async move {
            let mut started = linked?.host.start_remote_pairing(None).await?;
            let code = qr(started.text("url").unwrap_or_default());
            started.put("qr", code);
            Ok(started)
        })
    }

    fn cancel_pairing(&self) {
        if let Some(linked) = self.linked.upgrade() {
            linked.host.cancel_pairing();
        }
    }

    fn qr(&self, url: &str) -> Value {
        qr(url)
    }

    fn devices(&self) -> Value {
        self.linked.upgrade().map_or_else(|| json!([]), |linked| linked.host.devices(None))
    }

    fn screen_tab(&self, action: &Value, argument: &Value) -> BoxFuture<Result<Value>> {
        let tab = self.linked.upgrade().and_then(|linked| linked.browser_tab());
        let (action, argument) = (action.as_str().unwrap_or_default().to_owned(), argument.clone());
        Box::pin(async move {
            let tab = tab.ok_or_else(|| Error::new("Update Botkins on this computer to show the browser."))?;
            let own = tab.local.clone();
            tab.call(&own, &action, &argument, None).await
        })
    }
}

/// An address as a code that a camera reads: `{ size, path }`.
fn qr(url: &str) -> Value {
    qr_path(url, 3, "M").map_or(Value::Null, |(size, path)| json!({"size": size, "path": path}))
}

// ── the pages and the files ─────────────────────────────────────────────────────────────────────

/// What the windows open of this computer's.
pub struct OwnPages {
    pub cards: Arc<Cards>,
    pub views: Arc<Views>,
}

impl OwnPages {
    /// A file of a chat, or one of this computer that the person named.
    fn found(&self, ws: &Workspace, id: &str, path: Option<&str>) -> Result<(Details, Value)> {
        let gone = || Error::new("This file is unavailable.");
        if let Some(path) = path {
            let details = artifact_files::file_details(path).ok_or_else(gone)?;
            let shown = Value::Object(details.public());
            return Ok((details, shown));
        }
        let state = ws.read();
        self.cards.artifacts.open(&Ctx { ws, state: &state }, id, None).ok_or_else(gone)
    }
}

impl Pages for OwnPages {
    fn frame(&self, ws: &Workspace, id: &str) -> Result<String> {
        self.cards.frames.page(&ws.read(), id)
    }

    fn guarded_frame(&self, html: &str, data: &Value) -> String {
        guarded_frame_page(html, data)
    }

    fn view(&self, _ws: &Workspace, id: &str) -> Result<Page> {
        let page = self.views.page(id)?;
        Ok(Page { html: page.html, csp: page.csp })
    }

    fn reaches(&self, _ws: &Workspace, id: &str, url: &str) -> bool {
        self.views.reaches(id, url)
    }

    fn file(&self, ws: &Workspace, id: &str, path: Option<&str>) -> Result<Value> {
        let (details, shown) = self.found(ws, id, path)?;
        let mut out = json!({"name": shown.at("name"), "mime": shown.at("mime"), "size": details.size, "path": details.path});
        out.set("version", details.version);
        Ok(out)
    }

    fn file_part(&self, ws: &Workspace, id: &str, path: Option<&str>, version: &Value, offset: u64, length: u64) -> Result<Vec<u8>> {
        let (details, shown) = self.found(ws, id, path)?;
        if !version.is_null() && version.as_str() != details.version.as_deref() {
            return Err(Error::new("The file changed. Try again."));
        }
        let part = artifact_files::chunk(&details, &shown, Some(&json!({"offset": offset, "length": length.min(artifact_files::CHUNK_LIMIT as u64)})))?;
        Ok(bk_fleet::lenient_base64(part.text("data").unwrap_or_default()))
    }

    fn app(&self, ws: &Workspace, id: &str) -> Result<Value> {
        let state = ws.read();
        let app = Apps::get(&state, id)?;
        let mut out = Map::new();
        for key in ["id", "chatId", "title"] {
            out.put(key, app.at(key).clone());
        }
        out.put("sendsAnswers", app.yes("sendsAnswers"));
        out.put("html", self.cards.apps.page(&state, id)?);
        out.put("csp", APP_CSP);
        out.put("data", self.cards.apps.data(&state, id)?);
        Ok(Value::Object(out))
    }
}

// ── to the shell and back ───────────────────────────────────────────────────────────────────────

/// The windows, as the shell's requests reach them.
pub struct ToWindows {
    pub windows: Arc<Windows>,
    pub own: Arc<OwnComputer>,
}

/// How long what came into memory stays there after nobody needs it, for who switches back.
const GRACE: Duration = Duration::from_secs(10);

/// Lets go of the histories that nobody looks at any more, and of the memory they had.
///
/// It looks when earlier rows came into memory, when a chat goes out of view or a turn ends, and
/// when the lease ends by which a device keeps one of these chats. So a chat that stays open costs
/// nothing while nothing happens. Pages that are only passed through (scrolling, an export, a
/// search) don't come into memory at all.
pub(crate) fn rest_history(ws: &Arc<Workspace>, windows: &Arc<Windows>, linked: &Arc<Linked>) {
    let store = ws.store().clone();
    let closing = ws.closing().clone();
    let (ws, windows, linked) = (Arc::downgrade(ws), Arc::downgrade(windows), Arc::downgrade(linked));
    tokio::spawn(async move {
        let watched = || {
            let mut chats = linked.upgrade()?.sync.watched_chats();
            chats.extend(windows.upgrade()?.visible_chat().map(|chat| (chat, i64::MAX)));
            Some(chats)
        };
        let mut lease = None;
        loop {
            let over = async {
                match lease {
                    Some(end) => tokio::time::sleep(until(end)).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                biased;
                () = closing.cancelled() => break,
                () = store.history_retained() => {}
                () = over => {}
            }
            let Some(mut before) = watched() else { break };
            let Some(active) = ws.upgrade().map(|ws| ws.active.all()) else { break };
            before.extend(active.into_iter().map(|turn| (turn.chat_id.clone(), i64::MAX)));
            tokio::select! {
                biased;
                () = closing.cancelled() => break,
                () = tokio::time::sleep(GRACE) => {}
            }
            let Some(now) = watched() else { break };
            let Some(ws) = ws.upgrade() else { break };
            let (end, left) = (Cell::new(i64::MAX), Cell::new(false));
            store.rest_except(|chat| {
                if let Some(until) = now.get(chat) {
                    end.set(end.get().min(*until));
                    return true;
                }
                if ws.active.has(chat) {
                    return true;
                }
                // Somebody left it in the meantime. It is due the next time.
                let just = before.contains_key(chat);
                left.set(left.get() || just);
                just
            });
            if left.get() {
                store.look_again();
            }
            // What the turn or the start needed besides goes back to the system too.
            tokio::task::spawn_blocking(os::give_back_memory);
            lease = Some(end.get()).filter(|end| *end < i64::MAX);
        }
    });
}

/// The time from now to a moment on the clock.
fn until(end: i64) -> Duration {
    Duration::from_millis(u64::try_from(end - now_ms()).unwrap_or(0))
}

/// A number of a request, or 0.
fn number(params: &Value, key: &str) -> u64 {
    params.at(key).as_u64().unwrap_or(0)
}

impl crate::shell::Windows for ToWindows {
    fn request(self: Arc<Self>, method: String, params: Value, cancel: CancellationToken) -> BoxFuture<Result<(Value, Bytes)>> {
        let windows = self.windows.clone();
        Box::pin(async move {
            let id = params.text("id").unwrap_or_default();
            let plain = |value: Value| Ok((value, Bytes::new()));
            match method.as_str() {
                contract::CALL => {
                    let args = params.at("args").as_array().cloned().unwrap_or_default();
                    let (from, name) = (params.text("from").unwrap_or_default(), params.text("name").unwrap_or_default());
                    plain(windows.call(from, name, args, &cancel).await?.into_json())
                }
                contract::WHOLE => plain(json!({"seq": windows.whole().await?})),
                contract::FRAME => plain(serde_json::to_value(windows.frame(id).await?).unwrap_or_default()),
                contract::VIEW => plain(serde_json::to_value(windows.view(id)?).unwrap_or_default()),
                contract::REACHES => plain(windows.reaches(id, params.text("url").unwrap_or_default()).into()),
                contract::FILE => plain(windows.file(id, params.filled("path"), params.at("selection")).await?),
                contract::FILE_PART => {
                    let (offset, length) = (number(&params, "offset"), number(&params, "length"));
                    let bytes = windows.file_part(id, params.filled("path"), params.at("version"), offset, length, params.at("selection")).await?;
                    Ok((Value::Null, bytes.into()))
                }
                contract::APP => plain(windows.app(id)?),
                other => Err(Error::coded("UNKNOWN_METHOD", format!("Unknown request: {other}"))),
            }
        })
    }

    fn seen(&self, seen: Seen) {
        self.windows.seen(seen);
    }

    fn viewing(&self) -> Option<String> {
        self.windows.viewing()
    }

    fn facts(&self) -> Facts {
        self.windows.facts()
    }

    fn run(self: Arc<Self>, to: Arc<Shell>) -> BoxFuture<()> {
        Box::pin(async move {
            self.own.read_cards().await;
            self.windows.run(Arc::new(Sending(to))).await;
        })
    }
}

struct Sending(Arc<Shell>);

#[async_trait]
impl Sink for Sending {
    async fn state(&self, patch: Patch) -> Result<()> {
        self.0.state(&patch).await
    }

    async fn hot(&self, message: Value) {
        if let Err(error) = self.0.hot(&message).await {
            tracing::debug!("a step of a reply didn't reach the window: {error}");
        }
    }

    async fn facts(&self, facts: Facts) {
        self.0.facts(&facts).await;
    }
}
