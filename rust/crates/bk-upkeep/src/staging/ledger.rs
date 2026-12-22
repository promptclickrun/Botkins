//! The ledger of what upkeep did, `memory/<scope>/upkeep.jsonl`, and the copies kept to undo it
//! (`upkeep-staging.mjs`, "Ledger").

use std::{fs, path::Path, time::UNIX_EPOCH};

use bk_base::{Json, Result, Value, js};
use bk_memory::guard::caps;

use super::{
    jsonl::parse_lines_lenient,
    paths::{assert_no_symlinks, assert_valid_scope, is_safe_id, ledger_file, read_bytes, safe_mkdir, safe_rename, safe_rm, safe_write},
};

const UNDO_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const UNDO_MAX_PER_SCOPE: usize = 50;

/// Rows of a scope's ledger, newest first. With `limit` 0, all of them. A line that isn't JSON is skipped.
pub fn read_ledger(dir: &Path, scope: &str, limit: usize, include_rotated: bool) -> Result<Vec<Value>> {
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

/// Adds a row, once per promote id and status. At 1 MiB the ledger moves to `upkeep.1.jsonl`. False when the row was there.
pub fn append_ledger_row(dir: &Path, scope: &str, row: &Value) -> Result<bool> {
    let file = ledger_file(dir, scope, false)?;
    if let Some(parent) = file.parent() {
        safe_mkdir(dir, parent)?;
    }
    let existing = read_ledger(dir, scope, 0, false)?;
    if let Some(id) = row.filled("promoteId")
        && existing.iter().any(|held| held.text("promoteId") == Some(id) && held.at("status") == row.at("status"))
    {
        return Ok(false);
    }
    let line = format!("{}\n", js::stringify(row));
    let current = fs::symlink_metadata(&file).map_or(0, |meta| usize::try_from(meta.len()).unwrap_or(usize::MAX));
    if current + line.len() > caps::LEDGER_BYTES {
        let rotated = ledger_file(dir, scope, true)?;
        if rotated.exists() {
            safe_rm(dir, &rotated)?;
        }
        if file.exists() {
            safe_rename(dir, &file, &rotated)?;
        }
        safe_write(dir, &file, line.as_bytes())?;
    } else {
        let mut previous = fs::read_to_string(&file).unwrap_or_default();
        previous.push_str(&line);
        safe_write(dir, &file, previous.as_bytes())?;
    }
    Ok(true)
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
