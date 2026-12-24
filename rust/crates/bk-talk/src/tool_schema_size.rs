//! How much of a model request is tool schemas the model gets in full ("prompt-size-v1"). Follows
//! desktop/tool-schema-size.mjs.
//!
//! It is measured once per turn, on the first model request that really goes out: by the Botkins
//! harness host from the assembled provider payload, and on the Claude gateway from the body it sends
//! after marking tools `defer_loading`.

use std::collections::HashSet;

use bk_base::{Json, Value, js, json::number};

use crate::{
    rx::pattern,
    util::{Fields, integer},
};

/// Characters per token for the estimate: a JSON schema runs about four characters a token.
pub const SCHEMA_CHARS_PER_TOKEN: usize = 4;

pattern!(SUBAGENT_TOOL, i, r"(?:^|__|:|_|-)(?:subagent_[a-z0-9_]+)$");

/// The size of a value as JSON text, in characters.
fn json_chars(value: &Value) -> usize {
    js::len(&js::stringify(value))
}

/// The tool's wire name across Anthropic, OpenAI chat/responses, and Google schemas.
pub fn tool_name_of(tool: &Value) -> String {
    if !tool.is_object() {
        return String::new();
    }
    let raw = tool.text("name").or_else(|| tool.at("function").text("name")).unwrap_or_default();
    js::trim(raw).to_owned()
}

/// Whether a tool name is one of Botkins' subagent_* tools (with or without MCP/bridge prefix).
pub fn is_subagent_tool_name(name: &str) -> bool {
    SUBAGENT_TOOL.is_match(js::trim(name))
}

/// How much a request's tools weigh.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ToolSchema {
    /// How many tools there are.
    pub tools: usize,
    /// How many characters they take.
    pub chars: usize,
    /// An estimate.
    pub tokens: usize,
}

impl ToolSchema {
    /// The size as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        Fields::new().put("tools", self.tools).put("chars", self.chars).put("tokens", self.tokens).value()
    }
}

fn tokens_of(chars: usize) -> usize {
    js::round(chars as f64 / SCHEMA_CHARS_PER_TOKEN as f64) as usize
}

/// The tool schemas a request's `tools` carry in full: every entry but those marked
/// `defer_loading: true` (the model sees only their names until tool_search loads them). Works on any
/// provider's tool shape (Anthropic, OpenAI chat or responses, Google). Nothing when the request has
/// no tool list.
pub fn request_tool_schema(tools: &Value) -> Option<ToolSchema> {
    let tools = tools.as_array()?;
    let (mut count, mut chars) = (0, 0);
    for tool in tools {
        if !tool.is_object() || tool.yes("defer_loading") {
            continue;
        }
        count += 1;
        chars += json_chars(tool);
    }
    Some(ToolSchema { tools: count, chars, tokens: tokens_of(chars) })
}

/// The tools list of a provider payload: `tools`, or Google's `config.tools` / function declarations.
pub fn payload_tools(payload: &Value) -> Option<Vec<Value>> {
    if !payload.is_object() {
        return None;
    }
    if let Some(tools) = payload.at("tools").as_array() {
        // Google nests declarations: [{ functionDeclarations: [...] }].
        let nested: Vec<Value> = tools.iter().flat_map(|tool| tool.list("functionDeclarations")).cloned().collect();
        return Some(if nested.is_empty() { tools.clone() } else { nested });
    }
    let config = if payload.at("config").is_null() { payload.at("generationConfig") } else { payload.at("config") };
    let found = config.at("tools");
    found.is_array().then(|| payload_tools(&Fields::new().put("tools", found.clone()).value())).flatten()
}

/// A measure as the workspace keeps it on a run, or nothing when it isn't one.
pub fn tool_schema_field(value: &Value) -> Option<ToolSchema> {
    if !value.is_object() {
        return None;
    }
    let count = |key: &str| integer(value.at(key)).filter(|count| *count >= 0).map(|count| count as usize);
    Some(ToolSchema { tools: count("tools")?, chars: count("chars")?, tokens: count("tokens")? })
}

