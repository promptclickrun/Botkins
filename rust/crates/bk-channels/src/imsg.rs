//! What the `imsg` program can do on this Mac, and how to run it.
//!
//! Follows desktop/desktop/imsg-capabilities.mjs (the status of imsg, its two tiers, which command
//! works with which selectors) and, from desktop/desktop/mactools.mjs, finding and launching the
//! program: `findImsgProgram`, `launchProgram`, `option` and the two sentences people read when
//! imsg is missing or Messages can't be read.
//!
//! imsg has two tiers. Basic works on any Mac: it reads `~/Library/Messages/chat.db` and sends through
//! AppleScript. Advanced needs System Integrity Protection off and Messages started with `imsg launch`.
//! A bot, a channel or another host is offered only the commands this tier supports.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Json, Map, Value, js, json, json::number, now_ms};
use bk_core::BoxFuture;
use futures_util::FutureExt as _;
use parking_lot::Mutex;
use regex::Regex;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

/// How to install imsg, in the words of the sentence below.
pub const IMSG_INSTALL_COMMAND: &str = "brew install steipete/tap/imsg";
pub const IMSG_INSTALL_URL: &str = "https://github.com/openclaw/imsg";

/// What a person is told when imsg isn't on the computer.
pub static IMSG_MISSING: LazyLock<String> = LazyLock::new(|| {
    format!(
        "iMessage needs the imsg program, and it isn't installed on this computer. The person can install it with: {IMSG_INSTALL_COMMAND} ({IMSG_INSTALL_URL})"
    )
});

/// What a person is told when Messages can't be read yet.
pub const NO_DISK_ACCESS: &str = "Botkins isn't allowed to read Messages yet. The person needs to switch on Full Disk Access for Botkins in System Settings › Privacy & Security, then you can try again.";

/// What the commands that need no bridge are: no SIP change, no `imsg launch`.
pub const BASIC_COMMANDS: [&str; 13] = [
    "chats",
    "group",
    "history",
    "watch",
    "send",
    "react",
    "search",
    "stats",
    "scheduled",
    "chat-background status",
    "account --local",
    "whois --local",
    "nickname --local",
];

/// The selectors a bridge command needs: all of `all`, and at least one of `any`.
#[derive(Clone, Copy, Debug)]
pub struct Need {
    pub all: &'static [&'static str],
    pub any: &'static [&'static str],
}

const fn all(all: &'static [&'static str]) -> Need {
    Need { all, any: &[] }
}

/// The bridge commands and the selectors each needs, in the order imsg lists them.
pub const ADVANCED_COMMANDS: [(&str, Need); 33] = [
    ("tapback", all(&["sendReaction"])),
    ("tapback --emoji", all(&["emojiTapbackMessage"])),
    ("poll send", all(&["pollPayloadMessage"])),
    ("poll vote", all(&["pollVoteMessage"])),
    ("poll unvote", all(&["pollVoteMessage"])),
    ("send-rich", all(&["sendMessage"])),
    ("send-rich --url", all(&["sendMessage", "urlPreviewMessage"])),
    ("send-multipart", all(&["sendMultipart"])),
    ("send-attachment", all(&["sendAttachment"])),
    ("send-sticker", all(&["stickerSend"])),
    ("send-sticker --attach-to", all(&["stickerSend", "stickerAttach"])),
    ("send-sticker --reply-to", all(&["stickerSend", "stickerReplyTo"])),
    ("edit", Need { all: &[], any: &["editMessage", "editMessageItem", "editMessageItemTranslation"] }),
    ("unsend", all(&["retractMessagePart"])),
    ("delete-message", all(&["deleteMessage"])),
    ("notify-anyways", all(&["notifyAnyways"])),
    ("typing", all(&["typing"])),
    ("read", all(&["read"])),
    ("chat-mark", all(&["markChatUnread"])),
    ("chat-create", all(&["createChat"])),
    ("chat-name", all(&["setDisplayName"])),
    ("chat-photo", all(&["updateGroupPhoto"])),
    ("chat-add-member", all(&["addParticipant"])),
    ("chat-remove-member", all(&["removeParticipant"])),
    ("chat-leave", all(&["leaveChat"])),
    ("chat-delete", Need { all: &[], any: &["deleteChat", "deleteChatRecoverable", "removeChat"] }),
    ("account", all(&[])),
    ("whois", all(&["checkIMessageAvailability"])),
    ("nickname", all(&["nicknameLookup"])),
    ("name-photo status", all(&["namePhotoShouldOffer"])),
    ("name-photo share", all(&["namePhotoShare"])),
    ("name-photo set", all(&["namePhotoSet"])),
    ("watch --bb-events", all(&[])),
];

