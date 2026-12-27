//! A successful background call outlives its turn. The workspace polls the same
//! session/call pair that it recorded for job.left_running. Only the originating
//! turn can receive the final output. Later turns see status, never old output.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde_json::{Value, json};
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

use super::Session;
use crate::{
    failure::{Failure, Outcome},
    host::lock,
};

type Key = (String, String);
type Notice = (&'static str, String);

struct Job {
    owner: u64,
    turn: String,
    cancel: CancellationToken,
    done: watch::Receiver<Option<Value>>,
    notice: Option<oneshot::Receiver<Notice>>,
}

#[derive(Default)]
struct Registry {
    closed: bool,
    entries: HashMap<Key, Job>,
}

#[derive(Default)]
pub(crate) struct Jobs(Mutex<Registry>);

pub(crate) struct Ticket {
    pub cancel: CancellationToken,
    done: watch::Sender<Option<Value>>,
    notice: oneshot::Sender<Notice>,
}

impl Ticket {
    pub fn finish(self, result: &bk_compute::Outcome, output: String) {
        let mut report = json!({"at":bk_base::now_ms()});
        let state = if let Some(signal) = &result.signal {
            report["signal"] = json!(signal);
            if self.cancel.is_cancelled() { "cancelled" } else { "error" }
        } else if let Some(exit) = result.code.filter(|_| !result.failed) {
            report["exit"] = json!(exit);
            if exit == 0 { "completed" } else { "error" }
        } else if self.cancel.is_cancelled() {
            report["signal"] = json!("cancellation");
            "cancelled"
        } else {
            report["signal"] = json!("supervisor failure");
            "error"
        };
        self.done.send_replace(Some(report));
        let _ = self.notice.send((state, output));
    }
}

// An RPC can be dropped before Session::send reaches its normal cleanup.
// Only a successfully completed turn may leave its jobs behind.
pub(super) struct TurnJobs<'a> {
    jobs: &'a Jobs,
    owner: u64,
    turn: &'a str,
    armed: bool,
}

impl TurnJobs<'_> {
    pub async fn finish(mut self, keep: bool) {
        if !keep {
            self.jobs.cancel_turn(self.owner, self.turn).await;
        }
        self.armed = false;
    }
}

impl Drop for TurnJobs<'_> {
    fn drop(&mut self) {
        if self.armed {
            for job in lock(&self.jobs.0).entries.values().filter(|j| j.owner == self.owner && j.turn == self.turn) {
                job.cancel.cancel();
            }
        }
    }
}

impl Jobs {
    pub(super) fn guard<'a>(&'a self, owner: u64, turn: &'a str) -> TurnJobs<'a> {
        TurnJobs { jobs: self, owner, turn, armed: true }
    }

    pub fn reserve(&self, session: &str, owner: u64, turn: &str, call: &str) -> Outcome<Ticket> {
        let mut jobs = lock(&self.0);
        let key = (session.to_owned(), call.to_owned());
        if jobs.closed || jobs.entries.contains_key(&key) {
            return Err(Failure::new("This command cannot start in the background."));
        }
        // A lost workspace can leave receipts uncollected. Running commands
        // always stay addressable, even when no session is presently open.
        if jobs.entries.len() >= 512 {
            jobs.entries.retain(|_, job| job.done.borrow().is_none() && job.done.has_changed().is_ok());
        }
        let (done, result) = watch::channel(None);
        let (notice, receiver) = oneshot::channel();
        let cancel = CancellationToken::new();
        jobs.entries.insert(key, Job { owner, turn: turn.to_owned(), cancel: cancel.clone(), done: result, notice: Some(receiver) });
        Ok(Ticket { cancel, done, notice })
    }

    // Subscribe only after the normal tool success event. The command can be
    // very short, including one that exited before its start was acknowledged.
    pub fn announced(&self, session: &Arc<Session>, call: String) {
        let (turn, receiver) = {
            let mut jobs = lock(&self.0);
            let Some(job) = jobs.entries.get_mut(&(session.id.clone(), call.clone())).filter(|j| j.owner == session.owner) else { return };
            let Some(receiver) = job.notice.take() else { return };
            (job.turn.clone(), receiver)
        };
        let weak = Arc::downgrade(session);
        tokio::spawn(async move {
            let Ok((status, text)) = receiver.await else { return };
            let Some(session) = weak.upgrade() else { return };
            let mut state = session.lock();
            if state.closed || state.live.turn.as_ref().is_none_or(|t| t.id != turn || t.ended) {
                return;
            }
            let ctx = session.ctx(&mut state);
            let event = json!({"inboxID":call, "item":{"payload":{"metadata":{"source":"shell","shellID":call,"state":status},"text":text}}});
            // hear scrubs the result and emits job.ended before resuming the
            // shell bookkeeping. Never inject a command's output as user input.
            let mut after = Vec::new();
            state.live.hear(&ctx, "session.inbox.enqueued", &event, false, &mut after);
            state.live.hear(&ctx, "session.inbox.delivered", &event, false, &mut after);
        });
    }

    pub fn statuses(&self, asked: &[Value]) -> Value {
        let mut jobs = lock(&self.0);
        let results = asked
            .iter()
            .map(|ask| {
                let Some((session, call)) = ask["sessionId"].as_str().zip(ask["id"].as_str()) else { return Value::Null };
                let key = (session.to_owned(), call.to_owned());
                let Some(job) = jobs.entries.get(&key) else { return Value::Null };
                let closed = job.done.has_changed().is_err();
                let result = job.done.borrow().clone();
                if result.is_none() && !closed {
                    return json!({"running":true});
                }
                if job.notice.is_none() {
                    jobs.entries.remove(&key);
                }
                result.unwrap_or_else(|| json!({"signal":"supervisor failure"}))
            })
            .collect();
        Value::Array(results)
    }

