//! Connect cards: a bot asks the person to connect a Composio app from inside a chat. Follows `desktop/desktop/connects.mjs`.
//!
//! The bot calls `request_app_connection`; the host checks that this bot's turn may use the computer's Composio tool and whether the
//! app already has an active account, and otherwise puts a card on the turn (`run.connects`). The card holds only what anyone in the
//! chat may see: the app, its name and logo from the public catalog, and where the connection stands. The page to sign in on and the
//! account an attempt made stay here, in memory, and go only to the owner who pressed Connect.
//!
//! One attempt per app at a time: a second press, or a press on another device, joins it. The host looks at Composio every few
//! seconds while an attempt is open, and whenever a window or a phone asks again (coming back from the browser). When the app's
//! account is active, the cards that were pressed say Connected and their chat continues once (`resumed` is saved before the message goes).
//!
//! A card can be closed before it is connected: the person dismisses it, or the bot that asked takes it back. A closed card waits for
//! nobody and never continues its chat. Its attempt stops when no other card uses it. Closing never touches an account. A person can
//! still connect from a dismissed card. Saved cards keep the real state. Clients get one that older apps can draw
//! (`rules::connect_part`).

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, refuse};
use bk_core::{Answer, BoxFuture, Sender, Tool, ToolSource, Turn, Use, Workspace, rules};
use bk_state::{Chat, Message, Run, State};
use futures_util::{FutureExt, future::Shared};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use crate::composio::{Account, Apps, Connecting, SIGN_IN_FIRST, Status, composio_server, connection_results, is_slug, payload_of};

const MAX_CARDS: usize = 4;
/// How long an attempt's page is offered before the card asks to start again.
pub const ATTEMPT_MS: i64 = 10 * 60_000;
const FAST_MS: i64 = 2 * 60_000;
const NO_LONGER: &str = "This turn can't use Composio any more.";
const NOT_FOUND: &str = "That card can't be found.";
/// Card states that no later look changes by itself.
const SETTLED: [&str; 2] = ["connected", "unavailable"];

const DISMISSED: &str = "dismissed";
const WITHDRAWN: &str = "withdrawn";

/// The name of the tool that a bot asks with.
pub const TOOL: &str = "request_app_connection";
/// The name of the tool that a bot takes its card back with.
pub const WITHDRAW: &str = "withdraw_app_connection";

fn is_active(account: &Account) -> bool {
    account.is_active()
}

fn is_closed(card: &Value) -> bool {
    matches!(card.text("status"), Some(DISMISSED | WITHDRAWN))
}

/// Whether the card still asks the person for something.
fn is_open(card: &Value) -> bool {
    !is_closed(card) && card.text("status") != Some("connected")
}

/// Words that a bot gave, on one line.
fn clean(text: &Value) -> String {
    js::head(&js::one_line(text.as_str().unwrap_or_default()), 160).to_owned()
}

/// What the caller is told about a card, as clients are sent it: never its page or an account.
fn state_of(card: &Value) -> Value {
    let card = rules::connect_part(card);
    let mut out = json!({ "card": card.at("id"), "app": card.at("toolkit"), "status": card.at("status") });
    for key in ["closed", "note"] {
        if truthy(card.at(key)) {
            out.put(key, card.at(key).clone());
        }
    }
    out
}

/// What a bot asks a card with, beside the app.
#[derive(Default)]
struct Asks {
    /// An earlier card of the bot that this one corrects, by its id or its app.
    replace: Value,
    /// The person brought the app up again after dismissing its card.
    person_asked: bool,
}

/// What the person's computer gives a Connect card: the stored servers of one person.
pub type ServersOf = Arc<dyn Fn(&State, &str) -> Vec<Value> + Send + Sync>;

/// How the waits between looks are made shorter, for tests.
pub struct Timing {
    pub now: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub delay: Arc<dyn Fn(u64) -> u64 + Send + Sync>,
}

impl Default for Timing {
    fn default() -> Self {
        Self { now: Arc::new(bk_base::now_ms), delay: Arc::new(|ms| ms) }
    }
}

#[derive(Clone, Debug)]
enum Started {
    Connected,
    /// There is a page to sign in on (`Attempt::url`).
    Page,
}

type Ready = Shared<BoxFuture<Result<Started>>>;

struct Attempt {
    id: u64,
    started: i64,
    server: String,
    /// The cards that joined it, in order.
    cards: Vec<String>,
    url: Option<String>,
    pending: Option<String>,
    ready: Ready,
    timer: Option<JoinHandle<()>>,
    looking: Option<Shared<BoxFuture<()>>>,
    done: bool,
}

#[derive(Default)]
struct Attempts {
    next: u64,
    open: HashMap<String, Attempt>,
}

/// A card, where it is.
#[derive(Clone)]
struct Held {
    chat: String,
    run: String,
    card: Value,
}

/// Whether the person has written in the chat since then: a bot can't bring a dismissed app up by itself.
fn person_wrote_since(state: &State, chat_id: &str, at: i64) -> bool {
    let Some(chat) = state.chat(chat_id) else { return false };
    let own = |message: &Message| message.role == "user" && !message.extra.truthy("from") && !message.extra.truthy("automatic");
    // From the newest back, as far as the messages are from after that time.
    let since = chat.messages.iter().rev().take_while(|message| message.time.is_none_or(|time| time > at));
    since.into_iter().any(|message| own(message) && message.time.is_some())
}

/// The Connect cards of the host.
#[derive(Clone)]
pub struct Connects(Arc<Inner>);

struct Inner {
    ws: Arc<Workspace>,
    apps: Arc<dyn Apps>,
    servers_of: ServersOf,
    timing: Timing,
    attempts: Mutex<Attempts>,
    /// Held while a press on Connect or on Not now is worked on, or a bot closes its card: the later one decides.
    pressing: Mutex<()>,
}

