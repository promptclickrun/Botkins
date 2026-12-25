//! Checks a staged run and rebases it on what is live, in the order of the rules of §7.4. It never
//! changes a live file (`validateAndRebase` of `upkeep-staging.mjs`).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use bk_base::{Json, JsonMut, Value, js, json, json::truthy};
use bk_memory::{
    ground::Ground,
    guard::{GuardOptions, Guarded, OWNER_SCOPE, caps, continuity_guard, continuity_text_hash, has_hidden, is_bot_id, validate_entry_schema},
    live::Live,
    memory::MEMORY_MAX,
};
use fancy_regex::Regex;

use super::{
    Cx,
    jsonl::{Replay, add_text_hashes, apply_ops, parse_jsonl, row_is_erased_text, same, serialize_jsonl, text_matches_erased, validate_ops_structure},
    ops::{MAX_ACTIVE_SKILLS, OpOpts, View, active_skills, derive_inverse, is_owner_board_space, is_retired_skill, validate_fields, validate_op},
    paths::{
        Class, Scopes, Stamp, assert_no_symlinks, assert_pass_id, assert_safe_id, assert_valid_scope, classify_target, read_bytes, resolve_data_path, sha256,
        slow,
    },
    scan::{Stores, can_bank_curate_demote, strip_bullet},
};
use crate::{
    dreaming::validate as dream,
    jsre::{re, test},
};

/// What the hill climber added to a file: by bot, and for a profile file by its name and its text before.
pub type AddedLines<'a> = dyn Fn(&str, Option<(&str, &str)>) -> Vec<String> + Send + Sync + 'a;

/// How a run is validated.
#[derive(Default)]
pub struct Options<'a> {
    pub added_lines: Option<&'a AddedLines<'a>>,
    /// A stale target fails the whole run (a retro must never promote half of a batch).
    pub reject_on_stale: bool,
}

/// A target that passed, with what was read for it.
#[derive(Debug)]
pub struct Prepared {
    pub target: Value,
    pub meta: Class,
    pub live_path: PathBuf,
    pub live: Option<Vec<u8>>,
    pub final_buf: Vec<u8>,
    pub staged_file: PathBuf,
    pub touched: Option<HashSet<usize>>,
    pub added_ids: Vec<String>,
    pub patched_undo: Vec<Value>,
}

