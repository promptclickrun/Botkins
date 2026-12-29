//! Local-only measurements for the evaluation harness. The worker-inclusive
//! usage ledger remains the source of spend. Attempt rows explain that total,
//! and are never added to it. Tool IDs are used in memory and renumbered here.
use std::{collections::HashMap, sync::Arc, time::Instant};

use bk_base::{Json, Value, json};
use bk_core::{OutcomeDiagnostics, Turn, Workspace};
use bk_proto::outcome::Measurements;
use parking_lot::Mutex;

const DETAIL: usize = 1_000;

struct Trace {
    epoch: Instant,
    inner: Mutex<Timeline>,
}

#[derive(Default)]
struct Timeline {
    calls: HashMap<(usize, String), usize>,
    helpers: HashMap<String, usize>,
    spans: Vec<Value>,
    // In-memory speaker names and message positions are used only to
    // assign ordinals. Never include them in a saved span.
    speakers: HashMap<String, usize>,
    next_message: usize,
    segments: Vec<Value>,
    busy_since: Option<u64>,
    busy_us: u64,
    tools: usize,
    sends: Vec<Value>,
    attempts: Measurements,
    committed: Option<u64>,
    proposal: Option<(u64, u64, usize)>,
    reopened: usize,
    revision: u64,
    phases: Vec<Value>,
    // The ephemeral name is used for matching only. The saved row carries
    // just a categorical outcome, never the tool name, query or arguments.
    hint: Option<(String, Option<usize>, Option<bool>)>,
}

impl Timeline {
    fn segments(&mut self, chat: &bk_state::Chat, turn: &Turn, live: &bk_talk::Live) {
        if self.segments.len() == DETAIL {
            return;
        }
        let from = live.from().max(self.next_message);
        self.next_message = chat.messages.len();
        for (offset, message) in chat.messages.since(from).enumerate() {
            if message.role != "assistant"
                || message.bot_id != live.speaker
                || message.run_id.as_deref() != Some(&turn.run_id)
                || message.extra.truthy("voiceId")
                || message.extra.truthy("answer")
            {
                continue;
            }
            let delivered = message.interim != Some(true) && !message.extra.truthy("interim");
            let (boundary, purpose, reason) = live.classification(from + offset, delivered);
            let next = self.speakers.len();
            let speaker = *self.speakers.entry(message.bot_id.as_ref().unwrap_or(&turn.bot_id).clone()).or_insert(next);
            let segment = self.segments.len();
            self.segments.push(json!({"segment":segment,"speaker":speaker,"revision":self.revision,
                "purpose":purpose,"boundary":boundary,"reason":reason,"final":delivered}));
            if self.segments.len() == DETAIL {
                break;
            }
        }
    }

    fn tool(&mut self, worker: usize, start: bool, at: u64, data: &Value) {
        let Some(id) = data.filled("toolCallId") else { return };
        let key = (worker, id.to_owned());
        if start {
            if self.calls.contains_key(&key) {
                return;
            }
            self.busy_since.get_or_insert(at);
            let parent = data.filled("parentToolCallId").and_then(|id| self.calls.get(&(worker, id.to_owned()))).copied();
            let index = self.tools;
            self.tools += 1;
            if worker == 0
                && let Some((name, matched, _)) = &mut self.hint
                && matched.is_none()
                && data.text("toolName") == Some(name.as_str())
            {
                *matched = Some(index);
            }
            self.calls.insert(key, index);
            if self.spans.len() < DETAIL {
                self.spans.push(json!({"index":index,"worker":worker,"parent":parent,"revision":self.revision,"startUs":at}));
            }
        } else if let Some(index) = self.calls.remove(&key) {
            if let Some((_, Some(matched), finished)) = &mut self.hint
                && *matched == index
            {
                *finished = data.at("success").as_bool();
            }
            if let Some(span) = self.spans.get_mut(index) {
                span["endUs"] = at.into();
                span["success"] = data.at("success").as_bool().into();
            }
            if self.calls.is_empty()
                && let Some(start) = self.busy_since.take()
            {
                self.busy_us += at.saturating_sub(start);
            }
        }
    }