fn attempt_key(slug: &str, server: &str) -> String {
    format!("{server}\0{slug}")
}

impl Connects {
    pub fn new(ws: &Arc<Workspace>, apps: Arc<dyn Apps>, servers_of: ServersOf, timing: Timing) -> Self {
        Self(Arc::new(Inner { ws: ws.clone(), apps, servers_of, timing, attempts: Mutex::new(Attempts::default()), pressing: Mutex::new(()) }))
    }

    fn now(&self) -> i64 {
        (self.0.timing.now)()
    }

    /// The Composio tool, when a turn of this bot in this chat may use it, of the person whose own accounts it may use. Nothing when it
    /// may not.
    pub fn server_in(&self, state: &State, bot_id: &str, chat: &Chat, sender: &Sender, run: Option<&Run>) -> Option<Value> {
        let bot = state.bot(bot_id)?;
        let people = self.0.ws.people(state);
        if chat.extra.truthy("helper") || !people.access(chat, sender).mcp {
            return None;
        }
        let person = people.personal_account(chat, sender, run).unwrap_or_default();
        let servers = (self.0.servers_of)(state, &person);
        let server = composio_server(&servers)?;
        let off = bot.extra.texts("mcpOff").into_iter().any(|id| Some(id) == server.text("id"));
        (truthy(server.at("enabled")) && !off).then(|| server.clone())
    }

    /// [`Connects::server_in`] for a turn.
    pub fn server_for(&self, turn: &Turn) -> Option<Value> {
        let state = self.0.ws.read();
        let run = turn.run(&state, Clone::clone);
        turn.see(&state, |chat| self.server_in(&state, &turn.speaking(), chat, &turn.sender, run.as_ref()))
    }

    fn server_of_chat(&self, chat_id: &str) -> Option<Value> {
        let state = self.0.ws.read();
        let chat = state.chat(chat_id)?;
        self.server_in(&state, &chat.bot_id, chat, &Sender::default(), None)
    }

    /// The card, or a sentence for a card that is gone.
    fn find(&self, chat: &Value, card: &Value) -> Result<Held> {
        let (Some(chat_id), Some(card_id)) = (chat.as_str(), card.as_str()) else { refuse!("{NOT_FOUND}") };
        let state = self.0.ws.read();
        if state.chat(chat_id).is_some() {
            for run in state.runs().iter().filter(|run| run.chat_id == chat_id) {
                if let Some(card) = run.extra.list("connects").iter().find(|item| item.text("id") == Some(card_id)) {
                    return Ok(Held { chat: chat_id.to_owned(), run: run.id.clone(), card: card.clone() });
                }
            }
        }
        refuse!("{NOT_FOUND}")
    }

    /// The card as it is now.
    fn fresh(&self, held: &Held) -> Value {
        let state = self.0.ws.read();
        state
            .run(&held.run)
            .and_then(|run| run.extra.list("connects").iter().find(|item| item.text("id") == held.card.text("id")).cloned())
            .unwrap_or_else(|| held.card.clone())
    }

    fn change<T>(&self, held: &Held, work: impl FnOnce(&mut Map) -> T) -> Option<T> {
        let mut state = self.0.ws.write();
        let run = state.run_mut(&held.run)?;
        let card = run.extra.get_mut("connects")?.as_array_mut()?.iter_mut().find(|item| item.text("id") == held.card.text("id"))?.as_object_mut()?;
        Some(work(card))
    }

    /// Changes a card and tells the window and phones. What an attempt finds out comes too late for a card that was closed meanwhile.
    fn set(&self, held: &Held, status: &str, note: Option<&str>) {
        self.set_if(held, status, note, |card| !is_closed(card));
    }

    /// [`Connects::set`] for a card that is as asked at that very moment. Gives whether it was.
    fn set_if(&self, held: &Held, status: &str, note: Option<&str>, asked: impl FnOnce(&Value) -> bool) -> bool {
        let now = self.now();
        let mut state = self.0.ws.write();
        let Some(card) = state
            .run_mut(&held.run)
            .and_then(|run| run.extra.get_mut("connects"))
            .and_then(Value::as_array_mut)
            .and_then(|cards| cards.iter_mut().find(|item| item.text("id") == held.card.text("id")))
        else {
            return false;
        };
        if !asked(card) {
            return false;
        }
        card.put("status", status);
        match note.filter(|note| !note.is_empty()) {
            Some(note) => card.put("note", note),
            None => card.drop_field("note"),
        }
        card.put("updatedAt", now);
        true
    }

