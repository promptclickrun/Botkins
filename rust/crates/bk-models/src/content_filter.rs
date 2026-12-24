//! A provider's safety or content filter ended a model's reply (`providers/content-filter.mjs`). Every harness
//! reports it in its own words, so they are all recognized here: the workspace retries such a turn once on another
//! model, and a turn that a filter cut off partway through fails instead of handing back the cut-off text as a
//! finished reply.

use std::sync::LazyLock;

use bk_base::{Error, Json, Value};
use regex::Regex;

use crate::util::{SPACE, ascii_lower, ascii_regex};

/// The error code a harness gives a turn that a content filter ended.
pub const CONTENT_FILTER: &str = "BOTKINS_CONTENT_FILTER";

// Written in lower case: the text is lower-cased (ASCII only) before it is tried, as the `i` flag reads it.
static WORDS: LazyLock<Regex> = LazyLock::new(|| {
    let boundary = "(?-u:\\b)";
    ascii_regex(
        &[
            // OpenAI-style finish_reason (Pi, the Botkins harness, OpenCode).
            format!("finish_reason:?{SPACE}*content[-_]filter"),
            format!("{boundary}content[-_]filter(?:ed)?{boundary}"),
            // The Copilot runtime: "The model returned no content because the response was blocked by content filtering."
            format!("blocked by (?:the )?content filter(?:ing|s)?{boundary}"),
            format!("{boundary}content filter(?:ed|ing)?{boundary}"),
            "contentfiltertriggered".to_owned(),
            // Azure OpenAI behind Copilot or a key.
            "content management policy".to_owned(),
            // The anthropic-messages refusal and "sensitive" stops, google SAFETY-type stops, bedrock guardrails.
            format!("provider stopped with: (?:sensitive|safety|prohibited_content|blocklist|spii|recitation|image_safety|image_prohibited_content|guardrail_intervened|content_filtered){boundary}"),
            "model refused to complete the request".to_owned(),
            "response incomplete: content_filter".to_owned(),
            // An ACP agent's refusal.
            "declined to answer this\\.?$".to_owned(),
        ]
        .join("|"),
    )
});

static FIELD: LazyLock<Regex> = LazyLock::new(|| ascii_regex("^(?:content[-_]?filter(?:ed|_triggered)?|refusal|sensitive|safety)$"));

fn says_filter(text: &str) -> bool {
    WORDS.is_match(&ascii_lower(text))
}

/// True when `error` (an error, a provider's error data or a plain message) says a content filter ended the reply.
/// Looks at the message and at the fields the Copilot session's error carries (errorType, errorCode,
/// providerErrorCode, providerErrorType), which have no finish reason.
pub fn is_content_filter_error(error: &Value) -> bool {
    if !bk_base::json::truthy(error) {
        return false;
    }
    if let Some(text) = error.as_str() {
        return says_filter(text);
    }
    if error.text("code") == Some(CONTENT_FILTER) {
        return true;
    }
    let data = error.at("data");
    let fields = [
        data.at("finishReason"),
        data.at("finish_reason"),
        error.at("finishReason"),
        data.at("errorType"),
        data.at("errorCode"),
        data.at("providerErrorCode"),
        data.at("providerErrorType"),
    ];
    if fields.iter().any(|value| value.as_str().is_some_and(|text| FIELD.is_match(&ascii_lower(text)))) {
        return true;
    }
    if data.as_object().is_some_and(|data| data.get("contentFilterTriggered") == Some(&Value::Bool(true))) {
        return true;
    }
    [error.at("message"), data.at("message")].iter().any(|value| value.as_str().is_some_and(says_filter))
}

/// An error for a turn that a content filter ended, with the provider's words.
pub fn content_filter_error(message: Option<&str>) -> Error {
    Error::coded(CONTENT_FILTER, message.filter(|text| !text.is_empty()).unwrap_or("The model's provider blocked this reply with its content filter."))
}
