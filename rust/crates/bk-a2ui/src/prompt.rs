//! Reads the framed prompts a host stores when a person acts on a card, so a client can show a quiet
//! receipt ("You chose · Approve") instead of the raw JSON the bot receives. It accepts every format
//! hosts have written, including older ones without the button label. Follows `a2ui-prompt.mjs`.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::Value;

const FENCE: &str = "\n```json\n";
const FENCE_END: &str = "\n```";

static ACTION_HEAD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\[A2UI action (?:"([^"\n]*)" )?from surface "[^"\n]*"(?:: ([^\n]*))?\]$"#).expect("fixed pattern"));

/// What a stored prompt is about.
enum Parsed {
    Action { head: String, action: Value },
    Function,
}

fn parse(text: &Value) -> Option<Parsed> {
    let trimmed = js::trim(text.as_str()?);
    let is_action = trimmed.starts_with("[A2UI action ");
    let is_function = trimmed.starts_with("[A2UI callAgentFunction ");
    if !is_action && !is_function {
        return None;
    }
    let fence_at = trimmed.find(FENCE)?;
    if !trimmed.ends_with(FENCE_END) {
        return None;
    }
    let start = fence_at + FENCE.len();
    let end = trimmed.len() - FENCE_END.len();
    let body = trimmed.get(start..end).unwrap_or("");
    let payload: Value = serde_json::from_str(body).ok()?;
    if payload.get("version").and_then(Value::as_str) != Some("1.0") {
        return None;
    }
    let reads = |key: &str| payload.get(key).filter(|value| value.is_object() || value.is_array()).cloned();
    if is_action && let Some(action) = reads("action") {
        let head = trimmed[..trimmed.find('\n').unwrap_or(trimmed.len())].to_owned();
        return Some(Parsed::Action { head, action });
    }
    if is_function && reads("callAgentFunction").is_some() {
        return Some(Parsed::Function);
    }
    None
}

/// "action" for a card click or form submit, "function" for a card's call to the bot, otherwise none.
pub fn a2ui_prompt_kind(text: &Value) -> Option<&'static str> {
    match parse(text)? {
        Parsed::Action { .. } => Some("action"),
        Parsed::Function => Some("function"),
    }
}

/// An action's name made readable: "approve_plan" becomes "Approve plan", "sendMail" "Send mail".
fn humanize(name: &Value) -> String {
    let text = if name.is_null() { String::new() } else { js::string(name) };
    let mut spaced = String::with_capacity(text.len());
    let mut in_separator = false;
    for c in text.chars() {
        if matches!(c, '.' | '_' | '-') {
            if !in_separator {
                spaced.push(' ');
            }
            in_separator = true;
        } else {
            in_separator = false;
            spaced.push(c);
        }
    }
    let mut parted = String::with_capacity(spaced.len() + 4);
    let mut before: Option<char> = None;
    for c in spaced.chars() {
        // A lower case letter followed by a capital gets a space between them. The capital can't
        // also start the next pair, as in a global replace.
        match before {
            Some(prev) if prev.is_ascii_lowercase() && c.is_ascii_uppercase() => {
                parted.push(' ');
                parted.push(c);
                before = None;
            }
            _ => {
                parted.push(c);
                before = Some(c);
            }
        }
    }
    let words = js::trim(&parted);
    let mut chars = words.chars();
    match chars.next() {
        Some(first) if first.len_utf16() == 1 => format!("{}{}", first.to_uppercase(), chars.as_str()),
        _ => words.to_owned(),
    }
}

/// What the person chose, for a card action prompt: the button label or summary, else the action's name.
pub fn a2ui_action_prompt_label(text: &Value) -> Option<String> {
    let Parsed::Action { head, action } = parse(text)? else { return None };
    let user_message = action.get("userMessage").and_then(Value::as_str).map(js::trim).unwrap_or("");
    if !user_message.is_empty() {
        return Some(user_message.to_owned());
    }
    let matched = ACTION_HEAD.captures(&head);
    if let Some(summary) = matched.as_ref().and_then(|found| found.get(2)).map(|summary| js::trim(summary.as_str()))
        && !summary.is_empty()
    {
        return Some(summary.to_owned());
    }
    let named = action
        .get("name")
        .filter(|name| !name.is_null())
        .cloned()
        .or_else(|| matched.as_ref().and_then(|found| found.get(1)).map(|name| Value::String(name.as_str().to_owned())));
    Some(humanize(&named.unwrap_or(Value::Null)))
}
