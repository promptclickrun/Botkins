//! What wraps the keys of the vault and the phone link at rest (`desktop/desktop/host/keystore.mjs`,
//! and the key handling of `desktop/desktop/keychain.mjs`).
//!
//! Both keys are 32 bytes, kept in the data folder wrapped with AES-256-GCM under one more key, the
//! host key. Where the host key comes from decides what a copy of the data folder is worth to someone
//! who has nothing else:
//!
//! - **systemd**: the service's unit hands it over as a credential, a file named `botkins-key` in
//!   `$CREDENTIALS_DIRECTORY` that only this service can read, and only while it runs.
//! - **keychain**: macOS: a generic password in the keychain of the person the service runs as, read
//!   and written with `/usr/bin/security`.
//! - **file**: a key file, `<data>/host.key` unless `BOTKINS_KEY_FILE` names another, readable by the
//!   service's user only.
//!
//! This keeps the secrets of a copy of the data folder that left the computer without the host key
//! (a backup, a disk image, a folder synced by mistake). With "file" in the data folder, the wrapping
//! only keeps a secret out of a casual read of one file. It does not protect against someone who is
//! root on the running computer or who runs code as the service's user.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use bk_base::{Json, Result, Value, js, json::truthy, refuse};
use sha2::{Digest, Sha256};
use tokio::{io::AsyncWriteExt, process::Command};
use zeroize::Zeroizing;

use crate::{
    encoding::{b64, open_aes, seal_aes, unb64},
    secret::{Key, Secret},
};

/// The name of the credential the unit hands over.
pub const CREDENTIAL: &str = "botkins-key";
pub const KEYCHAIN_SERVICE: &str = "Botkins Terminal Host";
/// The places a host key may come from.
pub const SOURCES: [&str; 4] = ["auto", "systemd", "keychain", "file"];
const PREFIX: &str = "bk1.";
const PROBE: &str = "botkins-host-key";
/// The name the app had before, and the keychain entry it made.
pub const LEGACY_NAME: &str = "Commander";

/// What wraps a key at rest: the operating system's secret storage, or the host key.
pub trait KeyStore: Send + Sync {
    /// The text, wrapped. Fails when the storage doesn't answer.
    fn wrap(&self, text: &str) -> Result<String>;
    /// What a wrapping holds, or nothing when this storage can't open it.
    fn unwrap(&self, wrapped: &str) -> Option<Secret>;
    /// Whether the wrapping can be opened only by the app's earlier keychain entry. The vault keeps
    /// such a wrapping as it is, so an earlier version still opens the vault.
    fn earlier(&self, _wrapped: &str) -> bool {
        false
    }
}

/// A 32-byte key from what a key file or credential holds: the bytes themselves, base64 or hex.
pub fn key_from(bytes: &[u8]) -> Option<Key> {
    if let Some(key) = Key::from_slice(bytes) {
        return Some(key);
    }
    let text = String::from_utf8_lossy(bytes);
    let text = js::trim(&text);
    if text.len() == 64 && text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        let mut key = [0u8; 32];
        for (index, pair) in text.as_bytes().chunks(2).enumerate() {
            key[index] = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
        }
        return Some(Key::new(key));
    }
    if is_base64_key_text(text) {
        return Key::from_slice(&unb64(text));
    }
    None
}

/// `/^[A-Za-z0-9+/_-]{43}=?$/`: the text of a 32-byte key in base64.
fn is_base64_key_text(text: &str) -> bool {
    let body = text.strip_suffix('=').unwrap_or(text);
    body.len() == 43 && body.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'_' | b'-'))
}

/// Wraps and opens text under a 32-byte key: `bk1.` and base64 of nonce, tag and cipher text.
pub struct Sealer(Key);

impl Sealer {
    pub fn new(key: Key) -> Self {
        Self(key)
    }
}

impl std::fmt::Debug for Sealer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sealer(…)")
    }
}

