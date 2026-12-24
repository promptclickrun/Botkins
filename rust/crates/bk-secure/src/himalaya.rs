//! Himalaya Mail: mail from any IMAP/SMTP account, as one stdio tool server of the person who added
//! it (`desktop/desktop/himalaya.mjs`).
//!
//! The program is a pinned release, downloaded once into `<data>/tools/himalaya/<version>/` and
//! checked against its SHA-256 before it is unpacked; nothing from `PATH` is run in its place. The
//! account is `<data>/people/<hash>/himalaya/<server id>.toml` (0600): the servers and the login,
//! never the password, which the config reads by running a program that prints one environment value.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js, json, refuse};
use bk_core::BoxFuture;
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::home::person_root;

/// The pinned release.
pub const HIMALAYA_VERSION: &str = "3.0.0";
/// The `app` of a server that is a Himalaya account.
pub const HIMALAYA_APP: &str = "himalaya";
/// The environment value the account's password is sealed under.
pub const PASSWORD_ENV: &str = "BOTKINS_MAIL_PASSWORD";

const RELEASE: &str = "https://github.com/pimalaya/himalaya/releases/download/v3.0.0/";

/// Whether a stored server is a Himalaya account.
pub fn is_himalaya_server(server: &Value) -> bool {
    server.at("app").as_str() == Some(HIMALAYA_APP)
}

/// The release archive of one platform and its SHA-256 (checked 2026-12-18 against the v3.0.0 release).
#[derive(Clone, Copy, Debug)]
pub struct Build {
    pub key: &'static str,
    pub file: &'static str,
    pub sha256: &'static str,
}

/// Every build, keyed as Node names a platform and a processor (`darwin-arm64`).
pub const HIMALAYA_BUILDS: [Build; 5] = [
    Build { key: "darwin-arm64", file: "himalaya.aarch64-darwin.tgz", sha256: "9668e824c7d518ce0db4f01a10aa2f6a8d6c631b03a4ad20c4aba58f19d85ccb" },
    Build { key: "darwin-x64", file: "himalaya.x86_64-darwin.tgz", sha256: "1e25542b573d23072b03cf24869ecf44daad33ed5813f8fd4d6f8ca905e3c882" },
    Build { key: "linux-x64", file: "himalaya.x86_64-linux.tgz", sha256: "508514408465f03578b36d2c57e7ad5bbcfd023193931d7524a3a36664a2128b" },
    Build { key: "linux-arm64", file: "himalaya.aarch64-linux.tgz", sha256: "2045bb610f8c6829866a5f89f5e0e91606c3612c66533ff93c7eebbf36c1815f" },
    Build { key: "win32-x64", file: "himalaya.x86_64-windows.tgz", sha256: "07c8dcd7d5b01788661d3a2cb23aa4d683b14ff737370dad230df1a98480c103" },
];

/// Ready-made settings of a common provider. Each needs an app password where the provider asks for one.
#[derive(Clone, Copy, Debug)]
pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    pub imap: Option<&'static str>,
    pub smtp: Option<&'static str>,
    pub starttls: Option<bool>,
    pub plain: bool,
    pub hint: Option<&'static str>,
    pub aliases: &'static [(&'static str, &'static str)],
}

