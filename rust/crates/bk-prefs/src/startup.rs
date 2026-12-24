//! Staying on, so a phone and the routines can count on this computer (desktop/startup.mjs).
//!
//! Two choices in Settings › General (`settings.background`): `keepRunning` (closing the window leaves
//! Botkins running, with its icon in the menu bar) and `runAtStartup` (Botkins starts by itself when
//! the person signs in, quietly, with no window). "Run at startup" is asked of the system in its own
//! way: a launch agent on macOS, an autostart entry on Linux, the sign-in apps on Windows. Each way
//! starts this app's program with `--hidden`.

use std::{
    fs,
    path::{Path, PathBuf},
};

use bk_base::{Error, Json, Result, Value, json, refuse};

use crate::util::plain;

/// On the command line of a start that should open no window.
pub const HIDDEN_FLAG: &str = "--hidden";

/// Whether the arguments of a start ask for no window.
pub fn started_hidden(args: &[String]) -> bool {
    args.iter().any(|arg| arg == HIDDEN_FLAG)
}

/// The launch agent's label.
pub const LABEL: &str = "app.botkins.desktop.startup";

/// The two choices made whole. `value` changes the ones it names; anything but true or false is refused.
/// `current` is what they are now; nothing is the usual choice (keep running, not at startup).
pub fn background_field(value: &Value, current: Option<&Value>) -> Result<Value> {
    let usual = json!({"keepRunning": true, "runAtStartup": false});
    let current = current.unwrap_or(&usual);
    let keep = !current.no("keepRunning");
    let startup = current.yes("runAtStartup");
    if value.is_null() {
        return Ok(json!({"keepRunning": keep, "runAtStartup": startup}));
    }
    if !plain(value) {
        refuse!("Choose on or off");
    }
    if let Some(map) = value.as_object()
        && map.keys().any(|key| key != "keepRunning" && key != "runAtStartup")
    {
        refuse!("Unknown background setting");
    }
    for key in ["keepRunning", "runAtStartup"] {
        if value.has(key) && !value.at(key).is_boolean() {
            refuse!("Choose on or off");
        }
    }
    let pick = |key: &str, base: bool| if value.at(key).is_null() { base } else { value.at(key).as_bool().unwrap_or(base) };
    Ok(json!({"keepRunning": pick("keepRunning", keep), "runAtStartup": pick("runAtStartup", startup)}))
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The macOS launch agent that starts `exe` quietly at sign-in.
pub fn launch_agent(exe: &str) -> String {
    [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
        "<plist version=\"1.0\">",
        "<dict>",
        "  <key>Label</key>",
        &format!("  <string>{LABEL}</string>"),
        "  <key>ProgramArguments</key>",
        "  <array>",
        &format!("    <string>{}</string>", xml(exe)),
        &format!("    <string>{HIDDEN_FLAG}</string>"),
        "  </array>",
        "  <key>RunAtLoad</key>",
        "  <true/>",
        "  <key>ProcessType</key>",
        "  <string>Interactive</string>",
        "  <key>LimitLoadToSessionType</key>",
        "  <string>Aqua</string>",
        "</dict>",
        "</plist>",
        "",
    ]
    .join("\n")
}

/// The Linux autostart entry. A path is quoted the way desktop entries want it.
pub fn autostart_entry(exe: &str, name: &str) -> String {
    let mut quoted = String::new();
    for c in exe.chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            quoted.push('\\');
        }
        quoted.push(c);
    }
    [
        "[Desktop Entry]",
        "Type=Application",
        &format!("Name={name}"),
        &format!("Exec=\"{quoted}\" {HIDDEN_FLAG}"),
        "Terminal=false",
        "X-GNOME-Autostart-enabled=true",
        "",
    ]
    .join("\n")
}

/// The system's own sign-in apps, where there is no file to write (Windows).
pub trait SystemLoginItems: Send + Sync {
    fn is_open_at_login(&self, path: &str, args: &[&str]) -> bool;
    fn set_open_at_login(&self, on: bool, path: &str, args: &[&str]);
}

/// What "Run at startup" is made of on this system.
#[derive(Default)]
pub struct LoginOptions {
    /// "darwin", "win32" or another system. Nothing is this computer's.
    pub platform: Option<String>,
    /// The program to start. Nothing is this program.
    pub exe: Option<String>,
    /// The person's home folder. Tests and trial runs pass a folder of their own.
    pub home: Option<PathBuf>,
    /// `XDG_CONFIG_HOME`, when it is set.
    pub xdg_config_home: Option<String>,
    /// The system's sign-in apps. Without it (a trial run) Windows' choice is only written to a file under `home`.
    pub system: Option<std::sync::Arc<dyn SystemLoginItems>>,
}

/// "Run at startup" on this system.
pub struct LoginItem {
    exe: String,
    file: Option<PathBuf>,
    body: String,
    system: Option<std::sync::Arc<dyn SystemLoginItems>>,
}

fn real_home() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

impl LoginItem {
    pub fn new(options: LoginOptions) -> Self {
        let platform = options.platform.unwrap_or_else(|| bk_core::platform().to_owned());
        let exe = options.exe.unwrap_or_else(|| std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_default());
        let real = real_home();
        let home = options.home.unwrap_or_else(|| real.clone());
        let file = match platform.as_str() {
            "darwin" => Some(home.join("Library").join("LaunchAgents").join(format!("{LABEL}.plist"))),
            "win32" => options.system.is_none().then(|| home.join("startup.json")),
            _ => {
                let base = options.xdg_config_home.as_deref().filter(|xdg| !xdg.is_empty() && home == real).map_or_else(|| home.join(".config"), PathBuf::from);
                Some(base.join("autostart").join("botkins.desktop"))
            }
        };
        let body = match platform.as_str() {
            "darwin" => launch_agent(&exe),
            "win32" => bk_base::js::stringify(&json!({"path": exe, "args": [HIDDEN_FLAG]})),
            _ => autostart_entry(&exe, "Botkins"),
        };
        Self { exe, file, body, system: options.system }
    }

    /// Where the entry is written, when it is a file.
    pub fn file(&self) -> Option<&Path> {
        self.file.as_deref()
    }

    fn written(&self) -> Option<String> {
        fs::read_to_string(self.file.as_ref()?).ok()
    }

    /// True when the system has the entry and it starts this very program.
    pub fn is_on(&self) -> bool {
        match (&self.file, &self.system) {
            (None, Some(system)) => system.is_open_at_login(&self.exe, &[HIDDEN_FLAG]),
            _ => self.written().as_deref() == Some(self.body.as_str()),
        }
    }

    /// Adds, corrects or removes the entry. Does nothing when it is already as asked.
    pub fn set(&self, on: bool) -> Result<()> {
        let Some(file) = &self.file else {
            if let Some(system) = &self.system
                && self.is_on() != on
            {
                system.set_open_at_login(on, &self.exe, &[HIDDEN_FLAG]);
            }
            return Ok(());
        };
        if !on {
            return match fs::remove_file(file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(Error::from(error)),
                _ => Ok(()),
            };
        }
        if self.written().as_deref() == Some(self.body.as_str()) {
            return Ok(());
        }
        if let Some(folder) = file.parent() {
            fs::create_dir_all(folder)?;
        }
        fs::write(file, &self.body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(file, fs::Permissions::from_mode(0o644))?;
        }
        Ok(())
    }
}
