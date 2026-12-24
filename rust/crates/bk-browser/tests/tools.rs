//! The browser tools of a turn, with a real workspace: who gets them, what a human check does to a result, how a restart is asked.
//! Ported from the first test of `desktop/test/page-readiness.test.mjs` and the "Workspace registers browser tools" test of
//! `browser-extension.test.mjs`.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json};
use bk_browser::{
    engine::{EngineOptions, NativeBrowserEngine},
    router::{BrowserRouter, Context, Extension},
    tools::BrowserToolSource,
    working::WorkingTab,
};
use bk_core::{Answer, Begin, Headless, Opening, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Bot, Chat, Run};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// One paired browser that answers every call with a page.
struct Browser {
    page: Mutex<Value>,
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl Extension for Browser {
    fn devices(&self) -> Vec<Value> {
        vec![json!({"id": "ext", "name": "Chrome", "kind": "extension", "batchV1": true})]
    }
    async fn call(&self, name: &str, _args: Value, _context: &Context) -> Result<Value, Error> {
        self.calls.lock().push(name.to_owned());
        Ok(self.page.lock().clone())
    }
}

struct World {
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    source: BrowserToolSource,
    browser: Arc<Browser>,
    _dir: tempfile::TempDir,
}

fn world(native: bool, page: Value) -> World {
    world_scrubbing(native, page, None)
}

fn world_scrubbing(native: bool, page: Value, scrub: Option<bk_state::Scrub>) -> World {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat-1".into(), bot_id: "pip".into(), ..Chat::default() });
        state.add_run(Run { id: "run-1".into(), chat_id: "chat-1".into(), bot_id: Some("pip".into()), status: "Working".into(), ..Run::default() });
    }
    let turn = Turn::new(&ws, Begin { chat_id: "chat-1".into(), run_id: "run-1".into(), bot_id: "pip".into(), ..Begin::default() });
    {
        let mut state = ws.write();
        assert!(ws.active.begin(&mut state, &turn));
    }
    let browser = Arc::new(Browser { page: Mutex::new(page), calls: Mutex::new(Vec::new()) });
    let engine = NativeBrowserEngine::new(EngineOptions::default());
    let held = browser.clone();
    let router = Arc::new(BrowserRouter::new(Arc::new(move || Some(held.clone() as Arc<dyn Extension>)), Some(engine.clone()), Arc::new(move || native)));
    let working = WorkingTab::new(engine);
    router.guard(working.clone());
    World { ws, turn, source: BrowserToolSource::new(router, working), browser, _dir: dir }
}

impl World {
    fn tools(&self) -> Vec<Tool> {
        self.source.tools(&self.ws, &self.turn)
    }
    fn tool(&self, name: &str) -> Tool {
        self.tools().into_iter().find(|tool| tool.name == name).unwrap_or_else(|| panic!("no tool {name}"))
    }
    async fn run(&self, name: &str, args: Value) -> Result<Value> {
        let tool = self.tool(name);
        let answer = tool.run(Use { ws: self.ws.clone(), turn: self.turn.clone(), call_id: "call".into(), args, cancel: self.turn.cancel.clone() }).await?;
        Ok(match answer {
            Answer::Text(text) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
            Answer::Json(value) | Answer::Whole(value) => value,
        })
    }
}

#[test]
fn an_owner_turn_gets_every_browser_tool_without_asking_and_never_the_secret_ones() {
    let w = world(false, json!({}));
    let tools = w.tools();
    let names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
    for want in ["browser_tabs", "browser_click", "browser_list", "browser_batch", "browser_eval"] {
        assert!(names.contains(&want), "{want} in {names:?}");
    }
    assert_eq!(names.len(), 16);
    assert!(!names.iter().any(|name| name.contains("secure") || name.contains("payment")), "secure.fill is never a tool of a bot");
    assert!(tools.iter().all(|tool| tool.skip_permission && tool.family == Some("browser")), "no per-click approval prompts");
    // The JavaScript host does not tell the model which tools only read.
    assert!(tools.iter().all(|tool| tool.read_only.is_none()));
    // A helper's chat is nobody's: no eval and no cdp there.
    w.ws.write().chat_mut("chat-1").expect("chat").extra.insert("helper".into(), true.into());
    let names: Vec<String> = w.tools().iter().map(|tool| tool.name.clone()).collect();
    assert!(!names.iter().any(|name| name == "browser_eval" || name == "browser_cdp"), "{names:?}");
    assert!(names.iter().any(|name| name == "browser_open"));
}

#[tokio::test]
async fn a_human_check_stops_the_bot_without_a_pane_and_without_telling_it_to_take_control() {
    let page = json!({"browser": "native", "tabId": 11, "title": "Just a moment...", "text": "store.example\nPerforming security verification"});
    let w = world(false, page);
    let result = w.run("browser_snapshot", json!({"tabId": 11})).await.expect("an answer");
    assert_eq!(result["access"], "verification");
    assert_eq!(result["ok"], false);
    let note = result["note"].as_str().expect("a note").to_lowercase();
    assert!(!note.contains("hand back") && !note.contains("handback") && !note.contains("take control"), "{note}");
    assert_eq!(w.browser.calls.lock().len(), 1);
}

#[tokio::test]
async fn a_turn_that_ended_cannot_use_a_browser_and_what_a_page_says_is_scrubbed() {
    let scrub: bk_state::Scrub = Arc::new(|text: &str| Some(text.replace("TOPSECRET-123", "[hidden]")));
    let w = world_scrubbing(false, json!({"ok": true, "tabId": 1, "text": "the token is TOPSECRET-123"}), Some(scrub));
    let seen = w.run("browser_tabs", json!({})).await.expect("an answer");
    assert_eq!(seen["text"], "the token is [hidden]");
    // The turn ends: the next call is refused with the words the bot reads.
    {
        let mut state = w.ws.write();
        assert!(w.ws.active.end(&mut state, &w.turn));
    }
    let said = w.run("browser_tabs", json!({})).await.expect_err("refused");
    assert_eq!(said.message(), "This turn is no longer active");
}
