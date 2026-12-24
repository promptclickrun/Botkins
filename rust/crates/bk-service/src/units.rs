//! The files that keep the host running across restarts: a systemd unit on Linux, a launchd job
//! on macOS. Follows `desktop/desktop/terminal/units.mjs`.
//!
//! This file only makes their text (and reads it back), so the tests read exactly what would be
//! installed. Only the command line of the program differs from what the JavaScript host wrote:
//! the users, folders, hardening, environment and restart rules are the same, byte for byte.
//!
//! The systemd unit for the whole computer runs the service as its own user, `botkins`, with
//! nothing it doesn't need:
//!
//! - It can write only its data folder (`ProtectSystem=strict`, `ReadWritePaths=`). The rest of
//!   the disk is read-only to it, `/home` and `/root` are hidden, and `/tmp` is its own.
//! - It can never gain a privilege it didn't start with, and can't touch the kernel's settings,
//!   modules, logs or clock.
//! - The host key reaches it as a credential (`LoadCredential=`): systemd reads a root-only file
//!   and hands the service a copy in memory, so the service's user can't read the file itself.
//!
//! Left out on purpose: `MemoryDenyWriteExecute=` (the model providers' tools need writable code
//! pages), `RestrictNamespaces=` and `SystemCallFilter=` (those tools sandbox the commands they run,
//! with namespaces and filters of their own).
//!
//! # Reading a service file back
//!
//! An update brings the service's files up to date with the version it installs. What the person
//! chose when they installed the service (who it runs as, where its data is, which folders bots
//! may write to, where the host key comes from) is in no other place than the installed file, so
//! it is read from there, and the new text is made from it. Nothing is guessed: a file that
//! doesn't say one of these, as `botkins service install` wrote it, is not read at all
//! (`UNREADABLE_UNIT`), and is left as it is.
//!
//! A person may have put lines of their own into the file. What can be carried into the new text
//! is carried: every environment variable beyond the ones written here, and every folder named
//! for bots to write to. A file that holds any other line is left as it is ([`strange`] finds such
//! lines), and `botkins doctor` says so.
//!
//! WHEN YOU CHANGE WHAT A FUNCTION HERE WRITES: a line that this version stops writing, or writes
//! differently, is still in the files of every computer that installed an earlier version. Add the
//! earlier line to [`ONCE_WRITTEN`], or those files look changed by hand and are never brought up
//! to date. The test over `desktop/test/fixtures/service-files` holds the files each release wrote.

use std::sync::LazyLock;

use bk_base::{Error, Map, Result, Value, js, json};
use regex::Regex;

pub const UNIT: &str = "botkins.service";
pub const UPDATE_UNIT: &str = "botkins-update.service";
pub const UPDATE_PATH_UNIT: &str = "botkins-update.path";
pub const LABEL: &str = "app.botkins.terminal";
pub const DOCS: &str = "https://github.com/promptclickrun/Botkins/blob/main/desktop/docs/terminal.md";

/// The code of the error for a service file that can't be read back.
pub const UNREADABLE_UNIT: &str = "UNREADABLE_UNIT";

/// Variables in the order they are written: a name that is set twice keeps its first place.
pub type Env = Vec<(String, String)>;

/// Sets a variable: in its place when it is there already, else at the end.
pub fn env_set(env: &mut Env, name: &str, value: &str) {
    match env.iter_mut().find(|(held, _)| held == name) {
        Some(held) => held.1 = value.to_owned(),
        None => env.push((name.to_owned(), value.to_owned())),
    }
}

// How systemd reads a value, as systemd 252 itself answered when it was asked:
//   - "%" starts a specifier in every setting ("%n" is the unit's name), so a "%" that is meant is doubled.
//   - "$" starts a variable only in a command line (ExecStart=). In Environment= and in a path it
//     is just a "$": doubled there, it would be two.
//   - A value in double quotes is one word; inside, \" is a quote, \\ a backslash, and \n a line break.
fn quoted(text: &str) -> String {
    if text.chars().any(|c| js::is_space(c) || matches!(c, '"' | '\'' | '\\')) {
        let mut out = String::from("\"");
        for c in text.chars() {
            if c == '"' || c == '\\' {
                out.push('\\');
            }
            out.push(c);
        }
        out.push('"');
        out
    } else {
        text.to_owned()
    }
}
/// A value in a unit file, as one word.
fn unit_value(value: &str) -> String {
    quoted(&value.replace('%', "%%"))
}
/// A word of a command line in a unit file.
fn exec_word(value: &str) -> String {
    quoted(&value.replace('%', "%%").replace('$', "$$"))
}
fn environment(env: &Env) -> Vec<String> {
    env.iter().map(|(name, value)| format!("Environment={}", unit_value(&format!("{name}={value}")))).collect()
}
fn safe_path(path: &str) -> Result<()> {
    if !path.starts_with('/') || path.contains(['\n', '\r', '\0']) || path.split('/').any(|part| part == "..") {
        return Err(Error::new(format!("A path in a service file is whole, from the top of the disk: {path}")));
    }
    Ok(())
}
/// The paths that count: an empty one is as good as none, as in the JavaScript.
fn check_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Result<()> {
    for path in paths.into_iter().filter(|path| !path.is_empty()) {
        safe_path(path)?;
    }
    Ok(())
}
static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z_][a-z0-9_-]{0,31}$").expect("a fixed pattern"));

