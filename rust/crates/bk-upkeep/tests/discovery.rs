//! Public reading for the Feed, on a workspace with a scripted model and a Proactive agent made of a few fields (`test/feed-discovery.test.mjs`).

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Reply, Workspace};
use bk_state::{Bot, Chat, Doc, State};
use bk_upkeep::{
    feed::{Config, FeedDiscovery, FetchHeadlines, Gate, Reading, Story},
    links::Links,
    runner::{Options, Upkeep},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

const HOUR: i64 = 3_600_000;

/// The rule that picks stories from a packet.
type Pick = Box<dyn Fn(&Value) -> Value + Send>;

/// What the model is asked, and what it answers: the ids of the stories its rule picks.
struct Model {
    packets: Mutex<Vec<Value>>,
    pick: Mutex<Pick>,
}

impl Engine for Model {
    fn ask(&self, _ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<bk_base::Result<Reply>> {
        let packet: Value = serde_json::from_str(&ask.prompt).unwrap_or(Value::Null);
        let text = (self.pick.lock())(&packet).to_string();
        self.packets.lock().push(packet);
        Box::pin(async move { Ok(Reply { text, usage: Vec::new() }) })
    }
}

/// The agent's part: one gate, a Feed space of the owner's, what it knows of the owner.
#[derive(Default)]
struct Agent {
    gate: Mutex<Gate>,
    sweep_hours: Mutex<f64>,
    evidence: Mutex<Vec<String>>,
    posted: Mutex<Vec<Value>>,
    received: Mutex<Vec<String>>,
}

impl Reading for Agent {
    fn current(&self, _state: &State, _chat: &Chat, _person: &str) -> bool {
        true
    }
    fn config(&self, _state: &State, _bot_id: &str) -> Config {
        Config { watch_context: true, sweep_hours: *self.sweep_hours.lock() }
    }
    fn gate(&self, _state: &State, _bot_id: &str, _person: &str) -> Option<Gate> {
        Some(self.gate.lock().clone())
    }
    fn set_gate(&self, _state: &mut State, _bot_id: &str, _person: &str, gate: Gate) {
        *self.gate.lock() = gate;
    }
    fn last_feed_times(&self, _state: &State, _person: &str) -> Vec<i64> {
        let at = self.gate.lock().last_feed_at;
        if at > 0 { vec![at] } else { Vec::new() }
    }
    fn receipt(&self, _state: &mut State, _bot_id: &str, _person: &str, keys: &[String], _at: i64) {
        self.received.lock().extend(keys.iter().cloned());
    }
    fn received(&self, _state: &State, _person: &str, keys: &[String]) -> bool {
        keys.iter().any(|key| self.received.lock().contains(key))
    }
    fn evidence(&self, _state: &State, _bot_id: &str, _person: &str) -> Vec<String> {
        self.evidence.lock().clone()
    }
    fn sees_bot(&self, _state: &State, _person: &str, _bot_id: &str) -> bool {
        true
    }
    fn feed_space(&self, _state: &State, _person: &str) -> Option<Value> {
        Some(json!({"id": "space-feed"}))
    }
    fn private_feed(&self, _state: &State, _space: &Value, _person: &str, _bot_id: &str) -> bool {
        true
    }
    fn post_feed(&self, state: &mut State, bot_id: &str, card: &Value, space_id: &str, _person: &str, _fetched_url: &str) -> bk_base::Result<()> {
        let mut item = card.clone();
        item.put("botId", bot_id);
        item.put("spaceId", space_id);
        self.posted.lock().push(item.clone());
        match state.key_mut("board") {
            Value::Array(board) => board.insert(0, item),
            other => *other = Value::Array(vec![item]),
        }
        Ok(())
    }
}

struct World {
    _dir: tempfile::TempDir,
    ws: Arc<Workspace>,
    discovery: Arc<FeedDiscovery>,
    agent: Arc<Agent>,
    model: Arc<Model>,
    fetched: Arc<AtomicUsize>,
    chat: Chat,
}

fn story(id: usize, title: &str, hours: i64) -> Story {
    // Discovery asks the real clock for what is not yet published.
    let now = bk_base::now_ms();
    Story {
        title: title.into(),
        publisher: "Example".into(),
        url: format!("https://example.org/story/{id}"),
        published_at: now - hours * HOUR,
        feed_url: "https://example.org/rss".into(),
    }
}

fn world() -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let model = Arc::new(Model {
        packets: Mutex::new(Vec::new()),
        pick: Mutex::new(Box::new(|packet| {
            let wanted = |story: &Value| {
                let title = story.text("title").unwrap_or_default();
                (!packet.text("topics").unwrap_or_default().is_empty() && title.to_lowercase().contains("lunar"))
                    || (!packet.at("interests").list("evidence").is_empty() && title.contains("cycling"))
            };
            let stories: Vec<Value> = packet
                .list("stories")
                .iter()
                .filter(|story| wanted(story))
                .map(|story| json!({"id": story.at("id"), "why": "A useful guide for this weekend."}))
                .collect();
            json!({"stories": stories, "title": "Invented", "url": "https://wrong.invalid"})
        })),
    });
    ws.put_engine(model.clone());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.settings_mut().put("upkeepModel", json!({"id": "small", "provider": "test"}));
        *state.key_mut("feedBriefs") = json!({"owner": {"text": "Follow lunar missions, less gossip"}});
    }
    let agent = Arc::new(Agent::default());
    *agent.sweep_hours.lock() = 3.0;
    *agent.evidence.lock() = vec!["I enjoy cycling".into()];
    let upkeep = Upkeep::new(
        &ws,
        Links::default(),
        Options { now: Some(Arc::new(bk_base::now_ms)), battery: Some(Arc::new(|| false)), timer: false, ..Options::default() },
    );
    let fetched = Arc::new(AtomicUsize::new(0));
    let count = fetched.clone();
    let stories = vec![story(0, "Lunar mission launches", 1), story(1, "New cycling route opens", 2), story(2, "Old news", 80), story(3, "Future news", -3)];
    let fetch: FetchHeadlines = Arc::new(move |_cancel| {
        count.fetch_add(1, Ordering::SeqCst);
        let stories = stories.clone();
        Box::pin(async move { Ok(stories) })
    });
    let discovery = FeedDiscovery::new(upkeep, agent.clone(), fetch);
    let chat = Chat::from_map(json!({"id": "routine-chat", "botId": "pip", "time": bk_base::now_ms()}).as_object().cloned().unwrap_or_default());
    World { _dir: dir, ws, discovery, agent, model, fetched, chat }
}