    pub async fn stop(&self, session: &str, call: &str) -> bool {
        self.cancel(false, |(chat, id), _| chat == session && id == call).await
    }

    pub async fn cancel_turn(&self, owner: u64, turn: &str) {
        self.cancel(false, |_, job| job.owner == owner && job.turn == turn).await;
    }

    pub async fn cancel_session(&self, session: &str) {
        self.cancel(false, |(id, _), _| id == session).await;
    }

    pub async fn shutdown(&self) {
        self.cancel(true, |_, _| true).await;
    }

    async fn cancel(&self, close: bool, matches: impl Fn(&Key, &Job) -> bool) -> bool {
        let wait = {
            let mut jobs = lock(&self.0);
            jobs.closed |= close;
            jobs.entries
                .iter()
                .filter(|(k, j)| matches(k, j) && j.done.borrow().is_none())
                .map(|(_, job)| {
                    job.cancel.cancel();
                    job.done.clone()
                })
                .collect::<Vec<_>>()
        };
        let stopped = !wait.is_empty();
        // supervise returns after it has drained its pipes and settled the lease.
        for mut done in wait {
            let _ = done.wait_for(Option::is_some).await;
        }
        stopped
    }
}

impl Drop for Jobs {
    fn drop(&mut self) {
        for job in lock(&self.0).entries.values() {
            job.cancel.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn until_cancelled(ticket: Ticket) {
        ticket.cancel.cancelled().await;
        ticket.finish(&bk_compute::Outcome::default(), "private output".into());
    }

    #[tokio::test]
    async fn cancellation_is_scoped_and_shutdown_waits_for_every_lease() {
        let jobs = Jobs::default();
        let old = jobs.reserve("chat", 1, "one", "old").unwrap();
        let current = jobs.reserve("chat", 1, "two", "current").unwrap();
        let reopened = jobs.reserve("chat", 2, "two", "reopened").unwrap();
        let elsewhere = jobs.reserve("other", 3, "three", "current").unwrap();
        assert!(jobs.reserve("chat", 4, "four", "old").is_err());
        assert!(!jobs.stop("other", "old").await);
        let ask = [
            json!({"sessionId":"chat","id":"old"}),
            json!({"sessionId":"chat","id":"current"}),
            json!({"sessionId":"chat","id":"reopened"}),
            json!({"sessionId":"other","id":"current"}),
            json!({"sessionId":"other","id":"unknown"}),
        ];
        let ((), ()) = tokio::join!(jobs.cancel_turn(1, "two"), until_cancelled(current));
        let shown = jobs.statuses(&ask);
        assert!(shown[1]["signal"].is_string() && shown[1]["at"].is_number());
        assert!(shown[4].is_null());
        for i in [0, 2, 3] {
            assert_eq!(shown[i], json!({"running":true}));
        }
        assert!(!shown.to_string().contains("private output"));
        let ((), (), ()) = tokio::join!(jobs.cancel_session("chat"), until_cancelled(old), until_cancelled(reopened));
        assert_eq!(jobs.statuses(&ask)[3]["running"], true);
        let ((), ()) = tokio::join!(jobs.shutdown(), until_cancelled(elsewhere));
        assert!(jobs.reserve("new", 5, "five", "later").is_err());
        assert!(jobs.statuses(&ask).as_array().unwrap().iter().all(|report| report["running"] != true));
    }

    #[tokio::test]
    async fn a_dropped_send_cancels_only_its_commands_and_preserves_the_actual_signal() {
        let jobs = Jobs::default();
        let first = jobs.guard(1, "one");
        let old = jobs.reserve("chat", 1, "one", "old").unwrap();
        first.finish(true).await;
        let second = jobs.guard(1, "two");
        let current = jobs.reserve("chat", 1, "two", "current").unwrap();
        drop(second);
        assert!(!old.cancel.is_cancelled());
        assert!(current.cancel.is_cancelled());
        current.finish(&bk_compute::Outcome { signal: Some("SIGKILL".into()), ..Default::default() }, String::new());
        assert_eq!(jobs.statuses(&[json!({"sessionId":"chat","id":"current"})])[0]["signal"], "SIGKILL");
    }

    #[tokio::test]
    async fn exit_before_announcement_is_retained_but_never_publishes_output_to_status() {
        let jobs = Jobs::default();
        let ticket = jobs.reserve("chat", 1, "turn", "call").unwrap();
        let ask = [json!({"sessionId":"chat","id":"call"})];
        ticket.finish(&bk_compute::Outcome { code: Some(23), ..Default::default() }, "test text".into());
        let completion = jobs.statuses(&ask);
        assert_eq!(completion[0]["exit"], 23);
        assert!(!completion.to_string().contains("test text"));
        let notice = lock(&jobs.0).entries.get_mut(&("chat".into(), "call".into())).unwrap().notice.take().unwrap();
        assert_eq!(notice.await.unwrap(), ("error", "test text".into()));
        assert_eq!(jobs.statuses(&ask), completion);
        assert_eq!(jobs.statuses(&ask), json!([null]));
    }
}
