//! A failure as the engine hears it: an HTTP status and Anthropic's kind of error
//! (`PlanError` in harness/claude.mjs).

use std::fmt;

/// Why a request to the person's Claude plan failed, in the words the engine is given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanError {
    /// The HTTP status the answer carries.
    pub status: u16,
    /// Anthropic's kind of error, such as `invalid_request_error`.
    pub kind: String,
    pub message: String,
}

impl PlanError {
    pub fn new(status: u16, kind: &str, message: impl Into<String>) -> Self {
        Self { status, kind: kind.to_owned(), message: message.into() }
    }

    /// An `api_error` of status 500, the kind most failures of the program are.
    pub fn api(message: impl Into<String>) -> Self {
        Self::new(500, "api_error", message)
    }

    /// The request was cancelled: the engine hung up.
    pub fn cancelled() -> Self {
        Self::new(499, "api_error", "The request was cancelled.")
    }

    /// The body Anthropic writes for an error: `{"type":"error","error":{"type":…,"message":…}}`.
    pub fn body(&self) -> serde_json::Value {
        serde_json::json!({ "type": "error", "error": { "type": self.kind, "message": self.message } })
    }
}

impl fmt::Display for PlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PlanError {}