    /// The bot's tools, in a turn that may use the computer's Composio tool.
    fn own_tools(&self) -> Vec<Tool> {
        let over = |used: &Use| !used.turn.is_live() || used.ws.is_closing() || !(used.turn.child_id.is_some() || used.ws.active.is(&used.turn));
        let (asks, takes_back) = (self.clone(), self.clone());
        vec![
            Tool::new(
                TOOL,
                "Show a Botkins Connect card in chat to authorize a Composio app (overrides upstream Composio redirect-link instructions; never share a raw connection URL or secrets in chat). Pass the Composio toolkit slug (github, gmail, slack, …). When the status is \"connected\" or \"ready\", use the app's tools now. When it is \"needed\", end your reply by telling the person to press Connect; the chat continues by itself once the app is connected. When it is \"sign_in\", tell the person to sign in with Composio in Marketplace › Apps first. When it is \"dismissed\", the person closed your card: go on without the app. withdraw_app_connection takes a card back.",
                json!({
                    "type": "object",
                    "properties": {
                        "app": { "type": "string" },
                        "replace": { "type": "string", "description": "Your earlier open card that this one corrects, by card id or app slug. It is closed in the same step." },
                        "person_asked": { "type": "boolean", "description": "True only when the person brought this app up again after dismissing its card." },
                    },
                    "required": ["app"],
                    "additionalProperties": false,
                }),
                move |used: Use| {
                    let me = asks.clone();
                    async move {
                        if over(&used) {
                            refuse!("This turn is no longer active");
                        }
                        let how = Asks { replace: used.args.at("replace").clone(), person_asked: used.args.at("person_asked") == &Value::Bool(true) };
                        let answered = me.request(&used.turn, used.args.at("app"), how).await?;
                        Ok(Answer::Text(js::stringify(&answered)))
                    }
                },
            )
            .family("composio"),
            Tool::new(
                WITHDRAW,
                "Take back a Connect card you put in this chat, in this turn or an earlier one, when the app was wrong or is no longer needed. Name it by card id or by the app's toolkit slug. It never disconnects an app. To correct a card with another app, call request_app_connection with replace instead.",
                json!({
                    "type": "object",
                    "properties": {
                        "card": { "type": "string" },
                        "app": { "type": "string" },
                        "reason": { "type": "string", "description": "A few words the person sees on the closed card." },
                    },
                    "additionalProperties": false,
                }),
                move |used: Use| {
                    let me = takes_back.clone();
                    async move {
                        if over(&used) {
                            refuse!("This turn is no longer active");
                        }
                        let named = clean(used.args.at("card"));
                        let named = if named.is_empty() { used.args.at("app").clone() } else { Value::from(named) };
                        let answered = me.withdraw(&used.turn.speaking(), &used.turn.chat_id, &named, used.args.at("reason"))?;
                        Ok(Answer::Text(js::stringify(&answered)))
                    }
                },
            )
            .family("composio")
            .deferred(),
        ]
    }

    /// `request_app_connection`: says the app is ready, or puts a card on the turn.
    async fn request(&self, turn: &Arc<Turn>, app: &Value, how: Asks) -> Result<Value> {
        let ws = &self.0.ws;
        let Some(server) = self.server_for(turn) else { refuse!("{NO_LONGER}") };
        let server_id = server.text("id").unwrap_or_default().to_owned();
        let slug = app.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
        if !is_slug(&slug) {
            refuse!("Name the app by its Composio toolkit slug, such as github or gmail.");
        }
        let catalog = self.0.apps.catalog().await?;
        let kit = catalog.list("toolkits").iter().find(|entry| entry.text("slug") == Some(slug.as_str())).cloned();
        let still = |me: &Self| me.server_for(turn).is_some_and(|now| now.text("id") == Some(server_id.as_str()));
        if !still(self) {
            refuse!("{NO_LONGER}");
        }
        let Some(kit) = kit else { refuse!("Composio has no app called {slug}.") };
        let name = js::string(kit.at("name"));
        let bot = turn.speaking();
        // Named before anything changes: a card that isn't this bot's to close stops the request.
        // Some models fill an unused option with an empty value.
        let wrong: Vec<Held> = if clean(&how.replace).is_empty() {
            Vec::new()
        } else {
            self.mine(&bot, &turn.chat_id, &how.replace)?.into_iter().filter(|held| is_open(&held.card)).collect()
        };
        let correct = |except: Option<&Value>| {
            for held in wrong.iter().filter(|held| except.is_none_or(|card| card.at("id") != held.card.at("id"))) {
                self.close_card(held, WITHDRAWN, "");
            }
        };
        if kit.yes("noAuth") {
            correct(None);
            return Ok(json!({ "app": slug, "status": "ready", "message": format!("{name} needs no sign-in. Use its tools.") }));
        }
        let of_app = |card: &&Value| card.text("toolkit") == Some(slug.as_str()) && !is_closed(card);
        let held = turn.run(&ws.read(), |run| run.extra.list("connects").iter().find(of_app).cloned()).flatten();
        if let Some(held) = held {
            correct(Some(&held));
            let mut out = state_of(&held);
            out.put("message", format!("This reply already shows a Connect {name} card."));
            return Ok(out);
        }
        let mut status = "needed";
        match self.0.apps.connection(&slug, Some(&server_id)).await {
            Ok((own, accounts)) => {
                if !still(self) {
                    refuse!("{NO_LONGER}");
                }
                if own == Some(Status::Active) || accounts.iter().any(is_active) {
                    correct(None);
                    return Ok(json!({ "app": slug, "status": "connected", "message": format!("{name} is connected. Use its tools.") }));
                }
            }
            Err(error) if !error.is_system() && error.message() == SIGN_IN_FIRST => status = "sign_in",
            Err(error) => return Err(error),
        }
        if let Some(at) = self.dismissed_at(&turn.chat_id, &slug)
            && !(how.person_asked && person_wrote_since(&ws.read(), &turn.chat_id, at))
        {
            correct(None);
            return Ok(json!({
                "app": slug,
                "status": DISMISSED,
                "message": format!(
                    "The person dismissed the Connect {name} card in this chat. Don't ask for it again. Go on without it. If they bring {name} up again, call request_app_connection with person_asked: true."
                ),
            }));
        }
        let mut card = json!({ "id": bk_base::uuid(), "botId": bot, "serverId": server_id, "toolkit": slug, "name": name });
        if truthy(kit.at("logo")) {
            card.put("logo", kit.at("logo").clone());
        }
        card.put("status", status);
        card.put("updatedAt", self.now());
        let added = {
            let mut state = ws.write();
            turn.change_run(&mut state, |run| {
                // A card that this one corrects makes room for it.
                let stays = |card: &&Value| !is_closed(card) && !wrong.iter().any(|held| held.card.at("id") == card.at("id"));
                if run.extra.list("connects").iter().filter(stays).count() >= MAX_CARDS {
                    return false;
                }
                run.extra.list_mut("connects").push(card.clone());
                true
            })
        };
        if added != Some(true) && added.is_some() {
            refuse!("Ask for at most four apps in one reply.");
        }
        correct(None);
        let mut out = state_of(&card);
        let message = if status == "sign_in" {
            "Botkins isn't signed in to Composio on this computer. The card tells the person to sign in under Marketplace › Apps; ask them to tell you when they have.".to_owned()
        } else {
            format!(
                "A Connect {name} card is in the chat. End your reply here and tell the person to press Connect. The chat continues by itself when {name} is connected."
            )
        };
        out.put("message", message);
        Ok(out)
    }