    fn hint_outcome(&self) -> Option<&'static str> {
        let (_, used, success) = self.hint.as_ref()?;
        Some(match (used, success) {
            (None, _) => "ignored",
            (_, None) => "pending",
            (_, Some(false)) => "failed",
            (_, Some(true)) => "used",
        })
    }

    fn send(&mut self, worker: usize, at: u64, data: &Value) {
        // Deserialize into a closed vocabulary. A hook, a gateway or a future
        // harness version cannot smuggle text into saved timing rows.
        let Ok(mut block) = serde_json::from_value::<Measurements>(data.clone()) else { return };
        let length = block.rows.len().min(DETAIL.saturating_sub(self.attempts.rows.len()));
        let first = self.attempts.rows.len();
        self.attempts.rows.extend(block.rows.drain(..length));
        if self.sends.len() < DETAIL {
            self.sends.push(json!({"worker":worker,"endUs":at,"first":first,"rows":length,"count":block.attempts,
                "setup":block.setup,"checkedAfter":block.checked_after}));
        }
        self.attempts.merge_totals(&block);
    }

    fn revise(&mut self, revision: u64) {
        if revision <= self.revision {
            return;
        }
        self.revision = revision;
        self.committed = None;
        self.reopened += usize::from(self.proposal.take().is_some());
    }

    /// Requests and prices after the step that provided all the evidence.
    /// Count interrupted transports too. Never align worker clocks, guess
    /// unknown prices, or extrapolate across truncated detail.
    fn tail(&self, at: u64, now: u64) -> Option<Value> {
        if !self.helpers.is_empty() || self.attempts.rows.len() as u64 != self.attempts.attempts {
            return None;
        }
        let mut found = self.sends.iter().filter(|row| row["checkedAfter"].is_u64());
        let send = found.next()?;
        if found.next().is_some() || send["worker"] != 0 {
            return None;
        }
        let cut = send["checkedAfter"].as_u64()?;
        if cut == 0 || cut > send["count"].as_u64()? {
            return None;
        }
        let index = usize::try_from(send["first"].as_u64()?.checked_add(cut)?).ok()?;
        let tail = self.attempts.rows.get(index..)?;
        let price: Option<f64> = tail.iter().map(|row| row.equivalent_usd).sum();
        Some(json!({"hostUs":now.saturating_sub(at),"attempts":tail.len(),
            "accepted":tail.iter().filter(|a|a.accepted).count(),"equivalentUsd":price}))
    }
}

pub(crate) fn allowed(ws: &Workspace) -> bool {
    ws.get::<OutcomeDiagnostics>().is_some_and(|choice| (choice.0)())
}

pub(crate) fn start(ws: &Workspace, turn: &Turn, revision: u64) {
    if allowed(ws) {
        turn.parts.put(Arc::new(Trace { epoch: Instant::now(), inner: Mutex::new(Timeline { revision, ..Timeline::default() }) }));
    }
}

pub(crate) fn attach_helper(ws: &Workspace, turn: &Turn) {
    if turn.child_id.is_some()
        && let Some(parent) = ws.active.get(&turn.chat_id)
        && parent.run_id == turn.run_id
        && let Some(shared) = parent.parts.get::<Trace>()
    {
        turn.parts.put(shared);
    }
}

