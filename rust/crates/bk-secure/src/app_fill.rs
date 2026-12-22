//! Filling a native app's field by its name (`desktop/desktop/secure-app-fill.mjs`): experimental,
//! off unless the person opts in, and never through the clipboard. No driver ships in this build, so
//! it says so after the checks.

use bk_base::{Json, Result, Value, js, refuse};
use bk_core::BoxFuture;

use crate::perform::Values;

/// Whether the person turned it on (`BOTKINS_ENABLE_APP_FILL=1` or the `appFillEnabled` setting).
pub fn is_app_fill_enabled(env: &dyn Fn(&str) -> Option<String>, settings: &Value) -> bool {
    env("BOTKINS_ENABLE_APP_FILL").as_deref() == Some("1") || settings.yes("appFillEnabled")
}

/// What the operating system allows: `{ granted, platform, reason? }`.
pub fn check_permission(platform: &str, mac_accessibility: Option<bool>) -> Value {
    let said = |granted: bool, reason: Option<&str>| {
        let mut out = bk_base::json!({"granted": granted, "platform": platform});
        if let Some(reason) = reason {
            out["reason"] = reason.into();
        }
        out
    };
    match platform {
        "darwin" => match mac_accessibility {
            Some(true) => said(true, None),
            Some(false) => said(false, Some("Grant Botkins Accessibility access in System Settings › Privacy & Security › Accessibility.")),
            None => said(false, Some("macOS Accessibility permission check requires the Electron desktop app with Accessibility enabled.")),
        },
        "linux" => {
            let has_tool = std::process::Command::new("which")
                .arg("xdotool")
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success());
            let has_display = std::env::var_os("DISPLAY").is_some_and(|display| !display.is_empty())
                || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty());
            match (has_tool, has_display) {
                (true, true) => said(true, None),
                (true, false) => said(false, Some("No graphical session (DISPLAY / WAYLAND_DISPLAY) is available.")),
                (false, _) => said(false, Some("Install xdotool or enable AT-SPI to allow Linux native app fill.")),
            }
        }
        other => said(false, Some(&format!("Native app fill is not supported on {other}."))),
    }
}

/// A driver that fills a native app. This build has none.
pub trait AppFillDriver: Send + Sync {
    fn fill(&self, app: &str, values: &Values, platform: &str) -> BoxFuture<Result<Value>>;
}

/// What the operating system lets Botkins do, as the host knows it.
pub trait AppFillPermission: Send + Sync {
    /// Whether the macOS Accessibility permission is granted, when the host can tell.
    fn mac_accessibility(&self) -> BoxFuture<Option<bool>> {
        Box::pin(async { None })
    }
}

/// Fills `app` with the values after the opt-in and the permission have been checked.
pub async fn run_app_fill(
    app: &Value,
    values: &Values,
    env: &(dyn Fn(&str) -> Option<String> + Send + Sync),
    settings: &Value,
    platform: &str,
    permission: Option<&dyn AppFillPermission>,
    driver: Option<&dyn AppFillDriver>,
) -> Result<Value> {
    if !is_app_fill_enabled(env, settings) {
        refuse!(
            "Native app credential fill (app_fill) is experimental and disabled by default. Set BOTKINS_ENABLE_APP_FILL=1 (or enable it in Settings) to opt in."
        );
    }
    let clean = if app.is_null() { String::new() } else { js::trim(&js::string(app)).to_owned() };
    if clean.is_empty() {
        refuse!("Provide the target application name or bundle ID.");
    }
    let accessibility = match permission {
        Some(permission) => permission.mac_accessibility().await,
        None => None,
    };
    let granted = check_permission(platform, accessibility);
    if !granted.yes("granted") {
        match granted.filled("reason") {
            Some(reason) => refuse!("{reason}"),
            None => refuse!("OS accessibility permission is required for native app fill."),
        }
    }
    match driver {
        Some(driver) => driver.fill(&clean, values, platform).await,
        None => {
            refuse!("Native app fill driver for {platform} is scaffolded behind the experimental flag; no OS accessibility driver is attached in this build.")
        }
    }
}
