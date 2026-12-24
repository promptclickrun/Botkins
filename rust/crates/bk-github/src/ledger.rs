//! The ledger of GitHub deliveries: what was received and what became of it, so that each runs once
//! (desktop/desktop/workflow-github-ledger.mjs).
//!
//! The rows are the flat list `workflowGithubDeliveries` of the state, most recently recorded first.
//! Beside it: `workflowGithubSeen` (the fingerprints of rows the list let go), `workflowGithubActions`
//! (what output steps sent), `workflowGithubRuns` (what GitHub events started) and
//! `workflowGithubCursors` (what each poll saw last).
//!
//! One thing is new against the JavaScript: a row may be a *claim* (`claiming: true`), written in the
//! same write that decides to start a run. It is a `waiting` row, so a second delivery of the same event
//! finds it and starts nothing, and it tells a restart that a run may or may not have been started.

use bk_base::{Json, JsonMut, Map, Value, js, json, json::truthy};
use bk_state::State;
use indexmap::IndexMap;

use crate::{
    events::{is_github_bot_actor, normalize_github_repos},
    jsx::{date, in_object_order, num, number_or_zero, or_empty, template},
};

pub const GITHUB_DELIVERY_LEDGER_LIMIT: usize = 50;
pub const GITHUB_SELF_GUARD_WINDOW_MS: f64 = 60.0 * 60_000.0;
pub const GITHUB_CHAIN_WINDOW_MS: f64 = 10.0 * 60_000.0;
pub const GITHUB_CHAIN_LIMIT: usize = 3;
pub const GITHUB_OFFLINE_MERGE_WINDOW_MS: f64 = 2.0 * 60_000.0;
pub const GITHUB_RUN_HISTORY_LIMIT: usize = 400;
pub const GITHUB_CURSOR_ITEM_LIMIT: usize = 500;
pub const GITHUB_RECENT_DEDUPE_LIMIT: usize = 200;

/// The state key of the delivery rows.
pub const DELIVERIES: &str = "workflowGithubDeliveries";
/// The state key of the fingerprints of rows the list let go.
pub const SEEN: &str = "workflowGithubSeen";
/// The state key of what output steps sent.
pub const ACTIONS: &str = "workflowGithubActions";
/// The state key of the runs GitHub events started.
pub const RUNS: &str = "workflowGithubRuns";
/// The state key of what each poll saw last.
pub const CURSORS: &str = "workflowGithubCursors";

/// Set on a row that is a claim: the delivery is taken, and not yet settled.
pub const CLAIMING: &str = "claiming";
/// When a claim was made.
pub const CLAIMED_AT: &str = "claimedAt";
/// How far a claimed mention had come: `relay`, `claimed`, `posting`.
pub const PHASE: &str = "phase";

/// `${workflowId}:${nodeId}`.
pub fn trigger_key(workflow_id: &str, node_id: &str) -> String {
    format!("{workflow_id}:{node_id}")
}

fn row_key(row: &Value) -> String {
    format!("{}:{}", template(row.get("workflowId")), template(row.get("nodeId")))
}

/// `${String(repository || "").trim().toLowerCase()}#${Number(number) || 0}`.
pub fn item_scope_key(repository: &Value, number: &Value) -> String {
    format!("{}#{}", js::trim(&or_empty(repository)).to_lowercase(), js::number(number_or_zero(number)))
}

/// The sorted, lowercase `owner/repo` names across every enabled GitHub trigger (at most 100).
pub fn collect_enabled_github_repos(workflows: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for workflow in workflows {
        if !workflow.truthy("enabled") {
            continue;
        }
        for node in workflow.list("nodes") {
            if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("github") {
                continue;
            }
            for repo in normalize_github_repos(node.at("config")) {
                let lower = repo.to_lowercase();
                if !out.contains(&lower) {
                    out.push(lower);
                    if out.len() >= 100 {
                        out.sort();
                        return out;
                    }
                }
            }
        }
    }
    out.sort();
    out
}

/// Whether `typeof value === "object"` and it is not null.
fn is_object_like(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// The items of an array or the values of an object, as `Object.values` gives them.
pub fn values(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(map) => map.values().collect(),
        _ => Vec::new(),
    }
}