impl KeyStore for Sealer {
    fn wrap(&self, text: &str) -> Result<String> {
        let nonce = bk_base::random_bytes::<12>();
        let sealed = seal_aes(self.0.bytes(), &nonce, text.as_bytes(), &[]);
        let (data, tag) = sealed.split_at(sealed.len() - 16);
        let mut bytes = Vec::with_capacity(sealed.len() + 12);
        bytes.extend_from_slice(&nonce);
        bytes.extend_from_slice(tag);
        bytes.extend_from_slice(data);
        Ok(format!("{PREFIX}{}", b64(&bytes)))
    }

    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        let bytes = unb64(wrapped.strip_prefix(PREFIX)?);
        if bytes.len() < 28 {
            return None;
        }
        // The cipher takes the tag after the text; the file keeps it before.
        let mut sealed = Zeroizing::new(bytes[28..].to_vec());
        sealed.extend_from_slice(&bytes[12..28]);
        let plain = open_aes(self.0.bytes(), &bytes[..12], &sealed, &[])?;
        // A text that isn't UTF-8 is read with replacements, as `toString("utf8")` does.
        Some(Secret::new(String::from_utf8_lossy(&plain).into_owned()))
    }
}

/// What `/usr/bin/security` answered.
#[derive(Clone, Debug)]
pub struct SecurityAnswer {
    pub ok: bool,
    /// The exit code, or what Node says instead of one ("ENOENT", "null").
    pub code: String,
    pub out: Secret,
}

/// Runs `/usr/bin/security`. `input` goes to its standard input, so a key is never on a command line.
pub trait Security: Send + Sync {
    fn run(&self, args: &[String], input: &str) -> impl Future<Output = SecurityAnswer> + Send;
}

/// The real tool.
pub struct SystemSecurity;

impl Security for SystemSecurity {
    async fn run(&self, args: &[String], input: &str) -> SecurityAnswer {
        let failed = |code: &str| SecurityAnswer { ok: false, code: code.to_owned(), out: Secret::default() };
        let mut command = Command::new("/usr/bin/security");
        command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => return failed(if error.kind() == std::io::ErrorKind::NotFound { "ENOENT" } else { "null" }),
        };
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes()).await;
        }
        match tokio::time::timeout(Duration::from_secs(15), child.wait_with_output()).await {
            Ok(Ok(output)) => {
                let out = Secret::new(String::from_utf8_lossy(&output.stdout).into_owned());
                match output.status.code() {
                    Some(0) => SecurityAnswer { ok: true, code: String::new(), out },
                    Some(code) => SecurityAnswer { ok: false, code: code.to_string(), out },
                    None => SecurityAnswer { ok: false, code: "null".into(), out },
                }
            }
            _ => failed("null"),
        }
    }
}

/// The keychain account a data folder's key is kept under, so two data folders never share one.
pub fn keychain_account(data_dir: &Path) -> String {
    let real = bk_base::os::realpath(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let digest = Sha256::digest(real.to_string_lossy().as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("host-key-{}", &hex[..16])
}

async fn from_keychain(data_dir: &Path, security: &impl Security, create: bool) -> Result<Key> {
    let account = keychain_account(data_dir);
    let find = ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", &account, "-w"].map(String::from);
    let found = security.run(&find, "").await;
    if found.ok {
        let Some(key) = key_from(found.out.expose().as_bytes()) else { refuse!("The keychain entry “{KEYCHAIN_SERVICE}” doesn't hold a host key.") };
        return Ok(key);
    }
    // 44: there is no such entry. Anything else (a locked keychain, no session to ask) is said as it is.
    if found.code != "44" {
        refuse!(
            "The keychain didn't answer (security exited with {}). Unlock the login keychain of the person this service runs as, or choose a key file with BOTKINS_KEY_FILE.",
            found.code
        );
    }
    if !create {
        refuse!("The host key is missing from the keychain (“{KEYCHAIN_SERVICE}”), so this data folder's secrets can't be opened.");
    }
    let key = Key::random();
    // Through `security -i`, which reads commands from its input: the key is never an argument a
    // process list could show. -U updates an entry that appeared meanwhile.
    let command =
        Zeroizing::new(format!("add-generic-password -U -s \"{KEYCHAIN_SERVICE}\" -a \"{account}\" -D \"Botkins host key\" -w \"{}\"\n", b64(key.bytes())));
    let added = security.run(&["-i".to_owned()], &command).await;
    let check = if added.ok { security.run(&find, "").await } else { added };
    if !check.ok || !key_from(check.out.expose().as_bytes()).is_some_and(|stored| stored == key) {
        refuse!("The keychain wouldn't keep the host key. Unlock the login keychain, or choose a key file with BOTKINS_KEY_FILE.");
    }
    Ok(key)
}

fn from_file(file: &Path, create: bool) -> Result<Key> {
    if file.exists() {
        let bytes = Zeroizing::new(fs::read(file)?);
        let Some(key) = key_from(&bytes) else { refuse!("The key file {} doesn't hold a 32-byte key.", file.display()) };
        return Ok(key);
    }
    if !create {
        refuse!("The key file {} is missing, so this data folder's secrets can't be opened.", file.display());
    }
    let key = Key::random();
    if let Some(parent) = file.parent() {
        make_private_dir(parent)?;
    }
    // Never over a key that appeared meanwhile.
    let mut out = create_new_private(file)?;
    out.write_all(format!("{}\n", b64(key.bytes())).as_bytes())?;
    Ok(key)
}

pub(crate) fn make_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

pub(crate) fn create_new_private(file: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)
}

/// How a data folder's key store is opened.
#[derive(Clone, Debug)]
pub struct OpenOptions {
    /// The workspace's data folder. `<data>/keystore.json` remembers where the key came from and a
    /// small text wrapped with it, so a later start with another key says so in one sentence instead
    /// of quietly locking the vault and the phone link.
    pub data_dir: PathBuf,
    /// "auto" (the unit's credential when there is one, else the keychain on macOS, else a key
    /// file), or one of "systemd", "keychain", "file".
    pub source: String,
    /// The key file for "file": this, else `BOTKINS_KEY_FILE`, else `<data>/host.key`.
    pub key_file: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    /// "darwin", "linux" or "win32".
    pub platform: String,
}

impl OpenOptions {
    /// This process's environment and platform.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            source: "auto".into(),
            key_file: None,
            env: std::env::vars().collect(),
            platform: crate::tools::this_platform().into(),
        }
    }
}

