//! What the `imsg` program (github.com/openclaw/imsg) can do on this Mac, read from `imsg status`
//! (`desktop/desktop/imsg-capabilities.mjs`).
//!
//! imsg has two tiers. Basic works on any Mac: it reads `~/Library/Messages/chat.db` and sends
//! through AppleScript. Advanced needs System Integrity Protection off and Messages started with
//! `imsg launch`, which injects imsg's helper into Messages (the IMCore bridge). Each private call
//! the bridge makes is a "selector" that imsg probes at launch; one macOS build may lack some.
//! Botkins offers a bot, a channel or another host only the commands this tier and these selectors
//! support, so nothing is advertised that would fail.

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Map, Value, js, json, json::number};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use regex::Regex;

use crate::launch::Launcher;

/// The Basic commands: no bridge, no SIP change.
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

/// What a bridge command needs of the selectors: all of `all`, and at least one of `any` (imsg falls
/// back between them, as edit does from `editMessage` to `editMessageItemTranslation`).
#[derive(Clone, Copy, Debug)]
pub struct Need {
    pub all: &'static [&'static str],
    pub any: &'static [&'static str],
}

const fn all(names: &'static [&'static str]) -> Need {
    Need { all: names, any: &[] }
}

const fn any(names: &'static [&'static str]) -> Need {
    Need { all: &[], any: names }
}

/// The bridge commands, each with the selectors it needs, in the order imsg lists them.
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
    ("edit", any(&["editMessage", "editMessageItem", "editMessageItemTranslation"])),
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
    ("chat-delete", any(&["deleteChat", "deleteChatRecoverable", "removeChat"])),
    ("account", all(&[])),
    ("whois", all(&["checkIMessageAvailability"])),
    ("nickname", all(&["nicknameLookup"])),
    ("name-photo status", all(&["namePhotoShouldOffer"])),
    ("name-photo share", all(&["namePhotoShare"])),
    ("name-photo set", all(&["namePhotoSet"])),
    ("watch --bb-events", all(&[])),
];

/// The tapback kinds every Messages build has. Any other emoji is a custom tapback (bridge only).
pub const STANDARD_TAPBACKS: [&str; 6] = ["love", "like", "dislike", "laugh", "emphasize", "question"];

/// Expressive-send effects imsg names in its help.
pub const SEND_EFFECTS: [&str; 14] = [
    "slam",
    "loud",
    "gentle",
    "invisibleink",
    "impact",
    "confetti",
    "lasers",
    "fireworks",
    "balloons",
    "love",
    "celebration",
    "echo",
    "spotlight",
    "shootingstar",
];

/// "basic" or "advanced".
pub type Tier = &'static str;

/// What `imsg status` says, made safe: anything unreadable is Basic, never Advanced.
#[derive(Clone, Debug, PartialEq)]
pub struct Status {
    pub known: bool,
    pub version: String,
    /// "enabled", "disabled" or "unknown" (or what imsg wrote, lower-cased).
    pub sip: String,
    pub basic: bool,
    pub tier: Tier,
    /// "bridge_connected", "sip_enabled", "bridge_inactive", "unknown", or why imsg could not be asked.
    pub reason: String,
    pub connected: bool,
    pub bridge_version: Option<f64>,
    pub helper_version: Option<String>,
    /// Which selectors the bridge has, when it says.
    pub selectors: Option<Map>,
    pub message: String,
}

impl Status {
    /// The status of a Mac where imsg couldn't be asked: Basic, with the reason.
    pub fn unknown(reason: &str) -> Self {
        Self {
            known: false,
            version: String::new(),
            sip: "unknown".into(),
            basic: false,
            tier: "basic",
            reason: reason.into(),
            connected: false,
            bridge_version: None,
            helper_version: None,
            selectors: None,
            message: String::new(),
        }
    }

    /// `{ connected, version?, helperVersion? }`.
    pub fn bridge(&self) -> Value {
        let mut bridge = Map::new();
        bridge.insert("connected".into(), self.connected.into());
        if let Some(version) = self.bridge_version.filter(|version| *version != 0.0 && !version.is_nan()) {
            bridge.insert("version".into(), number(version));
        }
        if let Some(helper) = self.helper_version.as_ref().filter(|helper| !helper.is_empty()) {
            bridge.insert("helperVersion".into(), helper.clone().into());
        }
        Value::Object(bridge)
    }
}