/// Makes sure every GitHub store exists. The old object-keyed shape of the deliveries becomes the flat list.
pub fn ensure_github_workflow_stores(state: &mut State) {
    for key in [ACTIONS, CURSORS] {
        if !is_object_like(state.key(key)) {
            *state.key_mut(key) = json!({});
        }
    }
    if !state.key(DELIVERIES).is_array() {
        let mut migrated: Vec<Value> = Vec::new();
        if state.key(DELIVERIES).is_object() {
            for rows in values(state.key(DELIVERIES)) {
                if let Some(rows) = rows.as_array() {
                    migrated.extend(rows.iter().cloned());
                }
            }
            // The flat list is kept most recently recorded first. The old shape kept no such order, so its stamps are the best there is.
            // A stamp that is no date counts as the oldest, so that the order stays a total one.
            migrated.sort_by_key(|row| std::cmp::Reverse(date(row.at("receivedAt"))));
        }
        *state.key_mut(DELIVERIES) = Value::Array(migrated);
    }
    if !state.key(RUNS).is_array() {
        *state.key_mut(RUNS) = json!([]);
    }
    if !state.key(SEEN).is_object() {
        *state.key_mut(SEEN) = json!({});
    }
}

// ── cursors ─────────────────────────────────────────────────────────────────────────────────────

/// The key of a pull request or issue in a cursor: `String(number)`, with `undefined` for a missing one.
pub fn item_key(number: Option<&Value>) -> String {
    crate::jsx::template(number)
}

/// What a poll saw of one item; the sets of names (`labels`, `assignees`, `reviewers`) are lists without repeats.
pub type Entry = Map;

/// What a poll of one repository saw last.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Cursor {
    /// Always true for one that was kept; a cursor that never finished its first poll is not kept.
    pub initialized: bool,
    /// When the last poll ran (ms since 1970).
    pub last_poll_at: f64,
    /// Pull requests by number (as the text it is saved under: JavaScript's `String(number)`), in the order they were first seen.
    pub prs: IndexMap<String, Entry>,
    /// Issues by number, the same way.
    pub issues: IndexMap<String, Entry>,
    /// Comments by the key the poller gives them.
    pub comments: IndexMap<String, Entry>,
    /// The fingerprints of the latest events, oldest first (kept as they were saved).
    pub recent_fingerprints: Vec<Value>,
}

fn serialize_map<K: ToString>(map: &IndexMap<K, Entry>) -> Value {
    let skip = map.len().saturating_sub(GITHUB_CURSOR_ITEM_LIMIT);
    let pairs = map.iter().skip(skip).map(|(key, entry)| (key.to_string(), Value::Object(entry.clone()))).collect();
    Value::Object(in_object_order(pairs))
}

/// A cursor as plain JSON for the state. `now` stands in for a last poll time that is 0.
pub fn serialize_github_cursor(cursor: &Cursor, now: i64) -> Value {
    let skip = cursor.recent_fingerprints.len().saturating_sub(GITHUB_RECENT_DEDUPE_LIMIT);
    let last = if cursor.last_poll_at != 0.0 && !cursor.last_poll_at.is_nan() { num(cursor.last_poll_at) } else { Value::from(now) };
    json!({
        "initialized": cursor.initialized,
        "lastPollAt": last,
        "prs": serialize_map(&cursor.prs),
        "issues": serialize_map(&cursor.issues),
        "comments": serialize_map(&cursor.comments),
        "recentFingerprints": cursor.recent_fingerprints[skip..],
    })
}

fn hydrate(entry: &Value) -> Entry {
    let mut out = entry.as_object().cloned().unwrap_or_default();
    for key in ["labels", "assignees", "reviewers"] {
        if let Some(items) = entry.at(key).as_array() {
            // `new Set(list)`: each name once.
            let mut unique: Vec<Value> = Vec::new();
            for item in items {
                if !unique.contains(item) {
                    unique.push(item.clone());
                }
            }
            out.insert(key.into(), Value::Array(unique));
        }
    }
    out
}

/// `Object.entries(raw[key] || {})`.
fn entries(raw: &Value, key: &str) -> Vec<(String, Value)> {
    match raw.at(key) {
        Value::Object(map) => in_object_order(map.iter().map(|(k, v)| (k.clone(), v.clone())).collect()).into_iter().collect(),
        Value::Array(items) => items.iter().enumerate().map(|(at, item)| (at.to_string(), item.clone())).collect(),
        _ => Vec::new(),
    }
}

