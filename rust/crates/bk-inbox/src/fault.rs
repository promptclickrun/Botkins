//! Why an operation of the Inbox didn't happen, as the transport tells it.

use std::fmt;

use bk_base::Error;

/// A refusal or a failure. The class matters: the API says `FORBIDDEN` for an agent's refusal that
/// isn't a bad request, an Inbox error by its own code, and `INTERNAL` for what it can't explain.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Fault {
    /// `InboxError`: a code of the Inbox contract and a sentence.
    Inbox { code: &'static str, message: String },
    /// `ExternalAgentError`: a code of the principals' store and a sentence.
    Agent { code: String, message: String },
    /// The database is busy or locked: try again.
    Busy,
    /// Anything else. The sentence is for the log, never for the caller.
    Internal(String),
}

pub type Done<T> = Result<T, Fault>;

impl Fault {
    pub fn inbox(code: &'static str, message: impl Into<String>) -> Self {
        Self::Inbox { code, message: message.into() }
    }

    /// An `ExternalAgentError` with the default code.
    pub fn bad(message: impl Into<String>) -> Self {
        Self::agent("BAD_REQUEST", message)
    }

    pub fn agent(code: &str, message: impl Into<String>) -> Self {
        Self::Agent { code: code.to_owned(), message: message.into() }
    }

    /// The code an Inbox error has, when it is one.
    pub fn inbox_code(&self) -> Option<&str> {
        match self {
            Self::Inbox { code, .. } => Some(code),
            _ => None,
        }
    }

    /// The code of an Inbox or principals error.
    pub fn code(&self) -> Option<&str> {
        match self {
            Self::Inbox { code, .. } => Some(code),
            Self::Agent { code, .. } => Some(code),
            _ => None,
        }
    }

    pub fn is_inbox(&self, codes: &[&str]) -> bool {
        self.inbox_code().is_some_and(|code| codes.contains(&code))
    }

    /// The sentence of the error.
    pub fn message(&self) -> &str {
        match self {
            Self::Inbox { message, .. } | Self::Agent { message, .. } | Self::Internal(message) => message,
            Self::Busy => "database is locked",
        }
    }

    /// For a caller that only knows plain errors: the sentence, or the general one for a system error.
    pub fn into_error(self) -> Error {
        match self {
            Self::Internal(message) => Error::system(message),
            Self::Busy => Error::system("database is locked"),
            Self::Inbox { code, message } => Error::coded(code, message),
            Self::Agent { code, message } => Error::coded(code, message),
        }
    }
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for Fault {}

impl From<rusqlite::Error> for Fault {
    fn from(error: rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => Self::Busy,
            _ => Self::Internal(error.to_string()),
        }
    }
}

impl From<serde_json::Error> for Fault {
    fn from(error: serde_json::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<std::io::Error> for Fault {
    fn from(error: std::io::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<Fault> for Error {
    fn from(fault: Fault) -> Self {
        fault.into_error()
    }
}
