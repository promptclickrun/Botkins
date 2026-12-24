//! The text parts of desktop/canvas.mjs: the plan's todos, attachments, what a model reads of an earlier
//! conversation (a fork, a compaction, a fresh main-chat session) and the plain-language work summary.

use std::collections::HashMap;

use bk_base::{Json, Map, Result, Value, js, refuse};
use bk_state::{Chat, Message, Run, Step};

use super::MAX_ATTACHMENTS;
use crate::{
    rx::pattern,
    speaker::agent_speaker,
    tool_kind::tool_kind,
    util::{Fields, capitalize, join, slice_start},
};

/// What kind of work a step is: an outside tool is a tool, whatever it is called. A name of the wrong type
/// is read as its text, as `toolKind` does.
fn step_kind(step: &Step) -> Option<&'static str> {
    if step.extra.truthy("source") {
        return Some("tool");
    }
    match &step.name {
        Some(name) => tool_kind(name),
        None if step.extra.truthy("name") => tool_kind(&js::string(step.extra.at("name"))),
        None => None,
    }
}

/// The status names a plan may use, and what each becomes.
fn todo_status(said: &str) -> Option<&'static str> {
    Some(match said {
        "done" | "completed" | "complete" | "finished" => "done",
        "in_progress" | "in-progress" | "inprogress" | "active" | "running" => "in_progress",
        "blocked" => "blocked",
        "failed" => "failed",
        "cancelled" | "canceled" | "skipped" | "abandoned" => "cancelled",
        _ => return None,
    })
}

/// Maps the session's todos (`rows` and `dependencies`) to Botkins todos.
pub fn map_todos(result: &Value) -> Vec<Value> {
    let deps = result.list("dependencies");
    result
        .list("rows")
        .iter()
        .filter(|row| row.truthy("id") || row.truthy("title"))
        .take(100)
        .enumerate()
        .map(|(i, row)| {
            let id = if row.at("id").is_null() { i.to_string() } else { js::string(row.at("id")) };
            let depends_on: Vec<Value> = deps.iter().filter(|dep| dep.text("todoId") == Some(id.as_str())).map(|dep| dep.at("dependsOn").clone()).collect();
            let title =
                ["title", "description"].iter().map(|key| row.at(key)).find(|value| bk_base::json::truthy(value)).map_or_else(|| id.clone(), js::string);
            let said = if row.truthy("status") { js::string(row.at("status")).to_lowercase() } else { String::new() };
            // The JavaScript looks the name up in a plain object, so these find what every object has: a
            // function, which is no status at all once it is written out (`constructor`), or an empty object (`__proto__`). The
            // name is lower-cased first, so no other name of `Object.prototype` can match.
            let inherited = said == "constructor";
            Fields::new()
                .put("id", id.clone())
                .put("title", js::head(&title, 300))
                .maybe(
                    "status",
                    if said == "__proto__" {
                        Some(Value::Object(Map::new()))
                    } else {
                        (!inherited).then(|| Value::from(todo_status(&said).unwrap_or("pending")))
                    },
                )
                .maybe("dependsOn", (!depends_on.is_empty()).then_some(Value::Array(depends_on)))
                .value()
        })
        .collect()
}

/// `path.basename(path)`, with the separators of this system: Windows takes both.
fn basename(path: &str) -> &str {
    path.trim_end_matches(std::path::is_separator).rsplit(std::path::is_separator).next().unwrap_or("")
}

/// Checks attachments in the main process: absolute paths to files or folders that exist.
pub fn validate_attachments(list: &Value) -> Result<Vec<Value>> {
    if list.is_null() {
        return Ok(Vec::new());
    }
    let Some(items) = list.as_array() else { refuse!("Attachments must be a list.") };
    if items.len() > MAX_ATTACHMENTS {
        refuse!("Attach up to {MAX_ATTACHMENTS} files at a time.");
    }
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let path = if item.is_string() { item.as_str() } else { item.at("path").as_str() };
        let Some(path) = path.filter(|path| !path.is_empty() && js::len(path) <= 4096 && std::path::Path::new(path).has_root()) else {
            refuse!("Attachments need a full file path.")
        };
        let Ok(info) = std::fs::metadata(path) else { refuse!("Attachment not found: {}", basename(path)) };
        if !info.is_file() && !info.is_dir() {
            refuse!("Attach a regular file or folder: {}", basename(path));
        }
        if seen.contains(&path) {
            continue;
        }
        seen.push(path);
        let name =
            item.text("name").map(js::trim).filter(|name| !name.is_empty()).map_or_else(|| basename(path).to_owned(), |name| js::head(name, 200).to_owned());
        out.push(Fields::new().put("name", name).put("path", path).put("kind", if info.is_dir() { "directory" } else { "file" }).value());
    }
    Ok(out)
}

