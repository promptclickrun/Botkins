//! A workspace with the servers and the views installed, and a scripted MCP server to talk to.
#![allow(dead_code)]

use std::{collections::HashMap, path::PathBuf, sync::Arc};

mod front;

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_core::{Args, Begin, Call, Caller, Headless, Opening, Registry, Turn, Workspace};
use bk_mcp::{
    credentials::Memory,
    feature::{McpFeature, Options as McpOptions, install_with},
    hooks::{Hooks, Permissive},
    hub::Server,
    upstream::always_alive,
};
use bk_mcpapps::{Options, Views, view_of, views::NewCard};
use bk_state::{Bot, Chat, Run};
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

pub struct World {
    pub ws: Arc<Workspace>,
    pub registry: Registry,
    pub feature: Arc<McpFeature>,
    pub views: Arc<Views>,
    pub dir: TempDir,
    pub log: PathBuf,
    fronts: parking_lot::Mutex<Vec<front::Front>>,
    /// The turn at work in each chat, and how many calls it is making.
    turns: parking_lot::Mutex<HashMap<String, (Arc<Turn>, usize)>>,
}

/// The example program that plays the server. Cargo puts it in `examples` beside its other results, some folders above
/// this test: how many depends on its version.
fn example() -> PathBuf {
    let here = std::env::current_exe().expect("the test's own path");
    let name = format!("examples/app_server{}", std::env::consts::EXE_SUFFIX);
    here.ancestors().map(|folder| folder.join(&name)).find(|path| path.exists()).expect("build the example first: cargo test -p bk-mcpapps builds it")
}

impl World {
    pub fn new() -> Self {
        Self::with(Arc::new(Permissive), Options::default())
    }

    pub fn with(hooks: Arc<dyn Hooks>, options: Options) -> Self {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        ws.write().bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
        let mut registry = Registry::default();
        let feature = install_with(&ws, &mut registry, McpOptions { hooks, credentials: Some(Memory::new()), ..McpOptions::default() });
        let views = bk_mcpapps::install(&ws, &mut registry, feature.hub.clone(), options);
        let log = dir.path().join("calls.log");
        Self { ws, registry, feature, views, dir, log, fronts: Default::default(), turns: Default::default() }
    }

    pub async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.call_as(method, args, Caller::local()).await
    }

    pub async fn call_as(&self, method: &str, args: Vec<Value>, caller: Caller) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller, cancel: CancellationToken::new() };
        match self.registry.dispatch(call) {
            Some(answer) => answer.await,
            None => panic!("no call {method}"),
        }
    }

    /// Adds the scripted server under a name, with extra environment for it.
    pub async fn add(&self, name: &str, extra: &[(&str, &str)]) -> String {
        let mut env = Map::new();
        env.put("BOTKINS_TEST_LOG", self.log.to_string_lossy().into_owned());
        env.put("BOTKINS_TEST_MARK", self.dir.path().join("mark").to_string_lossy().into_owned());
        for (key, value) in extra {
            env.put(key, *value);
        }
        let data = json!({ "name": name, "type": "stdio", "command": example().to_string_lossy(), "env": env, "bots": "all" });
        let id = self.call("saveMcpServer", vec![data]).await.expect("saved");
        id.as_str().expect("an id").to_owned()
    }

    /// Adds the scripted server behind a local listener (Streamable HTTP), under a name.
    pub async fn add_http(&self, name: &str) -> String {
        let front = front::start(&example(), &self.log).await;
        let data = json!({ "name": name, "type": "http", "url": front.url, "bots": "all" });
        self.fronts.lock().push(front);
        let id = self.call("saveMcpServer", vec![data]).await.expect("saved");
        id.as_str().expect("an id").to_owned()
    }

    /// A chat of the bot and a run in it.
    pub fn chat(&self, chat: &str, run: &str) {
        let mut state = self.ws.write();
        state.add_chat(Chat { id: chat.into(), bot_id: "bot".into(), ..Chat::default() });
        state.add_run(Run { id: run.into(), chat_id: chat.into(), status: "Working".into(), ..Run::default() });
    }

    /// The tool calls the server really got, all or one tool's.
    pub fn calls(&self, tool: Option<&str>) -> usize {
        let Ok(text) = std::fs::read_to_string(&self.log) else { return 0 };
        text.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|entry| entry.text("method") == Some("tools/call") && tool.is_none_or(|tool| entry.text("tool") == Some(tool)))
            .count()
    }

    /// How many requests of one method the server got.
    pub fn requests(&self, method: &str) -> usize {
        let Ok(text) = std::fs::read_to_string(&self.log) else { return 0 };
        text.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).filter(|entry| entry.text("method") == Some(method)).count()
    }

    pub fn server(&self, id: &str) -> Server {
        Server::stored(&self.feature.integrations.server(id).expect("a stored server"))
    }

    /// The model calls a tool of the server, and its view becomes a card of the run. Gives the card's id (empty when no card was made).
    pub async fn show(&self, id: &str, tool: &str, args: Value, chat: &str, run: &str) -> Result<String> {
        let before = self.cards(run).len();
        let server = self.server(id);
        let hub = &self.feature.hub;
        let alive = always_alive();
        let upstream = hub.connected(&server, &alive).await.expect("connected");
        let live = hub.fetch_list(&server, Some(upstream.clone()), false).await.expect("listed");
        let found = live.iter().find(|item| item.text("name") == Some(tool)).cloned().expect("a tool of the server");
        let commit = hub.commit_guard(&server, false);
        let result = hub.call(&server, &found, &args, Some(run), &alive, &commit, None).await.expect("called");
        let uri = view_of(&found).expect("a tool with a view");
        // Calls that are made at once are one turn's.
        let turn = {
            let mut turns = self.turns.lock();
            let (turn, calls) = turns.entry(chat.to_owned()).or_insert_with(|| {
                let turn = Turn::new(&self.ws, Begin { chat_id: chat.into(), run_id: run.into(), bot_id: "bot".into(), ..Begin::default() });
                assert!(self.ws.active.begin(&mut self.ws.write(), &turn));
                (turn, 0)
            });
            *calls += 1;
            turn.clone()
        };
        let result = self
            .views
            .card(NewCard {
                chat_id: chat,
                run_id: run,
                turn: &turn,
                server: &server,
                upstream: &upstream,
                tool: &found,
                uri: &uri,
                args: &args,
                result: &result,
                show: None,
                alive: &alive,
            })
            .await;
        {
            let mut turns = self.turns.lock();
            let (_, calls) = turns.get_mut(chat).expect("the turn");
            *calls -= 1;
            if *calls == 0 {
                turns.remove(chat);
                self.ws.active.end(&mut self.ws.write(), &turn);
            }
        }
        result.map_err(|error| bk_base::Error::new(error.message().to_owned()))?;
        let cards = self.cards(run);
        // Empty when the run was over its limit and no card was made.
        Ok(if cards.len() > before { cards.last().and_then(|card| card.text("id").map(str::to_owned)).expect("a card") } else { String::new() })
    }

    /// The cards a run shows.
    pub fn cards(&self, run: &str) -> Vec<Value> {
        self.ws.read().run(run).map(|run| run.extra.list("mcpApps").to_vec()).unwrap_or_default()
    }

    pub fn bot_off(&self, ids: &[&str]) {
        let mut state = self.ws.write();
        state.bot_mut("bot").expect("the bot").extra.put("mcpOff", json!(ids));
    }

    pub async fn close(&self) {
        self.feature.hub.close().await;
    }
}
