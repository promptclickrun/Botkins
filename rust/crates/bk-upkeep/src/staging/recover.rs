//! Finishes or quarantines the promotes a crash left half done, and sweeps old staging and
//! quarantine folders (`recoverStaging` of `upkeep-staging.mjs`).

use std::{
    fs,
    path::{Path, PathBuf},
    time::SystemTime,
};

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_memory::{
    guard::{OWNER_SCOPE, is_bot_id},
    live::{Effects, Live},
};

use super::{
    Cx,
    codes::{controlled_status_summary, sanitize_rejection_code},
    jsonl::{is_plain_object, same},
    ledger::{append_ledger_row, prune_undo_copies},
    locks::Locks,
    ops::{OpOpts, View, apply_mutation, skill_bots, validate_op},
    paths::{
        Scopes, assert_no_symlinks, assert_pass_id, assert_safe_id, assert_valid_scope, classify_target, is_pass_id, is_safe_id, make_promote_id,
        quarantine_root, read_bytes, resolve_data_path, safe_mkdir, safe_rename, safe_rm, sha256, staging_root, undo_dir,
    },
    promote::{lock_keys, may_promote, scopes_of, stale_sessions},
    ready::Ready,
};

const QUARANTINE_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const STAGING_TTL_MS: i64 = 24 * 60 * 60 * 1000;

/// What a recovery did.
#[derive(Debug, Default)]
pub struct Report {
    pub completed: Vec<String>,
    pub quarantined: Vec<String>,
    pub swept: Vec<String>,
}

fn mtime_ms(path: &Path) -> i64 {
    fs::symlink_metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(0))
}

fn subdirs(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir() && !kind.is_symlink()))
        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry.path()))
        .collect();
    out.sort();
    out
}

/// Recovers at startup. `locks` keeps a recovery from running into a pass that is promoting now.
pub async fn recover_staging(cx: &Cx<'_>, locks: &Locks, now: i64) -> Result<Report> {
    let dir = cx.ws.dir();
    let root = staging_root(dir)?;
    let mut report = Report::default();
    if !root.exists() {
        return Ok(report);
    }
    let q_root = quarantine_root(dir)?;
    for (name, path) in subdirs(&q_root) {
        if !is_safe_id(&name) {
            continue;
        }
        let path = assert_no_symlinks(dir, &path)?;
        if now - mtime_ms(&path) > QUARANTINE_TTL_MS {
            safe_rm(dir, &path)?;
            report.swept.push(path.to_string_lossy().into_owned());
        }
    }
    for (pass_name, pass_path) in subdirs(&root) {
        if pass_name == "quarantine" || !is_pass_id(&pass_name) {
            continue;
        }
        let pass_dir = assert_no_symlinks(dir, &pass_path)?;
        for (run_name, run_path) in subdirs(&pass_dir) {
            if !is_safe_id(&run_name) {
                continue;
            }
            let run_dir = assert_no_symlinks(dir, &run_path)?;
            let journal_path = run_dir.join("promote.json");
            if !journal_path.exists() {
                safe_rm(dir, &run_dir)?;
                report.swept.push(run_dir.to_string_lossy().into_owned());
                continue;
            }
            let journal = assert_no_symlinks(dir, &journal_path)
                .ok()
                .and_then(|_| fs::read_to_string(&journal_path).ok())
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            let Some(journal) = journal else {
                safe_rm(dir, &run_dir)?;
                report.swept.push(run_dir.to_string_lossy().into_owned());
                continue;
            };
            let primary = journal_scope(&journal);
            let Some(primary) = primary else {
                let name = make_promote_id(now);
                quarantine_folder(dir, &q_root, &run_dir, &name)?;
                let row = json!({
                    "promoteId": name.as_str(), "runId": run_name, "passId": pass_name, "scopes": ["owner"], "primaryScope": OWNER_SCOPE, "botId": null,
                    "model": "", "cost": 0, "at": now, "status": "rejected", "reason": "recovery: invalid-journal",
                    "summary": controlled_status_summary("quarantined", "recovery: invalid-journal", 0, 0),
                    "changes": [], "targets": [], "workspaceOps": [],
                });
                append_ledger_row(dir, OWNER_SCOPE, &row)?;
                report.quarantined.push(name);
                continue;
            };
            let keys = lock_keys(&journal);
            locks.with(&keys, || recover_one(cx, &run_dir, &run_name, &q_root, &journal, &primary, now, &mut report)).await?;
        }
    }
    Ok(report)
}

