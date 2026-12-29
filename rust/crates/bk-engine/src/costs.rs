//! What a turn used: its room in the model's window, the state of the prompt cache, and where the
//! wait before its first word went.
//!
//! Follows `metered`, `meterFor`, `recordCacheUsage`, `recordCacheBreak`, `previewCacheFollowUp`,
//! `recordCacheWarming` and `recordTiming` in desktop/desktop/workspace.mjs, and turn-timing.mjs.

use std::{collections::HashSet, io::Write, sync::Arc};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{Turn, Workspace};
use bk_models::cache_windows::{
    BreakAsk, CacheRequest, CacheRow, CacheStore, FollowUpAsk, Scope, WarmingAsk, WindowTotals, aggregate_totals, is_same_model_family,
};
use bk_state::{State, Store};
use bk_talk::tool_schema_size::{ContextBreakdown, enrich_usage_breakdown};

use crate::{TurnEngine, holder::HARNESS};

/// The phases of a turn's start, in the order it reaches them.
const PHASES: [&str; 20] = [
    "modelChecked",
    "holderReady",
    "mcp",
    "sourcesReady",
    "toolsListed",
    "toolsPrepared",
    "promptReady",
    "specReady",
    "opening",
    "opened",
    "sent",
    "host",
    "session",
    "historyRequested",
    "historyReceived",
    "contextReady",
    "request",
    "response",
    "firstToken",
    "firstText",
];

/// The cache windows in the workspace's database.
pub(crate) struct CacheTable(Arc<Store>);

/// The table's columns, in the order a row is written.
const COLUMNS: [&str; 21] = [
    "chat_id",
    "session_id",
    "run_id",
    "provider",
    "model",
    "harness",
    "at",
    "ttl_requested_ms",
    "ttl_observed",
    "write_tokens",
    "write_1h_tokens",
    "read_tokens",
    "input_tokens",
    "expires_at",
    "event_kind",
    "break_reason",
    "cold_miss",
    "ttl_mismatch",
    "estimated",
    "tool_set_hash",
    "scope",
];

impl CacheTable {
    pub fn new(store: &Arc<Store>) -> Self {
        Self(store.clone())
    }

    fn rows(&self, rest: &str, params: &[Value]) -> Vec<CacheRow> {
        let sql = format!("SELECT {} FROM cache_windows {rest}", COLUMNS.join(", "));
        let rows = self.0.query(&sql, params).unwrap_or_else(|error| {
            tracing::warn!("The cache windows can't be read: {error}");
            Vec::new()
        });
        rows.into_iter().map(|row| CacheRow::from_json(&Value::Object(COLUMNS.iter().map(|name| (*name).to_owned()).zip(row).collect()))).collect()
    }
}

impl CacheStore for CacheTable {
    fn latest_main(&self, chat: &str) -> Option<CacheRow> {
        self.rows("WHERE chat_id = ? AND scope = 'main' ORDER BY at DESC, rowid DESC LIMIT 1", &[chat.into()]).into_iter().next()
    }

    fn latest_prefix(&self, chat: &str, provider: &str, model: &str, scope: Scope) -> Option<CacheRow> {
        let rest = "WHERE chat_id = ? AND provider = ? AND model = ? AND scope = ? AND event_kind = 'request' ORDER BY at DESC, rowid DESC LIMIT 1";
        self.rows(rest, &[chat.into(), provider.into(), model.into(), scope.as_str().into()]).into_iter().next()
    }

    fn latest_break(&self, chat: &str) -> Option<CacheRow> {
        self.rows("WHERE chat_id = ? AND scope = 'main' AND event_kind = 'break' ORDER BY at DESC, rowid DESC LIMIT 1", &[chat.into()]).into_iter().next()
    }

