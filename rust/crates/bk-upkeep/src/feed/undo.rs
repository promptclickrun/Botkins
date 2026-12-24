//! Bringing a retired idea back with the inverse its retirement left in the ledger, and what the board asks of upkeep about
//! the votes on cards (`undoRetiredIdea`, `recordBoardRating`, `privateBoardItem` of `feed-upkeep.mjs`).

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, time, uuid};
use bk_memory::guard::scrub_text;
use bk_spaces::hooks::{Hooks, IDEA_DEFAULT_TTL_MS};
use bk_state::State;
use sha2::{Digest, Sha256};

use super::taste::{private_board_item, record_board_rating};
use crate::{
    runner::Upkeep,
    staging::ledger::{append_ledger_row, read_ledger},
};

/// `computeRunId`: the run id of a pass of a bot on a day.
fn run_id(pass_id: &str, scopes: &[&str], bot_id: &str, window: &str) -> String {
    let hex: String =
        Sha256::digest(format!("{pass_id}\n{}\n{bot_id}\n{window}", scopes.join(",")).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    hex.chars().take(24).collect()
}

/// Brings a retired idea back: open again, and not retired again at once. The ledger row of the retirement says what it was before;
/// a later change to the item is refused. The undo is written to the ledger of the bot.
pub fn undo_retired_idea(upkeep: &Upkeep, state: &mut State, id: &str, now: i64, by: Option<&str>) -> Result<()> {
    let Some(item) = state.key("board").as_array().and_then(|items| items.iter().find(|item| item.text("id") == Some(id))).cloned() else {
        return Err(Error::new("Unknown board item."));
    };
    if item.text("status") != Some("retired") {
        return Ok(());
    }
    let bot_id = item.filled("botId").filter(|bot| state.bot(bot).is_some()).map(str::to_owned);
    let dir = upkeep.workspace()?.dir().to_path_buf();
    let mut found: Option<(Value, Value)> = None;
    if let Some(bot) = &bot_id {
        for row in read_ledger(&dir, bot, 0, false)? {
            if row.text("status") == Some("promoted")
                && let Some(op) =
                    row.at("workspaceOps").as_array().and_then(|ops| ops.iter().find(|op| op.text("kind") == Some("board-retire") && op.text("id") == Some(id)))
            {
                found = Some((row.clone(), op.clone()));
                break;
            }
            if row.text("kind") == Some("workspace-op") && row.at("op").text("kind") == Some("board-retire") && row.at("op").text("id") == Some(id) {
                let mut op = json!({"inverse": row.at("inverse").clone()});
                if !row.at("promotedUpdatedAt").is_null() {
                    op["promotedUpdatedAt"] = row.at("promotedUpdatedAt").clone();
                }
                found = Some((row.clone(), op));
                break;
            }
        }
        if let Some((_, op)) = &found
            && !op.at("promotedUpdatedAt").is_null()
            && item.at("updatedAt") != op.at("promotedUpdatedAt")
        {
            return Err(Error::new("A later change touched this item. Undo that first."));
        }
    }

    let (previous_reason, previous_at) = (item.at("retiredReason").clone(), item.at("retiredAt").clone());
    let inverse = found.as_ref().map(|(_, op)| op.at("inverse").clone()).unwrap_or_else(|| json!({"status": "open", "retiredAt": null, "retiredReason": null}));
    let space = item.text("spaceId").map(str::to_owned);
    if let Some(card) = state.key_mut("board").as_array_mut().and_then(|items| items.iter_mut().find(|card| card.text("id") == Some(id))) {
        card.put("status", if json::truthy(inverse.at("status")) { inverse.at("status").clone() } else { json!("open") });
        for key in ["retiredAt", "retiredReason"] {
            if inverse.at(key).is_null() {
                card.drop_field(key);
            } else {
                card.put(key, inverse.at(key).clone());
            }
        }
        // Prevents retiring it again on the next daily pass after an explicit undo.
        if card.at("expiresAt").as_f64().is_some_and(|at| at <= now as f64) {
            card.put("expiresAt", now + IDEA_DEFAULT_TTL_MS);
        }
        if matches!(previous_reason.as_str(), Some("task_done" | "task_cancelled" | "event_passed")) {
            card.put("autoRetirePaused", true);
        }
        match by.filter(|by| !by.is_empty()) {
            Some(by) => card.put("by", by),
            None => card.drop_field("by"),
        }
        card.put("updatedAt", now);
    }
    if let Some(space) = space {
        bk_spaces::spaces::touch(state, &space, now);
    }

    if let Some(bot) = bot_id {
        let row_id = found.as_ref().and_then(|(row, _)| row.filled("promoteId").or_else(|| row.filled("id"))).map(str::to_owned);
        let scopes = ["bot"];
        let window = js::head(&time::iso(now), 10).to_owned();
        let said = scrub_text(&format!("Restored retired idea ({})", previous_reason.as_str().unwrap_or("retired")), false, &[]);
        let run = found.as_ref().and_then(|(row, _)| row.filled("runId")).map_or_else(|| run_id("ideas-retire", &scopes, &bot, &window), str::to_owned);
        let row = json!({
            "promoteId": format!("undo-{}", uuid()),
            "runId": run,
            "passId": "ideas-retire",
            "scopes": scopes,
            "primaryScope": bot.as_str(),
            "botId": bot.as_str(),
            "at": now,
            "model": null,
            "cost": 0,
            "status": "undone",
            "reason": row_id.as_ref().map_or_else(|| "undid retired idea".to_owned(), |row| format!("undid {row}")),
            "changes": [],
            "workspaceOps": [{
                "kind": "board-retire",
                "id": id,
                "promotedUpdatedAt": now,
                "inverse": {"status": "retired", "retiredAt": if previous_at.is_null() { Value::Null } else { previous_at }, "retiredReason": if previous_reason.is_null() { Value::Null } else { previous_reason }},
                "summary": js::head(&said, 140),
            }],
        });
        append_ledger_row(&dir, &bot, &row)?;
    }
    Ok(())
}

/// What the board asks of upkeep: which cards are private, the votes that may train, and bringing an idea back.
/// A host puts these in the answers of its [`Hooks`].
pub struct FeedHooks {
    pub upkeep: Arc<Upkeep>,
}

impl Hooks for FeedHooks {
    fn learning_enabled(&self) -> bool {
        self.upkeep.links.policy.enabled()
    }

    fn private_board_item(&self, state: &State, item: &Value) -> bool {
        private_board_item(&self.upkeep.links, state, item)
    }

    fn record_board_rating(&self, state: &State, item: &Value, person: &str) {
        record_board_rating(&self.upkeep, state, item, person);
    }

    fn undo_retired_idea(&self, state: &mut State, id: &str, now: i64, by: Option<&str>) -> Result<()> {
        undo_retired_idea(&self.upkeep, state, id, now, by)
    }
}