/// The primary scope of a journal when its identifiers are all sound.
fn journal_scope(journal: &Value) -> Option<String> {
    if assert_pass_id(journal.at("passId")).is_err()
        || assert_safe_id(journal.at("runId"), "runId").is_err()
        || assert_safe_id(journal.at("promoteId"), "promoteId").is_err()
    {
        return None;
    }
    let scopes = journal.at("scopes").as_array()?;
    if scopes.is_empty() || !scopes.iter().all(|scope| matches!(scope.as_str(), Some("bot" | "owner"))) {
        return None;
    }
    let bot = journal.at("botId");
    if !bot.is_null() && !bot.as_str().is_some_and(is_bot_id) {
        return None;
    }
    if scopes.iter().any(|scope| scope.as_str() == Some("bot")) && !journal.text("botId").is_some_and(is_bot_id) {
        return None;
    }
    let default = Value::from(journal.filled("botId").unwrap_or(OWNER_SCOPE));
    let wanted = journal.get("primaryScope").filter(|scope| !scope.is_null()).unwrap_or(&default);
    assert_valid_scope(wanted).ok().map(str::to_owned)
}

fn quarantine_folder(dir: &Path, q_root: &Path, run_dir: &Path, name: &str) -> Result<()> {
    safe_mkdir(dir, q_root)?;
    let dest = assert_no_symlinks(dir, &q_root.join(name))?;
    if dest.exists() {
        safe_rm(dir, &dest)?;
    }
    safe_rename(dir, run_dir, &dest)
}

fn ledger_row(journal: &Value, primary: &str, at: i64, status: &str, extra: &[(&str, Value)]) -> Value {
    let mut row = json!({
        "promoteId": journal.at("promoteId"),
        "runId": journal.at("runId"),
        "passId": journal.at("passId"),
        "scopes": journal.at("scopes"),
        "primaryScope": primary,
        "botId": journal.at("botId").clone(),
        "model": journal.get("model").filter(|model| !model.is_null()).cloned().unwrap_or_else(|| "".into()),
        "cost": journal.get("cost").filter(|cost| !cost.is_null()).cloned().unwrap_or_else(|| 0.into()),
        "at": at,
        "status": status,
    });
    for (key, value) in extra {
        row.put(key, value.clone());
    }
    row
}

/// The scopes whose ledgers get a row of this run.
fn both<'a>(journal: &Value, primary: &'a str) -> impl Iterator<Item = &'a str> + use<'a> {
    scopes_of(primary, journal.list("scopes").iter().any(|scope| scope.as_str() == Some("owner")))
}

fn append_both(dir: &Path, journal: &Value, primary: &str, row: &Value) -> Result<()> {
    both(journal, primary).try_for_each(|scope| append_ledger_row(dir, scope, row).map(drop))
}

fn summary_of(journal: &Value) -> String {
    let said = if bk_base::json::truthy(journal.at("summary")) {
        js::string(journal.at("summary"))
    } else {
        summarize(journal.list("targets"), journal.list("workspaceOps"))
    };
    js::head(&said, 140).to_owned()
}

fn summarize(targets: &[Value], ops: &[Value]) -> String {
    let mut parts: Vec<String> =
        targets.iter().map(|target| target.text("path").unwrap_or_default().rsplit('/').next().unwrap_or_default().to_owned()).collect();
    parts.extend(ops.iter().map(|op| format!("{}:{}", op.text("kind").unwrap_or_default(), js::string(op.at("id")))));
    if parts.is_empty() { "No changes".into() } else { format!("Updated {}", parts.join(", ")) }
}

struct Step {
    live_path: PathBuf,
    live: Option<Vec<u8>>,
    staged: Option<Vec<u8>>,
    created: bool,
    path: String,
}

