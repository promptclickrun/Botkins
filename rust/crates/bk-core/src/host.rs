//! What the workspace asks of the program around it.
//!
//! The workspace needs a few things only a desktop has: a window to show a chat in, a file dialog,
//! the clipboard, a picture of the screen. It asks them of a [`Host`]. The desktop app gives them
//! all. A host without a window gives what it can, and refuses the rest with one sentence that
//! reaches the phone or the terminal as it is.

use std::path::PathBuf;

use bk_base::{Error, Result, Value, json};

use crate::registry::BoxFuture;

/// "Choosing a file" → "Choosing a file is not available on this host."
pub fn unavailable(what: &str) -> Error {
    Error::coded("HOST_UNAVAILABLE", format!("{what} is not available on this host."))
}

fn refused<T: Send + 'static>(what: &'static str) -> BoxFuture<Result<T>> {
    Box::pin(async move { Err(unavailable(what)) })
}

pub trait Host: Send + Sync {
    /// "desktop" or "terminal".
    fn kind(&self) -> &'static str {
        "terminal"
    }
    /// True for an installed copy, which looks for updates by itself.
    fn packaged(&self) -> bool {
        false
    }
    /// True when there is no window of the app's own to look at.
    fn headless(&self) -> bool {
        true
    }
    /// What "About" shows.
    fn info(&self) -> Value {
        json!({})
    }
    /// Whether there is a display to show a phone, on a host without a window.
    fn display(&self) -> Value {
        json!({"available": false, "note": "This host has no display."})
    }

    // ── the window ──────────────────────────────────────────────────────────────────────────────

    fn window_focused(&self) -> bool {
        false
    }
    /// The chat the window shows.
    fn window_viewing(&self) -> Option<String> {
        None
    }
    /// Tells the window something. True when there was one.
    fn window_send(&self, _channel: &str, _value: Value) -> bool {
        false
    }
    fn open_chat(&self, _chat: &str, _request: Option<&str>) {}
    fn open_settings(&self, _tab: Option<&str>) {}
    /// The system's own dictation, into the field that has the focus.
    fn start_dictation(&self) {}
    /// Whether the window may talk peer to peer, which it does only for a live voice.
    fn peer_to_peer(&self, _on: bool) {}
    /// How large the window's own cache is.
    fn cache_size(&self) -> BoxFuture<u64> {
        Box::pin(async { 0 })
    }
    fn clear_cache(&self) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// Types saved values into the page a chat shows.
    fn fill_secure_page(&self, _plan: Value, _values: Value) -> BoxFuture<Result<Value>> {
        refused("Typing a saved credential into a page")
    }

    // ── the desktop ─────────────────────────────────────────────────────────────────────────────

    fn open_external(&self, _url: &str) -> BoxFuture<Result<()>> {
        refused("Opening a web page in a browser")
    }
    fn open_path(&self, _path: &str) -> BoxFuture<Result<()>> {
        refused("Opening a file or folder")
    }
    fn show_in_folder(&self, _path: &str) -> Result<()> {
        Err(unavailable("Showing a file in its folder"))
    }
    fn write_clipboard(&self, _text: &str) -> Result<()> {
        Err(unavailable("The clipboard"))
    }
    /// The files that were copied in a file manager.
    fn copied_files(&self) -> BoxFuture<Vec<PathBuf>> {
        Box::pin(async { Vec::new() })
    }
    /// The path the person chose, or nothing when they cancelled.
    fn choose_save(&self, _options: Value) -> BoxFuture<Result<Option<PathBuf>>> {
        refused("Choosing where to save a file")
    }
    fn choose_open(&self, _options: Value) -> BoxFuture<Result<Option<Vec<PathBuf>>>> {
        refused("Choosing a file or folder")
    }
    /// The index of the button that was pressed.
    fn ask(&self, _options: Value) -> BoxFuture<Result<usize>> {
        refused("Asking a question on the computer's screen")
    }
    fn show_error(&self, title: &str, text: &str) {
        tracing::error!("{title}: {text}");
    }
    fn documents(&self) -> PathBuf {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join("Documents")
    }
    /// Shows a notification on the computer. False when it has none.
    fn notify(&self, _notification: Value) -> bool {
        false
    }
    fn can_notify(&self) -> bool {
        false
    }
    fn set_theme(&self, _theme: &str) {}
    /// What starts with the computer, and the icon in the menu bar.
    fn apply_background(&self, _setting: &Value) -> Result<()> {
        Ok(())
    }
    /// Whether the computer runs on its battery, when that is known.
    fn on_battery(&self) -> Option<bool> {
        None
    }

    // ── pictures and documents ──────────────────────────────────────────────────────────────────

    /// A small JPEG of a picture, a video or a PDF: `{ data, mime }`, or null.
    fn thumbnail(&self, _path: &str, _size: u32) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }
    fn pdf(&self, _html: String) -> BoxFuture<Result<Vec<u8>>> {
        refused("Exporting a PDF")
    }
    /// A PNG of a whole page at this width.
    fn page_picture(&self, _html: String, _width: u32) -> BoxFuture<Result<Vec<u8>>> {
        refused("Drawing a page")
    }

    // ── the screen ──────────────────────────────────────────────────────────────────────────────

    fn screen_displays(&self) -> BoxFuture<Result<Value>> {
        refused("Viewing the screen")
    }
    fn screen_capture(&self, _options: Value) -> BoxFuture<Result<Value>> {
        refused("Viewing the screen")
    }
    fn screen_permissions(&self) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(json!({"screenRecording": false, "accessibility": false})) })
    }
}

/// The X display a host with no window was given, on Linux (`host/headless.mjs`).
pub fn x_display() -> Option<String> {
    (crate::platform() == "linux").then(|| std::env::var("DISPLAY").ok()).flatten().filter(|name| names_x_display(name))
}

/// `/^[\w.-]*:\d+(\.\d+)?$/`.
fn names_x_display(name: &str) -> bool {
    let Some((host, number)) = name.split_once(':') else { return false };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let (display, screen) = number.split_once('.').map_or((number, None), |(display, screen)| (display, Some(screen)));
    host.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte)) && digits(display) && screen.is_none_or(digits)
}

/// A host with no window. Its screen is an X display, where it was given one.
#[derive(Debug, Default)]
pub struct Headless {
    pub version: String,
}

impl Host for Headless {
    fn info(&self) -> Value {
        json!({"version": self.version, "electron": "", "chrome": "", "platform": crate::platform(), "host": "terminal"})
    }
    fn display(&self) -> Value {
        match x_display() {
            Some(_) => json!({"available": true, "kind": "x11"}),
            None => json!({"available": false, "note": "This host has no display."}),
        }
    }
}
