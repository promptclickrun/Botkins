//! The stateful tracker (`CacheWindowTracker`): records requests and breaks into a [`CacheStore`], and answers what
//! the chat's cache looks like now.

use std::collections::HashSet;

use bk_base::{Json, Map, Value, js, json::number};

use super::{
    BREAK_REASONS, CacheRequest, CacheRow, CacheStore, Computed, EventKind, Scope, StateAsk, compute_cache_window_row, format_cache_row, is_same_model_family,
    state_from_row,
};
use crate::{
    engines::normalize_harness_engine,
    usage::{CacheAsk, CacheSummary, CacheUsage, ChatCache},
    util::locale_compare,
};

/// What recording one request found out.
#[derive(Clone, Debug)]
pub struct Recorded {
    pub computed: Computed,
    pub scope: Scope,
    /// The chat's cache after it, unless the caller said it didn't want it.
    pub state: Option<Value>,
}

impl Recorded {
    /// As the JavaScript gives it: the transition, `scope` and `state`.
    pub fn to_json(&self) -> Value {
        let mut out = self.computed.to_json();
        if let Some(map) = out.as_object_mut() {
            map.insert("scope".into(), self.scope.as_str().into());
            map.insert("state".into(), self.state.clone().unwrap_or(Value::Null));
        }
        out
    }
}

/// A usage event of a parked session: its main prefix warmed with no turn listening.
#[derive(Clone, Debug, Default)]
pub struct WarmingAsk {
    pub chat_id: String,
    pub session_id: String,
    pub model: String,
    pub at: f64,
    pub read_tokens: f64,
    pub write_tokens: f64,
    pub write_1h_tokens: f64,
    pub input_tokens: f64,
}

/// What a chat's report is asked.
#[derive(Clone, Debug)]
pub struct ReportAsk {
    pub title: String,
    pub bot_id: String,
    pub bot_name: String,
    pub limit: Option<f64>,
    pub now: i64,
}

/// What a follow-up that was accepted but has no usage yet asks of the tracker. `live` is the window the chat holds now, if it has one.
#[derive(Clone, Copy, Debug, Default)]
pub struct FollowUpAsk<'a> {
    pub chat_id: &'a str,
    pub session_id: Option<&'a str>,
    pub tool_set_hash: Option<&'a str>,
    pub provider: &'a str,
    pub model: &'a str,
    pub live: Option<&'a Value>,
}

/// Tracks prompt cache windows in a store. `log` hears of a 1h cache that was asked for and got 5m entries.
pub struct CacheWindowTracker<S: CacheStore> {
    pub store: S,
    log: Box<dyn Fn(&str) + Send + Sync>,
}

impl<S: CacheStore> CacheWindowTracker<S> {
    pub fn new(store: S, log: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self { store, log: Box::new(log) }
    }

    /// Only project an accepted follow-up until its own usage arrives. Never write a speculative hit.
    /// Gives the new `{ lastAt, expiresAt }`.
    pub fn preview_follow_up(&self, ask: &FollowUpAsk, now: i64) -> Option<Value> {
        let FollowUpAsk { chat_id, session_id, tool_set_hash, provider, model, live } = *ask;
        // Botkins writes the batch at turn end. A steer can arrive after a newer step, even on the first turn.
        let prev = self.store.latest_main(chat_id);
        // `None` is a missing field, which compares as nothing; null counts as 0.
        let number_of = |value: &Value, key: &str| value.get(key).map_or(f64::NAN, js::to_number);
        let use_live = live.filter(|live| live.is_object()).filter(|live| !prev.as_ref().is_some_and(|prev| prev.at as f64 >= number_of(live, "lastAt")));
        let current = match use_live {
            Some(live) => live.clone(),
            None => {
                let prev = prev?;
                if prev.event_kind != EventKind::Request || prev.session_id.as_deref() != session_id {
                    return None;
                }
                if prev.tool_set_hash.as_deref().is_some_and(|hash| !hash.is_empty() && Some(hash) != tool_set_hash) {
                    return None;
                }
                state_from_row(Some(&prev), StateAsk { now, ..StateAsk::default() })
            }
        };
        if current.text("provider") != Some(provider) || !is_same_model_family(current.text("model").unwrap_or(""), model) {
            return None;
        }
        let (last_at, expires_at) = (number_of(&current, "lastAt"), number_of(&current, "expiresAt"));
        let now_f = now as f64;
        if !(last_at <= now_f && now_f < expires_at) {
            return None;
        }
        let mut out = Map::new();
        out.insert("lastAt".into(), now.into());
        out.insert("expiresAt".into(), number(now_f + (expires_at - last_at)));
        Some(Value::Object(out))
    }

