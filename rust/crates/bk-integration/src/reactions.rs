//! The `react` and `emote` tools: a bot reacts to the person's latest message, or animates its own
//! avatar in the chat.
//!
//! This only decides where they are offered and what they say. Whether the turn is still live, which
//! message is answered and what is saved are [`TurnEngine::react_as_bot`] and
//! [`TurnEngine::emote_as_bot`], each in one step under the workspace's state.
//!
//! Follows `reactionTool` in desktop/desktop/reactions.mjs.

use std::sync::{Arc, Weak};

use bk_a2ui::avatar::AVATAR_EXPRESSIONS;
use bk_base::{Error, Json, json};
use bk_core::{Answer, Registry, Tool, ToolSource, Turn, Use, Workspace};
use bk_engine::TurnEngine;

/// The tools' names.
pub const REACT: &str = "react";
pub const EMOTE: &str = "emote";

const FAMILY: &str = "reactions";
/// One text for every turn. The tools come first in a request, so a text that followed the kind of
/// turn made the provider read the whole conversation again. What a turn owes is in its prompt.
const REACT_DESCRIPTION: &str = "React once to the person's latest message, if natural. Choose after other tools. Never mirror automatically, announce it or replace an owed answer or task.";
const EMOTE_DESCRIPTION: &str = "Animate your Botkins avatar in this chat with an expressive action or emote (for example wave, happy, like, love, laugh, sad, completed, thinking, sleeping, listening, working, coding, browsing, planning, retrying, needs-input, waiting, pending, error).";
const INACTIVE: &str = "This turn is no longer active.";

/// The tools' source. Put it in with [`install`].
pub struct Reactions {
    /// Weak, so the engine that asks for the tools is not kept alive by the registry it fills.
    engine: Weak<TurnEngine>,
}

/// Gives bots `react` and `emote`.
pub fn install(registry: &mut Registry, engine: &Arc<TurnEngine>) {
    registry.tools(Arc::new(Reactions { engine: Arc::downgrade(engine) }));
}

impl ToolSource for Reactions {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if !offered(ws, turn) {
            return Vec::new();
        }
        // The bot is the one who speaks as the tools are offered: the engine refuses it for any other.
        let bot = turn.speaking();
        let (react_as, emote_as) = (bot.clone(), bot);
        let (react_engine, emote_engine) = (self.engine.clone(), self.engine.clone());
        let react = Tool::new(REACT, REACT_DESCRIPTION, react_parameters(), move |used: Use| {
            let (engine, bot) = (react_engine.clone(), react_as.clone());
            async move {
                let engine = live(&engine, &used)?;
                let emoji = used.text("emoji").unwrap_or_default();
                Ok(Answer::Text(engine.react_as_bot(&used.ws, &used.turn, &bot, emoji)?))
            }
        });
        let emote = Tool::new(EMOTE, EMOTE_DESCRIPTION, emote_parameters(), move |used: Use| {
            let (engine, bot) = (emote_engine.clone(), emote_as.clone());
            async move {
                let engine = live(&engine, &used)?;
                let expression = used.text("expression").unwrap_or_default();
                Ok(Answer::Text(engine.emote_as_bot(&used.ws, &used.turn, &bot, expression)?))
            }
        });
        vec![react.family(FAMILY), emote.family(FAMILY)]
    }
}

/// Whether the tools are offered in this turn. Not for a helper's chat, a panel's, a task's or a
/// routine's run, nor for a turn without a run.
fn offered(ws: &Arc<Workspace>, turn: &Arc<Turn>) -> bool {
    let state = ws.read();
    let helper = turn.see(&state, |chat| chat.extra.truthy("helper"));
    let alone = turn.run(&state, |run| {
        run.panel_id.as_deref().is_some_and(|id| !id.is_empty()) || run.task_id.as_deref().is_some_and(|id| !id.is_empty()) || run.extra.truthy("scheduleId")
    });
    !helper && alone == Some(false)
}

/// The engine, unless the use was taken back or the engine is gone.
fn live(engine: &Weak<TurnEngine>, used: &Use) -> bk_base::Result<Arc<TurnEngine>> {
    if used.cancel.is_cancelled() {
        return Err(Error::new(INACTIVE));
    }
    engine.upgrade().ok_or_else(|| Error::new("Botkins is closing."))
}

fn react_parameters() -> bk_base::Value {
    json!({"type": "object", "properties": {"emoji": {"type": "string"}}, "required": ["emoji"], "additionalProperties": false})
}

fn emote_parameters() -> bk_base::Value {
    let expressions: Vec<&str> = AVATAR_EXPRESSIONS.iter().copied().filter(|name| *name != "idle").collect();
    json!({
        "type": "object",
        "properties": {"expression": {"type": "string", "enum": expressions, "description": "The avatar expression or emote to perform."}},
        "required": ["expression"],
        "additionalProperties": false,
    })
}

#[cfg(test)]
mod tests {
    use bk_core::{Begin, BoxFuture, Defer, Headless, Opening};
    use bk_engine::Harness;
    use bk_proto::RpcError;
    use bk_state::{Bot, Chat, Doc, Run};
    use tokio_util::sync::CancellationToken;

    use super::*;

    struct NoHarness;

    impl Harness for NoHarness {
        fn call(&self, method: &'static str, _: bk_base::Value, _: CancellationToken) -> BoxFuture<std::result::Result<bk_base::Value, RpcError>> {
            panic!("unexpected harness call {method}");
        }
    }

    struct World {
        ws: Arc<Workspace>,
        turn: Arc<Turn>,
        _dir: tempfile::TempDir,
    }

    fn map(base: bk_base::Value, more: bk_base::Value) -> bk_base::Map {
        let mut fields = base.as_object().cloned().unwrap_or_default();
        fields.extend(more.as_object().cloned().unwrap_or_default());
        fields
    }