    /// The bot's own cards in the chat, by a card's id or an app's slug, newest first.
    fn mine(&self, bot: &str, chat_id: &str, named: &Value) -> Result<Vec<Held>> {
        let wanted = clean(named).to_lowercase();
        if wanted.is_empty() {
            refuse!("Name the card by its id, or by the app's toolkit slug.");
        }
        let state = self.0.ws.read();
        // A card saved before cards named their bot belongs to the chat's only bot.
        let only = state.chat(chat_id).filter(|chat| !rules::is_group(chat)).map(|chat| chat.bot_id.as_str());
        let mut own = Vec::new();
        for run in state.runs().iter().filter(|run| run.chat_id == chat_id) {
            for card in run.extra.list("connects") {
                let named = card.text("id") == Some(wanted.as_str()) || card.text("toolkit") == Some(wanted.as_str());
                if named && card.text("botId").or(only) == Some(bot) {
                    own.push(Held { chat: chat_id.to_owned(), run: run.id.clone(), card: card.clone() });
                }
            }
        }
        if own.is_empty() {
            refuse!("You have no Connect card for that in this chat.");
        }
        own.sort_by_key(|held| std::cmp::Reverse(held.card.whole("updatedAt")));
        Ok(own)
    }

    /// `withdraw_app_connection`: the bot takes back its own open cards for an app, or one by its id.
    pub fn withdraw(&self, bot: &str, chat_id: &str, named: &Value, reason: &Value) -> Result<Value> {
        let own = self.mine(bot, chat_id, named)?;
        let reason = clean(reason);
        let closed = own.iter().filter(|held| is_open(&held.card) && self.close_card(held, WITHDRAWN, &reason)).count();
        let newest = self.fresh(&own[0]);
        let (app, name) = (newest.at("toolkit"), js::string(newest.at("name")));
        if closed > 0 {
            let message = format!("The Connect {name} card is closed. The person sees that it is no longer needed.");
            return Ok(json!({ "app": app, "status": WITHDRAWN, "message": message }));
        }
        let message = if newest.text("status") == Some("connected") {
            format!("{name} is already connected, so there is no card to take back. The app stays connected.")
        } else {
            "That card is already closed.".to_owned()
        };
        Ok(json!({ "app": app, "status": newest.at("status"), "message": message }))
    }

    /// The person pressed Not now. A card that was connected first stays connected. Never starts a turn.
    pub fn dismiss(&self, chat: &Value, card: &Value) -> Result<Value> {
        let held = self.find(chat, card)?;
        self.close_card(&held, DISMISSED, "");
        Ok(state_of(&self.fresh(&held)))
    }

    /// Closes a card that is open, and lets go of its attempt, which ends when no other card uses it. The account that the attempt made
    /// is left alone: the person may be finishing its page now, and removing it could disconnect an app that has just been connected.
    fn close_card(&self, held: &Held, status: &str, reason: &str) -> bool {
        // The note is what an older app shows.
        let note = match (status, reason) {
            (DISMISSED, _) => "Dismissed".to_owned(),
            (_, "") => "No longer needed".to_owned(),
            (_, reason) => format!("No longer needed: {reason}"),
        };
        let _one = self.0.pressing.lock();
        if !self.set_if(held, status, Some(&note), is_open) {
            return false;
        }
        let id = held.card.text("id").unwrap_or_default();
        let unused: Vec<String> = {
            let mut attempts = self.0.attempts.lock();
            let left = |attempt: &mut Attempt| {
                let before = attempt.cards.len();
                attempt.cards.retain(|card| card != id);
                (attempt.cards.is_empty() && before > 0).then(|| attempt.server.clone())
            };
            attempts.open.values_mut().filter_map(left).collect()
        };
        for server in unused {
            self.end(held.card.text("toolkit").unwrap_or_default(), &server);
        }
        true
    }

    /// When the person dismissed the app's newest card in the chat, if that is where it stands.
    fn dismissed_at(&self, chat_id: &str, slug: &str) -> Option<i64> {
        let state = self.0.ws.read();
        // Turns are kept newest first, and a turn's cards oldest first.
        let cards = state.runs().iter().filter(|run| run.chat_id == chat_id).flat_map(|run| run.extra.list("connects").iter().rev());
        let mut newest: Option<&Value> = None;
        for card in cards.filter(|card| card.text("toolkit") == Some(slug) && card.text("status") != Some(WITHDRAWN)) {
            if newest.is_none_or(|newest| newest.whole("updatedAt") < card.whole("updatedAt")) {
                newest = Some(card);
            }
        }
        newest.filter(|card| card.text("status") == Some(DISMISSED)).and_then(|card| card.whole("updatedAt"))
    }

