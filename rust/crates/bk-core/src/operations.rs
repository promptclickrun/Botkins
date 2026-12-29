//! Turn-local execution facts below the deferred and program wrappers. Only
//! fingerprints are kept here. Filtered values stay on the authorized path
//! back to the caller. A one-time effect leaves a reservation on its run
//! to prevent reissue on resume. No operation evidence crosses that boundary.
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fmt::Write,
    sync::Arc,
    time::{Duration, Instant},
};

use crate::Answer;
use bk_base::{Error, Json, JsonMut, Result, Value};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

type Fingerprint = [u8; 32];

pub(crate) fn fingerprint(value: &Value) -> Fingerprint {
    let mut normalized = value.clone();
    normalized.sort_all_objects();
    Sha256::digest(normalized.to_string().as_bytes()).into()
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Pending,
    Complete,
    Partial,
    Transient,
    Denied,
    Cancelled,
    UnknownEffect,
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Read,
    /// An operation that must not be reissued on a lost or duplicate reply.
    Once,
    Other,
}

/// Counts include declined and interrupted attempts. No input, source name,
/// provider call ID or account value should reach a measurement record.
#[derive(Clone, Debug)]
pub struct Record {
    pub index: u64,
    pub parent: Option<u64>,
    pub revision: u64,
    pub kind: Kind,
    pub state: State,
    pub attempts: u8,
    pub started: Instant,
    pub ended: Option<Instant>,
    pub observed: Option<Instant>,
    pub has_cursor: bool,
    pub truncated: bool,
    pub artifact: bool,
    pub covered_sources: usize,
    pub schema: Fingerprint,
    pub arguments: Fingerprint,
    pub authority: Fingerprint,
    pub source_version: Option<Fingerprint>,
    pub operation: Fingerprint,
}

#[derive(Default)]
struct Entries {
    next: u64,
    active: HashMap<u64, Record>,
    // Keep the effect barrier even if its diagnostic detail ages out.
    effects: HashMap<Fingerprint, State>,
    finished: VecDeque<Record>,
}
#[derive(Default)]
pub struct Operations(Mutex<Entries>);

pub struct Pending {
    book: Arc<Operations>,
    index: u64,
    effect: Option<Fingerprint>,
    claim: Option<Claim>,
}

/// A one-way reservation on the owning run, never authority to act or
/// evidence of success. Only this marker survives a restart. It follows
/// the run's ordinary retention and is excluded from user snapshots.
pub const EFFECTS: &str = "issuedEffects";

/// Keep earlier reservations even if an old attempt leaves the history.
pub fn inherit_effects(state: &bk_state::State, run: &mut bk_state::Run, objective: &str) {
    let mut held = bk_base::Map::new();
    for earlier in state.runs().iter().filter(|r| r.chat_id == run.chat_id && r.extra.filled("objectiveId").unwrap_or(&r.id) == objective) {
        if let Some(claims) = earlier.extra.object(EFFECTS) {
            for key in claims.keys() {
                held.insert(key.clone(), Value::Bool(true));
            }
        }
    }
    if !held.is_empty() {
        run.extra.insert(EFFECTS.into(), Value::Object(held));
    }
}

struct Claim {
    ws: std::sync::Weak<crate::Workspace>,
    turn: std::sync::Weak<crate::Turn>,
    key: String,
}

impl Claim {
    fn release(&self) {
        let (Some(ws), Some(turn)) = (self.ws.upgrade(), self.turn.upgrade()) else { return };
        turn.change_run(&mut ws.write(), |run| {
            if let Some(held) = run.extra.get_mut(EFFECTS).and_then(Value::as_object_mut) {
                held.shift_remove(&self.key);
                if held.is_empty() {
                    run.extra.shift_remove(EFFECTS);
                }
            }
        });
    }
}

#[derive(Clone)]
pub struct Definition {
    kind: Kind,
    name: Fingerprint,
    schema: Fingerprint,
}

impl Definition {
    pub fn new(name: &str, schema: &Value, kind: Kind) -> Self {
        Self { kind, name: Sha256::digest(name.as_bytes()).into(), schema: fingerprint(schema) }
    }
}