/// The providers, in the order a person is offered them.
pub const MAIL_PROVIDERS: [Provider; 7] = [
    Provider {
        id: "gmail",
        name: "Gmail",
        imap: Some("imap.gmail.com:993"),
        smtp: Some("smtp.gmail.com:465"),
        starttls: None,
        plain: false,
        hint: Some("Use an app password from myaccount.google.com/apppasswords."),
        aliases: &[("sent", "[Gmail]/Sent Mail"), ("drafts", "[Gmail]/Drafts"), ("trash", "[Gmail]/Trash")],
    },
    Provider {
        id: "icloud",
        name: "iCloud",
        imap: Some("imap.mail.me.com:993"),
        smtp: Some("smtp.mail.me.com:587"),
        starttls: Some(true),
        plain: false,
        hint: Some("Use an app-specific password from account.apple.com."),
        aliases: &[],
    },
    Provider {
        id: "fastmail",
        name: "Fastmail",
        imap: Some("imap.fastmail.com:993"),
        smtp: Some("smtp.fastmail.com:465"),
        starttls: None,
        plain: false,
        hint: Some("Use an app password from Fastmail's Privacy & Security settings."),
        aliases: &[],
    },
    Provider {
        id: "yahoo",
        name: "Yahoo",
        imap: Some("imap.mail.yahoo.com:993"),
        smtp: Some("smtp.mail.yahoo.com:465"),
        starttls: None,
        plain: false,
        hint: Some("Use an app password from Yahoo's account security page."),
        aliases: &[],
    },
    Provider { id: "posteo", name: "Posteo", imap: Some("posteo.de:993"), smtp: Some("posteo.de:465"), starttls: None, plain: false, hint: None, aliases: &[] },
    Provider {
        id: "proton",
        name: "Proton Bridge",
        imap: Some("127.0.0.1:1143"),
        smtp: Some("127.0.0.1:1025"),
        starttls: None,
        plain: true,
        hint: Some("Run Proton Bridge and use the password it shows, not your Proton password."),
        aliases: &[],
    },
    Provider { id: "other", name: "Other (IMAP)", imap: None, smtp: None, starttls: None, plain: false, hint: None, aliases: &[] },
];

/// The provider with this id.
pub fn provider(id: &str) -> Option<&'static Provider> {
    MAIL_PROVIDERS.iter().find(|provider| provider.id == id)
}

/// The platform key of [`HIMALAYA_BUILDS`] for this computer, or nothing when Himalaya has no build for it.
pub fn platform_key(platform: &str, arch: &str) -> Option<&'static str> {
    let key = format!("{platform}-{arch}");
    HIMALAYA_BUILDS.iter().find(|build| build.key == key).map(|build| build.key)
}

/// This computer's platform as Node names it (`darwin`, `linux`, `win32`).
pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// This computer's processor as Node names it (`arm64`, `x64`).
pub fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

fn program_name(platform: &str) -> &'static str {
    if platform == "win32" { "himalaya.exe" } else { "himalaya" }
}

/// Where the pinned program lives once installed.
pub fn himalaya_path(data_dir: &Path, platform: &str) -> PathBuf {
    data_dir.join("tools").join("himalaya").join(HIMALAYA_VERSION).join(program_name(platform))
}

/// Gets one address: its status and its bytes. Redirects are followed, as a release's file is served elsewhere.
pub trait Download: Send + Sync {
    fn get(&self, url: &str) -> BoxFuture<Result<(u16, Vec<u8>)>>;
}

/// The network, over reqwest.
pub struct Network;

impl Download for Network {
    fn get(&self, url: &str) -> BoxFuture<Result<(u16, Vec<u8>)>> {
        let url = url.to_owned();
        Box::pin(async move {
            let client = bk_trust::client().build().map_err(|error| Error::new(error.to_string()))?;
            let response = client.get(&url).send().await.map_err(|error| Error::new(error.to_string()))?;
            let status = response.status().as_u16();
            let bytes = response.bytes().await.map_err(|error| Error::new(error.to_string()))?;
            Ok((status, bytes.to_vec()))
        })
    }
}

/// Unpacks the program out of an archive into a folder: `(archive bytes, folder, program name)`.
pub type Extract = dyn Fn(&[u8], &Path, &str) -> Result<()> + Send + Sync;

/// What [`install_himalaya`] runs on.
pub struct Install<'a> {
    pub download: &'a dyn Download,
    pub platform: &'a str,
    pub arch: &'a str,
    /// Another way to unpack, for a test; the default reads the `.tgz`.
    pub extract: Option<&'a Extract>,
}

