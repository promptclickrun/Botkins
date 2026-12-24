//! Why a picture wasn't made, as the item in the chat says it (`images/common.mjs`, `src/shared/imageGen.ts`).

use std::fmt;

/// The kinds of failure, in the order the apps list them.
pub const FAILURE_KINDS: [&str; 7] = ["refused", "setup", "provider", "timeout", "stopped", "interrupted", "invalid"];

/// What went wrong, in the few words the apps have a title for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The provider turned the prompt or the picture down for its content.
    Refused,
    /// Something is missing on this computer: a key, an address, a sign-in.
    Setup,
    /// The provider failed.
    Provider,
    /// A request took too long.
    Timeout,
    /// The person stopped it.
    Stopped,
    /// The host stopped while it was under way.
    Interrupted,
    /// What came back isn't a picture.
    Invalid,
}

impl Kind {
    /// The name the apps know.
    pub fn name(self) -> &'static str {
        FAILURE_KINDS[self as usize]
    }

    /// The fixed words of this kind.
    pub fn words(self) -> &'static str {
        match self {
            Kind::Refused => "The provider refused this image for its content. Try a different prompt.",
            Kind::Setup => "Image making isn't set up on this computer.",
            Kind::Provider => "The image provider failed.",
            Kind::Timeout => "The image provider took too long.",
            Kind::Stopped => "Stopped.",
            Kind::Interrupted => "The image wasn't finished.",
            Kind::Invalid => "The image provider sent something that isn't a picture.",
        }
    }

    /// The kind with this name, when there is one.
    pub fn named(name: &str) -> Option<Self> {
        let all = [Kind::Refused, Kind::Setup, Kind::Provider, Kind::Timeout, Kind::Stopped, Kind::Interrupted, Kind::Invalid];
        FAILURE_KINDS.iter().position(|kind| *kind == name).map(|at| all[at])
    }
}

/// Why a generation failed. The message is fixed plain words (the bot reads them); the detail is
/// the provider's own short message, already cleaned of anything secret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageError {
    pub kind: Kind,
    pub message: String,
    pub detail: Option<String>,
}

impl ImageError {
    /// A failure with its kind's own words.
    pub fn new(kind: Kind) -> Self {
        Self { kind, message: kind.words().to_owned(), detail: None }
    }

    /// A failure with words of its own.
    pub fn say(kind: Kind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into(), detail: None }
    }

    /// A failure with words and the provider's message. An empty detail is none.
    pub fn with(kind: Kind, message: impl Into<String>, detail: impl Into<String>) -> Self {
        let detail = detail.into();
        Self { kind, message: message.into(), detail: (!detail.is_empty()).then_some(detail) }
    }

    /// The words the bot reads: the message, and what the provider said.
    pub fn told(&self) -> String {
        match &self.detail {
            Some(detail) => format!("{} The provider said: {detail}", self.message),
            None => self.message.clone(),
        }
    }
}

impl fmt::Display for ImageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ImageError {}

impl From<ImageError> for bk_base::Error {
    fn from(error: ImageError) -> Self {
        bk_base::Error::new(error.told())
    }
}