pub(crate) fn observe(turn: &Turn, kind: &str, data: &Value) {
    if !matches!(kind, "tool.execution_start" | "tool.execution_complete" | "turn.timing") {
        return;
    }
    let Some(trace) = turn.parts.get::<Trace>() else { return };
    let mut timeline = trace.inner.lock();
    let at = trace.epoch.elapsed().as_micros() as u64;
    let worker = turn.child_id.as_ref().map_or(0, |key| {
        let next = timeline.helpers.len() + 1;
        *timeline.helpers.entry(key.clone()).or_insert(next)
    });
    if kind == "turn.timing" {
        if timeline.phases.len() < DETAIL
            && let (Some(us), Some(configured)) = (data["discovery"]["us"].as_u64(), data["discovery"]["configured"].as_u64())
        {
            timeline
                .phases
                .push(json!({"phase":"discovery","atUs":at,"elapsedUs":us,"servers":configured,"hits":data["discovery"]["hits"].as_u64(),"worker":worker}));
        }
        if let Some(block) = data.get("attempts") {
            timeline.send(worker, at, block);
        }
    } else {
        timeline.tool(worker, kind == "tool.execution_start", at, data);
    }
}

pub(crate) fn hinted(turn: &Turn, hint: &Value) {
    if let Some(trace) = turn.parts.get::<Trace>()
        && let Some(name) = hint.filled("name")
    {
        trace.inner.lock().hint = Some((name.to_owned(), None, None));
    }
}

pub(crate) fn revised(turn: &Turn, revision: u64) {
    if let Some(trace) = turn.parts.get::<Trace>() {
        trace.inner.lock().revise(revision);
    }
}

pub(crate) fn mark(turn: &Turn, phase: &'static str) {
    if let Some(trace) = turn.parts.get::<Trace>() {
        let mut timeline = trace.inner.lock();
        if timeline.phases.len() < DETAIL {
            timeline.phases.push(json!({"phase":phase,"atUs":trace.epoch.elapsed().as_micros() as u64}));
        }
    }
}

pub(crate) fn proposed(turn: &Turn, generations: u64) {
    if let Some(trace) = turn.parts.get::<Trace>() {
        let mut timeline = trace.inner.lock();
        let tools = timeline.tools;
        timeline.proposal.get_or_insert((trace.epoch.elapsed().as_micros() as u64, generations, tools));
    }
}

pub(crate) fn commit(turn: &Turn, chat: &bk_state::Chat) {
    if let Some(trace) = turn.parts.get::<Trace>() {
        let held = turn.state();
        let mut timeline = trace.inner.lock();
        timeline.committed = Some(trace.epoch.elapsed().as_micros() as u64);
        timeline.segments(chat, turn, &held.live);
    }
}

// Resolving a deferred tool or finishing a program may create several
// outcomes inside one visible call. Record their actual parentage separately
// from the existing display spans. Never persist hashes, arguments, targets
// or the identity of a source, even when the connector supplied them.
fn resolved(book: &bk_core::operations::Operations, epoch: Instant) -> Vec<Value> {
    let elapsed = |at: Instant| at.saturating_duration_since(epoch).as_micros() as u64;
    book.records()
        .into_iter()
        .take(DETAIL)
        .map(|r| {
            json!({
                "index":r.index,"parent":r.parent,"revision":r.revision,"kind":r.kind,"state":r.state,
                "attempts":r.attempts,"startUs":elapsed(r.started),"endUs":r.ended.map(elapsed),
                "hasCursor":r.has_cursor,"truncated":r.truncated,"artifact":r.artifact,"sources":r.covered_sources,
                "versioned":r.source_version.is_some()
            })
        })
        .collect()
}