fn extract_text_blocks(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(extract_text_blocks).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n"),
        Value::Object(_) => {
            if let Some(text) = value.text("text") {
                text.to_owned()
            } else if value.at("parts").is_array() {
                extract_text_blocks(value.at("parts"))
            } else if value.at("content").is_string() || value.at("content").is_array() {
                extract_text_blocks(value.at("content"))
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// System/developer instructions from an Anthropic, OpenAI chat/responses, or Google payload.
pub fn payload_system_text(payload: &Value) -> String {
    if !payload.is_object() {
        return String::new();
    }
    let mut parts = Vec::new();
    let mut add = |text: String| {
        if !text.is_empty() {
            parts.push(text);
        }
    };
    if payload.has("system") {
        add(extract_text_blocks(payload.at("system")));
    }
    if let Some(instructions) = payload.filled("instructions") {
        add(instructions.to_owned());
    }
    let system = [payload.get("systemInstruction"), payload.at("config").get("systemInstruction"), payload.at("generationConfig").get("systemInstruction")]
        .into_iter()
        .flatten()
        .find(|value| !value.is_null());
    if let Some(system) = system {
        add(extract_text_blocks(system));
    }
    let list = if payload.at("messages").is_array() {
        Some(payload.list("messages"))
    } else if payload.at("input").is_array() {
        Some(payload.list("input"))
    } else {
        None
    };
    for item in list.into_iter().flatten() {
        if matches!(item.text("role"), Some("system" | "developer")) {
            add(extract_text_blocks(item.at("content")));
        }
    }
    parts.join("\n\n")
}

/// The non-system conversation items in a request payload, when it has them.
pub fn payload_message_count(payload: &Value) -> Option<usize> {
    if !payload.is_object() {
        return None;
    }
    let others = |key: &str| payload.list(key).iter().filter(|item| truthy_value(item) && !matches!(item.text("role"), Some("system" | "developer"))).count();
    if payload.at("messages").is_array() {
        return Some(others("messages"));
    }
    if payload.at("input").is_array() {
        return Some(others("input"));
    }
    payload.at("contents").is_array().then(|| payload.list("contents").len())
}

fn truthy_value(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// What a `## Subagents` section of a prompt is, cut out of the rest of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubagentsSection {
    /// The part about subagents.
    pub subagent_section: String,
    /// The system text without it.
    pub system_without_subagents: String,
    /// Whether there was such a part.
    pub has_subagents_section: bool,
}

fn is_line_end(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `/^## Subagents[ \t]*(?:\r?\n|$)/m`: where it matches, and how long the match is.
fn find_subagents_heading(text: &str) -> Option<(usize, usize)> {
    let mut previous: Option<char> = None;
    for (at, c) in text.char_indices() {
        if previous.is_none_or(is_line_end)
            && let Some(rest) = text[at..].strip_prefix("## Subagents")
        {
            let spaces = rest.len() - rest.trim_start_matches([' ', '\t']).len();
            let after = &rest[spaces..];
            let ending = if after.starts_with("\r\n") {
                Some(2)
            } else if after.starts_with('\n') {
                Some(1)
            } else if after.is_empty() || after.chars().next().is_some_and(is_line_end) {
                Some(0)
            } else {
                None
            };
            if let Some(ending) = ending {
                return Some((at, "## Subagents".len() + spaces + ending));
            }
        }
        previous = Some(c);
    }
    None
}

pattern!(CONTINUES, r"^(?:###[ \t]|[-*][ \t]|\d+\.[ \t])");
pattern!(ENDS_SECTION, r"^(?:#{1,2}[ \t]|<[A-Za-z_])");

/// Splits the `## Subagents` prompt section out of `system_text` without double-counting. It goes on
/// through subsections (`### `) and list items (`- `, `* `, `1. `), and stops at the next top-level
/// heading, XML block tag, or unrelated paragraph after a blank line.
pub fn split_subagents_prompt_section(system_text: &str) -> SubagentsSection {
    let none = || SubagentsSection { subagent_section: String::new(), system_without_subagents: system_text.to_owned(), has_subagents_section: false };
    if system_text.is_empty() {
        return SubagentsSection { subagent_section: String::new(), system_without_subagents: String::new(), has_subagents_section: false };
    }
    let Some((start, length)) = find_subagents_heading(system_text) else { return none() };
    let after_heading = start + length;
    // The text after the heading, as lines with the line end each had: `split(/(\r?\n)/)`.
    let mut lines: Vec<(&str, &str)> = Vec::new();
    let mut rest = &system_text[after_heading..];
    loop {
        match rest.find('\n') {
            Some(at) => {
                let (line, newline) = if rest[..at].ends_with('\r') { (&rest[..at - 1], &rest[at - 1..=at]) } else { (&rest[..at], &rest[at..=at]) };
                lines.push((line, newline));
                rest = &rest[at + 1..];
            }
            None => {
                lines.push((rest, ""));
                break;
            }
        }
    }
    let (mut offset, mut end) = (after_heading, after_heading);
    for (i, (line, newline)) in lines.iter().enumerate() {
        let trimmed = js::trim(line);
        if trimmed.is_empty() {
            // Look at the next line that has words to see whether it continues the section.
            let next = lines[i + 1..].iter().map(|(next, _)| *next).find(|next| !js::trim(next).is_empty()).unwrap_or("");
            if next.is_empty() || CONTINUES.is_match(js::trim_start(next)) {
                offset += line.len() + newline.len();
                if !next.is_empty() {
                    end = offset;
                }
                continue;
            }
            break;
        }
        if ENDS_SECTION.is_match(trimmed) {
            break;
        }
        offset += line.len() + newline.len();
        end = offset;
    }
    SubagentsSection {
        subagent_section: system_text[start..end].to_owned(),
        system_without_subagents: format!("{}{}", &system_text[..start], &system_text[end..]),
        has_subagents_section: true,
    }
}

/// What registered custom or subagent definitions weigh.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CustomAgents {
    /// How many there are.
    pub count: usize,
    /// How many characters they take.
    pub chars: usize,
}

/// The custom/subagent definitions sent on a request payload or spec, if any.
pub fn payload_custom_agents(source: &Value) -> CustomAgents {
    let empty = CustomAgents { count: 0, chars: 0 };
    if !source.is_object() {
        return empty;
    }
    let raw = [source.at("customAgents"), source.at("subagents"), source.at("agents")].into_iter().find(|value| !value.is_null()).unwrap_or(&Value::Null);
    let weight = |value: &Value| match value {
        Value::String(text) => Some(js::len(text)),
        Value::Object(_) | Value::Array(_) => Some(json_chars(value)),
        _ => None,
    };
    match raw {
        Value::Array(items) => {
            let weights: Vec<usize> = items.iter().filter(|item| truthy_value(item)).filter_map(weight).collect();
            CustomAgents { count: weights.len(), chars: weights.iter().sum() }
        }
        Value::Object(entries) => {
            let kept: Vec<(usize, usize)> =
                entries.iter().filter(|(_, value)| truthy_value(value)).filter_map(|(key, value)| weight(value).map(|weight| (js::len(key), weight))).collect();
            CustomAgents { count: kept.len(), chars: kept.iter().map(|(key, weight)| key + weight).sum() }
        }
        _ => empty,
    }
}

/// Further facts about a request, for [`request_context_breakdown`].
#[derive(Clone, Debug, Default)]
pub struct BreakdownExtra {
    /// The tools, when they are not in the payload.
    pub tools: Option<Vec<Value>>,
    /// The names of deferred tools that have been loaded.
    pub loaded_tools: Option<HashSet<String>>,
    /// The system text.
    pub system_text: Option<String>,
    /// The custom agents.
    pub custom_agents: Option<Value>,
    /// How many subagents there are.
    pub subagent_count: Option<Value>,
    /// How many messages there are.
    pub messages_length: Option<Value>,
}

fn to_tokens(chars: usize) -> usize {
    tokens_of(chars)
}

/// Non-overlapping token estimates of what a request is made of.
#[derive(Clone, Debug, PartialEq)]
pub struct ContextBreakdown {
    /// The system text's size.
    pub system: usize,
    /// The tools' size.
    pub tools: usize,
    /// The subagents' size in all.
    pub subagents: usize,
    /// The subagents' prompts.
    pub subagent_prompt: usize,
    /// The subagents' tools.
    pub subagent_tools: usize,
    /// The custom subagents.
    pub subagent_custom: usize,
    /// How many tools there are.
    pub tool_count: Option<usize>,
    /// How many subagents there are.
    pub subagent_count: Option<usize>,
    /// How many messages there are.
    pub messages_length: Option<usize>,
}

impl ContextBreakdown {
    /// The breakdown as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        Fields::new()
            .put("system", self.system)
            .put("tools", self.tools)
            .put("subagents", self.subagents)
            .put("subagentPrompt", self.subagent_prompt)
            .put("subagentTools", self.subagent_tools)
            .put("subagentCustom", self.subagent_custom)
            .maybe("toolCount", self.tool_count)
            .maybe("subagentCount", self.subagent_count)
            .maybe("messagesLength", self.messages_length)
            .value()
    }
}

/// Estimates non-overlapping token counts for System prompt, Tool definitions, and Subagent
/// definitions on one outgoing provider payload:
///   - Subagent definitions: the `## Subagents` prompt section + active `subagent_*` tool schemas +
///     any registered custom/subagent definitions.
///   - Tool definitions: all other active non-deferred tool schemas (excluding `subagent_*`).
///   - System prompt: system/developer instructions minus the `## Subagents` section.
pub fn request_context_breakdown(payload: &Value, extra: &BreakdownExtra) -> Option<ContextBreakdown> {
    let tools_list: Option<Vec<Value>> = extra.tools.clone().or_else(|| payload_tools(payload));
    let system_text = extra.system_text.clone().unwrap_or_else(|| payload_system_text(payload));
    let custom = match &extra.custom_agents {
        Some(agents) => payload_custom_agents(&Fields::new().put("customAgents", agents.clone()).value()),
        None => payload_custom_agents(payload),
    };
    if system_text.is_empty() && tools_list.is_none() && custom.count == 0 {
        return None;
    }
    let subagent_prompt_chars = js::len(&split_subagents_prompt_section(&system_text).subagent_section);
    let system_chars = js::len(&system_text).saturating_sub(subagent_prompt_chars);
    let (mut tool_count, mut tool_chars, mut subagent_tool_chars) = (0, 0, 0);
    for tool in tools_list.iter().flatten() {
        if !tool.is_object() {
            continue;
        }
        let name = tool_name_of(tool);
        if tool.yes("defer_loading") && extra.loaded_tools.as_ref().is_none_or(|loaded| !loaded.contains(&name)) {
            continue;
        }
        let length = json_chars(tool);
        if is_subagent_tool_name(&name) {
            subagent_tool_chars += length;
        } else {
            tool_count += 1;
            tool_chars += length;
        }
    }
    let known = |value: &Option<Value>| value.as_ref().and_then(integer);
    let subagent_count =
        if custom.count > 0 { Some(custom.count) } else { known(&extra.subagent_count).filter(|count| *count > 0).map(|count| count as usize) };
    let messages_length = known(&extra.messages_length).filter(|count| *count >= 0).map(|count| count as usize).or_else(|| payload_message_count(payload));
    Some(ContextBreakdown {
        system: to_tokens(system_chars),
        tools: to_tokens(tool_chars),
        subagents: to_tokens(subagent_prompt_chars + subagent_tool_chars + custom.chars),
        subagent_prompt: to_tokens(subagent_prompt_chars),
        subagent_tools: to_tokens(subagent_tool_chars),
        subagent_custom: to_tokens(custom.chars),
        tool_count: tools_list.is_some().then_some(tool_count),
        subagent_count,
        messages_length,
    })
}

/// The same from a Workspace session spec (`instructions`, `context`, `tools`, `customAgents`).
pub fn spec_context_breakdown(spec: &Value) -> Option<ContextBreakdown> {
    if !spec.is_object() {
        return None;
    }
    let system_text =
        [spec.at("instructions"), spec.at("context")].into_iter().filter_map(Value::as_str).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
    let tools = spec.at("tools").as_array().map(|tools| {
        tools
            .iter()
            .filter(|tool| tool.is_object() && !tool.yes("defer"))
            .map(|tool| {
                let or_empty = |key: &str, empty: Value| if tool.at(key).is_null() { empty } else { tool.at(key).clone() };
                Fields::new()
                    .maybe("name", tool.get("name").cloned())
                    .put("description", or_empty("description", "".into()))
                    .put("parameters", or_empty("parameters", Value::Object(Default::default())))
                    .value()
            })
            .collect::<Vec<_>>()
    });
    let custom = payload_custom_agents(spec);
    let custom_agents = [spec.at("customAgents"), spec.at("subagents"), spec.at("agents")].into_iter().find(|value| !value.is_null()).cloned();
    request_context_breakdown(
        &Value::Null,
        &BreakdownExtra { system_text: Some(system_text), tools, custom_agents: custom_agents.filter(|_| custom.count > 0), ..BreakdownExtra::default() },
    )
}

/// What a context window is made of, as whole token counts that add up to the window's size.
#[derive(Clone, Debug, PartialEq)]
pub struct Buckets {
    /// The size of the system text.
    pub system: i64,
    /// The size of the tools.
    pub tools: i64,
    /// The size of the subagents.
    pub subagents: i64,
    /// The size of the conversation.
    pub conversation: i64,
    /// How many tools there are.
    pub tool_count: Option<i64>,
    /// How many subagents there are.
    pub subagent_count: Option<i64>,
    /// How many messages there are.
    pub messages_length: Option<i64>,
}

impl Buckets {
    /// The breakdown as JSON, in the field order the JavaScript uses.
    pub fn to_json(&self) -> Value {
        Fields::new()
            .put("system", self.system)
            .put("tools", self.tools)
            .put("subagents", self.subagents)
            .put("conversation", self.conversation)
            .maybe("toolCount", self.tool_count)
            .maybe("subagentCount", self.subagent_count)
            .maybe("messagesLength", self.messages_length)
            .value()
    }
}

/// The inputs of [`resolve_context_breakdown`].
#[derive(Clone, Copy, Debug, Default)]
pub struct Overhead {
    /// The tokens in use now.
    pub current_tokens: f64,
    /// The system text's share.
    pub system: f64,
    /// The tools' share.
    pub tools: f64,
    /// The subagents' share.
    pub subagents: f64,
    /// How many tools there are.
    pub tool_count: Option<f64>,
    /// How many subagents there are.
    pub subagent_count: Option<f64>,
    /// How many messages there are.
    pub messages_length: Option<f64>,
}

fn whole_tokens(value: f64) -> i64 {
    if value.is_finite() && value > 0.0 { js::round(value) as i64 } else { 0 }
}

fn whole_count(value: Option<f64>, least: f64) -> Option<i64> {
    value.filter(|value| value.is_finite() && value.fract() == 0.0 && *value >= least).map(|value| value as i64)
}

/// Resolves the four buckets against `current_tokens`. Conversation gets what is left after the
/// system, tools and subagents. If the estimated overhead exceeds `current_tokens`, the overhead
/// buckets are clamped proportionally with largest-remainder rounding so the four always sum to
/// `current_tokens`.
pub fn resolve_context_breakdown(input: Overhead) -> Buckets {
    let total = whole_tokens(input.current_tokens);
    let (mut s, mut t, mut a) = (whole_tokens(input.system), whole_tokens(input.tools), whole_tokens(input.subagents));
    let overhead = s + t + a;
    let conversation;
    if total == 0 {
        (s, t, a, conversation) = (0, 0, 0, 0);
    } else if overhead > total {
        let scale = total as f64 / overhead as f64;
        let raw = [s as f64 * scale, t as f64 * scale, a as f64 * scale];
        let mut floored = raw.map(|value| value.floor() as i64);
        let rem = total - floored.iter().sum::<i64>();
        let mut order = [0usize, 1, 2];
        order.sort_by(|&i, &j| ((raw[j] - floored[j] as f64) - (raw[i] - floored[i] as f64)).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal));
        for &at in order.iter().take(usize::try_from(rem).unwrap_or(0)) {
            floored[at] += 1;
        }
        [s, t, a] = floored;
        conversation = 0;
    } else {
        conversation = total - overhead;
    }
    Buckets {
        system: s,
        tools: t,
        subagents: a,
        conversation,
        tool_count: whole_count(input.tool_count, 0.0),
        subagent_count: whole_count(input.subagent_count, 1.0),
        messages_length: whole_count(input.messages_length, 0.0),
    }
}

/// Enriches a `session.usage_info` payload with non-overlapping four-way breakdown fields. It
/// keeps what the provider reported of `systemTokens` and `toolDefinitionsTokens`, carving out the
/// subagent prompt and `subagent_*` tool portions without double-counting.
pub fn enrich_usage_breakdown(data: &Value, estimate: Option<&ContextBreakdown>) -> Value {
    if !data.is_object() {
        return data.clone();
    }
    let reported = |key: &str| data.number(key).filter(|value| value.is_finite() && *value >= 0.0);
    let current_tokens = reported("currentTokens").unwrap_or(0.0);
    let (system_reported, tools_reported, subagents_reported) =
        (reported("systemTokens"), reported("toolDefinitionsTokens"), reported("subagentDefinitionsTokens"));
    let tool_count = whole_count(data.number("toolCount"), 0.0).map(|count| count as f64).or(estimate.and_then(|e| e.tool_count).map(|count| count as f64));
    let subagent_count =
        whole_count(data.number("subagentCount"), 1.0).map(|count| count as f64).or(estimate.and_then(|e| e.subagent_count).map(|count| count as f64));
    let messages_length =
        whole_count(data.number("messagesLength"), 0.0).map(|count| count as f64).or(estimate.and_then(|e| e.messages_length).map(|count| count as f64));
    let est = |pick: fn(&ContextBreakdown) -> usize| estimate.map_or(0.0, |e| pick(e) as f64);
    let (system, tools, subagents);
    if let Some(subagents_given) = subagents_reported {
        system = system_reported.unwrap_or_else(|| est(|e| e.system));
        tools = tools_reported.unwrap_or_else(|| est(|e| e.tools));
        subagents = subagents_given;
    } else if system_reported.is_some() || tools_reported.is_some() {
        let Some(estimate) = estimate else { return data.clone() };
        let raw_system = system_reported.unwrap_or(estimate.system as f64);
        let raw_tools = tools_reported.unwrap_or(estimate.tools as f64);
        let carved_prompt = if system_reported.is_some() { raw_system.min(estimate.subagent_prompt as f64) } else { estimate.subagent_prompt as f64 };
        let carved_tools = if tools_reported.is_some() { raw_tools.min(estimate.subagent_tools as f64) } else { estimate.subagent_tools as f64 };
        system = if system_reported.is_some() { raw_system - carved_prompt } else { raw_system };
        tools = if tools_reported.is_some() { raw_tools - carved_tools } else { raw_tools };
        subagents = carved_prompt + carved_tools + estimate.subagent_custom as f64;
    } else {
        let Some(estimate) = estimate else { return data.clone() };
        system = estimate.system as f64;
        tools = estimate.tools as f64;
        subagents = estimate.subagents as f64;
    }
    let resolved = resolve_context_breakdown(Overhead { current_tokens, system, tools, subagents, tool_count, subagent_count, messages_length });
    let mut out = data.as_object().cloned().unwrap_or_default();
    out.insert("systemTokens".into(), resolved.system.into());
    out.insert("toolDefinitionsTokens".into(), resolved.tools.into());
    out.insert("subagentDefinitionsTokens".into(), resolved.subagents.into());
    out.insert("conversationTokens".into(), resolved.conversation.into());
    for (key, value) in [("toolCount", resolved.tool_count), ("subagentCount", resolved.subagent_count), ("messagesLength", resolved.messages_length)] {
        if let Some(value) = value {
            out.insert(key.into(), number(value as f64));
        }
    }
    Value::Object(out)
}
