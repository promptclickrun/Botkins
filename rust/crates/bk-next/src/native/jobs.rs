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

    pub(crate) fn pending(&self, session: &Session, turn: &str, call: &str) -> bool {
        lock(&self.0)
            .entries
            .get(&(session.id.clone(), call.to_owned()))
            .is_some_and(|job| job.owner == session.owner && job.turn == turn && job.notice.is_some())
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
            let (status, text) = receiver.await.unwrap_or_else(|_| ("error", "The command supervisor stopped unexpectedly.".to_owned()));
            let Some(session) = weak.upgrade() else { return };
            let mut state = session.lock();
            if state.closed {
                return;
            }
            let Some(active) = state.live.turn.as_mut().filter(|t| t.id == turn && !t.ended && !t.cancel.is_cancelled()) else { return };
            active.shells.results.push((call, status, text));
            if let Some(wake) = &active.shells.wake {
                wake.notify_one();
            }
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

impl Session {
    /// A finished reply may only be an interim while a command runs. Wait on
    /// the turn's own signal, never on a timer or the next status poll.
    pub(super) async fn native_background(
        self: &Arc<Self>,
        spec: &bk_proto::session::Spec,
        id: &str,
        access: Option<&str>,
        cancel: &CancellationToken,
        input: &mut Vec<Value>,
        phase: Option<&str>,
    ) -> Outcome<bool> {
        let completed = loop {
            let wake = {
                let mut state = self.lock();
                let Some(turn) = state.live.turn.as_ref().filter(|t| t.id == id && !t.ended && !t.shells.running.is_empty()) else { return Ok(false) };
                if state.native_inbox.as_ref().is_some_and(|q| !q.is_empty()) {
                    return Ok(true);
                }
                let reply = turn.text.last().map_or("", String::as_str);
                if !turn.shells.waiting && !turn.awaits_shell(reply, &state.plan["rows"]) {
                    return Ok(false);
                }
                if !turn.shells.waiting {
                    let ctx = self.ctx(&mut state);
                    state.live.finish_execution_with_phase(&ctx, &mut Vec::new(), phase);
                }
                let Some(turn) = state.live.turn.as_mut().filter(|t| t.shells.waiting) else { return Ok(false) };
                // The receiver was registered once at launch. Recheck the
                // retained results under the same lock before parking. A fast
                // sibling must not buy a model call to wait for the slow one.
                let ready = turn.shells.required.iter().filter(|id| turn.shells.running.contains(*id)).all(|id| turn.shells.results.iter().any(|r| &r.0 == id));
                if ready && !turn.shells.results.is_empty() {
                    let mut done = std::mem::take(&mut turn.shells.results);
                    if !turn.shells.required.is_empty() {
                        done.sort_by_key(|r| turn.shells.required.iter().position(|id| id == &r.0).unwrap_or(usize::MAX));
                    }
                    break done;
                }
                turn.shells.wake.get_or_insert_with(Default::default).clone()
            };
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(Failure::new("The turn stopped.")),
                () = wake.notified() => {}
            }
        };
        for (call, status, text) in completed {
            let args = self.lock().live.calls.get(&call).map(|c| c.input.clone()).ok_or_else(|| Failure::new("The command has no recorded start."))?;
            if access.is_some() {
                self.host()?.workspace.validate_native(&self.id, access, cancel).await?;
            }
            let text = self.native_result(&call, "shell", &args, text).await;
            if self.stopped_or(cancel) {
                return Err(Failure::new("The turn stopped."));
            }
            super::native::recovery::record(self, spec, id, &call, "shell", &args, &text);
            let event = json!({"inboxID":call,"item":{"payload":{"metadata":{"source":"shell","shellID":call,"state":status},"text":text}}});
            self.received("session.inbox.enqueued", &event, false).await;
            self.received("session.inbox.delivered", &event, false).await;
            // A synthetic pair is context, never a new executable instruction.
            let key = format!("{}job_{}", super::HISTORY_CALL_PREFIX, bk_base::uuid());
            let scrubber = self.ctx(&mut self.lock()).scrubber;
            let shown = crate::scrub::scrub_details(&scrubber, &args);
            input.push(json!({"type":"function_call","call_id":key,"name":"shell","arguments":shown.to_string()}));
            input.push(json!({"type":"function_call_output","call_id":key,"output":text}));
        }
        Ok(true)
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
