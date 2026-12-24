//! What a paired phone sees and does of this computer's screen. It follows `desktop/desktop/link/screen.mjs` and its neighbours
//! (`input.mjs`, `video.mjs`, `screen-tab.mjs`, `host/x11screen.mjs`, `host/screen-video.mjs`, `screenshare.mjs`).
//!
//! The pieces, from the bottom up: [`Capture`] is where pictures and video come from (an X11 display, macOS's own tools, or the desktop
//! shell over messages); [`Injector`] posts a phone's clicks and keys; [`Screen`] is the rules: the mode, who is looking, quality by
//! pressure, input in order, and everything stopped when the last viewer leaves; [`ScreenCalls`] is the `link.screen.*` calls on top.

mod activity;
mod assist;
mod calls;
mod capture;
mod frames;
mod info;
mod input;
mod jpeg;
mod mac;
mod screen;
mod shell;
mod tab;
mod video;
mod viewers;
mod x11;

pub use activity::BotFrame;
pub use assist::{AssistHost, AssistTarget, Choice, Inference, ScreenAssist};
pub use calls::{METHODS, ScreenCalls};
pub use capture::{Bounds, Capture, Display, FrameRequest, Granted, NEED_RECORDING, NO_VIEWING, NoScreen, Permission, Permissions, PointerAt, Recording, Shot};
pub use info::screen_status;
pub use input::{
    Cleaned, Event, Inject, InjectJob, Injector, InputTools, KEYS, MAC_SCRIPT, MAX_EVENTS, MAX_EXPANDED, MAX_TEXT, MODIFIERS, NEED_ACCESSIBILITY, Pointer,
    WIN_SCRIPT, WIN_TYPES, clean_events, injector_for, mac_script, xdotool_commands,
};
pub use jpeg::jpeg_size;
pub use mac::{MacScreen, MacTools};
pub use screen::{MODES, MOTION_QUALITY, MOTION_SETTLE_MS, Pressure, Screen, ScreenConfig, ScreenHost, VIEWER_MS};
pub use shell::{Features, ShellCapture, ShellLink};
pub use tab::TabSource;
pub use video::{Opening, ScreenVideo, VideoLimits, video_limits};
pub use x11::{NEED_CAPTURE_TOOL, X11Screen, capture_command, video_args};

/// A refusal the JavaScript throws as `Failure`: a sentence that is safe to show a person.
pub(crate) fn failure(sentence: &str) -> bk_base::Error {
    bk_base::Error::coded("failure", sentence)
}