/// Where the host key of the whole computer's service comes from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
    /// A root-only key file handed over with `LoadCredential=`.
    File(String),
    /// One encrypted with systemd-creds, handed over with `LoadCredentialEncrypted=`.
    Encrypted(String),
    /// A key file the service's group reads itself, where systemd can't hand a credential over.
    GroupFile(String),
}

impl Key {
    /// `{ file }`, `{ encrypted }` or `{ groupFile }`.
    pub fn to_value(&self) -> Value {
        match self {
            Key::File(path) => json!({ "file": path }),
            Key::Encrypted(path) => json!({ "encrypted": path }),
            Key::GroupFile(path) => json!({ "groupFile": path }),
        }
    }
    fn path(&self) -> &str {
        match self {
            Key::File(path) | Key::Encrypted(path) | Key::GroupFile(path) => path,
        }
    }
}

/// What the whole computer's unit is made from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SystemOptions {
    /// How `botkins` is started: its program and any words before the command, each whole.
    pub command: Vec<String>,
    /// The data folder.
    pub data_dir: String,
    /// The user the service runs as (`botkins`).
    pub user: String,
    /// Its group; the user's name when left out.
    pub group: Option<String>,
    /// That user's home, where the providers' tools keep their sign-ins; inside the data folder when left out.
    pub home: Option<String>,
    pub key: Option<Key>,
    /// More folders bots may write to (project folders).
    pub allow_paths: Vec<String>,
    /// More environment for the service.
    pub env: Env,
}

impl SystemOptions {
    pub fn new(command: Vec<String>, data_dir: impl Into<String>) -> Self {
        Self { command, data_dir: data_dir.into(), user: "botkins".into(), group: None, home: None, key: None, allow_paths: Vec::new(), env: Vec::new() }
    }
}

/// The unit for the whole computer.
pub fn system_unit(options: &SystemOptions) -> Result<String> {
    let SystemOptions { command, data_dir, user, key, allow_paths, env, .. } = options;
    let group = options.group.as_deref().unwrap_or(user);
    let home = options.home.clone().unwrap_or_else(|| format!("{data_dir}/home"));
    check_paths(
        command
            .iter()
            .map(String::as_str)
            .chain([data_dir.as_str(), home.as_str()])
            .chain(allow_paths.iter().map(String::as_str))
            .chain(key.iter().map(Key::path)),
    )?;
    // The unit says where the key comes from, so a start without it fails with one sentence
    // instead of quietly making another key somewhere else.
    let key_env: Env = match key {
        Some(Key::GroupFile(file)) if !file.is_empty() => vec![("BOTKINS_KEY_SOURCE".into(), "file".into()), ("BOTKINS_KEY_FILE".into(), file.clone())],
        Some(_) => vec![("BOTKINS_KEY_SOURCE".into(), "systemd".into())],
        None => Vec::new(),
    };
    if !NAME.is_match(user) || !NAME.is_match(group) {
        return Err(Error::new(format!("That isn't a user's name: {user}")));
    }
    let mut all: Env = vec![("BOTKINS_DATA_DIR".into(), data_dir.clone()), ("HOME".into(), home.clone()), ("NODE_ENV".into(), "production".into())];
    for (name, value) in key_env.iter().chain(env) {
        env_set(&mut all, name, value);
    }
    let mut lines: Vec<String> = Vec::new();
    let mut add = |line: String| lines.push(line);
    add(format!("# Written by `botkins service install`. Change it with `systemctl edit {UNIT}`, which survives the next install."));
    add("[Unit]".into());
    add("Description=Botkins terminal host".into());
    add(format!("Documentation={DOCS}"));
    add("Wants=network-online.target".into());
    add("After=network-online.target".into());
    // Five failed starts in a minute is a problem to look at, not one to keep hitting.
    add("StartLimitIntervalSec=60".into());
    add("StartLimitBurst=5".into());
    add(String::new());
    add("[Service]".into());
    add("Type=simple".into());
    add(format!("User={user}"));
    add(format!("Group={group}"));
    add(format!("WorkingDirectory={}", unit_value(data_dir)));
    for line in environment(&all) {
        add(line);
    }
    match key {
        // An empty path is no path, as in the JavaScript, which tests it for truth.
        Some(Key::Encrypted(path)) if !path.is_empty() => add(format!("LoadCredentialEncrypted=botkins-key:{path}")),
        Some(Key::File(path)) if !path.is_empty() => add(format!("LoadCredential=botkins-key:{path}")),
        _ => {}
    }
    add(format!("ExecStart={} serve", command.iter().map(|word| exec_word(word)).collect::<Vec<_>>().join(" ")));
    add("Restart=on-failure".into());
    add("RestartSec=3".into());
    // The service saves its work and closes its providers before it goes.
    add("TimeoutStopSec=20".into());
    add("KillMode=mixed".into());
    add("UMask=0077".into());
    add(String::new());
    add("# What the service may touch.".into());
    add("NoNewPrivileges=true".into());
    add("ProtectSystem=strict".into());
    add(format!("ReadWritePaths={}", std::iter::once(data_dir).chain(allow_paths).map(|path| unit_value(path)).collect::<Vec<_>>().join(" ")));
    for line in [
        "ProtectHome=true",
        "PrivateTmp=true",
        "PrivateDevices=true",
        "ProtectKernelTunables=true",
        "ProtectKernelModules=true",
        "ProtectKernelLogs=true",
        "ProtectControlGroups=true",
        "ProtectClock=true",
        "ProtectHostname=true",
        "RestrictSUIDSGID=true",
        "RestrictRealtime=true",
        "LockPersonality=true",
        "SystemCallArchitectures=native",
        "CapabilityBoundingSet=",
        "AmbientCapabilities=",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
        "",
        "[Install]",
        "WantedBy=multi-user.target",
        "",
    ] {
        add(line.into());
    }
    Ok(lines.join("\n"))
}

