//! Whether a Composio app scope is narrowed for a view's chat, asked of the workspace's policy as it is now.
//!
//! Follows `hasNarrowedComposioScope` of `desktop/desktop/mcp-apps.mjs`, `hasNarrowingComposioScope` of
//! `desktop/desktop/tool-policy.mjs` and `deniedComposioToolkits` of `desktop/desktop/background-sync.mjs`.
//! The answer is read again on every ask: nothing is kept between asks, and the state is read once per ask.

use bk_base::{Json, Value};
use bk_core::Turn;
use bk_mcp::hooks::Asked;
use bk_mcpapps::views::Scopes;
use bk_state::{Chat, Run, State};
use bk_tools::{
    background::{denied_composio_toolkits, is_background_turn},
    data::Data,
    decide::{Lookup, Scene, Task, connector_scopes, has_narrowing_composio_scope},
    tools::{Reads, Tools},
};

/// The Composio scopes of the workspace's live policy: a bot's, a routine's, a Space's and background sync's.
pub struct ComposioScopes {
    data: Data,
}

impl ComposioScopes {
    /// Reads the saved policies through the workspace's own tools.
    pub fn new(tools: &Tools) -> Self {
        Self { data: tools.data().clone() }
    }
}

fn off(setting: &Value) -> bool {
    setting == "off" || setting.at("setting") == "off"
}

/// Whether the bot itself switched Composio, or one of its toolkits or tools, off.
fn bot_narrowed(policy: &Value) -> bool {
    let families = policy.object("families").into_iter().flatten().any(|(id, setting)| (id == "composio" || id.starts_with("composio:")) && off(setting));
    families || policy.object("tools").into_iter().flatten().any(|(name, setting)| name.starts_with("composio__") && off(setting))
}

/// The run of the turn wherever it is kept: the turn's own, else the state's.
fn run_of(turn: &Turn, state: &State) -> Option<Run> {
    match &turn.own_run {
        Some(own) => Some(own.lock().clone()),
        None => state.run(&turn.run_id).cloned(),
    }
}

/// The chat, the bot and the run the ask is about, as the state has them now; nothing when any is gone or they don't belong together.
fn live<'a>(state: &'a State, asked: &Asked, run: &Option<Run>) -> Option<&'a Chat> {
    let chat = state.chat(&asked.turn.chat_id)?;
    let run = run.as_ref()?;
    (state.bot(asked.bot).is_some() && chat.bots().any(|bot| bot == asked.bot) && run.chat_id == chat.id).then_some(chat)
}

