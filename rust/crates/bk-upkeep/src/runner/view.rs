//! What the Learning inspector shows and does: the recent runs, and undo (`view`, `undo`, `_allScopes`).

use std::collections::HashSet;

use bk_base::{Error, Json, JsonMut, Result, Value, json, time::iso};
use bk_memory::guard::OWNER_SCOPE;
use bk_models::usage::day_key;

use super::{QUIET_MAX_RUNS_PER_DAY, Upkeep, state::pass_key};
use crate::staging::{
    codes::{controlled_status_summary, sanitize_rejection_code},
    ledger::read_ledger,
    undo::undo_promote,
};

fn to_ms(value: &Value) -> i64 {
    match value {
        Value::Number(_) => value.as_f64().filter(|n| n.is_finite()).map_or(0, |n| n as i64),
        Value::String(text) => bk_base::time::parse(text).unwrap_or(0),
        _ => 0,
    }
}

impl Upkeep {
    /// Every scope that has a ledger: the owner's, each bot's, and each folder of memory.
    pub fn all_scopes(&self) -> Vec<String> {
        let mut scopes = vec![OWNER_SCOPE.to_owned()];
        let Ok(ws) = self.workspace() else { return scopes };
        for bot in ws.read().bots() {
            if !bot.id.is_empty() && !scopes.contains(&bot.id) {
                scopes.push(bot.id.clone());
            }
        }
        if let Ok(read) = std::fs::read_dir(ws.dir().join("memory")) {
            let mut names: Vec<String> = read
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .filter(|name| !name.starts_with('.'))
                .collect();
            names.sort();
            for name in names {
                if !scopes.contains(&name) {
                    scopes.push(name);
                }
            }
        }
        scopes
    }

