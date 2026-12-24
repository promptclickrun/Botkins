//! What changed, for everyone who shows it.
//!
//! A change is only named here ("chats", "tasks", "live", "providers"). Whoever shows something
//! takes the names since it last looked, and makes again what depends on them.

use std::collections::BTreeSet;

use bk_state::Changes;
use parking_lot::Mutex;
use tokio::sync::watch;

/// The names that changed since they were last taken, and what is known of them more closely.
#[derive(Clone, Debug, Default)]
pub struct Marks {
    pub names: BTreeSet<String>,
    /// Which chats, runs and bots. Empty when only their list changed.
    pub state: Changes,
}

impl Marks {
    pub fn is_empty(&self) -> bool {
        self.names.is_empty() && self.state.is_empty()
    }

    pub fn has(&self, name: &str) -> bool {
        self.names.contains(name) || self.state.touches(name)
    }

    fn add(&mut self, more: &Changes) {
        let state = &mut self.state;
        state.all_bots |= more.all_bots;
        state.bots.extend(more.bots.iter().cloned());
        state.chat_list |= more.chat_list;
        state.chats.extend(more.chats.iter().cloned());
        for (chat, &at) in &more.messages_from {
            state.messages_from.entry(chat.clone()).and_modify(|first| *first = (*first).min(at)).or_insert(at);
        }
        state.run_list |= more.run_list;
        state.runs.extend(more.runs.iter().cloned());
        state.docs.extend(more.docs.iter().copied());
        state.keys.extend(more.keys.iter().cloned());
    }
}

/// One reader's marks. Several can follow the same workspace.
struct Reader {
    id: u64,
    marks: Marks,
}

pub struct Notices {
    readers: Mutex<Vec<Reader>>,
    changed: watch::Sender<u64>,
}

impl Default for Notices {
    fn default() -> Self {
        Self { readers: Mutex::new(Vec::new()), changed: watch::channel(0).0 }
    }
}

/// Follows what changes from now on.
pub struct Following {
    id: u64,
    changed: watch::Receiver<u64>,
}

impl Following {
    /// Waits for the next change. False when the workspace is gone.
    pub async fn changed(&mut self) -> bool {
        self.changed.changed().await.is_ok()
    }

    /// Whether anything changed since [`Notices::take_all`].
    pub fn has_changed(&self) -> bool {
        self.changed.has_changed().unwrap_or(false)
    }

    fn seen(&mut self) {
        self.changed.mark_unchanged();
    }
}

impl Notices {
    pub fn follow(&self) -> Following {
        let mut readers = self.readers.lock();
        let id = readers.last().map_or(1, |reader| reader.id + 1);
        readers.push(Reader { id, marks: Marks::default() });
        Following { id, changed: self.changed.subscribe() }
    }

    /// Tells that something changed, and not what: for whoever waits until it is worth a look.
    pub fn changes(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub fn unfollow(&self, following: &Following) {
        self.readers.lock().retain(|reader| reader.id != following.id);
    }

    /// [`Notices::take`], for a reader that asks [`Following::has_changed`].
    pub fn take_all(&self, following: &mut Following) -> Marks {
        // Before the marks: one that comes in between is seen twice, never missed.
        following.seen();
        self.take(following)
    }

    /// What changed since this reader last took it.
    pub fn take(&self, following: &Following) -> Marks {
        self.readers.lock().iter_mut().find(|reader| reader.id == following.id).map(|reader| std::mem::take(&mut reader.marks)).unwrap_or_default()
    }

    pub fn mark(&self, name: &str) {
        for reader in self.readers.lock().iter_mut() {
            if !reader.marks.names.contains(name) {
                reader.marks.names.insert(name.to_owned());
            }
        }
        self.changed.send_modify(|count| *count = count.wrapping_add(1));
    }

    pub(crate) fn state(&self, changes: &Changes) {
        for reader in self.readers.lock().iter_mut() {
            reader.marks.add(changes);
        }
        self.changed.send_modify(|count| *count = count.wrapping_add(1));
    }
}