/// The host's key store: what wraps the keys, and where the host key is kept.
#[derive(Debug)]
pub struct HostKeyStore {
    sealer: Sealer,
    /// "systemd", "keychain" or "file".
    pub source: String,
    /// Where the key is kept, in words, for `botkins doctor`.
    pub location: String,
}

impl KeyStore for HostKeyStore {
    fn wrap(&self, text: &str) -> Result<String> {
        self.sealer.wrap(text)
    }
    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        self.sealer.unwrap(wrapped)
    }
}

/// Opens the host's key store for a data folder.
pub async fn open_key_store(options: &OpenOptions, security: &impl Security) -> Result<HostKeyStore> {
    if !SOURCES.contains(&options.source.as_str()) {
        refuse!("A key source is one of: {}.", SOURCES.join(", "));
    }
    make_private_dir(&options.data_dir)?;
    let marker = options.data_dir.join("keystore.json");
    let saved: Value = fs::read_to_string(&marker).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null);
    let env = |name: &str| options.env.get(name).filter(|value| !value.is_empty());
    let credential = env("CREDENTIALS_DIRECTORY").map(|dir| Path::new(dir).join(CREDENTIAL));
    let file = options
        .key_file
        .clone()
        .filter(|file| !file.as_os_str().is_empty())
        .or_else(|| env("BOTKINS_KEY_FILE").map(PathBuf::from))
        .unwrap_or_else(|| options.data_dir.join("host.key"));
    let saved_source = saved.text("source").filter(|source| SOURCES.contains(source) && *source != "auto");
    let mut chosen = options.source.clone();
    if chosen == "auto" {
        chosen = if credential.as_ref().is_some_and(|credential| credential.exists()) {
            "systemd".into()
        // A key file named on purpose wins over the keychain; so does the store this folder already uses.
        } else if options.key_file.as_ref().is_some_and(|file| !file.as_os_str().is_empty()) || env("BOTKINS_KEY_FILE").is_some() {
            "file".into()
        } else if let Some(source) = saved_source {
            source.to_owned()
        } else if options.platform == "darwin" {
            "keychain".into()
        } else {
            "file".into()
        };
    }
    // A new key is made only for a folder that has none yet: never for one whose secrets an earlier key wrapped.
    let create = !truthy(&saved);
    let (key, location) = match chosen.as_str() {
        "systemd" => {
            let Some(credential) = credential.filter(|credential| credential.exists()) else {
                refuse!(
                    "The service's unit didn't hand over the host key (the credential “{CREDENTIAL}”). Run `botkins service install` again, or start the service with systemd."
                )
            };
            let bytes = Zeroizing::new(fs::read(credential)?);
            let Some(key) = key_from(&bytes) else { refuse!("The credential “{CREDENTIAL}” doesn't hold a 32-byte key.") };
            (key, "systemd credential".to_owned())
        }
        "keychain" => {
            if options.platform != "darwin" {
                refuse!("The keychain is a macOS key source.");
            }
            (from_keychain(&options.data_dir, security, create).await?, format!("macOS keychain (“{KEYCHAIN_SERVICE}”)"))
        }
        _ => (from_file(&file, create)?, format!("key file {}", file.display())),
    };
    let seal = Sealer::new(key);
    if truthy(&saved) {
        let probe = saved.text("probe").and_then(|probe| seal.unwrap(probe));
        if probe.as_ref().map(Secret::expose) != Some(PROBE) {
            refuse!(
                "The host key from the {location} is not the one this data folder's secrets were wrapped with ({}). Put the earlier key back, or move {} aside to start with new secrets.",
                saved.text("source").unwrap_or("unknown"),
                marker.display()
            );
        }
    }
    if !truthy(&saved) || saved.text("source") != Some(chosen.as_str()) {
        let probe = match saved.text("probe") {
            Some(probe) => probe.to_owned(),
            None => seal.wrap(PROBE)?,
        };
        let body = format!("{}\n", js::stringify(&bk_base::json!({ "version": 1, "source": chosen, "probe": probe })));
        let mut temp = marker.clone().into_os_string();
        temp.push(".tmp");
        let temp = PathBuf::from(temp);
        write_private(&temp, body.as_bytes())?;
        fs::rename(&temp, &marker)?;
    }
    Ok(HostKeyStore { sealer: seal, source: chosen, location })
}

