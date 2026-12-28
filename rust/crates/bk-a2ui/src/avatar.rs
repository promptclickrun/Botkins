//! Which face a bot's avatar makes: expression names and their aliases, emoji reactions, greetings
//! and what a step of work looks like. Follows `avatar-activity.mjs`.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::Value;

use crate::util::js_regex;

pub const AVATAR_EXPRESSIONS: &[&str] = &[
    "idle",
    "listening",
    "talking",
    "thinking",
    "planning",
    "browsing",
    "coding",
    "working",
    "retrying",
    "needs-input",
    "waiting",
    "pending",
    "sleeping",
    "completed",
    "happy",
    "error",
    "like",
    "love",
    "laugh",
    "sad",
    "wave",
];

/// Expressions that play once and settle.
pub const ONE_SHOT_EXPRESSIONS: &[&str] = &["completed", "happy", "error", "like", "love", "laugh", "sad", "wave"];

/// After this much quiet time in a chat, an idle avatar gently dozes into "sleeping".
pub const IDLE_SLEEP_MS: u64 = 15 * 60 * 1000;
/// How long a bot's one-shot emote plays on the host.
pub const EMOTE_ONE_SHOT_TTL_MS: u64 = 4500;
/// How long a bot's mood emote stays on the host.
pub const EMOTE_MOOD_TTL_MS: u64 = 8000;

const EXPRESSION_ALIASES: &[(&str, &str)] = &[
    ("greet", "wave"),
    ("greeting", "wave"),
    ("hello", "wave"),
    ("hi", "wave"),
    ("hey", "wave"),
    ("bye", "wave"),
    ("goodbye", "wave"),
    ("waving", "wave"),
    ("celebrate", "completed"),
    ("celebrating", "completed"),
    ("done", "completed"),
    ("success", "completed"),
    ("victory", "completed"),
    ("cheer", "happy"),
    ("cheering", "happy"),
    ("smile", "happy"),
    ("smiling", "happy"),
    ("joy", "happy"),
    ("glad", "happy"),
    ("excited", "happy"),
    ("thumbsup", "like"),
    ("thumbs-up", "like"),
    ("thumbs_up", "like"),
    ("approve", "like"),
    ("nod", "like"),
    ("wink", "like"),
    ("cool", "like"),
    ("heart", "love"),
    ("adore", "love"),
    ("loving", "love"),
    ("lol", "laugh"),
    ("haha", "laugh"),
    ("giggle", "laugh"),
    ("chuckle", "laugh"),
    ("laughing", "laugh"),
    ("cry", "sad"),
    ("crying", "sad"),
    ("sorry", "sad"),
    ("frown", "sad"),
    ("disappointed", "sad"),
    ("sleep", "sleeping"),
    ("sleepy", "sleeping"),
    ("nap", "sleeping"),
    ("zzz", "sleeping"),
    ("offline", "sleeping"),
    ("away", "sleeping"),
    ("online", "idle"),
    ("ready", "idle"),
    ("calm", "idle"),
    ("question", "needs-input"),
    ("ask", "needs-input"),
    ("input", "needs-input"),
    ("needs_input", "needs-input"),
    ("wait", "waiting"),
    ("hold", "pending"),
    ("queued", "pending"),
    ("retry", "retrying"),
    ("recover", "retrying"),
    ("recovering", "retrying"),
    ("code", "coding"),
    ("debug", "coding"),
    ("build", "coding"),
    ("browse", "browsing"),
    ("search", "browsing"),
    ("searching", "browsing"),
    ("read", "browsing"),
    ("reading", "browsing"),
    ("plan", "planning"),
    ("schedule", "planning"),
    ("think", "thinking"),
    ("ponder", "thinking"),
    ("curious", "thinking"),
    ("listen", "listening"),
    ("talk", "talking"),
    ("speak", "talking"),
    ("speaking", "talking"),
    ("work", "working"),
    ("busy", "working"),
    ("fail", "error"),
    ("failed", "error"),
    ("oops", "error"),
];

/// What the JavaScript lookup answers for the one name an object has from its prototype in lower
/// case. It is no expression, but it is not "unknown" either, so a card naming it passes its check.
pub const PROTOTYPE_EXPRESSION: &str = "constructor";

fn alias(name: &str) -> Option<&'static str> {
    if name == "constructor" {
        return Some(PROTOTYPE_EXPRESSION);
    }
    EXPRESSION_ALIASES.iter().find(|(from, _)| *from == name).map(|(_, to)| *to)
}

/// A canonical expression from any expression name or friendly alias; none when unknown.
pub fn normalize_avatar_state(raw: &Value) -> Option<&'static str> {
    normalize_text(raw.as_str()?)
}

/// [`normalize_avatar_state`] for text.
pub fn normalize_text(raw: &str) -> Option<&'static str> {
    let lowered = js::trim(raw).to_lowercase();
    let key = join_runs(&lowered);
    if key.is_empty() {
        return None;
    }
    if let Some(known) = AVATAR_EXPRESSIONS.iter().find(|name| **name == key) {
        return Some(known);
    }
    let compact = key.replace('-', "");
    alias(&key).or_else(|| alias(&compact))
}

