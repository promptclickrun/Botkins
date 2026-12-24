//! The runtime's tools as Claude Code is told of them (harness/claude.mjs: `toolNames`,
//! `toolSchema`, `listedTools`, `extraBody`).

use std::collections::{HashMap, HashSet};

use bk_base::{
    Map, Value, js, json,
    json::{Json, truthy},
};

use crate::{
    error::PlanError,
    wire::{is_object_like, sha256_hex},
};

/// The name Claude Code knows the runtime's tools under: `mcp__botkins__<tool>`.
pub const TOOL_SERVER: &str = "botkins";
/// What Claude Code puts before a tool server's tool.
pub const PREFIX: &str = "mcp__botkins__";
/// The thinking levels Claude Code knows.
pub const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// The names the runtime's tools go by in Claude Code. A tool server's tools are called
/// `mcp__<server>__<tool>` and a tool's whole name has a limit, so a long name is shortened to its
/// start and a mark of its own.
#[derive(Clone, Debug, Default)]
pub struct ToolNames {
    forward: HashMap<String, String>,
    back: HashMap<String, String>,
}

impl ToolNames {
    /// The names of `tools` (a request's `tools`). Two tools that would share a name are refused.
    pub fn new(tools: &Value) -> Result<Self, PlanError> {
        let list = tools.as_array().map_or(&[][..], Vec::as_slice);
        let offered: HashSet<&str> = list.iter().filter_map(|tool| tool.text("name")).collect();
        let mut names = Self::default();
        for tool in list {
            let Some(name) = tool.text("name").filter(|name| !name.is_empty() && !names.forward.contains_key(*name)) else { continue };
            // Pi already names a bridge tool mcp__botkins__<tool>. Claude Code adds the same prefix, so it
            // is taken off once here. A caller that also offers the bare name keeps the long one.
            let bare = match name.strip_prefix(PREFIX) {
                Some(rest) if !offered.contains(rest) => rest,
                _ => name,
            };
            let native = if js::len(bare) <= 50 { bare.to_owned() } else { format!("{}_{}", js::head(bare, 41), &sha256_hex(&[name.as_bytes()])[..8]) };
            if let Some(other) = names.back.get(&native) {
                return Err(PlanError::new(400, "invalid_request_error", format!("Two tools would have the same name for Claude Code: {name} and {other}.")));
            }
            names.forward.insert(name.to_owned(), native.clone());
            names.back.insert(native, name.to_owned());
        }
        Ok(names)
    }

    /// The name in Claude Code, with the tool server's prefix. A tool the conversation mentions that
    /// isn't offered now (a turn from before a tool was removed) keeps its name.
    pub fn native(&self, name: &str) -> String {
        format!("{PREFIX}{}", self.forward.get(name).map_or(name, String::as_str))
    }

    /// The runtime's name for one of Claude Code's.
    pub fn original(&self, name: &str) -> String {
        match name.strip_prefix(PREFIX) {
            Some(rest) => self.back.get(rest).map_or(rest, String::as_str).to_owned(),
            None => name.to_owned(),
        }
    }

    /// A name the model wrote back. It can be Claude Code's name, the caller's name, the bare tool
    /// name from the instructions or a doubled prefix. Each one that names one offered tool is that tool.
    pub fn called(&self, name: &str) -> String {
        // Claude Code's own name for an offered tool comes first.
        if let Some(original) = name.strip_prefix(PREFIX).and_then(|rest| self.back.get(rest)) {
            return original.clone();
        }
        if self.forward.contains_key(name) {
            return name.to_owned();
        }
        let mut name = name;
        let doubled = format!("{PREFIX}{PREFIX}");
        while name.starts_with(&doubled) {
            name = &name[PREFIX.len()..];
        }
        if self.forward.contains_key(name) {
            return name.to_owned();
        }
        if let Some(original) = self.back.get(name) {
            return original.clone();
        }
        let prefixed = format!("{PREFIX}{name}");
        if self.forward.contains_key(&prefixed) { prefixed } else { name.to_owned() }
    }

    /// The name Claude Code lists a tool under, without the prefix.
    pub fn of(&self, name: &str) -> String {
        self.forward.get(name).map_or(name, String::as_str).to_owned()
    }
}

/// A tool's input schema as Anthropic's API takes it: no oneOf, allOf or anyOf at the top (it
/// refuses the whole request for those), and an object always says what its properties are.
pub fn tool_schema(schema: &Value) -> Value {
    let mut out = match schema {
        Value::Object(fields) => fields.clone(),
        _ => Map::from_iter([("type".to_owned(), json!("object"))]),
    };
    if ["oneOf", "allOf", "anyOf"].iter().any(|key| out.contains_key(*key)) {
        out.retain(|key, _| !["oneOf", "allOf", "anyOf"].contains(&key.as_str()));
        if out.at("type").is_null() {
            out.insert("type".to_owned(), json!("object"));
        }
    }
    if out.at("type") == "object" && !is_object_like(out.at("properties")) {
        out.insert("properties".to_owned(), json!({}));
    }
    Value::Object(out)
}