fn need_of(command: &str) -> Option<Need> {
    ADVANCED_COMMANDS.iter().find(|(name, _)| *name == command).map(|(_, need)| *need)
}

/// The status of a Mac where imsg couldn't be asked: Basic, with the reason.
pub fn unknown_status(reason: &str) -> Value {
    json!({"known": false, "tier": "basic", "reason": reason, "sip": "unknown", "basic": false, "bridge": {"connected": false}, "selectors": null, "version": ""})
}

/// `imsg status --json`, or its text report, as one object. Anything it can't read is Basic, never Advanced.
pub fn parse_imsg_status(output: &str) -> Value {
    let text = js::trim(output);
    if text.is_empty() {
        return unknown_status("no_answer");
    }
    let first = text.split('\n').find(|line| js::trim(line).starts_with('{')).unwrap_or(text);
    match serde_json::from_str::<Value>(first) {
        Ok(raw) if raw.is_object() || raw.is_array() => from_json(&raw),
        _ => from_text(text),
    }
}

fn from_json(raw: &Value) -> Value {
    let sip = raw.text("sip").map_or_else(|| "unknown".to_owned(), str::to_lowercase);
    let selectors =
        raw.object("selectors").map(|map| map.iter().filter(|(_, value)| value.is_boolean()).map(|(key, value)| (key.clone(), value.clone())).collect::<Map>());
    let version = js::to_number(raw.at("bridge_version"));
    let mut status = Parts {
        version: raw.text("version").unwrap_or_default().to_owned(),
        sip,
        basic: raw.flag("basic_features").unwrap_or(true),
        connected: raw.flag("advanced_features") == Some(true),
        bridge_version: version.is_finite().then_some(version),
        helper_version: raw.text("helper_version").map(str::to_owned),
        selectors,
        message: raw.text("message").unwrap_or_default().to_owned(),
    }
    .finish();
    if raw.list("rpc_methods").iter().any(|method| method == "send.tracked") && status.at("selectors").yes("clientMessageGuidReservation") {
        status["trackedSend"] = json!(true);
    }
    status
}

struct Parts {
    version: String,
    sip: String,
    basic: bool,
    connected: bool,
    bridge_version: Option<f64>,
    helper_version: Option<String>,
    selectors: Option<Map>,
    message: String,
}

impl Parts {
    fn finish(self) -> Value {
        // The bridge can't be there with SIP on, whatever a stale answer says.
        let live = self.connected && self.sip != "enabled";
        let reason = if live {
            "bridge_connected"
        } else if self.sip == "enabled" {
            "sip_enabled"
        } else if self.sip == "disabled" {
            "bridge_inactive"
        } else {
            "unknown"
        };
        let mut bridge = Map::new();
        bridge.insert("connected".into(), Value::Bool(live));
        if let Some(version) = self.bridge_version.filter(|version| *version != 0.0) {
            bridge.insert("version".into(), number(version));
        }
        if let Some(helper) = self.helper_version.filter(|helper| !helper.is_empty()) {
            bridge.insert("helperVersion".into(), Value::String(helper));
        }
        let mut out = Map::new();
        out.insert("known".into(), Value::Bool(true));
        out.insert("version".into(), Value::String(self.version));
        out.insert("sip".into(), Value::String(self.sip));
        out.insert("basic".into(), Value::Bool(self.basic));
        out.insert("tier".into(), Value::String(if live { "advanced" } else { "basic" }.into()));
        out.insert("reason".into(), Value::String(reason.into()));
        out.insert("bridge".into(), Value::Object(bridge));
        out.insert("selectors".into(), if live { self.selectors.map_or(Value::Null, Value::Object) } else { Value::Null });
        if !self.message.is_empty() {
            out.insert("message".into(), Value::String(self.message));
        }
        Value::Object(out)
    }
}

/// The lines under a heading of the text report, up to the next line that is not indented.
fn section(text: &str, title: &str) -> String {
    let Ok(heading) = Regex::new(&format!("(?mi)^{title}")) else { return String::new() };
    let Some(found) = heading.find(text) else { return String::new() };
    let mut lines = Vec::new();
    for line in text[found.start()..].split('\n').skip(1) {
        if !js::trim(line).is_empty() && !line.starts_with(js::is_space) {
            break;
        }
        lines.push(line);
    }
    lines.join("\n")
}

const SPACE: &str = "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

