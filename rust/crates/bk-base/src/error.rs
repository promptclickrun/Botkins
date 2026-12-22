//! Errors said in plain words.

use std::fmt;

/// Why something didn't happen, in a sentence a person may read.
///
/// An error of the system (a file that isn't there, a refused connection) is not such a sentence:
/// it goes to the log, and [`shown`](Error::shown) says something general instead.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error {
    message: String,
    code: Option<String>,
    system: bool,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// What a person is told instead of a system error.
pub const SYSTEM_ERROR: &str = "That didn't work on your computer.";

impl Error {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: None, system: false }
    }

    /// With a code that programs read.
    pub fn coded(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { message: message.into(), code: Some(code.into()), system: false }
    }

    /// For the log only.
    pub fn system(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: None, system: true }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }

    pub fn is_system(&self) -> bool {
        self.system
    }

    /// What a person is told.
    pub fn shown(&self) -> &str {
        if self.system { SYSTEM_ERROR } else { &self.message }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::system(error.to_string())
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::system(error.to_string())
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self::new(message)
    }
}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

/// Ends the function with a refusal: `refuse!("Choose a bot.")`, with `format!` arguments if needed.
#[macro_export]
macro_rules! refuse {
    ($($words:tt)+) => {
        return ::core::result::Result::Err($crate::Error::new(::std::format!($($words)+)).into())
    };
}