    /// Recent runs and status of a bot, or merged over every scope of the host when there is none.
    pub fn view(&self, bot_id: Option<&str>, limit: usize) -> Result<Value> {
        let ws = self.workspace()?;
        let bot_id = bot_id.filter(|id| !id.is_empty());
        let scope = bot_id.unwrap_or(OWNER_SCOPE).to_owned();
        let now = self.now();
        let (zone, enabled, global, bot_on, upkeep_model, spend) = {
            let state = ws.read();
            (
                self.time_zone(&state),
                self.enabled_in(&state, bot_id, None),
                self.global_enabled(&state),
                bot_id.map_or_else(|| self.global_enabled(&state), |bot| self.bot_enabled(&state, bot)),
                state.settings().get("upkeepModel").cloned().unwrap_or(Value::Null),
                self.daily_spend_usd(&state, bot_id, now),
            )
        };
        let today = day_key(now, Some(&zone));
        let dir = ws.dir();
        let rows: Vec<Value> = if bot_id.is_some() {
            read_ledger(dir, &scope, 0, false)?
        } else {
            let mut seen = HashSet::new();
            let mut rows = Vec::new();
            for each in self.all_scopes() {
                for row in read_ledger(dir, &each, 0, false)? {
                    let id = row.get("promoteId").filter(|id| !id.is_null()).or_else(|| row.get("runId")).map(bk_base::js::string).unwrap_or_default();
                    if seen.insert(format!("{id}:{}", row.text("status").unwrap_or_default())) {
                        rows.push(row);
                    }
                }
            }
            rows.sort_by_key(|row| std::cmp::Reverse(to_ms(row.at("at"))));
            rows
        };
        let undone: HashSet<&str> = rows.iter().filter(|row| row.text("status") == Some("undone")).filter_map(|row| row.filled("undonePromoteId")).collect();
        let runs: Vec<Value> = rows
            .iter()
            .take(limit)
            .map(|row| {
                let status = row.text("status").unwrap_or_default();
                let suppressed = status != "promoted" && status != "undone";
                let reason = row.filled("reason").map(sanitize_rejection_code);
                let summary = if suppressed {
                    controlled_status_summary(status, reason.as_deref().unwrap_or(""), row.list("targets").len() as i64, row.list("workspaceOps").len() as i64)
                } else {
                    row.get("summary").filter(|summary| !summary.is_null()).map(bk_base::js::string).unwrap_or_default()
                };
                let is_undone = status == "promoted" && row.filled("promoteId").is_some_and(|id| undone.contains(id));
                let at = to_ms(row.at("at"));
                let mut out = json!({
                    "promoteId": row.at("promoteId"),
                    "runId": row.at("runId"),
                    "passId": row.at("passId"),
                    "botId": row.get("botId").cloned().unwrap_or(Value::Null),
                    "scope": row.get("primaryScope").filter(|scope| !scope.is_null()).cloned().unwrap_or_else(|| scope.as_str().into()),
                    "at": iso(if at != 0 { at } else { now }),
                    "status": status,
                    "reason": reason,
                    "summary": summary,
                    "model": row.get("model").filter(|model| !model.is_null()).cloned().unwrap_or_else(|| "".into()),
                    "cost": row.number("cost").filter(|cost| cost.is_finite()).unwrap_or(0.0),
                    "recovered": bk_base::json::truthy(row.at("recovered")),
                    "undone": is_undone,
                    "canUndo": status == "promoted" && !is_undone,
                });
                out.put("changes", if suppressed || !row.at("changes").is_array() { json!([]) } else { row.at("changes").clone() });
                let targets: Vec<Value> = if suppressed {
                    Vec::new()
                } else {
                    row.list("targets")
                        .iter()
                        .map(|target| json!({"path": target.at("path"), "op": target.at("op"), "created": bk_base::json::truthy(target.at("created"))}))
                        .collect()
                };
                out.put("targets", targets);
                out
            })
            .collect();
        let active = {
            let held = self.active.lock();
            if bot_id.is_some() {
                held.iter().find(|(key, _)| *key == scope).map(|(_, entry)| entry.clone())
            } else {
                held.first().map(|(_, entry)| entry.clone())
            }
        };
        let (quiet_count, _) = {
            let saved = self.saved.lock();
            let record = bot_id.and_then(|bot| saved.quiet_runs.get(bot)).filter(|record| record.text("day") == Some(today.as_str()));
            (record.and_then(|record| record.number("count")).unwrap_or(0.0), ())
        };
        let state = ws.read();
        let passes: Vec<Value> = self
            .passes()
            .iter()
            .map(|pass| {
                let last = self.saved.lock().last_run(&pass_key(pass.id(), &scope));
                json!({
                    "id": pass.id(),
                    "scopes": pass.scopes(),
                    "cadence": pass.cadence().name(),
                    "enabled": self.pass_enabled_for(&state, bot_id, Some(pass.id())),
                    "lastRun": if last > 0 { Value::from(iso(last)) } else { Value::Null },
                })
            })
            .collect();
        Ok(json!({
            "scope": scope.as_str(),
            "botId": bot_id,
            "enabled": enabled,
            "globalEnabled": global,
            "botEnabled": bot_on,
            "onBattery": self.is_on_battery(),
            "running": active.is_some(),
            "activePass": active.map(|entry| json!({"passId": entry.pass_id, "botId": entry.bot_id, "startedAt": iso(if entry.started_at != 0 { entry.started_at } else { now }), "trigger": entry.trigger})),
            "dailySpendUsd": spend,
            "quietRunsToday": quiet_count,
            "quietMaxPerDay": QUIET_MAX_RUNS_PER_DAY,
            "upkeepModel": upkeep_model,
            "passes": passes,
            "runs": runs,
        }))
    }

    /// Undoes a promoted run. With one argument it is the promote id, and its scope is found; with two, the scope first.
    pub async fn undo(&self, first: &Value, second: Option<&Value>) -> Result<Value> {
        let ws = self.workspace()?;
        let (scope, promote_id): (String, Value) = match second {
            Some(promote_id) => (first.as_str().filter(|scope| !scope.is_empty()).unwrap_or(OWNER_SCOPE).to_owned(), promote_id.clone()),
            None => {
                let Some(id) = first.as_str().filter(|id| !id.is_empty()) else { return Err(Error::new("Give the promoteId to undo.")) };
                let mut found = None;
                for candidate in self.all_scopes() {
                    let rows = read_ledger(ws.dir(), &candidate, 0, true)?;
                    if let Some(row) = rows.iter().find(|row| row.text("promoteId") == Some(id) && row.text("status") == Some("promoted")) {
                        found = Some(row.filled("primaryScope").unwrap_or(&candidate).to_owned());
                        break;
                    }
                }
                let Some(scope) = found else { return Err(Error::new(format!("No promoted upkeep change found for {id}."))) };
                (scope, first.clone())
            }
        };
        let cx = self.cx(&ws, "");
        undo_promote(&cx, &self.locks, Some(&scope), &promote_id, self.now()).await
    }
}
