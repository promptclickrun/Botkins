//! A task whose text runs a script command (`/name words`): what the Task Board asks the command
//! keeper and the person before it saves one (desktop/script-commands.mjs).

use std::sync::{Arc, Weak};

use bk_base::{Json, Map, Value, json};
use bk_core::{Asking, BoxFuture, Workspace};
use bk_plugins::script_commands::{Typed, invocation_lines, is_reserved, match_script_command};
use bk_skills::SkillKeeper;
use bk_state::State;
use bk_tasks::links::ScriptTasks;

pub struct TaskScripts {
    keeper: Weak<SkillKeeper>,
}

impl TaskScripts {
    pub fn new(keeper: &Arc<SkillKeeper>) -> Arc<Self> {
        Arc::new(Self { keeper: Arc::downgrade(keeper) })
    }
}

impl ScriptTasks for TaskScripts {
    /// A name that is reserved is a provider's command, not one of these.
    fn invocation(&self, state: &State, text: &str) -> Option<Value> {
        let typed = match_script_command(text)?;
        if is_reserved(&typed.name) || !state.key("skills").at("scripts").as_object()?.contains_key(&typed.name) {
            return None;
        }
        Some(json!({"name": typed.name, "args": typed.args}))
    }

    /// The person is shown the task, the words and the whole script, in a card that is read in the app.
    fn approve(&self, ws: &Arc<Workspace>, bot: &str, chat: &str, invocation: &Value, what: String, mut about: Vec<String>) -> BoxFuture<bool> {
        let (Some(keeper), Some(turn)) = (self.keeper.upgrade(), ws.active.get(chat)) else { return Box::pin(async { false }) };
        let text = |key: &str| invocation.text(key).unwrap_or_default().to_owned();
        let typed = Typed { name: text("name"), args: text("args") };
        let script = keeper.read_script_command(&Value::from(typed.name.as_str())).ok();
        about.push(String::new());
        about.extend(invocation_lines(&typed, script.as_ref().and_then(|command| command.text("script"))));
        let asking = Asking {
            chat: chat.to_owned(),
            bot: bot.to_owned(),
            turn: Some(turn.clone()),
            view: Map::from_iter([
                ("kind".into(), "permission".into()),
                ("review".into(), true.into()),
                ("title".into(), what.into()),
                ("detail".into(), about.join("\n").into()),
            ]),
            cancel: turn.cancel.clone(),
            ..Asking::default()
        };
        let ws = ws.clone();
        Box::pin(async move { ws.asks.approval(&ws, asking).await.text("action") == Some("approve") })
    }
}
