//! Connect cards that are closed before they are connected (`connects.mjs`): the person dismisses one, or its bot takes it back.
//! A closed card waits for nobody, never goes on with its chat, and never touches an account.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_connects::{
    composio::{Account, Apps, Connecting, Status},
    connects::{Connects, TOOL, Timing, WITHDRAW},
};
use bk_core::{Answer, Begin, BoxFuture, Engine, Headless, Opening, Sent, ToolSource, Turn, Use, Workspace, rules};
use bk_state::{Bot, Chat, Message, Run};
use parking_lot::Mutex;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const PAGE: &str = "https://connect.composio.dev/link/ln_secret";

/// Composio, whose answers wait while the gate is shut.
struct Fake {
    accounts: Mutex<HashMap<String, Vec<(String, Status)>>>,
    looks: AtomicUsize,
    connects: AtomicUsize,
    removed: Mutex<Vec<String>>,
    open: watch::Sender<bool>,
}

impl Fake {
    fn set(&self, app: &str, accounts: &[(&str, Status)]) {
        self.accounts.lock().insert(app.into(), accounts.iter().map(|(id, status)| ((*id).to_owned(), *status)).collect());
    }

    fn looks(&self) -> usize {
        self.looks.load(Ordering::SeqCst)
    }
}

impl Apps for Fake {
    fn catalog(&self) -> BoxFuture<Result<Value>> {
        let app = |slug: &str, name: &str| json!({ "slug": slug, "name": name, "logo": null, "noAuth": slug == "hackernews" });
        let apps = [("github", "GitHub"), ("gmail", "Gmail"), ("slack", "Slack"), ("notion", "Notion"), ("linear", "Linear"), ("hackernews", "Hacker News")];
        let toolkits: Vec<Value> = apps.iter().map(|(slug, name)| app(slug, name)).collect();
        Box::pin(async move { Ok(json!({ "toolkits": toolkits })) })
    }

    fn connection(&self, slug: &str, _server: Option<&str>) -> BoxFuture<Result<(Option<Status>, Vec<Account>)>> {
        self.looks.fetch_add(1, Ordering::SeqCst);
        let mut open = self.open.subscribe();
        let accounts = self.accounts.lock().get(slug).cloned().unwrap_or_default();
        let waited = !*self.open.borrow();
        let account = |(id, status): (String, Status)| Account { id, status, label: None };
        Box::pin(async move {
            let _ = open.wait_for(|open| *open).await;
            // An answer that was waited for finds the app connected.
            if waited {
                return Ok((Some(Status::Active), vec![account(("ca_new".into(), Status::Active))]));
            }
            Ok((None, accounts.into_iter().map(account).collect()))
        })
    }

    fn connect(&self, slug: &str, _server: Option<&str>) -> BoxFuture<Result<Connecting>> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        self.set(slug, &[("ca_new", Status::Pending)]);
        Box::pin(async { Ok(Connecting { redirect_url: Some(PAGE.into()), pending_id: Some("ca_new".into()), ..Connecting::default() }) })
    }

    fn remove_account(&self, _slug: &str, account: &str, _server: Option<&str>) -> BoxFuture<Result<()>> {
        self.removed.lock().push(account.to_owned());
        Box::pin(async { Ok(()) })
    }
}

/// An engine that only remembers what chats were told.
#[derive(Default)]
struct Told(Mutex<Vec<String>>);

impl Engine for Told {
    fn submit(&self, _ws: &Arc<Workspace>, chat: &str, _text: &str, _options: Map) -> Result<Sent> {
        self.0.lock().push(chat.to_owned());
        Ok(Sent { run: None, queued: false, over: None })
    }
}

struct World {
    ws: Arc<Workspace>,
    connects: Connects,
    apps: Arc<Fake>,
    told: Arc<Told>,
    clock: Arc<AtomicI64>,
    turns: AtomicUsize,
    dir: tempfile::TempDir,
}

/// One chat with a turn of the bot under way.
struct Talk<'a> {
    world: &'a World,
    chat: String,
    run: String,
    turn: Arc<Turn>,
}