fn numbered(raw: &Value, key: &str) -> IndexMap<String, Entry> {
    let mut out = IndexMap::new();
    for (name, value) in entries(raw, key) {
        let number = js::parse_number(&name);
        // `Number.isFinite`: a fraction is a number too; the key is the number's own spelling.
        if number.is_finite() {
            out.insert(js::number(number), hydrate(&value));
        }
    }
    out
}

/// A cursor from what the state holds, or nothing when it never finished a first poll.
pub fn deserialize_github_cursor(raw: &Value) -> Option<Cursor> {
    if !is_object_like(raw) || !raw.truthy("initialized") {
        return None;
    }
    let comments: IndexMap<String, Entry> = entries(raw, "comments").into_iter().map(|(key, value)| (key, hydrate(&value))).collect();
    Some(Cursor {
        initialized: true,
        last_poll_at: number_or_zero(raw.at("lastPollAt")),
        prs: numbered(raw, "prs"),
        issues: numbered(raw, "issues"),
        comments,
        recent_fingerprints: raw.list("recentFingerprints").to_vec(),
    })
}

// ── deliveries ──────────────────────────────────────────────────────────────────────────────────

/// `${repo}|${event}|${number}|${updatedAt}|${extraId}`, the key that a push and a poll of one event share.
pub fn build_push_poll_fingerprint(repo: &Value, event: &Value, number: &Value, updated_at: &Value, extra_id: &Value) -> String {
    let low = |value: &Value| js::trim(&or_empty(value)).to_lowercase();
    format!("{}|{}|{}|{}|{}", low(repo), low(event), js::number(number_or_zero(number)), js::trim(&or_empty(updated_at)), js::trim(&or_empty(extra_id)))
}

/// Whether the delivery or its push/poll fingerprint was recorded for this trigger, in the rows or among the fingerprints of rows the
/// ledger has let go.
pub fn is_duplicate_delivery(state: &mut State, workflow_id: &str, node_id: &str, delivery_id: &str, fingerprint: &str) -> bool {
    ensure_github_workflow_stores(state);
    for row in state.key(DELIVERIES).as_array().into_iter().flatten() {
        if !truthy(row) || row.text("workflowId") != Some(workflow_id) || row.text("nodeId") != Some(node_id) {
            continue;
        }
        if !delivery_id.is_empty() && row.text("deliveryId") == Some(delivery_id) {
            return true;
        }
        if !fingerprint.is_empty() && row.text("fingerprint") == Some(fingerprint) {
            return true;
        }
    }
    !fingerprint.is_empty()
        && state.key(SEEN).at(&trigger_key(workflow_id, node_id)).as_array().is_some_and(|seen| seen.iter().any(|item| item.as_str() == Some(fingerprint)))
}

/// Which rows stay: the latest `limit` of each trigger that are not `waiting`, and every `waiting` one. Only the first started row
/// of a trigger keeps its payload. "Latest" is the list's own order, never `receivedAt`: a pushed delivery carries the relay's clock and
/// a polled one this computer's, and a sort by those could drop a row in the write that records it.
fn prune_in_place(list: &mut [Value], limit: usize) -> Vec<bool> {
    let mut keep = vec![false; list.len()];
    let mut counts: IndexMap<String, usize> = IndexMap::new();
    let mut started_kept: Vec<String> = Vec::new();
    for (at, entry) in list.iter_mut().enumerate() {
        if !truthy(entry) {
            continue;
        }
        if entry.text("outcome") == Some("waiting") {
            keep[at] = true;
            continue;
        }
        let key = row_key(entry);
        let count = counts.get(&key).copied().unwrap_or(0);
        if count >= limit {
            continue;
        }
        counts.insert(key.clone(), count + 1);
        if entry.text("outcome") == Some("started") && entry.text("reason") != Some("offline") && entry.truthy("payloadJson") && !started_kept.contains(&key) {
            started_kept.push(key);
        } else if !entry.at("payloadJson").is_null() {
            entry.put("payloadJson", Value::Null);
        }
        keep[at] = true;
    }
    keep
}

