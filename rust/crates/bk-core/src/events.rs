//! What happens in the workspace, for the features that act on it.
//!
//! An event is told to every listener at once, in the thread that tells it, and never while the
//! state is held. A listener that has more to do than note something starts a task of its own.

use std::sync::Arc;

use bk_base::Value;
use parking_lot::RwLock;

use crate::Workspace;

#[derive(Clone, Debug)]
pub enum Event {
    /// A turn is over.
    Turn { chat: String, run: String },
    /// A bot asks the person something.
    Request { view: Arc<Value> },
    /// A person wrote in a chat.
    ChatMessage { chat: String, bot: String, text: String, sender: String, time: i64 },
    /// A bot's words were added to a chat while its turn goes on.
    Said { chat: String },
    /// Something was put in a chat without a turn.
    ChatPosted { chat: String, about: Value },
    /// Somebody was named in a message.
    Mention { about: Value },
    /// Anything else a feature tells the others, by its name ("task.status", "workflow.notify").
    Told { name: &'static str, about: Value },
}

type Listener = Arc<dyn Fn(&Arc<Workspace>, &Event) + Send + Sync>;

#[derive(Default)]
pub struct Events {
    listeners: RwLock<Vec<(u64, Listener)>>,
}

/// Takes a listener away again.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Listening(u64);

impl Events {
    pub fn on(&self, listener: impl Fn(&Arc<Workspace>, &Event) + Send + Sync + 'static) -> Listening {
        let mut listeners = self.listeners.write();
        let id = listeners.last().map_or(1, |(id, _)| id + 1);
        listeners.push((id, Arc::new(listener)));
        Listening(id)
    }

    pub fn off(&self, listening: Listening) {
        self.listeners.write().retain(|(id, _)| *id != listening.0);
    }

    pub(crate) fn tell(&self, ws: &Arc<Workspace>, event: &Event) {
        // A listener may add or take away others: the list isn't held while they run.
        let listeners: Vec<Listener> = self.listeners.read().iter().map(|(_, listener)| listener.clone()).collect();
        for listener in listeners {
            listener(ws, event);
        }
    }
}
