//! What a notification or a card can say of a chat or of a turn.
//!
//! Everyone else waits while the state is held, and a phone's card is looked at again with every
//! step of a turn. So only what is read here is taken of the state; what was said and done, which
//! is on disk or long, is made of it when the state is free again.

use std::{collections::HashMap, sync::Mutex, sync::PoisonError};

use bk_base::{JsonMut, Map, Value};
use bk_state::{Chat, Doc, Message, Rows, Run, Step};

/// What is read of a turn. The rest of one, such as its thoughts and what its helpers did, can be
/// longer than all of this together.
pub const OF_A_RUN: [&str; 21] = [
    "id",
    "chatId",
    "botId",
    "title",
    "time",
    "status",
    "detail",
    "finished",
    "ending",
    "taskId",
    "panelId",
    "scheduleId",
    "trigger",
    "proactive",
    "delivery",
    "notify",
    "notifyTargets",
    "noOutput",
    "silent",
    "todos",
    "stepCount",
];

/// What is read of a step: what it was given and what came out isn't.
pub const OF_A_STEP: [&str; 6] = ["id", "name", "label", "status", "started", "finished"];

/// What isn't read of a chat: a way it took before can be a whole conversation.
const NOT_OF_A_CHAT: [&str; 6] = ["savedForks", "compacted", "forkContext", "sessions", "pendingReactions", "turnModel"];

/// How much of the end of a chat is read for a reply.
const TAIL: usize = 60;

/// A chat as it was when the state was held.
pub struct TakenChat {
    fields: Map,
    messages: Rows<Message>,
}

impl TakenChat {
    pub fn of(chat: &Chat) -> Self {
        Self { fields: chat.to_map_without(&NOT_OF_A_CHAT), messages: chat.messages.clone() }
    }

    /// The chat with the end of what was said in it. The state is free by now.
    pub fn made(self) -> Value {
        let tail = self.tail();
        self.with(tail)
    }

    fn tail(&self) -> Vec<Value> {
        let tail = self.messages.since(self.messages.len().saturating_sub(TAIL));
        tail.map(|message| Value::Object(message.to_map())).collect()
    }

    fn with(mut self, tail: Vec<Value>) -> Value {
        self.fields.put("messages", tail);
        Value::Object(self.fields)
    }
}

/// A turn as it was when the state was held.
pub struct TakenRun {
    fields: Map,
    steps: Option<Rows<Step>>,
}

impl TakenRun {
    pub fn of(run: &Run) -> Self {
        // What a turn did is read only while it works.
        Self { fields: run.pick(&OF_A_RUN), steps: run.is_working().then(|| run.steps.clone()) }
    }

    pub fn made(mut self) -> Value {
        if let Some(steps) = self.steps {
            self.fields.put("steps", steps.iter().map(|step| Value::Object(step.pick(&OF_A_STEP))).collect::<Vec<_>>());
        }
        Value::Object(self.fields)
    }
}

/// The ends of the chats that are looked at again and again, each read once as long as nothing is
/// said in it.
#[derive(Default)]
pub struct Tails(Mutex<HashMap<String, (u64, Vec<Value>)>>);

impl Tails {
    /// The chats with the ends of what was said in them. Those that aren't among them are forgotten.
    pub fn made(&self, chats: Vec<(String, TakenChat)>) -> Vec<Value> {
        let mut held = std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner));
        let mut kept = HashMap::new();
        let made = chats.into_iter().map(|(id, chat)| {
            let version = chat.messages.version();
            let tail = held.remove(&id).filter(|(at, _)| *at == version).map_or_else(|| chat.tail(), |(_, tail)| tail);
            kept.insert(id, (version, tail.clone()));
            chat.with(tail)
        });
        let made = made.collect();
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = kept;
        made
    }
}