fn open(dir: &std::path::Path) -> Arc<Workspace> {
    let opening = Opening { dir: dir.into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    Workspace::open(opening).expect("a workspace")
}

fn world() -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = open(dir.path());
    let told = Arc::new(Told::default());
    ws.put_engine(told.clone());
    for id in ["bot", "other-bot"] {
        ws.write().bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
    }
    let apps = Arc::new(Fake {
        accounts: Mutex::default(),
        looks: AtomicUsize::new(0),
        connects: AtomicUsize::new(0),
        removed: Mutex::default(),
        open: watch::channel(true).0,
    });
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let (connects, turns) = (cards(&ws, &apps, &clock), AtomicUsize::new(0));
    World { ws, connects, apps, told, clock, turns, dir }
}

fn cards(ws: &Arc<Workspace>, apps: &Arc<Fake>, clock: &Arc<AtomicI64>) -> Connects {
    let now = clock.clone();
    // The looks are never due on their own in a test: a card looks when it is asked to.
    let timing = Timing { now: Arc::new(move || now.load(Ordering::SeqCst)), delay: Arc::new(|_| 3_600_000) };
    let server = json!({ "id": "composio", "name": "composio", "type": "http", "url": "https://connect.composio.dev/mcp", "enabled": true });
    Connects::new(ws, apps.clone(), Arc::new(move |_state, _person: &str| vec![server.clone()]), timing)
}

impl World {
    fn talk(&self) -> Talk<'_> {
        let chat = format!("chat-{}", self.turns.fetch_add(1, Ordering::SeqCst));
        self.ws.write().add_chat(Chat { id: chat.clone(), bot_id: "bot".into(), ..Chat::default() });
        self.goes_on(&chat, "bot")
    }

    fn goes_on(&self, chat: &str, bot: &str) -> Talk<'_> {
        let run = format!("run-{}", self.turns.fetch_add(1, Ordering::SeqCst));
        self.ws.write().add_run(Run { id: run.clone(), chat_id: chat.into(), bot_id: Some(bot.into()), status: "Working".into(), ..Run::default() });
        let turn = Turn::new(&self.ws, Begin { chat_id: chat.into(), run_id: run.clone(), bot_id: bot.into(), ..Begin::default() });
        assert!(self.ws.active.begin(&mut self.ws.write(), &turn));
        Talk { world: self, chat: chat.into(), run, turn }
    }

    fn told(&self) -> Vec<String> {
        self.told.0.lock().clone()
    }

    async fn check(&self, chat: &str, card: &str) -> Value {
        self.connects.check(&json!(chat), &json!(card)).await.expect("a card's state")
    }

    async fn open(&self, chat: &str, card: &str) -> Value {
        self.connects.open(&json!(chat), &json!(card)).await.expect("a card's state")
    }

    fn dismiss(&self, chat: &str, card: &str) -> Value {
        self.connects.dismiss(&json!(chat), &json!(card)).expect("a card's state")
    }

    /// Opens a card on a task of its own, and gives it back when it waits for Composio.
    async fn press(&self, chat: &str, card: &str) -> tokio::task::JoinHandle<Value> {
        let (connects, chat, card, before) = (self.connects.clone(), json!(chat), json!(card), self.apps.looks());
        let press = tokio::spawn(async move { connects.open(&chat, &card).await.expect("a card's state") });
        self.waits(before + 1).await;
        press
    }

    async fn waits(&self, looks: usize) {
        for _ in 0..500 {
            if self.apps.looks() >= looks {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("Composio was never asked");
    }
}

impl Talk<'_> {
    fn tools(&self) -> Vec<bk_core::Tool> {
        self.world.connects.tools(&self.world.ws, &self.turn)
    }

    async fn run_tool(&self, name: &str, args: Value) -> std::result::Result<Value, String> {
        let tools = self.tools();
        let tool = tools.iter().find(|tool| tool.name == name).expect("the tool is offered");
        let used = Use { ws: self.world.ws.clone(), turn: self.turn.clone(), call_id: "call".into(), args, cancel: CancellationToken::new() };
        match tool.run(used).await {
            Ok(Answer::Text(text)) => Ok(serde_json::from_str(&text).expect("a JSON answer")),
            Ok(_) => panic!("a text answer"),
            Err(error) => Err(error.message().to_owned()),
        }
    }

    async fn ask_with(&self, app: &str, mut more: Value) -> std::result::Result<Value, String> {
        more.put("app", app);
        self.run_tool(TOOL, more).await
    }

    async fn ask(&self, app: &str) -> Value {
        self.ask_with(app, json!({})).await.expect("an answer")
    }

    /// Asks for an app and gives the card's id.
    async fn card(&self, app: &str) -> String {
        self.ask(app).await.text("card").expect("a card").to_owned()
    }

    async fn withdraw(&self, args: Value) -> std::result::Result<Value, String> {
        self.run_tool(WITHDRAW, args).await
    }

    fn done(&self) {
        assert!(self.world.ws.active.end(&mut self.world.ws.write(), &self.turn));
    }

    fn held(&self) -> Vec<Value> {
        self.world.ws.read().run(&self.run).map(|run| run.extra.list("connects").to_vec()).unwrap_or_default()
    }

    fn statuses(&self) -> Vec<(String, String)> {
        self.held().iter().map(|card| (card.text("toolkit").unwrap().to_owned(), card.text("status").unwrap().to_owned())).collect()
    }

    fn change(&self, work: impl FnOnce(&mut Value)) {
        let mut state = self.world.ws.write();
        work(&mut state.run_mut(&self.run).unwrap().extra.list_mut("connects")[0]);
    }
}