/// What one person's unit is made from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UserOptions {
    pub command: Vec<String>,
    pub data_dir: String,
    pub key_file: Option<String>,
    pub env: Env,
}

/// The unit for one person (`systemctl --user`), with lingering so it runs when they are signed
/// out. It runs as that person, so it protects less than the system unit: there is no other user to
/// run as and no root to hand it a key, and its key file is the person's own.
pub fn user_unit(options: &UserOptions) -> Result<String> {
    let UserOptions { command, data_dir, key_file, env } = options;
    check_paths(command.iter().map(String::as_str).chain([data_dir.as_str()]).chain(key_file.as_deref()))?;
    let mut all: Env = vec![("BOTKINS_DATA_DIR".into(), data_dir.clone())];
    if let Some(file) = key_file.as_deref().filter(|file| !file.is_empty()) {
        all.push(("BOTKINS_KEY_FILE".into(), file.into()));
    }
    env_set(&mut all, "NODE_ENV", "production");
    for (name, value) in env {
        env_set(&mut all, name, value);
    }
    let mut lines = vec![
        format!("# Written by `botkins service install --user`. Change it with `systemctl --user edit {UNIT}`."),
        "[Unit]".into(),
        "Description=Botkins terminal host".into(),
        format!("Documentation={DOCS}"),
        "Wants=network-online.target".into(),
        "After=network-online.target".into(),
        "StartLimitIntervalSec=60".into(),
        "StartLimitBurst=5".into(),
        String::new(),
        "[Service]".into(),
        "Type=simple".into(),
    ];
    lines.extend(environment(&all));
    lines.push(format!("ExecStart={} serve", command.iter().map(|word| exec_word(word)).collect::<Vec<_>>().join(" ")));
    for line in [
        "Restart=on-failure",
        "RestartSec=3",
        "TimeoutStopSec=20",
        "KillMode=mixed",
        "UMask=0077",
        "NoNewPrivileges=true",
        "LockPersonality=true",
        "RestrictRealtime=true",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
    ] {
        lines.push(line.into());
    }
    Ok(lines.join("\n"))
}

/// The root job that installs a signed release, and the watch that starts it, as `(file name, text)`.
///
/// The service runs without privileges, so it can't replace its own program: it can only ask, by
/// making an empty file in its data folder. The watch sees the file and starts the job as root. The
/// job takes nothing from the file but that it is there: what it installs is the latest signed
/// release from the project's own address.
pub fn update_units(command: &[String], data_dir: &str) -> Result<Vec<(&'static str, String)>> {
    check_paths(command.iter().map(String::as_str).chain([data_dir]))?;
    let job = [
        "# Written by `botkins service install`.".to_owned(),
        "[Unit]".into(),
        "Description=Install the latest signed Botkins terminal host release".into(),
        format!("Documentation={DOCS}"),
        "Wants=network-online.target".into(),
        "After=network-online.target".into(),
        String::new(),
        "[Service]".into(),
        "Type=oneshot".into(),
        format!("Environment={}", unit_value(&format!("BOTKINS_DATA_DIR={data_dir}"))),
        format!("ExecStart={} update --apply", command.iter().map(|word| exec_word(word)).collect::<Vec<_>>().join(" ")),
        "UMask=0022".into(),
        "PrivateTmp=true".into(),
        String::new(),
    ];
    let watch = [
        "# Written by `botkins service install`.".to_owned(),
        "[Unit]".into(),
        "Description=Watch for the Botkins terminal host asking to be updated".into(),
        String::new(),
        "[Path]".into(),
        format!("PathExists={}", unit_value(&format!("{data_dir}/run/update-requested"))),
        format!("Unit={UPDATE_UNIT}"),
        String::new(),
        "[Install]".into(),
        "WantedBy=multi-user.target".into(),
        String::new(),
    ];
    Ok(vec![(UPDATE_UNIT, job.join("\n")), (UPDATE_PATH_UNIT, watch.join("\n"))])
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// What the launchd job is made from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchdOptions {
    pub command: Vec<String>,
    pub data_dir: String,
    pub log_file: String,
    pub user: Option<String>,
    pub env: Env,
}

