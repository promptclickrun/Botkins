//! Words and their spelling: how text is folded to one form, which of it is a correction or a
//! standing rule, where credentials are dropped, and which turns are the owner's own words.
//!
//! Follows the top of `hill-climber.mjs` ("Text: folding, classifying and scrubbing", "Which turns teach").

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{
    Json, Value, js,
    json::{json, truthy},
};
use bk_state::{Chat, Message, Run};
use fancy_regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::jsre::{re, replace_all, test};

/// A correction: the owner's words that say the bot got it wrong. Tuned for precision over recall.
pub static CORRECTION: LazyLock<Regex> = LazyLock::new(|| {
    re(
        &[
            r"^(no|nope|nah|wrong|incorrect|ugh|not quite|stop)\s*[,.!:;-]",
            r"^(no|nope|nah),? (that|it|this|i|you|not)\b",
            r"^(here'?s a |a |one |quick |small |minor )?correction\b",
            r"\bthat'?s a correction\b",
            r"\b(that'?s|this is|it'?s|that is|this isn'?t|that isn'?t|it isn'?t) (not right|wrong|incorrect|not correct|not what|what i asked)\b",
            r"\bi (already )?(told|asked) you\b",
            r"\b(like|as) i (said|told you|asked)\b",
            r"\bnot what i (asked|meant|wanted|said)\b",
            r"\b(already|just) (told|said|asked)\b",
            r"\bwhy (did|would) you\b",
            r"\bwhy do you keep\b",
            r"\byou (forgot|missed|ignored|keep|kept|didn'?t|did not|got it wrong)\b",
            r"(^|[.!?:;] )(please )?(don'?t|do not) (ever|do that|say|tell me|give me|call me|use|add|guess)\b",
            r"\bstop (doing|using|saying|adding|giving|asking)\b",
        ]
        .join("|"),
        "",
    )
});

/// A preference: a rule worth keeping, said in passing.
pub static PREFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(from now on|going forward|in the future|next time|always (use|do|say|ask|check|give)|never (use|do|say|ask|give)|remember (that|to)|i (prefer|want you to|like it when)|i('d| would) rather)\b",
        "",
    )
});

/// A rule stated outright: worth a quick capture at once.
pub static RULE: LazyLock<Regex> = LazyLock::new(|| re(r"\b(from now on|going forward|always|never|stop doing|don'?t ever|do not ever)\b", ""));

/// One expensive miss. Kept narrow on purpose: a false alarm costs a model turn.
pub static COSTLY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"\b(wrong (person|recipient|address|account|email|number|channel|calendar)|(sent|emailed|messaged|texted) (it |that |this )?to the wrong|(lost|deleted|overwrote|wiped|erased) (my|all|the) (work|files?|changes|data|notes|emails?|draft)|wasted (an|another|the|my|\d+) (hour|hours|day|afternoon|morning)|double[- ]?(charged|booked|paid))\b",
        "",
    )
});

static COSTLY_LABELS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        (
            "wrong recipient",
            re(
                r"\b(wrong (person|recipient|address|account|email|number|channel|calendar)|(sent|emailed|messaged|texted) (it |that |this )?to the wrong)\b",
                "",
            ),
        ),
        ("lost work", re(r"\b(lost|deleted|overwrote|wiped|erased) (my|all|the) (work|files?|changes|data|notes|emails?|draft)\b", "")),
        ("wasted time", re(r"\bwasted (an|another|the|my|\d+) (hour|hours|day|afternoon|morning)\b", "")),
        ("double charge", re(r"\bdouble[- ]?(charged|booked|paid)\b", "")),
    ]
});

/// The labels a repair thread may have.
pub const REPAIR_LABELS: [&str; 5] = ["wrong recipient", "lost work", "wasted time", "double charge", "repeated correction"];

/// A fixed, content-free label for a folded costly-miss message, or nothing.
pub fn repair_label(folded: &str) -> Option<&'static str> {
    COSTLY_LABELS.iter().find(|(_, pattern)| test(pattern, folded)).map(|(label, _)| *label)
}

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

/// `fold(String(value ?? ""))`.
pub fn fold_value(value: &Value) -> String {
    fold(&display(value))
}

/// `String(value ?? "")`.
pub fn display(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// "correction", "preference" or nothing for the owner's message.
pub fn classify(text: &str) -> Option<&'static str> {
    let folded = fold(text);
    if folded.is_empty() || js::len(&folded) > 4_000 {
        return None;
    }
    if test(&PREFERENCE, &folded) {
        return Some("preference");
    }
    if test(&CORRECTION, &folded) {
        return Some("correction");
    }
    None
}

