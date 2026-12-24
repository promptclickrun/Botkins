//! What the person is told when another computer asks this node for something: a short line for the
//! audit log, and the words of the approval. Follows `summarizeArgs` and `describeApproval` of
//! node-host.mjs. The words are the ones the person and the bots read, so they stay as they were.

use bk_base::{Json, Value, js, json, json::truthy};
use bk_computer::tree::format_visible_text;

use crate::exec::Binding;

pub const LIST_FILES_OPERATION: &str = "project.list_files";

pub const FILE_OPERATIONS: [&str; 7] = ["fs.read", "fs.write", "fs.mkdir", "fs.move", "fs.delete", "fs.stat", "fs.search"];
pub const SCREEN_OPERATIONS: [&str; 4] = ["screen.info", "screen.capture", "screen.live", "screen.input"];
pub const COMPUTER_OPERATIONS: [&str; 4] = ["computer.apps", "computer.observe", "computer.act", "computer.step"];
pub const IMESSAGE_OPERATIONS: [&str; 3] = ["channel.imessage.watch", "channel.imessage.send", "channel.imessage.presence"];

/// Text without control characters, trimmed and cut: the form every name that is kept takes.
pub fn safe_text(value: &Value, max: usize) -> String {
    match value.as_str() {
        Some(text) => {
            let clean: String = text.chars().filter(|c| !matches!(*c, '\u{0}'..='\u{1f}' | '\u{7f}')).collect();
            js::head(js::trim(&clean), max).to_owned()
        }
        None => String::new(),
    }
}

/// The same for text that is surely text.
pub fn safe_str(text: &str, max: usize) -> String {
    safe_text(&Value::String(text.to_owned()), max)
}

/// A name that may be kept: text with something in it, up to 256 units, without control characters.
pub fn valid_name(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !js::trim(text).is_empty() && js::len(text) <= 256 && !text.chars().any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}')))
}

