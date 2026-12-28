//! The presentation model of a tool's activity: what kind of work a step is, its command or diff,
//! the headline and the summary of a turn's steps. Follows mobile/link-host/activityModel.mjs.
//!
//! It is pure: the windows and the phone draw the same words from the same steps.

use std::sync::LazyLock;

use bk_base::{Json, Value, js, json};
use bk_state::{Run, Step};
use regex::Regex;
use url::Url;

use crate::{
    rx::{pattern, re},
    util::{Fields, capitalize, split_lines},
};

static KIND_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"^(bash|powershell|shell|terminal|run_command|exec|write_bash|write_powershell|read_bash|read_powershell)$", "command"),
        (r"^(view|read|read_file|cat|open_file)$", "read"),
        (r"^(create|write|write_file|create_file)$", "write"),
        (r"^(edit|str_replace|str_replace_editor|apply_patch|patch|multi_edit|insert)$", "edit"),
        (r"^(grep|glob|search|search_files|find|rg|ls|list_dir|list_directory)$", "search-files"),
        (r"^(web_search|search_web|bing_search|google_search)$", "web"),
        (r"^(web_fetch|fetch|fetch_url|browse|browser_navigate)$", "web-page"),
        (r"^(ask_user|ask_person|ask)$", "ask"),
        (r"^(task|subagent|run_subagent|delegate)$", "helper"),
        (r"^(sql|update_todo|todo|todo_write|todowrite|manage_todo_list)$", "plan"),
        (r"^(skill|read_skill|use_skill)$", "skill"),
        (r"^render_card$", "card"),
        (r"^today_", "panel"),
    ]
    .into_iter()
    .map(|(pattern, kind)| (re(pattern), kind))
    .collect()
});

pattern!(QUIET_TOOL, r"^(report_intent|think|thinking|task_complete|read_agent|list_agents|tool_search|tool_get|toolsearch|tool_call)$");
pattern!(LOOKUP_TOOL, i, r"^(tool_search|tool_get|toolsearch)$");
pattern!(BRIDGE_WRAPPER_TOOL, i, r"^tool_call$");
pattern!(
    RAIL_COVERED_TEAMWORK_TOOL,
    i,
    r"^(ask_teammate|delegate_teammate|list_node_files|node_read_file|node_write_file|node_mkdir|node_move_file|node_delete_file|node_stat_file|node_search_files|node_exec|node_which|node_screen_info|node_screen_capture|node_screen_input|node_notify)$"
);
pattern!(RAIL_COVERED_TASK_TOOL, i, r"^task_create$");

const SUMMARY_WORDS: [(&str, [&str; 2]); 14] = [
    ("command", ["Ran a command", "Ran %d commands"]),
    ("read", ["Read a file", "Read %d files"]),
    ("write", ["Created a file", "Created %d files"]),
    ("edit", ["Edited a file", "Edited %d files"]),
    ("search-files", ["Searched files", "Searched files %d times"]),
    ("web", ["Searched the web", "Searched the web %d times"]),
    ("web-page", ["Read a web page", "Read %d web pages"]),
    ("ask", ["Asked a question", "Asked %d questions"]),
    ("helper", ["Ran a helper", "Ran %d helpers"]),
    ("plan", ["Updated the plan", "Updated the plan"]),
    ("skill", ["Used a skill", "Used %d skills"]),
    ("card", ["Made a card", "Made %d cards"]),
    ("panel", ["Updated a panel", "Updated panels %d times"]),
    ("tool", ["Used a tool", "Used %d tools"]),
];

const RUNNING_WORDS: [(&str, [&str; 2]); 14] = [
    ("command", ["Running a command", "Running %d commands"]),
    ("read", ["Reading a file", "Reading %d files"]),
    ("write", ["Creating a file", "Creating %d files"]),
    ("edit", ["Editing a file", "Editing %d files"]),
    ("search-files", ["Searching files", "Searching files (%d)"]),
    ("web", ["Searching the web", "Searching the web (%d)"]),
    ("web-page", ["Reading a web page", "Reading %d web pages"]),
    ("ask", ["Asking a question", "Asking %d questions"]),
    ("helper", ["Running a helper", "Running %d helpers"]),
    ("plan", ["Updating the plan", "Updating the plan"]),
    ("skill", ["Using a skill", "Using %d skills"]),
    ("card", ["Making a card", "Making %d cards"]),
    ("panel", ["Updating a panel", "Updating panels (%d)"]),
    ("tool", ["Running a tool", "Running %d tools"]),
];

fn name_of(step: &Step) -> &str {
    step.name.as_deref().unwrap_or_default()
}