struct Found {
    version: String,
    sip: String,
    basic: bool,
    connected: bool,
    bridge_version: Option<f64>,
    helper_version: Option<String>,
    selectors: Option<Map>,
    message: String,
}

/// `imsg status --json`, or its text report, as one status.
pub fn parse_status(output: &str) -> Status {
    let text = js::trim(output);
    if text.is_empty() {
        return Status::unknown("no_answer");
    }
    let first = text.split('\n').find(|line| js::trim_start(line).starts_with('{')).unwrap_or(text);
    match serde_json::from_str::<Value>(first) {
        Ok(raw @ (Value::Object(_) | Value::Array(_))) => from_json(&raw),
        _ => from_text(text),
    }
}

fn from_json(raw: &Value) -> Status {
    let sip = raw.text("sip").map_or_else(|| "unknown".to_owned(), str::to_lowercase);
    let selectors =
        raw.object("selectors").map(|map| map.iter().filter(|(_, value)| value.is_boolean()).map(|(key, value)| (key.clone(), value.clone())).collect::<Map>());
    let version = raw.get("bridge_version").map(js::to_number);
    finish(Found {
        version: raw.text("version").unwrap_or_default().to_owned(),
        sip,
        basic: raw.flag("basic_features").unwrap_or(true),
        connected: raw.flag("advanced_features") == Some(true),
        bridge_version: version.filter(|version| version.is_finite()),
        helper_version: raw.text("helper_version").map(str::to_owned),
        selectors,
        message: raw.text("message").unwrap_or_default().to_owned(),
    })
}

/// What `\s` matches in JavaScript, for a regular expression.
const WS: &str = r"\t\n\v\f\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn regex(pattern: &str) -> Regex {
    Regex::new(&pattern.replace("\\s", &format!("[{WS}]")).replace("\\S", &format!("[^{WS}]"))).expect("a fixed pattern")
}

/// The lines of one titled part of the text report: those after the title, up to the first that is
/// not indented. The title is looked for without regard to ASCII case, at the start of a line.
fn section(text: &str, lower: &str, title: &str) -> String {
    let pattern = regex(&format!("(?m)^{}", regex::escape(&title.to_ascii_lowercase())));
    let Some(found) = pattern.find(lower) else { return String::new() };
    let mut lines = Vec::new();
    for line in text[found.start()..].split('\n').skip(1) {
        let indented = line.chars().next().is_some_and(js::is_space);
        if !js::trim(line).is_empty() && !indented {
            break;
        }
        lines.push(line);
    }
    lines.join("\n")
}

fn from_text(text: &str) -> Status {
    // JavaScript ends a line at more marks than `\n`; they are all one thing for these patterns.
    let text = text.replace(['\r', '\u{2028}', '\u{2029}'], "\n");
    let lower = text.to_ascii_lowercase();
    let part = |title: &str| section(&text, &lower, title);
    let sip_section = part("System Integrity Protection");
    let sip = js::trim(js::trim(&sip_section).split('\n').next().filter(|line| !line.is_empty()).unwrap_or("unknown")).to_lowercase();
    let advanced = part("Advanced features");
    let advanced_lower = advanced.to_ascii_lowercase();
    let mut selectors = Map::new();
    let seen = regex(r"(?m)^\s+([A-Za-z][0-9A-Za-z_]*):\s*(✓|✗|yes|no|true|false)\s*$");
    for found in seen.captures_iter(&advanced) {
        let yes = ["✓", "yes", "true"].iter().any(|word| found[2].contains(word));
        selectors.insert(found[1].to_owned(), yes.into());
    }
    let basic_section = part("Basic features");
    let basic_lower = basic_section.to_ascii_lowercase();
    let bridge_version =
        regex(r"bridge version:\s*v?([0-9]+)").captures(&advanced_lower).and_then(|found| found[1].parse::<f64>().ok()).filter(|version| *version != 0.0);
    // The helper's name keeps its case: find it in the lower-cased text, read it from the text.
    let helper_version =
        regex(r"helper dylib version:\s*(\S+)").captures(&advanced_lower).map(|found| advanced[found.get(1).map_or(0..0, |range| range.range())].to_owned());
    finish(Found {
        version: js::trim(js::trim(&part("Version")).split('\n').next().unwrap_or_default()).to_owned(),
        sip: if sip.contains("disabled") {
            "disabled".into()
        } else if sip.contains("enabled") {
            "enabled".into()
        } else {
            "unknown".into()
        },
        basic: basic_lower.contains("available") && !basic_lower.contains("not available") && !basic_lower.contains("unavailable"),
        connected: advanced_lower.contains("bridge connected"),
        bridge_version,
        helper_version,
        selectors: (!selectors.is_empty()).then_some(selectors),
        message: String::new(),
    })
}