/// `String(value)` for what is put into a line: nothing for null or nothing.
fn show(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `value || fallback` in a template: the text of the value when it counts as true.
fn or_empty(value: &Value) -> String {
    if truthy(value) { js::string(value) } else { String::new() }
}

/// `Buffer.byteLength(text, "base64")`: what the text decodes to, as Node counts it without decoding.
fn base64_len(text: &str) -> usize {
    let units = js::len(text);
    let mut length = units;
    if let Some(rest) = text.strip_suffix('=') {
        length -= 1;
        if units > 1 && rest.ends_with('=') {
            length -= 1;
        }
    }
    (length * 3) >> 2
}

/// A short line that says what an operation was asked to do, for the log and the approval.
pub fn summarize_args(operation: &str, params: &Value, binding: Option<&Binding>) -> String {
    match operation {
        LIST_FILES_OPERATION => {
            if truthy(params.at("path")) {
                format!("path={}", js::string(params.at("path")))
            } else {
                "root".into()
            }
        }
        "fs.read" | "fs.stat" | "fs.mkdir" | "fs.delete" => {
            let line = format!("{}{}", or_empty(params.at("path")), if truthy(params.at("recursive")) { " (recursive)" } else { "" });
            js::trim(&line).to_owned()
        }
        "fs.write" => {
            let bytes = params.text("content").map_or(0, |content| if params.text("encoding") == Some("base64") { base64_len(content) } else { content.len() });
            format!("{} ({}B{})", or_empty(params.at("path")), bytes, if truthy(params.at("overwrite")) { ", overwrite" } else { "" })
        }
        "fs.move" => {
            format!("{} -> {}{}", or_empty(params.at("from")), or_empty(params.at("to")), if truthy(params.at("overwrite")) { " (overwrite)" } else { "" })
        }
        "fs.search" => {
            let mut parts = Vec::new();
            if truthy(params.at("path")) {
                parts.push(format!("in {}", js::string(params.at("path"))));
            }
            if truthy(params.at("pattern")) {
                parts.push(format!("pattern={}", js::string(params.at("pattern"))));
            }
            if truthy(params.at("query")) {
                parts.push(format!("query={}", js::string(params.at("query"))));
            }
            parts.join(" ")
        }
        "system.run" => {
            let joined = |items: &[Value]| items.iter().map(show).collect::<Vec<_>>().join(" ");
            let line = match binding {
                Some(binding) if !binding.argv.is_empty() => binding.argv.join(" "),
                _ => match params.at("argv").as_array() {
                    Some(items) => joined(items),
                    None => or_empty(params.at("command")),
                },
            };
            js::head(&line, 220).to_owned()
        }
        "system.which" => params.at("names").as_array().map_or_else(String::new, |names| names.iter().map(show).collect::<Vec<_>>().join(", ")),
        "screen.info" => "displays".into(),
        "screen.capture" | "screen.live" => {
            format!("display={}", if truthy(params.at("display")) { js::string(params.at("display")) } else { "primary".into() })
        }
        "screen.input" => format!(
            "display={} events={}",
            if truthy(params.at("display")) { js::string(params.at("display")) } else { "primary".into() },
            params.at("events").as_array().map_or(0, Vec::len)
        ),
        "computer.apps" => {
            let mut parts = Vec::new();
            if truthy(params.at("include_background")) {
                parts.push("include_background=true".to_owned());
            }
            if let Some(query) = params.text("query").map(js::trim).filter(|query| !query.is_empty()) {
                parts.push(format!("query=\"{}\"", safe_str(query, 80)));
            }
            if let Some(limit) = bk_base::js::integer(params.at("limit")).filter(|_| params.at("limit").is_number()) {
                parts.push(format!("limit={limit}"));
            }
            if parts.is_empty() { "apps".into() } else { parts.join(" ") }
        }
        "computer.observe" => {
            let pid = if params.at("pid").is_null() { "?".into() } else { js::string(params.at("pid")) };
            format!("pid={pid}{}", if truthy(params.at("window_id")) { format!(" window={}", js::string(params.at("window_id"))) } else { String::new() })
        }
        "computer.act" | "computer.step" => {
            let nullish = |key: &str| params.at(key).is_null();
            let place = |key: &str| if nullish(key) { "?".to_owned() } else { js::string(params.at(key)) };
            let target = if truthy(params.at("element_token")) {
                format!("token={}", js::string(params.at("element_token")))
            } else if let (Some(role), Some(_)) = (params.text("role"), params.text("label")) {
                format!("{role} \"{}\"", format_visible_text(params.at("label"), 80).replace('"', "'"))
            } else if !nullish("x") && !nullish("y") && !nullish("to_x") && !nullish("to_y") {
                let at = |key: &str| js::string(params.at(key));
                format!("({},{}) to ({},{})", at("x"), at("y"), at("to_x"), at("to_y"))
            } else if !nullish("x") && !nullish("y") {
                format!("({},{})", js::string(params.at("x")), js::string(params.at("y")))
            } else {
                String::new()
            };
            let action = if truthy(params.at("action")) { js::string(params.at("action")) } else { "act".into() };
            let delivery = if truthy(params.at("delivery_mode")) { js::string(params.at("delivery_mode")) } else { "background".into() };
            let base = format!(
                "{action} pid={} window={}{} ({delivery})",
                place("pid"),
                place("window_id"),
                if target.is_empty() { String::new() } else { format!(" {target}") }
            );
            match params.text("action") {
                Some("type_text" | "set_value") if params.at("text").is_string() => format!("{base} text=\"{}\"", format_visible_text(params.at("text"), 200)),
                Some("hotkey") if params.at("keys").as_array().is_some_and(|keys| !keys.is_empty()) => {
                    format!("{base} keys={}", params.at("keys").as_array().into_iter().flatten().map(show).collect::<Vec<_>>().join("+"))
                }
                Some("press_key") if params.at("key").is_string() => format!("{base} key={}", js::string(params.at("key"))),
                _ => base,
            }
        }
        "node.notify" => safe_text(&if truthy(params.at("title")) { params.at("title").clone() } else { json!("") }, 120),
        "channel.imessage.watch" => {
            safe_str(&format!("iMessage watch ({})", if truthy(params.at("action")) { js::string(params.at("action")) } else { "poll".into() }), 120)
        }
        "channel.imessage.send" => safe_str(&format!("iMessage send chat {}", or_empty(params.at("chatId"))), 120),
        "channel.imessage.presence" => safe_str(
            &format!(
                "iMessage {} chat {}",
                if truthy(params.at("action")) { js::string(params.at("action")) } else { "typing".into() },
                or_empty(params.at("chatId"))
            ),
            120,
        ),
        _ => String::new(),
    }
}

/// The words of an approval: its title, a preview, the details and the label under the buttons.
pub struct Copy {
    pub title: String,
    pub preview: Option<String>,
    pub detail: String,
    pub label: String,
}

fn copy(title: String, preview: Option<String>, detail: String, label: impl Into<String>) -> Copy {
    Copy { title, preview, detail, label: label.into() }
}

fn text_or<'a>(value: &'a Value, fallback: &'a str) -> String {
    if truthy(value) { js::string(value) } else { fallback.to_owned() }
}

