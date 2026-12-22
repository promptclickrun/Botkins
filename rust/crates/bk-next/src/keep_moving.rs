//! Reading the end of a reply (`keep-moving.mjs`, `link/silent-reply.mjs`): whether it asks
//! something of the person, names a next step it didn't take, or is a silent one. The rules that
//! act on this are the workspace's; the harness only decides whether a finished command's result is
//! still needed (`needsShellResult`).

use bk_base::{Json, js, json::Value};
use regex::Regex;

use crate::jsre::js_re;

/// The steps of a plan (as `mapTodos` gives them) that are not done yet.
pub fn open_steps(todos: &Value) -> Vec<&Value> {
    todos.as_array().map(|todos| todos.iter().filter(|todo| matches!(todo.text("status"), Some("pending" | "in_progress"))).collect()).unwrap_or_default()
}

/// A line without its list marker, markdown emphasis or curly quotes.
fn clean(line: &str) -> String {
    let stripped = js_re!(r"^(?:[>\-*•+]\s+|\d+[.)]\s+)+").replace(line, "");
    let plain: String = js_re!(r"[*_~]+").replace_all(&stripped, "").replace(['‘', '’'], "'").replace(['“', '”'], "\"");
    js::trim(&plain).to_owned()
}

/// The cleaned, non-empty lines of a piece of text.
fn lines_of(text: &str) -> Vec<String> {
    js_re!(r"\r?\n").split(text).map(|each| clean(js::trim(each))).filter(|line| !line.is_empty()).collect()
}

/// `line.split(/(?<=[.!?…])\s+/)`, trimmed and without the empty ones.
fn sentences_of(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut previous: Option<char> = None;
    let mut iter = line.char_indices().peekable();
    while let Some((at, c)) = iter.next() {
        if js::is_space(c) && previous.is_some_and(|p| matches!(p, '.' | '!' | '?' | '…')) {
            let mut end = at + c.len_utf8();
            while let Some(&(next, n)) = iter.peek() {
                if !js::is_space(n) {
                    break;
                }
                end = next + n.len_utf8();
                iter.next();
            }
            out.push(&line[start..at]);
            start = end;
            previous = Some(' ');
            continue;
        }
        previous = Some(c);
    }
    out.push(&line[start..]);
    out.into_iter().map(|each| js::trim(each).to_owned()).filter(|each| !each.is_empty()).collect()
}

/// A closing paragraph this short is a sign-off ("I'll wait for your answer."), not what the reply was about.
const SIGN_OFF: usize = 160;

/// The sentences where a reply asks something of the person: its last paragraph, and, when that is
/// only a short sign-off, the last sentence of the paragraph before it.
fn closing(text: &str) -> Vec<String> {
    let paragraphs: Vec<Vec<String>> = js_re!(r"\r?\n[ \t]*\r?\n").split(text).map(lines_of).filter(|each| !each.is_empty()).collect();
    let sentences: Vec<String> = paragraphs.last().map(|last| last.iter().flat_map(|line| sentences_of(line)).collect()).unwrap_or_default();
    let sign_off = paragraphs.len() > 1 && paragraphs.last().is_some_and(|last| js::len(&last.join(" ")) <= SIGN_OFF) && sentences.len() <= 2;
    let mut out = Vec::new();
    if sign_off && let Some(before) = paragraphs.get(paragraphs.len() - 2) {
        out.extend(before.iter().flat_map(|line| sentences_of(line)).last());
    }
    out.extend(sentences);
    out
}

fn normal(sentence: &str) -> String {
    js_re!(r#"["')\]\s]+$"#).replace(&sentence.to_lowercase(), "").into_owned()
}

const GO: &str = r"(?:continue|proceed|go on|go ahead|keep going|carry on|move on)";
const REST: &str = r"(?:that|this|it|the (?:next|rest|remaining)(?: (?:step|steps|one|ones|part|parts|item|items|of (?:the|my) (?:plan|list|steps|work)))?|(?:the )?next (?:step|steps|one|part|item))";

/// Asking whether to go on: "shall I continue?", "want me to proceed?". Not a question about anything else.
fn continue_ask() -> &'static Regex {
    js_re!(&format!(
        r"^(?:(?:ok(?:ay)?|so|and|great|alright|all right),?\s+)*(?:shall i|should i|shall we|should we|do you want me to|would you like me to|want me to|can i|may i|ready for me to)\s+(?:now\s+|just\s+)?{GO}(?:\s+(?:with|to|on)\s+{REST})?(?:\s+(?:now|then|too))?\s*\?$"
    ))
}

const LEAD: &str = r"(?:(?:ok(?:ay)?|alright|all right|great|good|perfect|so|and|then|now|next|first|finally|well|right|cool)[,.:!\s\u2014\u2013-]+)*";
const WILL: &str =
    r"(?:let me|let's|i'll|i will|i'm going to|i am going to|i'm about to|i am about to|i'm gonna|going to|time to|i need to now|i now need to|i should now)";
