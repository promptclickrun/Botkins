//! The Connect cards of a chat (`connects.mjs`): who an attempt answers, how often, and for how long.

use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Result, Value, json};
use bk_connects::{
    composio::{Account, Apps, Connecting, Status},
    connects::{ATTEMPT_MS, Connects, TOOL, Timing, WITHDRAW},
};
use bk_core::{Answer, BoxFuture, Engine, Headless, Opening, Sent, ToolSource, Turn, Use, Workspace};
use bk_core::{Begin, Tool};
use bk_state::{Bot, Chat, Run};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

const PAGE: &str = "https://sign.in/composio/start?x=1";

/// Composio, as far as a card asks of it.
#[derive(Default)]
struct Fake {
    active: Mutex<Option<String>>,
    connects: AtomicUsize,
    removed: Mutex<Vec<String>>,
}

impl Fake {
    fn accounts(&self) -> Vec<Account> {
        match self.active.lock().clone() {
            Some(id) => vec![Account { id, status: Status::Active, label: None }],
            None => Vec::new(),
        }
    }
}

impl Apps for Fake {
    fn catalog(&self) -> BoxFuture<Result<Value>> {
        Box::pin(async {
            Ok(json!({ "toolkits": [
                { "slug": "gmail", "name": "Gmail", "logo": "https://x.test/g.png", "noAuth": false },
                { "slug": "weather", "name": "Weather", "logo": null, "noAuth": true },
            ] }))
        })
    }

    fn connection(&self, _slug: &str, _server: Option<&str>) -> BoxFuture<Result<(Option<Status>, Vec<Account>)>> {
        let accounts = self.accounts();
        Box::pin(async move { Ok((None, accounts)) })
    }

    fn connect(&self, _slug: &str, _server: Option<&str>) -> BoxFuture<Result<Connecting>> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(Connecting { redirect_url: Some(PAGE.into()), pending_id: Some("acc".into()), ..Connecting::default() }) })
    }

    fn remove_account(&self, _slug: &str, account: &str, _server: Option<&str>) -> BoxFuture<Result<()>> {
        self.removed.lock().push(account.to_owned());
        Box::pin(async { Ok(()) })
    }
}

/// An engine that only remembers what chats were told.
#[derive(Default)]
struct Told(Mutex<Vec<(String, String)>>);

impl Engine for Told {
    fn submit(&self, _ws: &Arc<Workspace>, chat: &str, text: &str, _options: Map) -> Result<Sent> {
        self.0.lock().push((chat.to_owned(), text.to_owned()));
        Ok(Sent { run: None, queued: false, over: None })
    }
}

struct World {
    ws: Arc<Workspace>,
    connects: Connects,
    apps: Arc<Fake>,
    told: Arc<Told>,
    clock: Arc<AtomicI64>,
    _dir: tempfile::TempDir,
}

fn card(id: &str) -> Value {
    json!({ "id": id, "serverId": "comp", "toolkit": "gmail", "name": "Gmail", "status": "needed", "updatedAt": 1 })
}

fn world(servers: Vec<Value>) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let told = Arc::new(Told::default());
    ws.put_engine(told.clone());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
        for (chat, run, id) in [("c1", "r1", "card1"), ("c2", "r2", "card2")] {
            state.add_chat(Chat { id: chat.into(), bot_id: "bot".into(), ..Chat::default() });
            let mut one = Run { id: run.into(), chat_id: chat.into(), bot_id: Some("bot".into()), ..Run::default() };
            one.extra.insert("connects".into(), json!([card(id)]));
            state.add_run(one);
        }
    }
    let apps = Arc::new(Fake::default());
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let (now, still) = (clock.clone(), servers);
    // The looks are never due on their own in a test: a card looks when it is asked to.
    let timing = Timing { now: Arc::new(move || now.load(Ordering::SeqCst)), delay: Arc::new(|_| 3_600_000) };
    let connects = Connects::new(&ws, apps.clone(), Arc::new(move |_state, _person: &str| still.clone()), timing);
    World { ws, connects, apps, told, clock, _dir: dir }
}

fn composio() -> Vec<Value> {
    vec![json!({ "id": "comp", "name": "composio", "type": "http", "url": "https://connect.composio.dev/mcp", "enabled": true })]
}

fn status_of(world: &World, run: &str) -> (String, Option<String>) {
    let state = world.ws.read();
    let cards = state.run(run).map(|run| run.extra.list("connects").to_vec()).unwrap_or_default();
    let first = cards.first().cloned().unwrap_or_default();
    (first.text("status").unwrap_or_default().to_owned(), first.text("note").map(str::to_owned))
}