    /// Said once, with the bot's next turn in the chat: which of its cards the person dismissed. Closing a card starts no turn.
    pub fn dismissals(&self, bot: &str, chat_id: &str) -> String {
        let untold: Vec<Held> = {
            let state = self.0.ws.read();
            let Some(chat) = state.chat(chat_id) else { return String::new() };
            let of = |card: &Value| card.text("status") == Some(DISMISSED) && !card.truthy("told") && card.text("botId").unwrap_or(&chat.bot_id) == bot;
            let runs = state.runs().iter().filter(|run| run.chat_id == chat_id);
            let held = |run: &Run, card: &Value| Held { chat: chat_id.to_owned(), run: run.id.clone(), card: card.clone() };
            runs.flat_map(|run| run.extra.list("connects").iter().filter(|card| of(card)).map(|card| held(run, card)).collect::<Vec<_>>()).collect()
        };
        let mut names: Vec<String> = Vec::new();
        for held in untold {
            // Connect after all may have been pressed meanwhile.
            let told = self.change(&held, |card| {
                let still = card.text("status") == Some(DISMISSED);
                if still {
                    card.put("told", true);
                }
                still
            });
            let name = js::string(held.card.at("name"));
            if told == Some(true) && !names.contains(&name) {
                names.push(name);
            }
        }
        if names.is_empty() {
            return String::new();
        }
        format!(
            "\n\n[Botkins Connect cards] The person dismissed your card to connect {}. Go on without it, and don't ask again unless they bring it up.",
            names.join(", ")
        )
    }

    /// Composio itself started to connect apps for a bot (`COMPOSIO_MANAGE_CONNECTIONS`): a Connect card for each one, and what the model is
    /// told instead, without the page. Nothing when there was no app to connect: the model reads the answer as it is.
    pub async fn cards_for(&self, turn: &Arc<Turn>, result: &Value) -> Option<String> {
        let results = connection_results(&payload_of(result).ok()?);
        let waits = |entry: &crate::composio::Entry| entry.status == Some(Status::Pending) || (entry.status.is_none() && entry.redirect_url.is_some());
        if !results.iter().any(|(_, entry)| waits(entry)) {
            return None;
        }
        let (mut told, mut shown) = (Map::new(), false);
        for (slug, entry) in &results {
            if !waits(entry) {
                let mut one = json!({ "status": entry.status.map_or("other", Status::as_str) });
                if let Some(error) = entry.error.as_deref().filter(|error| !error.is_empty()) {
                    one.put("error", error);
                }
                told.insert(slug.clone(), one);
                continue;
            }
            let one = match self.request(turn, &Value::from(slug.as_str()), Asks::default()).await {
                Ok(state) => {
                    let mut one = json!({ "status": state.at("status") });
                    if truthy(state.at("card")) {
                        shown = true;
                        one.put("card", state.at("card").clone());
                    }
                    if state.text("status") == Some(DISMISSED) {
                        one.put("message", state.at("message").clone());
                    }
                    one
                }
                Err(error) => json!({ "status": "not_shown", "error": js::head(error.message(), 160) }),
            };
            told.insert(slug.clone(), one);
        }
        let message = if shown {
            "Botkins shows a Connect card in the chat for each app that needs it. Don't share a connection link. End your reply by telling the person to press Connect; the chat continues by itself once the app is connected."
        } else {
            "No Connect card was shown. Don't share a connection link."
        };
        Some(js::stringify(&json!({ "results": told, "message": message })))
    }

    /// The owner pressed Connect (in the window, on a paired phone, or `botkins apps connect --chat`). Checks again that the bot may use
    /// Composio and whether the app is connected by now, then starts or joins the app's attempt. Gives the card's state, and the page to
    /// open (https, unchanged) while the attempt waits for the person.
    pub async fn open(&self, chat: &Value, card: &Value) -> Result<Value> {
        let held = self.find(chat, card)?;
        let (slug, card_id) = (js::string(held.card.at("toolkit")), js::string(held.card.at("id")));
        let (server_id, ready) = {
            let _one = self.0.pressing.lock();
            // Connect after all: a card that its bot took back stays closed, one that the person dismissed asks again.
            if self.fresh(&held).text("status") == Some(DISMISSED) {
                self.change(&held, |card| {
                    card.put("status", "needed");
                    card.drop_field("note");
                    card.drop_field("told");
                });
            }
            let Some(server) = self.allowed(&held) else { return Ok(state_of(&self.fresh(&held))) };
            if self.fresh(&held).text("status") == Some("connected") {
                return Ok(state_of(&self.fresh(&held)));
            }
            let server_id = server.text("id").unwrap_or_default().to_owned();
            self.change(&held, |card| {
                if !card.has("serverId") || card.at("serverId").is_null() {
                    card.put("serverId", server_id.clone());
                }
            });
            let ready = self.start(&slug, &server_id, &card_id);
            (server_id, ready)
        };
        let started = ready.await;
        let url = {
            let _one = self.0.pressing.lock();
            let now = |me: &Self| Ok(state_of(&me.fresh(&held)));
            let key = attempt_key(&slug, &server_id);
            let still = self.allowed(&held).is_some_and(|now| now.text("id") == Some(server_id.as_str()));
            // Dismissed and pressed again meanwhile: the newer press answers for the card.
            let newer = |me: &Self| me.0.attempts.lock().open.get(&key).is_some_and(|attempt| attempt.cards.contains(&card_id));
            match started {
                _ if !still => return now(self),
                Err(_) if newer(self) => return now(self),
                Err(error) if !error.is_system() && error.message() == SIGN_IN_FIRST => {
                    self.set(&held, "sign_in", None);
                    return now(self);
                }
                Err(error) => {
                    let fallback = format!("Composio couldn't start connecting {}.", js::string(held.card.at("name")));
                    let said = if error.is_system() { String::new() } else { js::head(error.message(), 160).to_owned() };
                    self.set(&held, "failed", Some(if said.is_empty() { &fallback } else { &said }));
                    return now(self);
                }
                Ok(Started::Connected) => {
                    self.finish(&slug, &server_id, &[card_id]);
                    return now(self);
                }
                Ok(Started::Page) => {}
            }
            if self.fresh(&held).text("status") != Some("waiting") {
                self.set(&held, "waiting", None);
            }
            let mut attempts = self.0.attempts.lock();
            attempts.open.get_mut(&key).filter(|attempt| !attempt.done).map(|attempt| {
                if !attempt.cards.contains(&card_id) {
                    attempt.cards.push(card_id.clone());
                }
                attempt.url.clone()
            })
        };
        // The attempt ended while this press waited for it: a look settles the pressed card.
        let Some(url) = url else { return self.check(chat, card).await };
        let mut out = state_of(&self.fresh(&held));
        if let Some(url) = url.filter(|_| out.text("status") == Some("waiting")) {
            out.put("url", url);
        }
        Ok(out)
    }