/// Makes sure the pinned Himalaya is on this computer and returns its path. Downloads the release
/// archive for this platform, refuses it unless its SHA-256 matches, and unpacks only the program.
pub async fn install_himalaya(data_dir: &Path, install: &Install<'_>) -> Result<PathBuf> {
    let target = himalaya_path(data_dir, install.platform);
    if target.exists() {
        return Ok(target);
    }
    let Some(key) = platform_key(install.platform, install.arch) else {
        refuse!("Himalaya Mail has no build for this computer ({} {}).", install.platform, install.arch);
    };
    let build = HIMALAYA_BUILDS.iter().find(|build| build.key == key).ok_or_else(|| Error::new("no build"))?;
    let (status, bytes) = install.download.get(&format!("{RELEASE}{}", build.file)).await?;
    if !(200..300).contains(&status) {
        refuse!("Botkins couldn't download Himalaya {HIMALAYA_VERSION} ({status}). Try again.");
    }
    if hex(&Sha256::digest(&bytes)) != build.sha256 {
        refuse!("The Himalaya download didn't match its checksum, so Botkins didn't install it.");
    }
    let dir = data_dir.join("tools").join("himalaya").join(HIMALAYA_VERSION);
    let staging = PathBuf::from(format!("{}.partial-{}", dir.display(), std::process::id()));
    let _ = std::fs::remove_dir_all(&staging);
    make_dir(&staging)?;
    let unpacked = unpack(&bytes, &staging, install);
    if let Err(error) = unpacked.and_then(|()| settle(&staging, &dir)) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    Ok(target)
}

fn unpack(bytes: &[u8], staging: &Path, install: &Install<'_>) -> Result<()> {
    let name = program_name(install.platform);
    match install.extract {
        Some(extract) => extract(bytes, staging, name)?,
        None => extract_program(bytes, staging, name)?,
    }
    if !staging.join(name).exists() {
        refuse!("The Himalaya download has no program in it.");
    }
    #[cfg(unix)]
    if install.platform != "win32" {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(staging.join(name), std::fs::Permissions::from_mode(0o755)).map_err(io)?;
    }
    Ok(())
}

fn settle(staging: &Path, dir: &Path) -> Result<()> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::rename(staging, dir).map_err(io)
}

/// Unpacks one file of a `.tgz` into `dir`: the entry named `name` or `./name`, and nothing else.
/// Only a plain file is taken, so an archive cannot plant a link.
pub fn extract_program(bytes: &[u8], dir: &Path, name: &str) -> Result<()> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    let entries = archive.entries().map_err(io)?;
    for entry in entries {
        let mut entry = entry.map_err(io)?;
        let path = entry.path().map_err(io)?.to_string_lossy().into_owned();
        if (path != name && path != format!("./{name}")) || !entry.header().entry_type().is_file() {
            continue;
        }
        let mut program = Vec::new();
        entry.read_to_end(&mut program).map_err(io)?;
        return write_private(&dir.join(name), &program);
    }
    Ok(())
}

fn io(error: std::io::Error) -> Error {
    Error::new(error.to_string())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(unix)]
fn make_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(io)
}

#[cfg(not(unix))]
fn make_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(io)
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path).map_err(io)?;
    file.write_all(bytes).map_err(io)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    std::fs::write(path, bytes).map_err(io)
}

static HOST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9.-]{1,253}$").expect("a fixed pattern"));
static EMAIL: LazyLock<Regex> = LazyLock::new(|| crate::text::js_regex(r#"^[^{S}@"\\]{1,64}@[A-Za-z0-9.-]{1,253}$"#));
static PORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{1,5}$").expect("a fixed pattern"));

/// A checked `host:port`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub host: String,
    pub port: u16,
}

fn endpoint(value: &str, fallback_port: u16, label: &str) -> Result<Endpoint> {
    let mut parts = js::trim(value).split(':');
    let host = parts.next().unwrap_or("");
    let port = parts.next().map_or_else(|| fallback_port.to_string(), str::to_owned);
    let number = port.parse::<u32>().unwrap_or(0);
    if !HOST.is_match(host) || !PORT.is_match(&port) || !(1..=65535).contains(&number) {
        refuse!("Enter the {label} server as host:port, such as {}.example.com:{fallback_port}.", label.to_lowercase());
    }
    Ok(Endpoint { host: host.to_owned(), port: number as u16 })
}

fn toml_string(value: &str) -> String {
    js::quoted(value)
}

/// The account's settings as checked, what the config file is written from. Never holds the password.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailSettings {
    pub provider: &'static str,
    pub email: String,
    pub username: String,
    pub imap: Endpoint,
    pub smtp: Endpoint,
    pub starttls: bool,
    pub plain: bool,
    pub aliases: Vec<(String, String)>,
}

