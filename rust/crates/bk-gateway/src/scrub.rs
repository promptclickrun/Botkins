//! What of a request is Botkins' own. Follows `desktop/desktop/harness/botkins-scrub.mjs`.
//!
//! Registered Botkins sessions supply their own prompt out of band: the gateway discards the
//! engine's system fields and installs Botkins' prompt on every model request. A route with no
//! session still requires an exact trusted prompt and strips only the pinned engine's known
//! additions.

use std::{collections::BTreeMap, sync::LazyLock};

use bk_base::{
    Json, Value, js,
    json::{JsonMut, truthy},
};
use regex::Regex;
use serde_json::json;

use crate::{
    SessionRoute,
    request_prompt::{Api, leading_system_text, set_output_schema, set_request_prompt},
};

/// What a person reads when a request is refused for its prompt.
pub const UNTRUSTED_MESSAGE: &str = "The Botkins harness couldn't verify this request's prompt, so it wasn't sent.";

/// A request whose system content isn't Botkins' own: the gateway refuses it. The reason goes to
/// the log, never the text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UntrustedPrompt {
    pub reason: String,
}

impl UntrustedPrompt {
    fn new(reason: &str) -> Self {
        Self { reason: reason.to_owned() }
    }
}

/// A block of the engine's own text that was taken out of a request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Dropped {
    /// `identity`, `env`, `worktree` or `tool`.
    pub name: String,
    pub text: String,
}

/// The engine's own blocks, as v2.3.2 writes them (without the anchors):
///   identity   the engine's "# Your Model" block: name, provider id, model id.
///   env        the environment block: date, `<env>` with folders, git, platform and temp folder.
///   worktree   the engine's worktree hint.
const INJECTED: [(&str, &str); 3] = [
    ("identity", r"# Your Model\n- Name: [^\n]*\n- Provider ID: [^\n]*\n- Model ID: [^\n]*"),
    ("env", r"Today's date: [^\n]*\n\nHere is some useful information about the environment you are running in:\n<env>\n(?: {2}[^\n]*\n)*?</env>"),
    (
        "worktree",
        r"When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools\.opencode\.session_move` and make the worktree the session's working directory\.",
    ),
];

static INJECTED_BLOCKS: LazyLock<Vec<(&'static str, Regex)>> =
    LazyLock::new(|| INJECTED.iter().map(|(name, source)| (*name, Regex::new(&format!("^(?:{source})(?:\n|$)")).expect("a fixed pattern"))).collect());

/// The engine's native tools that are never Botkins': denied in the session's rules, and taken out here too.
pub const ENGINE_ONLY_TOOLS: [&str; 9] = ["webfetch", "websearch", "browser", "execute", "skill", "subagent", "task", "todowrite", "question"];

/// Sentences in the engine's own tools' descriptions that name the engine, as v2.3.2 writes them.
/// They are taken out and the tool kept; a tool that still names the engine after this is dropped.
pub const TOOL_SENTENCES: [&str; 1] = [" The current session ID is available in the OPENCODE_SESSION_ID environment variable."];

/// The system prompts the Botkins harness wrote into its config, by agent id. The gateway trusts a
/// request's system content only when it is one of them.
#[derive(Clone, Debug, Default)]
pub struct TrustedPrompts {
    by_key: BTreeMap<String, String>,
}

impl TrustedPrompts {
    /// Registers a prompt. Something that isn't text with something in it is not kept.
    pub fn set(&mut self, key: &str, text: &str) {
        if !text.is_empty() {
            self.by_key.insert(key.to_owned(), text.to_owned());
        }
    }

    /// Forgets a trusted prompt.
    pub fn delete(&mut self, key: &str) {
        self.by_key.remove(key);
    }

    /// Forgets every trusted prompt.
    pub fn clear(&mut self) {
        self.by_key.clear();
    }

    /// How many prompts are trusted.
    pub fn len(&self) -> usize {
        self.by_key.len()
    }

    /// Whether no prompt is trusted.
    pub fn is_empty(&self) -> bool {
        self.by_key.is_empty()
    }

    /// The longest registered prompt that `text` starts with.
    pub fn prefix_of(&self, text: &str) -> Option<&str> {
        self.by_key.values().filter(|prompt| text.starts_with(prompt.as_str())).fold(None, |best: Option<&str>, prompt| match best {
            Some(best) if js::len(prompt) <= js::len(best) => Some(best),
            _ => Some(prompt),
        })
    }

    /// Whether `text` is one of the trusted prompts.
    pub fn has(&self, text: &str) -> bool {
        self.by_key.values().any(|prompt| prompt == text)
    }
}

/// The engine's own blocks joined by "\n", nothing else: the dropped list, or none when any other text is there.
fn known_blocks(text: &str) -> Option<Vec<Dropped>> {
    let mut dropped = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let (name, found) = INJECTED_BLOCKS.iter().find_map(|(name, shape)| shape.find(rest).map(|found| (*name, found)))?;
        let matched = found.as_str();
        dropped.push(Dropped { name: name.to_owned(), text: matched.strip_suffix('\n').unwrap_or(matched).to_owned() });
        rest = &rest[found.end()..];
    }
    Some(dropped)
}