/// Whether the step belongs to an MCP server's tool, which the model's own tools never are.
pub fn has_source(step: &Step) -> bool {
    step.extra.truthy("source")
}

/// `JSON.parse(text)` when it is an object.
fn parse_json_object(text: Option<&str>) -> Option<Value> {
    let trimmed = js::trim(text?);
    if !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str::<Value>(trimmed).ok().filter(Value::is_object)
}

fn trimmed_text(value: &Value) -> String {
    value.as_str().map(|text| js::trim(text).to_owned()).unwrap_or_default()
}

struct AskFields {
    message: String,
    teammate: String,
    host: String,
    expecting: String,
    reply: String,
}

fn legacy_ask_fields(step: &Step) -> Option<AskFields> {
    if has_source(step) || step.status.as_deref() == Some("Failed") {
        return None;
    }
    if js::trim(name_of(step)).to_lowercase() != "ask_teammate" {
        return None;
    }
    let input = parse_json_object(step.input.as_deref())?;
    let message = trimmed_text(input.at("message"));
    if message.is_empty() {
        return None;
    }
    let teammate = {
        let text = trimmed_text(input.at("teammate"));
        text.strip_prefix('@').unwrap_or(&text).to_lowercase()
    };
    let output = parse_json_object(step.output.as_deref());
    Some(AskFields {
        message,
        teammate,
        host: trimmed_text(input.at("host")),
        expecting: trimmed_text(input.at("expecting")),
        reply: output.map(|output| trimmed_text(output.at("reply"))).unwrap_or_default(),
    })
}

fn legacy_ask_compatible(fields: &AskFields, entry: &Value) -> bool {
    let entry_message = trimmed_text(entry.at("message"));
    if entry_message.is_empty() || fields.message != entry_message {
        return false;
    }
    let remote = entry.at("remote");
    let entry_host = trimmed_text(remote.at("hostId"));
    if fields.host != entry_host {
        return false;
    }
    // For remote asks, teammate in input is the remote botId (or name); enforce it against entry.
    if !entry_host.is_empty() {
        if fields.teammate.is_empty() {
            return false;
        }
        let targets = [entry.at("botId"), remote.at("botName")]
            .into_iter()
            .filter_map(Value::as_str)
            .filter(|value| !js::trim(value).is_empty())
            .map(|value| js::trim(value).to_lowercase());
        if !targets.into_iter().any(|target| target == fields.teammate) {
            return false;
        }
    }
    let entry_expecting = trimmed_text(entry.at("expecting"));
    if (!fields.expecting.is_empty() || !entry_expecting.is_empty()) && fields.expecting != entry_expecting {
        return false;
    }
    let entry_reply = trimmed_text(entry.at("reply"));
    !(!fields.reply.is_empty() && !entry_reply.is_empty() && fields.reply != entry_reply)
}

fn is_unambiguous_legacy_ask_match(step: &Step, entry: &Value, run: &Run) -> bool {
    let Some(fields) = legacy_ask_fields(step) else { return false };
    if !legacy_ask_compatible(&fields, entry) {
        return false;
    }
    let exact: Vec<&str> = run.extra.list("teamwork").iter().filter_map(|item| item.filled("toolCallId")).collect();
    let mut matching = run.steps.iter().filter(|candidate| {
        !exact.contains(&candidate.id.as_str()) && legacy_ask_fields(candidate).is_some_and(|fields| legacy_ask_compatible(&fields, entry))
    });
    let (Some(only), None) = (matching.next(), matching.next()) else { return false };
    if only.id != step.id {
        return false;
    }
    let mut entries = run
        .extra
        .list("teamwork")
        .iter()
        .filter(|candidate| candidate.is_object() && !candidate.truthy("toolCallId") && legacy_ask_compatible(&fields, candidate));
    matches!((entries.next(), entries.next()), (Some(found), None) if std::ptr::eq(found, entry))
}

fn matches_teamwork_card(step: &Step, entry: &Value, run: &Run) -> bool {
    if !entry.is_object() {
        return false;
    }
    if entry.truthy("toolCallId") {
        return entry.text("toolCallId") == Some(step.id.as_str());
    }
    is_unambiguous_legacy_ask_match(step, entry, run)
}

fn matches_task_handoff_card(step: &Step, entry: &Value) -> bool {
    if !entry.is_object() {
        return false;
    }
    if entry.truthy("toolCallId") {
        return entry.text("toolCallId") == Some(step.id.as_str());
    }
    // Legacy / un-correlated handoff entry: match the exact created task id in the step's output.
    let task_id = if entry.truthy("taskId") { entry.at("taskId") } else { entry.at("id") };
    json::truthy(task_id) && parse_json_object(step.output.as_deref()).is_some_and(|output| output.at("id") == task_id)
}