impl Operations {
    pub fn begin(self: &Arc<Self>, tool: &Definition, revision: u64, parent: Option<u64>, authority: &str, args: &Value) -> Result<Pending> {
        let arguments = fingerprint(args);
        let authority = Sha256::digest(authority.as_bytes()).into();
        // Provider IDs, retries, message revisions and mutable wrapper state
        // do not identify an external effect. Its effective target does.
        let operation = Sha256::new().chain_update(tool.name).chain_update(arguments).finalize().into();
        let mut entries = self.0.lock();
        if tool.kind == Kind::Once {
            if let Some(state) = entries.effects.get(&operation) {
                return Err(Error::coded(
                    "CHECK_EFFECT",
                    match state {
                        State::Complete => "This action already finished. Check its result before doing anything else.",
                        State::Pending => "This action is already in progress. Wait for its result.",
                        _ => "This action may already have taken effect. Check its current state before continuing.",
                    },
                ));
            }
            entries.effects.insert(operation, State::Pending);
        }
        let index = entries.next;
        entries.next += 1;
        entries.active.insert(
            index,
            Record {
                index,
                parent,
                revision,
                kind: tool.kind,
                state: State::Pending,
                attempts: 0,
                started: Instant::now(),
                ended: None,
                observed: None,
                has_cursor: false,
                truncated: false,
                artifact: false,
                covered_sources: 0,
                schema: tool.schema,
                arguments,
                authority,
                operation,
                source_version: None,
            },
        );
        Ok(Pending { book: self.clone(), index, effect: (tool.kind == Kind::Once).then_some(operation), claim: None })
    }

    pub fn unsettled(&self) -> bool {
        let entries = self.0.lock();
        !entries.active.is_empty() || entries.effects.values().any(|s| *s != State::Complete)
    }

    pub fn records(&self) -> Vec<Record> {
        let state = self.0.lock();
        let mut records: Vec<_> = state.finished.iter().chain(state.active.values()).cloned().collect();
        records.sort_unstable_by_key(|r| r.index);
        records
    }
}

fn available_key(run: &bk_state::Run, operation: Fingerprint) -> Result<String> {
    let objective = run.extra.filled("objectiveId").unwrap_or(&run.id);
    let hash = Sha256::new().chain_update(b"botkins-effect-v1\0").chain_update(objective).chain_update(operation).finalize();
    let mut key = String::with_capacity(64);
    for byte in hash {
        write!(key, "{byte:02x}").expect("writing into a string");
    }
    if run.extra.object(EFFECTS).is_some_and(|held| held.contains_key(&key)) {
        return Err(Error::coded("CHECK_EFFECT", "This action may already have happened. Check its current state before continuing."));
    }
    Ok(key)
}

impl Pending {
    /// Avoid asking twice for an effect already issued by an earlier
    /// attempt. This read never grants permission. Reserve checks again
    /// under the write lock before any operation can leave the host.
    pub fn before_approval(&self, ws: &crate::Workspace, turn: &crate::Turn) -> Result<()> {
        if let Some(operation) = self.effect {
            turn.run(&ws.read(), |run| available_key(run, operation)).ok_or_else(|| Error::coded("CHECK_EFFECT", "This turn is no longer active."))??;
        }
        Ok(())
    }

    /// Write the reservation before an irreversible dispatch. An interrupted
    /// store never authorizes the effect. A caller must still check the live
    /// revision, cancellation and policy after this await and before acting.
    pub async fn reserve(&mut self, ws: &Arc<crate::Workspace>, turn: &Arc<crate::Turn>) -> Result<()> {
        let Some(operation) = self.effect else { return Ok(()) };
        let unavailable = || Error::coded("CHECK_EFFECT", "I couldn’t safely record this action, so I didn’t start it.");
        // A dropped or interrupted reservation cannot be reused as a saved one.
        if self.claim.is_some() || turn.cancel.is_cancelled() || ws.is_closing() {
            return Err(unavailable());
        }
        let key = turn
            .change_run(&mut ws.write(), |run| -> Result<String> {
                let key = available_key(run, operation)?;
                let claims = run.extra.object_mut(EFFECTS);
                claims.insert(key.clone(), Value::Bool(true));
                Ok(key)
            })
            .ok_or_else(unavailable)??;
        self.claim = Some(Claim { ws: Arc::downgrade(ws), turn: Arc::downgrade(turn), key });
        // A private ephemeral run has no stored copy to reopen.
        if turn.own_run.is_none() {
            tokio::select! {
                biased;
                () = turn.cancel.cancelled() => return Err(unavailable()),
                saved = ws.store().settled() => if !saved { return Err(unavailable()); },
            }
        }
        if ws.is_closing() || turn.cancel.is_cancelled() {
            return Err(unavailable());
        }
        Ok(())
    }
    pub fn index(&self) -> u64 {
        self.index
    }
    pub fn attempt(&self) {
        if let Some(record) = self.book.0.lock().active.get_mut(&self.index) {
            record.attempts = record.attempts.saturating_add(1);
        }
    }