/// The list pruned: see [`record_github_delivery`].
pub fn prune_delivery_ledger(list: &Value, limit: usize) -> Vec<Value> {
    let Some(items) = list.as_array() else { return Vec::new() };
    let mut items = items.clone();
    let keep = prune_in_place(&mut items, limit);
    items.into_iter().zip(keep).filter_map(|(row, keep)| keep.then_some(row)).collect()
}

/// Keeps the fingerprint of every row pruning dropped, the newest 200 for each trigger. The ledger is the 50 rows people see; the dedupe
/// has to reach further back, because a push is followed by a poll that finds the same event up to `pollMinutes` later.
fn remember_dropped(seen: &mut Value, rows: &[Value], keep: &[bool]) {
    if keep.iter().all(|keep| *keep) {
        return;
    }
    for (row, keep) in rows.iter().zip(keep) {
        if *keep || !truthy(row) || !row.truthy("fingerprint") {
            continue;
        }
        let list = seen.fields().entry(row_key(row)).or_insert_with(|| json!([]));
        if !list.is_array() {
            *list = json!([]);
        }
        if let Some(items) = list.as_array_mut() {
            items.push(row.at("fingerprint").clone());
            if items.len() > GITHUB_RECENT_DEDUPE_LIMIT {
                items.drain(..items.len() - GITHUB_RECENT_DEDUPE_LIMIT);
            }
        }
    }
}

/// Writes a delivery to the ledger, most recently recorded first, a row written again included, and prunes it. Gives the record.
pub fn record_github_delivery(state: &mut State, record: Value) -> Value {
    ensure_github_workflow_stores(state);
    let mut rows: Vec<Value> = state.key(DELIVERIES).as_array().cloned().unwrap_or_default();
    let same = |row: &Value| {
        truthy(row)
            && row.at("workflowId") == record.at("workflowId")
            && row.at("nodeId") == record.at("nodeId")
            && row.at("deliveryId") == record.at("deliveryId")
    };
    // What was just written goes to the front, a row written again included (a queued delivery that starts): the list's order is the
    // order of recording, and pruning keeps by it.
    let row = match rows.iter().position(same) {
        Some(at) => {
            let mut merged = rows.remove(at).as_object().cloned().unwrap_or_default();
            for (key, value) in record.as_object().into_iter().flatten() {
                merged.insert(key.clone(), value.clone());
            }
            Value::Object(merged)
        }
        None => record.clone(),
    };
    rows.insert(0, row);
    let keep = prune_in_place(&mut rows, GITHUB_DELIVERY_LEDGER_LIMIT);
    remember_dropped(state.key_mut(SEEN), &rows, &keep);
    *state.key_mut(DELIVERIES) = Value::Array(rows.into_iter().zip(keep).filter_map(|(row, keep)| keep.then_some(row)).collect());
    record
}

/// Notes (or merges, within two minutes) an `offline:<from>` gap on every enabled GitHub trigger. `from_ms` of 0 reads as `now`, and so
/// does `to_ms` of 0. Whether anything changed.
pub fn record_github_offline_gap(state: &mut State, workflows: &[Value], from_ms: i64, to_ms: i64, now: i64) -> bool {
    ensure_github_workflow_stores(state);
    let start = if from_ms != 0 { from_ms } else { now };
    let end = start.max(if to_ms != 0 { to_ms } else { now });
    let mut changed = false;
    for workflow in workflows {
        if !workflow.truthy("enabled") {
            continue;
        }
        for node in workflow.list("nodes") {
            if node.text("kind") != Some("trigger") || node.text("triggerKind") != Some("github") {
                continue;
            }
            let repos = normalize_github_repos(node.at("config"));
            if repos.is_empty() {
                continue;
            }
            // The newest row of the trigger by its stamp; of equals the first, as a stable sort puts it.
            let mut latest: Option<usize> = None;
            let rows = state.key(DELIVERIES).as_array().map(Vec::as_slice).unwrap_or_default();
            for (at, row) in rows.iter().enumerate() {
                let ours = truthy(row) && row.at("workflowId") == workflow.at("id") && row.at("nodeId") == node.at("id");
                if ours && latest.is_none_or(|best| date(rows[best].at("receivedAt")) < date(row.at("receivedAt"))) {
                    latest = Some(at);
                }
            }
            let mergeable = latest.is_some_and(|at| {
                let row = &rows[at];
                row.text("outcome") == Some("skipped")
                    && row.text("reason") == Some("offline")
                    && row.at("offlineToMs").as_f64().is_some_and(|to| start as f64 - to <= GITHUB_OFFLINE_MERGE_WINDOW_MS)
            });
            if mergeable && let Some(at) = latest {
                if let Some(row) = state.key_mut(DELIVERIES).as_array_mut().and_then(|rows| rows.get_mut(at)) {
                    row.put("offlineToMs", end);
                    row.put("receivedAt", bk_base::time::iso(end));
                }
            } else {
                let seconds = js::round((end - start) as f64 / 1000.0).max(1.0);
                record_github_delivery(
                    state,
                    json!({
                        "workflowId": workflow.at("id"),
                        "nodeId": node.at("id"),
                        "deliveryId": format!("offline:{start}"),
                        "event": "offline",
                        "repository": repos[0],
                        "number": null,
                        "pullRequest": null,
                        "title": format!("Relay offline gap ({}s)", js::number(seconds)),
                        "url": null,
                        "receivedAt": bk_base::time::iso(end),
                        "outcome": "skipped",
                        "reason": "offline",
                        "reasonDetail": null,
                        "runId": null,
                        "payloadJson": null,
                        "offlineFromMs": start,
                        "offlineToMs": end,
                    }),
                );
            }
            changed = true;
        }
    }
    changed
}

