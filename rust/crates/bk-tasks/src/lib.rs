//! The Task Board: tasks, their pipelines, and the dispatcher that starts them.
//!
//! Follows desktop/desktop/tasks.mjs, pipelines.mjs, task-limits.mjs, scoped-chats.mjs and link/task-pipelines.mjs.

pub mod board;
pub(crate) mod calls;
pub mod cx;
pub(crate) mod dispatch;
pub(crate) mod external;
pub(crate) mod feature;
pub mod limits;
pub mod links;
pub(crate) mod migrate;
pub(crate) mod moves;
pub mod pipeline_rules;
pub mod pipelines;
pub(crate) mod prompts;
pub mod release;
pub(crate) mod scoped;
pub(crate) mod ships;
#[cfg(test)]
mod tests;
pub mod text;
pub(crate) mod tool_create;
pub(crate) mod tool_update;
pub(crate) mod tools;
pub(crate) mod updates;
pub mod util;

use std::{
    collections::HashSet,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

use bk_core::{Listening, Workspace};
use bk_state::State;
use parking_lot::Mutex;

pub use crate::{
    feature::{install, install_with},
    migrate::sync_todo_task,
};

use crate::{
    cx::{Cx, Fx},
    links::Links,
};

/// One turn's lock, so what is said to a task's chat goes in one at a time.
#[derive(Default)]
pub struct Flush(pub tokio::sync::Mutex<()>);

/// The Task Board of a workspace.
pub struct Tasks {
    me: Weak<Tasks>,
    ws: Weak<Workspace>,
    /// What the board needs of other areas.
    pub links: Links,
    /// How long a stopped task waits before it is blocked, in milliseconds.
    pub stop_idle_ms: i64,
    /// Tasks whose turn is being started, so a second tick leaves them alone.
    pub(crate) starting: Mutex<HashSet<String>>,
    /// Tasks whose first message is being sent, so a second start leaves them alone.
    pub(crate) launching: Mutex<HashSet<String>>,
    /// Set while the board itself is cancelling external work, so recovery does not answer its own cancel.
    pub(crate) syncing: AtomicBool,
    closed: AtomicBool,
    /// How many times the dispatcher looked at the board.
    pub(crate) ticks: AtomicUsize,
    /// Wakes the dispatcher.
    pub(crate) wake: tokio::sync::Notify,
    /// Set when an agent's access changed: the next round checks what it may still do.
    pub(crate) recheck: AtomicBool,
    /// What the board listens to, until it stops.
    pub(crate) listening: Mutex<Listened>,
}

/// The listeners, the dispatcher and the watch of the Inbox that the board keeps while it runs.
#[derive(Default)]
pub(crate) struct Listened {
    pub events: Vec<Listening>,
    pub dispatcher: Option<tokio::task::JoinHandle<()>>,
    pub inbox: Option<Box<dyn Send + Sync>>,
}

impl Tasks {
    /// The workspace, while it is there.
    pub(crate) fn ws(&self) -> Option<Arc<Workspace>> {
        self.ws.upgrade()
    }

    /// True once the board has been shut down.
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Asks the dispatcher to look at the board again.
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    /// Does `work` on a state somebody else holds (a method of a trait, called with the state held), and does what it left to be
    /// done once the state is let go. Nothing when the workspace is gone.
    pub(crate) fn with_state<R>(&self, st: &mut State, work: impl FnOnce(&mut Cx) -> R) -> Option<R> {
        let ws = self.ws()?;
        let mut fx = Fx::default();
        let result = {
            let mut cx = Cx { ws: &ws, st, fx: &mut fx, me: self };
            work(&mut cx)
        };
        self.later(fx);
        Some(result)
    }

    /// Does what is left to be done after the state is let go, in the runtime, never in the thread that still holds it.
    pub(crate) fn later(&self, fx: Fx) {
        if fx.is_empty() {
            return;
        }
        let (Some(me), Some(ws)) = (self.me.upgrade(), self.ws()) else { return };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(async move { fx.run(&me, &ws) });
            }
            Err(_) => tracing::warn!("The Task Board has no runtime to tell what a task did."),
        }
    }

    /// Holds the state for `work`, lets it go, then does what `work` left to be done.
    /// A long hold is logged at the caller's place: this line alone says nothing about which work was slow.
    #[track_caller]
    pub(crate) fn with<R>(&self, ws: &Arc<Workspace>, work: impl FnOnce(&mut Cx) -> R) -> R {
        let mut fx = Fx::default();
        let result = {
            let mut guard = ws.write();
            let mut cx = Cx { ws, st: &mut guard, fx: &mut fx, me: self };
            work(&mut cx)
        };
        if let Some(me) = self.me.upgrade() {
            fx.run(&me, ws);
        }
        result
    }
}