/// The launchd job. For one person it is a LaunchAgent in their own session, where their login
/// keychain holds the host key; with `user` it is a LaunchDaemon that runs as that user from the
/// moment the Mac starts, and keeps its key in a file (a daemon has no keychain session to ask). It
/// is started again when it ends badly, and left alone when it was stopped on purpose.
pub fn launchd_job(options: &LaunchdOptions) -> Result<String> {
    let LaunchdOptions { command, data_dir, log_file, user, env } = options;
    check_paths(command.iter().map(String::as_str).chain([data_dir.as_str(), log_file.as_str()]))?;
    // The service keeps its own log; launchd's file is for what the program itself says when it can't start.
    let mut vars: Env = vec![("BOTKINS_DATA_DIR".into(), data_dir.clone()), ("BOTKINS_QUIET".into(), "1".into()), ("NODE_ENV".into(), "production".into())];
    for (name, value) in env {
        env_set(&mut vars, name, value);
    }
    let mut lines: Vec<String> = vec![
        r#"<?xml version="1.0" encoding="UTF-8"?>"#.into(),
        r#"<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">"#.into(),
        r#"<plist version="1.0">"#.into(),
        "<dict>".into(),
        "  <key>Label</key>".into(),
        format!("  <string>{LABEL}</string>"),
        "  <key>ProgramArguments</key>".into(),
        "  <array>".into(),
    ];
    for word in command.iter().map(String::as_str).chain(["serve"]) {
        lines.push(format!("    <string>{}</string>", xml(word)));
    }
    lines.push("  </array>".into());
    if let Some(user) = user.as_deref().filter(|user| !user.is_empty()) {
        lines.push("  <key>UserName</key>".into());
        lines.push(format!("  <string>{}</string>", xml(user)));
    }
    lines.push("  <key>EnvironmentVariables</key>".into());
    lines.push("  <dict>".into());
    for (name, value) in &vars {
        lines.push(format!("    <key>{}</key>", xml(name)));
        lines.push(format!("    <string>{}</string>", xml(value)));
    }
    lines.push("  </dict>".into());
    lines.push("  <key>WorkingDirectory</key>".into());
    lines.push(format!("  <string>{}</string>", xml(data_dir)));
    for line in [
        "  <key>RunAtLoad</key>",
        "  <true/>",
        "  <key>KeepAlive</key>",
        "  <dict>",
        "    <key>SuccessfulExit</key>",
        "    <false/>",
        "  </dict>",
        "  <key>ThrottleInterval</key>",
        "  <integer>5</integer>",
        "  <key>ExitTimeOut</key>",
        "  <integer>20</integer>",
        "  <key>ProcessType</key>",
        "  <string>Background</string>",
        "  <key>Umask</key>",
        "  <integer>63</integer>",
        "  <key>StandardOutPath</key>",
    ] {
        lines.push(line.into());
    }
    lines.push(format!("  <string>{}</string>", xml(log_file)));
    lines.push("  <key>StandardErrorPath</key>".into());
    lines.push(format!("  <string>{}</string>", xml(log_file)));
    lines.push("</dict>".into());
    lines.push("</plist>".into());
    lines.push(String::new());
    Ok(lines.join("\n"))
}

/// Lines an earlier version wrote that this one doesn't, by the kind of file. For launchd: `<key> <value as JSON>`.
pub const ONCE_WRITTEN: [&[&str]; 2] = [&[], &[]];

fn once_written(kind: Kind) -> &'static [&'static str] {
    match kind {
        Kind::Systemd => ONCE_WRITTEN[0],
        Kind::Launchd => ONCE_WRITTEN[1],
    }
}

/// What kind of service file it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Systemd,
    Launchd,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Systemd => "systemd",
            Kind::Launchd => "launchd",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "systemd" => Some(Kind::Systemd),
            "launchd" => Some(Kind::Launchd),
            _ => None,
        }
    }
}

fn unreadable(what: &str) -> Error {
    Error::coded(UNREADABLE_UNIT, format!("The installed service file doesn't say {what} the way `botkins service install` writes it, so it is left as it is."))
}

/// The words of a unit file's value, as [`unit_value`] wrote them (`exec`: as `exec_word` did, for
/// a command line). This reads the forms the functions above write and no others: what a person
/// may have written some other way that systemd also takes (single quotes, a line break as `\n`)
/// is not read here as systemd reads it. [`same_form`] is what keeps that from mattering.
pub fn unit_words(value: &str, exec: bool) -> Vec<String> {
    let text: Vec<char> = value.chars().collect();
    let mut words = Vec::new();
    let mut at = 0;
    while at < text.len() {
        if js::is_space(text[at]) {
            at += 1;
            continue;
        }
        let mut word = String::new();
        if text[at] == '"' {
            at += 1;
            while at < text.len() && text[at] != '"' {
                if text[at] == '\\' && at + 1 < text.len() {
                    at += 1;
                }
                word.push(text[at]);
                at += 1;
            }
            at += 1;
        } else {
            while at < text.len() && !js::is_space(text[at]) {
                word.push(text[at]);
                at += 1;
            }
        }
        let word = if exec { word.replace("$$", "$") } else { word };
        words.push(word.replace("%%", "%"));
    }
    words
}