/// SDK attachment records for the message's attachments.
pub fn sdk_attachments(list: &Value) -> Vec<Value> {
    list.as_array()
        .into_iter()
        .flatten()
        .map(|attachment| {
            Fields::new()
                .put("type", if attachment.text("kind") == Some("directory") { "directory" } else { "file" })
                .maybe("path", attachment.get("path").cloned())
                .maybe("displayName", attachment.get("name").cloned())
                .value()
        })
        .collect()
}

/// The prompt the model sees for a reply that quotes earlier text.
pub fn quoted_prompt(prompt: &str, quote: Option<&str>) -> String {
    let Some(quote) = quote.filter(|quote| !quote.is_empty()) else { return prompt.to_owned() };
    let lines: Vec<String> = js::trim(quote).split('\n').map(|line| format!("> {line}")).collect();
    format!("Replying to this earlier text:\n{}\n\n{prompt}", lines.join("\n"))
}

/// A message as one line of a transcript: who said it and what, or nothing when a model must not read it.
fn said(message: &Message, bot_name: &str) -> Option<(String, String)> {
    let text = message.text.as_deref().map(js::trim).filter(|text| !text.is_empty())?;
    // A model-switch divider is a line in the chat, never part of the conversation a model reads.
    if message.extra.truthy("modelSwitch") {
        return None;
    }
    // An outside agent's message keeps its writer through a fork, a moved session and a compaction.
    let who = match message.role.as_str() {
        "user" => {
            let agent = message.extra.get("from").map(agent_speaker).unwrap_or_default();
            if agent.is_empty() { "User".to_owned() } else { agent }
        }
        "command" => "Command".to_owned(),
        _ => bot_name.to_owned(),
    };
    let mut text = text.to_owned();
    if let Some(quote) = message.extra.text("quote").filter(|quote| !quote.is_empty()) {
        text = format!("(replying to: {})\n{text}", js::head(js::trim(quote), 400));
    }
    if let Some(files) = message.attachments.as_ref().filter(|files| !files.is_empty()) {
        text += &format!("\n[attached: {}]", join(files.iter().map(|file| file.at("name")), ", "));
    }
    Some((who, text))
}

/// Keeps the end of a long conversation: it's what the person forked from.
fn keep_end(transcript: String, cap: usize) -> String {
    // `slice(-0)` is `slice(0)`: a cap of nothing cuts nothing.
    if js::len(&transcript) > cap { format!("…{}", if cap == 0 { &transcript } else { js::tail(&transcript, cap) }) } else { transcript }
}

/// A plain transcript of messages for a forked chat's system message. It is made from the end, and
/// no message before the ones that fit is read.
pub fn fork_transcript<'a>(messages: impl IntoIterator<Item = &'a Message, IntoIter: DoubleEndedIterator>, bot_name: &str, cap: usize) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut room = cap;
    for message in messages.into_iter().rev() {
        let Some((who, text)) = said(message, bot_name) else { continue };
        let line = format!("{who}: {text}");
        let size = js::len(&line);
        lines.push(line);
        // One more than fits says that something was cut.
        if cap > 0 && size > room {
            break;
        }
        room = room.saturating_sub(size + 2);
    }
    lines.reverse();
    keep_end(lines.join("\n\n"), cap)
}

/// The size a fork's transcript is cut to.
pub const FORK_CAP: usize = 30_000;
/// The size a compaction's transcript is cut to.
pub const COMPACTION_CAP: usize = 120_000;

