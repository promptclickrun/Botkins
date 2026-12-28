//! How much of a model request is tool schemas and instructions, for the turn's timing record.
//! Follows the parts of `desktop/desktop/tool-schema-size.mjs` the gateway reports from
//! (`requestToolSchema`, `payloadTools`, `requestContextBreakdown`).

use std::sync::LazyLock;

use bk_base::{Json, Map, Value, js};
use regex::Regex;
use serde_json::json;

/// Characters per token for the estimate: a JSON schema runs about four characters a token.
const SCHEMA_CHARS_PER_TOKEN: f64 = 4.0;

static SUBAGENT_TOOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)(?:^|__|:|_|-)(?:subagent_[a-z0-9_]+)$").expect("a fixed pattern"));
static SUBAGENT_HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:###[ \t]|[-*][ \t]|[0-9]+\.[ \t])").expect("a fixed pattern"));
static SECTION_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:#{1,2}[ \t]|<[A-Za-z_])").expect("a fixed pattern"));

/// The tool's wire name across Anthropic, OpenAI chat/responses, and Google schemas.
fn tool_name_of(tool: &Value) -> &str {
    tool.text("name").or_else(|| tool.at("function").text("name")).unwrap_or_default()
}

/// JavaScript's `typeof value === "object"` once `null` is out: a list is one too.
fn is_js_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

fn is_subagent_tool_name(name: &str) -> bool {
    SUBAGENT_TOOL.is_match(js::trim(name))
}

/// The tools list of a provider payload: `tools`, or Google's `config.tools` / function declarations.
pub fn payload_tools(payload: &Value) -> Option<Vec<Value>> {
    tool_refs(payload).map(|tools| tools.cloned().collect())
}

/// Google nests declarations. If any are present they replace the ordinary top-level list.
fn tool_refs(payload: &Value) -> Option<impl Iterator<Item = &Value>> {
    let tools = payload.at("tools").as_array().or_else(|| {
        let config = if payload.at("config").is_null() { payload.at("generationConfig") } else { payload.at("config") };
        config.at("tools").as_array()
    })?;
    let mut declarations = tools.iter().flat_map(|tool| tool.list("functionDeclarations")).peekable();
    let direct = if declarations.peek().is_none() { tools.as_slice() } else { &[] };
    Some(direct.iter().chain(declarations))
}

/// The tool schemas a request's `tools` carry in full: every entry but those marked
/// `defer_loading: true` (the model sees only their names until a search loads them).
/// `{ tools, chars, tokens }` with `tokens` an estimate, or none when the request has no tool list.
pub fn request_tool_schema(tools: Option<&[Value]>) -> Option<Value> {
    Some(ToolCounts::measure(tools?.iter()).schema())
}

#[derive(Default)]
struct ToolCounts {
    count: usize,
    chars: usize,
    subagent_count: usize,
    subagent_chars: usize,
}

impl ToolCounts {
    fn measure<'a>(tools: impl Iterator<Item = &'a Value>) -> Self {
        let mut totals = Self::default();
        for tool in tools.filter(|tool| is_js_object(tool) && !tool.yes("defer_loading")) {
            let length = js::len(&js::stringify(tool));
            totals.count += 1;
            totals.chars += length;
            if is_subagent_tool_name(tool_name_of(tool)) {
                totals.subagent_chars += length;
                totals.subagent_count += 1;
            }
        }
        totals
    }

    fn schema(&self) -> Value {
        json!({"tools": self.count, "chars": self.chars, "tokens": js::round(self.chars as f64 / SCHEMA_CHARS_PER_TOKEN)})
    }
}