impl Scopes for ComposioScopes {
    /// A chat, bot or run that can't be found counts as narrowed.
    fn composio_narrowed(&self, asked: &Asked) -> bool {
        let state = asked.ws.read();
        let run = run_of(asked.turn, &state);
        let Some(chat) = live(&state, asked, &run) else { return true };
        let task = Task::none();
        let scene = Scene::new(asked.ws, &state, chat, run.as_ref(), &task);
        let reads = Reads { data: &self.data, state: &state };
        has_narrowing_composio_scope(&connector_scopes(&scene, &reads))
            || bot_narrowed(&reads.bot(asked.bot))
            || (is_background_turn(&scene.run_card) && !denied_composio_toolkits(state.settings()).is_empty())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use bk_base::{Map, json};
    use bk_core::{Begin, Headless, Opening, Workspace};
    use bk_state::{Bot, Doc};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct World {
        ws: Arc<Workspace>,
        data: Data,
        scopes: ComposioScopes,
        _dir: tempfile::TempDir,
    }

    fn fields(base: Value, more: Value) -> Map {
        let mut map: Map = base.as_object().cloned().unwrap_or_default();
        map.extend(more.as_object().cloned().unwrap_or_default());
        map
    }

    /// One bot "pip", one chat "c1" and one run "r1" with the fields given on top.
    fn world(chat: Value, run: Value) -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat::from_map(fields(json!({"id": "c1", "botId": "pip", "title": "Chat", "time": 1}), chat)));
            state.add_run(Run::from_map(fields(json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 2, "status": "Working"}), run)));
        }
        let tools = Tools::new(&ws);
        World { scopes: ComposioScopes::new(&tools), data: tools.data().clone(), ws, _dir: dir }
    }

    impl World {
        fn narrowed(&self) -> bool {
            self.narrowed_as("c1", "r1", "pip")
        }

        fn narrowed_as(&self, chat: &str, run: &str, bot: &str) -> bool {
            let turn = Turn::new(&self.ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: bot.into(), ..Begin::default() });
            self.scopes.composio_narrowed(&Asked { ws: &self.ws, turn: &turn, bot })
        }

        fn bot(&self, scope: &str, target: &str, setting: &str) {
            self.data.set_bot_policy("pip", scope, target, Some(setting)).expect("a saved policy");
        }

        fn scope(&self, kind: &str, id: &str, target: &str, level: &str) {
            self.data.set_scope_policy(kind, id, target, Some(level), 1).expect("a saved scope");
        }

        fn deny_background(&self, toolkit: &str) {
            self.ws.write().settings_mut()["backgroundSync"] = json!({"composio": {toolkit: "deny"}});
        }
    }

    #[test]
    fn nothing_narrowed_is_unrestricted() {
        let world = world(json!({}), json!({}));
        assert!(!world.narrowed());
        // Write and other apps' limits, a bot's other choices and a foreground run with a denied toolkit narrow nothing for Composio.
        world.scope("space", "s9", "composio", "write");
        world.scope("routine", "routine-1", "linear", "off");
        world.bot("family", "mcp:linear", "off");
        world.bot("family", "composio", "always");
        world.bot("tool", "composio__GMAIL_FETCH_EMAILS", "deferred");
        world.deny_background("gmail");
        assert!(!world.narrowed());
    }

    #[test]
    fn a_bot_that_switched_composio_off_narrows_it_whole_or_in_part() {
        for (scope, target) in [("family", "composio"), ("family", "composio:gmail"), ("tool", "composio__GMAIL_SEND_EMAIL")] {
            let world = world(json!({}), json!({}));
            assert!(!world.narrowed());
            world.bot(scope, target, "off");
            assert!(world.narrowed(), "{scope} {target}");
            world.bot(scope, target, "deferred");
            assert!(!world.narrowed(), "{scope} {target} back on");
        }
    }

    #[test]
    fn a_routine_or_a_space_that_turned_composio_off_or_read_only_narrows_it() {
        for level in ["off", "read"] {
            for target in ["composio", "composio:gmail"] {
                let routine = world(json!({}), json!({"scheduleId": "routine-1"}));
                routine.scope("routine", "routine-1", target, level);
                assert!(routine.narrowed(), "routine {target} {level}");
                let space = world(json!({"spaceId": "space-1"}), json!({}));
                space.scope("space", "space-1", target, level);
                assert!(space.narrowed(), "space {target} {level}");
            }
        }
    }

    #[test]
    fn a_scope_counts_only_for_the_routine_or_space_of_the_turn() {
        let world = world(json!({"spaceId": "space-1"}), json!({}));
        world.scope("space", "space-2", "composio", "off");
        world.scope("routine", "routine-1", "composio", "off");
        assert!(!world.narrowed(), "another Space's and a routine the run isn't of");
        world.scope("space", "space-1", "composio:gmail", "write");
        assert!(!world.narrowed(), "write narrows nothing");
        world.scope("space", "space-1", "composio:gmail", "read");
        assert!(world.narrowed());
        // A chat a routine owns is judged by that routine's scope, with or without a run of the routine.
        let owned = world_owned_by_routine();
        assert!(owned.narrowed());
    }

    fn world_owned_by_routine() -> World {
        let world = world(json!({"schedules": [{"id": "routine-7", "routine": true}]}), json!({}));
        world.scope("routine", "routine-7", "composio", "off");
        world
    }

    #[test]
    fn background_sync_narrows_only_a_background_turn() {
        for run in
            [json!({"proactive": true}), json!({"scheduleId": "x"}), json!({"panelId": "p"}), json!({"upkeep": true}), json!({"inbox": {"unattended": true}})]
        {
            let world = world(json!({}), run.clone());
            assert!(!world.narrowed(), "{run}: nothing denied");
            world.deny_background("gmail");
            assert!(world.narrowed(), "{run}: a toolkit denied");
            world.ws.write().settings_mut()["backgroundSync"] = json!({"composio": {"gmail": "allow"}});
            assert!(!world.narrowed(), "{run}: allowed again");
        }
        let foreground = world(json!({}), json!({}));
        foreground.deny_background("gmail");
        assert!(!foreground.narrowed());
    }

    #[test]
    fn what_cannot_be_found_is_narrowed() {
        let world = world(json!({}), json!({}));
        assert!(!world.narrowed());
        assert!(world.narrowed_as("gone", "r1", "pip"), "no such chat");
        assert!(world.narrowed_as("c1", "gone", "pip"), "no such run");
        assert!(world.narrowed_as("c1", "r1", "gone"), "no such bot");
        assert!(world.narrowed_as("c1", "", "pip"), "no run named");
        assert!(world.narrowed_as("", "r1", "pip"), "no chat named");
        assert!(world.narrowed_as("c1", "r1", ""), "no bot named");
        world.ws.write().bots_mut().push(Bot { id: "other".into(), name: "Other".into(), ..Bot::default() });
        assert!(world.narrowed_as("c1", "r1", "other"), "a bot that isn't the chat's");
        {
            let mut state = world.ws.write();
            state.push_chat(Chat::from_map(fields(json!({"id": "c2", "botId": "pip", "title": "Two", "time": 1}), json!({}))));
        }
        assert!(world.narrowed_as("c2", "r1", "pip"), "a run of another chat");
        world.ws.write().bots_mut().retain(|bot| bot.id != "pip");
        assert!(world.narrowed(), "the bot was deleted");
    }

    #[test]
    fn a_group_chats_bots_are_each_judged() {
        let world = world(json!({"botIds": ["pip", "other"]}), json!({}));
        world.ws.write().bots_mut().push(Bot { id: "other".into(), name: "Other".into(), ..Bot::default() });
        assert!(!world.narrowed_as("c1", "r1", "other"));
        world.data.set_bot_policy("other", "family", "composio:slack", Some("off")).expect("a saved policy");
        assert!(world.narrowed_as("c1", "r1", "other"));
        assert!(!world.narrowed_as("c1", "r1", "pip"), "another bot's choice is not this one's");
    }

    #[test]
    fn a_change_to_the_policy_counts_at_once_and_a_held_run_is_read_for_its_own_fields() {
        let world = world(json!({"spaceId": "space-1"}), json!({}));
        assert!(!world.narrowed());
        world.scope("space", "space-1", "composio", "off");
        assert!(world.narrowed());
        world.data.set_scope_policy("space", "space-1", "composio", None, 2).expect("a cleared scope");
        assert!(!world.narrowed());
        // A turn that carries its own run (a disposable one) is judged by that run, not the state's.
        let own =
            Run::from_map(fields(json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 2, "status": "Working"}), json!({"scheduleId": "routine-1"})));
        world.scope("routine", "routine-1", "composio", "read");
        let turn = Turn::new(&world.ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "pip".into(), own_run: Some(own), ..Begin::default() });
        assert!(world.scopes.composio_narrowed(&Asked { ws: &world.ws, turn: &turn, bot: "pip" }));
        assert!(!world.narrowed(), "the state's run is not that routine's");
    }
}