/// One joined system text: a trusted prompt, then optionally "\n" and the engine's known blocks.
/// Returns the prompt kept and what was dropped.
pub fn scrub_system_text(text: &Value, trusted: &TrustedPrompts) -> Result<(String, Vec<Dropped>), UntrustedPrompt> {
    let Some(text) = text.as_str() else { return Err(UntrustedPrompt::new("system text that isn't text")) };
    let Some(kept) = trusted.prefix_of(text) else { return Err(UntrustedPrompt::new("system text that isn't a Botkins prompt")) };
    let tail = &text[kept.len()..];
    if tail.is_empty() {
        return Ok((kept.to_owned(), Vec::new()));
    }
    let dropped = tail
        .strip_prefix('\n')
        .and_then(known_blocks)
        .ok_or_else(|| UntrustedPrompt::new("text after the Botkins prompt that isn't the engine's known blocks"))?;
    Ok((kept.to_owned(), dropped))
}

/// Parts of one system message, each a text: exactly one holds the trusted prompt (with an
/// optional joined tail); every other part is one of the engine's known blocks. Gives the index of
/// the part kept, its new text and what was dropped.
fn scrub_parts(parts: &[Value], trusted: &TrustedPrompts, kinds: &[&str]) -> Result<(usize, String, Vec<Dropped>), UntrustedPrompt> {
    let mut kept: Vec<(usize, String)> = Vec::new();
    let mut dropped = Vec::new();
    for (at, part) in parts.iter().enumerate() {
        let text = if part.text("type").is_some_and(|kind| kinds.contains(&kind)) { part.at("text") } else { &Value::Null };
        let Some(line) = text.as_str() else { return Err(UntrustedPrompt::new("a system part that isn't text")) };
        if let Some(blocks) = known_blocks(line).filter(|blocks| !blocks.is_empty()) {
            dropped.extend(blocks);
            continue;
        }
        let (text, gone) = scrub_system_text(text, trusted)?;
        dropped.extend(gone);
        kept.push((at, text));
    }
    match kept.len() {
        1 => {
            let (at, text) = kept.remove(0);
            Ok((at, text, dropped))
        }
        0 => Err(UntrustedPrompt::new("no Botkins prompt")),
        _ => Err(UntrustedPrompt::new("more than one system prompt")),
    }
}

fn tool_name(tool: &Value) -> &Value {
    match tool.at("function").at("name") {
        Value::Null => tool.at("name"),
        name => name,
    }
}

fn scrub_tools(body: &mut Value, dropped: &mut Vec<Dropped>, session: Option<&SessionRoute>, api: Api) {
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else { return };
    for tool in tools.iter_mut() {
        let holder = if tool.at("function").is_null() { Some(tool) } else { tool.get_mut("function") };
        let Some(holder) = holder else { continue };
        let Some(Value::String(description)) = holder.get_mut("description") else { continue };
        for sentence in TOOL_SENTENCES {
            if let Some(at) = description.find(sentence) {
                description.replace_range(at..at + sentence.len(), "");
            }
        }
    }
    let last = tools.len().wrapping_sub(1);
    let marked: Vec<usize> = if api == Api::Messages {
        tools.iter().enumerate().filter(|(_, tool)| truthy(tool.at("cache_control"))).map(|(at, _)| at).collect()
    } else {
        Vec::new()
    };
    let mut kept: Vec<usize> = Vec::new();
    for (at, tool) in tools.iter().enumerate() {
        let name = tool_name(tool);
        let named = name.as_str();
        let omit = session
            .is_some_and(|session| session.plan_tools.as_ref().is_some_and(|allowed| !named.is_some_and(|name| allowed.iter().any(|each| each == name))))
            || session.is_some_and(|session| named.is_some_and(|name| session.denied_tools.iter().any(|each| each == name)))
            || named.is_some_and(|name| ENGINE_ONLY_TOOLS.contains(&name))
            || js::stringify(tool).to_ascii_lowercase().contains("opencode");
        if omit {
            dropped.push(Dropped { name: "tool".into(), text: named.unwrap_or_default().to_owned() });
        } else {
            kept.push(at);
        }
    }
    let sortable = session.is_some() && !kept.is_empty() && kept.iter().all(|at| tool_name(&tools[*at]).is_string());
    let mut moved: Option<Value> = None;
    if sortable && (marked.is_empty() || marked == [last]) {
        // Tool schemas precede the entire conversation in a provider's cache. MCP servers can
        // finish connecting in a different order after a restart. Keep the engine's single
        // trailing Messages breakpoint at the end, even when its original tool was filtered out.
        // Custom breakpoint layouts are left alone.
        kept.sort_by(|a, b| utf16_order(tool_name(&tools[*a]).as_str().unwrap_or_default(), tool_name(&tools[*b]).as_str().unwrap_or_default()));
        if !marked.is_empty() && kept.last() != Some(&last) {
            moved = tools[last].get("cache_control").cloned();
        }
    }
    let mut next: Vec<Value> = kept.iter().map(|at| tools[*at].take()).collect();
    if let Some(mark) = moved {
        if let Some(tool) = next.last_mut() {
            tool.put("cache_control", mark);
        }
        // The old last tool gives its mark up, when it is still among the tools.
        if let Some(place) = kept.iter().position(|at| *at == last) {
            next[place].drop_field("cache_control");
        }
    }
    if next.is_empty() {
        body.drop_field("tools");
    } else {
        body.put("tools", next);
    }
}