    fn has_session_ttl_mismatch(&self, chat: &str, session: Option<&str>) -> bool {
        let rest = "WHERE chat_id = ? AND COALESCE(session_id, '') = COALESCE(?, '') AND scope = 'main' AND ttl_mismatch = 1 LIMIT 1";
        !self.rows(rest, &[chat.into(), session.map_or(Value::Null, Value::from)]).is_empty()
    }

    fn insert(&mut self, row: CacheRow) {
        let marks = vec!["?"; COLUMNS.len()].join(", ");
        let sql = format!("INSERT OR REPLACE INTO cache_windows ({}) VALUES ({marks})", COLUMNS.join(", "));
        let row = row.to_json();
        let values: Vec<Value> = COLUMNS.iter().map(|name| row.at(name).clone()).collect();
        if let Err(error) = self.0.execute(&sql, &values) {
            tracing::warn!("A cache window can't be kept: {error}");
        }
    }

    fn list(&self, chat: &str, limit: usize) -> Vec<CacheRow> {
        self.rows("WHERE chat_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", &[chat.into(), i64::try_from(limit).unwrap_or(i64::MAX).into()])
    }

    fn list_since(&self, from: i64, to: i64) -> Vec<CacheRow> {
        self.rows("WHERE at >= ? AND at <= ? ORDER BY at ASC, rowid ASC", &[from.into(), to.into()])
    }

    fn totals(&self, from: i64, to: i64, chats: Option<&HashSet<String>>, harness: Option<&str>) -> Vec<WindowTotals> {
        aggregate_totals(self.list_since(from, to), chats, harness)
    }

    fn prune_before(&mut self, cutoff: i64, limit: Option<usize>) -> usize {
        let limit = limit.map_or(i64::MAX, |limit| i64::try_from(limit).unwrap_or(i64::MAX));
        let sql = "DELETE FROM cache_windows WHERE rowid IN (SELECT rowid FROM cache_windows WHERE at < ? ORDER BY at LIMIT ?)";
        self.0.execute(sql, &[cutoff.into(), limit.into()]).unwrap_or(0)
    }
}

impl TurnEngine {
    // ── the wait before the first word ──────────────────────────────────────────────────────────

    pub(crate) fn start_clock(&self, turn: &Turn) {
        let mut state = turn.state();
        if !state.more.has("clock") {
            state.more.put("clock", json!({"start": now_ms(), "phases": {}}));
        }
    }

    /// Notes the first time a turn reaches a phase.
    pub(crate) fn mark_time(&self, turn: &Turn, phase: &'static str) {
        crate::outcomes::mark(turn, phase);
        self.mark_time_at(turn, phase, now_ms());
    }

    fn mark_time_at(&self, turn: &Turn, phase: &str, at: i64) {
        let mut state = turn.state();
        let Some(start) = state.more.at("clock").whole("start").filter(|start| at >= *start && PHASES.contains(&phase)) else { return };
        let phases = state.more.object_mut("clock").object_mut("phases");
        if !phases.contains_key(phase) {
            phases.put(phase, at - start);
        }
    }

    /// The phases the harness reached, each with the time it did.
    pub(crate) fn merge_times(&self, turn: &Turn, reported: &Value) {
        for (phase, at) in reported.as_object().into_iter().flatten() {
            if let Some(at) = at.as_f64() {
                self.mark_time_at(turn, phase, at as i64);
            }
        }
    }

