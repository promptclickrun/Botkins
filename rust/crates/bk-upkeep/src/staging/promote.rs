//! Promotes a staged run: the checked files are written in one go with a journal beside them, so a
//! crash can be finished or undone, then the ledger row is added (`promoteStaged` of `upkeep-staging.mjs`).
//! The state is held for the whole critical section, which is plain file work and never waits.

use std::path::Path;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, time::now_ms};
use bk_memory::{
    ground::Neighbours,
    guard::{OWNER_SCOPE, is_bot_id},
    live::Effects,
    profile_files::PROMPT_PROFILE_FILES,
};

use super::{
    Cx,
    codes::{controlled_status_summary, sanitize_rejection_code},
    ledger::{append_ledger_row, ledger_has_run_id, prune_undo_copies},
    ops::{apply_mutation, next_token, skill_bots},
    paths::{assert_no_symlinks, assert_pass_id, assert_safe_id, assert_valid_scope, make_promote_id, safe_rm, safe_write, undo_dir},
    validate::{AddedLines, Options, Prepared, Validation, validate_and_rebase},
};

/// How a promote ended.
#[derive(Debug, Default)]
pub struct Outcome {
    pub ok: bool,
    /// "promoted", "duplicate", "stopped", "rejected", "skipped".
    pub status: String,
    pub reason: Option<String>,
    pub promote_id: Option<String>,
    pub run_id: Option<String>,
    pub ledger_row: Option<Value>,
}

impl Outcome {
    fn refused(status: &str, reason: &str) -> Self {
        Self { ok: false, status: status.into(), reason: Some(reason.into()), ..Self::default() }
    }

    fn stopped() -> Self {
        Self { ok: false, status: "stopped".into(), ..Self::default() }
    }
}

/// What a promote is asked.
#[derive(Default)]
pub struct Promote<'a> {
    pub added_lines: Option<&'a AddedLines<'a>>,
    pub reject_on_stale: bool,
    /// Called at the named points; true means "crash here" (tests of a restart in the middle).
    pub fault: Option<&'a (dyn Fn(&str) -> bool + Send + Sync)>,
    pub now: Option<i64>,
}

/// The locks a run needs, in the order they are taken: the bot's, then the owner's.
pub fn lock_keys(manifest: &Value) -> Vec<String> {
    let scopes = manifest.list("scopes");
    let mut keys = Vec::new();
    if scopes.iter().any(|scope| scope.as_str() == Some("bot"))
        && let Some(bot) = manifest.filled("botId")
    {
        keys.push(format!("bot:{bot}"));
    }
    keys.sort();
    if scopes.iter().any(|scope| scope.as_str() == Some("owner")) {
        keys.push("owner".into());
    }
    keys
}

/// Whether this job may write now: never under a different grant than it was started with.
pub fn may_promote(cx: &Cx, state: &bk_state::State, job: &Value) -> bool {
    let policy = &cx.links.policy;
    if !policy.enabled() {
        return !job.has("learningEpoch");
    }
    if job.number("learningEpoch") != Some(policy.epoch() as f64) {
        return false;
    }
    let bot = job.text("botId");
    if job.text("passId") == Some("hill-climber") {
        return bot.is_some_and(|bot| policy.allows(state, bot));
    }
    cx.gate.enabled_for(state, bot, job.text("passId"))
}

fn on(value: &Value, key: &str) -> bool {
    bk_base::json::truthy(value.at(key))
}

fn is_synthesis(target: &Value) -> bool {
    target.text("storeId") == Some("S8")
        || target.text("path").is_some_and(|path| path.starts_with("memory/") && path.ends_with("/alignment/SYNTHESIS.md") && path.matches('/').count() == 3)
}

