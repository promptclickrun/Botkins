//! The commands of `desktop/cli/commands/workspace-store.mjs`.

use std::path::PathBuf;

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{get, show, string, yes},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Value, js, json};
use bk_state::older;

/// The commands of `cli/commands/workspace-store.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("workspace", Node::group("Inspect or migrate the workspace store (SQLite)", vec![
                ("migrate", Node::leaf("Migrate workspace.json to SQLite (workspace.db)", "botkins workspace migrate [--dry-run]", migrate)
                    .options(vec![Opt::flag("dry-run", "Validate import and verify row counts in memory without modifying files on disk")])
                    .details("Imports workspace.json (and any pending turn checkpoints) into workspace.db in one transaction, verifies all row counts, and renames workspace.json to workspace.json.migrated-<timestamp>. Idempotent when workspace.db already exists. Pass --dry-run to check timing and counts without changing disk.")),
                ("status", Node::leaf("Show the workspace store backend, size and row counts", "botkins workspace status", status)),
                ("export", Node::leaf("Export workspace.db back to workspace.json (backup or downgrade)", "botkins workspace export [--out <path>]", export)
                    .options(vec![Opt::text("out", "value", "Destination JSON path (defaults to <data>/workspace.json)")])
                    .details("Reads the full workspace state from workspace.db (including all run-step payloads) and writes it atomically as JSON (mode 0600). Stop Botkins first before downgrading to an older release that reads workspace.json.")),
            ])),
    ]
}

/// `<root>/data`, the standard layout, or `<root>` itself when `--data-dir` points straight at a folder that
/// holds a workspace.
fn folder(context: &Context) -> PathBuf {
    let holds = |folder: &PathBuf| folder.join("workspace.db").exists() || folder.join("workspace.json").exists();
    if !holds(&context.paths.data_dir) && holds(&context.paths.root) { context.paths.root.clone() } else { context.paths.data_dir.clone() }
}

fn no_words(context: &Context, verb: &str) -> Result<()> {
    if context.args.is_empty() { Ok(()) } else { Err(usage(format!("`botkins workspace {verb}` takes no positional arguments."))) }
}

fn bytes(value: Option<&Value>) -> String {
    let bytes = value.and_then(Value::as_f64).unwrap_or(0.0);
    if bytes < 1024.0 {
        format!("{} B", js::number(bytes))
    } else if bytes < 1024.0 * 1024.0 {
        format!("{} KB", js::fixed(bytes / 1024.0, 1))
    } else {
        format!("{} MB", js::fixed(bytes / (1024.0 * 1024.0), 2))
    }
}

const TABLES: [(&str, &str); 14] = [
    ("bots", "bots"),
    ("chats", "chats"),
    ("messages", "messages"),
    ("routines", "routines"),
    ("runs", "runs"),
    ("run_steps", "runSteps"),
    ("tasks", "tasks"),
    ("notes", "notes"),
    ("projects", "projects"),
    ("spaces", "spaces"),
    ("panels", "panels"),
    ("workflows", "workflows"),
    ("workflow_runs", "workflowRuns"),
    ("kv", "kvKeys"),
];

fn counts(result: &Value) -> String {
    let counts = get(result, "counts").cloned().unwrap_or_else(|| json!({}));
    let rows: Vec<Vec<String>> = TABLES.iter().map(|(name, key)| vec![(*name).to_owned(), show(get(&counts, key))]).collect();
    table(&["TABLE", "ROWS"], &rows)
}

fn times(result: &Value) -> String {
    let ms = |key: &str| show(get(result, key));
    format!("Read: {} ms  Import + verify: {} ms  Total: {} ms", ms("readMs"), ms("importMs"), ms("totalMs"))
}

fn migrate(context: &mut Context) -> Result<i32> {
    no_words(context, "migrate")?;
    let result =
        older::migrate(&folder(context), context.flag("dry-run")).map_err(|error| CliError::new(format!("Workspace migration failed: {}", error.message())))?;
    context.print_with(&result, |result| {
        let part = |key: &str| show(get(result, key));
        let lines = match string(get(result, "status")) {
            Some("already-migrated") => {
                vec![format!("Workspace is already on SQLite ({}, {}).", part("dbPath"), bytes(get(result, "dbBytes"))), String::new(), counts(result)]
            }
            Some("empty") => vec![format!("No workspace.json or workspace.db found in {}.", part("dir"))],
            Some("dry-run") => vec![
                format!("Dry run succeeded for {} ({}). No files were changed.", part("jsonPath"), bytes(get(result, "jsonBytes"))),
                times(result),
                String::new(),
                counts(result),
            ],
            _ => vec![
                format!("Migrated {} ({}) -> {} ({}).", part("jsonPath"), bytes(get(result, "jsonBytes")), part("dbPath"), bytes(get(result, "dbBytes"))),
                format!("Backup: {}", part("backupPath")),
                times(result),
                String::new(),
                counts(result),
            ],
        };
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn status(context: &mut Context) -> Result<i32> {
    no_words(context, "status")?;
    let result = older::status(&folder(context))?;
    context.print_with(&result, |result| {
        let part = |key: &str| show(get(result, key));
        match string(get(result, "backend")) {
            Some("sqlite") => {
                let wal = if yes(get(result, "walBytes")) { format!(", WAL {}", bytes(get(result, "walBytes"))) } else { String::new() };
                [
                    format!("Backend: sqlite ({} mode)", part("journalMode")),
                    format!("Path:    {} ({}{wal})", part("path"), bytes(get(result, "bytes"))),
                    String::new(),
                    counts(result),
                ]
                .join("\n")
            }
            Some("json") => format!(
                "Backend: json\nPath:    {} ({})\nRun `botkins workspace migrate --dry-run` to check SQLite migration.",
                part("path"),
                bytes(get(result, "bytes"))
            ),
            _ => format!("No workspace store found in {}.", part("dir")),
        }
    });
    Ok(Exit::OK)
}

fn export(context: &mut Context) -> Result<i32> {
    no_words(context, "export")?;
    let folder = folder(context);
    let out = context
        .opt("out")
        .filter(|out| !js::trim(out).is_empty())
        .map_or_else(|| folder.join("workspace.json"), |out| crate::paths::resolve(std::path::Path::new(out), &context.cwd));
    let result = older::export(&folder, Some(&out)).map_err(|error| CliError::new(format!("Workspace export failed: {}", error.message())))?;
    context.print_with(&result, |result| {
        let part = |key: &str| show(get(result, key));
        [
            format!("Exported {} -> {} ({}) in {} ms.", part("dbPath"), part("outPath"), bytes(get(result, "bytes")), part("elapsedMs")),
            String::new(),
            counts(result),
        ]
        .join("\n")
    });
    Ok(Exit::OK)
}