impl MailSettings {
    /// The settings as JSON, in the order the JavaScript builds them.
    pub fn to_value(&self) -> Value {
        let endpoint = |value: &Endpoint| json!({ "host": value.host, "port": value.port });
        let aliases: Map = self.aliases.iter().map(|(role, name)| (role.clone(), Value::from(name.as_str()))).collect();
        json!({
            "provider": self.provider, "email": self.email, "username": self.username,
            "imap": endpoint(&self.imap), "smtp": endpoint(&self.smtp),
            "starttls": self.starttls, "plain": self.plain, "aliases": aliases,
        })
    }
}

/// The account's settings as a person gives them, checked: `provider`, `email`, and for "other"
/// `imap` and `smtp` as `host:port`, with `starttls` for SMTP on 587.
pub fn mail_settings(input: &Value) -> Result<MailSettings> {
    let Some(preset) = input.at("provider").as_str().and_then(provider) else { refuse!("Choose your mail provider.") };
    let text = |key: &str| if input.has(key) && !input.at(key).is_null() { js::trim(&js::string(input.at(key))).to_owned() } else { String::new() };
    let email = text("email");
    if !EMAIL.is_match(&email) {
        refuse!("Enter the email address of the account.");
    }
    let username = Some(text("username")).filter(|name| !name.is_empty()).unwrap_or_else(|| email.clone());
    if js::len(&username) > 254 || username.contains(['\0', '\r', '\n', '"']) {
        refuse!("That username can't be used.");
    }
    let given = |key: &str| if input.at(key).is_null() { String::new() } else { js::string(input.at(key)) };
    let imap = endpoint(&preset.imap.map_or_else(|| given("imap"), str::to_owned), 993, "IMAP")?;
    let smtp = endpoint(&preset.smtp.map_or_else(|| given("smtp"), str::to_owned), 465, "SMTP")?;
    let starttls = preset.starttls.unwrap_or_else(|| input.at("starttls").as_bool() == Some(true) || smtp.port == 587);
    let aliases = preset.aliases.iter().map(|(role, name)| ((*role).to_owned(), (*name).to_owned())).collect();
    Ok(MailSettings { provider: preset.id, email, username, imap, smtp, starttls, plain: preset.plain, aliases })
}

/// The TOML of one account. The password is read by running the program in `password_command`.
pub fn account_toml(settings: &MailSettings, password_command: &[String]) -> String {
    let scheme = |kind: &str, tls: bool| {
        if settings.plain {
            format!("{kind}://")
        } else if tls {
            format!("{kind}s://")
        } else {
            format!("{kind}://")
        }
    };
    let command = format!("[{}]", password_command.iter().map(|word| toml_string(word)).collect::<Vec<_>>().join(", "));
    let mut lines = vec![
        "[accounts.mail]".to_owned(),
        "default = true".to_owned(),
        format!("email = {}", toml_string(&settings.email)),
        format!("imap.server = {}", toml_string(&format!("{}{}:{}", scheme("imap", true), settings.imap.host, settings.imap.port))),
        format!("imap.sasl.plain.username = {}", toml_string(&settings.username)),
        format!("imap.sasl.plain.password.command = {command}"),
        format!("smtp.server = {}", toml_string(&format!("{}{}:{}", scheme("smtp", !settings.starttls), settings.smtp.host, settings.smtp.port))),
    ];
    if settings.starttls && !settings.plain {
        lines.push("smtp.starttls = true".to_owned());
    }
    lines.push(format!("smtp.sasl.plain.username = {}", toml_string(&settings.username)));
    lines.push(format!("smtp.sasl.plain.password.command = {command}"));
    for (role, name) in &settings.aliases {
        lines.push(format!("mailbox.alias.{role} = {}", toml_string(name)));
    }
    lines.join("\n") + "\n"
}

/// The program that prints the account's password from its environment, word by word. Himalaya runs
/// a command given as a list without a shell. On Windows it is PowerShell reading the same value.
pub fn password_command(platform: &str) -> Vec<String> {
    let words: Vec<String> = if platform == "win32" {
        vec!["powershell.exe".into(), "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), format!("[Console]::Out.Write($env:{PASSWORD_ENV})")]
    } else {
        vec!["/usr/bin/printenv".into(), PASSWORD_ENV.into()]
    };
    words
}

/// What bots may do with an account.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Allows {
    pub read: bool,
    pub organize: bool,
    pub send: bool,
}