fn sent(world: &World) -> Vec<(String, String)> {
    world.told.0.lock().clone()
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connected_app_continues_each_chat_that_waited_once() {
    let world = world(composio());
    let first = world.connects.open(&json!("c1"), &json!("card1")).await.expect("opens");
    assert_eq!(first.text("status"), Some("waiting"));
    assert_eq!(first.text("url"), Some(PAGE));
    let second = world.connects.open(&json!("c2"), &json!("card2")).await.expect("joins");
    assert_eq!(second.text("status"), Some("waiting"));
    assert_eq!(world.apps.connects.load(Ordering::SeqCst), 1, "a second chat joins the attempt of the first");
    assert_eq!(world.connects.open_attempts(), 1);
    assert_eq!(world.connects.attempt_server("gmail", "comp").as_deref(), Some("comp"));

    *world.apps.active.lock() = Some("acc".into());
    let seen = world.connects.check(&json!("c1"), &json!("card1")).await.expect("checks");
    assert_eq!(seen.text("status"), Some("connected"));
    let mut told = sent(&world);
    told.sort();
    let words = "I connected Gmail. Go on with what I asked.";
    assert_eq!(told, vec![("c1".to_owned(), words.to_owned()), ("c2".to_owned(), words.to_owned())]);
    assert_eq!(world.connects.open_attempts(), 0);

    world.connects.check(&json!("c1"), &json!("card1")).await.expect("checks again");
    world.connects.open(&json!("c1"), &json!("card1")).await.expect("presses again");
    world.connects.open(&json!("c2"), &json!("card2")).await.expect("presses again");
    assert_eq!(sent(&world).len(), 2, "a card continues its chat once");
    world.connects.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_nobody_used_expires_and_its_pending_account_goes() {
    let world = world(composio());
    world.connects.open(&json!("c1"), &json!("card1")).await.expect("opens");
    world.clock.fetch_add(ATTEMPT_MS - 1, Ordering::SeqCst);
    let early = world.connects.check(&json!("c1"), &json!("card1")).await.expect("checks");
    assert_eq!(early.text("status"), Some("waiting"));

    world.clock.fetch_add(2, Ordering::SeqCst);
    let late = world.connects.check(&json!("c1"), &json!("card1")).await.expect("checks");
    assert_eq!(late.text("status"), Some("expired"));
    assert_eq!(late.text("note"), Some("The sign-in page expired. Try again."));
    settle().await;
    assert_eq!(*world.apps.removed.lock(), vec!["acc".to_owned()]);
    assert!(sent(&world).is_empty(), "an expired page continues nothing");
    assert_eq!(world.connects.open_attempts(), 0);

    // Pressing Connect again starts a page of its own.
    world.connects.open(&json!("c1"), &json!("card1")).await.expect("opens again");
    assert_eq!(world.apps.connects.load(Ordering::SeqCst), 2);
    world.connects.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_that_lost_the_app_connects_nothing() {
    let world = world(composio());
    {
        let mut state = world.ws.write();
        if let Some(bot) = state.bots_mut().iter_mut().find(|bot| bot.id == "bot") {
            bot.extra.insert("mcpOff".into(), json!(["comp"]));
        }
    }
    let seen = world.connects.open(&json!("c1"), &json!("card1")).await.expect("answers");
    assert_eq!(seen.text("status"), Some("unavailable"));
    assert_eq!(seen.text("note"), Some("This bot can't use Composio in this chat any more."));
    assert_eq!(world.apps.connects.load(Ordering::SeqCst), 0);
    assert_eq!(world.connects.open_attempts(), 0);
    assert_eq!(status_of(&world, "r1").0, "unavailable");

    // The access comes back: the card goes back to needing a press.
    {
        let mut state = world.ws.write();
        if let Some(bot) = state.bots_mut().iter_mut().find(|bot| bot.id == "bot") {
            bot.extra.insert("mcpOff".into(), json!([]));
        }
    }
    let back = world.connects.check(&json!("c1"), &json!("card1")).await.expect("answers");
    assert_eq!(back.text("status"), Some("needed"));
    world.connects.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_card_that_is_not_there_is_refused() {
    let world = world(composio());
    for (chat, card) in [("nowhere", "card1"), ("c1", "nothing"), ("c1", "card2"), ("c2", "card1")] {
        let error = world.connects.open(&json!(chat), &json!(card)).await.expect_err("refused");
        assert_eq!(error.message(), "That card can't be found.");
    }
    for bad in [json!(5), json!(null), json!({})] {
        assert!(world.connects.check(&bad, &json!("card1")).await.is_err());
    }
    assert_eq!(world.apps.connects.load(Ordering::SeqCst), 0);
}

fn turn_of(world: &World) -> Arc<Turn> {
    let turn = Turn::new(&world.ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "bot".into(), ..Begin::default() });
    assert!(world.ws.active.begin(&mut world.ws.write(), &turn));
    turn
}

fn tools_of(world: &World, turn: &Arc<Turn>) -> Vec<Tool> {
    world.connects.tools(&world.ws, turn)
}

async fn ask(world: &World, turn: &Arc<Turn>, app: Value) -> std::result::Result<Value, String> {
    let tools = tools_of(world, turn);
    let tool = tools.iter().find(|tool| tool.name == TOOL).expect("the tool is offered");
    let used = Use { ws: world.ws.clone(), turn: turn.clone(), call_id: "call".into(), args: json!({ "app": app }), cancel: CancellationToken::new() };
    match tool.run(used).await {
        Ok(Answer::Text(text)) => Ok(serde_json::from_str(&text).expect("a JSON answer")),
        Ok(_) => panic!("a text answer"),
        Err(error) => Err(error.message().to_owned()),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tool_puts_a_card_on_the_turn_and_never_tells_the_page() {
    let world = world(composio());
    // The turn has no card yet: take the ones the world made away.
    {
        let mut state = world.ws.write();
        if let Some(run) = state.run_mut("r1") {
            run.extra.remove("connects");
        }
    }
    let turn = turn_of(&world);
    let tools = tools_of(&world, &turn);
    assert_eq!(tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), vec![TOOL, WITHDRAW]);
    assert_eq!(tools[0].family, Some("composio"));

    let answered = ask(&world, &turn, json!(" Gmail ")).await.expect("answers");
    assert_eq!(answered.text("app"), Some("gmail"));
    assert_eq!(answered.text("status"), Some("needed"));
    assert_eq!(
        answered.text("message"),
        Some(
            "A Connect Gmail card is in the chat. End your reply here and tell the person to press Connect. The chat continues by itself when Gmail is connected."
        )
    );
    assert!(!answered.to_string().contains("https://"), "a page is for the person, never the bot");
    assert_eq!(world.apps.connects.load(Ordering::SeqCst), 0, "the page starts when the person presses Connect");

    let again = ask(&world, &turn, json!("gmail")).await.expect("answers");
    assert_eq!(again.text("message"), Some("This reply already shows a Connect Gmail card."));
    assert_eq!(world.ws.read().run("r1").map(|run| run.extra.list("connects").len()), Some(1));

    assert_eq!(ask(&world, &turn, json!("weather")).await.expect("answers").text("status"), Some("ready"));
    assert_eq!(ask(&world, &turn, json!("nothing")).await, Err("Composio has no app called nothing.".to_owned()));
    assert_eq!(ask(&world, &turn, json!("not an app")).await, Err("Name the app by its Composio toolkit slug, such as github or gmail.".to_owned()));
    assert_eq!(ask(&world, &turn, json!(5)).await, Err("Name the app by its Composio toolkit slug, such as github or gmail.".to_owned()));

    *world.apps.active.lock() = Some("acc".into());
    {
        let mut state = world.ws.write();
        if let Some(run) = state.run_mut("r1") {
            run.extra.remove("connects");
        }
    }
    let connected = ask(&world, &turn, json!("gmail")).await.expect("answers");
    assert_eq!(connected.text("status"), Some("connected"));
    assert_eq!(connected.text("message"), Some("Gmail is connected. Use its tools."));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tool_is_offered_only_where_composio_may_be_used() {
    let none = world(Vec::new());
    assert!(tools_of(&none, &turn_of(&none)).is_empty(), "no Composio tool server on this computer");

    let off = world(vec![json!({ "id": "comp", "name": "composio", "type": "http", "url": "https://connect.composio.dev/mcp", "enabled": false })]);
    assert!(tools_of(&off, &turn_of(&off)).is_empty(), "a switched off tool server");

    let other = world(vec![json!({ "id": "x", "name": "other", "type": "http", "url": "https://example.com/mcp", "enabled": true })]);
    assert!(tools_of(&other, &turn_of(&other)).is_empty(), "a server that is not Composio's");

    let helper = world(composio());
    {
        let mut state = helper.ws.write();
        if let Some(chat) = state.chat_mut("c1") {
            chat.extra.insert("helper".into(), json!(true));
        }
    }
    assert!(tools_of(&helper, &turn_of(&helper)).is_empty(), "a helper's chat");

    let fits = world(composio());
    assert_eq!(tools_of(&fits, &turn_of(&fits)).len(), 2);
}