/// Whether a step has a card of its own on the rail, so the activity list leaves it out.
pub fn is_step_covered_by_rail(step: &Step, run: &Run) -> bool {
    if has_source(step) || step.status.as_deref() == Some("Failed") {
        return false;
    }
    let name = js::trim(name_of(step));
    if name.is_empty() {
        return false;
    }
    let teamwork = run.extra.list("teamwork");
    if !teamwork.is_empty() && RAIL_COVERED_TEAMWORK_TOOL.is_match(name) {
        return teamwork.iter().any(|entry| matches_teamwork_card(step, entry, run));
    }
    let handoffs = run.extra.list("taskHandoffs");
    if !handoffs.is_empty() && RAIL_COVERED_TASK_TOOL.is_match(name) {
        return handoffs.iter().any(|entry| matches_task_handoff_card(step, entry));
    }
    false
}

/// Whether a tool only looks up other tools.
pub fn is_lookup_tool(name: &str) -> bool {
    LOOKUP_TOOL.is_match(js::trim(name))
}

/// Whether a tool is Botkins' wrapper around a batch of calls.
pub fn is_bridge_wrapper_tool(name: &str) -> bool {
    BRIDGE_WRAPPER_TOOL.is_match(js::trim(name))
}

/// Whether a step only looks something up.
pub fn is_lookup_step(step: &Step) -> bool {
    !has_source(step) && is_lookup_tool(name_of(step))
}

/// The steps that only look up tools.
pub fn lookup_steps<'a>(steps: impl IntoIterator<Item = &'a Step>) -> Vec<&'a Step> {
    steps.into_iter().filter(|step| is_lookup_step(step)).collect()
}

/// The line that counts the lookups: "Looked up 3 tools".
pub fn format_lookup_line(count: usize, running: bool) -> String {
    match (count, running) {
        (0, _) => String::new(),
        (1, true) => "Looking up a tool".into(),
        (count, true) => format!("Looking up {count} tools"),
        (1, false) => "Looked up 1 tool".into(),
        (count, false) => format!("Looked up {count} tools"),
    }
}

/// How a tool counts in a summary, or nothing for bookkeeping.
pub fn tool_kind(name: &str) -> Option<&'static str> {
    let name = js::trim(name).to_lowercase();
    if name.is_empty() || QUIET_TOOL.is_match(&name) {
        return None;
    }
    Some(KIND_PATTERNS.iter().find(|(pattern, _)| pattern.is_match(&name)).map_or("tool", |(_, kind)| kind))
}

/// The kind of a step, or nothing for the steps a summary leaves out.
pub fn classify_step(step: &Step) -> Option<&'static str> {
    if has_source(step) {
        return Some("tool");
    }
    if is_bridge_wrapper_tool(name_of(step)) {
        return None;
    }
    let kind = tool_kind(name_of(step));
    if kind.is_none() && step.status.as_deref() == Some("Failed") { Some("tool") } else { kind }
}

/// Whether a kind of step changes files or runs code.
pub fn is_coding_kind(kind: &str) -> bool {
    matches!(kind, "command" | "edit" | "write")
}

fn base_name(path: &str) -> Option<String> {
    if path.is_empty() {
        return None;
    }
    let normalized = path.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    Some(normalized.split('/').rfind(|part| !part.is_empty()).filter(|part| !part.is_empty()).unwrap_or(normalized).to_owned())
}

fn short_host(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str().unwrap_or_default();
    Some(host.strip_prefix("www.").unwrap_or(host).to_owned())
}

/// One line of a diff.
#[derive(Clone, Debug, PartialEq)]
pub struct DiffLine {
    /// "ctx", "add", "del" or "hunk".
    pub kind: &'static str,
    /// The line's text, without its marker.
    pub text: String,
}

/// What a step changed, as lines.
#[derive(Clone, Debug, PartialEq)]
pub struct Diff {
    /// The lines, in order.
    pub lines: Vec<DiffLine>,
    /// How many lines were added.
    pub added: usize,
    /// How many lines were removed.
    pub removed: usize,
    /// Whether the lines were cut short.
    pub truncated: bool,
}

impl Diff {
    fn new(mut lines: Vec<DiffLine>, added: usize, removed: usize, max: usize) -> Self {
        let truncated = lines.len() > max;
        lines.truncate(max);
        Self { lines, added, removed, truncated }
    }

    /// The diff as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        let lines = self.lines.iter().map(|line| Fields::new().put("kind", line.kind).put("text", line.text.clone()).value()).collect::<Vec<_>>();
        Fields::new().put("lines", lines).put("added", self.added).put("removed", self.removed).put("truncated", self.truncated).value()
    }
}

const DIFF_LINES: usize = 80;