    /// A parked session has no turn listener. Only its current main prefix can be warmed.
    pub fn record_warming(&mut self, ask: &WarmingAsk, now: i64) -> Option<Value> {
        let prev = self.store.latest_main(&ask.chat_id)?;
        let botkins = prev.harness.as_deref().and_then(normalize_harness_engine) == Some("botkins");
        if prev.event_kind != EventKind::Request || prev.session_id.as_deref() != Some(ask.session_id.as_str()) || !botkins {
            return None;
        }
        if !ask.at.is_finite() || prev.at as f64 >= ask.at || ask.model.is_empty() || !is_same_model_family(&prev.model, &ask.model) {
            return None;
        }
        if !(ask.read_tokens > 0.0 || ask.write_tokens > 0.0) {
            return None;
        }
        let request = CacheRequest {
            chat_id: ask.chat_id.clone(),
            session_id: Some(ask.session_id.clone()).filter(|id| !id.is_empty()),
            run_id: format!("warm:{}", js::number(ask.at)),
            provider: prev.provider.clone(),
            model: prev.model.clone(),
            harness: prev.harness.clone(),
            at: Some(ask.at),
            tool_set_hash: prev.tool_set_hash.clone(),
            ttl_requested: prev.ttl_requested_ms.map_or(super::TtlAsk::Null, |ms| super::TtlAsk::Ms(ms as f64)),
            read_tokens: Some(ask.read_tokens),
            write_tokens: Some(ask.write_tokens),
            write_1h_tokens: Some(ask.write_1h_tokens),
            input_tokens: Some(ask.input_tokens),
            ..CacheRequest::default()
        };
        self.record_request(&request, true, now).and_then(|recorded| recorded.state)
    }

    fn prev_for_prefix(&self, chat_id: &str, provider: &str, model: &str, scope: Scope) -> Option<CacheRow> {
        let prefix = self.store.latest_prefix(chat_id, provider, model, scope);
        if scope == Scope::Aux {
            return prefix;
        }
        match self.store.latest_break(chat_id) {
            Some(broken) if prefix.as_ref().is_none_or(|prefix| broken.at >= prefix.at) => Some(broken),
            _ => prefix,
        }
    }

    /// A single usage event. Keep prefix transitions in order, including across auxiliary requests, and compute the
    /// visible state only at the last main request.
    pub fn record_batch(&mut self, requests: &[CacheRequest], now: i64) -> Option<Value> {
        let last_main = requests.iter().rposition(|request| request.scope.as_deref() == Some("main"));
        if requests.len() > 1 {
            self.store.begin_batch();
        }
        let mut state = None;
        for (index, request) in requests.iter().enumerate() {
            let recorded = self.record_request(request, index == last_main.unwrap_or(usize::MAX), now);
            if Some(index) == last_main {
                state = recorded.and_then(|recorded| recorded.state);
            }
        }
        if requests.len() > 1 {
            self.store.end_batch();
        }
        state
    }

    /// Records one model request into `cache_windows`, keyed by `(chat, provider, model, scope)`. Auxiliary/helper
    /// rows (`scope: "aux"`, or non-primary models when `primary_model` is given) are stored for telemetry without
    /// creating breaks, firing false TTL mismatches, or replacing the chat's active window.
    pub fn record_request(&mut self, request: &CacheRequest, include_state: bool, now: i64) -> Option<Recorded> {
        if request.chat_id.is_empty() {
            return None;
        }
        let chat_id = request.chat_id.as_str();
        let scope = request.scope_of();
        let prev = self.prev_for_prefix(chat_id, &request.provider, &request.model, scope);
        let already_flagged = scope == Scope::Main && self.store.has_session_ttl_mismatch(chat_id, request.session_id.as_deref());
        let computed = compute_cache_window_row(request, scope, prev.as_ref(), already_flagged, now);
        if let Some(broken) = &computed.break_row {
            self.store.insert(broken.clone());
        }
        self.store.insert(computed.row.clone());
        if computed.is_first_session_mismatch {
            self.store.note_session_mismatch(chat_id, request.session_id.as_deref());
            let row = &computed.row;
            (self.log)(&format!(
                "cache-windows: 1h prompt cache was requested for {}/{} (chat {}{}), but the provider only wrote 5m cache entries ({} tokens).",
                row.provider,
                row.model,
                chat_id,
                request.session_id.as_deref().map_or(String::new(), |session| format!(", session {session}")),
                row.write_tokens,
            ));
        }
        if !include_state {
            return Some(Recorded { computed, scope, state: None });
        }
        let state = if scope == Scope::Aux {
            self.chat_state(chat_id, computed.row.at)
        } else {
            state_from_row(
                Some(&computed.row),
                StateAsk {
                    now: computed.row.at,
                    cold_misses: self.store.recent_cold_misses(chat_id),
                    session_mismatch: computed.ttl_mismatch || already_flagged,
                },
            )
        };
        Some(Recorded { computed, scope, state: Some(state) })
    }

