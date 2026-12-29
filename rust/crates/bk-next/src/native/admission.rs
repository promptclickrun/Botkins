//! Approval and execution have different lifetimes. A correction withdraws
//! every decision not yet made. A call already dispatched keeps its own Stop
//! token so its actual result is still reconciled.
use super::*;

pub(crate) const CHANGED: &str = "Skipped because the request changed. Follow the latest message.";

pub(crate) struct Pending<'a> {
    session: &'a Session,
    id: &'a str,
    pub(crate) cancel: CancellationToken,
    revision: Option<u64>,
    waiting: bool,
}

impl Session {
    pub(crate) fn pending_action<'a>(&'a self, id: &'a str, stop: &CancellationToken) -> Pending<'a> {
        let mut state = self.lock();
        let mut guard = Pending { session: self, id, cancel: stop.child_token(), revision: None, waiting: false };
        let Some(inbox) = state.native_inbox.as_ref() else { return guard };
        if !inbox.is_empty() || state.closed || state.stop_requested {
            guard.cancel.cancel();
            return guard;
        }
        if let Some(turn) = state.live.turn.as_mut() {
            guard.revision = Some(turn.steers.revision);
            guard.waiting = true;
            turn.steers.approvals.insert(id.into(), guard.cancel.clone());
        } else {
            guard.cancel.cancel();
        }
        guard
    }

    pub(crate) fn has_update(&self) -> bool {
        self.lock().native_inbox.as_ref().is_some_and(|inbox| !inbox.is_empty())
    }
}

impl Pending<'_> {
    /// The linearization point for admission in this process, under exactly
    /// the lock used by native_steer. For a workspace call the destination
    /// checks this revision again, including inside a deferred batch.
    pub(crate) fn dispatch(mut self) -> Result<Option<u64>, String> {
        let mut state = self.session.lock();
        if self.waiting
            && let Some(turn) = state.live.turn.as_mut()
        {
            turn.steers.approvals.remove(self.id);
            self.waiting = false;
        }
        if self.cancel.is_cancelled()
            || state.closed
            || state.stop_requested
            || self.revision.is_some_and(|n| state.live.turn.as_ref().is_none_or(|t| t.steers.revision != n || t.cancel.is_cancelled()))
        {
            return Err(CHANGED.into());
        }
        Ok(self.revision)
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if self.waiting
            && let Some(turn) = self.session.lock().live.turn.as_mut()
        {
            turn.steers.approvals.remove(self.id);
        }
    }
}