fn build_old_new_diff(old: &str, new: &str) -> Diff {
    let old_lines = split_lines(old);
    let new_lines = split_lines(new);
    let mut prefix = 0;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < old_lines.len() - prefix
        && suffix < new_lines.len() - prefix
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let deleted = &old_lines[prefix..old_lines.len() - suffix];
    let added = &new_lines[prefix..new_lines.len() - suffix];
    let mut lines = Vec::new();
    if prefix > 0 {
        lines.push(DiffLine { kind: "ctx", text: old_lines[prefix - 1].to_owned() });
    }
    lines.extend(deleted.iter().map(|text| DiffLine { kind: "del", text: (*text).to_owned() }));
    lines.extend(added.iter().map(|text| DiffLine { kind: "add", text: (*text).to_owned() }));
    if suffix > 0 {
        lines.push(DiffLine { kind: "ctx", text: old_lines[old_lines.len() - suffix].to_owned() });
    }
    Diff::new(lines, added.len(), deleted.len(), DIFF_LINES)
}

pattern!(PATCH_FILE, r"^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$");

fn parse_unified_diff(raw: &str) -> Option<(Option<String>, Diff)> {
    let mut lines = Vec::new();
    let (mut added, mut removed) = (0, 0);
    let mut file_path: Option<String> = None;
    for line in split_lines(raw) {
        if let Some(found) = PATCH_FILE.captures(line) {
            if file_path.is_none() {
                file_path = Some(js::trim(&found[1]).to_owned());
            }
            continue;
        }
        if let Some(target) = line.strip_prefix("+++ ") {
            let target = js::trim(target);
            let target = target.strip_prefix("b/").unwrap_or(target);
            if !target.is_empty() && target != "/dev/null" && file_path.is_none() {
                file_path = Some(target.to_owned());
            }
            continue;
        }
        if line.starts_with("--- ") || line.starts_with("*** Begin Patch") || line.starts_with("*** End Patch") || line.starts_with("diff --git ") {
            continue;
        }
        if line.starts_with("@@") {
            lines.push(DiffLine { kind: "hunk", text: line.to_owned() });
        } else if let Some(text) = line.strip_prefix('+') {
            added += 1;
            lines.push(DiffLine { kind: "add", text: text.to_owned() });
        } else if let Some(text) = line.strip_prefix('-') {
            removed += 1;
            lines.push(DiffLine { kind: "del", text: text.to_owned() });
        } else if let Some(text) = line.strip_prefix(' ') {
            lines.push(DiffLine { kind: "ctx", text: text.to_owned() });
        }
    }
    if lines.is_empty() && added == 0 && removed == 0 {
        return None;
    }
    Some((file_path, Diff::new(lines, added, removed, DIFF_LINES)))
}

fn build_write_diff(text: &str) -> Diff {
    let raw = split_lines(text);
    let total = raw.len();
    Diff::new(raw.into_iter().map(|line| DiffLine { kind: "add", text: line.to_owned() }).collect(), total, 0, DIFF_LINES)
}

fn pick_string(object: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| object.text(key).filter(|text| !js::trim(text).is_empty())).map(|text| js::trim(text).to_owned())
}

/// What a step's input says, in the terms the cards use.
#[derive(Clone, Debug, PartialEq)]
pub struct ParsedInput {
    /// The kind: command, edit, search, fetch, read or tool.
    pub kind: &'static str,
    /// The command line, for a command.
    pub command: Option<String>,
    /// The description the model gave.
    pub description: Option<String>,
    /// The path of the file the step touches.
    pub file_path: Option<String>,
    /// The search query.
    pub query: Option<String>,
    /// The address fetched.
    pub url: Option<String>,
    /// The change, for an edit.
    pub diff: Option<Diff>,
    /// The file's name without its folder.
    pub file_name: Option<String>,
    /// Whether the input was not a JSON object: the JavaScript then adds its fields in another order, which
    /// shows in the JSON text.
    plain: bool,
}

impl ParsedInput {
    /// The parsed input as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        if self.plain {
            return Fields::new()
                .put("kind", self.kind)
                .maybe("diff", self.diff.as_ref().map(Diff::to_json))
                .maybe("filePath", self.file_path.clone())
                .maybe("fileName", self.file_name.clone())
                .maybe("command", self.command.clone())
                .value();
        }
        Fields::new()
            .put("kind", self.kind)
            .maybe("command", self.command.clone())
            .maybe("description", self.description.clone())
            .maybe("filePath", self.file_path.clone())
            .maybe("query", self.query.clone())
            .maybe("url", self.url.clone())
            .maybe("diff", self.diff.as_ref().map(Diff::to_json))
            .maybe("fileName", self.file_name.clone())
            .value()
    }
}

