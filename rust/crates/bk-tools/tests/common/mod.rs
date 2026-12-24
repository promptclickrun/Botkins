//! A workspace in a temporary folder with this crate installed, and a few fake tools.

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Answer, Headless, Opening, Registry, Tool, ToolSource, Turn, Workspace};
use bk_state::{Bot, Chat, Docs};
use bk_tools::ToolsFeature;
use tokio_util::sync::CancellationToken;

/// The tools of the fixture's setup, as a feature gives them.
struct Fake(Vec<Value>);

impl ToolSource for Fake {
    fn tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Vec<Tool> {
        self.0
            .iter()
            .map(|def| {
                let family: &'static str = Box::leak(def.text("family").unwrap_or_default().to_owned().into_boxed_str());
                let tool =
                    Tool::new(def.text("name").unwrap_or_default(), def.text("description").unwrap_or_default(), def.at("parameters").clone(), |_| async {
                        Ok(Answer::Text("ok".into()))
                    });
                if family.is_empty() { tool } else { tool.family(family) }
            })
            .collect()
    }
}

pub struct Fixture {
    pub ws: Arc<Workspace>,
    pub me: Arc<ToolsFeature>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    /// The three bots of the JavaScript tests and what `setup` lists: fake tools, chats, Spaces and MCP servers.
    pub fn new(setup: &Value) -> Self {
        let dir = tempfile::tempdir().expect("a folder");
        let opening =
            Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
        let ws = Workspace::open(opening).expect("a workspace");
        {
            let mut state = ws.write();
            for (id, name) in [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")] {
                state.bots_mut().push(Bot { id: id.into(), name: name.into(), ..Bot::default() });
            }
            for chat in setup.at("chats").as_array().into_iter().flatten() {
                let schedules = chat.at("schedules").as_array().cloned();
                state.push_chat(Chat {
                    id: chat.text("id").unwrap_or_default().into(),
                    bot_id: chat.text("botId").unwrap_or_default().into(),
                    title: chat.text("title").map(str::to_owned),
                    schedules,
                    ..Chat::default()
                });
            }
            *state.docs_mut(Docs::Spaces) = setup.at("spaces").as_array().cloned().unwrap_or_default();
            *state.key_mut("mcpServers") = setup.at("mcpServers").clone();
        }
        let mut registry = Registry::default();
        let me = bk_tools::install(&ws, &mut registry);
        registry.tools(Arc::new(Fake(setup.at("tools").as_array().cloned().unwrap_or_default())));
        ws.set_registry(registry);
        for feature in ws.every_feature() {
            feature.migrate(&mut ws.write());
            feature.start(&ws);
        }
        let _ = json!(null);
        Self { ws, me, _dir: dir }
    }
}