/// What a job row says to the person, in the words of the original.
pub fn describe_approval(row: &Value, node_label: &str) -> Copy {
    let operation = row.text("operation").unwrap_or_default();
    let grant = row.filled("grantOperation").unwrap_or(operation);
    let who = format!("{} on {}", show(row.at("sourceBotName")), show(row.at("sourceHostName")));
    let resource_name = show(row.at("resourceName"));
    let params = row.at("params");
    if operation == LIST_FILES_OPERATION {
        let folder = or_empty(row.at("resourceFolder"));
        let detail =
            if truthy(row.at("path")) { format!("{resource_name} ({folder}/{})", js::string(row.at("path"))) } else { format!("{resource_name} ({folder})") };
        return copy(
            format!("{who} wants to list files in {resource_name} on {node_label}"),
            None,
            format!("Operation: list files ({operation})\nFolder: {detail}"),
            "Allow for today and Always allow apply only to list files in this shared folder for this source bot on these two computers.",
        );
    }
    if FILE_OPERATIONS.contains(&operation) {
        let verb = match grant {
            "fs.write.overwrite" => "overwrite a file".to_owned(),
            "fs.move.overwrite" => "overwrite on move".to_owned(),
            _ => match operation {
                "fs.read" => "read a file",
                "fs.write" => "write a file",
                "fs.mkdir" => "create a folder",
                "fs.move" => "move/rename",
                "fs.delete" => "delete",
                "fs.stat" => "inspect",
                "fs.search" => "search files",
                other => other,
            }
            .to_owned(),
        };
        let summary = summarize_args(operation, params, None);
        return copy(
            format!("{who} wants to {verb} in {resource_name} on {node_label}"),
            Some(summary.clone()).filter(|summary| !summary.is_empty()),
            format!("Operation: {grant}\nScope: {resource_name} ({})\nTarget: {summary}", show(row.at("resourceId"))),
            format!("Allow for today and Always allow apply only to {grant} in {resource_name} for this source bot on these two computers."),
        );
    }
    match operation {
        "system.run" => {
            let binding = Binding::from_json(row.at("execBinding"));
            let (argv, lines) = match &binding {
                Some(b) => {
                    let mut lines = vec![
                        "Operation: system.run".to_owned(),
                        format!("Executable: {}", b.resolved_executable),
                        format!("Argv: {}", js::stringify(&json!(b.argv))),
                        format!("Working dir: {}", b.cwd),
                        format!(
                            "Env overrides: {}",
                            if b.env.is_empty() { "(none)".to_owned() } else { b.env.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>().join(", ") }
                        ),
                    ];
                    if let Some(pinned) = &b.pinned_script {
                        lines.push(format!("Pinned script: {} (sha256:{})", pinned.path, js::head(&pinned.hash, 12)));
                    }
                    lines.push(format!("Binding: {}", js::head(&b.binding_hash, 16)));
                    (b.argv.join(" "), lines)
                }
                None => (String::new(), vec!["Operation: system.run".to_owned()]),
            };
            copy(
                format!("{who} wants to run a command on {node_label}"),
                Some(argv),
                lines.join("\n"),
                "Approval binds this exact command, executable, working directory, and environment. Allow for today / Always allow covers only this exact bound command.",
            )
        }
        "system.which" => {
            let names = params.at("names").as_array().map_or_else(String::new, |names| names.iter().map(show).collect::<Vec<_>>().join(", "));
            copy(
                format!("{who} wants to locate commands on {node_label}"),
                Some(names.clone()),
                format!("Operation: system.which\nCommands: {names}"),
                "Allow for today and Always allow apply only to system.which for this source bot on these two computers.",
            )
        }
        "screen.live" => copy(
            format!("{who} wants to share a live display from {node_label}"),
            None,
            format!(
                "Share screen changes from {} with the computer-use model for this task. Inputs are checked separately.",
                text_or(params.at("display"), "the primary display")
            ),
            "This approval applies only to the current live view.",
        ),
        "screen.info" | "screen.capture" | "screen.input" => {
            let verb = match operation {
                "screen.info" => "inspect displays",
                "screen.capture" => "take a screenshot",
                _ => "send mouse/keyboard input",
            };
            let summary = summarize_args(operation, params, None);
            let preview = if truthy(params.at("session")) {
                Some(js::stringify(params.at("events")))
            } else {
                Some(summary.clone()).filter(|summary| !summary.is_empty())
            };
            copy(
                format!("{who} wants to {verb} on {node_label}"),
                preview,
                format!("Operation: {operation}\nDetails: {summary}"),
                if truthy(row.at("noGrant")) {
                    "This approval applies only to this action.".to_owned()
                } else {
                    format!("Allow for today and Always allow apply only to {operation} for this source bot on these two computers.")
                },
            )
        }
        "computer.apps" | "computer.observe" | "computer.act" | "computer.step" => {
            let verb = match operation {
                "computer.apps" => "list running apps",
                "computer.observe" => "inspect an app window",
                _ => "perform a native app action",
            };
            let summary = summarize_args(operation, params, None);
            let check = if operation == "computer.step" {
                format!("\nCheck: {}. Return changed controls without their values.", js::string(params.at("expect")))
            } else {
                String::new()
            };
            copy(
                format!("{who} wants to {verb} on {node_label}"),
                Some(summary.clone()).filter(|summary| !summary.is_empty()),
                format!("Operation: {operation}\nDetails: {summary}{check}"),
                if truthy(row.at("noGrant")) {
                    "This approval applies only to this action.".to_owned()
                } else {
                    format!("Allow for today and Always allow apply only to {operation} for this source bot on these two computers.")
                },
            )
        }
        "node.notify" => {
            let body = if truthy(params.at("body")) { format!("\nBody: {}", js::string(params.at("body"))) } else { String::new() };
            copy(
                format!("{who} wants to show a notification on {node_label}"),
                Some(or_empty(params.at("title"))).filter(|title| !title.is_empty()),
                format!("Operation: node.notify\nTitle: {}{body}", or_empty(params.at("title"))),
                "Allow for today and Always allow apply only to notifications for this source bot on these two computers.",
            )
        }
        "channel.imessage.watch" => copy(
            format!("{who} wants to watch incoming iMessages on {node_label}"),
            Some(js::trim(&format!("Channel connection {}", or_empty(params.at("connectionId")))).to_owned()),
            format!("Operation: channel.imessage.watch\nAction: {}", text_or(params.at("action"), "start")),
            "Allow for today and Always allow apply only to watching iMessage channel events for this source bot on these two computers.",
        ),
        "channel.imessage.send" => copy(
            format!("{who} wants to send an iMessage reply on {node_label}"),
            Some(js::trim(&format!("Chat {}", or_empty(params.at("chatId")))).to_owned()),
            format!("Operation: channel.imessage.send\nChat: {}", or_empty(params.at("chatId"))),
            "Allow for today and Always allow apply only to sending iMessage channel replies for this source bot on these two computers.",
        ),
        "channel.imessage.presence" => copy(
            format!("{who} wants to show typing and read receipts in iMessage on {node_label}"),
            Some(js::trim(&format!("Chat {}", or_empty(params.at("chatId")))).to_owned()),
            format!("Operation: channel.imessage.presence\nAction: {}\nChat: {}", or_empty(params.at("action")), or_empty(params.at("chatId"))),
            "Allow for today and Always allow apply only to iMessage typing bubbles and read receipts for this source bot on these two computers.",
        ),
        _ => copy(
            format!("{who} wants to run {operation} on {node_label}"),
            None,
            format!("Operation: {operation}"),
            "Allow for today and Always allow apply only to this operation and resource.",
        ),
    }
}
