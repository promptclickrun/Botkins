//! What a pass's question to the model looks like on the way: a session of its own with no tools and sources only, or, for a pass that works
//! with tools, a background turn of the bot with the pass's own tools in it (`test/background-turn.test.mjs`).

use std::sync::Arc;

use bk_base::{Json, Map, Value, json};
use bk_core::{Answer, Ask, BoxFuture, Engine, Headless, Opening, Reply, Tool, ToolSource, Turn, Workspace};
use bk_state::{Bot, Chat, Doc};
use bk_upkeep::{
    links::Links,
    passes::{Cadence, Ctx, Fut, Pass},
    runner::{ModelAsk, Options, RunOptions, Upkeep},
};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// What the model was given besides the words.
#[derive(Debug, Clone)]
struct Seen {
    instructions: String,
    tools: Vec<String>,
    turn: Option<Value>,
    session: Map,
    folder: bool,
}

#[derive(Default)]
struct Model {
    seen: Mutex<Vec<Seen>>,
}

impl Engine for Model {
    fn ask(&self, ws: &Arc<Workspace>, ask: Ask) -> BoxFuture<bk_base::Result<Reply>> {
        let turn = ask.turn.as_ref().and_then(|turn| turn.run(&ws.read(), |run| serde_json::to_value(run).ok()).flatten());
        self.seen.lock().push(Seen {
            instructions: ask.instructions,
            tools: ask.tools.iter().map(|tool| tool.name.clone()).collect(),
            turn,
            session: ask.session,
            folder: ask.folder.is_some_and(|folder| folder.ends_with("upkeep/.session")),
        });
        Box::pin(async { Ok(Reply { text: "{}".into(), usage: Vec::new() }) })
    }
}

/// A source of tools that looks at the workspace before it says which there are, as the host's own do.
struct ReadsFirst;

impl ToolSource for ReadsFirst {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        ws.read()
            .bot(&turn.bot_id)
            .map(|_| Tool::new("own", "The bot's own.", json!({"type": "object"}), |_| async { Ok(Answer::Json(Value::Null)) }))
            .into_iter()
            .collect()
    }
}

/// A pass that asks once, with or without tools of its own.
struct Asks {
    with_tool: bool,
    routine: bool,
}

impl Pass for Asks {
    fn id(&self) -> &str {
        "asker"
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        Cadence::Daily
    }
    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async move {
            let tools = if self.with_tool {
                vec![Tool::new("look_up", "Looks something up.", json!({"type": "object", "properties": {}}), |_used| async {
                    Ok(Answer::Json(json!({"found": true})))
                })]
            } else {
                Vec::new()
            };
            ctx.ask_model(ModelAsk { instructions: "Be brief.".into(), prompt: "What now?".into(), tools, routine: self.routine, ..ModelAsk::default() })
                .await?;
            Ok(None)
        })
    }
}

async fn ask_with(pass: Asks) -> Seen {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    let model = Arc::new(Model::default());
    ws.put_engine(model.clone());
    let mut registry = bk_core::Registry::default();
    registry.tools(Arc::new(ReadsFirst));
    ws.set_registry(registry);
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        bk_base::JsonMut::put(state.settings_mut(), "upkeepModel", json!({"id": "small", "provider": "test"}));
        state.add_chat(Chat::from_map(json!({"id": "main", "botId": "pip", "main": true, "time": 1}).as_object().cloned().unwrap_or_default()));
    }
    let upkeep = Upkeep::new(&ws, Links::default(), Options { battery: Some(Arc::new(|| false)), timer: false, ..Options::default() });
    upkeep.register_pass(Arc::new(pass)).expect("registered");
    let ran =
        upkeep.run_pass("asker", RunOptions { bot_id: Some("pip".into()), force: true, window: Some("w".into()), ..RunOptions::default() }).await.expect("ran");
    assert_eq!(ran.text("status"), Some("noop"), "{ran}");
    let seen = model.seen.lock().clone();
    assert_eq!(seen.len(), 1);
    // The run of the question is kept, as a pass's cost is.
    assert!(ws.read().runs().iter().any(|run| run.extra.get("upkeep").and_then(Value::as_str) == Some("asker")));
    seen[0].clone()
}

#[tokio::test]
async fn a_plain_question_has_no_tools_and_reads_only_sources() {
    let seen = ask_with(Asks { with_tool: false, routine: false }).await;
    assert!(seen.tools.is_empty());
    assert!(seen.turn.is_none());
    assert_eq!(seen.instructions, "Be brief.");
    assert_eq!(seen.session.get("sourcesOnly"), Some(&Value::Bool(true)));
    assert_eq!(seen.session.get("approval").and_then(Value::as_str), Some("read"));
    assert_eq!(seen.session.get("temporary"), Some(&Value::Bool(true)));
    assert_eq!(seen.session.get("unattended"), Some(&Value::Bool(true)));
    assert!(seen.folder);
}

#[tokio::test]
async fn a_pass_with_tools_asks_inside_a_background_turn_of_the_bot() {
    let seen = ask_with(Asks { with_tool: true, routine: false }).await;
    assert!(seen.tools.contains(&"look_up".to_owned()), "{:?}", seen.tools);
    let run = seen.turn.expect("a turn");
    assert_eq!(run.text("botId"), Some("pip"));
    assert_eq!(run.text("upkeep"), Some("asker"));
    assert_eq!(run.at("noViews"), &Value::Bool(true));
    assert_eq!(seen.session.get("sourcesOnly"), Some(&Value::Bool(false)));
}
