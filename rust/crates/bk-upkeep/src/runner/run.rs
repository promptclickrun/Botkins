//! Running one pass: the guards, the idempotency check, the lock, the model, the stage and the
//! promote (`runPass`, `stageAndPromote`).

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_memory::guard::OWNER_SCOPE;
use bk_models::usage::day_key;
use tokio_util::sync::CancellationToken;

use super::{Active, UPKEEP_TIMEOUT_MS, Upkeep, state::pass_key};
use crate::{
    clock::most_recent_nightly,
    passes::{Cadence, Ctx, DueCtx, Pass},
    staging::{
        ledger::ledger_has_run_id,
        locks::Locks,
        paths::make_run_id,
        promote::{Outcome, Promote, lock_keys, promote_staged},
        stage::stage_change_set,
    },
};

/// How a pass is asked to run.
#[derive(Default, Clone)]
pub struct RunOptions {
    pub bot_id: Option<String>,
    pub window: Option<String>,
    pub chat_id: Option<String>,
    pub trigger: Option<String>,
    pub force: bool,
}

/// What a promote answers, as the JavaScript's object.
pub fn outcome_value(outcome: &Outcome) -> Value {
    let mut out = json!({"ok": outcome.ok, "status": outcome.status.as_str()});
    if let Some(reason) = &outcome.reason {
        out.put("reason", reason.as_str());
    }
    if let Some(id) = &outcome.promote_id {
        out.put("promoteId", id.as_str());
    }
    if let Some(id) = &outcome.run_id {
        out.put("runId", id.as_str());
    }
    if let Some(row) = &outcome.ledger_row {
        out.put("ledgerRow", row.clone());
    }
    out
}

impl Upkeep {
    /// Stages a change set and promotes it under the locks of its run.
    pub async fn stage_and_promote(&self, change_set: &Value, options: &Promote<'_>, held: bool) -> Result<Outcome> {
        let ws = self.workspace()?;
        let bot = change_set.filled("botId");
        let pass = change_set.text("passId");
        if self.links.policy.enabled() {
            let allowed =
                if pass == Some("hill-climber") { bot.is_some_and(|bot| self.links.policy.allows(&ws.read(), bot)) } else { self.enabled_for(bot, pass) };
            if !allowed {
                return Ok(Outcome { ok: false, status: "stopped".into(), ..Outcome::default() });
            }
        }
        let cx = self.cx(&ws, "");
        let staged = stage_change_set(&cx, change_set)?;
        let promote = Promote {
            now: Some(options.now.unwrap_or_else(|| self.now())),
            added_lines: options.added_lines,
            reject_on_stale: options.reject_on_stale,
            fault: options.fault,
        };
        if held {
            return promote_staged(&cx, &staged.run_dir, &promote);
        }
        let keys = lock_keys(&staged.manifest);
        self.locks.with(&keys, || promote_staged(&cx, &staged.run_dir, &promote)).await
    }