/// What a guard decided: `blocked`, and if so why.
#[derive(Clone, Debug, PartialEq)]
pub struct Guard {
    pub blocked: bool,
    /// `self` or `chain` when blocked.
    pub reason: Option<&'static str>,
    /// `sending-race` or `object:<key>` for the self guard.
    pub detail: Option<String>,
    /// The bot-caused runs counted by the chain cap.
    pub count: usize,
}

impl Guard {
    fn free(count: usize) -> Self {
        Self { blocked: false, reason: None, detail: None, count }
    }

    /// The guard as JavaScript returns it.
    pub fn to_value(&self, with_count: bool) -> Value {
        let mut out = Map::new();
        out.insert("blocked".into(), self.blocked.into());
        if let Some(reason) = self.reason {
            out.insert("reason".into(), reason.into());
        }
        if let Some(detail) = &self.detail {
            out.insert("detail".into(), detail.clone().into());
        }
        if with_count {
            out.insert("count".into(), self.count.into());
        }
        Value::Object(out)
    }
}

/// The same-workflow one-hour guard against a workflow answering its own writes, only for events a bot caused. It blocks while an output
/// step of the same workflow is `sending` on that item (the webhook can come before GitHub's own answer), or when the event's object is
/// one the workflow wrote within the hour. Another workflow may still be started by it.
pub fn check_same_workflow_self_guard(
    state: &mut State,
    workflow_id: &str,
    repository: &Value,
    number: &Value,
    object_key: Option<&str>,
    caused_by_bot: bool,
    now: i64,
) -> Guard {
    if !caused_by_bot {
        return Guard::free(0);
    }
    ensure_github_workflow_stores(state);
    let repo_low = js::trim(&or_empty(repository)).to_lowercase();
    let wanted = number_or_zero(number);
    for row in values(state.key(ACTIONS)) {
        if !truthy(row) || row.text("workflowId") != Some(workflow_id) {
            continue;
        }
        if js::trim(&or_empty(row.at("repository"))).to_lowercase() != repo_low {
            continue;
        }
        if wanted != 0.0 && row.truthy("number") && js::to_number(row.at("number")) != wanted {
            continue;
        }
        if now as f64 - number_or_zero(row.at("createdAt")) > GITHUB_SELF_GUARD_WINDOW_MS {
            continue;
        }
        if row.text("status") == Some("sending") {
            return Guard { blocked: true, reason: Some("self"), detail: Some("sending-race".into()), count: 0 };
        }
        if let Some(key) = object_key.filter(|key| !key.is_empty())
            && row.list("objectIds").iter().any(|id| id.as_str() == Some(key))
        {
            return Guard { blocked: true, reason: Some("self"), detail: Some(format!("object:{key}")), count: 0 };
        }
    }
    Guard::free(0)
}