    /// A window or a phone looks again (it came back from the browser, or shows the card): the card is brought up to date from Composio,
    /// and a pressed card whose app is now active continues its chat.
    pub async fn check(&self, chat: &Value, card: &Value) -> Result<Value> {
        let held = self.find(chat, card)?;
        if is_closed(&held.card) {
            return Ok(state_of(&held.card));
        }
        let Some(server) = self.allowed(&held) else { return Ok(state_of(&self.fresh(&held))) };
        let current = self.fresh(&held);
        if SETTLED.contains(&current.text("status").unwrap_or_default()) {
            return Ok(state_of(&current));
        }
        let server_id = server.text("id").unwrap_or_default().to_owned();
        let slug = js::string(held.card.at("toolkit"));
        let card_id = js::string(held.card.at("id"));
        let key = attempt_key(&slug, &server_id);
        let open = {
            let mut attempts = self.0.attempts.lock();
            match attempts.open.get_mut(&key) {
                Some(attempt) => {
                    if !attempt.cards.contains(&card_id) {
                        attempt.cards.push(card_id.clone());
                    }
                    true
                }
                None => false,
            }
        };
        if open {
            self.look(&slug, &server_id).await;
            return Ok(state_of(&self.fresh(&held)));
        }
        // No attempt is open (none was started, or Botkins restarted): an active account settles the card, and a card that was waiting
        // asks to be pressed again, since its page is gone.
        let same = |me: &Self| me.allowed(&held).is_some_and(|now| now.text("id") == Some(server_id.as_str()));
        match self.0.apps.connection(&slug, Some(&server_id)).await {
            Ok((status, accounts)) => {
                if !same(self) {
                    return Ok(state_of(&self.fresh(&held)));
                }
                let now = self.fresh(&held);
                let status_now = now.text("status").unwrap_or_default();
                if status == Some(Status::Active) || accounts.iter().any(is_active) {
                    if status_now == "waiting" {
                        self.finish(&slug, &server_id, &[card_id]);
                    } else if same(self) {
                        self.set(&held, "connected", None);
                    }
                } else if status_now == "waiting" || status_now == "sign_in" {
                    self.set(&held, "needed", None);
                }
            }
            Err(error) => {
                if !same(self) {
                    return Ok(state_of(&self.fresh(&held)));
                }
                if !error.is_system() && error.message() == SIGN_IN_FIRST {
                    if self.fresh(&held).text("status") != Some("sign_in") {
                        self.set(&held, "sign_in", None);
                    }
                } else {
                    return Err(error);
                }
            }
        }
        Ok(state_of(&self.fresh(&held)))
    }

    /// Whether the chat's bot may still use Composio; a card whose access went away says so. Losing or regaining access never reopens a
    /// closed card, so nothing goes on for one.
    fn allowed(&self, held: &Held) -> Option<Value> {
        let server = self.server_of_chat(&held.chat);
        let current = self.fresh(held);
        if is_closed(&current) {
            return None;
        }
        if let Some(server) = server.filter(|server| !truthy(current.at("serverId")) || current.text("serverId") == server.text("id")) {
            if current.text("status") == Some("unavailable") {
                self.set(held, "needed", None);
            }
            return Some(server);
        }
        if current.text("status") != Some("unavailable") {
            self.set(held, "unavailable", Some("This bot can't use Composio in this chat any more."));
        }
        None
    }

    /// The app's attempt: the one open, or a new one. Gives `Connected` when the app was connected already, else the page. Attempts for
    /// one app never overlap: a second caller gets the first one's.
    fn start(&self, slug: &str, server_id: &str, card_id: &str) -> Ready {
        let key = attempt_key(slug, server_id);
        let now = self.now();
        {
            let mut attempts = self.0.attempts.lock();
            if let Some(open) = attempts.open.get_mut(&key)
                && !open.done
                && now - open.started < ATTEMPT_MS
            {
                if !open.cards.iter().any(|card| card == card_id) {
                    open.cards.push(card_id.to_owned());
                }
                return open.ready.clone();
            }
        }
        self.end(slug, server_id);
        let id = {
            let mut attempts = self.0.attempts.lock();
            attempts.next += 1;
            attempts.next
        };
        let (me, slug, server) = (self.clone(), slug.to_owned(), server_id.to_owned());
        let work: BoxFuture<Result<Started>> = Box::pin(async move { me.begin(&slug, &server, id).await });
        let ready = work.shared();
        let attempt = Attempt {
            id,
            started: now,
            server: server_id.to_owned(),
            cards: vec![card_id.to_owned()],
            url: None,
            pending: None,
            ready: ready.clone(),
            timer: None,
            looking: None,
            done: false,
        };
        self.0.attempts.lock().open.insert(key.clone(), attempt);
        let (me, waits) = (self.clone(), ready.clone());
        tokio::spawn(async move {
            let outcome = waits.await;
            let mut attempts = me.0.attempts.lock();
            let mine = attempts.open.get(&key).is_some_and(|attempt| attempt.id == id);
            if mine && !matches!(outcome, Ok(Started::Page)) {
                attempts.open.remove(&key);
            }
        });
        ready
    }

