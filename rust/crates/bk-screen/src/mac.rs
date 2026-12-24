//! macOS without a window of the app's own: the system's tools, one display (`macAdapter` of `link/screen.mjs`).
//!
//! `/usr/sbin/screencapture` takes the picture and `/usr/bin/sips` sizes it, so no ScreenCaptureKit binding is needed: the system asks
//! the person for Screen Recording the first time `screencapture` runs, as it does for the program that started it (this host, or the
//! terminal that started the host), and a refusal comes back as the same sentence the window gives. There is no continuous recorder here.

use std::{path::PathBuf, time::Duration};

use bk_base::{Json, Result};
use bk_core::BoxFuture;
use bk_credentials::tools::{self, ToolKind, ToolOptions};

use crate::{
    capture::{Capture, Display, FrameRequest, NEED_RECORDING, Permissions, Shot},
    failure,
    input::mac_script,
    jpeg_size,
};

/// The programs this source starts. A test points them at its own.
#[derive(Clone, Debug)]
pub struct MacTools {
    pub screencapture: PathBuf,
    pub sips: PathBuf,
    pub osascript: PathBuf,
}

impl Default for MacTools {
    fn default() -> Self {
        Self { screencapture: "/usr/sbin/screencapture".into(), sips: "/usr/bin/sips".into(), osascript: "/usr/bin/osascript".into() }
    }
}

/// The macOS fallback source.
pub struct MacScreen {
    dirs: Vec<PathBuf>,
    tools: MacTools,
}

impl MacScreen {
    pub fn new(dirs: Vec<PathBuf>, tools: MacTools) -> Self {
        Self { dirs, tools }
    }

    async fn info(&self) -> bk_base::Value {
        mac_script(&bk_base::json!({ "action": "info" }), &self.dirs, &self.tools.osascript).await.unwrap_or_else(|_| bk_base::json!({}))
    }
}

impl Capture for MacScreen {
    fn sources(&self) -> BoxFuture<Result<Vec<Display>>> {
        let (dirs, tools) = (self.dirs.clone(), self.tools.clone());
        Box::pin(async move {
            let info = MacScreen { dirs, tools }.info().await;
            let size = |key: &str| info.number(key).filter(|n| *n >= 0.0).map_or(0, |n| n as u32);
            Ok(vec![Display { id: "1".into(), label: "Main display".into(), width: size("width"), height: size("height"), primary: true }])
        })
    }

    fn frame(&self, request: FrameRequest) -> BoxFuture<Result<Shot>> {
        let (dirs, tools) = (self.dirs.clone(), self.tools.clone());
        Box::pin(async move {
            let id = request.display.as_str();
            if !(id.len() == 1 && matches!(id.as_bytes()[0], b'1'..=b'9')) {
                return Err(failure("That display isn't available."));
            }
            let options = ToolOptions { env: tools::tool_env(&dirs, &[]), timeout: Duration::from_secs(15), ..ToolOptions::default() };
            let folder = tempfile::Builder::new().prefix("botkins-screen-").tempdir().map_err(|_| failure(NEED_RECORDING))?;
            let file = folder.path().join("screen.jpg");
            let file_arg = file.to_string_lossy().into_owned();
            let taken = tools::run_tool(
                "Screen capture",
                Some(&tools.screencapture),
                &["-x", "-t", "jpg", "-D", id].map(str::to_owned).into_iter().chain([file_arg.clone()]).collect::<Vec<_>>(),
                &options,
            )
            .await;
            if let Err(error) = taken {
                // "Busy" and "too slow" are not about permission, and are said as they are.
                return Err(if matches!(error.kind(), Some(ToolKind::Busy | ToolKind::Timeout)) { error.into() } else { failure(NEED_RECORDING) });
            }
            let sips = ["-Z".to_owned(), request.max_width.to_string(), "-s".to_owned(), "formatOptions".to_owned(), request.quality.to_string(), file_arg];
            tools::run_tool("Screen capture", Some(&tools.sips), &sips, &options).await?;
            let jpeg = std::fs::read(&file).map_err(|_| failure(NEED_RECORDING))?;
            let Some((width, height)) = jpeg_size(&jpeg) else { return Err(failure(NEED_RECORDING)) };
            Ok(Shot { jpeg, width, height })
        })
    }

    fn knows_permissions(&self) -> bool {
        true
    }

    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        let (dirs, tools) = (self.dirs.clone(), self.tools.clone());
        Box::pin(async move {
            let info = MacScreen { dirs, tools }.info().await;
            // Screen recording can't be asked for ahead of time here: a capture says so when it is refused.
            Some(Permissions { screen_recording: Some(true), accessibility: Some(info.flag("accessibility") == Some(true)) })
        })
    }
}
