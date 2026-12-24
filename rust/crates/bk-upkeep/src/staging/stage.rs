//! Staging a change set: each target is written to a folder of its own, with the hash it was made
//! against and the hash it will have, and a manifest says what was meant (`stageChangeSet`).

use std::path::PathBuf;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::truthy, now_ms};
use bk_memory::guard::{OWNER_SCOPE, caps, is_bot_id};

use super::{
    Cx,
    jsonl::{Replay, apply_ops, erase_keys, parse_jsonl, serialize_jsonl, validate_ops_structure},
    paths::{
        assert_no_symlinks, assert_pass_id, assert_safe_id, assert_valid_scope, make_run_id, read_bytes, resolve_data_path, safe_mkdir, safe_rm, safe_write,
        sha256, staging_root,
    },
};

/// A change set that was staged.
#[derive(Debug)]
pub struct Staged {
    pub run_dir: PathBuf,
    pub manifest: Value,
}

fn field_or<'a>(change_set: &'a Value, key: &str, default: &'a Value) -> &'a Value {
    change_set.get(key).unwrap_or(default)
}

/// Writes a candidate change set to `<data>/upkeep/staging/<pass>/<run>/`. A target either has `content` (op `replace`)
/// or structured `ops` (`jsonl-append`, `jsonl-patch`). Refuses with a sentence when anything is wrong.
pub fn stage_change_set(cx: &Cx, change_set: &Value) -> Result<Staged> {
    if !change_set.is_object() {
        return Err(Error::new("Missing changeSet."));
    }
    let dir = cx.ws.dir();
    let null = Value::Null;
    let pass_id = assert_pass_id(change_set.at("passId"))?.to_owned();
    let bot = field_or(change_set, "botId", &null);
    let model = change_set.get("model").cloned().unwrap_or_else(|| Value::from(""));
    let started_at = change_set.get("startedAt").cloned().unwrap_or_else(|| json::number(now_ms() as f64));
    let cost = change_set.get("cost").cloned().unwrap_or_else(|| Value::from(0));
    let summary = change_set.get("summary").cloned().unwrap_or_else(|| Value::from(""));
    let window = change_set.get("window").cloned().unwrap_or_else(|| Value::from(""));

    let mut scopes: Vec<String> = Vec::new();
    let listed: Vec<Value> = if change_set.at("scopes").is_array() {
        change_set.list("scopes").to_vec()
    } else if truthy(bot) {
        vec![Value::from("bot")]
    } else {
        vec![Value::from("owner")]
    };
    for scope in &listed {
        let text = scope.as_str().map_or_else(|| js::string(scope), str::to_owned);
        if !scopes.contains(&text) {
            scopes.push(text);
        }
    }
    if scopes.is_empty() || !scopes.iter().all(|scope| scope == "bot" || scope == "owner") {
        return Err(Error::new("Upkeep scopes must contain 'bot' and/or 'owner'."));
    }
    if scopes.iter().any(|scope| scope == "bot") && !bot.as_str().is_some_and(is_bot_id) {
        return Err(Error::new("Bot-scoped upkeep pass requires a valid botId."));
    }
    if !bot.is_null() && !bot.as_str().is_some_and(is_bot_id) {
        return Err(Error::new("Invalid upkeep botId."));
    }
    let bot_id = bot.as_str();
    let primary_default = Value::from(bot_id.filter(|id| !id.is_empty()).unwrap_or(OWNER_SCOPE));
    let primary = change_set.get("primaryScope").filter(|scope| !scope.is_null()).unwrap_or(&primary_default);
    let primary_scope = assert_valid_scope(primary)?.to_owned();
    let window_text = if truthy(&window) { js::string(&window) } else { js::string(&started_at) };
    let scope_names: Vec<&str> = scopes.iter().map(String::as_str).collect();
    let made = make_run_id(&pass_id, &scope_names, bot_id, &window_text);
    let given = change_set.at("runId");
    let made_value = Value::from(made);
    let run_id = assert_safe_id(if truthy(given) { given } else { &made_value }, "runId")?.to_owned();
    let run_dir = assert_no_symlinks(dir, &staging_root(dir)?.join(&pass_id).join(&run_id))?;
    if run_dir.exists() {
        safe_rm(dir, &run_dir)?;
    }
    safe_mkdir(dir, &run_dir.join("files"))?;
    let cleanup = || safe_rm(dir, &run_dir);

    let mut staged_targets: Vec<Value> = Vec::new();
    let mut total_bytes = 0usize;
    for raw in change_set.list("targets") {
        let path = resolve_data_path(dir, raw.at("path"))?;
        let live = read_bytes(&path.full, Some(dir));
        let created = if raw.has("created") { truthy(raw.at("created")) } else { live.is_none() };
        let base_hash = if raw.has("baseHash") { raw.at("baseHash").clone() } else { live.as_ref().map_or(Value::Null, |bytes| Value::from(sha256(bytes))) };
        let op = if raw.at("op").is_null() { "replace".to_owned() } else { js::string(raw.at("op")) };
        let ops = raw.at("ops");
        let staged: Vec<u8>;
        if op == "jsonl-append" || op == "jsonl-patch" {
            if raw.has("content") && !truthy(ops) {
                cleanup()?;
                return Err(Error::new(format!("Target {} requires structured ops for {op}.", path.clean)));
            }
            if let Err(reason) = validate_ops_structure(&op, ops) {
                cleanup()?;
                return Err(Error::new(format!("Invalid JSONL ops for {}: {reason}", path.clean)));
            }
            let records = match live.as_ref().map(|bytes| parse_jsonl(&String::from_utf8_lossy(bytes))) {
                None => Vec::new(),
                Some(Ok(records)) => records,
                Some(Err(reason)) => {
                    cleanup()?;
                    return Err(Error::new(format!("Live JSONL is unreadable: {reason}")));
                }
            };
            let keys = erase_keys(dir, cx.host_key);
            match apply_ops(&records, ops, &Replay { keys: &keys, erased: None, rebase: false }) {
                Ok(applied) => staged = serialize_jsonl(&applied.records).into_bytes(),
                Err(reason) => {
                    cleanup()?;
                    return Err(Error::new(format!("Staging JSONL op failed: {reason}")));
                }
            }
        } else if op == "replace" {
            if !raw.has("content") {
                cleanup()?;
                return Err(Error::new(format!("Target {} needs content.", path.clean)));
            }
            staged = js::string(raw.at("content")).into_bytes();
        } else {
            cleanup()?;
            return Err(Error::new(format!("Unknown target op: {op}")));
        }
        total_bytes += staged.len();
        if total_bytes > caps::STAGING_RUN_BYTES {
            cleanup()?;
            return Err(Error::new("Staged change set exceeds the 4 MiB per-run staging cap."));
        }
        let staged_path = assert_no_symlinks(dir, &run_dir.join("files").join(&path.clean))?;
        safe_write(dir, &staged_path, &staged)?;
        let scope = match raw.at("scope") {
            scope if !scope.is_null() => scope.clone(),
            _ if path.clean.starts_with("memory/@owner/") => Value::from("owner"),
            _ if path.clean.starts_with("goals/") => Value::from("goals"),
            _ => Value::from("bot"),
        };
        let mut target = Map::new();
        target.insert("scope".into(), scope);
        target.insert("path".into(), Value::from(path.clean.as_str()));
        target.insert("op".into(), Value::from(op.as_str()));
        target.insert("created".into(), Value::from(created));
        target.insert("baseHash".into(), if created { Value::Null } else { base_hash });
        target.insert("newHash".into(), Value::from(sha256(&staged)));
        if truthy(ops) {
            target.insert("ops".into(), ops.clone());
        }
        staged_targets.push(Value::Object(target));
    }

    // The inverse a caller may have sent is ignored: it is derived from what is live when the change is promoted.
    let workspace_ops: Vec<Value> = change_set
        .list("workspaceOps")
        .iter()
        .map(|op| {
            let mut out = Map::new();
            for key in ["kind", "id"] {
                if op.has(key) {
                    out.insert(key.into(), op.at(key).clone());
                }
            }
            if op.has("botId") {
                out.insert("botId".into(), op.at("botId").clone());
            }
            if op.has("expectedUpdatedAt") {
                out.insert("expectedUpdatedAt".into(), op.at("expectedUpdatedAt").clone());
            }
            if op.has("patch") {
                out.insert("patch".into(), op.at("patch").clone());
            }
            Value::Object(out)
        })
        .collect();

    let mut manifest = json!({});
    if cx.links.policy.enabled() {
        manifest.put("learningEpoch", cx.links.policy.epoch());
    }
    manifest.put("runId", run_id.as_str());
    manifest.put("passId", pass_id.as_str());
    manifest.put("scopes", scopes);
    manifest.put("primaryScope", primary_scope);
    manifest.put("botId", bot.clone());
    manifest.put("model", model);
    manifest.put("startedAt", started_at);
    manifest.put("cost", if cost.as_f64().is_some_and(f64::is_finite) && cost.is_number() { cost } else { Value::from(0) });
    manifest.put("summary", if summary.is_null() { String::new() } else { js::string(&summary) });
    manifest.put("targets", staged_targets);
    manifest.put("workspaceOps", workspace_ops);
    let bytes = format!("{}\n", js::stringify_indented(&manifest, 2)).into_bytes();
    if total_bytes + bytes.len() > caps::STAGING_RUN_BYTES {
        cleanup()?;
        return Err(Error::new("Staged change set exceeds the 4 MiB per-run staging cap."));
    }
    safe_write(dir, &run_dir.join("changeset.json"), &bytes)?;
    Ok(Staged { run_dir, manifest })
}
