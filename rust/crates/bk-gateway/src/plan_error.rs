//! A refusal the gateway gives, in the shape the engine's provider client reads. Follows `PlanError`
//! in `desktop/desktop/harness/claude.mjs`.

use std::fmt;

/// Why a request got no model answer: an HTTP status, the error type and a sentence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanError {
    /// The HTTP status the engine is answered with.
    pub status: u16,
    /// `invalid_request_error`, `authentication_error`, `api_error`, …
    pub kind: String,
    pub message: String,
}

impl PlanError {
    /// A refusal with this status, error type and message.
    pub fn new(status: u16, kind: &str, message: impl Into<String>) -> Self {
        Self { status, kind: kind.to_owned(), message: message.into() }
    }

    pub(crate) fn not_found() -> Self {
        Self::new(404, "not_found_error", "Not found")
    }

    /// The body of the refusal: Anthropic's shape for its own routes, else OpenAI's.
    pub fn body(&self, anthropic: bool) -> String {
        let (kind, message) = (&self.kind, &self.message);
        let value = if anthropic {
            bk_base::json!({"type": "error", "error": {"type": kind, "message": message}})
        } else {
            bk_base::json!({"error": {"message": message, "type": kind, "code": kind}})
        };
        bk_base::js::stringify(&value)
    }
}

impl fmt::Display for PlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PlanError {}

/// Why a request ended without an answer: a refusal, a failure of the system, or the client leaving.
#[derive(Debug)]
pub enum Failure {
    /// A refusal with its status and sentence.
    Plan(PlanError),
    /// Something broke; the sentence says what (the status is 500).
    Other(String),
    /// The client hung up, so the work behind the request ended.
    Cancelled,
}

impl From<PlanError> for Failure {
    fn from(error: PlanError) -> Self {
        Self::Plan(error)
    }
}

impl From<crate::GatewayError> for Failure {
    fn from(error: crate::GatewayError) -> Self {
        match error {
            crate::GatewayError::Cancelled => Self::Cancelled,
            other => Self::Other(other.to_string()),
        }
    }
}

impl Failure {
    /// The status, error type and sentence the engine is answered with.
    pub fn answer(&self) -> PlanError {
        match self {
            Self::Plan(error) => error.clone(),
            Self::Other(message) => PlanError::new(500, "api_error", format!("The request couldn't be sent: {message}")),
            Self::Cancelled => PlanError::new(499, "api_error", "The request was cancelled."),
        }
    }
}