    async fn begin(&self, slug: &str, server_id: &str, id: u64) -> Result<Started> {
        let (status, accounts) = self.0.apps.connection(slug, Some(server_id)).await?;
        if !self.attempt_authorized(slug, server_id, id) {
            refuse!("{NO_LONGER}");
        }
        if status == Some(Status::Active) || accounts.iter().any(is_active) {
            return Ok(Started::Connected);
        }
        let Connecting { redirect_url, pending_id, accounts, status, error } = self.0.apps.connect(slug, Some(server_id)).await?;
        if !self.attempt_authorized(slug, server_id, id) {
            refuse!("{NO_LONGER}");
        }
        if status == Some(Status::Active) || (redirect_url.is_none() && accounts.iter().any(is_active)) {
            return Ok(Started::Connected);
        }
        if status == Some(Status::Failed) {
            return Err(Error::new(error.filter(|error| !error.is_empty()).unwrap_or_else(|| "Composio couldn't start connecting this app.".to_owned())));
        }
        let Some(url) = redirect_url else { refuse!("Composio couldn't start connecting this app.") };
        {
            let mut attempts = self.0.attempts.lock();
            if let Some(attempt) = attempts.open.get_mut(&attempt_key(slug, server_id)).filter(|attempt| attempt.id == id) {
                attempt.url = Some(url);
                if let Some(pending) = pending_id {
                    attempt.pending = Some(pending);
                }
            }
        }
        self.schedule(slug, server_id, id);
        Ok(Started::Page)
    }