const ADV: &str = r"(?:(?:now|next|first|then|just|quickly|also|go ahead and|start by|begin by|proceed to|move on to)\s+)*";
const VERB: &str = r"(?:run|rerun|re-run|execute|check|look|inspect|examine|read|open|view|scan|search|grep|find|list|fetch|pull|download|install|build|compile|test|verify|validate|confirm|review|edit|update|modify|change|fix|patch|apply|write|create|add|implement|refactor|rename|move|delete|remove|commit|push|deploy|start|begin|continue|proceed|dig|try|make|do|set|configure|see|take|get|go|work|tackle|handle|address|investigate|diagnose|debug|reproduce|migrate|generate|draft|prepare)";

/// A step named as the next thing to do: "let me now run the tests", "next I'll update the config".
fn names_step() -> &'static Regex {
    js_re!(&format!(r"^(?:[^\n\r\u2028\u2029]{{0,120}}?[,;:\u2014\u2013-]\s*)?{LEAD}{WILL}\s+{ADV}{VERB}\b"))
}

/// Words that make an "I'll..." an offer, a promise for later, or a goodbye rather than the next step.
fn not_next() -> &'static Regex {
    js_re!(
        r"\b(?:if you(?:'d)? (?:need|want|like|prefer|wish)|if needed|if that helps|whenever|when you(?:'re)?|once you|should you|unless|feel free|let me know|happy to|glad to|here (?:if|to|for)|be here|on standby|at your service|check back|check in|later|tomorrow|next time|in the future|until)\b"
    )
}

/// Saying that the reply is waiting for the person.
fn waiting() -> [&'static Regex; 6] {
    [
        js_re!(
            r"\b(?:i'll|i will|i'm going to|i am going to|i shall)\s+(?:just\s+)?(?:wait|hold off|hold on|pause|stand by|sit tight)\b(?:\s+(?:here\s+)?(?:for|on|until|till)\s+(?:your|you|an? (?:answer|reply|response|go-ahead|confirmation|decision|approval)|confirmation|input|approval|the person|their)\b|\s*(?:here)?[.!]?$)"
        ),
        js_re!(r"\b(?:waiting|awaiting|await)\s+(?:for\s+|on\s+)?(?:your|you|the person's|their)\b"),
        js_re!(r"\blet me know (?:which|what|how|whether|when|where|who)\b"),
        js_re!(
            r"\b(?:once|after|when|until|till|as soon as) you(?:'ve)? (?:confirm|answer|reply|respond|tell|let me know|provide|approve|choose|decide|pick|share|send|give|specify|say)"
        ),
        js_re!(r"\bplease (?:confirm|choose|tell me|let me know|reply|answer|respond|provide|specify|clarify|advise|pick|decide|approve|share|send)\b"),
        js_re!(r"\bi(?:'ll| will)? need (?:your|you to|a decision|a go-ahead|a confirmation|an answer)\b"),
    ]
}

/// Whether a reply ends with something for the person: a question other than whether to go on, or
/// the words of one waiting for them.
pub fn asks_user(text: &str) -> bool {
    closing(text).iter().any(|sentence| {
        let said = normal(sentence);
        (said.ends_with('?') && !continue_ask().is_match(&said)) || waiting().iter().any(|waiting| waiting.is_match(&said))
    })
}

/// Whether a reply ends having named the next step (or asked to go on) without doing it.
pub fn names_next_step(text: &str) -> bool {
    let Some(sentence) = lines_of(text).last().and_then(|line| sentences_of(line).pop()) else { return false };
    let said = normal(&sentence);
    if continue_ask().is_match(&said) {
        return true;
    }
    if said.ends_with('?') || not_next().is_match(&said) || js_re!(r"^if\b").is_match(&said) {
        return false;
    }
    names_step().is_match(&said)
}

/// Only an entire assistant reply can request silence. Quotes and explanations stay ordinary text.
pub const SILENT: &str = "[SILENT]";

pub fn is_silent(text: &str) -> bool {
    js::trim(text) == SILENT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_or_a_wait_is_for_the_person() {
        assert!(asks_user("Done with the first part.\n\nWhich one do you want?"));
        assert!(asks_user("I changed it. Which file?\n\nI'll wait for your answer."));
        assert!(!asks_user("Shall I continue?"));
        assert!(!asks_user("All done."));
    }

    #[test]
    fn a_reply_that_names_the_next_step_without_doing_it_is_caught() {
        assert!(names_next_step("Tests pass. Now let me run the linter."));
        assert!(names_next_step("Shall I proceed with the next step?"));
        assert!(!names_next_step("Let me know if you want more."));
        assert!(!names_next_step("If you need anything, I'll be here."));
        assert!(!names_next_step("Done."));
    }

    #[test]
    fn only_the_whole_reply_is_silent() {
        assert!(is_silent("  [SILENT]\n"));
        assert!(!is_silent("It said [SILENT]"));
    }
}