static SELECTOR_LINE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("^[{SPACE}]+([A-Za-z][A-Za-z0-9_]*):[{SPACE}]*(✓|✗|yes|no|true|false)[{SPACE}]*$")).expect("a fixed pattern"));
static BRIDGE_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)bridge version:[\s]*v?([0-9]+)").expect("a fixed pattern"));
static HELPER_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("(?i)helper dylib version:[{SPACE}]*([^{SPACE}]+)")).expect("a fixed pattern"));

/// The text report, for an imsg without --json on status.
fn from_text(text: &str) -> Value {
    let first_line = |title: &str| section(text, title).trim_matches(js::is_space).split('\n').next().map(|line| js::trim(line).to_owned()).unwrap_or_default();
    let sip_line = {
        let line = first_line("System Integrity Protection");
        if line.is_empty() { "unknown".to_owned() } else { line.to_lowercase() }
    };
    let advanced = section(text, "Advanced features");
    let mut selectors = Map::new();
    for line in advanced.split('\n') {
        if let Some(found) = SELECTOR_LINE.captures(line) {
            let on = ["✓", "yes", "true"].iter().any(|word| found[2].contains(word));
            selectors.insert(found[1].to_owned(), Value::Bool(on));
        }
    }
    let basic_section = section(text, "Basic features").to_lowercase();
    let bridge = BRIDGE_VERSION.captures(&advanced).and_then(|found| found[1].parse::<f64>().ok()).filter(|version| *version != 0.0);
    Parts {
        version: first_line("Version"),
        sip: if sip_line.contains("disabled") {
            "disabled"
        } else if sip_line.contains("enabled") {
            "enabled"
        } else {
            "unknown"
        }
        .to_owned(),
        basic: basic_section.contains("available") && !(basic_section.contains("not available") || basic_section.contains("unavailable")),
        connected: advanced.to_lowercase().contains("bridge connected"),
        bridge_version: bridge,
        helper_version: HELPER_VERSION.captures(&advanced).map(|found| found[1].to_owned()),
        selectors: if selectors.is_empty() { None } else { Some(selectors) },
        message: String::new(),
    }
    .finish()
}

/// Whether one bridge command works with these selectors. A bridge that lists none (an older imsg) is trusted.
pub fn selectors_allow(need: Option<Need>, selectors: Option<&Map>) -> bool {
    let Some(need) = need else { return false };
    let Some(selectors) = selectors else { return true };
    let has = |name: &&str| selectors.get(*name) == Some(&Value::Bool(true));
    need.all.iter().all(has) && (need.any.is_empty() || need.any.iter().any(has))
}

/// Whether `command` works on a Mac with this status.
pub fn supports(status: &Value, command: &str) -> bool {
    if BASIC_COMMANDS.contains(&command) {
        return status.flag("basic") != Some(false);
    }
    if status.text("tier") != Some("advanced") {
        return false;
    }
    selectors_allow(need_of(command), status.object("selectors"))
}

/// What this Mac can do, for a host's capability document, a page or a skill: the tier, the commands
/// that work, and the bridge commands that this build of Messages lacks, with the selector that is missing.
pub fn describe_capabilities(status: Option<&Value>) -> Value {
    let unknown = unknown_status("unknown");
    // A null status is no status, as with `??` in the JavaScript.
    let s = status.filter(|status| !status.is_null()).unwrap_or(&unknown);
    let mut commands: Vec<Value> = BASIC_COMMANDS.iter().filter(|command| supports(s, command)).map(|command| json!(command)).collect();
    let mut unavailable = Vec::new();
    let advanced = s.text("tier") == Some("advanced");
    if advanced {
        for (command, need) in &ADVANCED_COMMANDS {
            if selectors_allow(Some(*need), s.object("selectors")) {
                commands.push(json!(command));
            } else {
                let missing: Vec<Value> =
                    need.all.iter().chain(need.any).filter(|name| s.at("selectors").at(name) != &Value::Bool(true)).map(|name| json!(name)).collect();
                unavailable.push(json!({"command": command, "missing": missing}));
            }
        }
    }
    let mut out = Map::new();
    out.insert("tier".into(), s.at("tier").clone());
    out.insert("reason".into(), s.at("reason").clone());
    out.insert("sip".into(), s.at("sip").clone());
    out.insert("bridge".into(), s.at("bridge").clone());
    if json::truthy(s.at("version")) {
        out.insert("version".into(), s.at("version").clone());
    }
    out.insert("commands".into(), Value::Array(commands));
    if !unavailable.is_empty() {
        out.insert("unavailable".into(), Value::Array(unavailable));
    }
    if !advanced {
        out.insert("setup".into(), Value::String(setup_hint(s)));
    }
    Value::Object(out)
}