pattern!(FILE_EXTENSION, i, r"\.[a-z0-9]+$");

/// Reads a step's input: its command, file, query, link and the diff it makes.
pub fn parse_step_input(step: &Step) -> ParsedInput {
    let kind = classify_step(step).unwrap_or("tool");
    let raw = js::trim(step.input.as_deref().unwrap_or_default());
    let mut result = ParsedInput { kind, command: None, description: None, file_path: None, query: None, url: None, diff: None, file_name: None, plain: true };
    if !raw.is_empty() {
        let parsed = if raw.starts_with('{') { serde_json::from_str::<Value>(raw).ok().filter(Value::is_object) } else { None };
        if let Some(object) = parsed {
            result.plain = false;
            result.command = pick_string(&object, &["command", "cmd", "script"]);
            result.description = pick_string(&object, &["description", "intent"]);
            result.file_path = pick_string(&object, &["path", "file_path", "filePath", "file", "target_file"]);
            result.query = pick_string(&object, &["pattern", "query", "q"]);
            result.url = pick_string(&object, &["url", "uri"]);
            let first_text = |keys: [&str; 2]| keys.iter().find_map(|key| object.text(key));
            let old = first_text(["old_str", "old_string"]);
            let new = first_text(["new_str", "new_string"]);
            let patch = first_text(["patch", "diff"]).filter(|patch| !patch.is_empty());
            let write = first_text(["file_text", "content"]);
            if let (Some(old), Some(new)) = (old, new) {
                result.diff = Some(build_old_new_diff(old, new));
            } else if let Some(patch) = patch {
                if let Some((path, diff)) = parse_unified_diff(patch) {
                    result.diff = Some(diff);
                    if result.file_path.is_none() {
                        result.file_path = path;
                    }
                }
            } else if let Some(write) = write.filter(|_| matches!(kind, "write" | "edit")) {
                result.diff = Some(build_write_diff(write));
            }
        } else {
            let looks_unified =
                raw.contains("*** Update File:") || raw.contains("*** Add File:") || raw.contains("\n@@ ") || raw.starts_with("@@ ") || raw.contains("\n+++ ");
            if looks_unified {
                if let Some((path, diff)) = parse_unified_diff(raw) {
                    result.diff = Some(diff);
                    if path.is_some() {
                        result.file_path = path;
                    }
                }
            } else if kind == "command" {
                result.command = Some(raw.to_owned());
            } else if matches!(kind, "read" | "edit" | "write")
                && !raw.contains('\n')
                && (raw.contains('/') || raw.contains('\\') || FILE_EXTENSION.is_match(raw))
            {
                result.file_path = Some(raw.to_owned());
            }
        }
    }
    if let Some(path) = &result.file_path {
        result.file_name = base_name(path);
    }
    if kind == "command" && result.command.is_none() && step.label.as_deref().is_some_and(|label| !label.is_empty() && Some(label) != step.name.as_deref()) {
        result.command = step.label.clone();
    }
    result
}