fn first_card(world: &World) -> Value {
    world.ws.read().key("board").as_array().and_then(|board| board.first()).cloned().unwrap_or(Value::Null)
}

fn board_titles(world: &World) -> Vec<String> {
    world.ws.read().key("board").as_array().into_iter().flatten().filter_map(|item| item.text("title").map(str::to_owned)).collect()
}

#[tokio::test]
async fn a_sweep_adds_two_private_suggestions_and_never_pings() {
    let w = world();
    w.discovery.refresh(&w.chat, "sweep").await;
    assert_eq!(w.fetched.load(Ordering::SeqCst), 1);
    let packets = w.model.packets.lock().clone();
    assert_eq!(packets[0].text("topics"), Some("Follow lunar missions, less gossip"));
    assert_eq!(packets[0].at("interests").list("evidence"), [Value::from("I enjoy cycling")]);
    assert_eq!(packets[0].list("stories").len(), 3, "the story of the future is not offered");
    assert_eq!(board_titles(&w), ["Lunar mission launches", "New cycling route opens"]);
    let item = first_card(&w);
    assert_eq!(item.list("links")[0].text("url"), Some("https://example.org/story/0"));
    assert_eq!(item.at("provenance").list("evidence")[0].text("url"), Some("https://example.org/rss"));
    assert!(item.get("alert").is_none());
    let board = w.ws.read().key("board").to_string();
    assert!(!board.contains("I enjoy") && !board.contains("gossip") && !board.contains("wrong.invalid"), "{board}");
    // A new brief asks again, but the pool is kept for a while and what was shown is not shown twice.
    w.discovery.refresh(&w.chat, "brief").await;
    assert_eq!(w.fetched.load(Ordering::SeqCst), 1);
    assert_eq!(board_titles(&w).len(), 2);
}

