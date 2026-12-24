//! The few helpers of the hill climber (`hill-climber.mjs`) that memory stands on: how text is
//! folded to one spelling, how credentials are dropped, and which turns are the owner's own words.

use std::sync::LazyLock;

use bk_base::{Json, js, json::truthy};
use bk_state::{Chat, Message, Run};
use fancy_regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::jsre::{re, replace_all};

/// "from now on", "always", "never": a line that is a standing rule.
pub static RULE: LazyLock<Regex> = LazyLock::new(|| re(r"\b(from now on|going forward|always|never|stop doing|don'?t ever|do not ever)\b", ""));

const QUOTES: &[char] =
    &['\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}', '\u{2032}', '\u{2035}', '\u{02BB}', '\u{02BC}', '\u{02BD}', '\u{0060}', '\u{00B4}', '\u{FF07}'];
const DQUOTES: &[char] = &['\u{201C}', '\u{201D}', '\u{201E}', '\u{201F}', '\u{2033}', '\u{2036}', '\u{00AB}', '\u{00BB}', '\u{FF02}'];

fn is_invisible(c: char) -> bool {
    matches!(c, '\u{AD}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{FEFF}')
}

fn is_dash(c: char) -> bool {
    matches!(c, '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}')
}

/// Phones and some keyboards send typographic characters. They are folded first, so that the
/// patterns see one spelling: lower case, one kind of quote and dash, single spaces.
pub fn fold(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut spaced = false;
    for c in value.nfkc() {
        if is_invisible(c) {
            continue;
        }
        let c = if QUOTES.contains(&c) {
            '\''
        } else if DQUOTES.contains(&c) {
            '"'
        } else if is_dash(c) {
            '-'
        } else {
            c
        };
        if js::is_space(c) {
            if !spaced {
                out.push(' ');
            }
            spaced = true;
        } else {
            spaced = false;
            out.push(c);
        }
    }
    js::trim(&out).to_lowercase()
}

static KEYS: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(?:sk[-_][A-Za-z0-9_.-]{12,}|(?:pk|rk)[-_](?:live|test)[-_][A-Za-z0-9_.-]{12,}|(?:gh[pousr]|github_pat|npm|hf|shpat|whsec)_[A-Za-z0-9_.-]{12,}|(?:glpat|xox[abprs])-[A-Za-z0-9_.-]{12,}|ya29\.[A-Za-z0-9_.-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|AIza[0-9A-Za-z_-]{35}\b)",
        "g",
    )
});
static JWT: LazyLock<Regex> = LazyLock::new(|| re(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", "g"));
static PEM: LazyLock<Regex> = LazyLock::new(|| re(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)", "g"));
static URL_AUTH: LazyLock<Regex> = LazyLock::new(|| re(r"\b(https?://)[^\s/:@]+:[^\s/@]+@", "gi"));
static LABELLED: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"\b(bearer|token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)(\s*[:=]\s*|\s+)["']?[^\s"']{6,}"#, "gi")
});

/// Drops credentials before anything reaches disk.
pub fn scrub(value: &str) -> String {
    let out = replace_all(&KEYS, value, "[redacted]");
    let out = replace_all(&JWT, &out, "[redacted]");
    let out = replace_all(&PEM, &out, "[redacted]");
    let out = replace_all(&URL_AUTH, &out, "${1}[redacted]@");
    replace_all(&LABELLED, &out, "${1} [redacted]")
}

fn is_set(value: &bk_base::Value) -> bool {
    truthy(value)
}

/// Why a turn's input is not the owner's own words, or nothing when it is. A turn whose text is bot
/// written may still record tool failures.
pub fn bot_written(chat: Option<&Chat>, run: Option<&Run>, message: Option<&Message>, proactive_check: bool) -> Option<&'static str> {
    let (Some(chat), Some(run)) = (chat, run) else { return Some("none") };
    if is_set(&run.field("hillClimber")) || is_set(&run.field("upkeep")) {
        return Some("own");
    }
    if is_set(&chat.field("temporary")) {
        return Some("temporary");
    }
    if ["helper", "subagent", "hostDispatch"].iter().any(|key| is_set(&chat.field(key))) {
        return Some("helper");
    }
    if !run.field("panelId").is_null() || is_set(&chat.field("panelId")) {
        return Some("panel");
    }
    if is_set(&run.field("proactive")) || proactive_check || run.extra.at("recovery").truthy("proactiveCheck") {
        return Some("proactive");
    }
    if is_set(&run.field("reaction")) {
        return Some("reaction");
    }
    if !run.field("scheduleId").is_null() || bk_core::people::is_routine_chat(chat) {
        return Some("routine");
    }
    if is_set(&run.field("taskId")) || is_set(&run.field("taskReviewId")) {
        return Some("task");
    }
    if is_set(&run.field("workflowRunId")) || is_set(&chat.field("workflowId")) {
        return Some("workflow");
    }
    if is_set(&chat.field("channel")) {
        return Some("channel");
    }
    let Some(message) = message else { return Some("none") };
    if is_set(&message.field("from")) {
        return Some("bot");
    }
    if message.extra.at("author").filled("memberId").is_some_and(|member| member != "owner") {
        return Some("member");
    }
    // A group chat speaks for the owner only when the owner wrote it; a member's chat never does.
    if chat.field("createdBy").as_str().is_some_and(|by| !by.is_empty() && by != "owner") {
        return Some("member");
    }
    None
}