    /// Keeps where the wait went with the run, and as a line in the day's file.
    pub(crate) fn record_timing(&self, ws: &Workspace, turn: &Arc<Turn>) {
        let (clock, resumed) = {
            let state = turn.state();
            (state.more.at("clock").clone(), state.more.at("resumed").clone())
        };
        let reached = clock.at("phases");
        let phases: Map = PHASES.iter().filter(|phase| reached.has(phase)).map(|phase| ((*phase).to_owned(), reached.at(phase).clone())).collect();
        let Some(start) = clock.whole("start").filter(|_| !phases.is_empty()) else { return };
        let mut entry = {
            let mut state = ws.write();
            turn.change_run(&mut state, |run| run.extra.put("timing", Value::Object(phases.clone())));
            let group = state.chat(&turn.chat_id).is_some_and(bk_core::rules::is_group);
            let Some(run) = state.run(&turn.run_id) else { return };
            let kind = if !run.extra.at("scheduleId").is_null() {
                "routine"
            } else if run.task_id.is_some() {
                "task"
            } else if run.panel_id.is_some() {
                "panel"
            } else if run.workflow_run_id.is_some() {
                "workflow"
            } else if group {
                "group"
            } else {
                "chat"
            };
            let model = run.model.clone().unwrap_or_default();
            let usage = run.usage.clone().unwrap_or_default();
            let nullable = |value: &Value| value.clone();
            json!({
                "start": start, "run": run.id, "chat": turn.chat_id, "bot": turn.bot_id,
                "harness": if model.at("harness").is_null() { json!(HARNESS) } else { model.at("harness").clone() }, "model": nullable(model.at("model")),
                "kind": kind, "resumed": resumed, "cacheRead": nullable(usage.at("cacheRead")), "input": nullable(usage.at("input")),
                "firstPromptTokens": bk_models::usage::first_prompt_tokens(run), "toolSchemaTokens": nullable(run.extra.at("toolSchema").at("tokens")), "phases": phases,
            })
        };
        if let Some(summary) = crate::outcomes::finish(ws, turn) {
            entry.put("outcome", summary);
        }
        // A line that can't be written never fails a turn.
        let dir = ws.dir().join("spans");
        let day = bk_base::time::iso(start);
        let file = dir.join(format!("turn-timing-{}.jsonl", js::head(&day, 10)));
        let _ = std::fs::create_dir_all(&dir)
            .and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(file))
            .and_then(|mut file| file.write_all(format!("{}\n", js::stringify(&entry)).as_bytes()));
    }

    /// Keeps how large the tools of the turn's first request really were.
    pub(crate) fn record_tool_schema(&self, ws: &Workspace, turn: &Turn, data: &Value) {
        if !data.has("toolSchema") {
            return;
        }
        let measured = data.at("toolSchema");
        let value = bk_talk::tool_schema_size::tool_schema_field(measured);
        // Null says that a request went out without tools. No field says nothing.
        if turn.state().more.truthy("toolSchemaRecorded") || (value.is_none() && !measured.is_null()) {
            return;
        }
        turn.state().more.put("toolSchemaRecorded", true);
        let Some(value) = value else { return };
        turn.change_run(&mut ws.write(), |run| {
            let mut schema = value.to_json();
            schema.set("loading", run.extra.filled("toolLoading").map(str::to_owned));
            run.extra.put("toolSchema", schema);
        });
    }

    // ── the room in the window ──────────────────────────────────────────────────────────────────

    /// A report of how full the window is, counted to the limit the model's own plan states.
    pub(crate) fn metered(&self, turn: &Turn, choice: Option<&Map>, data: &Value) -> Value {
        let mut data = data.clone();
        let nothing = ["systemTokens", "toolDefinitionsTokens", "subagentDefinitionsTokens"].iter().all(|key| !data.has(key));
        if nothing
            && data.number("currentTokens").is_some_and(|tokens| tokens > 0.0)
            && let Some(estimate) = turn.parts.get::<ContextBreakdown>()
        {
            data = enrich_usage_breakdown(&data, Some(&estimate));
        }
        let limit = choice.and_then(|choice| self.known(choice)).and_then(|model| bk_models::details::meter_limit(&model));
        if let Some(limit) = limit {
            data.put("tokenLimit", bk_base::json::number(limit));
        }
        data
    }

    /// The meter a model sees with its turn: what the chat cost before, and the room it has.
    pub(crate) fn meter_for(&self, ws: &Workspace, turn: &Turn) -> Option<Value> {
        let state = ws.read();
        let settings = state.settings();
        let run = state.run(&turn.run_id)?;
        let chat = state.chat(&turn.chat_id)?;
        let setting = settings.text("modelMeter").unwrap_or("auto");
        let choice = run.model.clone().or_else(|| self.effective_model(ws, &state, chat).as_object().cloned()).unwrap_or_default();
        let known = if setting == "off" { None } else { self.known(&choice) };
        let on = match setting {
            "on" => true,
            "off" => false,
            _ => known.as_ref().is_some_and(|model| model.yes("frontier") || model.texts("efforts").iter().any(|effort| matches!(*effort, "xhigh" | "max"))),
        };
        if !on {
            let mut meter = json!({"on": false});
            meter.set("provider", choice.text("provider"));
            meter.set("cache", Some(chat.extra.at("context").at("cache").clone()).filter(|cache| !cache.is_null()));
            return Some(meter);
        }
        let (mut spent, mut priced) = (0.0, true);
        for other in state.runs().iter().filter(|other| other.chat_id == chat.id && other.id != run.id && !other.is_working() && other.usage.is_some()) {
            match bk_models::usage::run_api_cost(other) {
                Some(cost) => spent += cost,
                None => priced = false,
            }
        }
        let mut meter = Map::new();
        meter.put("on", true);
        meter.put("chatApi", bk_base::json::number(js::round(spent * 1e9) / 1e9));
        meter.put("chatPriced", priced);
        meter.set("provider", choice.filled("provider"));
        meter.put("cacheRetention", if settings.no("longPromptCache") { "short" } else { "long" });
        let cache = self.caches.lock().chat_state(&chat.id, now_ms());
        meter.set("cache", Some(cache).filter(bk_base::json::truthy));
        meter.set("speed", choice.filled("speed"));
        meter.set("contextLimit", known.and_then(|model| bk_models::details::meter_limit(&model)).map(bk_base::json::number));
        meter.put("pricesDir", ws.dir().join("pricing").to_string_lossy().into_owned());
        meter.set("overrides", settings.at("pricing").object("overrides").filter(|overrides| !overrides.is_empty()).cloned().map(Value::Object));
        Some(Value::Object(meter))
    }

    // ── the prompt cache ────────────────────────────────────────────────────────────────────────

    /// Writes a turn's requests in the record of cache windows, and shows how the chat's stands.
    pub(crate) fn record_cache_usage(&self, ws: &Workspace, turn: &Turn, data: &Value, agent: Option<&str>) {
        if agent.is_some() || !data.is_object() {
            return;
        }
        let more = turn.state().more.clone();
        let mut state = ws.write();
        let Some(chat) = state.chat(&turn.chat_id).filter(|chat| !chat.extra.truthy("temporary") && !chat.extra.truthy("helper")) else { return };
        let run = state.run(&turn.run_id);
        let route = more.at("route").at("choice");
        let choice = run.and_then(|run| run.model.clone()).or_else(|| route.as_object().cloned()).unwrap_or_default();
        let provider = choice.text("provider").unwrap_or(HARNESS);
        let session = more.text("cacheSessionId").map_or_else(|| chat.session_id.clone().unwrap_or_else(|| chat.id.clone()), str::to_owned);
        let retention = more.text("cacheRetention").unwrap_or(if state.settings().no("longPromptCache") { "short" } else { "long" });
        let selected = choice.filled("model").filter(|model| !matches!(*model, "auto" | "default"));
        let primary = selected.or_else(|| data.text("resolvedModel")).or_else(|| data.text("model"));
        let rows = Some(data.list("requests")).filter(|rows| !rows.is_empty()).map_or_else(|| vec![data.clone()], <[Value]>::to_vec);
        let offset = data.at("requestOffset").as_u64().unwrap_or_default();
        let many = rows.len() > 1 || offset > 0;
        let requests: Vec<CacheRequest> = rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.is_object())
            .map(|(at, row)| {
                let model = [row.text("resolvedModel"), row.text("model"), data.text("resolvedModel"), data.text("model"), choice.text("model")].into_iter().flatten().next().unwrap_or("unknown");
                let aux = row.truthy("agentId") || row.truthy("agent") || primary.is_some_and(|primary| !is_same_model_family(model, primary));
                let mut request = json!({
                    "chatId": chat.id, "sessionId": session, "runId": if many { format!("{}#{}", turn.run_id, offset.saturating_add(at as u64)) } else { turn.run_id.clone() }, "provider": provider,
                    "model": model, "harness": choice.text("harness").unwrap_or(HARNESS), "api": "", "scope": if aux { "aux" } else { "main" }, "primaryModel": primary,
                    "at": row.number("at").or_else(|| data.number("at")).unwrap_or_else(|| now_ms() as f64),
                    "cacheRetention": if aux { Value::Null } else { retention.into() }, "toolSetHash": if aux { Value::Null } else { more.at("toolSetHash").clone() },
                    "writeTokens": row.at("cacheWriteTokens"), "write1hTokens": row.at("cacheWrite1hTokens"), "readTokens": row.at("cacheReadTokens"), "inputTokens": row.at("inputTokens"),
                });
                let asked = if row.has("ttlRequestedMs") { Some(row.at("ttlRequestedMs")) } else { data.has("ttlRequestedMs").then(|| data.at("ttlRequestedMs")).filter(|_| !aux) };
                request.set("ttlRequestedMs", asked.cloned());
                CacheRequest::from_json(&request)
            })
            .collect();
        let Some(cache) = self.caches.lock().record_batch(&requests, now_ms()) else { return };
        turn.state().live.cache_state = Some(cache.clone());
        show_cache(&mut state, &turn.chat_id, cache);
    }

    /// Notes that the start of a chat's prompt is no longer the one its cache holds.
    pub(crate) fn break_cache(&self, ws: &Workspace, state: &mut State, id: &str, reason: &str, choice: &Value) {
        let Some(chat) = state.chat(id).filter(|chat| !chat.extra.truthy("temporary") && !chat.extra.truthy("helper")) else { return };
        let current = self.effective_model(ws, state, chat);
        let pick = |key: &str| choice.text(key).or_else(|| current.text(key)).map(str::to_owned);
        let ask = BreakAsk {
            chat_id: id.to_owned(),
            session_id: Some(chat.session_id.clone().unwrap_or_else(|| id.to_owned())),
            provider: pick("provider").or_else(|| Some("unknown".into())),
            model: pick("model").or_else(|| Some("unknown".into())),
            harness: current.text("harness").map(str::to_owned),
            reason: reason.to_owned(),
            at: Some(now_ms() as f64),
            ..BreakAsk::default()
        };
        if let Some(cache) = self.caches.lock().record_break(&ask, now_ms()) {
            show_cache(state, id, cache);
        }
    }

    pub(crate) fn note_cache_break(&self, ws: &Workspace, turn: &Turn, reason: &str) {
        let choice = turn.state().more.at("route").at("choice").clone();
        self.break_cache(ws, &mut ws.write(), &turn.chat_id, reason, &choice);
    }

    /// Whether the model's cache of a chat's session ran out for sure: the provider says how long it lasts, and the last
    /// request was longer ago.
    pub(crate) fn cache_is_gone(&self, chat: &str, session: &str) -> bool {
        let last = self.caches.lock().store.latest_main(chat);
        last.is_some_and(|row| row.session_id.as_deref() == Some(session) && !row.estimated && row.expires_at.is_some_and(|expires| now_ms() >= expires))
    }

    /// The session summarized its own conversation: its next turn begins from the current prompt, unless the harness
    /// says that a request of this turn did already ([`bk_proto::session::PROMPT_RENEWED`]).
    pub(crate) fn compacted(&self, ws: &Workspace, turn: &Turn, open: &crate::harness::Open) {
        self.records().stale(&format!("{HARNESS}:{}", open.id));
        self.note_cache_break(ws, turn, "compaction");
    }

    /// An accepted message moves the time the cache lasts while the model still answers.
    pub(crate) fn preview_cache(&self, ws: &Workspace, turn: &Turn) {
        let (more, last) = {
            let state = turn.state();
            (state.more.clone(), state.more.at("lastUsageInfo").at("cache").clone())
        };
        let (base, choice) = {
            let state = ws.read();
            let Some(chat) = state.chat(&turn.chat_id) else { return };
            let Some(run) = state.run(&turn.run_id) else { return };
            let background = run.panel_id.is_some() || run.task_id.is_some() || !run.extra.at("scheduleId").is_null() || run.extra.truthy("reaction");
            let base = chat.extra.at("context").at("cache").clone();
            if background || !base.truthy("expiresAt") || !turn.is_live() {
                return;
            }
            (base, run.model.clone().or_else(|| more.at("route").at("choice").as_object().cloned()).unwrap_or_default())
        };
        let live = (last == base).then_some(&base);
        let ask = FollowUpAsk {
            chat_id: &turn.chat_id,
            session_id: more.text("cacheSessionId"),
            tool_set_hash: more.text("toolSetHash"),
            provider: choice.text("provider").unwrap_or(HARNESS),
            model: choice.text("model").unwrap_or_default(),
            live,
        };
        let refresh = self.caches.lock().preview_follow_up(&ask, now_ms());
        let preview = refresh.map(|refresh| {
            let mut cache = base.clone();
            if let (Some(cache), Some(refresh)) = (cache.as_object_mut(), refresh.as_object()) {
                cache.extend(refresh.clone());
            }
            json!({"base": base, "cache": cache})
        });
        turn.state().more.set("cachePreview", preview);
        ws.mark("live");
    }

    /// An idle session's cache was kept warm.
    pub(crate) fn cache_warmed(&self, ws: &Workspace, params: &Value) {
        let session = params.text("sessionId").unwrap_or_default();
        let usage = params.at("usage");
        let mut state = ws.write();
        if ws.is_closing() || !state.settings().truthy("cacheWarming") {
            return;
        }
        let of = |chat: &&bk_state::Chat| {
            chat.session_id.as_deref().unwrap_or(&chat.id) == session || chat.extra.at("sessions").at(HARNESS).text("ref") == Some(session)
        };
        let Some(chat) =
            state.chats().iter().find(of).filter(|chat| chat.extra.at("context").is_object() && !chat.extra.truthy("restartSession") && !chat.is_archived())
        else {
            return;
        };
        let id = chat.id.clone();
        if ws.active.has(&id) {
            return;
        }
        let number = |key: &str| usage.number(key).unwrap_or(0.0);
        let ask = WarmingAsk {
            chat_id: id.clone(),
            session_id: session.to_owned(),
            model: usage.text("model").unwrap_or_default().to_owned(),
            at: usage.number("at").unwrap_or_else(|| now_ms() as f64),
            read_tokens: number("readTokens"),
            write_tokens: number("writeTokens"),
            write_1h_tokens: number("write1hTokens"),
            input_tokens: number("inputTokens"),
        };
        if let Some(cache) = self.caches.lock().record_warming(&ask, now_ms()) {
            show_cache(&mut state, &id, cache);
        }
    }
}

/// Shows how a chat's cache stands with how full its window is.
fn show_cache(state: &mut State, id: &str, cache: Value) {
    if let Some(chat) = state.chat_mut(id).filter(|chat| chat.extra.at("context").is_object()) {
        let context = chat.extra.object_mut("context");
        context.put("cache", cache);
        context.put("updatedAt", now_ms());
    }
}
