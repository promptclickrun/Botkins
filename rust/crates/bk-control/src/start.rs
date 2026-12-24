//! Starts the control socket of the desktop app (`control-start.mjs`, `startAppControl`).
//!
//! The terminal host starts its own socket with [`install`] and [`Control::listen`]. The app does it through
//! here, so that both have the same calls and the same refusals. The app's socket leaves out what only makes
//! sense for a service ([`Options::in_app`]). A socket that fails to start never stops the app: it is one line
//! to the person, and the command is then not reachable.

use std::{path::PathBuf, sync::Arc};

use bk_core::Workspace;

use crate::{
    control::{Control, Options, install, own_folder},
    paths::SOCKET_NAME,
    socket::{Listening, MAX_SOCKET_PATH},
    terminal::Terminal,
};

/// The app's socket, listening.
pub struct AppControl {
    pub control: Arc<Control>,
    listening: Listening,
}

impl AppControl {
    /// Where the socket is.
    pub fn socket(&self) -> &std::path::Path {
        self.listening.path()
    }

    /// Stops listening and removes the socket.
    pub async fn close(self) {
        self.control.stop();
        self.listening.close().await;
    }
}

/// The desktop app's control socket: `<root>/run/botkins.sock`. `say` is where one line for the person who runs the app goes.
/// The terminal's log is the same file as the terminal host's (`<root>/logs/botkins.log`), so a person sees what a bot changed
/// after the app quits and starts again.
pub async fn start_app_control(ws: &Arc<Workspace>, terminal: Arc<dyn Terminal>, root: &std::path::Path, say: &dyn Fn(&str)) -> Option<AppControl> {
    if cfg!(windows) {
        say("Control socket: not available on Windows, so a bot's shell has no `botkins` command here.");
        return None;
    }
    let socket: PathBuf = root.join("run").join(SOCKET_NAME);
    let shown = socket.to_string_lossy().into_owned();
    // A path that is too long for the system cannot be a socket. One clear line, and the app goes on with no command in a bot's shell.
    if shown.len() > MAX_SOCKET_PATH {
        say(&format!(
            "Control socket: not started. The path {shown} is longer than {MAX_SOCKET_PATH} bytes, which is too long for this system. A bot's shell has no `botkins` command until the app's data folder has a shorter path."
        ));
        return None;
    }
    // The folder of the socket is the app's own, whether or not it was there before.
    if let Err(error) = own_folder(&root.join("run")) {
        say(&format!("Control socket: not started ({error}). A bot's shell has no `botkins` command meanwhile."));
        return None;
    }
    let control = install(ws, Options::new(terminal.clone()).in_app());
    match control.listen(&socket).await {
        Ok(listening) => {
            terminal.log().info(&format!("Control socket: {shown}"));
            Some(AppControl { control, listening })
        }
        Err(error) => {
            control.stop();
            say(&format!("Control socket: not started ({}). A bot's shell has no `botkins` command meanwhile.", error.message()));
            None
        }
    }
}