    pub fn finish(self, answer: &Result<Answer>) {
        self.settle(Some(answer));
    }

    fn settle(&self, result: Option<&Result<Answer>>) {
        let mut entries = self.book.0.lock();
        let Some(mut row) = entries.active.remove(&self.index) else { return };
        row.ended = Some(Instant::now());
        let uncertain = if row.kind == Kind::Read { State::Failed } else { State::UnknownEffect };
        row.state = match result {
            Some(Ok(Answer::Json(value) | Answer::Whole(value))) => {
                row.observed = Some(Instant::now());
                row.has_cursor = has_cursor(value);
                row.truncated = truncated(value);
                row.artifact = value.list("content").iter().any(|p| matches!(p.text("type"), Some("image" | "audio" | "resource" | "file")));
                row.covered_sources = value.at("coverage").list("checked").len();
                row.source_version = value.get("sourceVersion").filter(|v| !v.is_null()).map(fingerprint);
                if failed(value) || row.kind == Kind::Once && value.at("verified") == false {
                    uncertain
                } else if incomplete(value, 0) {
                    State::Partial
                } else {
                    State::Complete
                }
            }
            Some(Ok(Answer::Text(_))) => {
                row.observed = Some(Instant::now());
                State::Complete
            }
            Some(Err(error)) if matches!(error.code(), Some("DENIED")) => State::Denied,
            Some(Err(error)) if row.kind == Kind::Read && retry_after(error).is_some() => State::Transient,
            _ if row.attempts == 0 || result.is_none() && row.kind == Kind::Read => State::Cancelled,
            _ => uncertain,
        };
        if row.kind == Kind::Once {
            if matches!(row.state, State::Denied | State::Cancelled) {
                entries.effects.remove(&row.operation);
            } else {
                entries.effects.insert(row.operation, row.state);
            }
        }
        if entries.finished.len() >= 1000 {
            entries.finished.pop_front();
        }
        let release = matches!(row.state, State::Denied | State::Cancelled);
        entries.finished.push_back(row);
        drop(entries);
        if release && let Some(claim) = &self.claim {
            claim.release();
        }
    }
}

fn has_cursor(value: &Value) -> bool {
    ["cursor", "nextCursor", "nextPageToken", "nextOffset"].iter().any(|key| value.get(*key).is_some_and(|v| !v.is_null() && v != ""))
}

fn truncated(value: &Value) -> bool {
    value.yes("truncated") || value.yes("hasMore") || value.yes("more") || value.at("more").as_u64().is_some_and(|n| n > 0)
}

fn failed(value: &Value) -> bool {
    value.yes("isError")
        || value.at("ok") == false
        || value.at("success") == false
        || matches!(value.text("status"), Some("failed" | "unconfirmed" | "unknown" | "denied" | "cancelled" | "canceled"))
}

// An affirmative flag never overrides a missing, duplicated or different
// source. A connector still has to validate its own scope, dates and effects.
fn missing(coverage: &Value) -> bool {
    if coverage.at("complete") == false || !coverage.list("unavailable").is_empty() {
        return true;
    }
    if !coverage.has("expected") {
        return false;
    }
    let (Some(expected), Some(checked)) = (coverage.at("expected").as_array(), coverage.at("checked").as_array()) else { return true };
    if expected.is_empty() || expected.len() != checked.len() {
        return true;
    }
    let mut need: HashSet<_> = expected.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).collect();
    need.len() != expected.len() || checked.iter().any(|source| source.as_str().is_none_or(|s| !need.remove(s)))
}

// Walk only structured result envelopes. Never read a model's claims, or
// interpret arbitrary document text as proof of completion.
fn incomplete(value: &Value, depth: u8) -> bool {
    if depth >= 8
        || has_cursor(value)
        || truncated(value)
        || value.yes("partial")
        || value.at("complete") == false
        || value.text("status") == Some("partial")
        || missing(value.at("coverage"))
    {
        return true;
    }
    let unfinished = |child: &Value| failed(child) || incomplete(child, depth + 1);
    value.get("structuredContent").is_some_and(unfinished)
        || value.list("results").iter().any(|entry| entry.at("ok") == false || entry.at("ok") == true && entry.get("result").is_none_or(unfinished))
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.settle(None);
    }
}

/// Only an adapter sure that the failed operation is safe to repeat may
/// issue this code. Never infer retryability from error prose or model output.
pub fn transient_read(message: impl Into<String>, after: Duration) -> Error {
    Error::coded(format!("TRANSIENT_READ_MS_{}", after.as_millis()), message)
}