fn finish(found: Found) -> Status {
    // The bridge can't be there with SIP on, whatever a stale answer says.
    let live = found.connected && found.sip != "enabled";
    let reason = if live {
        "bridge_connected"
    } else if found.sip == "enabled" {
        "sip_enabled"
    } else if found.sip == "disabled" {
        "bridge_inactive"
    } else {
        "unknown"
    };
    Status {
        known: true,
        version: found.version,
        sip: found.sip,
        basic: found.basic,
        tier: if live { "advanced" } else { "basic" },
        reason: reason.into(),
        connected: live,
        bridge_version: found.bridge_version,
        helper_version: found.helper_version,
        selectors: if live { found.selectors } else { None },
        message: found.message,
    }
}

/// Whether one bridge command works with these selectors. A bridge that lists none (an older imsg)
/// is trusted.
pub fn selectors_allow(need: Option<&Need>, selectors: Option<&Map>) -> bool {
    let Some(need) = need else { return false };
    let Some(selectors) = selectors else { return true };
    let has = |name: &&str| selectors.get(*name) == Some(&Value::Bool(true));
    (need.all.is_empty() || need.all.iter().all(has)) && (need.any.is_empty() || need.any.iter().any(has))
}

/// The need of a bridge command.
pub fn need_of(command: &str) -> Option<&'static Need> {
    ADVANCED_COMMANDS.iter().find(|(name, _)| *name == command).map(|(_, need)| need)
}

/// Whether `command` works on a Mac with this status.
pub fn supports(status: &Status, command: &str) -> bool {
    if BASIC_COMMANDS.contains(&command) {
        return status.basic;
    }
    if status.tier != "advanced" {
        return false;
    }
    selectors_allow(need_of(command), status.selectors.as_ref())
}

/// What this Mac can do, for a host's capability document, a page or a skill: the tier, the
/// commands that work, and the bridge commands that this build of Messages lacks, with the selector
/// that is missing.
pub fn describe(status: &Status) -> Value {
    let mut commands: Vec<Value> = BASIC_COMMANDS.iter().filter(|command| supports(status, command)).map(|command| Value::from(*command)).collect();
    let mut unavailable = Vec::new();
    if status.tier == "advanced" {
        for (command, need) in &ADVANCED_COMMANDS {
            if selectors_allow(Some(need), status.selectors.as_ref()) {
                commands.push((*command).into());
            } else {
                let missing: Vec<Value> = need
                    .all
                    .iter()
                    .chain(need.any.iter())
                    .filter(|name| status.selectors.as_ref().and_then(|selectors| selectors.get(**name)) != Some(&Value::Bool(true)))
                    .map(|name| Value::from(*name))
                    .collect();
                unavailable.push(json!({"command": command, "missing": missing}));
            }
        }
    }
    let mut out = Map::new();
    out.insert("tier".into(), status.tier.into());
    out.insert("reason".into(), status.reason.clone().into());
    out.insert("sip".into(), status.sip.clone().into());
    out.insert("bridge".into(), status.bridge());
    if !status.version.is_empty() {
        out.insert("version".into(), status.version.clone().into());
    }
    out.insert("commands".into(), commands.into());
    if !unavailable.is_empty() {
        out.insert("unavailable".into(), unavailable.into());
    }
    if status.tier != "advanced" {
        out.insert("setup".into(), setup_hint(status).into());
    }
    Value::Object(out)
}

