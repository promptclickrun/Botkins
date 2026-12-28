//! The cards a person is asked about: a permission and what it says (`providers/permission-request.mjs`,
//! `shared/permissions.mjs`, the hook card of `copilot/permissions.mjs`, and `display.mjs`).

use std::path::Path;

use bk_base::{
    Json, js,
    json::{Map, Value, json},
};
use regex::Regex;

use crate::jsre::js_re;

fn sensitive() -> &'static Regex {
    js_re!(r"^(authorization|proxy-authorization|cookie|set-cookie|password|secret|access[_-]?token|api[_-]?key|env|environment|headers)$", i)
}

fn redacted(value: &Value) -> Value {
    match value {
        Value::Object(fields) => Value::Object(
            fields.iter().map(|(key, item)| (key.clone(), if sensitive().is_match(key) { Value::from("[redacted]") } else { redacted(item) })).collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redacted).collect()),
        other => other.clone(),
    }
}

/// A text preview of tool input or output; values under keys that usually hold secrets are
/// redacted. `max` of `None` is no limit.
pub fn display_value(value: &Value, max: Option<usize>) -> String {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_owned(),
        other => js::stringify_indented(&redacted(other), 2),
    };
    match max {
        Some(max) if js::len(&text) > max => format!("{}\n… (preview truncated)", js::head(&text, max)),
        _ => text,
    }
}

/// Text from outside, as a person can be shown it: each character that hides or turns text around
/// is written as its number (`shownText`).
pub fn shown_text(text: &str) -> String {
    let unshown = js_re!(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{34f}\u{115f}\u{1160}\u{180e}\u{3164}\u{ffa0}\u{fe00}-\u{fe0f}\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]");
    unshown.replace_all(text, |found: &regex::Captures<'_>| found[0].chars().next().map_or(String::new(), |c| format!("\\u{{{:x}}}", c as u32))).into_owned()
}

/// What goes on a permission card besides its words.
#[derive(Default)]
pub struct Card {
    pub kind: String,
    pub tool_name: Option<String>,
    pub tool_args: Option<Value>,
    pub tool_source: Option<String>,
    pub mcp_server: Option<String>,
    pub title: Option<String>,
    pub label: Option<String>,
    pub preview: String,
    pub detail: String,
    /// What "always allow" would cover: [text for the person, ...values that identify the scope].
    pub remember: Option<Vec<String>>,
    pub read_only: bool,
    pub managed: bool,
    pub sandbox_escape: bool,
}

impl Card {
    /// The card as the workspace reads it (`permissionRequest`).
    pub fn build(self) -> Value {
        let mut out = Map::new();
        out.insert("kind".into(), self.kind.clone().into());
        out.insert("toolName".into(), self.tool_name.clone().map_or(Value::Null, Value::from));
        if let Some(args) = self.tool_args.filter(Value::is_object) {
            out.insert("toolArgs".into(), args);
        }
        if let Some(source) = self.tool_source.filter(|source| !source.is_empty()) {
            out.insert("toolSource".into(), source.into());
        }
        if let Some(server) = self.mcp_server.filter(|server| !server.is_empty()) {
            out.insert("mcpServer".into(), server.into());
        }
        let title = self
            .title
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| format!("Approve {}?", self.tool_name.clone().filter(|name| !name.is_empty()).unwrap_or(self.kind)));
        out.insert("title".into(), title.into());
        out.insert("label".into(), self.label.map_or(Value::Null, Value::from));
        out.insert("preview".into(), self.preview.into());
        out.insert("detail".into(), self.detail.into());
        let remember = if self.managed || self.sandbox_escape { None } else { self.remember };
        out.insert("remember".into(), remember.map_or(Value::Null, Value::from));
        out.insert("readOnly".into(), self.read_only.into());
        out.insert("managed".into(), self.managed.into());
        out.insert("sandboxEscape".into(), self.sandbox_escape.into());
        Value::Object(out)
    }
}

/// No directory-relative grant can follow a chat to another project.
pub fn absolute_path(path: &str) -> bool {
    !path.is_empty() && !path.contains('\0') && Path::new(path).is_absolute()
}

/// A permission name is a text with something in it and no NUL.
pub fn permission_name(value: &str) -> bool {
    !js::trim(value).is_empty() && !value.contains('\0')
}

/// What a file read says.
pub struct Part {
    pub label: String,
    pub preview: String,
    pub remember: Option<Vec<String>>,
    pub read_only: bool,
}

pub fn file_read(path: &str, exact: bool) -> Part {
    Part {
        label: "Read file".into(),
        preview: path.to_owned(),
        remember: (exact && absolute_path(path)).then(|| vec!["reads of this path".to_owned(), path.to_owned()]),
        read_only: !path.is_empty() && !path.contains('\0'),
    }
}

