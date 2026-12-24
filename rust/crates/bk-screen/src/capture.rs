//! Where the screen's pictures and video come from: the one thing that differs between an X11 display, macOS's own tools and the
//! desktop's window. `desktop/desktop/screenshare.mjs` is the JavaScript adapter these methods are named after.

use std::sync::Arc;

use bk_base::{Result, Value, json};
use bk_core::BoxFuture;
use bk_linkextras::VideoMedia;
use tokio_util::sync::CancellationToken;

use crate::failure;

/// One display, as a phone is told of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Display {
    pub id: String,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

impl Display {
    /// `{ id, label, width, height, primary }`.
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "label": self.label, "width": self.width, "height": self.height, "primary": self.primary })
    }
}

/// A picture to take.
#[derive(Clone, Debug, PartialEq)]
pub struct FrameRequest {
    pub display: String,
    pub max_width: u32,
    pub quality: u32,
}

/// A picture: a JPEG and its size.
#[derive(Clone, Debug)]
pub struct Shot {
    pub jpeg: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// What the system says of the two permissions. A field that isn't there is not known.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Permissions {
    pub screen_recording: Option<bool>,
    pub accessibility: Option<bool>,
}

/// What the system has really allowed (for the page of Settings › Phone). `system` is false where nothing is asked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Granted {
    pub system: bool,
    pub screen_recording: bool,
    pub accessibility: bool,
}

impl Granted {
    /// A system that asks for nothing.
    pub const OPEN: Granted = Granted { system: false, screen_recording: true, accessibility: true };

    /// `{ system, screenRecording, accessibility }`.
    pub fn to_json(&self) -> Value {
        json!({ "system": self.system, "screenRecording": self.screen_recording, "accessibility": self.accessibility })
    }
}

/// Where the pointer is, as fractions of a display.
#[derive(Clone, Debug, PartialEq)]
pub struct PointerAt {
    pub display: String,
    pub x: f64,
    pub y: f64,
}

/// The rectangle input is aimed at, in the pixels of the system's own input (X11 asks for it).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
}

/// A recording to start.
#[derive(Clone)]
pub struct Recording {
    pub display: String,
    pub max_width: u32,
    pub fps: u32,
    /// The formats the viewer can play, best first. The recorder takes one of them.
    pub formats: Vec<String>,
    /// Cancelled when the viewer goes: the recorder must stop.
    pub stop: CancellationToken,
}

/// Which permission a page asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
    ScreenRecording,
    Accessibility,
}

impl Permission {
    /// The name the page and the shell use.
    pub fn name(self) -> &'static str {
        match self {
            Self::ScreenRecording => "screenRecording",
            Self::Accessibility => "accessibility",
        }
    }

    /// The permission a page names, or a refusal.
    pub fn parse(name: &str) -> Result<Self> {
        match name {
            "screenRecording" => Ok(Self::ScreenRecording),
            "accessibility" => Ok(Self::Accessibility),
            _ => Err(failure("Unknown permission")),
        }
    }
}

/// The screen's source of pictures. Every method but `sources` and `frame` has a default that says "not here".
pub trait Capture: Send + Sync {
    /// The displays. The main one is first in the list or marked `primary`.
    fn sources(&self) -> BoxFuture<Result<Vec<Display>>>;

    /// One JPEG of a display, at most `max_width` wide, at `quality` (1 to 100).
    fn frame(&self, request: FrameRequest) -> BoxFuture<Result<Shot>>;

    /// Why nothing can be asked of it, for a source that takes no pictures at all: said whatever is asked for.
    fn refusal(&self) -> Option<bk_base::Error> {
        None
    }

    /// Whether [`record`](Capture::record) is possible here.
    fn can_record(&self) -> bool {
        false
    }

    /// Starts a continuous encoder for a display. It stops when `stop` is cancelled or the media is closed.
    fn record(&self, _request: Recording) -> BoxFuture<Result<Arc<dyn VideoMedia>>> {
        Box::pin(async { Err(failure("No compatible desktop video format is available.")) })
    }

    /// What the system says of the permissions, or nothing when it can't say.
    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        Box::pin(async { None })
    }

    /// Whether the adapter has a say about permissions at all (so that its silence counts as consent).
    fn knows_permissions(&self) -> bool {
        false
    }

    /// Where the pointer is now.
    fn pointer(&self) -> BoxFuture<Option<PointerAt>> {
        Box::pin(async { None })
    }

    /// Whether this source can say where the pointer is.
    fn has_pointer(&self) -> bool {
        false
    }

    /// The rectangle input for a display is aimed at, where the system needs one (X11).
    fn input_bounds(&self, _display: &str) -> Result<Option<Bounds>> {
        Ok(None)
    }

    /// Whether the Super key may be sent from the phone.
    fn super_key(&self) -> bool {
        false
    }

    /// What the system has allowed so far.
    fn granted(&self) -> BoxFuture<Granted> {
        Box::pin(async { Granted::OPEN })
    }

    /// Asks the system for a permission and opens the page where it is switched on.
    fn request(&self, _permission: Permission) -> BoxFuture<Result<Granted>> {
        Box::pin(async { Ok(Granted::OPEN) })
    }
}

/// Said when macOS has not allowed this app to record the screen.
pub const NEED_RECORDING: &str = "Allow screen recording for this app in System Settings › Privacy & Security.";
/// Said when there is no source of pictures at all.
pub const NO_VIEWING: &str = "Viewing the screen isn't available in this app yet.";

/// What a host with no window and no display shows: nothing, and it says so (`host/headless.mjs`).
pub struct NoScreen;

const NOT_ON_HOST: &str = "Viewing the screen is not available on this host.";
const NOTHING: Granted = Granted { system: false, screen_recording: false, accessibility: false };

impl Capture for NoScreen {
    fn refusal(&self) -> Option<bk_base::Error> {
        Some(failure(NOT_ON_HOST))
    }

    fn sources(&self) -> BoxFuture<Result<Vec<Display>>> {
        Box::pin(async { Err(failure(NOT_ON_HOST)) })
    }

    fn frame(&self, _request: FrameRequest) -> BoxFuture<Result<Shot>> {
        Box::pin(async { Err(failure(NOT_ON_HOST)) })
    }

    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        Box::pin(async { Some(Permissions { screen_recording: Some(false), accessibility: Some(false) }) })
    }

    fn knows_permissions(&self) -> bool {
        true
    }

    fn granted(&self) -> BoxFuture<Granted> {
        Box::pin(async { NOTHING })
    }

    fn request(&self, _permission: Permission) -> BoxFuture<Result<Granted>> {
        Box::pin(async { Err(failure(NOT_ON_HOST)) })
    }
}