/// One sentence on how to reach Advanced from here.
pub fn setup_hint(status: &Value) -> String {
    match status.text("reason") {
        Some("sip_enabled") => "Advanced iMessage features (tapbacks on a chosen message, effects, polls, edit, unsend, typing, read receipts) need System Integrity Protection off and `imsg launch`. Basic sending, reading and searching work as they are.".into(),
        Some("bridge_inactive") => "SIP is off, but the IMCore bridge isn't running. Run `imsg launch` (or `imsg launch --install-agent` to keep it running after login).".into(),
        _ => "Run `imsg status` to see which iMessage features this Mac has.".into(),
    }
}

/// An imsg option. A value that starts with a dash is joined to its name, so it can't be mistaken for another option.
pub fn option(name: &str, value: &str) -> Vec<String> {
    if value.starts_with('-') { vec![format!("{name}={value}")] } else { vec![name.to_owned(), value.to_owned()] }
}

/// How a run of a program ended.
#[derive(Clone, Debug, Default)]
pub struct Run {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub missing: bool,
    pub timed_out: bool,
    pub too_big: bool,
}

/// The imsg program on this computer: finding it and running it. Tests put a made-up one in.
pub trait Imsg: Send + Sync {
    /// Where the program is, when it is.
    fn find(&self) -> Option<String>;
    /// Runs it with an argument list (no shell) and never waits on its input.
    fn launch(&self, file: &str, args: Vec<String>, timeout: Duration) -> BoxFuture<Run>;

    /// A disposable RPC child. Only this request owns its stdin, stdout and request ID.
    fn rpc(&self, file: &str, request: Value, timeout: Duration) -> BoxFuture<Run> {
        let file = file.to_owned();
        Box::pin(async move { launch_with_input(&file, &["rpc".into()], Some(format!("{request}\n")), timeout).await })
    }
}

const MAX_OUTPUT: u64 = 8 * 1024 * 1024;

/// The real program, on a Mac.
#[derive(Clone, Copy, Debug, Default)]
pub struct System;

impl System {
    /// The imsg program: on PATH first, then where Homebrew puts it (an app started from the Dock has a short PATH).
    pub fn find_in(path: Option<&str>) -> Option<String> {
        let mut folders: Vec<PathBuf> =
            path.map(|path| std::env::split_paths(path).filter(|folder| !folder.as_os_str().is_empty()).collect()).unwrap_or_default();
        folders.push("/opt/homebrew/bin".into());
        folders.push("/usr/local/bin".into());
        folders.into_iter().map(|folder| folder.join("imsg")).find(|file| executable(file)).map(|file| file.to_string_lossy().into_owned())
    }
}

#[cfg(unix)]
fn executable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::metadata(file).is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable(_file: &Path) -> bool {
    false
}

impl Imsg for System {
    fn find(&self) -> Option<String> {
        if !cfg!(target_os = "macos") {
            return None;
        }
        Self::find_in(std::env::var("PATH").ok().as_deref())
    }

    fn launch(&self, file: &str, args: Vec<String>, timeout: Duration) -> BoxFuture<Run> {
        let file = file.to_owned();
        Box::pin(async move { launch_program(&file, &args, timeout).await })
    }
}

/// Runs a program with an argument array, no shell, and never waits on its input.
pub async fn launch_program(file: &str, args: &[String], timeout: Duration) -> Run {
    launch_with_input(file, args, None, timeout).await
}

async fn launch_with_input(file: &str, args: &[String], input: Option<String>, timeout: Duration) -> Run {
    let stdin = if input.is_some() { Stdio::piped() } else { Stdio::null() };
    let spawned = tokio::process::Command::new(file).args(args).stdin(stdin).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => return Run { code: 1, missing: error.kind() == std::io::ErrorKind::NotFound, ..Run::default() },
    };
    async fn drain(stream: Option<impl tokio::io::AsyncRead + Unpin>) -> Vec<u8> {
        let mut bytes = Vec::new();
        if let Some(stream) = stream {
            let _ = stream.take(MAX_OUTPUT + 1).read_to_end(&mut bytes).await;
        }
        bytes
    }
    // Bound the pipes as well as wait(). A stalled child (or its descendant) can keep
    // them open forever. Dropping this future also drops the pipes and kills the child.
    let stdin = child.stdin.take();
    let (out, err) = (child.stdout.take(), child.stderr.take());
    let run = async {
        let write = async move {
            if let (Some(mut pipe), Some(input)) = (stdin, input) {
                let _ = pipe.write_all(input.as_bytes()).await;
            }
        };
        tokio::join!(write, drain(out), drain(err), child.wait())
    };
    let Ok(((), stdout, stderr, status)) = tokio::time::timeout(timeout, run).await else {
        let _ = child.start_kill();
        return Run { code: 1, timed_out: true, ..Run::default() };
    };
    let too_big = stdout.len() as u64 > MAX_OUTPUT || stderr.len() as u64 > MAX_OUTPUT;
    let code = status.ok().and_then(|status| status.code()).unwrap_or(1);
    let text = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_OUTPUT as usize)]).into_owned();
    Run { code: if too_big { 1 } else { code }, stdout: text(stdout), stderr: text(stderr), missing: false, timed_out: false, too_big }
}