/// The cross-workflow cap: three runs that bots caused on one item in ten minutes. Checked when an event arrives and when it leaves the queue.
pub fn check_cross_workflow_chain_cap(state: &mut State, repository: &Value, number: &Value, caused_by_bot: bool, now: i64) -> Guard {
    if !caused_by_bot {
        return Guard::free(0);
    }
    ensure_github_workflow_stores(state);
    let repo_low = js::trim(&or_empty(repository)).to_lowercase();
    let wanted = number_or_zero(number);
    let count = state
        .key(RUNS)
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| truthy(row) && row.truthy("causedByBot"))
        .filter(|row| js::trim(&or_empty(row.at("repository"))).to_lowercase() == repo_low)
        .filter(|row| js::to_number(row.at("number")) == wanted)
        .filter(|row| now as f64 - number_or_zero(row.at("startedAt")) <= GITHUB_CHAIN_WINDOW_MS)
        .count();
    if count >= GITHUB_CHAIN_LIMIT { Guard { blocked: true, reason: Some("chain"), detail: None, count } } else { Guard::free(count) }
}

/// What a started GitHub run is remembered by.
#[derive(Clone, Debug)]
pub struct RunItem {
    pub run_id: String,
    pub workflow_id: String,
    pub node_id: String,
    pub delivery_id: String,
    pub repository: String,
    pub number: f64,
    pub pull_request: bool,
    pub title: String,
    pub caused_by_bot: bool,
    /// 0 reads as now.
    pub started_at: i64,
}

/// Writes a started run in `workflowGithubRuns`, the newest first, 400 at most.
pub fn record_github_run_item(state: &mut State, entry: &RunItem, now: i64) {
    ensure_github_workflow_stores(state);
    let row = json!({
        "runId": entry.run_id,
        "workflowId": entry.workflow_id,
        "nodeId": entry.node_id,
        "deliveryId": entry.delivery_id,
        "repository": entry.repository,
        "number": num(if entry.number.is_nan() { 0.0 } else { entry.number }),
        "pullRequest": entry.pull_request,
        "title": js::head(&entry.title, 240),
        "causedByBot": entry.caused_by_bot,
        "startedAt": if entry.started_at != 0 { entry.started_at } else { now },
    });
    if let Some(runs) = state.key_mut(RUNS).as_array_mut() {
        runs.insert(0, row);
        runs.truncate(GITHUB_RUN_HISTORY_LIMIT);
    }
}

/// Whether an incoming GitHub event was caused by a bot, the Botkins App's own `[bot]` actor included.
pub fn is_event_caused_by_bot(sender: &Value, author: &Value, extra_bot_logins: &[Value]) -> bool {
    if is_github_bot_actor(sender, &Value::Null) || is_github_bot_actor(author, &Value::Null) {
        return true;
    }
    // `typeof sender === "object" ? sender?.login : sender || ""`: an object without a login reads as the text "undefined".
    let login = if is_object_like(sender) || sender.is_null() {
        if sender.has("login") { js::string(sender.at("login")) } else { "undefined".to_owned() }
    } else {
        or_empty(sender)
    };
    let login = js::trim(&login).to_lowercase();
    if login.is_empty() {
        return false;
    }
    extra_bot_logins.iter().any(|candidate| {
        let clean = js::trim(&or_empty(candidate)).to_lowercase();
        let clean = clean.strip_prefix('@').unwrap_or(&clean);
        !clean.is_empty() && (login == clean || login == format!("{clean}[bot]"))
    })
}

/// What the apps are shown of a trigger's deliveries: newest first, without their payloads, each with whether it can be replayed.
pub fn list_github_deliveries(state: &mut State, workflow_id: &str, node_id: Option<&str>, limit: &Value) -> Vec<Value> {
    ensure_github_workflow_stores(state);
    let mut rows: Vec<&Value> = state
        .key(DELIVERIES)
        .as_array()
        .into_iter()
        .flatten()
        .filter(|row| {
            truthy(row) && row.text("workflowId") == Some(workflow_id) && node_id.is_none_or(|node| node.is_empty() || row.text("nodeId") == Some(node))
        })
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(date(row.at("receivedAt"))));
    let wanted = number_or_zero(limit);
    let take = (if wanted == 0.0 { 50.0 } else { wanted }).clamp(1.0, 200.0) as usize;
    rows.into_iter()
        .take(take)
        .map(|row| {
            let mut rest = row.as_object().cloned().unwrap_or_default();
            let payload = rest.shift_remove("payloadJson");
            // What the ledger keeps for itself is not for the apps.
            for own in [CLAIMING, CLAIMED_AT, PHASE] {
                rest.shift_remove(own);
            }
            let replayable = rest.text("outcome") == Some("started") && rest.text("reason") != Some("offline") && payload.as_ref().is_some_and(truthy);
            rest.insert("replayable".into(), replayable.into());
            Value::Object(rest)
        })
        .collect()
}