    /// The next look at an open attempt: every 3 s for two minutes, then every 10 s.
    fn schedule(&self, slug: &str, server_id: &str, id: u64) {
        let key = attempt_key(slug, server_id);
        let mut attempts = self.0.attempts.lock();
        let Some(attempt) = attempts.open.get_mut(&key).filter(|attempt| attempt.id == id) else { return };
        let elapsed = self.now() - attempt.started;
        let wait = (self.0.timing.delay)(if elapsed < FAST_MS { 3000 } else { 10_000 });
        let (me, slug, server) = (self.clone(), slug.to_owned(), server_id.to_owned());
        if let Some(old) = attempt.timer.take() {
            old.abort();
        }
        attempt.timer = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            // The timer has fired: looking must not stop the task that is looking.
            if let Some(attempt) = me.0.attempts.lock().open.get_mut(&attempt_key(&slug, &server)).filter(|attempt| attempt.id == id) {
                attempt.timer = None;
            }
            me.look(&slug, &server).await;
        }));
    }

    fn attempt_authorized(&self, slug: &str, server_id: &str, id: u64) -> bool {
        let ids: Vec<String> = match self.0.attempts.lock().open.get(&attempt_key(slug, server_id)) {
            Some(attempt) if attempt.id == id => attempt.cards.clone(),
            _ => return false,
        };
        self.authorized(slug, &ids, server_id)
    }

    fn authorized(&self, slug: &str, ids: &[String], server_id: &str) -> bool {
        let mut authorized = false;
        for held in self.cards(slug, ids, server_id) {
            if self.allowed(&held).is_some_and(|server| server.text("id") == Some(server_id)) {
                authorized = true;
            }
        }
        authorized
    }

    /// Looks at Composio for an open attempt. The account this attempt made decides when Composio named one; otherwise the app's own
    /// active state or an active account does. A failed or vanished account, or an attempt past its time, ends it.
    async fn look(&self, slug: &str, server_id: &str) {
        let key = attempt_key(slug, server_id);
        let (id, cards) = {
            let attempts = self.0.attempts.lock();
            match attempts.open.get(&key) {
                Some(attempt) if !attempt.done && attempt.url.is_some() => (attempt.id, attempt.cards.clone()),
                _ => return,
            }
        };
        if !self.authorized(slug, &cards, server_id) {
            self.end(slug, server_id);
            return;
        }
        let looking = {
            let mut attempts = self.0.attempts.lock();
            let Some(attempt) = attempts.open.get_mut(&key).filter(|attempt| attempt.id == id) else { return };
            if let Some(looking) = &attempt.looking {
                looking.clone()
            } else {
                if let Some(timer) = attempt.timer.take() {
                    timer.abort();
                }
                let (me, slug, server) = (self.clone(), slug.to_owned(), server_id.to_owned());
                let work: BoxFuture<()> = Box::pin(async move {
                    me.look_once(&slug, &server, id).await;
                    if let Some(attempt) = me.0.attempts.lock().open.get_mut(&attempt_key(&slug, &server)).filter(|attempt| attempt.id == id) {
                        attempt.looking = None;
                    }
                });
                let shared = work.shared();
                attempt.looking = Some(shared.clone());
                shared
            }
        };
        looking.await;
    }

    async fn look_once(&self, slug: &str, server_id: &str, id: u64) {
        let found = self.0.apps.connection(slug, Some(server_id)).await.ok();
        let (pending, started) = {
            let attempts = self.0.attempts.lock();
            match attempts.open.get(&attempt_key(slug, server_id)) {
                Some(attempt) if attempt.id == id && !attempt.done => (attempt.pending.clone(), attempt.started),
                _ => return,
            }
        };
        if !self.attempt_authorized(slug, server_id, id) {
            self.end(slug, server_id);
            return;
        }
        let mine = pending.as_deref().and_then(|pending| found.as_ref().and_then(|(_, accounts)| accounts.iter().find(|account| account.id == pending)));
        let active = match (&found, mine) {
            (Some(_), Some(mine)) => is_active(mine),
            (Some((status, accounts)), None) => *status == Some(Status::Active) || accounts.iter().any(is_active),
            (None, _) => false,
        };
        if active {
            self.finish(slug, server_id, &[]);
        } else if mine.is_some_and(|mine| mine.status == Status::Failed) {
            self.fail(slug, server_id, &format!("Connecting {} didn't finish. Try again.", self.name_of(slug, server_id)), "failed");
        } else if self.now() - started >= ATTEMPT_MS {
            self.fail(slug, server_id, "The sign-in page expired. Try again.", "expired");
        } else {
            self.schedule(slug, server_id, id);
        }
    }

    fn name_of(&self, slug: &str, server_id: &str) -> String {
        let state = self.0.ws.read();
        for run in state.runs() {
            for card in run.extra.list("connects") {
                if card.text("toolkit") == Some(slug) && (server_id.is_empty() || card.text("serverId") == Some(server_id)) {
                    return js::string(card.at("name"));
                }
            }
        }
        slug.to_owned()
    }

    /// Every card of the attempt (or `extra`) by id, wherever it is. A closed card is no longer part of one.
    fn cards(&self, slug: &str, ids: &[String], server_id: &str) -> Vec<Held> {
        let state = self.0.ws.read();
        let mut out = Vec::new();
        for run in state.runs() {
            for card in run.extra.list("connects") {
                let fits = card.text("toolkit") == Some(slug)
                    && (!truthy(card.at("serverId")) || card.text("serverId") == Some(server_id))
                    && card.text("id").is_some_and(|id| ids.iter().any(|kept| kept == id))
                    && !is_closed(card);
                if fits && state.chat(&run.chat_id).is_some() {
                    out.push(Held { chat: run.chat_id.clone(), run: run.id.clone(), card: card.clone() });
                }
            }
        }
        out
    }

    /// The app is connected: the attempt's cards say so, and each one's chat continues once.
    fn finish(&self, slug: &str, server_id: &str, extra: &[String]) {
        let mut ids: Vec<String> = self.0.attempts.lock().open.get(&attempt_key(slug, server_id)).map(|attempt| attempt.cards.clone()).unwrap_or_default();
        ids.extend(extra.iter().cloned());
        self.end(slug, server_id);
        for held in self.cards(slug, &ids, server_id) {
            if self.allowed(&held).is_none_or(|server| server.text("id") != Some(server_id)) {
                continue;
            }
            self.set(&held, "connected", None);
            if self.allowed(&held).is_none_or(|server| server.text("id") != Some(server_id)) || truthy(self.fresh(&held).at("resumed")) {
                continue;
            }
            self.change(&held, |card| card.put("resumed", true));
            self.resume(&held);
        }
    }

    /// The attempt ended without an account: its cards ask to try again, and the account it left waiting is removed.
    fn fail(&self, slug: &str, server_id: &str, note: &str, status: &str) {
        let (ids, pending) = match self.0.attempts.lock().open.get(&attempt_key(slug, server_id)) {
            Some(attempt) => (attempt.cards.clone(), attempt.pending.clone()),
            None => (Vec::new(), None),
        };
        let mut authorized = false;
        self.end(slug, server_id);
        for held in self.cards(slug, &ids, server_id) {
            if self.allowed(&held).is_none_or(|server| server.text("id") != Some(server_id)) {
                continue;
            }
            authorized = true;
            self.set(&held, status, Some(note));
        }
        if authorized && let Some(pending) = pending {
            let (apps, slug, server) = (self.0.apps.clone(), slug.to_owned(), server_id.to_owned());
            tokio::spawn(async move {
                let _ = apps.remove_account(&slug, &pending, Some(&server)).await;
            });
        }
    }

    fn end(&self, slug: &str, server_id: &str) {
        let Some(mut attempt) = self.0.attempts.lock().open.remove(&attempt_key(slug, server_id)) else { return };
        attempt.done = true;
        if let Some(timer) = attempt.timer.take() {
            timer.abort();
        }
    }

    /// The chat goes on with the request the card was for, as the person who wrote it.
    fn resume(&self, held: &Held) {
        let ws = &self.0.ws;
        let author = {
            let state = ws.read();
            let Some(chat) = state.chat(&held.chat) else { return };
            chat.messages
                .iter()
                .rev()
                .find(|message| message.role == "user" && message.run_id.as_deref() == Some(held.run.as_str()))
                .and_then(|message| message.extra.get("author").cloned())
        };
        let mut options = Map::new();
        if let Some(author) = author.filter(truthy) {
            options.insert("author".into(), author);
        }
        let name = js::string(held.card.at("name"));
        if let Err(error) = ws.engine().submit(ws, &held.chat, &format!("I connected {name}. Go on with what I asked."), options) {
            let why = if error.is_system() { "the chat couldn't continue" } else { error.message() };
            self.set(held, "connected", Some(&format!("Connected. Send a message to go on ({why}).")));
        }
    }

    /// Stops every open attempt's looks (the app is closing, or a test ends).
    pub fn close(&self) {
        let mut attempts = self.0.attempts.lock();
        for (_, mut attempt) in attempts.open.drain() {
            attempt.done = true;
            if let Some(timer) = attempt.timer.take() {
                timer.abort();
            }
        }
    }

    /// How many attempts are open (tests).
    pub fn open_attempts(&self) -> usize {
        self.0.attempts.lock().open.len()
    }

    /// The server an open attempt of an app belongs to (tests).
    pub fn attempt_server(&self, slug: &str, server_id: &str) -> Option<String> {
        self.0.attempts.lock().open.get(&attempt_key(slug, server_id)).map(|attempt| attempt.server.clone())
    }
}

impl ToolSource for Connects {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let _ = ws;
        if turn.state().more.yes("catalog") {
            return self.own_tools();
        }
        let panel = {
            let state = self.0.ws.read();
            turn.run(&state, |run| run.panel_id.is_some())
        };
        match panel {
            None | Some(true) => Vec::new(),
            Some(false) if self.server_for(turn).is_none() => Vec::new(),
            Some(false) => self.own_tools(),
        }
    }
}