pattern!(LEADING_CD, r#"^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*)+"#);

/// The command without a leading `cd <dir> &&` (or `;`), so a headline shows what ran and not where.
/// Several `cd`s in a row all go. A lone `cd` or one followed by `||` stays as written.
pub fn command_shown(command: &str) -> &str {
    let rest = LEADING_CD.find(command).map_or(command, |found| &command[found.end()..]);
    if js::trim(rest).is_empty() { command } else { rest }
}

fn clip_chars(text: &str, max: usize) -> String {
    if js::len(text) > max { format!("{}…", js::trim_end(js::head(text, max - 1))) } else { text.to_owned() }
}

fn first_line(text: &str, max: usize) -> String {
    let line = split_lines(text).into_iter().find(|line| !js::trim(line).is_empty()).map(js::trim).unwrap_or_default();
    clip_chars(line, max)
}

fn own_label(step: &Step) -> Option<&str> {
    step.label.as_deref().filter(|label| !label.is_empty() && Some(*label) != step.name.as_deref())
}

/// The line that says what a step did.
pub fn step_headline(step: &Step, parsed: &ParsedInput) -> String {
    let running = step.status.as_deref() == Some("Running");
    let pick = |running_text: &str, done_text: &str| if running { running_text.to_owned() } else { done_text.to_owned() };
    if is_lookup_step(step) {
        let lower = js::trim(name_of(step)).to_lowercase();
        let object = parse_json_object(step.input.as_deref());
        let object = object.as_ref();
        let field = |key: &str| object.map(|object| object.at(key)).filter(|value| value.is_string()).map(trimmed_text);
        if lower == "tool_get" {
            return match field("name").filter(|target| !target.is_empty()) {
                Some(target) => format!("{}{}", pick("Loading tool: ", "Loaded tool: "), clip_chars(&target, 60)),
                None => pick("Loading tool definition", "Loaded tool definition"),
            };
        }
        let query = field("query").or_else(|| field("family")).unwrap_or_default();
        return if query.is_empty() {
            pick("Looking up tools", "Looked up tools")
        } else {
            format!("{}{}", pick("Looking up tools: ", "Looked up tools: "), clip_chars(&query, 60))
        };
    }
    let own = own_label(step);
    match parsed.kind {
        "command" => {
            if let Some(description) = parsed.description.as_deref().filter(|text| !text.is_empty()) {
                return description.to_owned();
            }
            if let Some(line) = parsed.command.as_deref().map(|command| first_line(command_shown(command), 88)).filter(|line| !line.is_empty()) {
                return line;
            }
            step.label.clone().filter(|label| !label.is_empty()).unwrap_or_else(|| pick("Running command", "Ran a command"))
        }
        "edit" => match &parsed.file_name {
            Some(name) => format!("{}{name}", pick("Editing ", "Edited ")),
            None => own.map_or_else(|| pick("Editing a file", "Edited a file"), str::to_owned),
        },
        "write" => match &parsed.file_name {
            Some(name) => format!("{}{name}", pick("Creating ", "Created ")),
            None => own.map_or_else(|| pick("Creating a file", "Created a file"), str::to_owned),
        },
        "read" => match &parsed.file_name {
            Some(name) => format!("{}{name}", pick("Reading ", "Read ")),
            None => own.map_or_else(|| pick("Reading a file", "Read a file"), str::to_owned),
        },
        "search-files" => match parsed.query.as_deref().filter(|query| !query.is_empty()) {
            Some(query) => format!("{}{}", pick("Searching for ", "Searched for "), clip_chars(query, 60)),
            None => own.map_or_else(|| pick("Searching files", "Searched files"), str::to_owned),
        },
        "web" => match parsed.query.as_deref().filter(|query| !query.is_empty()) {
            Some(query) => format!("{}{}", pick("Searching web: ", "Searched web: "), clip_chars(query, 60)),
            None => own.map_or_else(|| pick("Searching the web", "Searched the web"), str::to_owned),
        },
        "web-page" => match parsed.url.as_deref().and_then(short_host).filter(|host| !host.is_empty()) {
            Some(host) => format!("{}{host}", pick("Reading ", "Read ")),
            None => own.map_or_else(|| pick("Reading a web page", "Read a web page"), str::to_owned),
        },
        _ => tail_headline(step, own),
    }
}

fn tail_headline(step: &Step, own: Option<&str>) -> String {
    if let Some(label) = own {
        return label.to_owned();
    }
    match step.extra.at("source") {
        source if json::truthy(source) => format!("{} / {}", js::string(source), step.name.as_deref().unwrap_or("undefined")),
        _ => step.name.clone().filter(|name| !name.is_empty()).unwrap_or_else(|| "Used a tool".into()),
    }
}

/// Some lines of a text, from its start or its end.
#[derive(Clone, Debug, PartialEq)]
pub struct Clipped {
    /// The kept text.
    pub text: String,
    /// How many lines the text had.
    pub total_lines: usize,
    /// Whether lines were left out.
    pub clipped: bool,
}

/// Keeps the first or last `max_lines` lines of a text.
pub fn clip_lines(text: &str, max_lines: usize, from_end: bool) -> Clipped {
    let cleaned = text.replace("\r\n", "\n");
    let cleaned = js::trim(&cleaned);
    if cleaned.is_empty() {
        return Clipped { text: String::new(), total_lines: 0, clipped: false };
    }
    let all: Vec<&str> = cleaned.split('\n').collect();
    if all.len() <= max_lines {
        return Clipped { text: cleaned.to_owned(), total_lines: all.len(), clipped: false };
    }
    let kept = if from_end { &all[all.len() - max_lines..] } else { &all[..max_lines] };
    Clipped { text: kept.join("\n"), total_lines: all.len(), clipped: true }
}

/// The steps that count: those with a kind.
pub fn visible_steps<'a>(steps: impl IntoIterator<Item = &'a Step>) -> Vec<&'a Step> {
    steps.into_iter().filter(|step| classify_step(step).is_some()).collect()
}

fn count_kinds<'a>(kinds: impl IntoIterator<Item = &'a str>) -> Vec<(&'a str, usize)> {
    let mut counts: Vec<(&str, usize)> = Vec::new();
    for kind in kinds {
        match counts.iter_mut().find(|(seen, _)| *seen == kind) {
            Some((_, count)) => *count += 1,
            None => counts.push((kind, 1)),
        }
    }
    counts
}