/// How a validation ended.
#[derive(Debug)]
pub enum Validation {
    Valid { manifest: Value, targets: Vec<Prepared>, ops: Vec<Value>, dropped_targets: Vec<Value>, dropped_ops: Vec<Value> },
    Refused { status: &'static str, reason: String, dropped_targets: Vec<Value>, dropped_ops: Vec<Value> },
}

fn rejected(reason: impl Into<String>) -> Validation {
    Validation::Refused { status: "rejected", reason: reason.into(), dropped_targets: Vec::new(), dropped_ops: Vec::new() }
}

static FORMAT_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^format_version:\s*\d+$", ""));
static GENERATED_AT: LazyLock<Regex> = LazyLock::new(|| re(r#"^generated_at:\s*"?\d{4}-\d{2}-\d{2}T[\d:.+-]+Z?"?$"#, ""));
static SOURCE_HASHES: LazyLock<Regex> = LazyLock::new(|| re(r"^source_hashes:(?:\s*\{\})?$", ""));
static HASH_LINE: LazyLock<Regex> = LazyLock::new(|| re(r#"^  (?:[A-Za-z0-9._/-]{1,64}|"[A-Za-z0-9._/ -]{1,64}"):\s*"?[a-f0-9]{64}"?$"#, ""));
static NO_OVERLAP: LazyLock<Regex> = LazyLock::new(|| re(r"Only .* may change", ""));
static OVER_BUDGET: LazyLock<Regex> = LazyLock::new(|| re(r"over its budget", ""));
static PREFERENCES: LazyLock<Regex> = LazyLock::new(|| re(r"PROACTIVE_PREFERENCES\.md", ""));
static REMOVE_LINES: LazyLock<Regex> = LazyLock::new(|| re(r"remove lines", ""));
static ALREADY_IN: LazyLock<Regex> = LazyLock::new(|| re(r"already stored in", ""));
static BULLET: LazyLock<Regex> = LazyLock::new(|| re(r"^[-*]\s+", ""));

fn is_voice_frontmatter_line(line: &str) -> bool {
    if has_hidden(line) {
        return false;
    }
    line == "---" || test(&FORMAT_VERSION, line) || test(&GENERATED_AT, line) || test(&SOURCE_HASHES, line) || test(&HASH_LINE, line)
}

/// The bytes of every file under a folder. A link refuses.
fn dir_bytes(dir: &Path) -> Result<u64, ()> {
    let Ok(read) = fs::read_dir(dir) else { return Ok(0) };
    let mut total = 0;
    for entry in read.flatten() {
        let kind = entry.file_type().map_err(|_| ())?;
        if kind.is_symlink() {
            return Err(());
        }
        if kind.is_dir() {
            total += dir_bytes(&entry.path())?;
        } else if kind.is_file() {
            total += fs::symlink_metadata(entry.path()).map_err(|_| ())?.len();
        }
    }
    Ok(total)
}

fn refusal(guarded: &Guarded) -> String {
    match guarded {
        Guarded::Refused { reason, .. } => reason.clone(),
        Guarded::Ok { .. } => String::new(),
    }
}

/// Guards a line or a text, with the state's view of the host.
fn guard(ground: &dyn Ground, candidate: &Value, forbid_sensitive: bool) -> Result<(), String> {
    let guarded = continuity_guard(candidate, &GuardOptions { ground: Some(ground), forbid_sensitive, ..GuardOptions::default() });
    if guarded.is_ok() { Ok(()) } else { Err(refusal(&guarded)) }
}

fn lines_of(text: &str) -> HashSet<&str> {
    text.split('\n').map(js::trim).filter(|line| !line.is_empty()).collect()
}

/// What a validation needs that isn't in the state. Read it while the state is free, and [`Self::refresh`] it with the state.
pub struct Reading {
    run_dir: PathBuf,
    own: Own,
    stores: Stores,
}

/// The files of the run itself. The person can have a text erased while it waits, and it is taken out of them too.
struct Own {
    /// `changeset.json`, or why there is none to go by.
    manifest: Result<Value, &'static str>,
    /// The staged files with their hashes, by the path of their target.
    staged: HashMap<String, (Vec<u8>, String)>,
    /// How the files were when they were read.
    seen: Vec<(PathBuf, Option<Stamp>)>,
}

impl Own {
    fn read(dir: &Path, run_dir: &Path) -> Self {
        slow();
        let changes = run_dir.join("changeset.json");
        let mut seen = vec![(changes.clone(), Stamp::of(&changes))];
        let manifest = read_manifest(dir, run_dir);
        let mut staged = HashMap::new();
        for path in manifest.iter().flat_map(|manifest| manifest.list("targets")).filter_map(|target| target.text("path")) {
            let Ok(file) = assert_no_symlinks(dir, &run_dir.join("files").join(path)) else { continue };
            let stamp = Stamp::of(&file);
            if let Some(bytes) = read_bytes(&file, Some(dir)) {
                let hash = sha256(&bytes);
                staged.insert(path.to_owned(), (bytes, hash));
            }
            seen.push((file, stamp));
        }
        Self { manifest, staged, seen }
    }
}

impl Reading {
    pub fn of(cx: &Cx, run_dir: &Path) -> Self {
        let dir = cx.ws.dir();
        let own = Own::read(dir, run_dir);
        let curates = own.manifest.as_ref().is_ok_and(|manifest| manifest.text("passId") == Some("bank-curate"));
        Self { run_dir: run_dir.to_owned(), own, stores: Stores::read(dir, cx.host_key, curates) }
    }

    /// Reads again what somebody wrote since.
    pub fn refresh(&mut self, cx: &Cx) {
        if self.own.seen.iter().any(|(file, stamp)| Stamp::of(file) != *stamp) {
            self.own = Own::read(cx.ws.dir(), &self.run_dir);
        }
        self.stores.refresh();
    }
}

fn read_manifest(dir: &Path, run_dir: &Path) -> Result<Value, &'static str> {
    let safe_run = assert_no_symlinks(dir, run_dir).map_err(|_| "unsafe-staging-path")?;
    let path = safe_run.join("changeset.json");
    if !path.exists() {
        return Err("missing-changeset");
    }
    assert_no_symlinks(dir, &path).map_err(|_| "unsafe-staging-path")?;
    if dir_bytes(&safe_run).map_err(|()| "unsafe-staging-path")? > caps::STAGING_RUN_BYTES as u64 {
        return Err("staging-run-over-4mib");
    }
    fs::read_to_string(&path).ok().and_then(|text| serde_json::from_str(&text).ok()).ok_or("corrupt-changeset")
}

/// Validates and (for JSONL operations on a base that changed) rebases a staged run. What it says holds as long as the state and the
/// stores stay as they are. `write` writes a staged file that came out different.
pub fn validate_and_rebase(
    cx: &Cx,
    state: &bk_state::State,
    run: &Reading,
    options: &Options,
    write: &mut dyn FnMut(&Path, &[u8]) -> bk_base::Result<()>,
) -> Validation {
    let dir = cx.ws.dir();
    let manifest = match &run.own.manifest {
        Ok(manifest) => manifest.clone(),
        Err(reason) => return rejected(*reason),
    };

    let identified = assert_pass_id(manifest.at("passId")).is_ok() && assert_safe_id(manifest.at("runId"), "runId").is_ok();
    if identified {
        let bot = manifest.at("botId");
        if !bot.is_null() && !bot.as_str().is_some_and(is_bot_id) {
            return rejected("invalid-bot-id");
        }
    }
    if !identified || (manifest.has("primaryScope") && assert_valid_scope(manifest.at("primaryScope")).is_err()) {
        return rejected("invalid-manifest-identifiers");
    }
    let pass_id = manifest.text("passId").unwrap_or_default().to_owned();
    let scope_names = manifest.at("scopes").as_array().map(|list| list.iter().map(|scope| scope.as_str().unwrap_or("")).collect::<Vec<_>>());
    let Some(scope_names) = scope_names.filter(|names| !names.is_empty() && names.iter().all(|name| *name == "bot" || *name == "owner")) else {
        return rejected("invalid-scopes");
    };
    let bot_id = manifest.text("botId");
    let scopes = Scopes::of(&scope_names, bot_id);
    let targets: &[Value] = if manifest.has("targets") && !manifest.at("targets").is_null() || !manifest.has("targets") {
        manifest.at("targets").as_array().map_or(&[], Vec::as_slice)
    } else {
        &[]
    };
    let targets_ok = !manifest.has("targets") || manifest.at("targets").is_array();
    let ops_ok = !manifest.has("workspaceOps") || manifest.at("workspaceOps").is_array();
    if !targets_ok || !ops_ok {
        return rejected("invalid-manifest-collections");
    }
    let workspace_ops: &[Value] = manifest.at("workspaceOps").as_array().map_or(&[], Vec::as_slice);

    let live = Live::new(cx.ws, state);
    let ground: &dyn Ground = &live;
    let mut bank = if pass_id == "bank-curate" { run.stores.bank() } else { Vec::new() };
    let mut known_ids = run.stores.live_ids(bot_id);
    let keys = &run.stores.keys;
    let mut erased = run.stores.erased();

    let mut prepared: Vec<Prepared> = Vec::new();
    let mut dropped_targets: Vec<Value> = Vec::new();
    let mut active_targets = 0usize;

    for raw in targets {
        let Some(path) = raw.text("path").filter(|_| raw.is_object()) else { return rejected("invalid-target") };
        let mut target = raw.clone();
        let meta = match classify_target(path, scopes) {
            Ok(meta) => meta,
            Err(reason) => return rejected(reason),
        };
        if meta.needs_goal_ownership_check {
            let goal_id = meta.goal_id.as_deref().unwrap_or_default();
            let goal =
                state.key("board").as_array().and_then(|items| items.iter().find(|item| item.text("id") == Some(goal_id) && item.text("kind") == Some("goal")));
            let Some(goal) = goal else { return rejected("goal-not-found") };
            let view = View { state, ground, links: cx.links };
            if !is_owner_board_space(&view, goal.at("spaceId")) {
                return rejected("goal-not-owner-space");
            }
            if bot_id.is_none() || goal.text("botId") != bot_id {
                return rejected("goal-wrong-bot");
            }
        }
        let Ok(live_path) = resolve_data_path(dir, &Value::from(path)).map(|resolved| resolved.full) else { return rejected("unsafe-target-path") };
        let Ok(staged_file) = assert_no_symlinks(dir, &run.run_dir.join("files").join(path)) else { return rejected("unsafe-staged-file") };
        let Some((staged, staged_hash)) = run.own.staged.get(path) else { return rejected("missing-staged-file") };
        if Some(staged_hash.as_str()) != target.text("newHash") {
            return rejected("staged-hash-mismatch");
        }
        let live_buf = read_bytes(&live_path, Some(dir));
        let live_hash = live_buf.as_ref().map(|bytes| sha256(bytes));
        let created = truthy(target.at("created"));
        let fresh = if created { live_buf.is_none() } else { live_buf.is_some() && live_hash.as_deref() == target.at("baseHash").as_str() };

        let mut final_buf = staged.clone();
        let mut touched = None;
        let mut added_ids = Vec::new();
        let mut patched_undo = Vec::new();
        let op = target.text("op").unwrap_or_default().to_owned();
        let drop_target = |reason: &str| json!({"path": path, "op": op.as_str(), "rebased": "skipped", "reason": reason});

        if op == "replace" {
            if !fresh {
                dropped_targets.push(drop_target(if created { "target-already-exists" } else { "base-hash-mismatch" }));
                continue;
            }
            if live_buf.is_some() && live_hash.as_deref() == target.text("newHash") {
                continue;
            }
            active_targets += 1;
        } else if op == "jsonl-append" || op == "jsonl-patch" {
            if !meta.is_jsonl {
                return rejected("jsonl-op-on-non-jsonl");
            }
            if let Err(reason) = validate_ops_structure(&op, target.at("ops")) {
                return rejected(reason);
            }
            let records = match live_buf.as_ref().map(|bytes| parse_jsonl(&String::from_utf8_lossy(bytes))) {
                None => Vec::new(),
                Some(Ok(records)) => records,
                Some(Err(_)) => return rejected("live-jsonl-corrupt"),
            };
            let applied = match apply_ops(&records, target.at("ops"), &Replay { keys, erased: Some(&erased), rebase: !fresh }) {
                Ok(applied) => applied,
                Err(reason) => return rejected(reason),
            };
            added_ids = applied.added_ids;
            patched_undo = applied.patched_undo;
            touched = Some(applied.touched);
            final_buf = serialize_jsonl(&applied.records).into_bytes();
            let next_hash = sha256(&final_buf);
            let noop = (live_buf.is_none() && final_buf.is_empty())
                || (live_buf.is_some() && live_hash.as_deref() == Some(next_hash.as_str()))
                || (added_ids.is_empty() && patched_undo.is_empty());
            if noop {
                dropped_targets.push(drop_target("jsonl-noop"));
                continue;
            }
            target.put("created", live_buf.is_none());
            target.put("baseHash", live_hash.clone().map_or(Value::Null, Value::from));
            target.put("newHash", next_hash);
            if final_buf != *staged
                && let Err(error) = write(&staged_file, &final_buf)
            {
                tracing::warn!("upkeep could not rewrite a staged file: {error}");
                return rejected("unsafe-staged-file");
            }
            active_targets += 1;
        } else {
            return rejected("unknown-target-op");
        }

        if meta.is_jsonl {
            let rows = match parse_jsonl(&String::from_utf8_lossy(&final_buf)) {
                Ok(rows) => rows,
                Err(reason) => return rejected(reason),
            };
            for row in &rows {
                if let Some(id) = row.filled("id")
                    && !truthy(row.at("tombstone"))
                {
                    known_ids.insert(id.to_owned());
                }
                if row.at("tombstone").text("reason") == Some("erased") {
                    if let Some(hash) = row.filled("textHash") {
                        erased.insert(hash.to_owned());
                    }
                    add_text_hashes(&mut erased, row.at("text"), keys);
                }
            }
            if pass_id == "bank-curate" && meta.store_id == "S3" {
                bank.extend(rows);
            }
        }
        prepared.push(Prepared { target, meta, live_path, live: live_buf, final_buf, staged_file, touched, added_ids, patched_undo });
    }

    // Workspace operations: ownership, kind, fields, freshness, and the inverse derived from what is live.
    let view = View { state, ground, links: cx.links };
    let mut prepared_ops: Vec<Value> = Vec::new();
    let mut dropped_ops: Vec<Value> = Vec::new();
    for op in workspace_ops {
        let opts = OpOpts { bot_id, scopes, mode: "patch", require_target: false };
        let current = match validate_op(&view, op, &opts) {
            Ok(current) => current,
            Err(reason) => return rejected(reason),
        };
        let Some(current) = current.filter(|current| same(&current.token, op.at("expectedUpdatedAt"))) else {
            dropped_ops.push(json!({"kind": op.at("kind"), "id": op.at("id"), "rebased": "skipped", "reason": "stale-workspace-op"}));
            continue;
        };
        if op.text("kind") == Some("board-retire") && current.item.is_none_or(|item| item.text("status") != Some("open")) {
            return rejected("workspace-op-not-open");
        }
        let live_object = current.item.or(current.skill).unwrap_or(&Value::Null);
        let inverse = derive_inverse(live_object, op.at("patch"));
        let existing = current.skill.map(|skill| skill.at("measure")).filter(|measure| !measure.is_null());
        if let Err(reason) = validate_fields(&view, op.text("kind").unwrap_or_default(), &inverse, "inverse", bot_id, existing) {
            return rejected(reason);
        }
        let mut entry = json!({"kind": op.at("kind"), "id": op.at("id")});
        if let Some(bot) = bot_id.filter(|bot| !bot.is_empty()) {
            entry.put("botId", bot);
        }
        entry.put("expectedUpdatedAt", op.at("expectedUpdatedAt").clone());
        entry.put("patch", op.at("patch").clone());
        entry.put("inverse", inverse);
        prepared_ops.push(entry);
    }

    // At most 20 learned skills of a bot are active.
    let mut deltas: Vec<(String, i64)> = Vec::new();
    for op in &prepared_ops {
        if op.text("kind") != Some("skill-measure") || !op.at("patch").has("measure") {
            continue;
        }
        let Some(target_bot) = op.filled("botId").or(bot_id).filter(|id| !id.is_empty()) else { continue };
        let skill = state
            .bot(target_bot)
            .and_then(|bot| bot.extra.get("learnedSkills"))
            .and_then(Value::as_array)
            .and_then(|skills| skills.iter().find(|skill| skill.at("name") == op.at("id")));
        let Some(skill) = skill else { continue };
        let was = i64::from(!is_retired_skill(skill));
        let will = i64::from(op.at("patch").at("measure").text("status") != Some("retired"));
        if will != was {
            match deltas.iter_mut().find(|(id, _)| id == target_bot) {
                Some((_, delta)) => *delta += will - was,
                None => deltas.push((target_bot.to_owned(), will - was)),
            }
        }
    }
    for (id, delta) in &deltas {
        if *delta > 0
            && let Some(bot) = state.bot(id)
            && active_skills(bot) as i64 + delta > MAX_ACTIVE_SKILLS as i64
        {
            return rejected("workspace-op-invalid-value");
        }
    }

    if options.reject_on_stale && (!dropped_targets.is_empty() || !dropped_ops.is_empty()) {
        return Validation::Refused { status: "rejected", reason: "stale-target".into(), dropped_targets, dropped_ops };
    }
    if active_targets == 0 && prepared_ops.is_empty() {
        let first = dropped_targets.iter().chain(&dropped_ops).next().and_then(|dropped| dropped.text("reason"));
        let reason = first.map_or_else(|| "rebased: skipped".to_owned(), |reason| format!("rebased: skipped ({reason})"));
        return Validation::Refused { status: "skipped", reason, dropped_targets, dropped_ops };
    }

    let mut notes: HashMap<String, i64> = HashMap::new();
    for item in &prepared {
        if let Some(reason) = check_target(cx, state, ground, item, &pass_id, &known_ids, &erased, keys, &bank, &mut notes, options) {
            return rejected(reason);
        }
    }
    Validation::Valid { manifest, targets: prepared, ops: prepared_ops, dropped_targets, dropped_ops }
}

/// Rules 1 to 5 on one prepared target. The reason when it breaks one.
#[allow(clippy::too_many_arguments)]
fn check_target(
    cx: &Cx,
    state: &bk_state::State,
    ground: &dyn Ground,
    item: &Prepared,
    pass_id: &str,
    known_ids: &HashSet<String>,
    global_erased: &HashSet<String>,
    keys: &[String],
    bank: &[Value],
    notes: &mut HashMap<String, i64>,
    options: &Options,
) -> Option<String> {
    let dir = cx.ws.dir();
    let meta = &item.meta;
    let text = String::from_utf8_lossy(&item.final_buf).into_owned();
    let line_reason = |index: usize, reason: &str| Some(format!("line-{}:{reason}", index + 1));

    if meta.max_bytes.is_some_and(|max| max > 0 && item.final_buf.len() > max) {
        return Some("cap-exceeded-bytes".into());
    }
    if meta.store_id == "S11-notes"
        && let Some(goal) = meta.goal_id.as_deref()
    {
        let total = notes.entry(goal.to_owned()).or_insert_with(|| cx.links.hill.goal_notes_bytes(dir, goal) as i64);
        *total = *total - item.live.as_ref().map_or(0, Vec::len) as i64 + item.final_buf.len() as i64;
        if *total > caps::GOAL_NOTES_BYTES as i64 {
            return Some("cap-exceeded-goal-notes".into());
        }
    }
    if meta.is_memory && js::len(&text) > MEMORY_MAX {
        return Some("memory-over-max".into());
    }

    if meta.is_jsonl {
        let rows = match parse_jsonl(&text) {
            Ok(rows) => rows,
            Err(reason) => return Some(reason),
        };
        let mut erased = global_erased.clone();
        if let Some(live) = &item.live {
            let live_rows = match parse_jsonl(&String::from_utf8_lossy(live)) {
                Ok(rows) => rows,
                Err(_) => return Some("live-jsonl-corrupt".into()),
            };
            for row in live_rows.iter().filter(|row| row.at("tombstone").text("reason") == Some("erased")) {
                if !rows.iter().any(|next| same(next, row)) {
                    return Some("erased-tombstone-removed".into());
                }
                if let Some(hash) = row.filled("textHash") {
                    erased.insert(hash.to_owned());
                }
                add_text_hashes(&mut erased, row.at("text"), keys);
            }
        }
        for row in rows.iter().filter(|row| row.at("tombstone").text("reason") == Some("erased")) {
            if let Some(hash) = row.filled("textHash") {
                erased.insert(hash.to_owned());
            }
            add_text_hashes(&mut erased, row.at("text"), keys);
        }
        let known = |id: &str| known_ids.contains(id);
        let mut live_count = 0usize;
        let mut open_repairs = 0usize;
        for (index, row) in rows.iter().enumerate() {
            let tombstoned = truthy(row.at("tombstone"));
            if !tombstoned {
                live_count += 1;
                if !erased.is_empty() && row_is_erased_text(row, &erased, keys) {
                    return line_reason(index, "erased-text-blocked");
                }
            }
            if meta.store_id == "S9" && !tombstoned && row.text("status") == Some("open") {
                open_repairs += 1;
            }
            let must_guard = item.touched.as_ref().is_none_or(|touched| touched.contains(&index));
            if !must_guard {
                continue;
            }
            if meta.store_id == "S9" {
                if let Err(reason) = dream::validate_repair_record(row, Some(ground), known_ids) {
                    return line_reason(index, &reason);
                }
                continue;
            }
            if let Err(reason) = validate_entry_schema(row) {
                return line_reason(index, &format!("schema:{reason}")).map(|text| text.replace("schema:", ""));
            }
            if meta.bank_kind.as_deref().is_some_and(|kind| row.text("kind") != Some(kind)) {
                return line_reason(index, "wrong-bank-kind");
            }
            let subject = row.at("subject");
            if meta.store_id == "S4"
                && (row.text("kind") != Some("person") || subject.text("type") != Some("person") || subject.text("slug") != meta.slug.as_deref())
            {
                return line_reason(index, "wrong-person-subject");
            }
            if meta.store_id == "S5"
                && (row.text("kind") != Some("group") || subject.text("type") != Some("group") || subject.text("slug") != meta.slug.as_deref())
            {
                return line_reason(index, "wrong-group-subject");
            }
            if meta.store_id == "S20" && row.text("kind") != Some("goal-lead") {
                return line_reason(index, "wrong-entry-kind");
            }
            if meta.store_id == "S11-progress" && row.text("kind") != Some("progress") {
                return line_reason(index, "wrong-entry-kind");
            }
            let options = GuardOptions {
                ground: Some(ground),
                known_entry_ids: Some(&known),
                allow_tool_source: meta.allow_tool_source,
                forbid_sensitive: meta.forbid_sensitive,
                require_source: false,
            };
            let guarded = continuity_guard(row, &options);
            if !guarded.is_ok() {
                return line_reason(index, &refusal(&guarded));
            }
        }
        if meta.max_entries.is_some_and(|max| max > 0 && live_count > max) {
            return Some("cap-exceeded-entries".into());
        }
        if meta.max_open.is_some_and(|max| max > 0 && open_repairs > max) {
            return Some("cap-exceeded-open-repairs".into());
        }
    }

    if meta.is_json {
        let Ok(parsed) = serde_json::from_str::<Value>(&text) else { return Some("invalid-json".into()) };
        if meta.store_id == "S8-lesson" {
            let slot = meta.slot.as_deref().unwrap_or_default();
            if pass_id != "hill-climber" || !cx.links.policy.enabled() || !cx.links.hill.valid_lesson(&parsed, slot) {
                return Some("invalid-json".into());
            }
        }
        if meta.store_id == "S11-study" {
            for (index, line) in text.split('\n').enumerate() {
                let line = line.strip_suffix('\r').unwrap_or(line);
                if js::trim(line).is_empty() {
                    continue;
                }
                if let Err(reason) = guard(ground, &Value::from(line), false) {
                    return line_reason(index, &reason);
                }
            }
        }
        if let Some(max) = meta.max_items.filter(|max| *max > 0) {
            let count = match &parsed {
                Value::Array(items) => items.len(),
                other if other.at("items").is_array() => other.list("items").len(),
                Value::Object(map) => map.len(),
                _ => 0,
            };
            if count > max {
                return Some("cap-exceeded-items".into());
            }
        }
        if meta.store_id == "S4-index" || meta.store_id == "S5-index" {
            let list: &[Value] = match &parsed {
                Value::Array(items) => items,
                other if other.at("items").is_array() => other.list("items"),
                _ => &[],
            };
            for (index, rec) in list.iter().enumerate() {
                if !rec.is_object() {
                    continue;
                }
                let mut texts: Vec<&Value> = vec![rec.at("name"), rec.at("relation"), rec.at("summary")];
                if rec.at("aliases").is_array() {
                    texts.extend(rec.list("aliases"));
                }
                for value in texts {
                    let Some(text) = value.as_str().filter(|text| !js::trim(text).is_empty()) else { continue };
                    if let Err(reason) = guard(ground, value, false) {
                        return Some(format!("index-{}:{reason}", index + 1));
                    }
                    if !global_erased.is_empty() && text_matches_erased(&Value::from(text), global_erased, keys) {
                        return Some(format!("index-{}:erased-text-blocked", index + 1));
                    }
                }
            }
        }
        if meta.store_id == "S8-state" {
            let rules = dream::StateRules { ground: Some(ground), known_entry_ids: known_ids, host_key: cx.host_key, erased: Some(global_erased) };
            if let Err(reason) = dream::validate_alignment_state(&parsed, &rules) {
                return Some(reason);
            }
        }
    }

    if meta.is_markdown {
        let before = item.live.as_ref().map(|bytes| String::from_utf8_lossy(bytes).into_owned()).unwrap_or_default();
        let before_lines = lines_of(&before);
        let lines: Vec<&str> = text.split('\n').collect();
        let owner_editable = meta.is_memory || meta.is_profile;
        let mut frontmatter_end: Option<usize> = None;
        if meta.store_id == "S10" && lines.first() == Some(&"---") {
            frontmatter_end = (1..lines.len().min(40)).find(|index| lines[*index] == "---");
        }
        for (index, line) in lines.iter().enumerate() {
            let trimmed = js::trim(line);
            if trimmed.is_empty() {
                continue;
            }
            if frontmatter_end.is_some_and(|end| index <= end) {
                if !is_voice_frontmatter_line(line)
                    && let Err(reason) = guard(ground, &Value::from(*line), meta.forbid_sensitive)
                {
                    return line_reason(index, &reason);
                }
                continue;
            }
            if meta.is_memory && test(&BULLET, trimmed) && js::len(trimmed) > caps::MEMORY_LINE_CHARS + 2 {
                return Some(format!("memory-line-over-600:line-{}", index + 1));
            }
            let added = item.live.is_none() || !before_lines.contains(trimmed);
            if added && !global_erased.is_empty() {
                let stripped = js::trim(strip_bullet(trimmed));
                if text_matches_erased(&Value::from(trimmed), global_erased, keys)
                    || (!stripped.is_empty() && text_matches_erased(&Value::from(stripped), global_erased, keys))
                {
                    return line_reason(index, "erased-text-blocked");
                }
            }
            let should_guard = if owner_editable { added } else { added || meta.forbid_sensitive };
            if should_guard && let Err(reason) = guard(ground, &Value::from(*line), meta.forbid_sensitive) {
                return line_reason(index, &reason);
            }
        }
        if meta.store_id == "S7"
            && let Err(reason) = dream::validate_dream_markdown(&text, None)
        {
            return Some(reason);
        }
        if meta.store_id == "S8"
            && let Err(reason) = dream::validate_synthesis_markdown(&text, None)
        {
            return Some(reason);
        }
        if meta.is_memory {
            if js::len(&text) > MEMORY_MAX {
                return Some(format!("memory-exceeds-max:{}", js::len(&text)));
            }
            let bot = meta.bot_id.as_deref().unwrap_or_default();
            let added: Vec<String> = match options.added_lines {
                Some(added) => added(bot, None),
                None => cx.links.hill.added_lines(bot),
            };
            let added_lower: Vec<String> = added.iter().map(|change| js::trim(change).to_lowercase()).filter(|change| js::len(change) >= 4).collect();
            let after: HashSet<&str> = lines_of(&text);
            let mut removed = 0usize;
            for previous in before.split('\n') {
                let trimmed = js::trim(previous);
                if trimmed.is_empty() || after.contains(trimmed) {
                    continue;
                }
                let stripped = js::trim(strip_bullet(trimmed));
                let stripped_lower = stripped.to_lowercase();
                let hill_added = added_lower
                    .iter()
                    .any(|change| change.contains(&stripped_lower) || (!stripped_lower.is_empty() && stripped_lower.contains(change.as_str())));
                if hill_added {
                    continue;
                }
                if pass_id == "bank-curate" && can_bank_curate_demote(trimmed, js::len(&before), bank, keys) {
                    continue;
                }
                removed += 1;
            }
            if removed > 0 {
                return Some(format!("memory-unattended:cannot-remove-lines:{removed}"));
            }
        }
        if meta.is_profile {
            let file = meta.profile_file.as_deref().unwrap_or_default();
            let bot = meta.bot_id.as_deref().unwrap_or_default();
            let undo_lines = options.added_lines.map(|added| added(bot, Some((file, &before)))).unwrap_or_default();
            if let Some(error) = cx.links.hill.unattended_write(file, &before, &text, &undo_lines) {
                let code = if test(&NO_OVERLAP, &error) {
                    "disallowed-file"
                } else if test(&OVER_BUDGET, &error) {
                    "budget-exceeded"
                } else if test(&PREFERENCES, &error) {
                    "proactive-rule-wrong-file"
                } else if test(&REMOVE_LINES, &error) {
                    "cannot-remove-lines"
                } else if test(&ALREADY_IN, &error) {
                    "cross-file-duplicate"
                } else {
                    "rejected"
                };
                return Some(format!("profile-unattended:{code}:{file}"));
            }
            let non_empty = lines.iter().filter(|line| !js::trim(line).is_empty()).count();
            if cx.links.hill.profile_budget(file).is_some_and(|budget| budget > 0 && non_empty > budget) {
                return Some(format!("profile-budget-exceeded:{file}"));
            }
        }
    }
    let _ = (state, OWNER_SCOPE, continuity_text_hash, add_text_hashes_unused);
    None
}

fn add_text_hashes_unused() {}