/// What the sessions of the bots need after targets changed (or changed back with `undo`).
pub fn stale_sessions(state: &bk_state::State, fx: &dyn Neighbours, targets: &[Value], undo: bool) {
    let mut release: Vec<&str> = Vec::new();
    let mut stale: Vec<String> = Vec::new();
    let mut voice: Vec<&str> = Vec::new();
    let mut index = false;
    let add = |list: &mut Vec<String>, id: &str| {
        if !list.iter().any(|held| held == id) {
            list.push(id.to_owned());
        }
    };
    for target in targets {
        let bot = target.filled("botId");
        if undo
            && target.text("storeId") == Some("S8-lesson")
            && let Some(bot) = bot
        {
            add(&mut stale, bot);
        }
        if let Some(path) = target.text("path")
            && path.ends_with(".jsonl")
            && ["/bank/", "/daily/", "/people/", "/groups/"].iter().any(|part| path.contains(part))
        {
            index = true;
        }
        if is_synthesis(target)
            && let Some(bot) = bot
        {
            if undo {
                add(&mut stale, bot);
            }
            if !voice.contains(&bot) {
                voice.push(bot);
            }
            continue;
        }
        if !on(target, "promptVisible") {
            continue;
        }
        let file = target.filled("profileFile");
        if on(target, "isProfile")
            && let Some(bot) = bot
            && file.is_none_or(|file| PROMPT_PROFILE_FILES.contains(&file))
        {
            if !release.contains(&bot) {
                release.push(bot);
            }
        } else if let Some(bot) = bot {
            add(&mut stale, bot);
        } else if target.text("scope") == Some("owner") {
            for bot in state.bots() {
                add(&mut stale, &bot.id);
            }
        }
    }
    for bot in release {
        fx.release_bot_sessions(bot, true);
    }
    for bot in &stale {
        fx.stale_for_bot(bot);
    }
    for bot in voice {
        fx.schedule_voice_context(bot);
    }
    if index {
        fx.rebuild_people_derived(&[]);
    }
}

fn change_lines(buffer: &[u8]) -> usize {
    String::from_utf8_lossy(buffer).split('\n').filter(|line| !js::trim(line).is_empty()).count()
}

fn summarize_change(targets: &[Value], ops: &[Value]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for target in targets {
        parts.push(target.text("path").unwrap_or_default().rsplit('/').next().unwrap_or_default().to_owned());
    }
    for op in ops {
        parts.push(format!("{}:{}", op.text("kind").unwrap_or_default(), js::string(op.at("id"))));
    }
    if parts.is_empty() { "No changes".into() } else { format!("Updated {}", parts.join(", ")) }
}

fn journal_target(item: &Prepared) -> Value {
    let created = on(&item.target, "created");
    json!({
        "scope": item.target.at("scope"),
        "storeId": item.meta.store_id,
        "path": item.target.at("path"),
        "op": item.target.at("op"),
        "created": item.target.at("created"),
        "baseHash": if created { Value::Null } else { item.target.at("baseHash").clone() },
        "newHash": item.target.at("newHash"),
        "addedIds": item.added_ids,
        "patchedUndo": item.patched_undo,
        "promptVisible": item.meta.prompt_visible,
        "isProfile": item.meta.is_profile,
        "profileFile": item.meta.profile_file,
        "botId": item.meta.bot_id,
    })
}

fn crash(options: &Promote, point: &str) -> Result<()> {
    if options.fault.is_some_and(|fault| fault(point)) {
        return Err(Error::new(format!("fault injected at {point}")));
    }
    Ok(())
}

fn journal_text(journal: &Value) -> String {
    format!("{}\n", js::stringify_indented(journal, 2))
}