    /// Runs a registered pass for a bot (or the owner), respecting every guard. Gives the JavaScript's answer.
    pub async fn run_pass(self: &Arc<Self>, pass_id: &str, options: RunOptions) -> Result<Value> {
        let Some(pass) = self.pass(pass_id) else { return Err(Error::new(format!("Unknown upkeep pass: {pass_id}"))) };
        let ws = self.workspace()?;
        let now = self.now();
        let bot_id = options.bot_id.clone().filter(|id| !id.is_empty());
        let (zone, today) = {
            let state = ws.read();
            let zone = self.time_zone(&state);
            (zone.clone(), day_key(now, Some(&zone)))
        };
        let scopes: Vec<&'static str> = pass.scopes().to_vec();
        let bot_scoped = scopes.contains(&"bot");
        if bot_scoped {
            let Some(bot) = bot_id.as_deref() else { return Err(Error::new(format!("Pass {pass_id} requires botId."))) };
            let state = ws.read();
            let Some(found) = state.bot(bot) else { return Ok(json!({"ok": false, "skipped": "not-local-bot"})) };
            if !self.is_local_bot(found, "") {
                return Ok(json!({"ok": false, "skipped": "not-local-bot"}));
            }
            if !pass.bot_filter(&state, found) {
                return Ok(json!({"ok": false, "skipped": "filtered-out"}));
            }
        }
        let scope_key = bot_id.clone().unwrap_or_else(|| OWNER_SCOPE.to_owned());
        let window = options.window.clone().unwrap_or_else(|| format!("{today}:{}:{}", pass.cadence().name(), options.chat_id.as_deref().unwrap_or("host")));
        let run_id = make_run_id(pass.id(), &scopes, bot_id.as_deref(), &window);
        let epoch = self.links.policy.epoch();
        let force = options.force;
        let allowed = || self.allowed(epoch, bot_id.as_deref(), pass_id);
        if let Some(skipped) = self.held_back(epoch, bot_id.as_deref(), pass_id, force) {
            return Ok(json!({"ok": false, "skipped": skipped}));
        }
        let dir = ws.dir().to_path_buf();
        if ledger_has_run_id(&dir, &scope_key, &run_id)? {
            return Ok(json!({"ok": true, "skipped": "already-promoted", "runId": run_id}));
        }
        let trigger = options.trigger.clone().unwrap_or_else(|| "scheduled".into());
        let last_run_at = self.saved.lock().last_run(&pass_key(pass_id, &scope_key));
        if !force {
            let due =
                DueCtx { upkeep: self, bot_id: bot_id.as_deref(), chat_id: options.chat_id.as_deref(), now, time_zone: &zone, trigger: &trigger, last_run_at };
            if !pass.due(&due).await? {
                return Ok(json!({"ok": false, "skipped": "not-due"}));
            }
        }

        let cancel = CancellationToken::new();
        if let Some(bot) = bot_id.as_deref() {
            if !allowed() {
                return Ok(json!({"ok": false, "skipped": "disabled"}));
            }
            let ticket = self.next_ticket.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.waiting.lock().insert(ticket, cancel.clone());
            let idle = self.wait_until_bot_idle(bot, &cancel).await;
            self.waiting.lock().remove(&ticket);
            if !idle {
                return Ok(json!({"ok": false, "skipped": "bot-busy"}));
            }
        }

        let mut keys: Vec<String> = Vec::new();
        if bot_scoped && let Some(bot) = bot_id.as_deref() {
            keys.push(format!("bot:{bot}"));
        }
        if scopes.contains(&"owner") {
            keys.push("owner".into());
        }
        let keys = Locks::normalize(&keys);
        let gates = self.locks.take(&keys).await;

        let result = self
            .run_locked(&pass, &ws, &scopes, bot_id.as_deref(), &options, &window, &run_id, &scope_key, &zone, &trigger, epoch, last_run_at, cancel.clone())
            .await;
        drop(gates);
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_locked(
        self: &Arc<Self>,
        pass: &Arc<dyn Pass>,
        ws: &Arc<bk_core::Workspace>,
        scopes: &[&'static str],
        bot_id: Option<&str>,
        options: &RunOptions,
        window: &str,
        run_id: &str,
        scope_key: &str,
        zone: &str,
        trigger: &str,
        epoch: i64,
        last_run_at: i64,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let pass_id = pass.id().to_owned();
        let dir = ws.dir().to_path_buf();
        if let Some(skipped) = self.held_back(epoch, bot_id, &pass_id, options.force) {
            return Ok(json!({"ok": false, "skipped": skipped}));
        }
        if ledger_has_run_id(&dir, scope_key, run_id)? {
            return Ok(json!({"ok": true, "skipped": "already-promoted", "runId": run_id}));
        }
        if let Some(bot) = bot_id {
            self.running_bots.lock().insert(bot.to_owned());
        }
        let started = self.now();
        self.active.lock().push((
            scope_key.to_owned(),
            Active { pass_id: pass_id.clone(), bot_id: bot_id.map(str::to_owned), started_at: started, trigger: trigger.to_owned(), cancel: cancel.clone() },
        ));
        ws.tell(bk_core::Event::Told { name: "upkeep.active", about: json!({"botId": bot_id}) });
        let outcome = self.run_inner(pass, scopes, bot_id, options, window, run_id, scope_key, zone, trigger, epoch, last_run_at, &cancel, started).await;
        if let Some(bot) = bot_id {
            self.running_bots.lock().remove(bot);
        }
        self.active.lock().retain(|(key, entry)| !(key == scope_key && entry.started_at == started && entry.pass_id == pass_id));
        ws.tell(bk_core::Event::Told { name: "upkeep.active", about: json!({"botId": bot_id}) });
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_inner(
        self: &Arc<Self>,
        pass: &Arc<dyn Pass>,
        scopes: &[&'static str],
        bot_id: Option<&str>,
        options: &RunOptions,
        window: &str,
        run_id: &str,
        scope_key: &str,
        zone: &str,
        trigger: &str,
        epoch: i64,
        last_run_at: i64,
        cancel: &CancellationToken,
        started: i64,
    ) -> Result<Value> {
        let pass_id = pass.id().to_owned();
        let allowed = || self.allowed(epoch, bot_id, &pass_id);
        let stopped = || json!({"ok": false, "status": "stopped", "runId": run_id});
        let model = if pass.uses_model() { self.resolve_model(bot_id, pass.as_ref()).await } else { None };
        if cancel.is_cancelled() || !allowed() {
            return Ok(stopped());
        }
        let ctx = Ctx {
            upkeep: self.clone(),
            pass_id: pass_id.clone(),
            bot_id: bot_id.map(str::to_owned),
            chat_id: options.chat_id.clone(),
            run_id: run_id.to_owned(),
            window: window.to_owned(),
            scopes: scopes.to_vec(),
            primary_scope: scope_key.to_owned(),
            model: model.clone(),
            now: self.now(),
            last_run_at,
            time_zone: zone.to_owned(),
            trigger: trigger.to_owned(),
            force: options.force,
            epoch,
            cancel: cancel.clone(),
            cost: parking_lot::Mutex::new(0.0),
        };
        // A pass may take this long, and the person may stop it sooner.
        let limit = cancel.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(UPKEEP_TIMEOUT_MS as u64)).await;
            limit.cancel();
        });
        let ran = pass.run(&ctx).await;
        timer.abort();
        let change_set = match ran {
            Ok(change_set) => change_set,
            Err(error) => {
                if cancel.is_cancelled() || !allowed() {
                    return Ok(stopped());
                }
                return Err(error);
            }
        };
        if cancel.is_cancelled() || !allowed() {
            return Ok(stopped());
        }
        let at = self.now();
        let nightly = (pass.cadence() == Cadence::Nightly).then(|| most_recent_nightly(at, zone).day);
        self.remember(|saved| {
            saved.pass_last_run.insert(pass_key(&pass_id, scope_key), at.into());
            if let Some(day) = nightly {
                saved.night_last_day.insert(pass_key(&pass_id, scope_key), day.into());
            }
        })?;
        let Some(change_set) = change_set.filter(|set| !set.list("targets").is_empty() || !set.list("workspaceOps").is_empty()) else {
            return Ok(json!({"ok": true, "status": "noop", "runId": run_id}));
        };
        let mut full = change_set.clone();
        let cost = ctx.cost();
        let own_cost = change_set.number("cost").filter(|cost| cost.is_finite() && *cost >= 0.0).unwrap_or(0.0);
        let model_id = match &model {
            Some(Value::String(text)) => text.clone(),
            Some(other) => other.filled("id").unwrap_or_default().to_owned(),
            None => String::new(),
        };
        full.put("runId", run_id);
        full.put("passId", pass_id.as_str());
        full.put("scopes", scopes.to_vec());
        full.put("primaryScope", scope_key);
        full.put("botId", bot_id.map_or(Value::Null, Value::from));
        full.put("model", change_set.get("model").cloned().unwrap_or_else(|| model_id.into()));
        full.put("startedAt", started);
        full.put("cost", if cost > 0.0 { cost } else { own_cost });
        let promoted = self.stage_and_promote(&full, &Promote { now: Some(self.now()), ..Promote::default() }, true).await?;
        if allowed() && promoted.ok && promoted.status == "promoted" {
            // Housekeeping after a commit must never undo it.
            if let Err(error) = pass.on_promoted(&ctx, &promoted, &change_set).await {
                tracing::debug!("upkeep housekeeping after {pass_id} failed: {error}");
            }
        }
        Ok(outcome_value(&promoted))
    }

    /// Why a pass may not run now: its switches are off, or the computer is on battery.
    fn held_back(&self, epoch: i64, bot_id: Option<&str>, pass_id: &str, force: bool) -> Option<&'static str> {
        if !self.allowed(epoch, bot_id, pass_id) || (!force && !self.enabled_for(bot_id, Some(pass_id))) {
            return Some("disabled");
        }
        (!force && self.is_on_battery()).then_some("on-battery")
    }

    /// Waits while a bot is busy, up to five minutes. False when it is still busy, or the host is closing.
    pub(crate) async fn wait_until_bot_idle(&self, bot_id: &str, cancel: &CancellationToken) -> bool {
        let Ok(ws) = self.workspace() else { return false };
        let deadline = self.now() + self.options.busy_wait_timeout_ms;
        while self.is_bot_busy(&ws, bot_id) {
            if cancel.is_cancelled() || self.is_closed() || ws.is_closing() || self.now() >= deadline {
                return false;
            }
            tokio::time::sleep(std::time::Duration::from_millis(self.options.busy_poll_ms)).await;
        }
        !cancel.is_cancelled() && !self.is_closed() && !ws.is_closing()
    }
}