#[allow(clippy::too_many_arguments)]
fn recover_one(cx: &Cx, run_dir: &Path, run_name: &str, q_root: &Path, journal: &Value, primary: &str, now: i64, report: &mut Report) -> Result<()> {
    let dir = cx.ws.dir();
    let promote_id = journal.text("promoteId").unwrap_or_default().to_owned();
    let journal_path = run_dir.join("promote.json");
    let state_name = journal.text("state");
    if state_name == Some("done") {
        let row = ledger_row(
            journal,
            primary,
            journal.number("promotedAt").map_or(now, |at| at as i64),
            "promoted",
            &[
                ("summary", summary_of(journal).into()),
                ("targets", journal.get("targets").cloned().unwrap_or_else(|| json!([]))),
                ("workspaceOps", journal.get("workspaceOps").cloned().unwrap_or_else(|| json!([]))),
            ],
        );
        append_both(dir, journal, primary, &row)?;
        safe_rm(dir, run_dir)?;
        report.completed.push(promote_id);
        return Ok(());
    }
    if state_name != Some("promoting") {
        if now - mtime_ms(run_dir) > STAGING_TTL_MS {
            safe_rm(dir, run_dir)?;
            report.swept.push(run_dir.to_string_lossy().into_owned());
        }
        return Ok(());
    }
    let target_count = journal.list("targets").len() as i64;
    let op_count = journal.list("workspaceOps").len() as i64;
    let quarantine = |code: &str, report: &mut Report| -> Result<()> {
        let reason = sanitize_rejection_code(code);
        let name = if is_safe_id(&promote_id) { promote_id.as_str() } else { run_name };
        quarantine_folder(dir, q_root, run_dir, name)?;
        let row = ledger_row(
            journal,
            primary,
            now,
            "rejected",
            &[
                ("reason", reason.clone().into()),
                ("summary", controlled_status_summary("quarantined", &reason, target_count, op_count).into()),
                ("changes", json!([])),
                ("targets", json!([])),
                ("workspaceOps", json!([])),
            ],
        );
        append_both(dir, journal, primary, &row)?;
        report.quarantined.push(promote_id.clone());
        Ok(())
    };
    if !journal.at("targets").is_array() || !journal.at("workspaceOps").is_array() {
        return quarantine("recovery: invalid-journal", report);
    }

    let names: Vec<&str> = journal.list("scopes").iter().map(|scope| scope.as_str().unwrap_or("")).collect();
    let scopes = Scopes::of(&names, journal.text("botId"));
    let row = ledger_row(
        journal,
        primary,
        journal.number("promotedAt").map_or(now, |at| at as i64),
        "promoted",
        &[
            ("recovered", true.into()),
            ("summary", summary_of(journal).into()),
            ("targets", journal.at("targets").clone()),
            ("workspaceOps", journal.at("workspaceOps").clone()),
        ],
    );
    let mut done = journal.clone();
    done.put("state", "done");
    let done = format!("{}\n", js::stringify_indented(&done, 2));

    // What will most likely be written is written beside its place while the state is free.
    let mut ready = Ready::new(dir, &promote_id);
    let undo_root = undo_dir(dir, primary, &promote_id)?;
    for path in journal.list("targets").iter().filter_map(|target| target.text("path")) {
        let Ok(live_path) = resolve_data_path(dir, &Value::from(path)).map(|resolved| resolved.full) else { continue };
        if let Ok(backup) = assert_no_symlinks(dir, &undo_root.join(path))
            && !backup.exists()
            && let Some(live) = read_bytes(&live_path, Some(dir))
        {
            ready.make(&backup, &live);
        }
        if let Some(staged) = read_bytes(&run_dir.join("files").join(path), Some(dir)) {
            ready.make(&live_path, &staged);
        }
    }
    both(journal, primary).for_each(|scope| ready.make_row(scope, &row));
    ready.make(&journal_path, done.as_bytes());

    let fx = Effects::new(&*cx.links.neighbours);
    let mut state = cx.ws.write();

    // Everything is checked before anything is written.
    let mut plan: Vec<Step> = Vec::new();
    for target in journal.list("targets") {
        let Some(path) = target.text("path").filter(|_| is_plain_object(target)) else { return quarantine("recovery: invalid-target", report) };
        if classify_target(path, scopes).is_err() {
            return quarantine("recovery: invalid-target", report);
        }
        let Ok(live_path) = resolve_data_path(dir, &Value::from(path)).map(|resolved| resolved.full) else {
            return quarantine("recovery: unsafe-target-path", report);
        };
        let live = read_bytes(&live_path, Some(dir));
        let live_hash = live.as_ref().map(|bytes| sha256(bytes));
        let created = bk_base::json::truthy(target.at("created"));
        let pre = if created { None } else { target.text("baseHash") };
        let post = target.text("newHash");
        if live_hash.as_deref() != pre && live_hash.as_deref() != post {
            return quarantine("recovery: diverged", report);
        }
        let mut staged = None;
        if live_hash.as_deref() != post {
            let Ok(file) = assert_no_symlinks(dir, &run_dir.join("files").join(path)) else { return quarantine("recovery: unsafe-staged-path", report) };
            let bytes = read_bytes(&file, Some(dir));
            if bytes.as_ref().is_none_or(|bytes| Some(sha256(bytes).as_str()) != post) {
                return quarantine("recovery: missing-staged-copy", report);
            }
            staged = bytes;
        }
        plan.push(Step { live_path, live, staged, created, path: path.to_owned() });
    }

    let mut op_plan: Vec<(&Value, bool)> = Vec::new();
    {
        let live = Live::new(cx.ws, &state);
        let view = View { state: &state, ground: &live, links: cx.links };
        for op in journal.list("workspaceOps") {
            let opts = |mode| OpOpts { bot_id: journal.text("botId"), scopes, mode, require_target: false };
            let patch = validate_op(&view, op, &opts("patch"));
            if patch.is_err() || validate_op(&view, op, &opts("inverse")).is_err() {
                return quarantine("recovery: invalid-workspace-op", report);
            }
            let Some(current) = patch.ok().flatten() else { return quarantine("recovery: workspace-op-diverged", report) };
            let expected = same(&current.token, op.at("expectedUpdatedAt"));
            if !expected && !same(&current.token, op.at("promotedUpdatedAt")) {
                return quarantine("recovery: workspace-op-diverged", report);
            }
            if expected && op.text("kind") == Some("board-retire") && current.item.is_none_or(|item| item.text("status") != Some("open")) {
                return quarantine("recovery: workspace-op-diverged", report);
            }
            op_plan.push((op, expected));
        }
    }
    if !may_promote(cx, &state, journal) && (plan.iter().any(|step| step.staged.is_some()) || op_plan.iter().any(|(_, apply)| *apply)) {
        return quarantine("recovery: learning-disabled", report);
    }

    // Copies for undo that the crash kept from being made.
    for step in &plan {
        if step.staged.is_some()
            && !step.created
            && let Some(live) = &step.live
        {
            let backup = assert_no_symlinks(dir, &undo_root.join(&step.path))?;
            if !backup.exists() {
                ready.write(&backup, live)?;
            }
        }
    }
    for step in &plan {
        if let Some(staged) = &step.staged {
            ready.write(&step.live_path, staged)?;
        }
    }
    let mut changed = false;
    for (op, apply) in &op_plan {
        if *apply {
            apply_mutation(&mut state, cx.links, op, journal.text("botId"), op.at("patch"), op.at("promotedUpdatedAt"));
            changed = true;
        }
    }
    if changed {
        for bot in skill_bots(journal.list("workspaceOps"), journal.text("botId")) {
            if state.bot(&bot).is_some() {
                cx.links.hill.skills_changed(&bot);
                bk_memory::ground::Neighbours::release_bot_sessions(&fx, &bot, true);
                bk_memory::ground::Neighbours::stale_for_bot(&fx, &bot);
            }
        }
    }
    for scope in both(journal, primary) {
        ready.append(scope, &row)?;
    }
    ready.write(&journal_path, done.as_bytes())?;
    safe_rm(dir, run_dir)?;
    prune_undo_copies(dir, primary, now)?;
    stale_sessions(&state, &fx, journal.list("targets"), false);
    drop(state);
    ready.settle();
    fx.replay();
    report.completed.push(promote_id);
    Ok(())
}