/// UTF-16 order, as JavaScript's `<` compares text.
pub(crate) fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Chat or Responses system/developer messages: exactly one, holding the trusted prompt.
fn scrub_messages(items: &mut [Value], trusted: &TrustedPrompts, dropped: &mut Vec<Dropped>) -> Result<(), UntrustedPrompt> {
    let system: Vec<usize> = items.iter().enumerate().filter(|(_, item)| matches!(item.text("role"), Some("system" | "developer"))).map(|(at, _)| at).collect();
    if system.len() != 1 {
        return Err(UntrustedPrompt::new(if system.is_empty() { "no system message" } else { "more than one system message" }));
    }
    let item = &mut items[system[0]];
    match item.at("content").clone() {
        Value::String(_) => {
            let (kept, gone) = scrub_system_text(item.at("content"), trusted)?;
            dropped.extend(gone);
            item.put("content", kept);
        }
        Value::Array(parts) => {
            let (at, text, gone) = scrub_parts(&parts, trusted, &["text", "input_text"])?;
            dropped.extend(gone);
            let mut part = parts[at].clone();
            part.put("text", text);
            item.put("content", json!([part]));
        }
        _ => return Err(UntrustedPrompt::new("a system message that isn't text")),
    }
    Ok(())
}

/// Restores the registered prompt, or verifies a legacy request against its trusted prefix.
/// Returns what was taken out of the request.
pub fn scrub_botkins_request(body: &mut Value, api: Api, trusted: &TrustedPrompts, session: Option<&SessionRoute>) -> Result<Vec<Dropped>, UntrustedPrompt> {
    if !body.is_object() {
        return Err(UntrustedPrompt::new("a request that isn't an object"));
    }
    let mut dropped = Vec::new();
    if let Some(session) = session {
        if api == Api::Chat && !body.at("messages").is_array() {
            return Err(UntrustedPrompt::new("no messages"));
        }
        let own = session.prompt.as_str();
        if js::trim(own).is_empty() {
            return Err(UntrustedPrompt::new("no Botkins session prompt"));
        }
        // Only the registered compaction prompt can replace the ordinary session prompt. The bytes
        // sent upstream always come from Botkins, never from the request.
        let head = leading_system_text(body, api);
        let compact = session
            .compaction_prompt
            .as_deref()
            .filter(|summary| !summary.is_empty() && trusted.has(summary))
            .filter(|summary| head == *summary || head.starts_with(&format!("{summary}\n")));
        set_request_prompt(body, api, compact.unwrap_or(own), true).map_err(|error| UntrustedPrompt::new(&error.to_string()))?;
        if compact.is_none() {
            set_output_schema(body, api, session.output_schema.as_ref());
        }
    } else if api == Api::Messages {
        if body.at("messages").as_array().is_some_and(|messages| messages.iter().any(|message| message.text("role") == Some("system"))) {
            return Err(UntrustedPrompt::new("a system message among the messages"));
        }
        match body.at("system").clone() {
            Value::String(_) => {
                let (kept, gone) = scrub_system_text(body.at("system"), trusted)?;
                dropped.extend(gone);
                body.put("system", kept);
            }
            Value::Array(parts) => {
                let (at, text, gone) = scrub_parts(&parts, trusted, &["text"])?;
                dropped.extend(gone);
                // The engine marked its last part for the prompt cache; the Botkins prompt keeps the mark.
                let mut part = parts[at].clone();
                let mark = if part.at("cache_control").is_null() { json!({"type": "ephemeral"}) } else { part.at("cache_control").clone() };
                part.put("text", text);
                part.put("cache_control", mark);
                body.put("system", json!([part]));
            }
            _ => return Err(UntrustedPrompt::new("no system prompt")),
        }
    } else if api == Api::Responses {
        let has_instructions = !body.at("instructions").is_null();
        let has_system_input =
            body.at("input").as_array().is_some_and(|input| input.iter().any(|item| matches!(item.text("role"), Some("system" | "developer"))));
        if has_instructions == has_system_input {
            return Err(UntrustedPrompt::new(if has_instructions { "instructions and a system message" } else { "no system prompt" }));
        }
        if has_instructions {
            let (kept, gone) = scrub_system_text(body.at("instructions"), trusted)?;
            dropped.extend(gone);
            body.put("instructions", kept);
        } else if let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) {
            scrub_messages(items, trusted, &mut dropped)?;
        }
    } else {
        let Some(items) = body.get_mut("messages").and_then(Value::as_array_mut) else { return Err(UntrustedPrompt::new("no messages")) };
        scrub_messages(items, trusted, &mut dropped)?;
    }
    scrub_tools(body, &mut dropped, session, api);
    Ok(dropped)
}
