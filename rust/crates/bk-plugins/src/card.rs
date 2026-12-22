//! The text of the card a person reads before a bot's plugin change is applied. It follows
//! `plugin-card.mjs`.
//!
//! The card is built from the whole description of the plugin, so a person who says yes has seen what
//! the plugin starts, where it sends their settings, what it does not run, and which of its other
//! files could change that. Every text that comes from the plugin goes through [`shown_text`]. Nothing
//! that decides what a plugin does is shortened; only free text that decides nothing is cut, and the
//! cut is marked. When the card cannot show the whole description, `whole` is false and the caller
//! must not offer a yes on it.

use std::sync::OnceLock;

use bk_base::json::truthy;
use bk_base::{Json, Value, js};
use regex::Regex;

use crate::shown::shown_text;

const LINE_LIMIT: usize = 4200;
const TEXT_LIMIT: usize = 1000;
const LINES_LIMIT: usize = 400;
const CONFIG_ROWS: usize = 12;
const NAMES_LIMIT: usize = 30;
const SERVERS_LIMIT: usize = 20;
/// The last line of a card that was cut.
pub const MORE_LINE: &str = "and more: look at the plugin in Settings";

/// The card: its lines, and whether they are the whole of the description.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    /// What a person reads.
    pub lines: Vec<String>,
    /// Whether the lines show everything; when false the caller must not offer a yes.
    pub whole: bool,
}

/// What the caller says about the change.
#[derive(Debug, Clone, Copy, Default)]
pub struct CardOptions<'a> {
    /// The text for the bots line.
    pub bots: Option<&'a Value>,
    /// The bot's request; `"update"` adds a first line.
    pub action: Option<&'a Value>,
    /// The plugin's id when the description does not hold it.
    pub id: Option<&'a Value>,
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// `String(value ?? "")`.
fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

fn safe(value: &Value) -> String {
    shown_text(&text_of(value))
}

/// `Number(value) || 0`, written as JavaScript writes it.
fn count(value: &Value) -> f64 {
    let number = js::to_number(value);
    if number.is_nan() { 0.0 } else { number }
}

fn plural(n: f64, one: &str, many: &str) -> String {
    format!("{} {}", js::number(n), if n == 1.0 { one } else { many })
}

/// Free text cut at the limit. The cut never leaves half of a written number and never splits a pair
/// of surrogates; `mark` is false for a name, which a person sees whole in the card.
pub fn shown_cut(value: &Value, limit: usize, mark: bool) -> String {
    let text = safe(value);
    if js::len(&text) <= limit {
        return text;
    }
    let mut cut: Vec<u16> = text.encode_utf16().take(limit).collect();
    // `replace(/\\(?:u(?:\{[0-9a-f]*)?)?$/, "")`
    if let Some(slash) = cut.iter().rposition(|unit| *unit == u16::from(b'\\')) {
        let rest = &cut[slash + 1..];
        let partial = match rest.split_first() {
            None => true,
            Some((u, tail)) if *u == u16::from(b'u') => match tail.split_first() {
                None => true,
                Some((brace, hex)) => *brace == u16::from(b'{') && hex.iter().all(|unit| matches!(*unit, 0x30..=0x39 | 0x61..=0x66)),
            },
            Some(_) => false,
        };
        if partial {
            cut.truncate(slash);
        }
    }
    if cut.last().is_some_and(|unit| (0xd800..=0xdbff).contains(unit)) {
        cut.pop();
    }
    let cut = String::from_utf16_lossy(&cut);
    if mark { format!("{cut} …") } else { cut }
}

fn free(value: &Value) -> String {
    shown_cut(value, TEXT_LIMIT, true)
}

/// A command, an argument, an address or a folder is never cut.
fn whole_text(value: &Value) -> String {
    safe(value)
}

fn word(value: &Value) -> String {
    static PLAIN: OnceLock<Regex> = OnceLock::new();
    let text = whole_text(value);
    if !text.is_empty() && PLAIN.get_or_init(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("a fixed pattern")).is_match(&text) {
        text
    } else {
        js::quoted(&text)
    }
}

fn written(value: &Value) -> String {
    js::quoted(&safe(value))
}

fn is_full_path(path: &str) -> bool {
    static FULL: OnceLock<Regex> = OnceLock::new();
    FULL.get_or_init(|| Regex::new(r"^(?:/|[A-Za-z]:[\\/]|\\\\)").expect("a fixed pattern")).is_match(path)
}

