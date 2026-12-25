//! Bringing a retired idea back with the inverse its retirement left in the ledger, and what the board asks of upkeep about
//! the votes on cards (`undoRetiredIdea`, `recordBoardRating`, `privateBoardItem` of `feed-upkeep.mjs`).

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, json::by_id, time, uuid};
use bk_memory::guard::scrub_text;
use bk_spaces::hooks::{Hooks, IDEA_DEFAULT_TTL_MS, Returning};
use bk_state::State;
use sha2::{Digest, Sha256};

use super::taste::{private_board_item, record_board_rating};
use crate::{
    runner::Upkeep,
    staging::{
        ledger::read_ledger,
        paths::{Stamp, ledger_file},
        ready::Ready,
    },
};

/// `computeRunId`: the run id of a pass of a bot on a day.
fn run_id(pass_id: &str, scopes: &[&str], bot_id: &str, window: &str) -> String {
    let hex: String =
        Sha256::digest(format!("{pass_id}\n{}\n{bot_id}\n{window}", scopes.join(",")).as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    hex.chars().take(24).collect()
}

/// What the ledger of a bot says of an idea.
struct Entry {
    bot: String,
    /// How the ledger was when it was read.
    ledger: Option<Stamp>,
    /// The row of the retirement, and in it what the idea was before.
    retirement: Option<(Value, Value)>,
}

impl Entry {
    fn find(dir: &Path, bot: &str, id: &str) -> Result<Self> {
        let ledger = Stamp::of(&ledger_file(dir, bot, false)?);
        let retires = |op: &Value| op.text("kind") == Some("board-retire") && op.text("id") == Some(id);
        let retirement = read_ledger(dir, bot, 0, false)?.into_iter().find_map(|row| {
            let op = if row.text("status") == Some("promoted")
                && let Some(op) = row.list("workspaceOps").iter().find(|op| retires(op))
            {
                op.clone()
            } else if row.text("kind") == Some("workspace-op") && retires(row.at("op")) {
                json!({"inverse": row.at("inverse"), "promotedUpdatedAt": row.at("promotedUpdatedAt")})
            } else {
                return None;
            };
            Some((row, op))
        });
        Ok(Self { bot: bot.to_owned(), ledger, retirement })
    }
}

/// How an idea comes back.
struct Change {
    inverse: Value,
    /// The bot in whose ledger it is noted, and the row.
    noted: Option<(String, Value)>,
}

/// A retired idea on its way back: open again, and not retired again at once. The ledger row of the retirement says what it was
/// before; a later change to the item is refused. The undo is written to the ledger of the bot.
///
/// Everyone waits for who has the state, and a ledger has up to a megabyte: it is read, and written with its new row beside its
/// place, before that. With the state the ledger is read again only when somebody wrote it in between.
struct Back {
    dir: PathBuf,
    id: String,
    now: i64,
    by: Option<String>,
    /// The id of the new row.
    undo: String,
    entry: Option<Entry>,
    ready: Ready,
}

impl Back {
    fn new(dir: PathBuf, state: &State, id: &str, now: i64, by: Option<&str>) -> Result<Self> {
        let undo = format!("undo-{}", uuid());
        let ready = Ready::new(&dir, &undo);
        let mut back = Self { dir, id: id.to_owned(), now, by: by.map(str::to_owned), undo, entry: None, ready };
        if let Some(Change { noted: Some((bot, row)), .. }) = back.plan(state)? {
            back.ready.make_row(&bot, &row);
        }
        Ok(back)
    }

    /// How the idea comes back as things are now. None when it isn't retired.
    fn plan(&mut self, state: &State) -> Result<Option<Change>> {
        let Some(item) = state.key("board").as_array().and_then(|items| by_id(items, &self.id)) else {
            return Err(Error::new("Unknown board item."));
        };
        if item.text("status") != Some("retired") {
            return Ok(None);
        }
        let open = || json!({"status": "open", "retiredAt": null, "retiredReason": null});
        let Some(bot) = item.filled("botId").filter(|bot| state.bot(bot).is_some()) else {
            return Ok(Some(Change { inverse: open(), noted: None }));
        };
        let entry = match self.entry.take() {
            Some(entry) if entry.bot == bot && entry.ledger == Stamp::of(&ledger_file(&self.dir, bot, false)?) => entry,
            _ => Entry::find(&self.dir, bot, &self.id)?,
        };
        let entry = self.entry.insert(entry);
        let (retired, op) = entry.retirement.as_ref().map_or((&Value::Null, &Value::Null), |(row, op)| (row, op));
        if !op.at("promotedUpdatedAt").is_null() && item.at("updatedAt") != op.at("promotedUpdatedAt") {
            return Err(Error::new("A later change touched this item. Undo that first."));
        }
        let said = scrub_text(&format!("Restored retired idea ({})", item.text("retiredReason").unwrap_or("retired")), false, &[]);
        let scopes = ["bot"];
        let run = retired.filled("runId").map_or_else(|| run_id("ideas-retire", &scopes, bot, js::head(&time::iso(self.now), 10)), str::to_owned);
        let row = json!({
            "promoteId": self.undo,
            "runId": run,
            "passId": "ideas-retire",
            "scopes": scopes,
            "primaryScope": bot,
            "botId": bot,
            "at": self.now,
            "model": null,
            "cost": 0,
            "status": "undone",
            "reason": retired.filled("promoteId").or_else(|| retired.filled("id")).map_or_else(|| "undid retired idea".to_owned(), |row| format!("undid {row}")),
            "changes": [],
            "workspaceOps": [{
                "kind": "board-retire",
                "id": self.id,
                "promotedUpdatedAt": self.now,
                "inverse": {"status": "retired", "retiredAt": item.at("retiredAt"), "retiredReason": item.at("retiredReason")},
                "summary": js::head(&said, 140),
            }],
        });
        let inverse = if entry.retirement.is_some() { op.at("inverse").clone() } else { open() };
        Ok(Some(Change { inverse, noted: Some((bot.to_owned(), row)) }))
    }
}

impl Returning for Back {
    fn make(&mut self, state: &mut State) -> Result<bool> {
        let Some(Change { inverse, noted }) = self.plan(state)? else { return Ok(false) };
        if let Some((bot, row)) = noted {
            self.ready.append(&bot, &row)?;
        }
        let Some(card) = state.key_mut("board").as_array_mut().and_then(|items| items.iter_mut().find(|card| card.text("id") == Some(&*self.id))) else {
            return Ok(false);
        };
        let paused = matches!(card.text("retiredReason"), Some("task_done" | "task_cancelled" | "event_passed"));
        card.put("status", if json::truthy(inverse.at("status")) { inverse.at("status").clone() } else { json!("open") });
        for key in ["retiredAt", "retiredReason"] {
            if inverse.at(key).is_null() {
                card.drop_field(key);
            } else {
                card.put(key, inverse.at(key).clone());
            }
        }
        // Prevents retiring it again on the next daily pass after an explicit undo.
        if card.at("expiresAt").as_f64().is_some_and(|at| at <= self.now as f64) {
            card.put("expiresAt", self.now + IDEA_DEFAULT_TTL_MS);
        }
        if paused {
            card.put("autoRetirePaused", true);
        }
        match self.by.as_deref().filter(|by| !by.is_empty()) {
            Some(by) => card.put("by", by),
            None => card.drop_field("by"),
        }
        card.put("updatedAt", self.now);
        if let Some(space) = card.text("spaceId").map(str::to_owned) {
            bk_spaces::spaces::touch(state, &space, self.now);
        }
        Ok(true)
    }
}

impl Drop for Back {
    fn drop(&mut self) {
        self.ready.settle();
    }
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

    fn returning(&self, state: &State, id: &str, now: i64, by: Option<&str>) -> Result<Box<dyn Returning>> {
        Ok(Box::new(Back::new(self.upkeep.workspace()?.dir().to_owned(), state, id, now, by)?))
    }
}
