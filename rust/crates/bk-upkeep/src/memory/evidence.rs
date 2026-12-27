//! What memory upkeep may take as the owner saying something that lasts (`desktop/desktop/memory-evidence.mjs`). Two separate
//! questions: who wrote the words, and whether they hold beyond the moment they were said in. A matched phrase answers neither.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, Value, js};
use bk_memory::guard::resolve_chat_source;
use fancy_regex::Regex;

use super::Env;
use crate::jsre::{re, test};

// ── Who wrote it ────────────────────────────────────────────────────────────────────────────────

/// Marks Botkins puts on a user message that is not the owner talking. They stay on the message after its run is gone.
const GENERATED: &[&str] = &[
    "automatic",
    "proactive",
    "proactiveRunId",
    "taskUpdate",
    "taskResult",
    "taskCardId",
    "taskId",
    "taskReviewId",
    "workflowRunId",
    "externalRequestId",
    "recipeEvent",
    "reaction",
    "receipt",
    "agent",
    "scheduled",
];

/// Whether nothing on the message says Botkins, a task or a bot made it.
pub(crate) fn owner_typed(message: &bk_state::Message) -> bool {
    let sender = message.field("sender");
    (!bk_base::json::truthy(&sender) || matches!(sender.as_str(), Some("owner" | "local" | "me")))
        && !GENERATED.iter().any(|key| bk_base::json::truthy(&message.field(key)))
}