/// True when a value is written in a form that is read here exactly as systemd reads it, so that
/// reading it and writing it again is sure to give systemd the same thing. Those forms are few, on
/// purpose: words with no quote and no backslash in them, and words in double quotes with no
/// backslash but before a quote or another backslash; every `%` doubled; in a command line every
/// `$` doubled. A value in any other form (single quotes, `\n` for a line break, a specifier such as
/// `%h`, two quoted parts run together) is the person's own way of writing it. It is never carried
/// into a new file by guessing what it meant: the file it is in is left as it is.
pub fn same_form(value: &str, exec: bool) -> bool {
    let text: Vec<char> = value.chars().collect();
    let mut words = 0;
    let mut at = 0;
    while at < text.len() {
        if js::is_space(text[at]) {
            at += 1;
            continue;
        }
        let mut word = String::new();
        if text[at] == '"' {
            at += 1;
            loop {
                if at >= text.len() {
                    return false;
                }
                if text[at] == '"' {
                    break;
                }
                if text[at] == '\\' {
                    if text.get(at + 1) != Some(&'"') && text.get(at + 1) != Some(&'\\') {
                        return false;
                    }
                    at += 1;
                }
                word.push(text[at]);
                at += 1;
            }
            at += 1;
            if at < text.len() && !js::is_space(text[at]) {
                return false;
            }
        } else {
            while at < text.len() && !js::is_space(text[at]) {
                word.push(text[at]);
                at += 1;
            }
            if word.contains(['"', '\'', '\\']) {
                return false;
            }
        }
        if word.replace("%%", "").contains('%') || (exec && word.replace("$$", "").contains('$')) {
            return false;
        }
        words += 1;
    }
    words > 0
}

/// One line of a unit file.
enum Line {
    Setting { name: String, value: String },
    Section(String),
    Other(String),
}

/// A unit file, line by line: a setting (systemd takes spaces before the name and around the
/// `=`), a section's heading, or a line that is none of these. Blank lines and comments are left
/// out: they change nothing systemd does.
fn unit_file(text: &str) -> Vec<Line> {
    let mut lines = Vec::new();
    for raw in text.split('\n') {
        let line = js::trim(raw);
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        match setting(line) {
            // A line that ends in a backslash goes on in the next one: no function here writes that.
            Some((name, value)) if !line.ends_with('\\') => lines.push(Line::Setting { name, value }),
            _ if line.starts_with('[') && line.ends_with(']') && line.len() > 2 && !line[1..line.len() - 1].contains(']') => {
                lines.push(Line::Section(line.to_owned()))
            }
            _ => lines.push(Line::Other(line.to_owned())),
        }
    }
    lines
}

/// `/^([^\s=\[][^\s=]*)\s*=\s*(.*)$/`: a name, then `=`, then the rest of the line (`.` takes no line break).
fn setting(line: &str) -> Option<(String, String)> {
    let mut chars = line.char_indices();
    let (_, first) = chars.next()?;
    if js::is_space(first) || first == '=' || first == '[' {
        return None;
    }
    let mut end = first.len_utf8();
    for (at, c) in chars {
        if js::is_space(c) || c == '=' {
            break;
        }
        end = at + c.len_utf8();
    }
    let name = &line[..end];
    let rest = js::trim_start(&line[end..]);
    let value = js::trim_start(rest.strip_prefix('=')?);
    if value.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((name.to_owned(), value.to_owned()))
}

/// A unit file's settings: name → every value given for it, in order.
fn unit_settings(text: &str) -> Vec<(String, Vec<String>)> {
    let mut settings: Vec<(String, Vec<String>)> = Vec::new();
    for line in unit_file(text) {
        if let Line::Setting { name, value } = line {
            match settings.iter_mut().find(|(held, _)| *held == name) {
                Some((_, values)) => values.push(value),
                None => settings.push((name, vec![value])),
            }
        }
    }
    settings
}
fn values<'a>(settings: &'a [(String, Vec<String>)], name: &str) -> &'a [String] {
    settings.iter().find(|(held, _)| held == name).map_or(&[], |(_, values)| values.as_slice())
}

/// Every variable a unit sets, in order; a line may set several.
fn unit_environment(settings: &[(String, Vec<String>)]) -> Env {
    let mut env = Env::new();
    for value in values(settings, "Environment") {
        for pair in unit_words(value, false) {
            match pair.find('=').filter(|cut| *cut > 0) {
                Some(cut) => env_set(&mut env, &pair[..cut], &pair[cut + 1..]),
                None => env_set(&mut env, &pair, ""),
            }
        }
    }
    env
}
fn without(env: &Env, names: &[&str]) -> Env {
    env.iter().filter(|(name, _)| !names.contains(&name.as_str())).cloned().collect()
}
fn env_get<'a>(env: &'a Env, name: &str) -> Option<&'a str> {
    env.iter().find(|(held, _)| held == name).map(|(_, value)| value.as_str())
}

/// The command a unit starts, without the word it ends with (`serve`).
fn unit_command(settings: &[(String, Vec<String>)], last: &str) -> Result<Vec<String>> {
    let lines = values(settings, "ExecStart");
    let line = lines.first().map_or("", String::as_str);
    let words = unit_words(line, true);
    // One command, written the way it is written here, that starts with a whole path (systemd's own marks before a command, such as "-", are a person's).
    if lines.len() != 1 || !same_form(line, true) || words.len() < 2 || words.last().map(String::as_str) != Some(last) || !words[0].starts_with('/') {
        return Err(unreadable("how Botkins is started"));
    }
    Ok(words[..words.len() - 1].to_vec())
}