/// The arguments of an account's server: the config, then what bots may do.
pub fn server_args(config: &Path, allows: Allows) -> Vec<String> {
    let mut args = vec!["-c".to_owned(), config.to_string_lossy().into_owned(), "mcp".to_owned()];
    if allows.organize {
        args.push("--allow-write".to_owned());
    }
    if allows.send {
        args.push("--allow-send".to_owned());
    }
    args
}

/// What an existing account's server lets bots do, read from its arguments.
pub fn allows_of(args: &[String]) -> Allows {
    Allows { read: true, organize: args.iter().any(|arg| arg == "--allow-write"), send: args.iter().any(|arg| arg == "--allow-send") }
}

/// Where an account's config file goes: in the person's own folder of the data folder.
pub fn config_path(data_dir: &Path, person: &str, server_id: &str) -> PathBuf {
    let who = if person.is_empty() { "owner" } else { person };
    person_root(data_dir, who).join("himalaya").join(format!("{server_id}.toml"))
}

/// Writes an account's config (0600, in a 0700 folder), by way of a file of its own that replaces the old one.
pub fn write_account(path: &Path, toml: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        make_dir(parent)?;
    }
    let staged = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
    let written = write_private(&staged, toml.as_bytes()).and_then(|()| std::fs::rename(&staged, path).map_err(io));
    if written.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    written
}

/// The settings an account was written from, for editing, never a secret.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub provider: &'static str,
    pub email: Option<String>,
    pub username: Option<String>,
    pub imap: Option<String>,
    pub smtp: Option<String>,
    pub starttls: bool,
}

impl Account {
    /// `{ provider, email, username, imap, smtp, starttls }`, absent values as `null`.
    pub fn to_value(&self) -> Value {
        json!({
            "provider": self.provider, "email": self.email, "username": self.username,
            "imap": self.imap, "smtp": self.smtp, "starttls": self.starttls,
        })
    }
}

/// Reads back the settings a config was written from, with servers as `host:port`. The provider is
/// the preset whose servers match, else "other". Nothing when there is no such file.
pub fn read_account(path: &Path) -> Option<Account> {
    let text = String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned();
    Some(account_fields(&text))
}

/// The line starts of a text, the way a multi-line regex sees them: the start and after `\n`, `\r`, `U+2028`, `U+2029`.
fn line_starts(text: &str) -> impl Iterator<Item = usize> + '_ {
    std::iter::once(0).chain(text.char_indices().filter(|(_, c)| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')).map(|(at, c)| at + c.len_utf8()))
}

/// `^key = "([^"]*)"` over the lines of a text: the first line that holds it.
fn pick(text: &str, key: &str) -> Option<String> {
    let prefix = format!("{key} = \"");
    line_starts(text).find_map(|start| {
        let rest = text[start..].strip_prefix(prefix.as_str())?;
        rest.find('"').map(|end| rest[..end].to_owned())
    })
}

fn account_fields(text: &str) -> Account {
    let host_port = |url: Option<String>| {
        url.map(|url| match url.split_once("://") {
            Some((scheme, rest)) if !scheme.is_empty() && scheme.chars().all(|c| c.is_ascii_lowercase()) => rest.to_owned(),
            _ => url,
        })
    };
    let imap = host_port(pick(text, "imap.server"));
    let smtp = host_port(pick(text, "smtp.server"));
    let known = MAIL_PROVIDERS.iter().find(|preset| preset.imap.is_some() && preset.imap == imap.as_deref() && preset.smtp == smtp.as_deref());
    let starttls = line_starts(text).any(|start| {
        let line = &text[start..];
        let end = line.find(['\n', '\r', '\u{2028}', '\u{2029}']).unwrap_or(line.len());
        &line[..end] == "smtp.starttls = true"
    });
    Account {
        provider: known.map_or("other", |preset| preset.id),
        email: pick(text, "email"),
        username: pick(text, "imap.sasl.plain.username"),
        imap,
        smtp,
        starttls,
    }
}

/// Himalaya 3.0.0: `openWorldHint` also marks draft tools that *can* send, depending on the arguments.
/// `"message"`, `"automatic"`, `"implicit"`, or `""` for a tool that does not send.
pub fn himalaya_send_kind(tool: &Value, args: &Value) -> &'static str {
    let name = tool.at("name");
    match name.as_str() {
        Some("message_send") => "message",
        Some("vacation_set") => "automatic",
        Some("message_compose" | "message_reply" | "message_forward" | "message_add") => {
            let sends = ["send", "no-save"].iter().any(|key| args.as_object().is_some_and(|map| map.get(*key).is_some_and(|value| *value != json!(false))));
            if sends { "implicit" } else { "" }
        }
        _ if tool.at("annotations").at("openWorldHint").as_bool() == Some(true) => "implicit",
        _ => "",
    }
}