/// `text.replace(/[\s_]+/g, "-")`.
fn join_runs(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_run = false;
    for c in text.chars() {
        if c == '_' || js::is_space(c) {
            if !in_run {
                out.push('-');
            }
            in_run = true;
        } else {
            in_run = false;
            out.push(c);
        }
    }
    out
}

/// The expression of an A2UI BotAvatar from its expression, state or older status.
pub fn resolve_a2ui_avatar_state(expression: &Value, state: &Value, status: &Value) -> &'static str {
    if let Some(explicit) = normalize_avatar_state(expression).or_else(|| normalize_avatar_state(state)) {
        return explicit;
    }
    if let Some(status) = status.as_str() {
        match js::trim(status).to_lowercase().as_str() {
            "working" => return "working",
            "error" => return "error",
            "offline" => return "sleeping",
            "online" | "idle" => return "idle",
            _ => {
                if let Some(mapped) = normalize_text(status) {
                    return mapped;
                }
            }
        }
    }
    "idle"
}

const EMOJI_EMOTE_MAP: &[(&[&str], &str)] = &[
    (&["👋", "🫡", "🙋"], "wave"),
    (&["❤️", "❤", "🧡", "💛", "💚", "💙", "💜", "🩷", "🩵", "🤍", "🥰", "😍", "😘", "🫶", "💕", "💖", "💗", "💓", "💞", "💝", "😻"], "love"),
    (&["😂", "🤣", "😆", "😄", "😅", "😹", "🤭"], "laugh"),
    (&["🎉", "🥳", "🏆", "✅", "🚀", "🎊"], "completed"),
    (&["😊", "😁", "🙂", "🤗", "☀️", "🌟", "🤩", "😃", "😀"], "happy"),
    (&["👍", "👏", "🙌", "🔥", "💯", "⭐", "✨", "👌", "💪", "😎"], "like"),
    (&["😢", "😭", "😞", "😔", "💔", "👎", "🙁", "☹️", "☹", "😟", "😥", "😓", "😿"], "sad"),
    (&["🤔", "🧐", "💭"], "thinking"),
    (&["😴", "💤", "🥱"], "sleeping"),
    (&["⚠️", "⚠", "❌", "🚨", "💥"], "error"),
];

/// The expression a chat emoji reaction makes; none when unmapped.
pub fn emote_from_emoji(emoji: &Value) -> Option<&'static str> {
    let trimmed = js::trim(emoji.as_str()?);
    if trimmed.is_empty() {
        return None;
    }
    EMOJI_EMOTE_MAP.iter().find(|(emoji_list, _)| emoji_list.iter().any(|emoji| trimmed.contains(emoji))).map(|(_, state)| *state)
}

static GREETING: LazyLock<Regex> = LazyLock::new(|| {
    // JavaScript's class `[!.,?\s👋😊🙂]` is made of UTF-16 units, so only those three emoji can come out of it.
    js_regex(
        r"^(?:hi|hey|hello|howdy|yo|sup|heya|hiya|greetings|good\s+(?:morning|afternoon|evening)|morning|afternoon|evening|what'?s\s+up)(?:[\s,]+(?:there|everyone|all|team|botkins|[a-z]{2,18}))?(?:[\s,]+how(?:'s|\s+is|\s+are)\s+(?:it\s+going|you|things))?(?:[!.,?\s]|👋|😊|🙂)*$",
    )
});

/// Whether a text is a short greeting a bot should wave back at.
pub fn is_greeting_text(text: &Value) -> bool {
    let Some(text) = text.as_str() else { return false };
    let trimmed = js::trim(text);
    if trimmed.is_empty() || js::len(trimmed) > 48 {
        return false;
    }
    // `/^👋+$/` without the `u` flag repeats only the last UTF-16 unit of the emoji, so it takes one wave.
    if trimmed == "👋" {
        return true;
    }
    GREETING.is_match(&trimmed.to_ascii_lowercase())
}

struct Intent {
    retrying: Regex,
    pending: Regex,
    browsing: Regex,
    coding: Regex,
    planning: Regex,
    thinking: Regex,
}

static INTENT: LazyLock<Intent> = LazyLock::new(|| {
    let any = r"[^\n\r\u{2028}\u{2029}]*";
    Intent {
        retrying: js_regex(r"\b(retry\w*|re-?try\w*|recover\w*|reconnect\w*|trying again|backoff|restarting)\b"),
        pending: js_regex(r"\b(wait\w*|pending|subagent|teammate|delegat\w*|queued|background|monitor\w*|watch\w*|asking\s+\w+\s+(?:to|for)|connecting)\b"),
        browsing: js_regex(
            r"\b(search\w*|brows\w*|look(?:ing)?\s+(?:up|for)|fetch\w*|web|navigat\w*|read(?:ing)?\s+(?:the\s+)?(?:page|site|docs?|wiki|file|mail|email|inbox|calendar|notes?|history|log)|inspect\w*|lookup|query\w*|grep|glob)\b",
        ),
        coding: js_regex(
            r"\b(cod(?:e|ing)|edit\w*|patch\w*|run(?:ning)?\s+|command|shell|bash|test\w*|build\w*|debug\w*|commit\w*|refactor\w*|install\w*|compil\w*|lint\w*|git\b|writ\w*\s+(?:the\s+)?(?:file|code|script|patch)|creat\w*\s+(?:the\s+)?(?:file|code|script))\b",
        ),
        planning: js_regex(&format!(
            r"\b(plan\w*|outlin\w*|organi[sz]\w*|to-?do|schedul\w*|break(?:ing)?\s+{any}\s+down|workflow|routine|roadmap|design\w*|architect\w*)\b"
        )),
        thinking: js_regex(r"\b(think\w*|consider\w*|reason\w*|ponder\w*|analy[sz]\w*|review\w*)\b"),
    }
});

