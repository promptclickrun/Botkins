//! How a turn fails: the sentence a person reads and the code programs read.
//!
//! The codes are the JavaScript providers' (`BOTKINS_TURN_TIMEOUT`, `BOTKINS_PROVIDER_EXIT`,
//! `BOTKINS_SESSION_LOST`, `BOTKINS_CONTENT_FILTER`). A failure the engine's own words made is
//! `formatted`: it has been through the hooks and the scrubbing already.

use std::sync::LazyLock;

use bk_ipc::RpcError;
use regex::Regex;
use serde_json::Value;

pub const TURN_TIMEOUT: &str = "BOTKINS_TURN_TIMEOUT";
pub const PROVIDER_EXIT: &str = "BOTKINS_PROVIDER_EXIT";
pub const SESSION_LOST: &str = "BOTKINS_SESSION_LOST";
pub const CONTENT_FILTER: &str = "BOTKINS_CONTENT_FILTER";

/// Why a turn, or a call on a session, did not succeed.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub message: String,
    pub code: Option<String>,
    pub data: Option<Value>,
    pub formatted: bool,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: None, data: None, formatted: false }
    }

    pub fn coded(code: &str, message: impl Into<String>) -> Self {
        Self { message: message.into(), code: Some(code.to_owned()), data: None, formatted: false }
    }

    /// Words that were already made fit for a person.
    pub fn formatted(message: impl Into<String>) -> Self {
        Self { formatted: true, ..Self::new(message) }
    }

    /// The engine stopped, or could not be reached.
    pub fn engine_gone(brand: &str) -> Self {
        Self::coded(PROVIDER_EXIT, format!("{brand} stopped."))
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(&self.message)
    }
}

impl std::error::Error for Failure {}

impl From<Failure> for RpcError {
    fn from(failure: Failure) -> Self {
        let error = match &failure.code {
            Some(code) => RpcError::coded(code, failure.message),
            None => RpcError::new(failure.message),
        };
        match failure.data {
            Some(data) => error.with_data(data),
            None => error,
        }
    }
}

impl From<bk_base::Error> for Failure {
    fn from(error: bk_base::Error) -> Self {
        Self { message: error.shown().to_owned(), code: error.code().map(str::to_owned), data: None, formatted: false }
    }
}

impl From<crate::api::ApiError> for Failure {
    fn from(error: crate::api::ApiError) -> Self {
        Self::new(error.message)
    }
}

pub type Outcome<T> = Result<T, Failure>;

static MISSING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?is)no rollout found|no conversation found|no such (?:thread|session|conversation)|unknown (?:thread|session|conversation)|(?:thread|session|conversation|rollout)(?-u:\b)[^.\n]{0,80}?(?:not found|does(?:n't| not) exist|is missing|no longer exists)|(?:not found|does(?:n't| not) exist)[^.\n]{0,40}?(?-u:\b)(?:thread|session|conversation|rollout)",
    )
    .unwrap_or_else(|_| unreachable_regex())
});

fn unreachable_regex() -> Regex {
    Regex::new("a^").unwrap_or_else(|_| unreachable!("a fixed pattern"))
}

/// True when a backend's error says the conversation it was asked to resume doesn't exist. The
/// words have to be about a conversation: "model not found" is another failure, and starting a new
/// conversation over it would orphan the real one.
pub fn missing_conversation(message: &str) -> bool {
    MISSING.is_match(message)
}

/// A failed request ("402 {…}") as the provider's own message, which is what a person can act on.
pub fn error_text(text: &str) -> String {
    let raw = bk_base::js::trim(text);
    let Some(at) = raw.find('{') else { return raw.to_owned() };
    match serde_json::from_str::<Value>(&raw[at..]) {
        Ok(body) => {
            let message = body.pointer("/error/message").filter(|value| !value.is_null()).or_else(|| body.get("message"));
            match message.and_then(Value::as_str) {
                Some(message) if !message.is_empty() => message.to_owned(),
                _ => raw.to_owned(),
            }
        }
        Err(_) => raw.to_owned(),
    }
}

/// Said when a Claude plan counted a request as extra usage.
pub const EXTRA_USAGE: &str = " If your Claude plan still has room, Claude may have counted this chat as extra usage because of what it was sent.";

static FILTER_WORDS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)finish_reason:?\s*content[-_]filter",
        r"|\bcontent[-_]filter(?:ed)?\b",
        r"|blocked by (?:the )?content filter(?:ing|s)?\b",
        r"|\bcontent filter(?:ed|ing)?\b",
        r"|contentFilterTriggered",
        r"|content management policy",
        r"|Provider stopped with: (?:sensitive|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|guardrail_intervened|content_filtered)\b",
        r"|model refused to complete the request",
        r"|Response incomplete: content_filter",
        r"|declined to answer this\.?$",
    ))
    .unwrap_or_else(|_| unreachable_regex())
});

/// True when the text says a content filter ended the reply.
pub fn is_content_filter(text: &str) -> bool {
    FILTER_WORDS.is_match(text)
}

/// The failure of a turn that a content filter ended.
pub fn content_filter(message: &str) -> Failure {
    Failure::coded(CONTENT_FILTER, if message.is_empty() { "The model's provider blocked this reply with its content filter." } else { message })
}

/// A turn that hit the model's output limit before it wrote any reply.
pub fn out_of_room() -> String {
    format!("{} ran out of room before it could answer.", crate::wording::BRAND)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_missing_conversation_is_missing() {
        assert!(missing_conversation("Session abc not found"));
        assert!(missing_conversation("no conversation found"));
        assert!(!missing_conversation("model not found"));
        assert!(!missing_conversation("server not found"));
    }

    #[test]
    fn a_provider_message_is_taken_out_of_its_error() {
        assert_eq!(error_text(r#"402 {"error":{"message":"Out of credit"}}"#), "Out of credit");
        assert_eq!(error_text(" plain "), "plain");
        assert_eq!(error_text("bad { not json"), "bad { not json");
    }
}