static RELAYED_UPDATE: LazyLock<Regex> = LazyLock::new(|| re(r"^\[(task|live) update from ", "i"));
static FENCE: LazyLock<Regex> = LazyLock::new(|| re(r"^(```|~~~)", ""));
/// A line that says what follows is someone else's.
static RELAY_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"^(-{2,} ?(forwarded|original) message|begin forwarded message|on .{4,100} wrote:$|.{0,80}\b(said|says|wrote|writes|replied|posted|sent|asked|answered|reported|told)( (this|that|the following|me|us|back))? ?:$)",
        "i",
    )
});
static ATTRIBUTED: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(?!(i|as i|like i|what i)\b)[^:]{0,60}\b(said|says|wrote|writes|replied|posted|told me|told us|asked|reported)( this| that)?[:,] *\S", "i")
});
static QUOTED: LazyLock<Regex> =
    LazyLock::new(|| re(r#"(?<![a-z0-9])(?:(prefer|use|called|named|call me)\s+)?("[^"]*"|“[^”]*”|‘[^’]*’|`[^`]*`|'(?:[^']|'(?=[a-z]))*')"#, "i"));

/// Hide speech before splitting into lines or sentences: one quote can span several of either.
/// Drop the containing sentence rather than splice a new claim out of fragments.
fn mask_quotes(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains(['"', '\'', '“', '‘', '`']) {
        return text.into();
    }
    QUOTED.replace_all(text, |caps: &fancy_regex::Captures<'_>| {
        let quote = &caps[2];
        if caps.get(1).is_some() && !caps[0].contains(['.', '!', '?', '\n']) && !test(&SIGNAL, &quote.to_lowercase()) {
            return caps[0].to_owned();
        }
        if matches!(quote.chars().rev().nth(1), Some('.' | '!' | '?')) { "\0.".to_owned() } else { "\0".to_owned() }
    })
}

/// The lines of a message that are the sender's own: no quotes, code blocks, relayed text or task updates.
pub(crate) fn owner_lines(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text.split('\n').map(js::trim).collect();
    // An update runs over many lines, and nothing marks where it ends.
    if lines.iter().any(|line| test(&RELAYED_UPDATE, line)) {
        return Vec::new();
    }
    let mut prose = Vec::new();
    let mut fenced = false;
    for line in lines {
        if test(&FENCE, line) {
            if !(line.len() >= 6 && line.ends_with(&line[..3])) {
                fenced = !fenced;
            }
            continue;
        }
        if fenced || line.is_empty() || line.starts_with('>') {
            continue;
        }
        prose.push(line);
    }
    let mut own = Vec::new();
    for line in mask_quotes(&prose.join("\n")).lines() {
        if test(&RELAY_HEADER, line) {
            break;
        }
        if !line.contains(['\0', ':', ',']) {
            own.push(line.to_owned());
            continue;
        }
        let mut keep = Vec::new();
        for sentence in sentences(line) {
            if sentence.contains('\0') {
                continue;
            }
            // Without a closing quote there is no reliable end to a relay.
            if test(&ATTRIBUTED, &sentence) {
                if !keep.is_empty() {
                    own.push(keep.join(" "));
                }
                return own;
            }
            keep.push(sentence);
        }
        if !keep.is_empty() {
            own.push(keep.join(" "));
        }
    }
    own
}

// ── Whether it lasts ────────────────────────────────────────────────────────────────────────────

macro_rules! patterns {
    ($($name:ident = $source:expr, $flags:expr;)*) => {
        $(static $name: LazyLock<Regex> = LazyLock::new(|| re($source, $flags));)*
    };
}

patterns! {
    SIGNAL = r"\b(always|never|prefer|don't|do not|call me|my name is|i live in|i moved to|i work at|i am allergic|allergic to|remember that|from now on|make sure|please don't|stop doing)\b", "";
    SENTENCE_END = r#"(?<=[?!])\s+|(?<=\.)\s+(?=[\x00"'“‘`(A-Z])"#, "";
    ABBREVIATION = r"\b(mr|mrs|ms|dr|prof|st|vs|e\.g|i\.e|approx)\.$", "i";
    SPACES = r"\s+", "";
    LIST_MARKER = r"^([-*+•]|\d{1,2}[.)]) +", "";
    FILLERS = r"^((ok|okay|also|and|oh|hey|so|yes|yeah|no|nope|sure|please|pls|thanks|thank you|fyi|btw|by the way|note|one more thing|actually)\b[,:.!]* *)+", "";
    ONE_OFF = r"\b(this time|for now|just this once|this once|for today|for tonight|for the moment|in this case|on this one|for this (one|task|pr|run|release|chat|session|build|request|test|change)|never ?mind)\b", "";
    QUESTION = r"\?[^a-z0-9]*$", "";
    REQUEST = r"^(from now on,? )?(can|could|would|will) (you|we)\b", "";
    ASKS = r"^((did|does|is|are|am|was|were) (you|we|i|it|the|this|that|there|they)|(do|should|shall|have|has) (you|we|i|they))\b", "";
    FROM_NOW = r"\bfrom now on\b", "";
    // A pick among things that were on screen at the time.
    CHOICE = r"\bthe ([a-z]+ )?one\b|\b(option|choice) ([a-z]|\d)\b", "";
    FACT = r"\b(my name is|i live in|i moved to|i work at|i am allergic|i'm allergic|allergic to)\b|\bcall me (?!(when|if|at|in|after|before|once|back|tomorrow|tonight|today|later|now|on|as|about|and|with|asap|whenever|please|a|an|the|this|that)\b)\S", "";
    STANDING_REQUEST = r"\bfrom now on\b|(^|[,;:] *|\b(please|and) )remember that\b|(^|[,;:] *|\b(please|should|need to) )stop doing\b", "";
    MOMENT = r"\b(today|tonight|tomorrow|right now|yet|this (morning|afternoon|evening|week|weekend))\b", "";
    PREFERENCE = r"\b(i|we)('d| would| do| really| generally| usually| much| strongly| also)* prefer\b|\bmy preference\b|^prefer\b", "";
    TASTE = r"\bi( really| generally| usually)? (don't|do not) (like|love|enjoy|drink|eat|smoke|speak)\b", "";
    POINTING = r"\b(this|that|these|those) (one|pr|task|build|change|branch|version|option|approach|design|time)\b|\b(this|that|it|these|those|them)[.!]*$", "";
    // "always" or "never" as an order or a habit, not as news of something that keeps happening.
    HABIT = r"(^|[,;:] *|\b(i|we|i'd|i'll|we'll|i will|we will|you should|you must|should|must|sure you|sure that you|make sure to|remember to|be sure to|need to|have to|please) (almost )?)(always|never)\b(?! (got|gotten|received|saw|seen|heard|said|asked|did|was|were|had|been|knew|thought|meant|told|sent|touched|ran|made|finished|opened|approved|wanted|expected|agreed|signed|ordered)\b)|\b(don't|do not) ever\b", "";
    ORDER = r"(^|[,;:] *)(don't|do not|make sure)\b|^(whenever|every time|each time|by default|going forward|in (the )?future)\b", "";
    STANDING = r"\b(ever|always|never|anymore|any more|whenever|every time|each time|by default|going forward|in (the )?future)\b", "";
    // "Make sure it never retries" asks for something of the work at hand.
    ABOUT_THE_WORK = r"\bmake sure (that )?(it|the|this|that|there|they)\b", "";
    WORD = r"[a-z0-9\u00c0-\u024f\u0370-\u1fff\u3040-\u9fff\uac00-\ud7a3]+('[a-z]+)?", "";
}

/// Words that say nothing on their own. A sentence with no other word only means something next to what came before it.
static EMPTY_WORDS: LazyLock<HashSet<&str>> = LazyLock::new(|| {
    "i you we he she it they this that these those them one ones thing things way me us him her my your our the a an \
     do does did don't not no can can't could would will won't should shall must may might be is am are was were been being have has had \
     always never ever anymore any more prefer prefers from now on remember make sure stop doing please pls just also too again like so \
     very really all of to in for with and or but if then when as at by up out ok okay yes yeah thanks mind done go ahead proceed allow \
     approve approved keep leave use right well good fine it's that's i'm i'd i'll we'll you're"
        .split_whitespace()
        .collect()
});

/// A sentence as the patterns read it: lower case, without a list marker or the words one leads in with.
fn plain(sentence: &str) -> String {
    let lower = sentence.to_lowercase().replace(['’', '‘'], "'");
    let spaced = SPACES.replace_all(&lower, " ");
    let unmarked = LIST_MARKER.replace(js::trim(&spaced), "");
    FILLERS.replace(&unmarked, "").into_owned()
}

fn sentences(line: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in SENTENCE_END.split(line).flatten().filter(|part| !part.is_empty()) {
        match out.last_mut() {
            Some(last) if test(&ABBREVIATION, last) => {
                last.push(' ');
                last.push_str(part);
            }
            _ => out.push(part.to_owned()),
        }
    }
    out
}

fn asks(said: &str) -> bool {
    test(&QUESTION, said) || test(&REQUEST, said) || test(&ASKS, said)
}

/// Whether one sentence states something that should still hold next week. When in doubt it does not: an explicit save still can.
fn is_lasting(said: &str) -> bool {
    if !test(&SIGNAL, said) || test(&ONE_OFF, said) || test(&CHOICE, said) {
        return false;
    }
    if asks(said) && !(test(&REQUEST, said) && test(&FROM_NOW, said)) {
        return false;
    }
    if !WORD.find_iter(said).flatten().any(|word| !EMPTY_WORDS.contains(word.as_str())) {
        return false;
    }
    if test(&FACT, said) || test(&STANDING_REQUEST, said) {
        return true;
    }
    if test(&MOMENT, said) {
        return false;
    }
    if (test(&PREFERENCE, said) || test(&TASTE, said)) && !test(&POINTING, said) {
        return true;
    }
    if test(&HABIT, said) {
        return true;
    }
    test(&ORDER, said) && test(&STANDING, said) && !test(&ABOUT_THE_WORK, said)
}

/// The sentences of a message's own lines that are worth keeping, as they were written.
pub(crate) fn lasting_sentences(text: &str) -> Vec<String> {
    owner_lines(text).iter().flat_map(|line| sentences(line)).filter(|sentence| is_lasting(&plain(sentence))).collect()
}

// ── What was taken before ───────────────────────────────────────────────────────────────────────

fn collapse(text: &str) -> String {
    js::trim(&SPACES.replace_all(text, " ")).to_owned()
}

/// Whether a note or bank entry that upkeep cut out of a chat on its own still holds up: the owner wrote it, and it was meant
/// to last. Earlier versions asked less, so what they left is asked again before it is passed on. Nothing is removed.
/// Explicit saves keep their own authorship.
pub(crate) fn holds_up(env: &Env, entry: &Value) -> bool {
    holds_up_for(env, entry, &|_, _| true)
}

/// A daily note must not bypass the original message's review permissions.
pub(crate) fn holds_up_for(env: &Env, entry: &Value, reviewable: &dyn Fn(&bk_state::Chat, &bk_state::Message) -> bool) -> bool {
    if entry.text("by") != Some("upkeep:consolidate") {
        return true;
    }
    let Ok(said) = resolve_chat_source(env.ground, entry.at("source")) else { return false };
    let Some(bot) = entry.at("source").filled("botId") else { return false };
    if !super::memory_chat(said.chat, bot) || !owner_typed(said.message) || !reviewable(said.chat, said.message) {
        return false;
    }
    let raw = said.message.text.as_deref().or_else(|| said.message.extra.text("content")).unwrap_or_default();
    let text = collapse(entry.text("text").unwrap_or_default());
    lasting_sentences(raw).iter().any(|sentence| collapse(sentence) == text)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same cases as `desktop/test/memory-evidence.test.mjs`, so that both hosts keep the same words.
    #[test]
    fn keeps_what_the_javascript_keeps() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("../../tests/golden/lasting.json")).expect("JSON");
        let mut wrong = Vec::new();
        for case in &cases {
            let text = case.text("text").unwrap_or_default();
            let want: Vec<String> = case.list("keeps").iter().filter_map(|kept| kept.as_str().map(str::to_owned)).collect();
            let got = lasting_sentences(text);
            if got != want {
                wrong.push(format!("{text:?}: kept {got:?}, wanted {want:?}"));
            }
        }
        assert!(cases.len() > 60 && wrong.is_empty(), "{}", wrong.join("\n"));
    }
}