/// Runs `imsg status --json` and reads it. Never fails: a Mac that can't be asked is Basic.
pub async fn probe_imsg_status(imsg: &dyn Imsg, timeout: Duration) -> Value {
    let Some(file) = imsg.find() else { return unknown_status("imsg_missing") };
    let run = imsg.launch(&file, vec!["status".into(), "--json".into()], timeout).await;
    if run.missing {
        return unknown_status("imsg_missing");
    }
    if run.code != 0 || run.timed_out {
        return unknown_status("status_failed");
    }
    parse_imsg_status(&run.stdout)
}

/// A status kept for a while, so a caller that can't wait (a tool list, a capability document) reads
/// the last one and a refresh runs behind it.
pub struct ImsgStatusCache {
    probe: Arc<dyn Fn() -> BoxFuture<Value> + Send + Sync>,
    ttl_ms: i64,
    inner: Mutex<Cached>,
}

struct Cached {
    value: Value,
    at: i64,
    pending: Option<futures_util::future::Shared<BoxFuture<Value>>>,
}

impl ImsgStatusCache {
    /// How long an answer is kept.
    pub const TTL_MS: i64 = 5 * 60_000;

    pub fn new(probe: Arc<dyn Fn() -> BoxFuture<Value> + Send + Sync>) -> Arc<Self> {
        Arc::new(Self { probe, ttl_ms: Self::TTL_MS, inner: Mutex::new(Cached { value: unknown_status("not_checked"), at: 0, pending: None }) })
    }

    /// A cache of the real program on this computer.
    pub fn system(imsg: Arc<dyn Imsg>) -> Arc<Self> {
        Self::new(Arc::new(move || {
            let imsg = imsg.clone();
            Box::pin(async move { probe_imsg_status(&*imsg, Duration::from_secs(8)).await })
        }))
    }

    /// A cache that always answers `status` and never runs imsg: for tests, and a host that already knows.
    pub fn fixed(status: Value) -> Arc<Self> {
        let again = status.clone();
        let cache = Self::new(Arc::new(move || {
            let again = again.clone();
            Box::pin(async move { again })
        }));
        {
            let mut inner = cache.inner.lock();
            inner.value = status;
            inner.at = i64::MAX;
        }
        cache
    }

    pub fn get(&self) -> Value {
        self.inner.lock().value.clone()
    }

    fn stale(&self, inner: &Cached) -> bool {
        inner.at == 0 || now_ms().saturating_sub(inner.at) > self.ttl_ms
    }

    /// Asks imsg again (once at a time) and keeps the answer.
    pub async fn refresh(self: &Arc<Self>) -> Value {
        let pending = {
            let mut inner = self.inner.lock();
            if let Some(pending) = &inner.pending {
                pending.clone()
            } else {
                let (cache, probe) = (self.clone(), self.probe.clone());
                let future: BoxFuture<Value> = Box::pin(async move {
                    let value = probe().await;
                    let mut inner = cache.inner.lock();
                    inner.value = value.clone();
                    inner.at = now_ms();
                    inner.pending = None;
                    value
                });
                let shared = future.shared();
                inner.pending = Some(shared.clone());
                shared
            }
        };
        pending.await
    }

    /// A send can wait for an expired probe. Choosing AppleScript from a stale snapshot
    /// would miss a newly available bridge for this message.
    pub async fn current(self: &Arc<Self>) -> Value {
        if self.stale(&self.inner.lock()) { self.refresh().await } else { self.get() }
    }

    /// The last status; starts a refresh when it is old.
    pub fn peek(self: &Arc<Self>) -> Value {
        let (value, stale) = {
            let inner = self.inner.lock();
            (inner.value.clone(), self.stale(&inner))
        };
        if stale && let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let cache = self.clone();
            runtime.spawn(async move {
                cache.refresh().await;
            });
        }
        value
    }
}