    /// Records an explicit prefix-breaking event (compaction, model_switch, tool_set_change, new_session). The chat's
    /// main window becomes `broken` with no countdown until a later main request warms a fresh cache.
    pub fn record_break(&mut self, ask: &BreakAsk, now: i64) -> Option<Value> {
        if ask.chat_id.is_empty() || !BREAK_REASONS.contains(&ask.reason.as_str()) {
            return None;
        }
        let id = ask.chat_id.as_str();
        let prev = self.store.latest_main(id);
        // Avoid duplicate consecutive breaks (and never add a second `new_session` break right after `compaction`).
        if let Some(prev) = prev.as_ref().filter(|prev| prev.event_kind == EventKind::Break) {
            let same = prev.break_reason.as_deref() == Some(ask.reason.as_str())
                || (prev.break_reason.as_deref() == Some("compaction") && ask.reason == "new_session");
            if same {
                return Some(state_from_row(
                    Some(prev),
                    StateAsk { now: ask.at.map_or(now, |at| at as i64), cold_misses: self.store.recent_cold_misses(id), ..StateAsk::default() },
                ));
            }
        }
        let ts = ask.at.filter(|at| at.is_finite()).map_or(now, |at| at.floor() as i64);
        let provider = ask
            .provider
            .as_deref()
            .filter(|provider| *provider != "unknown")
            .map(str::to_owned)
            .or_else(|| prev.as_ref().map(|prev| prev.provider.clone()))
            .unwrap_or_else(|| "unknown".into());
        let model = ask
            .model
            .as_deref()
            .filter(|model| *model != "unknown")
            .map(str::to_owned)
            .or_else(|| prev.as_ref().map(|prev| prev.model.clone()))
            .unwrap_or_else(|| "unknown".into());
        let row = CacheRow {
            chat_id: id.to_owned(),
            session_id: ask.session_id.clone().filter(|session| !session.is_empty()).or_else(|| prev.as_ref().and_then(|prev| prev.session_id.clone())),
            run_id: format!("{}break:{}:{ts}", if ask.run_id.is_empty() { String::new() } else { format!("{}:", ask.run_id) }, ask.reason),
            provider,
            model,
            harness: ask.harness.clone().filter(|harness| !harness.is_empty()).or_else(|| prev.as_ref().and_then(|prev| prev.harness.clone())),
            at: ts,
            event_kind: EventKind::Break,
            break_reason: Some(ask.reason.clone()),
            tool_set_hash: ask.tool_set_hash.clone().filter(|hash| !hash.is_empty()),
            scope: Scope::Main,
            ..CacheRow::default()
        };
        self.store.insert(row.clone());
        Some(state_from_row(Some(&row), StateAsk { now: ts, cold_misses: self.store.recent_cold_misses(id), ..StateAsk::default() }))
    }

    /// The live `ChatCacheState` of a chat's main prompt window at `now`.
    pub fn chat_state(&self, chat_id: &str, now: i64) -> Value {
        let Some(latest) = self.store.latest_main(chat_id) else { return state_from_row(None, StateAsk { now, ..StateAsk::default() }) };
        let session_mismatch = latest.event_kind != EventKind::Break && self.store.has_session_ttl_mismatch(chat_id, latest.session_id.as_deref());
        state_from_row(Some(&latest), StateAsk { now, cold_misses: self.store.recent_cold_misses(chat_id), session_mismatch })
    }

