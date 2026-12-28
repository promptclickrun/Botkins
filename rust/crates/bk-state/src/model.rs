//! The documents the host works with all the time.

use bk_base::{Map, Value};

use crate::{doc::document, rows::Rows};

document! {
    /// A bot.
    pub struct Bot {
        pub id: String = "id",
        pub name: String = "name",
        pub role: Option<String> = "role",
        pub instructions: Option<String> = "instructions",
        /// The model it answers with, when it has one of its own.
        pub model: Option<Map> = "model",
        /// Who made it, when that isn't the owner.
        pub created_by: Option<String> = "createdBy",
        pub hidden: Option<bool> = "hidden",
    }
    rows {}
}

document! {
    /// A chat, without its messages in its JSON.
    pub struct Chat {
        pub id: String = "id",
        pub bot_id: String = "botId",
        /// The members of a group chat.
        pub bot_ids: Option<Vec<String>> = "botIds",
        pub title: Option<String> = "title",
        pub time: i64 = "time",
        pub created_at: Option<i64> = "createdAt",
        /// Whose chat it is, when that isn't the owner.
        pub created_by: Option<String> = "createdBy",
        pub main: Option<bool> = "main",
        pub archived: Option<bool> = "archived",
        pub pinned: Option<bool> = "pinned",
        pub unread: Option<bool> = "unread",
        pub project_id: Option<String> = "projectId",
        pub panel_id: Option<String> = "panelId",
        pub workflow_id: Option<String> = "workflowId",
        pub task_id: Option<String> = "taskId",
        pub space_id: Option<String> = "spaceId",
        pub model: Option<Map> = "model",
        pub mode: Option<String> = "mode",
        pub approval: Option<String> = "approval",
        /// The conversation's id at its provider, when that isn't the chat's own.
        pub session_id: Option<String> = "sessionId",
        pub session_provider: Option<String> = "sessionProvider",
        /// Whether a turn has run, so its session can be resumed.
        pub established: Option<bool> = "established",
        /// The chat's routines.
        pub schedules: Option<Vec<Value>> = "schedules",
    }
    rows {
        pub messages: Rows<Message>,
    }
}

document! {
    /// A message of a chat.
    pub struct Message {
        pub role: String = "role",
        pub text: Option<String> = "text",
        pub time: Option<i64> = "time",
        /// The turn it belongs to.
        pub run_id: Option<String> = "runId",
        pub bot_id: Option<String> = "botId",
        pub client_message_id: Option<String> = "clientMessageId",
        /// An update on the way, not the reply.
        pub interim: Option<bool> = "interim",
        pub attachments: Option<Vec<Value>> = "attachments",
    }
    rows {}
}

document! {
    /// One turn of a bot, without its steps in its JSON.
    pub struct Run {
        pub id: String = "id",
        pub chat_id: String = "chatId",
        pub bot_id: Option<String> = "botId",
        pub title: Option<String> = "title",
        pub time: i64 = "time",
        pub status: String = "status",
        pub detail: Option<String> = "detail",
        pub finished: Option<i64> = "finished",
        pub ending: Option<String> = "ending",
        pub summary: Option<String> = "summary",
        pub first_token_ms: Option<f64> = "firstTokenMs",
        pub model: Option<Map> = "model",
        pub usage: Option<Map> = "usage",
        pub task_id: Option<String> = "taskId",
        pub panel_id: Option<String> = "panelId",
        pub workflow_run_id: Option<String> = "workflowRunId",
    }
    rows {
        pub steps: Rows<Step>,
    }
}

document! {
    /// A tool call, or a note, of a turn.
    #[derive(PartialEq)]
    pub struct Step {
        pub id: String = "id",
        pub name: Option<String> = "name",
        pub label: Option<String> = "label",
        pub status: Option<String> = "status",
        pub started: Option<i64> = "started",
        pub finished: Option<i64> = "finished",
        pub input: Option<String> = "input",
        pub output: Option<String> = "output",
    }
    rows {}
}

impl Chat {
    pub fn is_main(&self) -> bool {
        self.main == Some(true)
    }

    pub fn is_archived(&self) -> bool {
        self.archived == Some(true)
    }

    /// Whose chat it is: "owner", or a member's id.
    pub fn person(&self) -> &str {
        self.created_by.as_deref().unwrap_or("owner")
    }

    /// The bots that speak in it.
    pub fn bots(&self) -> impl Iterator<Item = &str> {
        let single = self.bot_ids.is_none() && !self.bot_id.is_empty();
        self.bot_ids.iter().flatten().map(String::as_str).chain(single.then_some(self.bot_id.as_str()))
    }

    /// The chat with its messages, as the app's own code has it.
    pub fn whole(&self) -> Value {
        let mut map = crate::Doc::to_map(self);
        map.insert("messages".into(), Value::Array(self.messages.iter().map(|message| Value::Object(crate::Doc::to_map(message))).collect()));
        Value::Object(map)
    }
}

impl Message {
    pub fn new(role: &str, text: impl Into<String>, time: i64) -> Self {
        Self { role: role.into(), text: Some(text.into()), time: Some(time), ..Self::default() }
    }

    pub fn words(&self) -> &str {
        self.text.as_deref().unwrap_or_default()
    }
}

impl Run {
    pub fn is_working(&self) -> bool {
        self.status == "Working"
    }

    /// The run with its steps.
    pub fn whole(&self) -> Value {
        let mut map = crate::Doc::to_map(self);
        if !self.steps.is_empty() {
            map.insert("steps".into(), Value::Array(self.steps.iter().map(|step| Value::Object(crate::Doc::to_map(step))).collect()));
        }
        Value::Object(map)
    }
}