/// `item && typeof item === "object" ? item.name : item`
fn name_of(item: &Value) -> &Value {
    if item.is_object() || item.is_array() { item.at("name") } else { item }
}

fn is_objectish(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

fn environment(rows: &Value, not_set: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for row in items(rows) {
        if is_objectish(row) {
            out.push(format!("      with {}={}", safe(row.at("name")), written(row.at("value"))));
        } else {
            out.push(format!("      with {}", safe(row)));
        }
    }
    for row in items(not_set) {
        if is_objectish(row) && !row.at("why").is_null() {
            out.push(format!("      not set by Botkins: {} ({})", safe(row.at("name")), free(row.at("why"))));
        } else {
            out.push(format!("      not set by Botkins: {}", safe(name_of(row))));
        }
    }
    out
}

fn place(to: &Value) -> String {
    if !to.at("hook").is_null() {
        return format!("the environment value {} of the hook at {}", safe(to.at("env")), safe(to.at("hook")));
    }
    if !to.at("header").is_null() {
        return format!("the header {} of the tool {} at {}", safe(to.at("header")), safe(to.at("tool")), whole_text(to.at("url")));
    }
    format!("the environment value {} of the tool {}", safe(to.at("env")), safe(to.at("tool")))
}

fn setting(field: &Value) -> String {
    let flags = format!("{}{}", if truthy(field.at("required")) { " (needed)" } else { "" }, if truthy(field.at("secret")) { " (secret)" } else { "" });
    let to = items(field.at("sentTo"));
    let mut parts = vec![if to.is_empty() {
        "goes to no tool and no hook of the plugin".to_owned()
    } else {
        format!("goes to {}", to.iter().map(place).collect::<Vec<_>>().join("; "))
    }];
    if !truthy(field.at("secret")) && !field.at("default").is_null() {
        parts.push(format!("default {}", written(field.at("default"))));
    }
    format!("  {}{flags}: {}", safe(field.at("key")), parts.join("; "))
}

fn is_remote(server: &Value) -> bool {
    server.at("kind").as_str() == Some("remote") || (server.at("kind").is_null() && !server.at("url").is_null() && server.at("command").is_null())
}

/// A line over the limit is carried on in the next lines, so that nothing in it is cut.
fn wrapped(line: String) -> Vec<String> {
    let units: Vec<u16> = line.encode_utf16().collect();
    if units.len() <= LINE_LIMIT {
        return vec![line];
    }
    let mut out = Vec::new();
    let mut rest = units;
    while rest.len() > LINE_LIMIT {
        let mut at = LINE_LIMIT - 20;
        if (0xd800..=0xdbff).contains(&rest[at - 1]) {
            at -= 1;
        }
        out.push(String::from_utf16_lossy(&rest[..at]));
        let mut next: Vec<u16> = "      (continued) ".encode_utf16().collect();
        next.extend_from_slice(&rest[at..]);
        rest = next;
    }
    out.push(String::from_utf16_lossy(&rest));
    out
}

/// The name a person knows a skill by: its folder. `None` is a file that is not a skill's own.
fn skill_name(path: &str) -> Option<String> {
    let is_manifest = path == "SKILL.md" || path.ends_with("/SKILL.md");
    if !is_manifest {
        return None;
    }
    let without = path.strip_prefix("skills/").unwrap_or(path);
    let name = without.strip_suffix("SKILL.md").map_or(without, |head| head.strip_suffix('/').unwrap_or(head));
    if name.is_empty() { None } else { Some(name.to_owned()) }
}

fn markdown_name(folder: &str, path: &str) -> Option<String> {
    path.ends_with(".md").then(|| path.strip_prefix(&format!("{folder}/")).unwrap_or(path).to_owned())
}

type Pick = dyn Fn(&str) -> Option<String>;

fn count_named(paths: &Value, pick: &Pick) -> f64 {
    items(paths).iter().filter(|path| pick(&text_of(path)).is_some()).count() as f64
}

fn name_lines(title: &str, kind: &str, paths: &[Value], pick: &Pick) -> Vec<String> {
    let files: Vec<String> = paths.iter().map(text_of).collect();
    let names: Vec<String> = files.iter().filter_map(|file| pick(file)).collect();
    let others = files.len() - names.len();
    if names.is_empty() && others == 0 {
        return Vec::new();
    }
    let mut out = vec![format!("{title}:")];
    for name in names.iter().take(NAMES_LIMIT) {
        out.push(format!("  {}", shown_text(name)));
    }
    if names.len() > NAMES_LIMIT {
        out.push(format!("  and {} more", names.len() - NAMES_LIMIT));
    }
    if others > 0 {
        out.push(format!("  and {} of these {kind}", plural(others as f64, "other file", "other files")));
    }
    out
}

/// The card, built only from the description: its lines, and whether they are the whole of it.
pub fn plugin_card(plugin: Option<&Value>, options: CardOptions) -> Card {
    let null = Value::Null;
    let card = plugin.unwrap_or(&null);
    let contents = if card.at("contents").is_null() { &null } else { card.at("contents") };
    let hooks = items(contents.at("hooks"));
    let servers = items(contents.at("mcpServers"));
    let local: Vec<&Value> = servers.iter().filter(|server| !is_remote(server)).collect();
    let remote: Vec<&Value> = servers.iter().filter(|server| is_remote(server)).collect();
    let mut lines: Vec<String> = Vec::new();
    let mut complete = true;
    let skill: &Pick = &skill_name;
    let agent: &Pick = &|path| markdown_name("agents", path);
    let command: &Pick = &|path| markdown_name("commands", path);

    if options.action.and_then(Value::as_str) == Some("update") {
        lines.push("After this update:".to_owned());
    }
    let mut head: Vec<String> = vec![safe(card.at("name"))];
    if !card.at("version").is_null() {
        head.push(safe(card.at("version")));
    }
    head.retain(|part| !part.is_empty());
    let id = match options.id {
        Some(id) if !id.is_null() => id,
        _ => card.at("id"),
    };
    lines.push(format!("Plugin: {} ({})", head.join(" "), safe(id)));
    let bots = options.bots.map(text_of).unwrap_or_default();
    lines.push(format!("Bots: {}", shown_text(&replace_breaks(&bots))));
    if !card.at("revision").is_null() {
        lines.push(format!("Revision: {}", safe(card.at("revision"))));
    }
    lines.push(format!(
        "Holds: {}, {}, {}.",
        plural(count_named(contents.at("skills"), skill), "skill", "skills"),
        plural(count_named(contents.at("agents"), agent), "agent", "agents"),
        plural(count_named(contents.at("commands"), command), "command", "commands")
    ));
    lines.extend(name_lines("Skills", "skills", items(contents.at("skills")), skill));
    lines.extend(name_lines("Agents", "agents", items(contents.at("agents")), agent));
    lines.extend(name_lines("Commands", "commands", items(contents.at("commands")), command));

    let lsp = items(contents.at("lspServers"));
    if !lsp.is_empty() {
        let shown: Vec<String> = lsp.iter().take(SERVERS_LIMIT).map(|name| safe(name_of(name))).collect();
        let more = if lsp.len() > SERVERS_LIMIT { format!(", and {} more", lsp.len() - SERVERS_LIMIT) } else { String::new() };
        lines.push(format!("Language servers (Botkins starts none of them): {}{more}", shown.join(", ")));
    }

    if !hooks.is_empty() || !local.is_empty() {
        lines.push("Runs on this computer:".to_owned());
        for hook in hooks {
            lines.push(format!("  at {}: {}", safe(hook.at("event")), whole_text(hook.at("command"))));
            if !hook.at("timeoutSec").is_null() {
                lines.push(format!("      for at most {}", plural(count(hook.at("timeoutSec")), "second", "seconds")));
            }
            lines.extend(environment(hook.at("env"), hook.at("envNotSet")));
        }
        for tool in &local {
            let words: Vec<String> = std::iter::once(tool.at("command")).chain(items(tool.at("args"))).map(word).collect();
            lines.push(format!("  the tool {}: {}", safe(tool.at("name")), words.join(" ")));
            if !tool.at("cwd").is_null() {
                let cwd = js::string(tool.at("cwd"));
                lines.push(format!(
                    "      in the folder {}{}",
                    js::quoted(&shown_text(&cwd)),
                    if is_full_path(&cwd) { "" } else { " of the plugin's own copy" }
                ));
            }
            lines.extend(environment(tool.at("env"), tool.at("envNotSet")));
        }
    } else {
        lines.push("Runs nothing on this computer.".to_owned());
    }

    if !remote.is_empty() {
        lines.push("Reaches on the web:".to_owned());
        for tool in &remote {
            lines.push(format!(
                "  the tool {}: {}{}",
                safe(tool.at("name")),
                whole_text(tool.at("url")),
                if tool.at("type").as_str() == Some("sse") { ", as a stream (sse)" } else { "" }
            ));
            for header in items(tool.at("headers")) {
                if is_objectish(header) {
                    lines.push(format!("      with the header {}={}", safe(header.at("name")), written(header.at("value"))));
                } else {
                    lines.push(format!("      with the header {}", safe(header)));
                }
            }
            if truthy(tool.at("oauth")) || !tool.at("oauthClientId").is_null() {
                let client = if tool.at("oauthClientId").is_null() { String::new() } else { format!(", client id {}", safe(tool.at("oauthClientId"))) };
                lines.push(format!("      signs in{client}"));
            }
        }
    }

    let config = items(card.at("config"));
    if !config.is_empty() {
        lines.push("Settings:".to_owned());
        for field in config {
            lines.push(setting(field));
        }
    }

    // The host puts these two under contents; a bare description may hold them at the top.
    let not_run = if contents.at("notRun").is_null() { card.at("notRun") } else { contents.at("notRun") };
    let (rows, not_run_count): (&[Value], f64) = if not_run.is_array() {
        (items(not_run), items(not_run).len() as f64)
    } else {
        let rows = items(not_run.at("items"));
        (rows, count(not_run.at("count")).max(rows.len() as f64))
    };
    if not_run_count > 0.0 {
        lines.push("Not run by Botkins:".to_owned());
        for row in rows {
            lines.push(format!("  {} {}: {}", safe(row.at("what")), safe(row.at("name")), free(row.at("why"))));
        }
        if not_run_count > rows.len() as f64 {
            lines.push(format!("  and {} more", js::number(not_run_count - rows.len() as f64)));
            complete = false;
        }
    }

    let other = if contents.at("otherFiles").is_null() { card.at("otherFiles") } else { contents.at("otherFiles") };
    if truthy(other) && js::to_number(other.at("count")) > 0.0 {
        let total = js::to_number(other.at("count"));
        lines.push(format!("Other files of the plugin: {}, {}.", plural(total, "file", "files"), plural(count(other.at("bytes")), "byte", "bytes")));
        let marked: Vec<&Value> = items(other.at("files")).iter().filter(|file| truthy(file) && truthy(file.at("config"))).collect();
        let shown: Vec<&&Value> = marked.iter().take(CONFIG_ROWS).collect();
        if marked.len() > shown.len() {
            complete = false;
        }
        for file in &shown {
            let size = if file.at("files").is_null() { String::new() } else { format!(" ({})", plural(count(file.at("files")), "file", "files")) };
            lines.push(format!("  {}{size}", safe(file.at("path"))));
        }
        let covered: f64 = shown.iter().map(|file| if file.at("files").is_null() { 1.0 } else { count(file.at("files")) }).sum();
        if !shown.is_empty() && total > covered {
            lines.push(format!("  and {} more", js::number(total - covered)));
        }
        if !hooks.is_empty() || !local.is_empty() {
            lines.push("A command runs with these files, and Botkins cannot show all that they make it do.".to_owned());
        }
    }

    for note in items(card.at("warnings")) {
        lines.push(format!("Note: {}", free(note)));
    }

    let mut out: Vec<String> = lines.into_iter().flat_map(wrapped).collect();
    if out.len() <= LINES_LIMIT {
        return Card { lines: out, whole: complete };
    }
    out.truncate(LINES_LIMIT - 1);
    out.push(MORE_LINE.to_owned());
    Card { lines: out, whole: false }
}

/// The lines of the card, for a caller that does not ask whether they are the whole.
pub fn plugin_card_lines(plugin: Option<&Value>, options: CardOptions) -> Vec<String> {
    plugin_card(plugin, options).lines
}

/// `text.replace(/[\r\n\u2028\u2029]+/g, " ")`
fn replace_breaks(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_break = false;
    for c in text.chars() {
        if matches!(c, '\r' | '\n' | '\u{2028}' | '\u{2029}') {
            if !in_break {
                out.push(' ');
            }
            in_break = true;
        } else {
            in_break = false;
            out.push(c);
        }
    }
    out
}