const ATOM: &str = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DNS_LABEL: &str = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
static MAILBOX: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^{ATOM}(?:\.{ATOM})*@{DNS_LABEL}(?:\.{DNS_LABEL})*$")).expect("a fixed pattern"));
static UNSAFE_TEXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\x{61c}\x{200e}\x{200f}\x{2028}-\x{202e}\x{2066}-\x{2069}]").expect("a fixed pattern"));
static NAMED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[A-Za-z0-9 .'-]+ )?<([^<>]+)>$").expect("a fixed pattern"));
static SMTP_SERVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9.-]+:[0-9]{1,5}$").expect("a fixed pattern"));
static SERVER_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f-]{36}$").expect("a fixed pattern"));
const MAX_REVIEW: usize = 32_000;

/// An unambiguous subset of RFC 5322 mailboxes, so the preview cannot disagree with the SMTP
/// envelope. Groups, comments and quoted local parts cannot be reviewed here.
fn safe_address(value: &str) -> bool {
    let at = value.find('@').map(|index| js::len(&value[..index]));
    js::len(value) <= 254 && at.is_none_or(|at| at <= 64) && MAILBOX.is_match(value)
}

fn trim_ows(value: &str) -> &str {
    value.trim_matches([' ', '\t'])
}

/// The configured account: the address mail is sent from and the server it goes through.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendAccount {
    pub email: String,
    pub smtp: String,
    /// A digest of the whole config, so a changed account is a different one.
    pub key: String,
}

/// The configured account of a Himalaya server, not a sender, label or account identifier supplied
/// by tool arguments. Nothing when the server is not exactly what Botkins itself would have written.
pub fn himalaya_send_account(data_dir: &Path, server: &Value) -> Option<SendAccount> {
    let id = server.at("id");
    let id = id.as_str()?;
    let command = himalaya_path(data_dir, node_platform());
    if !is_himalaya_server(server)
        || server.at("type").as_str() != Some("stdio")
        || server.at("command").as_str() != command.to_str()
        || !SERVER_ID.is_match(id)
    {
        return None;
    }
    let person = server.at("person");
    let person = if person.is_null() { "shared".to_owned() } else { js::string(person) };
    let path = config_path(data_dir, &person, id);
    let args: Vec<String> = server.at("args").as_array()?.iter().map(|arg| arg.as_str().map(str::to_owned)).collect::<Option<_>>()?;
    if args != server_args(&path, allows_of(&args)) {
        return None;
    }
    let text = String::from_utf8_lossy(&std::fs::read(&path).ok()?).into_owned();
    if !text.starts_with("[accounts.mail]\ndefault = true\nemail = ") {
        return None;
    }
    let Account { email, smtp, .. } = account_fields(&text);
    let (email, smtp) = (email?, smtp?);
    if !safe_address(&email) || !SMTP_SERVER.is_match(&smtp) {
        return None;
    }
    Some(SendAccount { email, smtp, key: hex(&Sha256::digest(text.as_bytes())) })
}

/// The exact raw message of a send, ready to be shown and then sent.
#[derive(Clone, Debug, PartialEq)]
pub struct MessageReview {
    /// `{ to?, cc?, bcc? }`, each a list of addresses.
    pub envelope: Value,
    /// What the approval shows: the recipients, how it is filed, and the whole message.
    pub detail: String,
    /// The arguments to send: the same, with the message as one reviewed piece.
    pub args: Value,
}

const INVALID: &str = "Use message-raw with one From and explicit To, Cc or Bcc email addresses that can be reviewed.";