/// The working expression a one-line intent (from a model or a tool step) calls for.
pub fn busy_state_from_intent(intent: &Value) -> &'static str {
    let text = intent.as_str().map(|text| js::trim(text).to_lowercase()).unwrap_or_default();
    if text.is_empty() {
        return "thinking";
    }
    let intent = &*INTENT;
    if intent.retrying.is_match(&text) {
        "retrying"
    } else if intent.pending.is_match(&text) {
        "pending"
    } else if intent.browsing.is_match(&text) {
        "browsing"
    } else if intent.coding.is_match(&text) {
        "coding"
    } else if intent.planning.is_match(&text) {
        "planning"
    } else if intent.thinking.is_match(&text) {
        "thinking"
    } else {
        "working"
    }
}

struct Steps {
    retry: Regex,
    teammate: Regex,
    reading: Regex,
    coding: Regex,
    planning: Regex,
}

static STEPS: LazyLock<Steps> = LazyLock::new(|| Steps {
    retry: js_regex("retry|reconnect|recover"),
    teammate: js_regex(r"\b(ask_teammate|delegate_teammate|subagent_\w+|read_agent|read_bash|list_agents)\b"),
    reading: js_regex(
        r"\b(web_search|web_fetch|exa\w*|browser_\w+|search_\w+|grep|glob|view|wiki_read|wiki_search|session_search|session_read|vault_search|vault_read|vault_list|how_to_botkins|node_read_file|node_search_files|node_list\w*|node_stat\w*|gmail\w*|calendar\w*|mail\w*|outlook\w*|get_events|get_live_context|get_logs|get_history)\b",
    ),
    coding: js_regex(
        r"\b(edit|create|bash|node_exec|node_write_file|node_move_file|node_delete_file|node_mkdir|git|gh|run_command|shell|terminal|script_command\w*)\b",
    ),
    planning: js_regex(
        r"\b(task_create|task_update|task_interject|task_list|routine_\w+|workflow_\w+|today_routine|sql|update_plan|todo|schedule|calendar_create|calendar_update)\b",
    ),
});

/// A short phrase for what an active tool call is doing, for providers that give none.
pub fn intent_from_tool_step(tool_name: &Value, label: &Value) -> String {
    let part = |value: &Value| if value.is_null() { String::new() } else { js::string(value) };
    let raw = js::trim(&format!("{} {}", part(tool_name), part(label))).to_lowercase();
    if raw.is_empty() {
        return String::new();
    }
    let steps = &*STEPS;
    let phrase = if steps.retry.is_match(&raw) {
        "Retrying"
    } else if steps.teammate.is_match(&raw) {
        "Waiting on teammate"
    } else if steps.reading.is_match(&raw) {
        "Searching and reading"
    } else if steps.coding.is_match(&raw) {
        "Coding and running commands"
    } else if steps.planning.is_match(&raw) {
        "Planning tasks"
    } else {
        "Working"
    };
    phrase.to_owned()
}

/// "needs-input" when a request asks the person a question, "waiting" for approvals and the like;
/// none when there are no requests.
pub fn request_avatar_state(requests: &Value) -> Option<&'static str> {
    let requests = requests.as_array().filter(|requests| !requests.is_empty())?;
    for request in requests {
        let kind = request.get("kind").and_then(Value::as_str).map(str::to_lowercase).unwrap_or_default();
        if matches!(kind.as_str(), "ask" | "question" | "input" | "secure") {
            return Some("needs-input");
        }
    }
    Some("waiting")
}

/// The expression of a live emote while it is still playing.
pub fn active_emote_state(emote: &Value, now: f64) -> Option<&'static str> {
    let state = normalize_text(emote.get("state")?.as_str()?)?;
    let ttl = match emote.get("ttlMs").and_then(Value::as_f64) {
        Some(ttl) if ttl > 0.0 => ttl,
        _ if ONE_SHOT_EXPRESSIONS.contains(&state) => EMOTE_ONE_SHOT_TTL_MS as f64,
        _ => EMOTE_MOOD_TTL_MS as f64,
    };
    if let Some(at) = emote.get("at").and_then(Value::as_f64)
        && now - at > ttl
    {
        return None;
    }
    Some(state)
}
