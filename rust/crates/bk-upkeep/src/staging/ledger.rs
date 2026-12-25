//! The ledger of what upkeep did, `memory/<scope>/upkeep.jsonl`, and the copies kept to undo it
//! (`upkeep-staging.mjs`, "Ledger").

use std::{collections::HashSet, fs, path::Path, time::UNIX_EPOCH};

use bk_base::{Json, Result, Value, js};
use bk_memory::guard::caps;

use super::{
    jsonl::parse_lines_lenient,
    paths::{Stamp, assert_no_symlinks, assert_valid_scope, is_safe_id, ledger_file, read_bytes, safe_rename, safe_rm, safe_write, slow},
};

const UNDO_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const UNDO_MAX_PER_SCOPE: usize = 50;

/// Rows of a scope's ledger, newest first. With `limit` 0, all of them. A line that isn't JSON is skipped.
pub fn read_ledger(dir: &Path, scope: &str, limit: usize, include_rotated: bool) -> Result<Vec<Value>> {
    slow();
    let files = if include_rotated { vec![ledger_file(dir, scope, true)?, ledger_file(dir, scope, false)?] } else { vec![ledger_file(dir, scope, false)?] };
    let mut rows = Vec::new();
    for file in files {
        if let Some(bytes) = read_bytes(&file, Some(dir)) {
            rows.extend(parse_lines_lenient(&String::from_utf8_lossy(&bytes)));
        }
    }
    rows.reverse();
    if limit > 0 {
        rows.truncate(limit);
    }
    Ok(rows)
}

/// Whether a run was promoted already.
pub fn ledger_has_run_id(dir: &Path, scope: &str, run_id: &str) -> Result<bool> {
    if run_id.is_empty() {
        return Ok(false);
    }
    Ok(read_ledger(dir, scope, 0, true)?.iter().any(|row| row.text("runId") == Some(run_id) && row.text("status") == Some("promoted")))
}

/// A ledger with one row more.
pub(super) struct Longer {
    pub text: Vec<u8>,
    /// The ledger is full: what it holds moves to `upkeep.1.jsonl`, and `text` is the row alone.
    pub rotate: bool,
}

/// What a ledger is with this row, once per promote id and status. None when the row is there. Changes nothing.
pub(super) fn with_row(dir: &Path, scope: &str, row: &Value) -> Result<Option<Longer>> {
    slow();
    let mut text = match fs::read(ledger_file(dir, scope, false)?) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    if let Some(id) = row.filled("promoteId")
        && parse_lines_lenient(&String::from_utf8_lossy(&text)).iter().any(|held| held.text("promoteId") == Some(id) && held.at("status") == row.at("status"))
    {
        return Ok(None);
    }
    let line = format!("{}\n", js::stringify(row));
    let rotate = text.len() + line.len() > caps::LEDGER_BYTES;
    if rotate {
        text.clear();
    }
    text.extend_from_slice(line.as_bytes());
    Ok(Some(Longer { text, rotate }))
}

/// Puts a longer ledger where the one is that it was made from. `write` writes a file of the data folder.
pub(super) fn put_longer(dir: &Path, scope: &str, longer: &Longer, write: &mut dyn FnMut(&Path, &[u8]) -> Result<()>) -> Result<()> {
    let file = ledger_file(dir, scope, false)?;
    if longer.rotate {
        let rotated = ledger_file(dir, scope, true)?;
        if rotated.exists() {
            safe_rm(dir, &rotated)?;
        }
        if file.exists() {
            safe_rename(dir, &file, &rotated)?;
        }
    }
    write(&file, &longer.text)
}

/// Adds a row, once per promote id and status. At 1 MiB the ledger moves to `upkeep.1.jsonl`. False when the row was there.
pub fn append_ledger_row(dir: &Path, scope: &str, row: &Value) -> Result<bool> {
    let Some(longer) = with_row(dir, scope, row)? else { return Ok(false) };
    put_longer(dir, scope, &longer, &mut |file, text| safe_write(dir, file, text).map(drop))?;
    Ok(true)
}

/// The runs that a scope's ledger says were promoted, and how its files were when they were read. Read it while the state is
/// free, and [`Self::refresh`] it with the state: then it is read again only when somebody wrote it in between.
pub(super) struct Promoted<'a> {
    dir: &'a Path,
    scope: &'a str,
    seen: Option<[Option<Stamp>; 2]>,
    runs: HashSet<String>,
}

impl<'a> Promoted<'a> {
    pub fn read(dir: &'a Path, scope: &'a str) -> Result<Self> {
        let mut promoted = Self { dir, scope, seen: None, runs: HashSet::new() };
        promoted.refresh()?;
        Ok(promoted)
    }

    pub fn refresh(&mut self) -> Result<()> {
        let now = [Stamp::of(&ledger_file(self.dir, self.scope, true)?), Stamp::of(&ledger_file(self.dir, self.scope, false)?)];
        if self.seen != Some(now) {
            let rows = read_ledger(self.dir, self.scope, 0, true)?;
            self.runs = rows.iter().filter(|row| row.text("status") == Some("promoted")).filter_map(|row| row.filled("runId")).map(str::to_owned).collect();
            self.seen = Some(now);
        }
        Ok(())
    }

    pub fn has(&self, run_id: &str) -> bool {
        self.runs.contains(run_id)
    }
}

/// Removes the copies kept for undo that are older than 30 days, or beyond the newest 50.
pub fn prune_undo_copies(dir: &Path, scope: &str, now: i64) -> Result<()> {
    assert_valid_scope(&Value::from(scope))?;
    let root = assert_no_symlinks(dir, &dir.join("memory").join(scope).join(".undo"))?;
    let Ok(entries) = fs::read_dir(&root) else { return Ok(()) };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() || !kind.is_dir() || !is_safe_id(&name) {
            continue;
        }
        let path = assert_no_symlinks(dir, &root.join(&name))?;
        let mtime = fs::symlink_metadata(&path)?.modified()?.duration_since(UNIX_EPOCH).map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(0));
        dirs.push((path, mtime));
    }
    dirs.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));
    for (index, (path, mtime)) in dirs.iter().enumerate() {
        if index >= UNDO_MAX_PER_SCOPE || now - mtime > UNDO_TTL_MS {
            safe_rm(dir, path)?;
        }
    }
    Ok(())
}
