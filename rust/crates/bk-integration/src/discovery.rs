//! Public reading for the person's private Feed is decided by the Proactive agent and the spaces, never by the upkeep.
//! The upkeep asks and this adapter answers from those two owners: it keeps no state, no lock and no copy of what they know.
//! Every answer is a denial when the workspace, the agent or the spaces are gone, and every write checks again who owns what.
use std::sync::{Arc, Weak};

use bk_base::{Error, Json, JsonMut, Result, Value, json, now_ms, refuse};
use bk_core::{
    Proactive as ProactiveFeature, Workspace,
    people::{Sender, member_can_spaces},
};
use bk_proactive::{
    Proactively,
    context::{Sources, personal_evidence, read_ahead, said_lately},
    outside::Around,
};
use bk_routines::{notify::in_quiet_hours, outside::Spaces as SpaceRules};
use bk_spaces::{Spaces, board::PostOpts};
use bk_state::{Chat, Docs, State};
use bk_team::space_rules::space_share;
use bk_upkeep::{
    feed::{Config, DECISIONS, Gate, Reading},
    passes::Fut,
};
use tokio_util::sync::CancellationToken;

/// What the Feed's discovery asks of the Proactive agent and the spaces of one workspace.
pub struct FeedReading {
    ws: Weak<Workspace>,
    owner: Weak<Proactively>,
    spaces: Weak<Spaces>,
    around: Weak<dyn Around>,
    cancel: CancellationToken,
}

impl FeedReading {
    /// `around` is the one the agent was installed with (`bk_proactive::Links::around`): evidence is read through it.
    /// Refuses an agent or spaces that belong to another workspace.
    pub fn new(ws: &Arc<Workspace>, owner: &Arc<Proactively>, spaces: &Arc<Spaces>, around: &Arc<dyn Around>) -> Result<Arc<Self>> {
        let installed = ws.proactive() as *const dyn ProactiveFeature as *const ();
        if installed != Arc::as_ptr(owner) as *const () {
            refuse!("This Proactive agent belongs to another workspace.");
        }
        if !ws.services.get::<Spaces>().is_some_and(|held| Arc::ptr_eq(&held, spaces)) {
            refuse!("These spaces belong to another workspace.");
        }
        Ok(Arc::new(Self {
            ws: Arc::downgrade(ws),
            owner: Arc::downgrade(owner),
            spaces: Arc::downgrade(spaces),
            around: Arc::downgrade(around),
            cancel: CancellationToken::new(),
        }))
    }

    fn parts(&self) -> Option<(Arc<Workspace>, Arc<Proactively>)> {
        Some((self.ws.upgrade()?, self.owner.upgrade()?))
    }

    fn spaces(&self) -> Option<Arc<Spaces>> {
        self.spaces.upgrade()
    }
}

impl Drop for FeedReading {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// One person's gate for a bot, as the agent keeps it. Nothing is made.
fn gate_of<'a>(state: &'a State, bot: &str, person: &str) -> Option<&'a Value> {
    state.key("proactive").at("bots").at(bot).at("people").get(person).filter(|gate| gate.is_object())
}

fn stamp(gate: &Value, key: &str) -> Option<i64> {
    gate.number(key).filter(|at| at.is_finite()).map(|at| at as i64)
}

/// `proactive.received` without the agent's pruning of old snoozes, which would need the state for writing.
fn told_of(state: &State, person: &str, keys: &[String], now: i64) -> bool {
    let proactive = state.key("proactive");
    let snoozed = proactive.at("snoozed").at(person);
    let sent = proactive.at("reminders").at(person).at("sent");
    keys.iter().any(|key| snoozed.number(key).is_some_and(|until| until > now as f64))
        || proactive
            .at("bots")
            .as_object()
            .into_iter()
            .flatten()
            .any(|(_, bot)| bot.at("people").at(person).at("told").as_object().is_some_and(|told| keys.iter().any(|key| told.contains_key(key))))
        || keys.iter().any(|key| sent.has(key))
}

impl Reading for FeedReading {
    fn current(&self, state: &State, chat: &Chat, person: &str) -> bool {
        self.parts().is_some_and(|(ws, owner)| owner.agent.current(&ws, state, chat, person, now_ms()))
    }