/// `writeFileSync(file, data, { mode: 0o600 })`: the mode counts for a file that is made.
pub(crate) fn write_private(file: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(data)
}

// ── The earlier keychain entry (desktop/desktop/keychain.mjs) ─────────────────────────────────

/// True for the text of a 32-byte key in base64, which is what both wrapped keys are.
pub fn is_key(text: &str) -> bool {
    is_base64_key_text(text) && unb64(text).len() == 32
}

/// The wrapped keys in a data folder that `unwrap` can't open. An unwrap that gives something that
/// is no key counts as locked too: the wrong keychain entry now and then "decrypts" into junk.
pub fn locked_keys(data_dir: &Path, unwrap: impl Fn(&str) -> Option<Secret>) -> Vec<String> {
    let opens = |data: &Value| data.as_str().is_some_and(|data| unwrap(data).is_some_and(|text| is_key(text.expose())));
    let json = |file: PathBuf| fs::read_to_string(file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let mut locked = Vec::new();
    if let Some(vault) = json(data_dir.join("vault.json")) {
        let key = vault.at("key");
        if key.text("by") == Some("os")
            && let Some(data) = key.text("data")
            && !opens(key.at("botkins"))
            && !opens(key.at("data"))
        {
            locked.push(data.to_owned());
        }
    }
    if let Some(link) = json(data_dir.join("link").join("link.json"))
        && link.yes("wrapped")
        && let Some(private_key) = link.text("privateKey")
        && !opens(link.at("privateKey"))
    {
        locked.push(private_key.to_owned());
    }
    locked
}

/// Whether this Mac's keychain has the entry the app used under its earlier name. Asks the person nothing.
pub fn has_earlier_keychain(platform: &str, name: &str) -> bool {
    if platform != "darwin" {
        return false;
    }
    let Ok(mut child) = std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", &format!("{name} Safe Storage")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let started = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if started.elapsed() < Duration::from_secs(5) => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// The key store the vault and the phone link use: this app's keychain entry, and what the earlier
/// entry opened for this run.
pub struct EarlierKeyStore {
    own: Arc<dyn KeyStore>,
    opened: HashMap<String, Secret>,
}

impl EarlierKeyStore {
    /// `opened` maps a wrapped key to what the earlier keychain entry opened it to.
    pub fn new(own: Arc<dyn KeyStore>, opened: HashMap<String, Secret>) -> Self {
        Self { own, opened }
    }
}

impl KeyStore for EarlierKeyStore {
    fn wrap(&self, text: &str) -> Result<String> {
        self.own.wrap(text)
    }
    /// What the earlier entry opened wins: it was only asked about wrappings this app's entry
    /// couldn't open into a key, and this app's entry may still turn one of those into junk.
    fn unwrap(&self, wrapped: &str) -> Option<Secret> {
        self.opened.get(wrapped).cloned().or_else(|| self.own.unwrap(wrapped))
    }
    fn earlier(&self, wrapped: &str) -> bool {
        self.opened.contains_key(wrapped)
    }
}