#[tokio::test]
async fn the_search_tool_is_offered_only_while_reading_is_on() {
    let w = world();
    let tool = w.discovery.search_tool(&w.chat).expect("a tool while reading is on");
    assert_eq!(tool.name, "board_search_headlines");
    *w.agent.sweep_hours.lock() = 0.0;
    assert!(w.discovery.search_tool(&w.chat).is_none(), "no sweep, no tool");
}

#[tokio::test]
async fn an_unchanged_choice_does_not_ask_the_model_again() {
    let w = world();
    *w.model.pick.lock() = Box::new(|_| json!({"stories": []}));
    w.discovery.refresh(&w.chat, "sweep").await;
    let first = w.model.packets.lock().len();
    assert_eq!(first, 1);
    w.agent.gate.lock().last_feed_at = 0;
    w.discovery.refresh(&w.chat, "sweep").await;
    assert_eq!(w.model.packets.lock().len(), 1, "the same headlines and context");
    *w.agent.evidence.lock() = vec!["I follow new missions now".into()];
    w.discovery.refresh(&w.chat, "sweep").await;
    assert_eq!(w.model.packets.lock().len(), 2, "new context is a new choice");
}

#[tokio::test]
async fn learned_interests_work_without_a_brief_and_a_topic_works_on_a_fresh_profile() {
    let w = world();
    *w.ws.write().key_mut("feedBriefs") = json!({"owner": {"text": ""}});
    w.discovery.refresh(&w.chat, "sweep").await;
    assert_eq!(board_titles(&w), ["New cycling route opens"]);
    w.agent.evidence.lock().clear();
    *w.ws.write().key_mut("feedBriefs") = json!({"owner": {"text": "Moon"}});
    w.discovery.refresh(&w.chat, "brief").await;
    assert_eq!(w.model.packets.lock()[1].list("stories").len(), 2);
}

#[tokio::test]
async fn paused_or_empty_checks_do_not_fetch_or_ask() {
    let w = world();
    *w.agent.sweep_hours.lock() = 0.0;
    w.discovery.refresh(&w.chat, "brief").await;
    *w.agent.sweep_hours.lock() = 3.0;
    w.ws.write().settings_mut().put("upkeep", false);
    w.discovery.refresh(&w.chat, "brief").await;
    w.ws.write().settings_mut().put("upkeep", true);
    *w.ws.write().key_mut("feedBriefs") = json!({"owner": {"text": ""}});
    w.agent.evidence.lock().clear();
    w.discovery.refresh(&w.chat, "brief").await;
    assert_eq!(w.fetched.load(Ordering::SeqCst), 0);
    assert!(w.model.packets.lock().is_empty());
}

#[tokio::test]
async fn invented_ids_and_links_in_a_reason_make_no_card() {
    let w = world();
    *w.model.pick.lock() = Box::new(|_| json!({"stories": [{"id": 99, "why": "x"}, {"id": -1}, {"id": "0"}, {"id": 1.5}]}));
    w.discovery.refresh(&w.chat, "sweep").await;
    assert!(board_titles(&w).is_empty(), "{:?}", board_titles(&w));
    *w.agent.gate.lock() = Gate::default();
    *w.model.pick.lock() = Box::new(|_| json!({"stories": [{"id": 0, "why": "Read https://evil.invalid/x now"}]}));
    w.discovery.refresh(&w.chat, "brief").await;
    let item = first_card(&w);
    assert_eq!(item.text("title"), Some("Lunar mission launches"));
    assert_eq!(item.at("provenance").text("rationale"), Some(""), "a reason with a link is not kept");
}