pub fn file_write(path: &str, preview: String, others: &[String]) -> Part {
    let all_absolute = std::iter::once(path).chain(others.iter().map(String::as_str)).all(absolute_path);
    Part {
        label: if path.is_empty() { "File change".into() } else { path.to_owned() },
        preview,
        remember: all_absolute.then(|| ["writes to this path".to_owned(), path.to_owned()].into_iter().chain(others.iter().cloned()).collect()),
        read_only: false,
    }
}

pub fn mcp(server: &str, tool: &str, server_label: Option<&str>, preview: String, exact: bool, read_only: bool) -> Part {
    let named = permission_name(server) && permission_name(tool);
    let label = [server_label.unwrap_or(server), tool].into_iter().filter(|part| permission_name(part)).collect::<Vec<_>>().join(" / ");
    Part {
        label: if label.is_empty() { "MCP tool".into() } else { label },
        preview,
        remember: (named && exact).then(|| vec![format!("MCP tool {server}/{tool}"), server.to_owned(), tool.to_owned()]),
        read_only: named && read_only,
    }
}

impl Card {
    pub fn with(mut self, part: Part) -> Self {
        self.label = Some(part.label);
        self.preview = part.preview;
        self.remember = part.remember;
        self.read_only = part.read_only;
        self
    }
}

/// The card for a plugin hook's "ask", as the Botkins gate makes it: the plugin's words on the card,
/// and never remembered, so an earlier "Always allow" doesn't answer it. `name` is the tool's own
/// name, `hook_name` the one hooks see ("server-tool" for an MCP tool).
pub fn hook_ask_card(name: &str, input: &Value, reason: Option<&str>, hook_name: &str) -> Value {
    // The hook's words are a plugin's text on a card where a person says yes or no. They are made safe to show,
    // kept on one line, and the card says whose words they are.
    let said = reason.map(|reason| js::head(&shown_text(&js::one_line(js::trim(reason))), 300).to_owned()).unwrap_or_default();
    let command = input.is_object().then(|| input.text("command").map(str::to_owned)).flatten();
    let preview = command.unwrap_or_else(|| if input.is_null() { String::new() } else { display_value(input, None) });
    Card {
        kind: "hook".into(),
        tool_name: Some(name.to_owned()),
        tool_args: input.is_object().then(|| input.clone()),
        tool_source: Some("hook".into()),
        title: Some(format!("A plugin asks before {} runs", if name.is_empty() { "a tool" } else { name })),
        label: Some(if said.is_empty() { "A plugin's hook asks you first".to_owned() } else { format!("The plugin's hook says: {said}") }),
        preview,
        detail: display_value(&json!({ "toolName": hook_name, "input": input }), None),
        // An explicit hook ask needs a decision even under "all" or YOLO. The workspace
        // skips automatic approval for managed requests, and the card offers no standing grant.
        managed: true,
        ..Card::default()
    }
    .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_redacted_and_long_previews_cut() {
        let shown = display_value(&json!({ "path": "a", "headers": { "Authorization": "Bearer x" }, "nested": [{ "password": "p" }] }), None);
        assert!(shown.contains("\"headers\": \"[redacted]\"") && shown.contains("\"password\": \"[redacted]\"") && !shown.contains("Bearer"));
        assert_eq!(display_value(&json!("abcdef"), Some(3)), "abc\n… (preview truncated)");
        assert_eq!(display_value(&json!("abc"), Some(3)), "abc");
    }

    #[test]
    fn hiding_characters_are_written_as_numbers() {
        assert_eq!(shown_text("a\u{202e}b\nc"), "a\\u{202e}b\\u{a}c");
        assert_eq!(shown_text("é 🇫🇷"), "é 🇫🇷");
    }

    #[test]
    fn a_hook_card_names_the_plugin_and_is_never_remembered() {
        let card = hook_ask_card("shell", &json!({ "command": "rm x" }), Some("sure?\nreally"), "shell");
        assert_eq!(card["label"], "The plugin's hook says: sure? really");
        assert_eq!(card["preview"], "rm x");
        assert_eq!(card["managed"], true);
        assert_eq!(card["remember"], Value::Null);
        assert_eq!(card["title"], "A plugin asks before shell runs");
    }

    #[test]
    fn a_hook_ask_without_a_reason_still_requires_explicit_approval() {
        let card = hook_ask_card("lookup", &json!({"managed": false, "remember": ["lookup"]}), None, "server-lookup");
        assert_eq!(card["kind"], "hook");
        assert_eq!(card["managed"], true);
        assert_eq!(card["remember"], Value::Null);
        assert_eq!(card["sandboxEscape"], false);
        assert!(card["detail"].as_str().unwrap().contains("server-lookup"));
    }

    #[test]
    fn a_grant_for_a_relative_path_is_not_offered() {
        // On Windows "/a/b" names no drive, so it is a different file from one project to the next.
        let whole = if cfg!(windows) { "C:\\a\\b" } else { "/a/b" };
        assert!(file_read(whole, true).remember.is_some());
        assert!(file_read("a/b", true).remember.is_none());
        assert!(file_read(whole, false).remember.is_none());
        assert_eq!(file_read("/a/b", true).remember.is_some(), !cfg!(windows));
    }
}
