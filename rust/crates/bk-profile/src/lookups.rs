//! Questions of the workspace to the vault's host (`desktop/desktop/headless/login-lookups.mjs`).
//!
//! The workspace has no connection into the vault container. Its next state response carries only the
//! requested origin, and the link answers the request on the same socket.

use std::time::Duration;

use bk_base::{Error, Map, Result, Value, json, refuse, uuid};
use parking_lot::Mutex;
use tokio::sync::oneshot;

/// How many questions may wait at once.
const MOST: usize = 8;
/// How long the vault's host has to answer.
const WAIT: Duration = Duration::from_secs(8);
/// The fields of a saved login that are handed on, in this order.
const FIELDS: [&str; 14] =
    ["id", "name", "kind", "source", "website", "username", "aliases", "hasTotp", "copied", "linked", "manager", "vaultId", "itemId", "fieldId"];

struct Waiting {
    id: String,
    chat_id: Value,
    origin: Value,
    reply: Option<oneshot::Sender<Vec<Value>>>,
}

/// The questions that wait for the vault's host.
#[derive(Default)]
pub struct LoginLookups {
    waiting: Mutex<Vec<Waiting>>,
}

impl LoginLookups {
    /// Asks which saved logins fit an origin, for a chat. Refuses when eight questions wait already or when
    /// the vault's host does not answer in eight seconds.
    pub async fn find(&self, chat_id: &Value, origin: &Value) -> Result<Vec<Value>> {
        let (id, answer) = {
            let mut waiting = self.waiting.lock();
            if waiting.len() >= MOST {
                refuse!("The vault is busy. Try again.");
            }
            let (reply, answer) = oneshot::channel();
            let id = uuid();
            waiting.push(Waiting { id: id.clone(), chat_id: chat_id.clone(), origin: origin.clone(), reply: Some(reply) });
            (id, answer)
        };
        let found = tokio::time::timeout(WAIT, answer).await;
        self.waiting.lock().retain(|waiting| waiting.id != id);
        match found {
            Ok(Ok(entries)) => Ok(entries),
            _ => Err(Error::new("The vault host did not answer. You can still ask the person to choose a saved credential.")),
        }
    }

    /// The questions that wait: `[{ id, chatId, origin }]`.
    pub fn requests(&self) -> Vec<Value> {
        self.waiting.lock().iter().map(|waiting| json!({"id": waiting.id, "chatId": waiting.chat_id, "origin": waiting.origin})).collect()
    }

    /// The vault host's answer to a question. Only the fields of a login that are listed here go on.
    pub fn answer(&self, id: &str, entries: &Value) {
        let Some(entries) = entries.as_array() else { return };
        let mut waiting = self.waiting.lock();
        let Some(reply) = waiting.iter_mut().find(|waiting| waiting.id == id).and_then(|waiting| waiting.reply.take()) else { return };
        let kept = entries
            .iter()
            .map(|entry| {
                let mut out = Map::new();
                for key in FIELDS {
                    // A field that is not there is left out; one that is null stays.
                    if let Some(value) = entry.get(key) {
                        out.insert(key.to_owned(), value.clone());
                    }
                }
                Value::Object(out)
            })
            .collect();
        let _ = reply.send(kept);
    }
}