pub fn retry_after(error: &Error) -> Option<Duration> {
    let delay = error.code()?.strip_prefix("TRANSIENT_READ_MS_")?.parse::<u64>().ok()?;
    Some(Duration::from_millis(delay))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    #[test]
    fn a_dropped_write_stays_uncertain_and_a_new_provider_id_or_key_order_cannot_repeat_it() {
        let book = Arc::new(Operations::default());
        let tool = Definition::new("send", &json!({}), Kind::Once);
        let first = book.begin(&tool, 0, None, "room", &json!({"to":"a","fields":{"n":3,"id":1}})).unwrap();
        first.attempt();
        let try_again = || book.begin(&tool, 1, None, "room", &json!({"fields":{"id":1,"n":3},"to":"a"}));
        assert!(try_again().is_err());
        drop(first);
        assert!(try_again().is_err());
        assert_eq!(book.records()[0].state, State::UnknownEffect);
        let next = book.begin(&tool, 1, None, "room", &json!({"to":"b"})).unwrap();
        next.attempt();
        next.finish(&Err(Error::coded("DENIED", "Declined.")));
        assert!(book.begin(&tool, 2, None, "room", &json!({"to":"b"})).is_ok());
    }
    #[test]
    fn partial_results_and_unfinished_children_are_not_complete() {
        let book = Arc::new(Operations::default());
        let tool = Definition::new("lookup", &json!({}), Kind::Read);
        let parent = book.begin(&tool, 0, None, "room", &json!({})).unwrap();
        for value in [
            json!({"results":[{"ok":true},{"ok":false}]}),
            json!({"more":1}),
            json!({"nextOffset":2}),
            json!({"coverage":{"complete":false}}),
            json!({"truncated":true}),
            json!({"cursor":"page"}),
        ] {
            let child = book.begin(&tool, 0, Some(parent.index()), "room", &json!({})).unwrap();
            child.attempt();
            child.finish(&Ok(Answer::Json(value)));
        }
        let rows = book.records();
        assert_eq!(rows[0].state, State::Pending);
        assert!(rows[1..].iter().all(|row| row.parent == Some(parent.index()) && row.state == State::Partial));
        drop(parent);
        assert_eq!(book.records()[0].state, State::Cancelled);
    }

    #[test]
    fn an_outer_success_cannot_hide_an_incomplete_source_or_failed_inner_operation() {
        let book = Arc::new(Operations::default());
        let tool = Definition::new("lookup", &json!({}), Kind::Read);
        for value in [
            json!({"nextCursor":"second"}),
            json!({"hasMore":true}),
            json!({"more":4,"complete":true}),
            json!({"coverage":{"complete":true,"expected":["work","personal"],"checked":["personal"]}}),
            json!({"coverage":{"complete":true,"expected":["home","personal"],"checked":["home","home"]}}),
            json!({"coverage":{"complete":true,"unavailable":["personal"]}}),
            json!({"results":[{"ok":true,"result":{"hasMore":true}}]}),
            json!({"results":[{"ok":true,"result":{"isError":true}}]}),
            json!({"structuredContent":{"coverage":{"complete":false}}}),
            json!({"structuredContent":{"results":[{"ok":true,"result":{"nextPageToken":"later"}}]}}),
        ] {
            let call = book.begin(&tool, 1, None, "room", &json!({})).unwrap();
            call.attempt();
            call.finish(&Ok(Answer::Whole(value.clone())));
            assert_eq!(book.records().last().unwrap().state, State::Partial, "{value}");
        }
        let full = json!({"coverage":{"expected":["desk","home"],"checked":["home","desk"],"complete":true},"nextCursor":null});
        let call = book.begin(&tool, 1, None, "room", &json!({})).unwrap();
        call.attempt();
        call.finish(&Ok(Answer::Json(full)));
        assert_eq!(book.records().last().unwrap().state, State::Complete);
    }

    #[test]
    fn a_negative_effect_result_remains_unsettled_even_when_the_wrapper_returned_ok() {
        let tool = Definition::new("publish", &json!({}), Kind::Once);
        for value in [json!({"ok":false}), json!({"status":"unconfirmed"}), json!({"verified":false}), json!({"success":false})] {
            let book = Arc::new(Operations::default());
            let start = || book.begin(&tool, 0, None, "a", &json!({"build":1}));
            let record = start().unwrap();
            record.attempt();
            record.finish(&Ok(Answer::Json(value.clone())));
            assert_eq!(book.records()[0].state, State::UnknownEffect, "{value}");
            assert!(book.unsettled() && start().is_err());
        }
    }
}