fn text_blocks(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(text_blocks).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n"),
        Value::Object(_) => {
            if let Some(text) = value.text("text") {
                text.to_owned()
            } else if value.at("parts").is_array() {
                text_blocks(value.at("parts"))
            } else if value.at("content").is_string() || value.at("content").is_array() {
                text_blocks(value.at("content"))
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// System and developer instructions from Anthropic, OpenAI chat/responses, or Google payloads.
fn payload_system_text(payload: &Value) -> String {
    if !payload.is_object() {
        return String::new();
    }
    let mut parts: Vec<String> = Vec::new();
    if payload.has("system") && !payload.at("system").is_null() {
        let text = text_blocks(payload.at("system"));
        if !text.is_empty() {
            parts.push(text);
        }
    }
    if let Some(text) = payload.filled("instructions") {
        parts.push(text.to_owned());
    }
    let instruction = [payload.at("systemInstruction"), payload.at("config").at("systemInstruction"), payload.at("generationConfig").at("systemInstruction")]
        .into_iter()
        .find(|value| !value.is_null());
    if let Some(instruction) = instruction {
        let text = text_blocks(instruction);
        if !text.is_empty() {
            parts.push(text);
        }
    }
    let list = if payload.at("messages").is_array() { payload.at("messages") } else { payload.at("input") };
    for item in list.as_array().into_iter().flatten() {
        if matches!(item.text("role"), Some("system" | "developer")) {
            let text = text_blocks(item.at("content"));
            if !text.is_empty() {
                parts.push(text);
            }
        }
    }
    parts.join("\n\n")
}

fn payload_message_count(payload: &Value) -> Option<usize> {
    if !payload.is_object() {
        return None;
    }
    for key in ["messages", "input"] {
        if let Some(items) = payload.at(key).as_array() {
            return Some(items.iter().filter(|item| truthy(item) && !matches!(item.text("role"), Some("system" | "developer"))).count());
        }
    }
    payload.at("contents").as_array().map(Vec::len)
}

fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Splits the `## Subagents` prompt section out of the system text. Continues through subsections
/// (`### `) and list items, stopping at the next top-level heading, XML block tag, or unrelated
/// paragraph after a blank line. Gives the section's text.
fn subagents_section(system_text: &str) -> &str {
    if !system_text.contains("## Subagents") {
        return "";
    }
    // The heading: a line of its own (a line ends at \n, \r, U+2028 or U+2029).
    let is_end = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut start = None;
    let mut line_start = 0;
    loop {
        if let Some(rest) = system_text[line_start..].strip_prefix("## Subagents") {
            let after_blanks = rest.trim_start_matches([' ', '\t']);
            if after_blanks.is_empty() || after_blanks.starts_with(is_end) {
                let consumed = rest.len() - after_blanks.len();
                let after = line_start + "## Subagents".len() + consumed;
                // `\r?\n` is part of the match; any other line end is not.
                let newline = if after_blanks.starts_with("\r\n") {
                    2
                } else if after_blanks.starts_with('\n') {
                    1
                } else {
                    0
                };
                start = Some((line_start, after + newline));
                break;
            }
        }
        let Some(at) = system_text[line_start..].find(is_end) else { break };
        let ch = system_text[line_start + at..].chars().next().unwrap_or('\n');
        line_start += at + ch.len_utf8();
    }
    let Some((start, after_heading)) = start else { return "" };
    // The rest split into lines with their line endings kept apart: [line, ending, line, ending, ..].
    let rest = &system_text[after_heading..];
    let mut lines: Vec<&str> = Vec::new();
    let mut at = 0;
    while let Some(found) = rest[at..].find('\n') {
        let end = at + found;
        let (line_end, ending_start) = if end > at && rest.as_bytes()[end - 1] == b'\r' { (end - 1, end - 1) } else { (end, end) };
        lines.push(&rest[at..line_end]);
        lines.push(&rest[ending_start..=end]);
        at = end + 1;
    }
    lines.push(&rest[at..]);
    let mut offset = after_heading;
    let mut end = after_heading;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let newline = lines.get(i + 1).copied().unwrap_or("");
        let trimmed = js::trim(line);
        if trimmed.is_empty() {
            // The next non-empty line says whether the section goes on.
            let next = (i + 2..lines.len()).step_by(2).map(|j| lines[j]).find(|line| !js::trim(line).is_empty()).unwrap_or("");
            if next.is_empty() || SUBAGENT_HEADING.is_match(js::trim_start(next)) {
                offset += line.len() + newline.len();
                if !next.is_empty() {
                    end = offset;
                }
                i += 2;
                continue;
            }
            break;
        }
        if SECTION_END.is_match(trimmed) {
            break;
        }
        offset += line.len() + newline.len();
        end = offset;
        i += 2;
    }
    &system_text[start..end]
}

fn custom_agents(source: &Value) -> (usize, usize) {
    if !source.is_object() {
        return (0, 0);
    }
    let raw = [source.at("customAgents"), source.at("subagents"), source.at("agents")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
    let size = |value: &Value| if let Some(text) = value.as_str() { js::len(text) } else { js::len(&js::stringify(value)) };
    if let Some(items) = raw.as_array() {
        let valid: Vec<&Value> = items.iter().filter(|item| truthy(item) && (item.is_object() || item.is_array() || item.is_string())).collect();
        return (valid.len(), valid.iter().map(|item| size(item)).sum());
    }
    if let Some(entries) = raw.as_object() {
        let valid: Vec<(&String, &Value)> =
            entries.iter().filter(|(_, value)| truthy(value) && (value.is_object() || value.is_array() || value.is_string())).collect();
        return (valid.len(), valid.iter().map(|(key, value)| js::len(key) + size(value)).sum());
    }
    (0, 0)
}

fn to_tokens(chars: usize) -> usize {
    js::round(chars as f64 / SCHEMA_CHARS_PER_TOKEN) as usize
}

/// Estimates non-overlapping token counts for the system prompt, the tool definitions and the
/// subagent definitions of one outgoing request, or none when it has none of them.
pub fn request_context_breakdown(payload: &Value) -> Option<Value> {
    context_breakdown(payload, tool_refs(payload).map(ToolCounts::measure))
}

/// Both timing records for an outgoing request, measuring each borrowed schema only once.
pub fn request_metrics(payload: &Value) -> (Option<Value>, Option<Value>) {
    let tools = tool_refs(payload).map(ToolCounts::measure);
    (tools.as_ref().map(ToolCounts::schema), context_breakdown(payload, tools))
}

fn context_breakdown(payload: &Value, tools: Option<ToolCounts>) -> Option<Value> {
    let system_text = payload_system_text(payload);
    let (custom_count, custom_chars) = custom_agents(payload);
    if system_text.is_empty() && tools.is_none() && custom_count == 0 {
        return None;
    }
    let section = subagents_section(&system_text);
    let subagent_prompt_chars = js::len(section);
    let system_chars = js::len(&system_text).saturating_sub(subagent_prompt_chars);
    let tool_count = tools.as_ref().map(|tools| tools.count - tools.subagent_count);
    let totals = tools.unwrap_or_default();
    let subagent_tool_chars = totals.subagent_chars;
    let tool_chars = totals.chars - subagent_tool_chars;
    let mut out = Map::new();
    out.insert("system".into(), to_tokens(system_chars).into());
    out.insert("tools".into(), to_tokens(tool_chars).into());
    out.insert("subagents".into(), to_tokens(subagent_prompt_chars + subagent_tool_chars + custom_chars).into());
    out.insert("subagentPrompt".into(), to_tokens(subagent_prompt_chars).into());
    out.insert("subagentTools".into(), to_tokens(subagent_tool_chars).into());
    out.insert("subagentCustom".into(), to_tokens(custom_chars).into());
    if let Some(tool_count) = tool_count {
        out.insert("toolCount".into(), tool_count.into());
    }
    if custom_count > 0 {
        out.insert("subagentCount".into(), custom_count.into());
    }
    if let Some(length) = payload_message_count(payload) {
        out.insert("messagesLength".into(), length.into());
    }
    Some(Value::Object(out))
}