fn say_counts(counts: &[(&str, usize)], table: &[(&str, [&str; 2])]) -> String {
    let parts: Vec<String> = counts
        .iter()
        .map(|(kind, n)| {
            let [one, many] =
                table.iter().find(|(name, _)| name == kind).or_else(|| table.iter().find(|(name, _)| *name == "tool")).map_or(["", ""], |(_, words)| *words);
            if *n == 1 { one.to_owned() } else { many.replace("%d", &n.to_string()) }
        })
        .collect();
    let text = parts.iter().take(4).cloned().collect::<Vec<_>>().join(", ").to_lowercase();
    capitalize(&text)
}

/// "Ran 3 commands, read 2 files, searched the web" from the steps' kinds.
pub fn summarize_steps<'a>(steps: impl IntoIterator<Item = &'a Step>, running: bool) -> String {
    let counts = count_kinds(steps.into_iter().filter_map(classify_step));
    if counts.is_empty() {
        return String::new();
    }
    say_counts(&counts, if running { &RUNNING_WORDS } else { &SUMMARY_WORDS })
}

/// The same from tool names alone, for runs saved without their steps.
pub fn summarize_tool_names<'a>(used_tools: impl IntoIterator<Item = &'a str>) -> String {
    let counts = count_kinds(used_tools.into_iter().filter_map(tool_kind));
    if counts.is_empty() {
        return String::new();
    }
    say_counts(&counts, &SUMMARY_WORDS)
}

/// The first kinds of work in a turn, without repeats, up to `max`.
pub fn unique_kinds<'a>(steps: impl IntoIterator<Item = &'a Step>, used_tools: &[&str], max: usize) -> Vec<&'static str> {
    let mut seen: Vec<&'static str> = Vec::new();
    for step in steps {
        if let Some(kind) = classify_step(step).filter(|kind| !seen.contains(kind)) {
            seen.push(kind);
            if seen.len() >= max {
                return seen;
            }
        }
    }
    if seen.is_empty() {
        for name in used_tools {
            if let Some(kind) = tool_kind(name).filter(|kind| !seen.contains(kind)) {
                seen.push(kind);
                if seen.len() >= max {
                    return seen;
                }
            }
        }
    }
    seen
}

/// Consecutive steps of one kind, as one row.
#[derive(Clone, Debug)]
pub struct OpenGroup<'a> {
    /// The id of the group.
    pub id: &'a str,
    /// The kind most of its steps have.
    pub primary_kind: &'static str,
    /// The steps in the group.
    pub steps: Vec<&'a Step>,
    /// Whether a step still runs.
    pub running: bool,
    /// How many steps failed.
    pub failed_count: usize,
    /// The line the group shows.
    pub label: String,
}

/// Groups consecutive steps of the same kind for the inline rows of Open mode.
pub fn group_for_open_mode<'a>(steps: impl IntoIterator<Item = &'a Step>) -> Vec<OpenGroup<'a>> {
    let mut groups: Vec<OpenGroup<'a>> = Vec::new();
    for step in visible_steps(steps) {
        let kind = classify_step(step).unwrap_or("tool");
        match groups.last_mut() {
            Some(previous) if previous.primary_kind == kind => previous.steps.push(step),
            _ => groups.push(OpenGroup { id: &step.id, primary_kind: kind, steps: vec![step], running: false, failed_count: 0, label: String::new() }),
        }
    }
    for group in &mut groups {
        group.running = group.steps.iter().any(|step| step.status.as_deref() == Some("Running"));
        group.failed_count = group.steps.iter().filter(|step| step.status.as_deref() == Some("Failed")).count();
        group.label = match group.steps.as_slice() {
            [only] => step_headline(only, &parse_step_input(only)),
            many => summarize_steps(many.iter().copied(), group.running),
        };
    }
    groups
}

/// Tool steps that sit together, as one line.
#[derive(Clone, Debug)]
pub struct FoldGroup<'a> {
    /// The id of the group.
    pub id: &'a str,
    /// The steps in the group.
    pub steps: Vec<&'a Step>,
    /// The kind of each step.
    pub kinds: Vec<&'static str>,
    /// The line the group shows.
    pub label: String,
    /// Whether a step still runs.
    pub running: bool,
    /// How many steps failed.
    pub failed_count: usize,
}

/// A part of a turn in Fold mode: a command, a change to a file, or tool lines.
#[derive(Clone, Debug)]
pub enum Block<'a> {
    /// A command with its output.
    Command {
        /// The id of the step.
        id: &'a str,
        /// The step.
        step: &'a Step,
        /// What its input says.
        parsed: ParsedInput,
    },
    /// A change to a file.
    Diff {
        /// The id of the step.
        id: &'a str,
        /// The step.
        step: &'a Step,
        /// What its input says.
        parsed: ParsedInput,
    },
    /// Other steps, folded together.
    Group(FoldGroup<'a>),
}