    /// The full `ChatCacheReport` JSON for Link `chatCache` and `botkins usage cache <chat>`.
    pub fn chat_report(&self, chat_id: &str, ask: &ReportAsk) -> Value {
        let most = ask.limit.map_or(f64::NAN, f64::floor);
        let most = if most.is_nan() || most == 0.0 { 100.0 } else { most }.clamp(1.0, 500.0) as usize;
        let all_rows = self.store.list(chat_id, most.max(500));
        let (mut cold_misses, mut breaks, mut ttl_mismatch_count, mut requests) = (0, 0, 0, 0);
        let mut latest_main: Option<&CacheRow> = None;
        for row in &all_rows {
            if row.scope != Scope::Aux && latest_main.is_none() {
                latest_main = Some(row);
            }
            if row.event_kind == EventKind::Break {
                if row.scope != Scope::Aux {
                    breaks += 1;
                }
            } else {
                requests += 1;
            }
            if row.scope != Scope::Aux && row.cold_miss {
                cold_misses += 1;
            }
            if row.scope != Scope::Aux && row.ttl_mismatch {
                ttl_mismatch_count += 1;
            }
        }
        let session_mismatch = latest_main
            .is_some_and(|latest| latest.event_kind != EventKind::Break && self.store.has_session_ttl_mismatch(chat_id, latest.session_id.as_deref()));
        let current = state_from_row(latest_main, StateAsk { now: ask.now, cold_misses, session_mismatch });
        let mut out = Map::new();
        out.insert("chatId".into(), chat_id.into());
        out.insert("title".into(), ask.title.as_str().into());
        out.insert("botId".into(), ask.bot_id.as_str().into());
        out.insert("botName".into(), ask.bot_name.as_str().into());
        out.insert("now".into(), ask.now.into());
        out.insert("current".into(), current);
        out.insert("coldMisses".into(), cold_misses.into());
        out.insert("breaks".into(), breaks.into());
        out.insert("ttlMismatch".into(), (ttl_mismatch_count > 0).into());
        out.insert("ttlMismatchCount".into(), ttl_mismatch_count.into());
        out.insert("requests".into(), requests.into());
        out.insert("rows".into(), Value::Array(all_rows.iter().take(most).map(format_cache_row).collect()));
        Value::Object(out)
    }

    /// Removes rows older than `cutoff` when the workspace prunes history.
    pub fn prune_before(&mut self, cutoff: f64, limit: Option<usize>) -> usize {
        if !cutoff.is_finite() {
            return 0;
        }
        self.store.prune_before(cutoff.floor() as i64, limit)
    }
}

/// An explicit prefix-breaking event.
#[derive(Clone, Debug, Default)]
pub struct BreakAsk {
    pub chat_id: String,
    pub session_id: Option<String>,
    pub run_id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub harness: Option<String>,
    pub reason: String,
    pub at: Option<f64>,
    pub tool_set_hash: Option<String>,
}

impl<S: CacheStore> CacheSummary for CacheWindowTracker<S> {
    /// Aggregates cache-window metrics across chats in `[from, to]` for the usage report (Usage > Context tab).
    fn usage_summary(&self, ask: &CacheAsk) -> CacheUsage {
        let mut out_by_chat: Vec<(String, ChatCache)> = Vec::new();
        let mut ttl_mismatches: Vec<(f64, String, Value)> = Vec::new();
        let (mut mismatch_sessions, mut total_cold) = (0.0, 0.0);
        let chat_ids: Option<&HashSet<String>> = ask.chat_ids.as_ref();
        // Nothing allowed is nothing counted.
        let totals =
            if chat_ids.is_some_and(HashSet::is_empty) { Vec::new() } else { self.store.totals(ask.from_ms, ask.to_ms, chat_ids, ask.harness.as_deref()) };
        for acc in totals {
            total_cold += acc.cold_misses as f64;
            mismatch_sessions += acc.mismatch_sessions as f64;
            if let Some((provider, model)) = &acc.last_mismatch {
                let title = ask.chat_titles.get(&acc.chat_id).cloned().unwrap_or_else(|| "Chat".into());
                let mut each = Map::new();
                each.insert("chatId".into(), acc.chat_id.as_str().into());
                each.insert("title".into(), title.as_str().into());
                each.insert("provider".into(), provider.as_str().into());
                each.insert("model".into(), model.as_str().into());
                each.insert("count".into(), acc.ttl_mismatch_count.into());
                ttl_mismatches.push((acc.ttl_mismatch_count as f64, title, Value::Object(each)));
            }
            let latest_global = self.store.latest_main(&acc.chat_id).or_else(|| acc.latest.clone());
            let latest_session_mismatch = match &latest_global {
                Some(latest) if latest.event_kind != EventKind::Break => self.store.has_session_ttl_mismatch(&acc.chat_id, latest.session_id.as_deref()),
                _ => acc.ttl_mismatch_count > 0,
            };
            let cache =
                state_from_row(latest_global.as_ref(), StateAsk { now: ask.now, cold_misses: acc.cold_misses, session_mismatch: latest_session_mismatch });
            out_by_chat.push((
                acc.chat_id.clone(),
                ChatCache {
                    cache,
                    cold_misses: acc.cold_misses as f64,
                    ttl_mismatch: acc.ttl_mismatch_count > 0,
                    ttl_mismatch_count: acc.ttl_mismatch_count as f64,
                    requests: acc.requests as f64,
                    breaks: acc.breaks as f64,
                },
            ));
        }
        ttl_mismatches.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| locale_compare(&a.1, &b.1)));
        CacheUsage {
            cold_misses: total_cold,
            ttl_mismatch_sessions: mismatch_sessions,
            ttl_mismatches: ttl_mismatches.into_iter().map(|(_, _, each)| each).collect(),
            by_chat: out_by_chat,
        }
    }
}