/// Reads the whole computer's service file: the options of [`system_unit`]. `env` is what the person added.
pub fn read_system_unit(text: &str) -> Result<SystemOptions> {
    let settings = unit_settings(text);
    let all = unit_environment(&settings);
    let user = values(&settings, "User").first().cloned().ok_or_else(|| unreadable("which user the service runs as"))?;
    let data_dir = env_get(&all, "BOTKINS_DATA_DIR").filter(|dir| !dir.is_empty());
    let home = env_get(&all, "HOME").filter(|home| !home.is_empty());
    let (Some(data_dir), Some(home)) = (data_dir, home) else { return Err(unreadable("where the data folder is")) };
    // Every folder named for writing, on however many lines and in whatever order: a line of the
    // person's own may stand before the one written here. The data folder is among them.
    let folders: Vec<String> = values(&settings, "ReadWritePaths").iter().flat_map(|value| unit_words(value, false)).collect();
    if !folders.iter().any(|folder| folder == data_dir) {
        return Err(unreadable("which folders bots may write to"));
    }
    let mut allow_paths: Vec<String> = Vec::new();
    for path in folders.iter().filter(|path| *path != data_dir) {
        if !allow_paths.contains(path) {
            allow_paths.push(path.clone());
        }
    }
    let credential = |line: Option<&String>| -> Result<String> {
        match line
            .and_then(|line| line.strip_prefix("botkins-key:"))
            .filter(|path| path.starts_with('/') && path.len() > 1 && !path.contains(['\r', '\u{2028}', '\u{2029}']))
        {
            Some(path) => Ok(path.to_owned()),
            None => Err(unreadable("where the host key comes from")),
        }
    };
    let group_file = if env_get(&all, "BOTKINS_KEY_SOURCE") == Some("file") { env_get(&all, "BOTKINS_KEY_FILE").filter(|file| !file.is_empty()) } else { None };
    let encrypted = values(&settings, "LoadCredentialEncrypted");
    let plain = values(&settings, "LoadCredential");
    let key = if !encrypted.is_empty() {
        Key::Encrypted(credential(encrypted.first())?)
    } else if !plain.is_empty() {
        Key::File(credential(plain.first())?)
    } else if let Some(file) = group_file {
        Key::GroupFile(file.to_owned())
    } else {
        return Err(unreadable("where the host key comes from"));
    };
    let mut gone = vec!["BOTKINS_DATA_DIR", "HOME", "NODE_ENV", "BOTKINS_KEY_SOURCE"];
    if group_file.is_some() {
        gone.push("BOTKINS_KEY_FILE");
    }
    let env = without(&all, &gone);
    let command = unit_command(&settings, "serve")?;
    let group = values(&settings, "Group").first().cloned().unwrap_or_else(|| user.clone());
    Ok(SystemOptions { command, data_dir: data_dir.to_owned(), user, group: Some(group), home: Some(home.to_owned()), key: Some(key), allow_paths, env })
}

/// Reads one person's service file: the options of [`user_unit`]. `env` is their `PATH` and what they added.
pub fn read_user_unit(text: &str) -> Result<UserOptions> {
    let settings = unit_settings(text);
    let all = unit_environment(&settings);
    let Some(data_dir) = env_get(&all, "BOTKINS_DATA_DIR").filter(|dir| !dir.is_empty()) else { return Err(unreadable("where the data folder is")) };
    let command = unit_command(&settings, "serve")?;
    let key_file = env_get(&all, "BOTKINS_KEY_FILE").filter(|file| !file.is_empty()).map(str::to_owned);
    Ok(UserOptions { command, data_dir: data_dir.to_owned(), key_file, env: without(&all, &["BOTKINS_DATA_DIR", "BOTKINS_KEY_FILE", "NODE_ENV"]) })
}

fn unxml(text: &str) -> String {
    static ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);").expect("a fixed pattern"));
    ENTITY
        .replace_all(text, |found: &regex::Captures| {
            let name = &found[1];
            let whole = found[0].to_owned();
            if !name.starts_with('#') {
                return match name {
                    "lt" => "<".to_owned(),
                    "gt" => ">".to_owned(),
                    "amp" => "&".to_owned(),
                    "quot" => "\"".to_owned(),
                    "apos" => "'".to_owned(),
                    _ => whole,
                };
            }
            let code = if name.as_bytes()[1] == b'x' { u32::from_str_radix(&name[2..], 16) } else { name[1..].parse::<u32>() };
            match code.ok().filter(|code| *code > 0 && *code <= 0x10ffff).and_then(char::from_u32) {
                Some(c) => c.to_string(),
                None => whole,
            }
        })
        .into_owned()
}

static PLIST_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<(?:key|string|integer)>[^<]*</(?:key|string|integer)>|</?(?:dict|array)>|<(?:true|false)/>").expect("a fixed pattern"));

