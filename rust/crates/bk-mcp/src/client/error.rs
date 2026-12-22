//! What goes wrong on a connection to an MCP server, as the callers need to tell it apart.
//!
//! The JavaScript client gives errors with a `code`, a `status` or a cause; `mcp-apps.mjs` reads those
//! to decide whether a call may be sent again (`dropOf`, `rejectedBeforeTask`, `authFailure`). Here
//! they are one kind and the fields that mattered.

use std::fmt;

use bk_base::{Json, Value};

/// What kind of failure it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The request ran past its time (`REQUEST_TIMEOUT`).
    Timeout,
    /// The connection ended before the answer (`CONNECTION_CLOSED`).
    Closed,
    /// There was no connection to write to (`NOT_CONNECTED`).
    NotConnected,
    /// Writing to the connection failed (`SEND_FAILED`).
    SendFailed,
    /// The address refused the connection (`ECONNREFUSED`).
    Refused,
    /// The connection broke or couldn't be made (`fetch failed`, `ECONNRESET`).
    Reset,
    /// The server answered with an HTTP status that isn't a success.
    Http,
    /// The server answered the request with a JSON-RPC error.
    Rpc,
    /// The request was ended by its caller.
    Aborted,
    /// Anything else: an answer that makes no sense, a refusal of Botkins' own.
    Other,
}

/// How a connection dropped under a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Drop {
    /// The server proved it never ran it.
    Unsent,
    /// The connection was refused, so nothing was delivered.
    Refused,
    /// It may have gone out.
    Uncertain,
}

/// A failure of a request or a connection.
#[derive(Clone, Debug)]
pub struct ClientError {
    pub kind: Kind,
    pub message: String,
    /// The JSON-RPC code of an error the server answered.
    pub rpc_code: Option<i64>,
    /// The HTTP status.
    pub status: Option<u16>,
    /// Set once the connection was let go of because of it.
    pub drop: Option<Drop>,
    /// Set once the failure was written to the server's state.
    pub logged: bool,
}

pub type ClientResult<T> = Result<T, ClientError>;

impl ClientError {
    pub fn new(kind: Kind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), rpc_code: None, status: None, drop: None, logged: false }
    }

    pub fn other(message: impl Into<String>) -> Self {
        Self::new(Kind::Other, message)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new(Kind::Timeout, message)
    }

    pub fn closed() -> Self {
        Self::new(Kind::Closed, "Connection closed")
    }

    pub fn not_connected() -> Self {
        Self::new(Kind::NotConnected, "Not connected")
    }

    pub fn http(status: u16, message: impl Into<String>) -> Self {
        Self { status: Some(status), ..Self::new(Kind::Http, message) }
    }

    /// The error object a server answered: `{ code, message, data? }`.
    pub fn rpc(error: &Value) -> Self {
        let code = error.whole("code").unwrap_or(-32603);
        // As the server said it: the JavaScript client library adds nothing.
        Self { rpc_code: Some(code), ..Self::new(Kind::Rpc, error.text("message").unwrap_or_default()) }
    }

    /// How a drop under a request is told, when it is one. `session` says whether the server had issued a
    /// session id when the request went out.
    pub fn dropped(&self, session: bool) -> Option<Drop> {
        match self.kind {
            Kind::Http if self.status == Some(404) => Some(if session { Drop::Unsent } else { Drop::Uncertain }),
            Kind::NotConnected => Some(Drop::Unsent),
            Kind::Refused => Some(Drop::Refused),
            Kind::Closed | Kind::SendFailed | Kind::Reset => Some(Drop::Uncertain),
            _ => None,
        }
    }

    /// A sign-in that was refused (HTTP 401, or an answer that says so).
    pub fn is_auth(&self) -> bool {
        self.status == Some(401) || self.rpc_code == Some(401) || {
            let text = self.message.to_lowercase();
            text.contains("unauthorized") || text.contains("unauthorised") || has_word_401(&text)
        }
    }
}

fn has_word_401(text: &str) -> bool {
    text.match_indices("401").any(|(at, found)| {
        let before = text[..at].chars().next_back().is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
        let after = text[at + found.len()..].chars().next().is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
        before && after
    })
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ClientError {}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn a_401_is_found_as_a_word_only() {
        assert!(ClientError::other("Server said 401 here").is_auth());
        assert!(ClientError::other("Unauthorised").is_auth());
        assert!(!ClientError::other("port 14010").is_auth());
        assert!(ClientError::http(401, "no").is_auth());
    }

    #[test]
    fn a_drop_is_told_by_what_happened() {
        assert_eq!(ClientError::http(404, "x").dropped(true), Some(Drop::Unsent));
        assert_eq!(ClientError::http(404, "x").dropped(false), Some(Drop::Uncertain));
        assert_eq!(ClientError::closed().dropped(false), Some(Drop::Uncertain));
        assert_eq!(ClientError::rpc(&json!({"code": -32602, "message": "Unknown tool: x"})).dropped(false), None);
        assert_eq!(ClientError::rpc(&json!({"code": -32602, "message": "Unknown tool: x"})).message, "Unknown tool: x");
    }
}