fn addresses(fields: &HashMap<String, String>, field: &str) -> Result<Vec<String>> {
    let mut found = Vec::new();
    for item in fields.get(field).map_or("", String::as_str).split(',') {
        let value = trim_ows(item);
        let address = NAMED.captures(value).and_then(|caps| caps.get(1)).map_or(value, |inner| inner.as_str());
        if !safe_address(address) {
            refuse!("{INVALID}");
        }
        found.push(address.to_owned());
    }
    Ok(found)
}

/// Snapshots the exact raw message and its filing options. Refuses an envelope the host cannot fully show.
pub fn himalaya_message_review(args: &Value, organize: bool) -> Result<MessageReview> {
    let mail = args.at("message-raw");
    let parts: Vec<&str> = match &mail {
        Value::String(text) => vec![text.as_str()],
        Value::Array(items) => items.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    if parts.is_empty() || mail.as_array().is_some_and(|items| items.len() != parts.len()) {
        refuse!("{INVALID}");
    }
    let save = args.at("save");
    let save_refused = args.has("save")
        && (!organize
            || save.as_str().is_none_or(|text| js::trim(text).is_empty() || js::len(text) > 254 || text.contains(['\n', '\t']) || UNSAFE_TEXT.is_match(text)));
    let no_save = args.at("no-save");
    let foreign = args.as_object().is_some_and(|map| map.keys().any(|key| !["message-raw", "save", "no-save"].contains(&key.as_str())));
    if foreign || (args.has("no-save") && !no_save.is_boolean()) || save_refused {
        refuse!("Those Himalaya Mail send options cannot be reviewed.");
    }
    // Matches how Himalaya joins and unescapes a message: send one positional so only the reviewed
    // bytes reach its parser, and let it do the actual decoding once.
    let raw = parts.join(" ");
    let message = raw.replace("\\r", "").replace("\\n", "\r\n").replace("\r\n", "\n");
    if js::len(&message) > MAX_REVIEW || UNSAFE_TEXT.is_match(&message) {
        refuse!("The entire mail message must be readable in the approval. Use a shorter message without control characters.");
    }
    let Some(end) = message.find("\n\n") else { refuse!("{INVALID}") };
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut current: Option<String> = None;
    for line in message[..end].split('\n') {
        if line.starts_with([' ', '\t'])
            && let Some(field) = &current
        {
            if trim_ows(line).is_empty() {
                refuse!("{INVALID}");
            }
            let folded = format!("{} {}", fields.get(field).map_or("", String::as_str), trim_ows(line));
            fields.insert(field.clone(), folded);
            continue;
        }
        let Some((name, value)) = line.split_once(':') else { refuse!("{INVALID}") };
        let mut chars = name.chars();
        let lead = chars.next().is_some_and(|c| c.is_ascii_alphanumeric());
        if !lead || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
            refuse!("{INVALID}");
        }
        let field = name.to_ascii_lowercase();
        if field.starts_with("resent-") || (fields.contains_key(&field) && ["from", "to", "cc", "bcc"].contains(&field.as_str())) {
            refuse!("{INVALID}");
        }
        fields.insert(field.clone(), trim_ows(value).to_owned());
        current = Some(field);
    }
    if addresses(&fields, "from")?.len() != 1 {
        refuse!("{INVALID}");
    }
    // The policy and the review must see exactly the same envelope, including blind copies.
    let mut envelope = Map::new();
    let mut recipients = Vec::new();
    for field in ["To", "Cc", "Bcc"] {
        let key = field.to_lowercase();
        if fields.get(&key).is_none_or(String::is_empty) {
            continue;
        }
        let found = addresses(&fields, &key)?;
        recipients.push(format!("{field}: {}", found.join(", ")));
        envelope.insert(key, Value::from(found));
    }
    if recipients.is_empty() {
        refuse!("{INVALID}");
    }
    let filing = if args.has("save") {
        format!("\nSave sent copy to: {}", js::string(save))
    } else if args.truthy("no-save") {
        "\nDo not save a sent copy.".to_owned()
    } else {
        String::new()
    };
    let mut sent = args.as_object().cloned().unwrap_or_default();
    sent.insert("message-raw".to_owned(), json!([raw]));
    Ok(MessageReview {
        envelope: Value::Object(envelope),
        detail: format!("{}{filing}\n\nMessage:\n{message}", recipients.join("\n")),
        args: Value::Object(sent),
    })
}