pub(crate) fn finish(ws: &Workspace, turn: &Arc<Turn>) -> Option<Value> {
    let trace = turn.parts.get::<Trace>()?;
    if !allowed(ws) {
        return None;
    }
    // Grant checks can consult live state. Do them outside both locks.
    let task = turn.parts.get::<bk_core::objective::Objective>();
    let resolved = resolved(&turn.instructions().operations, trace.epoch);
    let fresh = task.as_ref().is_some_and(|t| t.evidence_current())
        && !turn.cancel.is_cancelled()
        && !turn.instructions().operations.unsettled()
        && ws.asks.of_turn(turn).is_empty();
    let state = ws.read();
    let run = state.run(&turn.run_id)?;
    let objective = run.extra.filled("objectiveId").filter(|id| bk_base::is_uuid(id)).unwrap_or(&run.id);
    let sufficient = fresh && !ws.children().has_pending(&state, &turn.chat_id, &turn.run_id) && bk_core::queued(&state, &turn.chat_id).is_empty();
    let at = trace.epoch.elapsed().as_micros() as u64;
    // A stopped, failed or intentionally silent turn can have progress
    // without a committed answer. Record only saved segments in that case.
    let held = turn.state();
    let mut timeline = trace.inner.lock();
    if let Some(chat) = state.chat(&turn.chat_id) {
        timeline.segments(chat, turn, &held.live);
    }
    drop(held);
    let verified = timeline.proposal.filter(|_| sufficient && timeline.revision == 0 && timeline.calls.is_empty()).map(|(at, _, _)| at);
    let busy = timeline.busy_us + timeline.busy_since.map_or(0, |start| at.saturating_sub(start));
    Some(json!({
        "version":1,"objective":objective,"revision":timeline.revision,"hostEndUs":at,
        "hostCommitUs":timeline.committed,"clientRenderUs":null,"verifiedUs":verified,
        "reopened":timeline.reopened+usize::from(timeline.proposal.is_some() && verified.is_none()),
        "afterEvidence":verified.and_then(|when|timeline.tail(when,at)),
        "proposal":timeline.proposal.map(|(at,generations,tools)|json!({"atUs":at,
            "laterGenerations":timeline.attempts.accepted.saturating_sub(generations),
            "laterTools":timeline.tools.saturating_sub(tools),
            "delivered":verified.is_some() && timeline.committed.is_some() && state.chat(&turn.chat_id).and_then(|chat|chat.messages.last()).is_some_and(|row|row.role=="assistant"
                && row.run_id.as_deref()==Some(&turn.run_id) && task.as_ref().is_some_and(|task|task.delivered(timeline.revision,row.words())))
        })),
        "hint":timeline.hint_outcome(),"phases":timeline.phases,"helpers":timeline.helpers.len(),"sends":timeline.sends,
        "tools":timeline.tools,"busyUs":busy,"unfinished":timeline.calls.len(),
        "operations":timeline.spans,"resolved":resolved,"transport":timeline.attempts,
        "segments":timeline.segments,
        "ledgerRequests":run.usage.as_ref().and_then(|usage|usage.whole("requestCount")),
        "ledgerEquivalentUsd":bk_models::usage::run_api_cost(run),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_receipts_have_parentage_elapsed_time_and_coverage_but_no_content_or_fingerprints() {
        use bk_core::{
            Answer,
            operations::{Definition, Kind, Operations},
        };
        let epoch = Instant::now();
        let book = Arc::new(Operations::default());
        let tool = Definition::new("sensitive-tool", &json!({"sensitive-field":true}), Kind::Read);
        let run = |parent| book.begin(&tool, 4, parent, "sensitive principal", &json!({"target":"sensitive record"})).unwrap();
        let outer = run(None);
        let inner = run(Some(outer.index()));
        inner.attempt();
        inner.attempt();
        inner.finish(&Ok(Answer::Json(json!({"cursor":"secret","sourceVersion":"sensitive","coverage":{"checked":["home","work"]}}))));
        let events = resolved(&book, epoch);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["state"], "pending");
        assert!(events[0]["endUs"].is_null());
        assert_eq!(events[1]["parent"], events[0]["index"]);
        assert_eq!(events[1]["state"], "partial");
        assert_eq!(events[1]["sources"], 2);
        assert_eq!(events[1]["attempts"], 2);
        assert_eq!(events[1]["versioned"], true);
        assert!(events[1]["endUs"].as_u64().unwrap() >= events[1]["startUs"].as_u64().unwrap());
        for row in events {
            assert!(
                row.as_object()
                    .unwrap()
                    .values()
                    .all(|v| v.is_number() || v.is_boolean() || v.is_null() || matches!(v.as_str(), Some("read" | "partial" | "pending")))
            );
        }
    }

    #[test]
    fn a_correction_reopens_the_previous_check_and_drops_its_commit() {
        let mut t = Timeline { proposal: Some((23, 2, 1)), committed: Some(27), ..Default::default() };
        t.revise(0);
        assert!(t.proposal.is_some());
        t.revise(1);
        t.revise(2);
        t.revise(1);
        assert_eq!(t.revision, 2);
        assert!(t.proposal.is_none() && t.committed.is_none());
        assert_eq!(t.reopened, 1);
    }

    #[test]
    fn after_evidence_is_an_attempt_boundary_even_when_a_transport_fails() {
        let row = |accepted, cost: Option<f64>| {
            json!({"revision":0,"purpose":"synthesis","startUs":10,"endUs":20,
            "status":200,"accepted":accepted,"priority":false,"tokens":null,"equivalentUsd":cost,"priceVersion":1})
        };
        for fee in [None, Some(0.5)] {
            let mut block = Measurements { checked_after: Some(2), ..Default::default() };
            for entry in [row(false, None), row(true, Some(0.25)), row(false, fee), row(true, Some(0.5))] {
                block.record(serde_json::from_value(entry).unwrap());
            }
            let mut timeline = Timeline::default();
            timeline.send(0, 100, &json!(block));
            let tail = timeline.tail(55, 110).unwrap();
            assert_eq!(tail["hostUs"], 55);
            assert_eq!(tail["attempts"], 2);
            assert_eq!(tail["accepted"], 1);
            assert_eq!(tail["equivalentUsd"], json!(fee.map(|v| v + 0.5)));
            timeline.helpers.insert("private".into(), 1);
            assert!(timeline.tail(55, 110).is_none());
            timeline.helpers.clear();
            timeline.attempts.rows.pop();
            assert!(timeline.tail(55, 110).is_none());
        }
    }

    #[test]
    fn a_hint_counts_only_the_first_matching_use_by_its_owner() {
        let mut timeline = Timeline { hint: Some(("sensitive".into(), None, None)), ..Timeline::default() };
        let call = json!({"toolName":"sensitive","toolCallId":"private","success":false});
        timeline.tool(1, true, 4, &call);
        assert_eq!(timeline.hint_outcome(), Some("ignored"));
        timeline.tool(0, true, 9, &call);
        assert_eq!(timeline.hint_outcome(), Some("pending"));
        timeline.tool(0, false, 11, &call);
        assert_eq!(timeline.hint_outcome(), Some("failed"));
        assert!(!json!(timeline.spans).to_string().contains("sensitive"));
    }

    #[test]
    fn overlapping_workers_and_nested_calls_charge_elapsed_time_once_and_drop_text() {
        let mut t = Timeline::default();
        let task = |id, parent| json!({"toolCallId":id,"parentToolCallId":parent,"arguments":{"secret":"private"}});
        let outer = task("sensitive", "");
        let inner = task("inside", "sensitive");
        t.tool(0, true, 10, &outer);
        t.tool(0, true, 14, &inner);
        t.tool(1, true, 15, &outer);
        t.tool(0, false, 18, &inner);
        t.tool(2, true, 25, &outer);
        t.tool(0, false, 30, &outer);
        t.tool(1, false, 40, &outer);
        t.tool(2, false, 50, &outer);
        t.tool(2, false, 60, &outer);
        assert_eq!(t.busy_us, 40);
        assert_eq!(t.tools, 4);
        assert_eq!(t.spans[1]["parent"], 0);
        assert!(!json!(t.spans).to_string().contains("sensitive"));
        let mut block = json!(Measurements::default());
        block["prompt"] = "private".into();
        t.send(0, 80, &block);
        assert_eq!(t.sends.len(), 1);
        assert!(!json!([t.spans, t.sends, t.attempts]).to_string().contains("private"));
    }
}