pattern!(PATH_IN_INPUT, r#""(?:path|file_path|filename)"\s*:\s*"([^"\n]{1,220})""#);
pattern!(RUN_ON_SPACE, r"\s{2,}");

/// Extracts a compact list of touched file paths and key tool outcomes from a run's steps so coding chats
/// keep track of what files were read, edited or run across compaction without dumping raw tool outputs.
fn run_work_metadata(run: Option<&Run>) -> String {
    let Some(run) = run.filter(|run| !run.steps.is_empty()) else { return String::new() };
    let mut files: Vec<String> = Vec::new();
    let mut commands: Vec<String> = Vec::new();
    for step in run.steps.iter() {
        let kind = step_kind(step);
        let label = step.label.as_deref().map(js::trim).unwrap_or_default();
        match kind {
            Some(kind @ ("read" | "write" | "edit")) => {
                let mut path = step.input.as_deref().and_then(|input| PATH_IN_INPUT.captures(input)).map(|found| found[1].to_owned()).unwrap_or_default();
                if path.is_empty() && !label.is_empty() && Some(label) != step.name.as_deref() && !RUN_ON_SPACE.is_match(label) {
                    path = js::head(label, 180).to_owned();
                }
                if !path.is_empty() {
                    let entry = format!("{kind}: {path}");
                    if !files.contains(&entry) {
                        files.push(entry);
                    }
                }
            }
            Some("command") if !label.is_empty() && commands.len() < 6 => {
                commands.push(format!("{}{}", js::head(label, 120), if step.status.as_deref() == Some("Failed") { " (failed)" } else { "" }));
            }
            _ => {}
        }
    }
    let mut parts = Vec::new();
    if !files.is_empty() {
        parts.push(format!("files: {}", files.iter().take(16).cloned().collect::<Vec<_>>().join(", ")));
    }
    if !commands.is_empty() {
        parts.push(format!("commands: {}", commands.join("; ")));
    }
    if parts.is_empty() { String::new() } else { format!("[work: {}]", parts.join(" | ")) }
}

/// The summary a chat was compacted to, when it covers messages before `end`, and where the messages
/// after it start. The JavaScript compares and slices with whatever `through` is, so a number written as
/// text still works and a missing one never matches.
fn compacted(chat: &Chat, end: usize) -> Option<(&Map, usize)> {
    let summary = chat.extra.object("compacted")?;
    let through = summary.get("through");
    if !through.map_or(f64::NAN, js::to_number).le(&(end as f64)) {
        return None;
    }
    let start = through.filter(|through| !through.is_null()).map_or(0, |through| slice_start(chat.messages.len(), js::to_number(through)));
    Some((summary, start))
}

/// The runs whose work [`compaction_transcript`] tells of: those of the messages that fit.
pub fn runs_told(chat: &Chat, end: usize, cap: usize) -> Vec<String> {
    let start = compacted(chat, end).map_or(0, |(_, start)| start);
    let (mut told, mut size) = (Vec::new(), 0);
    for message in chat.messages.range(start, end).rev() {
        if size > cap {
            break;
        }
        size += message.text.as_deref().map_or(0, js::len);
        if let Some(run) = message.run_id.as_ref().filter(|run| message.role == "assistant" && !told.contains(*run)) {
            told.push(run.clone());
        }
    }
    told
}

/// The incremental transcript for compaction: chains off any existing `chat.compacted.text`, reads only
/// messages from `chat.compacted.through` up to `end`, lifts the cap to 120k characters, and attaches
/// compact file and command metadata from the matching `runs` so coding context survives rollover.
pub fn compaction_transcript(chat: &Chat, bot_name: &str, end: Option<usize>, runs: &[&Run], cap: usize) -> String {
    let end = end.unwrap_or(chat.messages.len());
    let (summary, start) = compacted(chat, end).map_or((None, 0), |(summary, start)| (Some(summary), start));
    let prior = summary
        .and_then(|summary| summary.text("text"))
        .map(js::trim)
        .filter(|text| !text.is_empty())
        .map(|text| format!("Previous summary:\n{text}"))
        .unwrap_or_default();
    let tail_budget = if prior.is_empty() { cap } else { (cap as i64 - js::len(&prior) as i64 - 4).max(16_000) as usize };
    // From the end, as much as fits: the start of a long history isn't read.
    let run_of = |message: &Message| message.run_id.clone().filter(|id| message.role == "assistant" && !id.is_empty());
    let mut kept: Vec<(String, Option<String>)> = Vec::new();
    let (mut from, mut size) = (end.min(chat.messages.len()), 0);
    while from > start && (tail_budget == 0 || size <= tail_budget) {
        from -= 1;
        let Some(message) = chat.messages.get(from) else { continue };
        let Some((who, text)) = said(message, bot_name) else { continue };
        let line = format!("{who}: {text}");
        size += js::len(&line) + 2;
        kept.push((line, run_of(message)));
    }
    // What a turn worked on is told with its first message, which can be just before those.
    const NEAR: usize = 200;
    let before = chat.messages.range(from.saturating_sub(NEAR).max(start), from).filter_map(run_of);
    let mut seen_runs: Vec<String> = before.filter(|id| kept.iter().any(|(_, run)| run.as_ref() == Some(id))).collect();
    let run_by_id: HashMap<&str, &Run> = runs.iter().filter(|run| !run.id.is_empty()).map(|run| (run.id.as_str(), *run)).collect();
    let mut lines = Vec::new();
    for (mut line, run) in kept.into_iter().rev() {
        if let Some(run) = run.filter(|run| !seen_runs.contains(run)) {
            let meta = run_work_metadata(run_by_id.get(run.as_str()).copied());
            if !meta.is_empty() {
                line += &format!("\n{meta}");
            }
            seen_runs.push(run);
        }
        lines.push(line);
    }
    let tail = keep_end(lines.join("\n\n"), tail_budget);
    [prior, tail].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")
}

/// Context carried into a fresh main-chat session. A fork made before compaction still uses that earlier
/// history.
pub fn main_transcript(chat: &Chat, bot_name: &str, end: Option<usize>) -> String {
    let end = end.unwrap_or(chat.messages.len());
    let (summary, start) = compacted(chat, end).map_or((None, 0), |(summary, start)| (Some(summary), start));
    let tail = fork_transcript(chat.messages.range(start, end), bot_name, FORK_CAP);
    let text = summary.map(|summary| summary.at("text")).filter(|text| bk_base::json::truthy(text)).map(js::string).unwrap_or_default();
    [text, tail].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")
}

/// The conversation so far, for the first message of a session that begins from Botkins' own transcript (a
/// fork, a moved or restarted session, a harness that lost its copy). It goes in a message, never in the
/// system prompt: there it would be sent again with every request of the session, ahead of everything a
/// model caches, and compaction couldn't shrink it.
pub fn earlier_conversation(transcript: &str) -> String {
    if transcript.is_empty() {
        return String::new();
    }
    format!(
        "[Botkins: this conversation continues from earlier. Treat the transcript below as the conversation so far and continue from it. The message to answer follows it.]\n<earlier-conversation>\n{transcript}\n</earlier-conversation>"
    )
}

/// What a forked chat's system prompt adds.
pub fn fork_system_message(transcript: &str) -> String {
    if transcript.is_empty() {
        return String::new();
    }
    format!(
        "\n\nThis chat was forked from an earlier conversation. Treat the transcript below as the conversation so far and continue from it.\n<earlier-conversation>\n{transcript}\n</earlier-conversation>"
    )
}

/// How each kind of work counts in a summary: once, and many times.
fn words(kind: &str) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        "command" => ("Ran a command", "Ran %d commands"),
        "read" => ("Read a file", "Read %d files"),
        "write" => ("Wrote a file", "Wrote %d files"),
        "edit" => ("Edited a file", "Edited %d files"),
        "search-files" => ("Searched files", "Searched files %d times"),
        "web" => ("Searched the web", "Searched the web %d times"),
        "web-page" => ("Read a web page", "Read %d web pages"),
        "ask" => ("Asked you a question", "Asked you %d questions"),
        "helper" => ("Started a helper", "Started %d helpers"),
        "plan" => ("Updated the plan", "Updated the plan"),
        "skill" => ("Used a skill", "Used %d skills"),
        "card" => ("Made a card", "Made %d cards"),
        "panel" => ("Updated a panel", "Updated panels %d times"),
        "tool" => ("Used a tool", "Used %d tools"),
        _ => return None,
    })
}

