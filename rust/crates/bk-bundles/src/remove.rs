//! A bot that moved, taken out of this computer: the app's own delete, except that the last bot may go, and then what only a move
//! knew about (the folders of its goals, its rows in the owner's people and groups, its profile files). Follows
//! `removeBotForConversion` in `node-convert.mjs`.
//!
//! The app's delete runs every feature's clean-up, which takes more than `removeBotForConversion` does. The bot's tool rules, its
//! routines' limits, its counts of tool use and what it learned are put back: the JavaScript leaves them, and the undo snapshot
//! does not hold them, so a bot brought back by Undo would be allowed what it had been forbidden. Standing grants to secrets stay
//! revoked.
//!
//! The features delete some of a bot's files and rows before the database has the bot gone. So a removal is noted on disk before
//! anything goes, with what finishing it needs, and the note is dropped once the database on disk is without the bot. A start that
//! finds a note does the removal to its end.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Error, Json, Result, Value, json};
use bk_convert::{
    crash::step,
    source::Removal,
    text::{is_safe_goal_id, is_safe_id, sha256_hex},
};
use bk_core::Workspace;
use bk_state::{Chat, State};
use parking_lot::Mutex;

use crate::{
    continuity::remove_bot_from_named_store,
    fsx::{io, sorted_entries},
    goals::bot_goals,
    local::Local,
    notes::{NOT_SAVED, durable, unsaved, write_durable},
};

/// The folder of the notes of removals under way.
const REMOVING: &str = "node-convert-removing";
/// Where learning keeps a folder per bot.
const LEARNED: &str = "hill-climber";
/// The start of the name a bot's learned folder has while the app's delete runs.
const HELD: &str = ".moving-";

/// The rows of the tool tables that are a bot's: its rules and use, and the limits of the routines in its chats.
struct Rows {
    rules: Vec<Vec<Value>>,
    usage: Vec<Vec<Value>>,
    limits: Vec<Vec<Value>>,
}

/// What a removal that is under way needs to be done to its end.
struct Note {
    bot: String,
    goals: Vec<String>,
    rows: Rows,
}

fn note_path(dir: &Path, bot: &str) -> PathBuf {
    dir.join(REMOVING).join(format!("{}.json", &sha256_hex(bot)[..32]))
}

impl Note {
    /// Reads what there is of the bot now, before anything of it goes.
    fn of(ws: &Arc<Workspace>, bot: &str) -> Result<Self> {
        let (goals, chats): (Vec<String>, Vec<String>) = {
            let state = ws.read();
            let goals = bot_goals(&state, bot).iter().filter_map(|goal| goal.text("id").map(str::to_owned)).filter(|id| is_safe_goal_id(id)).collect();
            // Its own chats, and the groups it is in, which go with it when too few bots are left.
            let in_it = |chat: &&Chat| chat.bot_id == bot || chat.bot_ids.as_ref().is_some_and(|ids| ids.iter().any(|id| id == bot));
            (goals, state.chats().iter().filter(in_it).map(|chat| chat.id.clone()).collect())
        };
        let args = [json!(bot)];
        let mut rows = Rows {
            rules: ws.store().query("SELECT bot_id, scope, target, setting FROM bot_tool_policy WHERE bot_id = ?", &args)?,
            usage: ws.store().query("SELECT bot_id, tool, count, last_used FROM tool_usage WHERE bot_id = ?", &args)?,
            limits: Vec::new(),
        };
        for chat in &chats {
            let sql = "SELECT scope_id, target, level, updated_at FROM scope_tool_policy WHERE scope_kind = 'routine' AND scope_id = ?";
            rows.limits.extend(ws.store().query(sql, &[json!(chat)])?);
        }
        Ok(Self { bot: bot.to_owned(), goals, rows })
    }

    fn read(dir: &Path, bot: &str) -> Option<Self> {
        Self::at(&note_path(dir, bot)).filter(|note| note.bot == bot)
    }

    fn at(path: &Path) -> Option<Self> {
        let saved: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
        let bot = saved.text("botId").filter(|bot| is_safe_id(bot))?.to_owned();
        let rows = |key: &str| saved.list(key).iter().filter_map(|row| row.as_array().cloned()).collect();
        let goals = saved.list("goals").iter().filter_map(Value::as_str).filter(|id| is_safe_goal_id(id)).map(str::to_owned).collect();
        Some(Self { bot, goals, rows: Rows { rules: rows("rules"), usage: rows("usage"), limits: rows("limits") } })
    }

    fn write(&self, dir: &Path) -> Result<()> {
        let Rows { rules, usage, limits } = &self.rows;
        let saved = json!({ "botId": self.bot, "goals": self.goals, "rules": rules, "usage": usage, "limits": limits });
        write_durable(&note_path(dir, &self.bot), saved.to_string().as_bytes())
    }

    fn discard(dir: &Path, bot: &str) {
        let _ = fs::remove_file(note_path(dir, bot));
        let _ = fs::remove_dir(dir.join(REMOVING));
    }

    fn all(dir: &Path) -> Vec<Self> {
        sorted_entries(&dir.join(REMOVING))
            .into_iter()
            .filter(|entry| entry.path().extension().is_some_and(|extension| extension == "json"))
            .filter_map(|entry| Self::at(&entry.path()))
            .collect()
    }
}

/// Whether a removal of this bot was cut off and waits to be finished.
pub(crate) fn pending(dir: &Path, bot: &str) -> bool {
    Note::read(dir, bot).is_some()
}