/// One sentence on how to reach Advanced from here.
pub fn setup_hint(status: &Status) -> &'static str {
    match status.reason.as_str() {
        "sip_enabled" => {
            "Advanced iMessage features (tapbacks on a chosen message, effects, polls, edit, unsend, typing, read receipts) need System Integrity Protection off and `imsg launch`. Basic sending, reading and searching work as they are."
        }
        "bridge_inactive" => {
            "SIP is off, but the IMCore bridge isn't running. Run `imsg launch` (or `imsg launch --install-agent` to keep it running after login)."
        }
        _ => "Run `imsg status` to see which iMessage features this Mac has.",
    }
}

/// Runs `imsg status --json` with the given launcher and reads it. A Mac that can't be asked is Basic.
pub async fn probe(find: Option<String>, launcher: &dyn Launcher, timeout: Duration) -> Status {
    let Some(file) = find else { return Status::unknown("imsg_missing") };
    let run = launcher.launch(&file, &["status".to_owned(), "--json".to_owned()], timeout).await;
    if run.missing {
        return Status::unknown("imsg_missing");
    }
    if run.code != 0 || run.timed_out {
        return Status::unknown("status_failed");
    }
    parse_status(&run.stdout)
}

type Probe = Arc<dyn Fn() -> BoxFuture<Status> + Send + Sync>;

struct Cached {
    value: Status,
    /// When it was read, in milliseconds; 0 for never.
    at: i64,
    /// Goes up with each answer, so a caller that waited for another's probe can tell.
    round: u64,
}

/// A status kept for a while, so a caller that can't wait (a tool list, a capability document) reads
/// the last one and a refresh runs behind it.
pub struct StatusCache {
    probe: Probe,
    ttl_ms: i64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    cached: Mutex<Cached>,
    one_at_a_time: tokio::sync::Mutex<()>,
}

impl StatusCache {
    /// Five minutes, as the JavaScript keeps it.
    pub const TTL_MS: i64 = 5 * 60_000;

    pub fn new(probe: impl Fn() -> BoxFuture<Status> + Send + Sync + 'static) -> Arc<Self> {
        Self::with(probe, Self::TTL_MS, bk_base::now_ms)
    }

    pub fn with(probe: impl Fn() -> BoxFuture<Status> + Send + Sync + 'static, ttl_ms: i64, now: impl Fn() -> i64 + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            probe: Arc::new(probe),
            ttl_ms,
            now: Arc::new(now),
            cached: Mutex::new(Cached { value: Status::unknown("not_checked"), at: 0, round: 0 }),
            one_at_a_time: tokio::sync::Mutex::new(()),
        })
    }

    /// A cache that always answers `status` and never runs imsg.
    pub fn fixed(status: Status) -> Arc<Self> {
        let held = status.clone();
        let cache = Self::with(
            move || {
                Box::pin({
                    let held = held.clone();
                    async move { held }
                })
            },
            i64::MAX,
            || 0,
        );
        *cache.cached.lock() = Cached { value: status, at: i64::MAX / 2, round: 0 };
        cache
    }

    pub fn get(&self) -> Status {
        self.cached.lock().value.clone()
    }

    pub fn is_stale(&self) -> bool {
        let cached = self.cached.lock();
        cached.at == 0 || (self.now)() - cached.at > self.ttl_ms
    }

    /// Asks imsg again (one asking at a time; whoever waits for it gets its answer) and keeps the answer.
    pub async fn refresh(&self) -> Status {
        let round = self.cached.lock().round;
        let _turn = self.one_at_a_time.lock().await;
        {
            let cached = self.cached.lock();
            if cached.round != round {
                return cached.value.clone();
            }
        }
        let value = (self.probe)().await;
        let mut cached = self.cached.lock();
        cached.value = value;
        cached.at = (self.now)();
        cached.round += 1;
        cached.value.clone()
    }

    /// The last status; starts a refresh behind it when it is old.
    pub fn peek(self: &Arc<Self>) -> Status {
        if self.is_stale()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let cache = self.clone();
            runtime.spawn(async move {
                cache.refresh().await;
            });
        }
        self.get()
    }
}