/// A property list of the few kinds [`launchd_job`] writes: dict, array, string, integer, true and
/// false. One that holds anything else (a date, a number with a point, data, a part kept as it is)
/// is not read at all: skipping what isn't known would read a different job than launchd does.
fn plist(text: &str) -> Result<Value> {
    static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<!--.*?-->").expect("a fixed pattern"));
    static XML_DECLARATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<\?xml[^>]*\?>").expect("a fixed pattern"));
    static DOCTYPE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<!DOCTYPE[^>]*>").expect("a fixed pattern"));
    static PLIST_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<plist[^>]*>").expect("a fixed pattern"));
    let body = COMMENT.replace_all(text, "");
    let body = XML_DECLARATION.replacen(&body, 1, "");
    let body = DOCTYPE.replacen(&body, 1, "");
    let body = PLIST_OPEN.replacen(&body, 1, "");
    let body = body.replacen("</plist>", "", 1);
    if !js::trim(&PLIST_TOKEN.replace_all(&body, "")).is_empty() {
        return Err(unreadable("what it starts"));
    }
    let tokens: Vec<&str> = PLIST_TOKEN.find_iter(&body).map(|found| found.as_str()).collect();
    let mut at = 0;
    let whole = plist_value(&tokens, &mut at)?;
    if at != tokens.len() {
        return Err(unreadable("what it starts"));
    }
    Ok(whole)
}

/// `<name>text</name>` with the same name on both sides: the text.
fn element<'a>(token: &'a str, names: &[&'static str]) -> Option<(&'static str, &'a str)> {
    for name in names {
        if let Some(inner) = token.strip_prefix(&format!("<{name}>")).and_then(|rest| rest.strip_suffix(&format!("</{name}>"))) {
            return Some((name, inner));
        }
    }
    None
}

fn plist_value(tokens: &[&str], at: &mut usize) -> Result<Value> {
    let token = *tokens.get(*at).ok_or_else(|| unreadable("what it starts"))?;
    *at += 1;
    match token {
        "<dict>" => {
            let mut dict = Map::new();
            while tokens.get(*at) != Some(&"</dict>") {
                let name = tokens.get(*at).and_then(|token| element(token, &["key"])).map(|(_, name)| unxml(name));
                *at += 1;
                let Some(name) = name else { return Err(unreadable("what it starts")) };
                let value = plist_value(tokens, at)?;
                dict.insert(name, value);
            }
            *at += 1;
            Ok(Value::Object(dict))
        }
        "<array>" => {
            let mut list = Vec::new();
            while tokens.get(*at) != Some(&"</array>") {
                if *at >= tokens.len() {
                    return Err(unreadable("what it starts"));
                }
                list.push(plist_value(tokens, at)?);
            }
            *at += 1;
            Ok(Value::Array(list))
        }
        "<true/>" => Ok(Value::Bool(true)),
        "<false/>" => Ok(Value::Bool(false)),
        other => match element(other, &["string", "integer"]) {
            Some(("integer", text)) => Ok(bk_base::json::number(js::parse_number(text))),
            Some((_, text)) => Ok(Value::String(unxml(text))),
            None => Err(unreadable("what it starts")),
        },
    }
}

/// Reads the launchd job: the options of [`launchd_job`]. `env` is what the install added (a
/// `PATH`, or the daemon's key file and home) and what the person added.
pub fn read_launchd_job(text: &str) -> Result<LaunchdOptions> {
    use bk_base::Json;
    let job = plist(text)?;
    let words: Option<Vec<&str>> =
        job.at("ProgramArguments").as_array().filter(|words| words.len() >= 2).and_then(|words| words.iter().map(Value::as_str).collect());
    let words = match words {
        Some(words) if words.last() == Some(&"serve") => words,
        _ => return Err(unreadable("how Botkins is started")),
    };
    let vars = job.at("EnvironmentVariables");
    let Some(data_dir) = vars.text("BOTKINS_DATA_DIR").filter(|dir| !dir.is_empty()) else { return Err(unreadable("where the data folder is")) };
    let Some(log_file) = job.text("StandardOutPath").filter(|file| !file.is_empty()) else { return Err(unreadable("where its log goes")) };
    let mut env = Env::new();
    if let Some(vars) = vars.as_object() {
        for (name, value) in vars {
            if !["BOTKINS_DATA_DIR", "BOTKINS_QUIET", "NODE_ENV"].contains(&name.as_str())
                && let Some(value) = value.as_str()
            {
                env.push((name.clone(), value.to_owned()));
            }
        }
    }
    Ok(LaunchdOptions {
        command: words[..words.len() - 1].iter().map(|word| (*word).to_owned()).collect(),
        data_dir: data_dir.to_owned(),
        log_file: log_file.to_owned(),
        user: job.text("UserName").map(str::to_owned),
        env,
    })
}

/// True for a variable or a write folder that is not written in a form that can be carried: see [`same_form`].
fn odd_setting(name: &str, value: &str) -> bool {
    static VARIABLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*=").expect("a fixed pattern"));
    match name {
        // Each word sets one variable, by a name systemd takes: a word that doesn't is one systemd drops, and is no setting to carry.
        "Environment" => !same_form(value, false) || unit_words(value, false).iter().any(|pair| !VARIABLE.is_match(pair)),
        // A folder marked "-" or "+", or one that is no whole path, is a setting of its own kind.
        "ReadWritePaths" => {
            !same_form(value, false) || unit_words(value, false).iter().any(|path| !path.starts_with('/') || path.split('/').any(|part| part == ".."))
        }
        _ => false,
    }
}