    /// A headless workspace with one chat and one run, and a turn of that run.
    fn world(chat: bk_base::Value, run: bk_base::Value) -> World {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        let turn = Turn::new(&ws, Begin { chat_id: "c1".into(), run_id: "r1".into(), bot_id: "pip".into(), ..Begin::default() });
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
            state.push_chat(Chat::from_map(map(json!({"id": "c1", "botId": "pip", "title": "Chat", "time": 1}), chat)));
            state.add_run(Run::from_map(map(json!({"id": "r1", "chatId": "c1", "botId": "pip", "time": 10, "status": "Working"}), run)));
        }
        World { ws, turn, _dir: dir }
    }

    fn source(engine: Weak<TurnEngine>) -> Reactions {
        Reactions { engine }
    }

    fn names(world: &World, source: &Reactions) -> Vec<String> {
        source.tools(&world.ws, &world.turn).into_iter().map(|tool| tool.name).collect()
    }

    fn used(world: &World, args: bk_base::Value) -> Use {
        Use { ws: world.ws.clone(), turn: world.turn.clone(), call_id: "call-1".into(), args, cancel: world.turn.cancel.child_token() }
    }

    #[test]
    fn offers_react_then_emote_as_the_script_defines_them() {
        let world = world(json!({}), json!({}));
        let tools = source(Weak::new()).tools(&world.ws, &world.turn);
        assert_eq!(tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>(), ["react", "emote"]);
        for tool in &tools {
            assert_eq!(tool.family, Some("reactions"));
            assert_eq!(tool.defer, Defer::Never);
            assert!(tool.skip_permission);
            assert_eq!(tool.read_only, None);
            assert!(tool.about.is_empty());
        }
        assert_eq!(tools[0].description, REACT_DESCRIPTION);
        assert_eq!(
            tools[0].parameters,
            json!({"type": "object", "properties": {"emoji": {"type": "string"}}, "required": ["emoji"], "additionalProperties": false})
        );
        assert_eq!(tools[1].description, EMOTE_DESCRIPTION);
        let expression = tools[1].parameters.at("properties").at("expression");
        assert_eq!(expression.text("description"), Some("The avatar expression or emote to perform."));
        let listed = expression.texts("enum");
        assert_eq!(listed.len(), AVATAR_EXPRESSIONS.len() - 1);
        assert!(!listed.contains(&"idle") && listed.contains(&"happy") && listed.contains(&"needs-input"));
        assert_eq!(tools[1].parameters.at("required"), &json!(["expression"]));
        assert_eq!(tools[1].parameters.at("additionalProperties"), &json!(false));
    }

    #[test]
    fn a_turn_that_the_person_did_not_start_has_the_very_same_tools() {
        let shown = |run| {
            let world = world(json!({}), run);
            let tools = source(Weak::new()).tools(&world.ws, &world.turn);
            tools.iter().map(|tool| json!([tool.name, tool.description, tool.parameters]).to_string()).collect::<Vec<_>>()
        };
        let own = shown(json!({}));
        assert_eq!(shown(json!({"reaction": true})), own);
        assert_eq!(shown(json!({"reaction": true, "childOf": "r0", "childJobId": "j"})), own);
    }

    #[test]
    fn only_a_chats_own_turn_has_them() {
        let source = source(Weak::new());
        let offered = |chat, run| names(&world(chat, run), &source);
        assert_eq!(offered(json!({}), json!({})), ["react", "emote"]);
        assert_eq!(offered(json!({}), json!({"panelId": "", "taskId": "", "scheduleId": ""})), ["react", "emote"]);
        assert!(offered(json!({"helper": true}), json!({})).is_empty());
        assert!(offered(json!({}), json!({"panelId": "p1"})).is_empty());
        assert!(offered(json!({}), json!({"taskId": "t1"})).is_empty());
        assert!(offered(json!({}), json!({"scheduleId": 7})).is_empty());
        let runless = world(json!({}), json!({}));
        let turn = Turn::new(&runless.ws, Begin { chat_id: "c1".into(), run_id: "gone".into(), bot_id: "pip".into(), ..Begin::default() });
        assert!(source.tools(&runless.ws, &turn).is_empty());
    }

    #[tokio::test]
    async fn a_use_that_was_taken_back_never_reaches_the_engine() {
        let world = world(json!({}), json!({}));
        let source = source(Weak::new());
        let tools = source.tools(&world.ws, &world.turn);
        let args = [json!({"emoji": "👍"}), json!({"expression": "happy"})];
        for (tool, args) in tools.iter().zip(args) {
            let call = used(&world, args.clone());
            let live = tool.run(call).await.unwrap_err();
            assert_eq!(live.message(), "Botkins is closing.");
            let call = used(&world, args);
            call.cancel.cancel();
            let gone = tool.run(call).await.unwrap_err();
            assert_eq!(gone.message(), INACTIVE);
        }
    }

    #[tokio::test]
    async fn the_engine_is_held_weakly() {
        let world = world(json!({}), json!({}));
        let engine = TurnEngine::new(&world.ws, Arc::new(NoHarness));
        let (weak, strong) = (Arc::weak_count(&engine), Arc::strong_count(&engine));
        let mut registry = Registry::default();
        install(&mut registry, &engine);
        assert_eq!((Arc::weak_count(&engine), Arc::strong_count(&engine)), (weak + 1, strong));
        let tools = source(Arc::downgrade(&engine)).tools(&world.ws, &world.turn);
        drop(engine);
        let error = tools[0].run(used(&world, json!({"emoji": "👍"}))).await.unwrap_err();
        assert_eq!(error.message(), "Botkins is closing.");
    }
}