/// Whether a tool definition is an Anthropic server tool (has `type` and no `input_schema`).
pub fn is_server_tool(tool: &Value) -> bool {
    tool.is_object() && tool.filled("type").is_some() && !truthy(tool.at("input_schema"))
}

/// Anthropic server tools (such as `tool_search_tool_bm25_20251119`) passed through verbatim.
pub fn server_tools_of(tools: &Value) -> Vec<Value> {
    tools.as_array().map_or_else(Vec::new, |tools| tools.iter().filter(|tool| is_server_tool(tool)).cloned().collect())
}

/// Whether a tool has a name and a schema: one Claude Code can be told about.
pub fn is_listed_tool(tool: &Value) -> bool {
    tool.filled("name").is_some() && is_object_like(tool.at("input_schema"))
}

/// One of the runtime's tools as the tool server lists it. A call is always refused: only Botkins runs tools.
#[derive(Clone, Debug, PartialEq)]
pub struct ListedTool {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub defer_loading: bool,
    pub input_examples: Option<Vec<Value>>,
}

/// The runtime's tools as the tool server lists them. A tool without a name or a schema isn't one
/// Claude Code can be told about.
pub fn listed_tools(tools: &Value, names: &ToolNames) -> Vec<ListedTool> {
    let list = tools.as_array().map_or(&[][..], Vec::as_slice);
    list.iter()
        .filter(|tool| is_listed_tool(tool))
        .map(|tool| ListedTool {
            name: names.of(tool.text("name").unwrap_or_default()),
            description: tool.text("description").unwrap_or_default().to_owned(),
            parameters: tool_schema(tool.at("input_schema")),
            defer_loading: tool.yes("defer_loading"),
            input_examples: Some(tool.list("input_examples").to_vec()).filter(|examples| !examples.is_empty()),
        })
        .collect()
}

/// What the request asks of the model besides the conversation, as extra fields for the request
/// Claude Code writes (its `CLAUDE_CODE_EXTRA_BODY`). Nothing the runtime asked for is dropped quietly:
/// thinking as asked (Claude Code leaves thinking text out unless it is asked for), the thinking
/// level and a wanted output format, the reply room and stop sequences, and each tool with its whole
/// description and schema under the name Claude Code knows it by. Sampling controls (temperature,
/// top_p) are left out: a plan's models refuse them.
pub fn extra_body(body: &Value, listed: &[ListedTool]) -> Value {
    let mut out = Map::new();
    let thinking = body.at("thinking");
    if let Some(kind) = thinking.text("type") {
        let mut kept = Map::new();
        kept.insert("type".to_owned(), json!(kind));
        if let Some(display) = thinking.text("display") {
            kept.insert("display".to_owned(), json!(display));
        }
        if let Some(budget) = thinking.whole("budget_tokens") {
            kept.insert("budget_tokens".to_owned(), json!(budget));
        }
        out.insert("thinking".to_owned(), Value::Object(kept));
    }
    let config = body.at("output_config");
    if is_object_like(config) {
        let mut kept = Map::new();
        if let Some(effort) = config.text("effort").filter(|effort| EFFORTS.contains(effort)) {
            kept.insert("effort".to_owned(), json!(effort));
        }
        if is_object_like(config.at("format")) {
            kept.insert("format".to_owned(), config.at("format").clone());
        }
        if !kept.is_empty() {
            out.insert("output_config".to_owned(), Value::Object(kept));
        }
    }
    if let Some(max) = body.whole("max_tokens").filter(|max| *max > 0) {
        out.insert("max_tokens".to_owned(), json!(max));
    }
    let stops = body.list("stop_sequences");
    if !stops.is_empty() && stops.iter().all(|stop| stop.as_str().is_some_and(|stop| !stop.is_empty())) {
        out.insert("stop_sequences".to_owned(), Value::Array(stops.to_vec()));
    }
    // Preserve the registry's interleaving of custom and server tools on the wire.
    let mut custom = listed.iter();
    let mut tools = Vec::new();
    for entry in body.list("tools") {
        if is_server_tool(entry) {
            tools.push(entry.clone());
        } else if is_listed_tool(entry) {
            let Some(tool) = custom.next() else { continue };
            let mut wire = Map::new();
            wire.insert("name".to_owned(), json!(format!("{PREFIX}{}", tool.name)));
            wire.insert("description".to_owned(), json!(tool.description));
            wire.insert("input_schema".to_owned(), tool.parameters.clone());
            if tool.defer_loading {
                wire.insert("defer_loading".to_owned(), json!(true));
            }
            if let Some(examples) = &tool.input_examples {
                wire.insert("input_examples".to_owned(), Value::Array(examples.clone()));
            }
            tools.push(Value::Object(wire));
        }
    }
    if !tools.is_empty() {
        out.insert("tools".to_owned(), Value::Array(tools));
    }
    Value::Object(out)
}