fn closed(state: &Value) -> (Option<&str>, Option<&str>) {
    (state.text("status"), state.text("closed"))
}

const DISMISSED: (Option<&str>, Option<&str>) = (Some("unavailable"), Some("dismissed"));
const WITHDRAWN: (Option<&str>, Option<&str>) = (Some("unavailable"), Some("withdrawn"));

#[tokio::test(flavor = "multi_thread")]
async fn a_dismissed_card_is_settled_for_good() {
    for from in ["needed", "sign_in", "failed", "expired", "unavailable"] {
        let world = world();
        let talk = world.talk();
        let card = talk.card("github").await;
        talk.done();
        talk.change(|card| card.put("status", from));
        let answer = world.dismiss(&talk.chat, &card);
        assert_eq!(closed(&answer), DISMISSED, "the answer has a state that older apps can draw");
        assert_eq!(talk.held()[0].text("status"), Some("dismissed"), "the saved card keeps the real one");

        // No look, lost access or restart brings Connect back.
        let looks = world.apps.looks();
        world.check(&talk.chat, &card).await;
        world.ws.write().bot_mut("bot").unwrap().extra.insert("mcpOff".into(), json!(["composio"]));
        world.check(&talk.chat, &card).await;
        world.ws.write().bot_mut("bot").unwrap().extra.remove("mcpOff");
        world.connects.close();
        let after = cards(&world.ws, &world.apps, &world.clock);
        assert_eq!(closed(&after.check(&json!(talk.chat), &json!(card)).await.unwrap()), DISMISSED);
        assert_eq!(talk.held()[0].text("status"), Some("dismissed"), "from {from}");
        assert_eq!(world.apps.looks(), looks, "Composio isn't asked");
        assert!(world.told().is_empty(), "dismissing starts no turn");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_card_is_closed_when_the_workspace_opens_again() {
    let world = world();
    let talk = world.talk();
    let (github, gmail) = (talk.card("github").await, talk.card("gmail").await);
    world.dismiss(&talk.chat, &github);
    talk.withdraw(json!({"card": gmail, "reason": "You meant Slack."})).await.unwrap();
    talk.done();
    let before = talk.held();
    world.ws.store().flush().await.unwrap();

    let again = open(world.dir.path());
    let held = again.read().run(&talk.run).map(|run| run.extra.list("connects").to_vec());
    assert_eq!(held, Some(before));
    let after = cards(&again, &world.apps, &world.clock);
    assert_eq!(closed(&after.check(&json!(talk.chat), &json!(github)).await.unwrap()), DISMISSED);
    assert_eq!(closed(&after.check(&json!(talk.chat), &json!(gmail)).await.unwrap()), WITHDRAWN);
}

#[tokio::test(flavor = "multi_thread")]
async fn dismissing_during_a_sign_in_stops_it_and_leaves_the_account_alone() {
    let world = world();
    let talk = world.talk();
    let card = talk.card("github").await;
    talk.done();
    assert_eq!(world.open(&talk.chat, &card).await.text("url"), Some(PAGE));
    assert_eq!(world.connects.open_attempts(), 1);
    world.dismiss(&talk.chat, &card);
    assert_eq!(world.connects.open_attempts(), 0);
    assert!(world.apps.removed.lock().is_empty(), "its page may be finishing now");

    // A sign-in that finishes late connects the app, but never goes on with the chat.
    world.apps.set("github", &[("ca_new", Status::Active)]);
    world.check(&talk.chat, &card).await;
    assert_eq!(talk.held()[0].text("status"), Some("dismissed"));
    assert!(world.told().is_empty());
    // The bot's next request says that the app is connected, and pressing Connect after all goes on.
    assert_eq!(world.talk().ask("github").await.text("status"), Some("connected"));
    assert_eq!(world.open(&talk.chat, &card).await.text("status"), Some("connected"));
    assert_eq!(world.told(), std::slice::from_ref(&talk.chat));
    // Not now after that never disconnects it.
    assert_eq!(world.dismiss(&talk.chat, &card).text("status"), Some("connected"));
    assert!(world.apps.removed.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_look_that_is_under_way_changes_nothing_of_a_dismissed_card() {
    for pressed in [true, false] {
        let world = world();
        let talk = world.talk();
        let card = talk.card("github").await;
        talk.done();
        if pressed {
            world.open(&talk.chat, &card).await;
        }
        world.apps.open.send_replace(false);
        let (connects, chat, id, before) = (world.connects.clone(), json!(talk.chat), json!(card), world.apps.looks());
        let look = tokio::spawn(async move { connects.check(&chat, &id).await.unwrap() });
        world.waits(before + 1).await;
        world.dismiss(&talk.chat, &card);
        world.apps.open.send_replace(true);
        assert_eq!(closed(&look.await.unwrap()), DISMISSED);
        assert_eq!(talk.held()[0].text("status"), Some("dismissed"));
        assert!(world.told().is_empty());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn two_chats_share_a_sign_in_and_dismissing_one_card_leaves_the_others_going() {
    let world = world();
    let (first, second) = (world.talk(), world.talk());
    let (a, b) = (first.card("github").await, second.card("github").await);
    first.done();
    second.done();
    tokio::join!(world.open(&first.chat, &a), world.open(&second.chat, &b));
    world.dismiss(&first.chat, &a);
    assert_eq!(world.connects.open_attempts(), 1);
    world.apps.set("github", &[("ca_new", Status::Active)]);
    assert_eq!(world.check(&second.chat, &b).await.text("status"), Some("connected"));
    assert_eq!(first.held()[0].text("status"), Some("dismissed"));
    assert_eq!(world.told(), std::slice::from_ref(&second.chat));
}

#[tokio::test(flavor = "multi_thread")]
async fn of_not_now_and_connect_the_later_press_decides() {
    {
        let world = world();
        let talk = world.talk();
        let card = talk.card("github").await;
        talk.done();
        world.apps.open.send_replace(false);
        let press = world.press(&talk.chat, &card).await;
        world.dismiss(&talk.chat, &card);
        world.apps.open.send_replace(true);
        let state = press.await.unwrap();
        assert_eq!(closed(&state), DISMISSED);
        assert!(state.at("url").is_null(), "no page opens for a dismissed card");
        assert_eq!(world.apps.connects.load(Ordering::SeqCst), 0);
        assert_eq!(talk.held()[0].text("status"), Some("dismissed"));
        assert_eq!(world.connects.open_attempts(), 0);
        assert!(world.told().is_empty());
    }
    {
        // Connect, Not now, then Connect again before the first press has its answer.
        let world = world();
        let talk = world.talk();
        let card = talk.card("github").await;
        talk.done();
        world.apps.open.send_replace(false);
        let first = world.press(&talk.chat, &card).await;
        world.dismiss(&talk.chat, &card);
        // The answer to the second press says that the app isn't connected.
        let before = world.apps.looks();
        world.apps.open.send_replace(true);
        let second = world.open(&talk.chat, &card).await;
        assert!(world.apps.looks() > before);
        assert!(first.await.unwrap().at("url").is_null(), "the press that was dismissed opens no page");
        assert_eq!((second.text("status"), second.text("url")), (Some("waiting"), Some(PAGE)));
        assert_eq!(talk.held()[0].text("status"), Some("waiting"));
        assert_eq!(world.apps.connects.load(Ordering::SeqCst), 1);
    }
    {
        // Connected a moment before Not now arrives: it stays connected, and the chat went on once.
        let world = world();
        let talk = world.talk();
        let card = talk.card("github").await;
        talk.done();
        world.open(&talk.chat, &card).await;
        world.apps.set("github", &[("ca_new", Status::Active)]);
        world.check(&talk.chat, &card).await;
        assert_eq!(world.dismiss(&talk.chat, &card).text("status"), Some("connected"));
        assert_eq!(world.told().len(), 1);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_bot_hears_once_and_asks_again_only_when_the_person_does() {
    let world = world();
    let talk = world.talk();
    let card = talk.card("github").await;
    assert_eq!(world.connects.dismissals("bot", &talk.chat), "");
    world.dismiss(&talk.chat, &card);
    assert!(world.told().is_empty());
    assert_eq!(world.connects.dismissals("other-bot", &talk.chat), "", "another bot isn't told of it");
    assert_eq!(
        world.connects.dismissals("bot", &talk.chat),
        "\n\n[Botkins Connect cards] The person dismissed your card to connect GitHub. Go on without it, and don't ask again unless they bring it up."
    );
    assert_eq!(world.connects.dismissals("bot", &talk.chat), "", "once");

    let again = talk.ask("github").await;
    assert_eq!(again.text("status"), Some("dismissed"));
    assert!(again.text("message").unwrap().contains("person_asked: true"));
    // The bot can't claim it: the person hasn't written since.
    assert_eq!(talk.ask_with("github", json!({"person_asked": true})).await.unwrap().text("status"), Some("dismissed"));
    let now = world.clock.fetch_add(2, Ordering::SeqCst);
    let said = |text: &str, more: Option<&str>| {
        let mut message = Message { role: "user".into(), text: Some(text.into()), time: Some(now + 1), ..Message::default() };
        if let Some(key) = more {
            message.extra.insert(key.into(), json!(true));
        }
        world.ws.write().chat_mut(&talk.chat).unwrap().messages.push(message);
    };
    // What another bot or the host itself wrote is not the person's word.
    said("connect it", Some("automatic"));
    said("connect it", Some("from"));
    assert_eq!(talk.ask_with("github", json!({"person_asked": true})).await.unwrap().text("status"), Some("dismissed"));
    said("Connect GitHub after all", None);
    assert_eq!(talk.ask("github").await.text("status"), Some("dismissed"));
    assert_eq!(talk.ask_with("github", json!({"person_asked": true})).await.unwrap().text("status"), Some("needed"));
    assert_eq!(talk.statuses().iter().map(|(_, status)| status.as_str()).collect::<Vec<_>>(), ["dismissed", "needed"]);
    // Another chat was never told no.
    assert_eq!(world.talk().ask("github").await.text("status"), Some("needed"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_takes_its_card_back_in_a_later_turn() {
    let world = world();
    let talk = world.talk();
    let card = talk.card("github").await;
    talk.done();
    world.open(&talk.chat, &card).await;
    let later = world.goes_on(&talk.chat, "bot");
    let done = later.withdraw(json!({"app": "github", "reason": "You meant\nGmail."})).await.unwrap();
    assert_eq!(done.text("status"), Some("withdrawn"));
    assert_eq!((talk.held()[0].text("status"), talk.held()[0].text("note")), (Some("withdrawn"), Some("No longer needed: You meant Gmail.")));
    assert_eq!(world.connects.open_attempts(), 0);
    // Its sign-in finishing late doesn't go on with the chat, and an old Connect press does nothing.
    world.apps.set("github", &[("ca_new", Status::Active)]);
    assert_eq!(closed(&world.check(&talk.chat, &card).await), WITHDRAWN);
    assert_eq!(closed(&world.open(&talk.chat, &card).await), WITHDRAWN);
    assert!(world.told().is_empty());
    assert_eq!(later.withdraw(json!({"card": card})).await.unwrap().text("message"), Some("That card is already closed."));
    // A card taken back is not a no from the person.
    world.apps.set("github", &[]);
    assert_eq!(later.ask("github").await.text("status"), Some("needed"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_correction_leaves_one_card_and_closed_ones_leave_room() {
    let world = world();
    let talk = world.talk();
    talk.card("gmail").await;
    assert_eq!(talk.ask_with("github", json!({"replace": "gmail"})).await.unwrap().text("status"), Some("needed"));
    assert_eq!(talk.statuses(), [("gmail".into(), "withdrawn".into()), ("github".into(), "needed".into())]);
    // A correction to an app that is connected already leaves none.
    world.apps.set("slack", &[("ca_s", Status::Active)]);
    let github = talk.held()[1].at("id").clone();
    assert_eq!(talk.ask_with("slack", json!({"replace": github})).await.unwrap().text("status"), Some("connected"));
    assert!(talk.statuses().iter().all(|(_, status)| status == "withdrawn"));
    world.apps.set("slack", &[]);
    // One that can't be made leaves the first card where it was.
    talk.ask("gmail").await;
    assert_eq!(talk.ask_with("nosuchapp", json!({"replace": "gmail"})).await, Err("Composio has no app called nosuchapp.".into()));
    assert_eq!(talk.held().last().unwrap().text("status"), Some("needed"));
    for app in ["github", "slack", "notion"] {
        talk.ask(app).await;
    }
    assert_eq!(talk.ask_with("linear", json!({})).await, Err("Ask for at most four apps in one reply.".into()));
    let replaced = talk.ask_with("linear", json!({"replace": "notion"})).await.unwrap();
    assert_eq!(replaced.text("status"), Some("needed"), "a replacement takes the place of the card it closes");
    // Some models fill the options they don't use with an empty value.
    assert_eq!(talk.withdraw(json!({"card": "", "app": "linear", "reason": null})).await.unwrap().text("status"), Some("withdrawn"));
    assert_eq!(talk.ask_with("notion", json!({"replace": ""})).await.unwrap().text("status"), Some("needed"));
    talk.withdraw(json!({"card": null, "app": "notion"})).await.unwrap();
    assert_eq!(talk.ask_with("notion", json!({"replace": null})).await.unwrap().text("status"), Some("needed"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_closes_only_its_own_cards_in_this_chat() {
    let world = world();
    let (here, there) = (world.talk(), world.talk());
    let card = here.card("github").await;
    const NONE: &str = "You have no Connect card for that in this chat.";
    assert_eq!(there.withdraw(json!({"card": card})).await, Err(NONE.into()));
    assert_eq!(there.withdraw(json!({"app": "github"})).await, Err(NONE.into()));
    assert_eq!(there.ask_with("gmail", json!({"replace": card})).await, Err(NONE.into()));
    assert!(there.held().is_empty(), "a refused correction shows no card");
    let app = json!("github");
    let take = |bot: &str| world.connects.withdraw(bot, &here.chat, &app, &Value::Null).map_err(|error| error.message().to_owned());
    assert_eq!(take("other-bot"), Err(NONE.into()));
    assert_eq!(here.withdraw(json!({})).await, Err("Name the card by its id, or by the app's toolkit slug.".into()));
    // Cards from before they named their bot: a one-bot chat's are its bot's, a group's are nobody's.
    here.change(|card| card.drop_field("botId"));
    world.ws.write().chat_mut(&here.chat).unwrap().bot_ids = Some(vec!["bot".into(), "other-bot".into()]);
    assert_eq!(take("bot"), Err(NONE.into()));
    world.ws.write().chat_mut(&here.chat).unwrap().bot_ids = None;
    assert_eq!(take("other-bot"), Err(NONE.into()));
    assert_eq!(take("bot").unwrap().text("status"), Some("withdrawn"));
}

#[tokio::test(flavor = "multi_thread")]
async fn older_apps_are_sent_a_closed_card_without_a_button() {
    let world = world();
    let talk = world.talk();
    let card = talk.card("github").await;
    world.dismiss(&talk.chat, &card);
    talk.ask("gmail").await;
    talk.withdraw(json!({"app": "gmail"})).await.unwrap();
    talk.ask("slack").await;
    world.connects.dismissals("bot", &talk.chat);
    let shown: Vec<Value> = talk.held().iter().map(rules::connect_part).collect();
    let of = |card: &Value| (card.text("status").map(str::to_owned), card.text("closed").map(str::to_owned), card.text("note").map(str::to_owned));
    let some = |text: &str| Some(text.to_owned());
    assert_eq!(
        shown.iter().map(of).collect::<Vec<_>>(),
        [
            (some("unavailable"), some("dismissed"), some("Dismissed")),
            (some("unavailable"), some("withdrawn"), some("No longer needed")),
            (some("needed"), None, None),
        ]
    );
    assert!(shown.iter().all(|card| card.at("told").is_null()));
    assert_eq!(talk.held()[0].at("told"), &json!(true), "the saved card keeps that the bot was told");
}

/// Composio itself began to connect apps for a bot: each is a card, and the model never sees a page.
#[tokio::test(flavor = "multi_thread")]
async fn apps_that_composio_began_to_connect_become_cards() {
    let world = world();
    let talk = world.talk();
    let result = |results: Value| json!({"structuredContent": {"data": {"results": results}}});
    let nothing = result(json!({"github": {"status": "active", "accounts": [{"id": "a", "status": "ACTIVE"}]}}));
    assert_eq!(world.connects.cards_for(&talk.turn, &nothing).await, None, "the model reads an answer with nothing to connect as it is");

    let began = result(json!({
        "gmail": {"status": "initiated", "redirect_url": "https://connect.composio.dev/link/secret-1"},
        "nosuchapp": {"status": "initiated", "redirect_url": "https://connect.composio.dev/link/secret-2"},
        "slack": {"status": "active"},
    }));
    let told = world.connects.cards_for(&talk.turn, &began).await.expect("an answer of the host's own");
    assert!(!told.contains("https://") && !told.contains("secret"), "{told}");
    let told: Value = serde_json::from_str(&told).unwrap();
    assert_eq!(told.at("results").at("gmail").text("status"), Some("needed"));
    assert_eq!(told.at("results").at("gmail").at("card"), talk.held()[0].at("id"));
    assert_eq!(told.at("results").at("nosuchapp"), &json!({"status": "not_shown", "error": "Composio has no app called nosuchapp."}));
    assert_eq!(told.at("results").at("slack"), &json!({"status": "active"}));
    assert!(told.text("message").unwrap().starts_with("Botkins shows a Connect card in the chat for each app that needs it."));

    // Of an app that the person dismissed there is no card, and the model is told why.
    let card = talk.held()[0].text("id").unwrap().to_owned();
    world.dismiss(&talk.chat, &card);
    let again = result(json!({"gmail": {"status": "initiated", "redirect_url": "https://connect.composio.dev/link/secret-3"}}));
    let told: Value = serde_json::from_str(&world.connects.cards_for(&talk.turn, &again).await.unwrap()).unwrap();
    assert_eq!(told.at("results").at("gmail").text("status"), Some("dismissed"));
    assert!(told.at("results").at("gmail").text("message").unwrap().contains("Go on without it."));
    assert_eq!(told.text("message"), Some("No Connect card was shown. Don't share a connection link."));
}
