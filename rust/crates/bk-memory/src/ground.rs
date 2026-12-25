//! What the memory code needs of the workspace, as a small trait.
//!
//! The JavaScript functions take `ws` and read `ws.dir`, `ws.state` and `ws.sqlite` from it. Here
//! they take a [`Ground`]: the host gives one made of the state it holds for the moment, and a test
//! gives one made of JSON.

use std::path::Path;

use bk_base::Value;
use bk_core::people::ChatPeople;
use bk_state::{Bot, Chat, List, Run};

/// A document of the derived full-text index of memory (`memory_fts`).
#[derive(Clone, Debug, PartialEq)]
pub struct FtsDoc {
    pub entry_id: String,
    pub store: String,
    pub kind: String,
    pub bot_id: String,
    pub bots: Vec<Value>,
    pub sensitivity: String,
    pub confidence: f64,
    pub created_at: i64,
    pub updated_at: i64,
    pub day: String,
    pub body: String,
}

/// One answer of an index search, best first: lower ranks are better.
#[derive(Clone, Debug, PartialEq)]
pub struct FtsRow {
    pub entry_id: String,
    pub rank: f64,
}

/// The derived index of memory in the workspace's database.
pub trait Index {
    /// Rebuilds the whole index from these documents.
    fn rebuild(&self, docs: &[FtsDoc]) -> bool;
    /// Puts one document in, or replaces it. Nothing in a document without a body.
    fn upsert(&self, doc: &FtsDoc) -> bool;
    fn delete(&self, entry_id: &str) -> bool;
    /// How many documents it holds.
    fn count(&self) -> usize;
    /// Candidates for a query, or nothing when the index can't answer.
    fn search(&self, query: &str, limit: usize) -> Option<Vec<FtsRow>>;
}

/// The workspace, for memory.
pub trait Ground {
    /// The data folder.
    fn dir(&self) -> &Path;
    /// The id of this host, which keys erased hashes when there is no key file. Nothing sets it in
    /// the JavaScript host, so it is empty there.
    fn host_id(&self) -> &str {
        ""
    }
    fn chat(&self, id: &str) -> Option<&Chat>;
    fn chats(&self) -> &List<Chat>;
    fn run(&self, id: &str) -> Option<&Run>;
    fn bot(&self, id: &str) -> Option<&Bot>;
    fn bots(&self) -> &[Bot];
    fn settings(&self) -> &Value;
    /// Who started a chat and whom they invited now, or nothing when that can't be told.
    fn chat_people(&self, chat: &Chat) -> Option<ChatPeople>;
    /// The full-text index, when the database has one.
    fn index(&self) -> Option<&dyn Index> {
        None
    }
}

/// What memory asks of the rest of the host. Every method does nothing unless the host says
/// otherwise, so a test needs none of them.
pub trait Neighbours: Send + Sync {
    /// Closes the sessions of a bot, now or when each is idle (`busy`), so its changed skills are read.
    fn release_bot_sessions(&self, _bot_id: &str, _busy: bool) {}
    /// Takes what this bot's sessions were told out of them, so that their prompts are made anew at the next turn. Only
    /// for what must not stay in a prompt: something erased, deleted or no longer shared. Every other change is told
    /// to the sessions, whose prompts stay as they are.
    fn stale_for_bot(&self, _bot_id: &str) {}
    /// The same for the sessions of every bot.
    fn stale_all(&self) {}
    /// The same for the sessions of these bots.
    fn stale_for_bots(&self, bot_ids: &[String]) {
        for bot_id in bot_ids {
            self.stale_for_bot(bot_id);
        }
    }
    /// Asks for the voice context of a bot to be made again.
    fn schedule_voice_context(&self, _bot_id: &str) {}
    /// Drops the voice context of a bot.
    fn remove_voice_context(&self, _bot_id: &str) {}
    /// Tells the apps that memory changed (`ws.notify()`).
    fn changed(&self) {}
    /// Makes the derived people views of these bots again (`ws.rebuildPeopleDerived`).
    fn rebuild_people_derived(&self, _bot_ids: &[String]) {}
    /// Saves a standing rule about what a bot tells the person on its own (`ws.proactive.learn`).
    fn learn_proactive_rule(&self, _bot_id: &str, _rule: &str, _topic: &str) -> Result<Value, String> {
        Err("Proactive rules are not available on this host.".to_owned())
    }
    /// Recent proactive checks of a bot (`ws.proactiveTraces`).
    fn proactive_traces(&self, _bot_id: &str, _args: &Value) -> Vec<Value> {
        Vec::new()
    }
}

/// A host with no neighbours.
pub struct Alone;

impl Neighbours for Alone {}