    fn config(&self, state: &State, bot_id: &str) -> Config {
        let Some(config) = state.settings().at("proactive").at("bots").get(bot_id) else { return Config::default() };
        Config {
            watch_context: config.texts("watch").contains(&"context"),
            sweep_hours: config.number("sweepHours").filter(|hours| hours.is_finite()).unwrap_or(0.0),
        }
    }

    fn gate(&self, state: &State, bot_id: &str, person: &str) -> Option<Gate> {
        let gate = gate_of(state, bot_id, person)?;
        Some(Gate { last_feed_at: stamp(gate, "lastFeedAt").unwrap_or(0), discovery_key: gate.text("discoveryKey").map(str::to_owned) })
    }

    fn set_gate(&self, state: &mut State, bot_id: &str, person: &str, gate: Gate) {
        // A gate that was reset or removed meanwhile is not made again.
        if gate_of(state, bot_id, person).is_none() {
            return;
        }
        let Some(held) = state.key_mut("proactive").object_mut("bots").object_mut(bot_id).object_mut("people").get_mut(person) else { return };
        held.put("lastFeedAt", gate.last_feed_at);
        match gate.discovery_key {
            Some(key) => held.put("discoveryKey", key),
            None => held.drop_field("discoveryKey"),
        }
    }

    fn last_feed_times(&self, state: &State, person: &str) -> Vec<i64> {
        state
            .key("proactive")
            .at("bots")
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(_, bot)| bot.at("people").get(person).filter(|gate| gate.is_object()))
            .filter_map(|gate| stamp(gate, "lastFeedAt"))
            .collect()
    }

    fn rules_key(&self, state: &State, bot_id: &str, person: &str) -> String {
        self.parts().map(|(ws, owner)| owner.agent.rules_key(&ws, state, bot_id, person)).unwrap_or_default()
    }

    fn zone(&self, state: &State) -> String {
        self.owner.upgrade().map_or_else(|| "UTC".into(), |owner| owner.agent.zone(state))
    }

    fn in_quiet_hours(&self, state: &State, now: i64) -> bool {
        let quiet = state.settings().at("notifications").at("quietHours");
        // Without the agent nobody can say what the zone is: stay quiet.
        self.owner.upgrade().is_none_or(|owner| in_quiet_hours(quiet, now, Some(&owner.agent.zone(state))))
    }

    fn story_keys(&self, title: &str, url: &str) -> Vec<String> {
        match self.owner.upgrade() {
            Some(owner) => owner.agent.story_keys(title, (!url.is_empty()).then_some(url)),
            None => Vec::new(),
        }
    }

    fn received(&self, state: &State, person: &str, keys: &[String]) -> bool {
        // Without the agent nothing is known of what was told: treat everything as told.
        self.owner.upgrade().is_none() || told_of(state, person, keys, now_ms())
    }

    fn receipt(&self, state: &mut State, bot_id: &str, person: &str, keys: &[String], at: i64) {
        let Some(owner) = self.owner.upgrade() else { return };
        // Only a gate that is still there is told; one that was reset is not made again.
        if gate_of(state, bot_id, person).is_some() {
            owner.agent.receipt(state, bot_id, person, keys, at);
        }
    }

    fn silence<'a>(&'a self, bot_id: &'a str, title: &'a str, why: &'a str, rationale: &'a str) -> Fut<'a, bool> {
        Box::pin(async move {
            // A silence rule that can't be asked drops the story, as the agent does with its own alerts.
            let Some((ws, owner)) = self.parts() else { return true };
            owner.agent.silence(&ws, bot_id, &json!({"title": title, "why": why, "rationale": rationale}), &self.cancel).await.is_some()
        })
    }

    fn tell_preferences(&self, state: &State, bot_id: &str) -> String {
        self.parts().map(|(ws, owner)| owner.agent.rules_of(&ws, state, bot_id)).unwrap_or_default()
    }

    fn evidence(&self, state: &State, bot_id: &str, person: &str) -> Vec<String> {
        let (Some((ws, _)), Some(around)) = (self.parts(), self.around.upgrade()) else { return Vec::new() };
        let from = Sources { ws: &ws, state, around: &*around };
        personal_evidence(&from, bot_id, person, false, now_ms()).iter().filter_map(|fact| fact.text("text").map(str::to_owned)).collect()
    }

    fn decisions(&self, state: &State, bot_id: &str, person: &str) -> Vec<String> {
        let (Some((ws, _)), Some(around)) = (self.parts(), self.around.upgrade()) else { return Vec::new() };
        let from = Sources { ws: &ws, state, around: &*around };
        said_lately(&from, bot_id, person, now_ms(), DECISIONS)
    }

    fn ahead(&self, bot_id: &str, person: &str) {
        if let (Some((ws, _)), Some(around)) = (self.parts(), self.around.upgrade()) {
            // Not every conversation has something the person said themselves.
            read_ahead(&ws, &*around, bot_id, person, 2 * DECISIONS);
        }
    }

    fn sees_bot(&self, _state: &State, person: &str, bot_id: &str) -> bool {
        self.spaces().is_some_and(|spaces| spaces.rules.sees(person, bot_id))
    }

    fn feed_space(&self, state: &State, person: &str) -> Option<Value> {
        SpaceRules::for_cards(&*self.spaces()?.rules, state, person, "feed")
    }

    fn private_feed(&self, state: &State, space: &Value, person: &str, bot_id: &str) -> bool {
        let (Some(ws), Some(spaces)) = (self.ws.upgrade(), self.spaces()) else { return false };
        let Some(id) = space.filled("id") else { return false };
        // The space must still be there as it was read, not only a copy of it.
        if state.doc(Docs::Spaces, id).is_none_or(|held| held != space) {
            return false;
        }
        let team = ws.team();
        spaces.rules.sees(person, bot_id)
            && matches!(spaces.rules.can(space, person), Some("own" | "edit"))
            && space_share(&team, id).access == "private"
            && !team.list("members").iter().filter_map(|member| member.filled("id")).any(|other| other != person && spaces.rules.can(space, other).is_some())
    }

    fn member_may_view_spaces(&self, _state: &State, person: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| member_can_spaces(&ws.team(), person, "view"))
    }

    fn person_sees(&self, state: &State, chat: &Chat) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.people(state).turn(chat, &Sender::default()).sees())
    }

    fn post_feed(&self, state: &mut State, bot_id: &str, card: &Value, space_id: &str, person: &str, fetched_url: &str) -> Result<()> {
        let (Some((ws, owner)), Some(spaces)) = (self.parts(), self.spaces()) else { refuse!("Botkins is closing") };
        // The write is its own check: who the Feed is for, that their agent still runs, and that nobody else can see the space.
        if !owner.agent.active(&ws, state, bot_id, person) || gate_of(state, bot_id, person).is_none() {
            refuse!("Public reading is off.");
        }
        let Some(space) = self.feed_space(state, person).filter(|space| space.text("id") == Some(space_id)) else {
            refuse!("That Feed isn't this person's.");
        };
        if !self.private_feed(state, &space, person, bot_id) {
            refuse!("That Feed is shared.");
        }
        let opts = PostOpts {
            person: Some(person.to_owned()),
            fetched_urls: Some(fetched_url).filter(|url| !url.is_empty()).map(str::to_owned).into_iter().collect(),
            ..PostOpts::default()
        };
        spaces.post(&ws, state, bot_id, card, Some(space_id), &opts).map(|_| ()).map_err(|error| Error::new(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use bk_core::{Ask, BoxFuture, Engine, Headless, Opening, Registry, Reply};
    use bk_proactive::Links;
    use bk_state::{Bot, Doc, Message, Run};
    use bk_upkeep::{
        feed::{FeedDiscovery, FetchHeadlines, Story},
        links::Links as UpkeepLinks,
        runner::{Options, Upkeep},
    };
    use parking_lot::Mutex;

    use super::*;

    const HOUR: i64 = 3_600_000;

    type Hook = Box<dyn FnMut(&Arc<Workspace>) + Send>;

    /// Picks every lunar story; what it does while "thinking" is what can go stale around it.
    #[derive(Default)]
    struct Model {
        asked: AtomicUsize,
        hook: Mutex<Option<Hook>>,
    }

    impl Engine for Model {
        fn ask(&self, ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<Result<Reply>> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            if let Some(hook) = self.hook.lock().as_mut() {
                hook(ws);
            }
            let packet: Value = serde_json::from_str(&ask.prompt).unwrap_or(Value::Null);
            let stories: Vec<Value> = packet
                .list("stories")
                .iter()
                .filter(|story| story.text("title").is_some_and(|title| title.to_lowercase().contains("lunar")))
                .map(|story| json!({"id": story.at("id"), "why": "Worth a look this weekend."}))
                .collect();
            let text = json!({"stories": stories}).to_string();
            Box::pin(async move { Ok(Reply { text, usage: Vec::new() }) })
        }
    }

    /// The agent's reviewer: it answers "NO" to every silence question.
    struct Declines;

    impl bk_proactive::verifier::Upkeep for Declines {
        fn resolve_model<'a>(&'a self, _bot: &'a str, _pass: &'a Value) -> bk_proactive::util::Fut<'a, Result<Option<Value>>> {
            Box::pin(async { Ok(None) })
        }

        fn run_pass<'a>(
            &'a self,
            _call: &'a bk_proactive::verifier::PassCall<'a>,
            _request: &'a bk_proactive::verifier::PassRequest,
        ) -> bk_proactive::util::Fut<'a, Result<bk_proactive::verifier::PassReply>> {
            Box::pin(async { Ok(bk_proactive::verifier::PassReply { text: Some("NO".into()), stop_reason: None }) })
        }
    }

    struct World {
        _dir: tempfile::TempDir,
        ws: Arc<Workspace>,
        spaces: Arc<Spaces>,
        owner: Arc<Proactively>,
        reading: Arc<FeedReading>,
        discovery: Arc<FeedDiscovery>,
        model: Arc<Model>,
        fetched: Arc<AtomicUsize>,
        chat: Chat,
        feed: String,
    }

    fn open(dir: &std::path::Path) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace")
    }

    fn story(id: usize, title: &str) -> Story {
        Story {
            title: title.into(),
            publisher: "Example".into(),
            url: format!("https://example.org/story/{id}"),
            published_at: now_ms() - HOUR,
            feed_url: "https://example.org/rss".into(),
        }
    }

    impl World {
        fn new() -> Self {
            let dir = tempfile::tempdir().expect("a temporary folder");
            let ws = open(dir.path());
            let mut registry = Registry::default();
            let spaces = bk_spaces::install_with(&ws, &mut registry, Arc::new(bk_spaces::hooks::Alone), true);
            let around: Arc<dyn Around> = Arc::new(bk_proactive::outside::Alone);
            let owner = bk_proactive::install_with(&ws, &mut registry, Links { around: around.clone(), upkeep: Arc::new(Declines), ..Links::default() });
            ws.set_registry(registry);
            ws.set_team(json!({"members": [{"id": "member"}]}));
            let model = Arc::new(Model::default());
            ws.put_engine(model.clone());
            let chat = Chat::from_map(
                json!({"id": "routine-chat", "botId": "pip", "time": now_ms(), "schedules": [{"routine": true, "proactive": true}]})
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
            );
            let feed = {
                let mut state = ws.write();
                for feature in ws.every_feature() {
                    feature.migrate(&mut state);
                }
                state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
                state.settings_mut().put("upkeepModel", json!({"id": "small", "provider": "test"}));
                state.settings_mut().put(
                    "proactive",
                    json!({"enabled": true, "bots": {"pip": {"enabled": true, "setUp": true, "watch": ["context"], "sweepHours": 3, "people": {"owner": {"on": true}}}}}),
                );
                *state.key_mut("proactive") = json!({"bots": {"pip": {"people": {"owner": {"chatId": "routine-chat", "seen": {}, "log": []}}}}});
                *state.key_mut("feedBriefs") = json!({"owner": {"text": "Follow lunar missions"}});
                state.add_chat(chat.clone());
                bk_spaces::spaces::for_cards(&mut state, &ws.team(), "owner", "feed").expect("the owner's Feed").text("id").unwrap_or_default().to_owned()
            };
            let reading = FeedReading::new(&ws, &owner, &spaces, &around).expect("a reading");
            let upkeep = Upkeep::new(
                &ws,
                UpkeepLinks::default(),
                Options { now: Some(Arc::new(now_ms)), battery: Some(Arc::new(|| false)), timer: false, ..Options::default() },
            );
            let fetched = Arc::new(AtomicUsize::new(0));
            let count = fetched.clone();
            let stories = vec![story(0, "Lunar mission launches"), story(1, "Gardening tips")];
            let fetch: FetchHeadlines = Arc::new(move |_cancel| {
                count.fetch_add(1, Ordering::SeqCst);
                let stories = stories.clone();
                Box::pin(async move { Ok(stories) })
            });
            let discovery = FeedDiscovery::new(upkeep, reading.clone(), fetch);
            Self { _dir: dir, ws, spaces, owner, reading, discovery, model, fetched, chat, feed }
        }

        fn share(&self, access: &str) {
            self.ws.set_team(json!({"members": [{"id": "member"}], "spaces": {self.feed.clone(): {"access": access}}}));
        }

        fn titles(&self) -> Vec<String> {
            self.ws.read().key("board").as_array().into_iter().flatten().filter_map(|card| card.text("title").map(str::to_owned)).collect()
        }

        fn gate(&self) -> Option<Value> {
            self.ws.read().key("proactive").at("bots").at("pip").at("people").get("owner").cloned()
        }

        fn proactive(&self) -> Value {
            self.ws.read().key("proactive").clone()
        }

        fn card(&self) -> Value {
            json!({"kind": "feed", "title": "Direct", "body": "x", "links": [{"url": "https://example.org/direct"}]})
        }

        fn keys(&self, title: &str, url: &str) -> Vec<String> {
            self.owner.agent.story_keys(title, Some(url))
        }

        /// Makes the model's thinking change the workspace, as a person could meanwhile.
        fn meanwhile(&self, change: impl FnMut(&Arc<Workspace>) + Send + 'static) {
            *self.model.hook.lock() = Some(Box::new(change));
        }
    }

    #[tokio::test]
    async fn a_private_feed_gets_one_card_and_its_receipt() {
        let w = World::new();
        let space = w.reading.feed_space(&w.ws.read(), "owner").expect("a Feed");
        assert!(w.reading.private_feed(&w.ws.read(), &space, "owner", "pip"));
        w.discovery.refresh(&w.chat, "sweep").await;
        assert_eq!(w.titles(), ["Lunar mission launches"]);
        let card = w.ws.read().key("board").as_array().and_then(|board| board.first()).cloned().unwrap_or(Value::Null);
        assert_eq!(card.text("botId"), Some("pip"));
        assert_eq!(card.text("spaceId"), Some(w.feed.as_str()));
        assert_eq!(card.at("provenance").list("evidence")[0].text("url"), Some("https://example.org/rss"));
        let keys = w.keys("Lunar mission launches", "https://example.org/story/0");
        let gate = w.gate().expect("the gate");
        assert!(gate.number("lastFeedAt").is_some_and(|at| at > 0.0));
        assert!(keys.iter().all(|key| gate.at("told").has(key)), "{gate}");
        assert!(w.reading.received(&w.ws.read(), "owner", &keys));
        w.discovery.refresh(&w.chat, "brief").await;
        assert_eq!(w.titles().len(), 1, "what was told is not posted twice");
    }

    /// Everyone waits while the state is held, and a person can have thousands of conversations with a bot.
    #[cfg(debug_assertions)]
    #[tokio::test(flavor = "multi_thread")]
    async fn what_the_person_said_is_read_while_the_state_is_free() {
        let w = World::new();
        {
            let mut state = w.ws.write();
            for chat in 0..60 {
                let messages: Vec<Message> = (0..200)
                    .map(|at| {
                        let (role, text) = if at % 2 == 0 { ("user", format!("The moon in talk {chat}, {at}")) } else { ("assistant", "Yes.".to_owned()) };
                        Message { run_id: Some(format!("r{chat}-{}", at / 2)), ..Message::new(role, text, now_ms() - (chat + 1) * HOUR) }
                    })
                    .collect();
                state.push_chat(Chat { id: format!("talk-{chat}"), bot_id: "pip".into(), messages: messages.into(), ..Chat::default() });
                (0..100).for_each(|at| {
                    state.add_run(Run { id: format!("r{chat}-{at}"), chat_id: format!("talk-{chat}"), status: "Completed".into(), ..Run::default() });
                });
            }
        }
        w.ws.store().flush().await.expect("written");
        w.ws.store().rest(&std::collections::HashSet::new());
        let (all, held) = (w.ws.store().message_page_reads(), w.ws.store().message_page_reads_held());
        w.discovery.refresh(&w.chat, "sweep").await;
        assert_eq!(w.titles(), ["Lunar mission launches"]);
        assert!(w.ws.store().message_page_reads() - all >= DECISIONS as u64 / 2, "what was said came from disk");
        assert_eq!(w.ws.store().message_page_reads_held(), held, "everyone waited while it was read");
        let said = w.reading.decisions(&w.ws.read(), "pip", "owner");
        assert_eq!((said.len(), &*said[1]), (DECISIONS, "Person: The moon in talk 0, 198 / Earlier bot reply: Yes."));
    }

    #[tokio::test]
    async fn a_shared_feed_is_not_read_for_nor_posted_to() {
        let w = World::new();
        w.share("team");
        w.discovery.refresh(&w.chat, "sweep").await;
        assert!(w.titles().is_empty());
        assert_eq!(w.model.asked.load(Ordering::SeqCst), 0);
        assert_eq!(w.fetched.load(Ordering::SeqCst), 0);
        assert!(w.gate().is_some_and(|gate| gate.at("told").as_object().is_none_or(|told| told.is_empty())));
    }

    #[tokio::test]
    async fn a_feed_shared_while_the_model_thinks_gets_no_card_and_no_receipt() {
        let w = World::new();
        let team = json!({"members": [{"id": "member"}], "spaces": {w.feed.clone(): {"access": "team"}}});
        w.meanwhile(move |ws| ws.set_team(team.clone()));
        w.discovery.refresh(&w.chat, "sweep").await;
        assert_eq!(w.model.asked.load(Ordering::SeqCst), 1);
        assert!(w.titles().is_empty());
        let keys = w.keys("Lunar mission launches", "https://example.org/story/0");
        assert!(!w.reading.received(&w.ws.read(), "owner", &keys));
        assert!(w.gate().is_some_and(|gate| gate.number("lastFeedAt").is_none_or(|at| at == 0.0)));
    }

    #[tokio::test]
    async fn a_check_that_went_stale_while_the_model_thinks_posts_nothing_and_remakes_nothing() {
        type Change = fn(&Arc<Workspace>);
        let changes: [Change; 3] = [
            |ws| {
                ws.write().settings_mut().object_mut("proactive").put("enabled", false);
            },
            |ws| {
                ws.write()
                    .settings_mut()
                    .object_mut("proactive")
                    .object_mut("bots")
                    .object_mut("pip")
                    .object_mut("people")
                    .object_mut("owner")
                    .put("on", false);
            },
            |ws| {
                ws.write().key_mut("proactive").object_mut("bots").object_mut("pip").object_mut("people").remove("owner");
            },
        ];
        for change in changes {
            let w = World::new();
            w.meanwhile(change);
            w.discovery.refresh(&w.chat, "sweep").await;
            assert_eq!(w.model.asked.load(Ordering::SeqCst), 1);
            assert!(w.titles().is_empty(), "{:?}", w.titles());
            let gate = w.gate();
            assert!(gate.as_ref().is_none_or(|gate| gate.at("told").as_object().is_none_or(|told| told.is_empty())), "{gate:?}");
            assert!(gate.is_some() || w.ws.read().key("proactive").at("bots").at("pip").at("people").get("owner").is_none());
        }
    }

    #[tokio::test]
    async fn a_gate_that_is_gone_is_not_made_again_by_a_receipt_or_a_gate_write() {
        let w = World::new();
        w.ws.write().key_mut("proactive").object_mut("bots").object_mut("pip").object_mut("people").remove("owner");
        let before = w.proactive();
        let keys = w.keys("Lunar mission launches", "https://example.org/story/0");
        w.reading.receipt(&mut w.ws.write(), "pip", "owner", &keys, 5);
        w.reading.set_gate(&mut w.ws.write(), "pip", "owner", Gate { last_feed_at: 5, discovery_key: Some("k".into()) });
        assert_eq!(w.proactive(), before);
        assert!(w.reading.gate(&w.ws.read(), "pip", "owner").is_none());
        assert!(!w.reading.current(&w.ws.read(), &w.chat, "owner"));
    }

    #[tokio::test]
    async fn the_write_refuses_what_is_stale_or_shared_and_keeps_the_state() {
        let w = World::new();
        let url = "https://example.org/direct";
        w.reading.post_feed(&mut w.ws.write(), "pip", &w.card(), &w.feed, "owner", url).expect("a private Feed is posted to");
        assert_eq!(w.titles(), ["Direct"]);
        let posted = w.ws.read().key("board").clone();

        let refused = |w: &World, space: &str, person: &str| {
            let before = w.ws.read().key("board").clone();
            let result = w.reading.post_feed(&mut w.ws.write(), "pip", &w.card(), space, person, url);
            assert!(result.is_err(), "{space} for {person}");
            assert_eq!(*w.ws.read().key("board"), before);
        };
        refused(&w, "another-space", "owner");
        refused(&w, &w.feed, "member");
        w.share("team");
        refused(&w, &w.feed, "owner");
        w.share("private");
        w.ws.write().settings_mut().object_mut("proactive").put("enabled", false);
        refused(&w, &w.feed, "owner");
        w.ws.write().settings_mut().object_mut("proactive").put("enabled", true);
        w.ws.write().key_mut("proactive").object_mut("bots").object_mut("pip").object_mut("people").remove("owner");
        refused(&w, &w.feed, "owner");
        assert_eq!(*w.ws.read().key("board"), posted);
    }

    #[tokio::test]
    async fn a_person_who_is_not_on_the_team_has_no_feed() {
        let w = World::new();
        assert!(w.reading.feed_space(&w.ws.read(), "stranger").is_none());
        assert!(!w.reading.member_may_view_spaces(&w.ws.read(), "stranger"));
        assert!(w.reading.post_feed(&mut w.ws.write(), "pip", &w.card(), &w.feed, "stranger", "").is_err());
    }

    #[tokio::test]
    async fn a_never_item_silences_a_story_and_quiet_hours_post_nothing() {
        let w = World::new();
        w.owner.agent.learn(&w.ws, &w.ws.read(), "pip", "never", "lunar").expect("a rule");
        assert!(w.reading.silence("pip", "Lunar mission launches", "", "").await);
        assert!(!w.reading.silence("pip", "Gardening tips", "", "").await);
        w.discovery.refresh(&w.chat, "sweep").await;
        assert!(w.titles().is_empty());

        let w = World::new();
        w.ws.write().settings_mut().put("notifications", json!({"quietHours": {"enabled": true, "from": "00:00", "to": "23:59"}}));
        assert!(w.reading.in_quiet_hours(&w.ws.read(), now_ms()));
        w.discovery.refresh(&w.chat, "sweep").await;
        assert!(w.titles().is_empty());
    }

    #[tokio::test]
    async fn parts_of_another_workspace_are_refused_and_a_closed_host_denies() {
        let w = World::new();
        let dir = tempfile::tempdir().expect("a temporary folder");
        let other = open(dir.path());
        let mut registry = Registry::default();
        let other_spaces = bk_spaces::install_with(&other, &mut registry, Arc::new(bk_spaces::hooks::Alone), true);
        let other_owner = bk_proactive::install(&other, &mut registry);
        other.set_registry(registry);
        let around: Arc<dyn Around> = Arc::new(bk_proactive::outside::Alone);
        assert!(FeedReading::new(&w.ws, &w.owner, &other_spaces, &around).is_err());
        assert!(FeedReading::new(&w.ws, &other_owner, &w.spaces, &around).is_err());

        let gone: Weak<bk_proactive::outside::Alone> = Weak::new();
        let reading = FeedReading { ws: Weak::new(), owner: Weak::new(), spaces: Weak::new(), around: gone, cancel: CancellationToken::new() };
        let state = State::default();
        assert!(!reading.current(&state, &Chat::default(), "owner"));
        assert!(!reading.sees_bot(&state, "owner", "pip"));
        assert!(reading.feed_space(&state, "owner").is_none());
        assert!(reading.received(&state, "owner", &[]));
        assert!(reading.evidence(&state, "pip", "owner").is_empty());
        assert!(reading.silence("pip", "x", "", "").await);
    }
}