/// Partitions steps in order into Fold mode's coding frames and grouped tool lines.
pub fn partition_for_fold_mode<'a>(steps: impl IntoIterator<Item = &'a Step>) -> Vec<Block<'a>> {
    let mut blocks: Vec<Block<'a>> = Vec::new();
    for step in visible_steps(steps) {
        match classify_step(step).unwrap_or("tool") {
            "command" => blocks.push(Block::Command { id: &step.id, step, parsed: parse_step_input(step) }),
            "edit" | "write" => blocks.push(Block::Diff { id: &step.id, step, parsed: parse_step_input(step) }),
            _ => match blocks.last_mut() {
                Some(Block::Group(group)) => group.steps.push(step),
                _ => blocks.push(Block::Group(FoldGroup {
                    id: &step.id,
                    steps: vec![step],
                    kinds: Vec::new(),
                    label: String::new(),
                    running: false,
                    failed_count: 0,
                })),
            },
        }
    }
    for block in &mut blocks {
        if let Block::Group(group) = block {
            group.running = group.steps.iter().any(|step| step.status.as_deref() == Some("Running"));
            group.failed_count = group.steps.iter().filter(|step| step.status.as_deref() == Some("Failed")).count();
            group.kinds = unique_kinds(group.steps.iter().copied(), &[], 4);
            group.label = match group.steps.as_slice() {
                [only] => step_headline(only, &parse_step_input(only)),
                many => summarize_steps(many.iter().copied(), group.running),
            };
        }
    }
    blocks
}

/// "42s", "3m 5s", "1h 2m".
pub fn format_working_duration(ms: f64) -> String {
    let s = (ms / 1000.0).floor().max(0.0) as u64;
    if s < 60 {
        return format!("{s}s");
    }
    let m = s / 60;
    if m < 60 { format!("{m}m {}s", s % 60) } else { format!("{}h {}m", m / 60, m % 60) }
}

/// A run as the activity feed shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct FeedWork {
    /// The kinds of work, once each.
    pub kinds: Vec<String>,
    /// The summary line.
    pub summary: String,
    /// How many steps there were.
    pub step_count: f64,
    /// How many steps failed.
    pub failed_count: f64,
}

impl FeedWork {
    /// The work as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        Fields::new()
            .put("kinds", self.kinds.clone())
            .put("summary", self.summary.clone())
            .put("stepCount", json::number(self.step_count))
            .put("failedCount", json::number(self.failed_count))
            .value()
    }
}

fn tool_name_text(value: &Value) -> String {
    if json::truthy(value) { js::string(value) } else { String::new() }
}

/// The feed's representation of a run summary or a whole run.
pub fn format_feed_work(run: &Run) -> FeedWork {
    let has_steps = !run.steps.is_empty();
    let steps: Vec<&Step> = if has_steps { run.steps.iter().filter(|step| !is_step_covered_by_rail(step, run)).collect() } else { Vec::new() };
    let legacy: Option<Vec<String>> =
        (!has_steps && run.extra.at("usedTools").is_array()).then(|| run.extra.list("usedTools").iter().map(tool_name_text).collect());
    let legacy_names: Vec<&str> = legacy.iter().flatten().map(String::as_str).collect();
    let kinds: Vec<String> = if run.extra.list("stepKinds").is_empty() {
        unique_kinds(steps.iter().copied(), &legacy_names, 4).into_iter().map(str::to_owned).collect()
    } else {
        run.extra.list("stepKinds").iter().take(4).map(js::string).collect()
    };
    let failed_count = run.extra.number("failedCount").unwrap_or_else(|| steps.iter().filter(|step| step.status.as_deref() == Some("Failed")).count() as f64);
    let visible_tool_count = legacy_names.iter().filter(|name| tool_kind(name).is_some()).count();
    let step_count = run.extra.number("stepCount").unwrap_or_else(|| {
        let visible = visible_steps(steps.iter().copied()).len();
        if visible > 0 { visible as f64 } else { visible_tool_count as f64 }
    });
    let mut summary = run.summary.clone().unwrap_or_default();
    if summary.is_empty() && !steps.is_empty() {
        summary = summarize_steps(steps.iter().copied(), run.status == "Working");
    }
    if summary.is_empty() && !legacy_names.is_empty() {
        summary = summarize_tool_names(legacy_names.iter().copied());
    }
    FeedWork { kinds, summary, step_count, failed_count }
}