fn held(dir: &Path, bot: &str) -> PathBuf {
    dir.join(LEARNED).join(format!("{HELD}{bot}"))
}

/// Moves the bot's learned folder out of the delete's way.
fn set_aside(dir: &Path, bot: &str) -> Result<()> {
    let learned = dir.join(LEARNED).join(bot);
    if learned.is_dir() {
        bk_base::os::rename(&learned, held(dir, bot)).map_err(io)?;
    }
    Ok(())
}

fn put_rows(ws: &Arc<Workspace>, rows: &Rows) {
    let tables = [
        ("INSERT OR REPLACE INTO bot_tool_policy (bot_id, scope, target, setting) VALUES (?, ?, ?, ?)", &rows.rules),
        ("INSERT OR REPLACE INTO tool_usage (bot_id, tool, count, last_used) VALUES (?, ?, ?, ?)", &rows.usage),
        ("INSERT OR REPLACE INTO scope_tool_policy (scope_kind, scope_id, target, level, updated_at) VALUES ('routine', ?, ?, ?, ?)", &rows.limits),
    ];
    for (sql, rows) in tables {
        for row in rows {
            if let Err(error) = ws.store().execute(sql, row) {
                tracing::error!("A moved bot's tool rules were not kept: {}", error.message());
            }
        }
    }
}

/// Gives a learned folder its name again.
fn bring_back(dir: &Path, bot: &str) {
    let aside = held(dir, bot);
    if aside.is_dir()
        && let Err(error) = bk_base::os::rename(&aside, dir.join(LEARNED).join(bot))
    {
        tracing::error!("What a moved bot had learned stays in {}: {error}", aside.display());
    }
}

/// Gives back the learned folders that a stop in the middle of a removal left set aside.
pub(crate) fn recover(dir: &Path) {
    for entry in crate::fsx::sorted_entries(&dir.join(LEARNED)) {
        if let Some(bot) = entry.file_name().to_str().and_then(|name| name.strip_prefix(HELD)) {
            bring_back(dir, bot);
        }
    }
}

/// Removes the bot when `still_moved` says, with the state held, that it is still what was verified. When this says it is
/// removed, the database on disk is without it. A removal that was cut off had been checked before it began, so it is only done
/// to its end: what is left of the bot may no longer be what was checked.
pub async fn remove_bot(local: &Local, bot: &str, still_moved: &(dyn Fn(&State) -> bool + Sync)) -> Result<Removal> {
    let ws = &local.ws;
    let dir = ws.dir();
    let cut_off = Note::read(dir, bot);
    if ws.read().bot(bot).is_none() {
        let Some(note) = cut_off else { return Ok(Removal::Gone) };
        finish(local, &note).await?;
        return Ok(Removal::Removed);
    }
    let fresh = cut_off.is_none();
    let note = match cut_off {
        Some(note) => note,
        None => Note::of(ws, bot)?,
    };
    set_aside(dir, bot)?;
    let unwritten: Mutex<Option<Error>> = Mutex::new(None);
    let checked = |state: &State| {
        if !fresh {
            return true;
        }
        if !still_moved(state) {
            return false;
        }
        if let Err(error) = note.write(dir) {
            *unwritten.lock() = Some(error);
            return false;
        }
        step("remove:marked");
        true
    };
    let removed = local.prefs.bots().delete_bot_for_move(ws, bot, &checked, &|| put_rows(ws, &note.rows)).await;
    // Also when nothing was removed.
    bring_back(dir, bot);
    match removed {
        Ok(true) => {}
        Ok(false) => return unwritten.into_inner().map_or(Ok(Removal::Changed), Err),
        Err(error) => {
            if fresh && ws.read().bot(bot).is_some() {
                Note::discard(dir, bot);
            }
            return Err(error);
        }
    }
    step("remove:state");
    finish(local, &note).await?;
    Ok(Removal::Removed)
}

/// What is left once the bot is out of the state: what only a move knew about, and the wait for the disk.
async fn finish(local: &Local, note: &Note) -> Result<()> {
    let ws = &local.ws;
    let dir = ws.dir();
    let bot = note.bot.as_str();
    put_rows(ws, &note.rows);
    bring_back(dir, bot);
    for id in &note.goals {
        if let Ok(path) = bk_spaces::goal_workspaces::goal_dir_path(dir, id) {
            let _ = fs::remove_dir_all(path);
        }
    }
    remove_bot_from_named_store(dir, bot, "people");
    remove_bot_from_named_store(dir, bot, "groups");
    let _ = fs::remove_dir_all(dir.join("files").join(bot));
    step("remove:files");
    durable(ws).await.map_err(|error| unsaved(error, NOT_SAVED))?;
    step("remove:durable");
    Note::discard(dir, bot);
    Ok(())
}

/// Does the removals that a stop cut off. Each was checked, and the other computer's copy verified, before it began.
pub(crate) async fn finish_pending(local: &Local) {
    for note in Note::all(local.ws.dir()) {
        if let Err(error) = remove_bot(local, &note.bot, &|_| true).await {
            tracing::error!("A bot that moved is not yet removed: {}", error.message());
        }
    }
}

/// Gives up the removals that wait, for an undo, which brings the bots back.
pub(crate) fn drop_pending(local: &Local) {
    let ws = &local.ws;
    for note in Note::all(ws.dir()) {
        put_rows(ws, &note.rows);
        bring_back(ws.dir(), &note.bot);
        Note::discard(ws.dir(), &note.bot);
    }
}