/// Validates and promotes a staged run folder. The caller holds the locks of [`lock_keys`].
pub fn promote_staged(cx: &Cx, run_dir: &Path, options: &Promote) -> Result<Outcome> {
    let dir = cx.ws.dir();
    let now = options.now.unwrap_or_else(now_ms);
    let Ok(safe_run) = assert_no_symlinks(dir, run_dir) else { return Ok(Outcome::refused("rejected", "unsafe-staging-path")) };
    let Ok(manifest_path) = assert_no_symlinks(dir, &safe_run.join("changeset.json")) else { return Ok(Outcome::refused("rejected", "unsafe-staging-path")) };
    if !manifest_path.exists() {
        return Ok(Outcome::refused("rejected", "missing-changeset"));
    }
    let identified = std::fs::read_to_string(&manifest_path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(|peek| {
        assert_pass_id(peek.at("passId")).is_ok()
            && assert_safe_id(peek.at("runId"), "runId").is_ok()
            && (peek.at("botId").is_null() || peek.text("botId").is_some_and(is_bot_id))
            && peek
                .at("scopes")
                .as_array()
                .is_some_and(|scopes| !scopes.is_empty() && scopes.iter().all(|scope| matches!(scope.as_str(), Some("bot" | "owner"))))
    });
    let Some(peek) = identified else { return Ok(Outcome::refused("rejected", "invalid-manifest-identifiers")) };
    let default_scope = Value::from(peek.filled("botId").unwrap_or(OWNER_SCOPE));
    let primary = peek.get("primaryScope").filter(|scope| !scope.is_null()).unwrap_or(&default_scope);
    let Ok(primary_scope) = assert_valid_scope(primary).map(str::to_owned) else { return Ok(Outcome::refused("rejected", "invalid-scope")) };
    let run_id = peek.text("runId").unwrap_or_default().to_owned();
    let owner_too = peek.list("scopes").iter().any(|scope| scope.as_str() == Some("owner"));

    // Each new entry of memory names the message it comes from, and that message is checked once more below.
    let mut said = Vec::new();
    peek.list("targets").iter().for_each(|target| messages_named(target.at("ops"), &mut said));
    cx.ws.store().read_ahead(|_| said);

    let fx = Effects::new(&*cx.links.neighbours);
    let outcome = {
        let mut state = cx.ws.write();
        if !may_promote(cx, &state, &peek) {
            safe_rm(dir, &safe_run)?;
            return Ok(Outcome::stopped());
        }
        if ledger_has_run_id(dir, &primary_scope, &run_id)? {
            safe_rm(dir, &safe_run)?;
            return Ok(Outcome { ok: true, status: "duplicate".into(), run_id: Some(run_id), ..Outcome::default() });
        }
        let validation = validate_and_rebase(cx, &state, &safe_run, &Options { added_lines: options.added_lines, reject_on_stale: options.reject_on_stale });
        match validation {
            Validation::Refused { status, reason, .. } => {
                let code = sanitize_rejection_code(&reason);
                let targets = peek.list("targets").len();
                let ops = peek.list("workspaceOps").len();
                let row = json!({
                    "promoteId": make_promote_id(now),
                    "runId": peek.at("runId"),
                    "passId": peek.at("passId"),
                    "scopes": peek.at("scopes"),
                    "primaryScope": primary_scope,
                    "botId": peek.at("botId").clone(),
                    "model": peek.get("model").filter(|model| !model.is_null()).cloned().unwrap_or_else(|| "".into()),
                    "cost": peek.get("cost").filter(|cost| !cost.is_null()).cloned().unwrap_or_else(|| 0.into()),
                    "at": now,
                    "status": status,
                    "reason": code,
                    "summary": controlled_status_summary(status, &code, targets as i64, ops as i64),
                    "changes": [],
                    "targets": [],
                    "workspaceOps": [],
                });
                append_ledger_row(dir, &primary_scope, &row)?;
                if owner_too && primary_scope != OWNER_SCOPE {
                    append_ledger_row(dir, OWNER_SCOPE, &row)?;
                }
                safe_rm(dir, &safe_run)?;
                fx.changed();
                Outcome { ok: false, status: status.into(), reason: Some(code), ledger_row: Some(row), ..Outcome::default() }
            }
            Validation::Valid { manifest, targets, ops, dropped_targets, dropped_ops } => {
                if !may_promote(cx, &state, &manifest) {
                    return Ok(Outcome::stopped());
                }
                let done = write_all(cx, &mut state, &fx, &safe_run, &primary_scope, &manifest, &targets, &ops, &dropped_targets, &dropped_ops, options, now)?;
                match done {
                    Some(outcome) => outcome,
                    None => Outcome::stopped(),
                }
            }
        }
    };
    fx.replay();
    Ok(outcome)
}

/// The messages that the sources in a value name, as the chat and the place in it.
fn messages_named(value: &Value, found: &mut Vec<(String, std::ops::Range<usize>)>) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| messages_named(item, found)),
        Value::Object(fields) => {
            if fields.text("type") == Some("chat")
                && let Some(chat) = fields.filled("chatId")
                && let Some(at) = fields.at("message").as_u64().and_then(|at| usize::try_from(at).ok())
            {
                found.push((chat.to_owned(), at..at.saturating_add(1)));
            }
            fields.values().for_each(|item| messages_named(item, found));
        }
        _ => {}
    }
}