/// The oldest `waiting` row of a workflow on one item, the first of equals. A claim is not in the queue: its owner is working on it.
pub fn find_oldest_waiting_delivery(state: &mut State, workflow_id: &str, repository: &Value, number: &Value) -> Option<Value> {
    ensure_github_workflow_stores(state);
    let repo_low = js::trim(&or_empty(repository)).to_lowercase();
    let wanted = number_or_zero(number);
    let mut oldest: Option<&Value> = None;
    let mut oldest_time = i64::MAX;
    for row in state.key(DELIVERIES).as_array().into_iter().flatten() {
        if !truthy(row) || row.text("workflowId") != Some(workflow_id) || row.text("outcome") != Some("waiting") || row.truthy(CLAIMING) {
            continue;
        }
        if js::trim(&or_empty(row.at("repository"))).to_lowercase() != repo_low || js::to_number(row.at("number")) != wanted {
            continue;
        }
        let time = date(row.at("receivedAt"));
        if time <= oldest_time {
            oldest_time = time;
            oldest = Some(row);
        }
    }
    oldest.cloned()
}

// ── claims (what keeps a delivery from being worked on twice) ───────────────────────────────────

/// The row of a delivery, as it is kept.
pub fn find_delivery_row(state: &State, workflow_id: &str, node_id: &str, delivery_id: &str) -> Option<Value> {
    state
        .key(DELIVERIES)
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| {
            truthy(row) && row.text("workflowId") == Some(workflow_id) && row.text("nodeId") == Some(node_id) && row.text("deliveryId") == Some(delivery_id)
        })
        .cloned()
}

/// Takes the marks of a claim off a row, before the row is written for good: [`record_github_delivery`] merges into what is there.
pub fn clear_claim(state: &mut State, workflow_id: &str, node_id: &str, delivery_id: &str) {
    ensure_github_workflow_stores(state);
    let Some(rows) = state.key_mut(DELIVERIES).as_array_mut() else { return };
    for row in rows.iter_mut() {
        if row.text("workflowId") == Some(workflow_id)
            && row.text("nodeId") == Some(node_id)
            && row.text("deliveryId") == Some(delivery_id)
            && let Some(map) = row.as_object_mut()
        {
            for own in [CLAIMING, CLAIMED_AT, PHASE] {
                map.shift_remove(own);
            }
        }
    }
}

/// Takes a row out: a claim whose work could not begin, so that the delivery may come again.
pub fn remove_delivery_row(state: &mut State, workflow_id: &str, node_id: &str, delivery_id: &str) {
    ensure_github_workflow_stores(state);
    if let Some(rows) = state.key_mut(DELIVERIES).as_array_mut() {
        rows.retain(|row| !(row.text("workflowId") == Some(workflow_id) && row.text("nodeId") == Some(node_id) && row.text("deliveryId") == Some(delivery_id)));
    }
}

/// The rows that are claims: work that was begun and not yet written down as done.
pub fn claim_rows(state: &State) -> Vec<Value> {
    state.key(DELIVERIES).as_array().into_iter().flatten().filter(|row| truthy(row) && row.truthy(CLAIMING)).cloned().collect()
}

/// Whether a claim holds an item of a workflow: another delivery of it is then queued, as if a run were open.
pub fn item_is_claimed(state: &State, workflow_id: &str, repository: &Value, number: &Value) -> bool {
    let repo_low = js::trim(&or_empty(repository)).to_lowercase();
    let wanted = number_or_zero(number);
    claim_rows(state).iter().any(|row| {
        row.text("workflowId") == Some(workflow_id)
            && row.text("workflowId") != Some(crate::agent::GITHUB_MENTION_WORKFLOW_ID)
            && js::trim(&or_empty(row.at("repository"))).to_lowercase() == repo_low
            && js::to_number(row.at("number")) == wanted
    })
}