/// `text.replace(/\s+/g, " ").trim().slice(0, max)`.
pub fn clip(text: &str, max: usize) -> String {
    js::head(&js::one_line(text), max).to_owned()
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

const STOP: &str = "a an the i you me my your it its this that is are was were be been to of in on for with and or but not no nope nah do does did don't dont please just so as at by from up out about what why how when can could would should will i'm im it's its that's thats";

static STOP_WORDS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| STOP.split(' ').collect());
static URL: LazyLock<Regex> = LazyLock::new(|| re(r"https?://\S+", "g"));
static PATH: LazyLock<Regex> = LazyLock::new(|| re(r"(?:[a-z]:)?(?:[\\/][\w.@+-]+){2,}[\\/]?", "g"));
static UUID: LazyLock<Regex> = LazyLock::new(|| re(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", "g"));
static LONG_HEX: LazyLock<Regex> = LazyLock::new(|| re(r"\b[0-9a-f]{12,}\b", "g"));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| re(r#""[^"]*"|'[^']*'|`[^`]*`"#, "g"));
static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"\d+", "g"));
static NOT_LETTERS: LazyLock<Regex> = LazyLock::new(|| re(r"[^a-z ]+", "g"));
static NOT_WORD_CHARS: LazyLock<Regex> = LazyLock::new(|| re(r"[^a-z0-9_.:-]+", "g"));
static NOT_SAID_CHARS: LazyLock<Regex> = LazyLock::new(|| re(r"[^a-z' ]+", "g"));

/// An error's class: its first words with paths, addresses, ids, numbers and quoted parts taken out.
pub fn error_class(error: &str) -> String {
    let out = replace_all(&URL, &fold(error), " url ");
    let out = replace_all(&PATH, &out, " path ");
    let out = replace_all(&UUID, &out, " id ");
    let out = replace_all(&LONG_HEX, &out, " id ");
    let out = replace_all(&QUOTED, &out, " q ");
    let out = replace_all(&DIGITS, &out, " ");
    let out = replace_all(&NOT_LETTERS, &out, " ");
    let words: Vec<&str> = out.split(' ').filter(|word| !word.is_empty()).take(8).collect();
    if words.is_empty() { "unknown".to_owned() } else { words.join("-") }
}

/// A short stable key for a family of signals, so repeats cluster.
pub fn pattern_key(signal: &Value) -> String {
    let kind = signal.at("kind");
    if matches!(kind.as_str(), Some("tool_failure" | "error")) {
        let named = if signal.at("tool").is_null() { kind } else { signal.at("tool") };
        let name = js::head(&replace_all(&NOT_WORD_CHARS, &fold_value(named), "_"), 60).to_owned();
        let name = if name.is_empty() { "?".to_owned() } else { name };
        let head = if kind.as_str() == Some("error") { "error".to_owned() } else { format!("tool:{name}") };
        return format!("{head}:{}", error_class(&fold_value(signal.at("error"))));
    }
    let said = replace_all(&URL, &fold_value(signal.at("text")), " ");
    let said = replace_all(&NOT_SAID_CHARS, &said, " ");
    let mut seen = HashSet::new();
    let words: Vec<&str> = said.split(' ').filter(|word| js::len(word) > 2 && !STOP_WORDS.contains(word)).filter(|word| seen.insert(*word)).take(5).collect();
    format!("said:{}:{}", display(kind), words.join("-"))
}

/// What [`bot_written`] reads of a turn, for who keeps no more of one than that.
pub const READ_OF_A_RUN: [&str; 12] =
    ["id", "chatId", "hillClimber", "upkeep", "panelId", "proactive", "recovery", "reaction", "scheduleId", "taskId", "taskReviewId", "workflowRunId"];

/// Why a turn's input is not the owner's own words (so it records no correction, preference or
/// turn), or nothing when it is. A turn whose text is bot-written may still record tool failures.
pub fn bot_written(chat: Option<&Chat>, run: Option<&Run>, message: Option<&Message>, proactive_check: bool) -> Option<&'static str> {
    let (Some(chat), Some(run)) = (chat, run) else { return Some("none") };
    let set = |value: Value| truthy(&value);
    if set(run.field("hillClimber")) || set(run.field("upkeep")) {
        return Some("own");
    }
    if set(chat.field("temporary")) {
        return Some("temporary");
    }
    if ["helper", "subagent", "hostDispatch"].iter().any(|key| set(chat.field(key))) {
        return Some("helper");
    }
    if !run.field("panelId").is_null() || set(chat.field("panelId")) {
        return Some("panel");
    }
    if set(run.field("proactive")) || proactive_check || run.extra.at("recovery").truthy("proactiveCheck") {
        return Some("proactive");
    }
    if set(run.field("reaction")) {
        return Some("reaction");
    }
    if !run.field("scheduleId").is_null() || bk_core::people::is_routine_chat(chat) {
        return Some("routine");
    }
    if set(run.field("taskId")) || set(run.field("taskReviewId")) {
        return Some("task");
    }
    if set(run.field("workflowRunId")) || set(chat.field("workflowId")) {
        return Some("workflow");
    }
    if set(chat.field("channel")) {
        return Some("channel");
    }
    let Some(message) = message else { return Some("none") };
    if set(message.field("from")) {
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

static CHEAP: LazyLock<Vec<Regex>> =
    LazyLock::new(|| ["haiku", "luna", r"mini\b|[-_.]mini", "flash", "nano", "lite", "small"].iter().map(|pattern| re(pattern, "i")).collect());
static NOT_PREVIEW: LazyLock<Regex> = LazyLock::new(|| re("preview|exp", "i"));

/// A cheaper model of the same provider, when it lists one, else the choice itself.
pub fn cheap_model(choice: &Value, models: &[Value]) -> Value {
    let Some(provider) = choice.filled("provider") else { return choice.clone() };
    let same: Vec<&Value> = models.iter().filter(|m| m.text("provider") == Some(provider) && !m.truthy("disabled")).collect();
    for pattern in CHEAP.iter() {
        let found = same.iter().find(|m| m.text("id").is_some_and(|id| test(pattern, id) && !test(&NOT_PREVIEW, id)));
        if let Some(found) = found {
            return json!({"provider": provider, "model": found.at("id")});
        }
    }
    choice.clone()
}