/// Steps 1 to 6 of the promote. `None` when the grant was taken away halfway.
#[allow(clippy::too_many_arguments)]
fn write_all(
    cx: &Cx,
    state: &mut bk_state::State,
    fx: &Effects,
    safe_run: &Path,
    primary_scope: &str,
    manifest: &Value,
    targets: &[Prepared],
    ops: &[Value],
    dropped_targets: &[Value],
    dropped_ops: &[Value],
    options: &Promote,
    now: i64,
) -> Result<Option<Outcome>> {
    let dir = cx.ws.dir();
    let promote_id = make_promote_id(now);
    let undo_root = undo_dir(dir, primary_scope, &promote_id)?;

    // The live files are copied first, so a crash never loses what was there.
    for item in targets {
        if !on(&item.target, "created")
            && let Some(live) = &item.live
        {
            let backup = assert_no_symlinks(dir, &undo_root.join(item.target.text("path").unwrap_or_default()))?;
            safe_write(dir, &backup, live)?;
        }
    }
    crash(options, "after-undo-backup")?;

    let journal_ops: Vec<Value> = ops
        .iter()
        .map(|op| {
            let mut out = op.clone();
            out.put("promotedUpdatedAt", next_token(op.at("expectedUpdatedAt"), now));
            out
        })
        .collect();
    let journal_targets: Vec<Value> = targets.iter().map(journal_target).collect();
    let mut changes: Vec<Value> = targets
        .iter()
        .map(|item| {
            let before = item.live.as_deref().map_or(0, change_lines) as i64;
            let after = change_lines(&item.final_buf) as i64;
            let path = item.target.text("path").unwrap_or_default();
            let name = path.rsplit('/').next().unwrap_or_default();
            json!({
                "path": path,
                "op": item.target.at("op"),
                "created": item.target.at("created"),
                "added": (after - before).max(0),
                "removed": (before - after).max(0),
                "entryIds": item.added_ids,
                "summary": js::head(&format!("{} {name}", if on(&item.target, "created") { "Created" } else { "Updated" }), 140),
            })
        })
        .collect();
    for dropped in dropped_targets {
        let path = dropped.text("path").unwrap_or_default();
        changes.push(json!({
            "path": path, "op": dropped.at("op"), "created": false, "added": 0, "removed": 0, "entryIds": [], "rebased": "skipped",
            "summary": js::head(&format!("Skipped stale {}", path.rsplit('/').next().unwrap_or_default()), 140),
        }));
    }

    let mut journal = json!({});
    if manifest.has("learningEpoch") {
        journal.put("learningEpoch", manifest.at("learningEpoch").clone());
    }
    for (key, value) in [
        ("promoteId", Value::from(promote_id.as_str())),
        ("runId", manifest.at("runId").clone()),
        ("passId", manifest.at("passId").clone()),
        ("scopes", manifest.at("scopes").clone()),
        ("primaryScope", primary_scope.into()),
        ("botId", manifest.at("botId").clone()),
        ("model", manifest.get("model").filter(|model| !model.is_null()).cloned().unwrap_or_else(|| "".into())),
        ("cost", manifest.get("cost").filter(|cost| !cost.is_null()).cloned().unwrap_or_else(|| 0.into())),
        ("startedAt", manifest.at("startedAt").clone()),
        ("promotedAt", now.into()),
        ("summary", if bk_base::json::truthy(manifest.at("summary")) { manifest.at("summary").clone() } else { "".into() }),
        ("state", "promoting".into()),
        ("targets", Value::Array(journal_targets.clone())),
        ("workspaceOps", Value::Array(journal_ops.clone())),
    ] {
        journal.put(key, value);
    }
    let journal_path = assert_no_symlinks(dir, &safe_run.join("promote.json"))?;
    safe_write(dir, &journal_path, journal_text(&journal).as_bytes())?;
    crash(options, "after-promote-journal")?;
    if !may_promote(cx, state, &journal) {
        safe_rm(dir, safe_run)?;
        return Ok(None);
    }

    let mut rotate: Vec<&str> = Vec::new();
    for (index, item) in targets.iter().enumerate() {
        safe_write(dir, &item.live_path, &item.final_buf)?;
        if item.meta.store_id == "S11-brief"
            && let Some(goal) = item.meta.goal_id.as_deref()
            && !rotate.contains(&goal)
        {
            rotate.push(goal);
        }
        crash(options, &format!("after-target:{index}"))?;
    }
    for goal in rotate {
        cx.links.hill.rotate_goal_briefs(dir, goal);
    }

    if !journal_ops.is_empty() {
        let bot = manifest.text("botId");
        for op in &journal_ops {
            apply_mutation(state, cx.links, op, bot, op.at("patch"), op.at("promotedUpdatedAt"));
        }
        for bot_id in skill_bots(&journal_ops, bot) {
            if state.bot(&bot_id).is_some() {
                cx.links.hill.skills_changed(&bot_id);
                fx.release_bot_sessions(&bot_id, true);
                fx.stale_for_bot(&bot_id);
            }
        }
        crash(options, "after-workspace-ops")?;
    }
    crash(options, "before-ledger")?;

    let full_summary =
        if bk_base::json::truthy(manifest.at("summary")) { js::string(manifest.at("summary")) } else { summarize_change(&journal_targets, &journal_ops) };
    let summary = js::head(&full_summary, 140);
    let mut row = json!({
        "promoteId": promote_id.as_str(),
        "runId": manifest.at("runId"),
        "passId": manifest.at("passId"),
        "scopes": manifest.at("scopes"),
        "primaryScope": primary_scope,
        "botId": manifest.at("botId").clone(),
        "model": journal.at("model"),
        "cost": journal.at("cost"),
        "at": now,
        "status": "promoted",
        "summary": summary,
        "changes": changes,
        "targets": journal_targets,
        "workspaceOps": journal_ops,
    });
    if !dropped_ops.is_empty() {
        row.put("droppedOps", Value::Array(dropped_ops.to_vec()));
    }
    append_ledger_row(dir, primary_scope, &row)?;
    if manifest.list("scopes").iter().any(|scope| scope.as_str() == Some("owner")) && primary_scope != OWNER_SCOPE {
        append_ledger_row(dir, OWNER_SCOPE, &row)?;
    }

    journal.put("state", "done");
    safe_write(dir, &journal_path, journal_text(&journal).as_bytes())?;
    crash(options, "after-ledger")?;
    safe_rm(dir, safe_run)?;
    prune_undo_copies(dir, primary_scope, now)?;
    stale_sessions(state, fx, journal.list("targets"), false);
    fx.changed();
    Ok(Some(Outcome {
        ok: true,
        status: "promoted".into(),
        promote_id: Some(promote_id),
        run_id: manifest.text("runId").map(str::to_owned),
        ledger_row: Some(row),
        reason: None,
    }))
}
