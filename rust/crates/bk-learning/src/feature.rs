//! Learning as a feature of the host: how it is put in, the calls it answers, the events it hears and what a bot is told of it.
//!
//! Follows the learning parts of desktop/desktop/workspace.mjs (the constructor, `removeBot`, the turn's admission and the prompt's parts)
//! and the `botLearning`, `setBotLearning`, `learningPolicy` and `setLearningPolicy` handlers of runtime.mjs. All four calls are the owner's.
//!
//! The calls that read or write files run on a thread of their own. What the apps are told is told when the work is done, and the state is
//! never held while a model is asked.

use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Error, JsonMut, Map, Result, Value};
use bk_core::{Call, Event, Feature, Learning, Prompting, Registry, Sending, Workspace};
use bk_state::{Bot, Chat, Run, State};

use crate::{
    climber::Climber,
    links::Links,
    policy::{LearningPolicy, Options},
    tools::OwnerTools,
};

/// How learning is put in.
#[derive(Clone, Default)]
pub struct Config {
    /// What learning needs of the rest of the host. The defaults do nothing.
    pub links: Links,
    /// How the learning policy is opened (the environment gate, the clock, a test's writer).
    pub policy: Options,
}

/// What a bot learns from being used.
pub struct Learns {
    /// The reviews and what they keep.
    pub climber: Arc<Climber>,
    /// The owner's consent, update visibility and per-agent opt-outs.
    pub policy: Arc<LearningPolicy>,
}

/// Puts learning in the host with nothing of the neighbours.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Learns> {
    install_with(ws, registry, Config::default())
}

/// Puts learning in the host, with what the neighbours give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, config: Config) -> Arc<Learns> {
    let policy = {
        let mut state = ws.write();
        Arc::new(LearningPolicy::open(ws, &mut state, config.policy))
    };
    let climber = Climber::new(ws, policy.clone(), config.links.clone());
    policy.set_stops(climber.clone());
    let me = Arc::new(Learns { climber: climber.clone(), policy: policy.clone() });
    ws.add_feature(me.clone());
    ws.put_learning(Arc::new(Judges { climber: climber.clone() }));
    registry.tools(Arc::new(OwnerTools { me: climber.clone() }));
    me.listen(ws, config.links);
    me.register(registry);
    me
}

fn owner_only(call: &Call) -> Result<()> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new("Only the owner can do that.")) }
}

/// What the engine asks of learning when a message waits and when a turn begins.
struct Judges {
    climber: Arc<Climber>,
}

impl Learning for Judges {
    fn mark(&self, state: &State, chat: &Chat, options: &Map) -> Option<Value> {
        let ws = self.climber.workspace()?;
        self.climber.mark(&ws, state, chat, options)
    }

    fn admit(&self, state: &State, chat: &Chat, run: &str, mark: Option<&Value>) {
        if let Some(ws) = self.climber.workspace() {
            self.climber.admit(&ws, state, chat, run, mark);
        }
    }

    fn exclude(&self, run: &str) {
        self.climber.exclude(run);
    }
}

impl Learns {
    /// A turn ends: it is recorded, off the turn's path. And when learning is switched off or on, reviews are dropped.
    fn listen(self: &Arc<Self>, ws: &Arc<Workspace>, links: Links) {
        let climber = self.climber.clone();
        ws.events.on(move |ws, event| {
            if let Event::Turn { chat, run } = event {
                climber.on_turn(ws, chat, run);
            }
        });
        if self.policy.enabled() {
            let epoch = AtomicI64::new(self.policy.epoch());
            let (climber, policy) = (self.climber.clone(), self.policy.clone());
            self.policy.on_change(move |_| {
                if epoch.swap(policy.epoch(), Ordering::SeqCst) == policy.epoch() {
                    return;
                }
                climber.cancel_reviews();
                links.upkeep.cancel_reviews();
            });
        }
    }

    /// Whether a review is running, so that the host doesn't count itself idle.
    pub fn busy(&self) -> bool {
        self.climber.busy()
    }

    /// A new bot has the policy's projection in place before its first save.
    pub fn project_new_bot(&self, bot: &mut Bot) -> bool {
        self.policy.project_new_bot(bot)
    }

    /// An older client's preferences are never consent while the policy is in force. Gives the patch to save.
    pub fn legacy_preferences(&self, state: &State, patch: &Value) -> Result<Value> {
        self.policy.legacy_patch(state, "setPreferences", patch, None)
    }

    /// Whether the run is a review of learning. Its own tools are held to the bot's tool settings, not to the person's approval.
    pub fn is_review(run: &Run) -> bool {
        bk_base::json::truthy(&run.field("hillClimber"))
    }

    fn register(self: &Arc<Self>, registry: &mut Registry) {
        let me = self.clone();
        registry.work("botLearning", move |call| {
            owner_only(call)?;
            me.climber.view(&call.ws, &call.args.string(0))
        });
        let me = self.clone();
        registry.work("setBotLearning", move |call| {
            owner_only(call)?;
            let id = call.args.string(0);
            let patch = me.policy.legacy_patch(&call.ws.read(), "setBotLearning", call.args.at(1), Some(&id))?;
            let done = me.climber.set(&call.ws, &id, &patch)?;
            call.ws.mark("learning");
            Ok(done)
        });
        let me = self.clone();
        registry.answer("learningPolicy", move |call| {
            owner_only(call)?;
            Ok(me.policy.view(&call.ws.read()))
        });
        let me = self.clone();
        registry.work("setLearningPolicy", move |call| {
            owner_only(call)?;
            let done = me.policy.set(&call.ws, &mut call.ws.write(), call.args.at(0))?;
            call.ws.mark("learning");
            Ok(done)
        });
        let me = self.clone();
        registry.says("repairs", move |prompting: &Prompting| me.climber.store.open_repairs_note(&prompting.bot.id, Some(&prompting.chat.id)));
        let me = self.clone();
        registry.adds("recall", move |sending: &Sending| {
            let (ws, state) = (sending.ws, sending.ws.read());
            match (state.chat(&sending.turn.chat_id), state.run(&sending.turn.run_id)) {
                (Some(chat), Some(run)) => me.climber.recall(ws, &state, chat, run, sending.said),
                _ => String::new(),
            }
        });
    }
}

impl Feature for Learns {
    /// What an older version kept is brought up to date, and the plugin's data is brought in once while the policy is off.
    fn migrate(&self, state: &mut State) {
        for bot in state.bots().iter().map(|bot| bot.id.clone()).collect::<Vec<_>>() {
            if let Some(bot) = state.bot_mut(&bot)
                && let Some(Value::Object(learning)) = bot.extra.get_mut("learning")
            {
                learning.shift_remove("upkeepLimit");
                learning.shift_remove("upkeepCapUsd");
            }
        }
        for key in ["upkeepLimit", "upkeepCapUsd"] {
            state.settings_mut().drop_field(key);
        }
        if !self.policy.enabled() {
            state.settings_mut().drop_field("learningRevision");
            let known: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
            if let Err(error) = self.climber.store.import_plugin(&|id| known.iter().any(|bot| bot == id), bk_base::now_ms()) {
                tracing::error!("Hill Climber import: {}", error.message());
            }
        }
    }

    /// Everything learned for a bot goes with it.
    fn bot_goes(&self, _ws: &Arc<Workspace>, _state: &mut State, bot: &str) {
        self.climber.bot_goes(bot);
    }

    /// Turns that wait to be recorded and reviews that are waiting or running end with the host.
    fn stop(&self, _ws: &Arc<Workspace>) -> bk_core::BoxFuture<()> {
        self.climber.stop();
        Box::pin(async {})
    }
}
