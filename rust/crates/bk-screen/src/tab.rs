//! The bot's browser as a source within the screen (`desktop/desktop/link/screen-tab.mjs`). The screen only asks it three things: whether
//! the display is paused, to drop a viewer, and to answer `link.screen.tab`. A missing browser must never fall through to a picture of the
//! screen, video, the last computer-use picture or an input injector of the operating system. `bk-browser` has the real one.

use bk_base::{Result, Value};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

/// The browser source within the screen.
pub trait TabSource: Send + Sync {
    /// Refuses while screen sharing is paused for private browser entry.
    fn check_display(&self) -> Result<()>;

    /// Ends the viewer of the browser: a device's, or whoever's it is.
    fn drop_viewer(&self, device_id: Option<&str>);

    /// Answers one `link.screen.tab` call: `action` is `show`, `stop`, `take`, `back`, `input` or `frame`. `gone` is cancelled when the
    /// connection ends.
    fn call(&self, session_id: &str, device_id: &str, action: &str, options: &Value, gone: Option<&CancellationToken>) -> BoxFuture<Result<Value>>;
}