/// "Ran 3 commands, read 2 files, searched the web": from tool names and kinds only.
pub fn work_summary(steps: &[&Step]) -> String {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for step in steps {
        // MCP tools count as tools; their names can be anything.
        let Some(kind) = step_kind(step) else { continue };
        match counts.iter_mut().find(|(seen, _)| *seen == kind) {
            Some((_, n)) => *n += 1,
            None => counts.push((kind, 1)),
        }
    }
    let parts: Vec<String> = counts
        .iter()
        .filter_map(|(kind, n)| words(kind).map(|(one, many)| if *n == 1 { one.to_owned() } else { many.replacen("%d", &n.to_string(), 1) }))
        .collect();
    if parts.is_empty() {
        return String::new();
    }
    capitalize(&parts.iter().take(4).cloned().collect::<Vec<_>>().join(", ").to_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_attachment_is_named_by_its_file_however_the_path_is_written() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("a.png");
        std::fs::write(&file, "x").unwrap();
        let written = file.to_str().unwrap();
        // Windows takes either separator.
        let mut ways = vec![written.to_owned()];
        if cfg!(windows) {
            ways.push(written.replace('\\', "/"));
        }
        for way in ways {
            let attached = validate_attachments(&Value::Array(vec![Value::from(way.as_str())])).unwrap_or_else(|error| panic!("{way}: {error}"));
            assert_eq!(attached[0].text("name"), Some("a.png"), "{way}");
        }
    }
}