/// A unit as lines that can be compared, and the lines in it that are a person's own for sure
/// (`odd`): a line that is no setting, and a variable or a write folder not written in a form that
/// can be carried. There is one compared line for each variable, and none for the write folders
/// (they are read, and written anew as one line).
fn unit_lines(text: &str) -> (Vec<String>, Vec<String>) {
    let mut lines = Vec::new();
    let mut odd = Vec::new();
    for line in unit_file(text) {
        match line {
            Line::Other(other) => odd.push(other),
            Line::Section(section) => lines.push(section),
            Line::Setting { name, value } if odd_setting(&name, &value) => odd.push(format!("{name}={value}")),
            Line::Setting { name, value } if name == "Environment" => {
                for pair in unit_words(&value, false) {
                    lines.push(format!("Environment={}", unit_value(&pair)));
                }
            }
            Line::Setting { name, .. } if name == "ReadWritePaths" => {}
            Line::Setting { name, value } => lines.push(format!("{name}={value}")),
        }
    }
    (lines, odd)
}

/// A unit's text without its odd lines: what is left is read for what was chosen, so one line of
/// the person's own doesn't make the whole file unreadable.
pub fn without_odd(text: &str) -> String {
    text.split('\n')
        .filter(|raw| match unit_file(raw).into_iter().next() {
            None => true,
            Some(Line::Other(_)) => false,
            Some(Line::Setting { name, value }) => !odd_setting(&name, &value),
            Some(Line::Section(_)) => true,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A job's settings as lines that can be compared: `<key> <value as JSON>`, and one line for each variable.
fn job_lines(text: &str) -> Result<Vec<String>> {
    let job = plist(text)?;
    let Some(entries) = job.as_object() else { return Err(unreadable("what it starts")) };
    let mut lines = Vec::new();
    for (name, value) in entries {
        match (name.as_str(), value) {
            ("EnvironmentVariables", Value::Object(vars)) => {
                for (variable, set) in vars {
                    lines.push(format!("EnvironmentVariables.{variable} {}", js::stringify(set)));
                }
            }
            ("EnvironmentVariables", Value::Array(vars)) => {
                for (variable, set) in vars.iter().enumerate() {
                    lines.push(format!("EnvironmentVariables.{variable} {}", js::stringify(set)));
                }
            }
            _ => lines.push(format!("{name} {}", js::stringify(value))),
        }
    }
    Ok(lines)
}

/// The lines of an installed file that can't be carried into a new one for sure, whatever the new
/// one would say: see [`unit_lines`]. A file with one of these is left as it is. Nothing for a job
/// on macOS: what can't be read there makes the whole file unreadable.
pub fn odd(kind: Kind, installed: &str) -> Result<Vec<String>> {
    match kind {
        Kind::Launchd => job_lines(installed).map(|_| Vec::new()),
        Kind::Systemd => Ok(unit_lines(installed).1),
    }
}

/// The settings in an installed file that no version of Botkins wrote: the `odd` ones, and those
/// not in the text this version makes from what the file itself says was chosen (`made`) nor among
/// the lines an earlier version wrote. A setting the person changed is one, and so is one they
/// added that can't be carried. Nothing for a file that is Botkins' own, whichever version wrote it.
pub fn strange(kind: Kind, installed: &str, made: &str) -> Result<Vec<String>> {
    let (mine, odd, known) = match kind {
        Kind::Launchd => (job_lines(installed)?, Vec::new(), job_lines(made)?),
        Kind::Systemd => {
            let (mine, odd) = unit_lines(installed);
            (mine, odd, unit_lines(made).0)
        }
    };
    let mut out = odd;
    out.extend(mine.into_iter().filter(|line| !known.contains(line) && !once_written(kind).contains(&line.as_str())));
    Ok(out)
}

fn env_value(env: &Env) -> Value {
    Value::Object(env.iter().map(|(name, value)| (name.clone(), Value::String(value.clone()))).collect())
}

impl SystemOptions {
    /// As the app's other programs shape it: `{ command, dataDir, user, group, home, key, allowPaths, env }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("command".into(), json!(self.command));
        out.insert("dataDir".into(), json!(self.data_dir));
        out.insert("user".into(), json!(self.user));
        out.insert("group".into(), json!(self.group.as_deref().unwrap_or(&self.user)));
        out.insert("home".into(), json!(self.home.clone().unwrap_or_else(|| format!("{}/home", self.data_dir))));
        if let Some(key) = &self.key {
            out.insert("key".into(), key.to_value());
        }
        out.insert("allowPaths".into(), json!(self.allow_paths));
        out.insert("env".into(), env_value(&self.env));
        Value::Object(out)
    }
}

impl UserOptions {
    /// `{ command, dataDir, keyFile?, env }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("command".into(), json!(self.command));
        out.insert("dataDir".into(), json!(self.data_dir));
        if let Some(file) = &self.key_file {
            out.insert("keyFile".into(), json!(file));
        }
        out.insert("env".into(), env_value(&self.env));
        Value::Object(out)
    }
}

impl LaunchdOptions {
    /// `{ command, dataDir, logFile, user?, env }`.
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("command".into(), json!(self.command));
        out.insert("dataDir".into(), json!(self.data_dir));
        out.insert("logFile".into(), json!(self.log_file));
        if let Some(user) = &self.user {
            out.insert("user".into(), json!(user));
        }
        out.insert("env".into(), env_value(&self.env));
        Value::Object(out)
    }
}
