//! What happened in a space, on a host of two containers. Follows `desktop/desktop/headless/space-events.mjs`.
//!
//! The app says what a person did with `Spaces.happened`. When the link lives in the other
//! container, the events wait in a short queue in memory and each look of the link takes the next
//! few. They are never written to disk: an alert is not worth keeping across a restart.

use bk_base::{Map, Value};

/// The most events that wait for a look. When more come, the oldest go.
pub const QUEUE_LIMIT: usize = 50;
/// The most events one look takes. The rest wait for the next look.
pub const LOOK_LIMIT: usize = 20;

/// A queue of events that keeps the newest `limit`.
pub struct SpaceEventQueue {
    limit: usize,
    events: Vec<Value>,
}

impl Default for SpaceEventQueue {
    fn default() -> Self {
        Self::new(QUEUE_LIMIT)
    }
}

impl SpaceEventQueue {
    /// An empty queue that keeps `limit` events.
    pub fn new(limit: usize) -> Self {
        Self { limit, events: Vec::new() }
    }

    /// Adds an event; past the limit the oldest go.
    pub fn add(&mut self, event: Value) {
        self.events.push(event);
        if self.events.len() > self.limit {
            self.events.drain(..self.events.len() - self.limit);
        }
    }

    /// The oldest `most` events (all without a number), once; the rest stay.
    pub fn take(&mut self, most: Option<usize>) -> Vec<Value> {
        let count = most.unwrap_or(usize::MAX).min(self.events.len());
        self.events.drain(..count).collect()
    }
}

/// Hands the events of one answer to `listener`, in order: at most [`LOOK_LIMIT`] (an older workspace may send
/// more, and the rest are dropped), and only those that are plain objects.
pub fn hand_space_events(events: &Value, mut listener: impl FnMut(&Map)) {
    let Some(events) = events.as_array() else { return };
    for event in events.iter().take(LOOK_LIMIT) {
        if let Value::Object(event) = event {
            listener(event);
        }
    }
}
