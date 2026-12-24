//! What goes wrong on the link, as the client tells it (`LinkError` of `client.ts`).

use std::fmt;

/// Why a link call or pairing did not work. The code is for programs, the message for a person.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    /// The computer can't be reached.
    Offline,
    /// The computer no longer knows this device.
    Revoked,
    /// The computer answered with an error of its own.
    Remote,
    /// The two sides speak different versions, or one said something unreadable.
    Protocol,
    /// The pairing code is wrong.
    Code,
    /// The pairing code expired, or too many were tried.
    Closed,
    /// No address of the computer answered.
    NotFound,
    JoinClosed,
    JoinWait,
    JoinOwner,
}

impl ErrorCode {
    /// The name the JavaScript client gives it.
    pub fn name(self) -> &'static str {
        match self {
            Self::Offline => "offline",
            Self::Revoked => "revoked",
            Self::Remote => "remote",
            Self::Protocol => "protocol",
            Self::Code => "code",
            Self::Closed => "closed",
            Self::NotFound => "not-found",
            Self::JoinClosed => "join_closed",
            Self::JoinWait => "join_wait",
            Self::JoinOwner => "join_owner",
        }
    }
}

/// An error with a code (`LinkError`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkError {
    pub code: ErrorCode,
    pub message: String,
}

impl LinkError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl fmt::Display for LinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for LinkError {}

/// What can fail inside a request. A [`LinkError`] reaches the caller as it is; the others are the
/// transport's, and the caller decides, from what was sent, whether the request may be sent again.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    /// An error to hand on as it is.
    Link(LinkError),
    /// The request ran out of time, was cancelled, or the transport broke.
    Transport(String),
    /// The computer did not know the session (401).
    SessionExpired,
    /// A peer channel failed. `before_send` says nothing had gone out yet.
    Peer { before_send: bool },
    /// Something to do again from fresh state: a part of a follow was lost.
    Retry,
    /// The request was given up on by its owner.
    Cancelled,
    /// A direct follow could not be streamed: poll on this path instead.
    StreamUnavailable,
}

impl Failure {
    pub fn transport(message: impl Into<String>) -> Self {
        Self::Transport(message.into())
    }

    /// This failure is the computer saying the device was removed.
    pub fn is_revoked(&self) -> bool {
        matches!(self, Self::Link(error) if error.code == ErrorCode::Revoked)
    }
}

impl From<LinkError> for Failure {
    fn from(error: LinkError) -> Self {
        Self::Link(error)
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Link(error) => error.fmt(f),
            Self::Transport(message) => f.write_str(message),
            Self::SessionExpired => f.write_str("The session expired"),
            Self::Peer { .. } => f.write_str("Peer fallback"),
            Self::Retry => f.write_str("Retry"),
            Self::Cancelled => f.write_str("The request was cancelled"),
            Self::StreamUnavailable => f.write_str("The computer can't stream to this phone"),
        }
    }
}

impl std::error::Error for Failure {}
