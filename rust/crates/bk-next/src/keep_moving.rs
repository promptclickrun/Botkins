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

// ── Waiting for its own command ───────────────────────────────────────────────────────────────

// The engine knows that a command is still running and nothing more: a test suite and a dev server
// look the same to it. The reply is where the bot says which it is, so these rules read the reply.
// They ask for a named piece of work that ends (JOB). Holding a turn for a server would never end,
// while missing a wait only ends the turn early. `contracts/command-wait-v1.json` has the cases that
// every host must decide alike.

/// Work that ends by itself, and what comes out of it.
const JOB: &str = r"\b(?:suites?|tests?|specs?|shards?|builds?|compil(?:e|ation)|type-?checks?|lint(?:er|ing)?|checks?|runs?|commands?|install(?:s|ation)?|migrations?|benchmarks?|exports?|imports?|downloads?|uploads?|renders?|scans?|backups?|audits?|evals?)\b";
/// Only where the reply says it is waiting: "the script is still running" can be one that was left on.
const RESULT: &str = r"\b(?:jobs?|scripts?|results?|outputs?|process|task)\b";
/// What stays up until somebody stops it, or shows a build that is up.
const SERVICE: &str = r"\b(?:servers?|apps?|applications?|site|website|page|previews?|services?|daemons?|watchers?|containers?|tunnels?|proxy|emulators?|simulators?|metro|storybook|localhost|https?|ports?|phone|device|browser|requests?|connections?|clients?|changes|events|input)\b";
/// Somebody else who works for the bot. Their result has its own way back.
const HELPER: &str = r"\b(?:workers?|sub-?agents?|agents?|teammates?|helpers?|bots?|reviewers?|reviews?|approvals?|you|your)\b";

fn has_job() -> &'static Regex {
    js_re!(JOB)
}

fn has_result() -> &'static Regex {
    js_re!(&format!("{JOB}|{RESULT}"))
}

/// Tests in watch mode go on until somebody stops them, though tests end by themselves.
fn in_watch_mode(phrase: &str) -> bool {
    js_re!(r"\bwatch[ -]mode\b|--watch\b").is_match(phrase)
}

/// Work on another computer: the bot's own only while one of its commands follows it.
fn is_remote(phrase: &str) -> bool {
    js_re!(r"\b(?:ci|github|actions|workflows?|pipelines?|prs?|pull requests?|remote|deploy(?:s|ment)?|testflight|firebase)\b").is_match(phrase)
}

fn follows_remote(command: &str) -> bool {
    js_re!(r"\b(?:gh|glab|ssh)\b|\bcurl\b[^\n\r\u2028\u2029]*\bhttps:").is_match(command)
}

/// "The checks" are a pull request's, unless the reply calls them local or a running command is one.
fn says_checks(phrase: &str) -> bool {
    js_re!(r"\bchecks\b").is_match(phrase)
}

fn says_local(phrase: &str) -> bool {
    js_re!(r"\blocal(?:ly)?\b").is_match(phrase)
}

fn runs_checks(command: &str) -> bool {
    js_re!(r"\bchecks?\b|\btype-?check|\blint|\btsc\b").is_match(command)
}

/// A command that watches files never ends. `gh pr checks --watch` and `gh run watch` do.
fn is_endless(command: &str) -> bool {
    js_re!(r#"(?i)--watch(?:-?all)?(?:=true)?(?:[\s;&|"')]|$)|(?:^|[\s:])watch(?:[\s;&|"')]|$)|\btsc\b[^\n\r\u2028\u2029]*\s-w(?:\s|$)|\bnodemon\b"#)
        .is_match(command)
}

/// "Waiting on the full suite", "I'll wait for the build to finish": what is waited for.
fn waits_for() -> &'static Regex {
    js_re!(&format!(
        r"^(?:[^:]{{0,60}}:\s*)?{LEAD}(?:(?:i'm|i am|we're|just|still|now|only|currently)\s+)*(?:(?:waiting|awaiting)|(?:i'll|i will|i'm going to|i am going to)\s+(?:(?:just|now)\s+)?wait)\s+(?:(?:on|for|until|till)\s+)?([^\n\r\u2028\u2029]+)$"
    ))
}

/// "The tests are still running", "the build hasn't finished yet": what goes on, and the words after it.
fn still_going() -> &'static Regex {
    js_re!(
        r"^([^\n\r\u2028\u2029]{1,80}?)(?::|'s|'re|\s+(?:is|are))?\s+(?:all\s+)?(?:still\s+(?:running|going|in progress|building|compiling|installing)|(?:hasn't|haven't|has not|have not)\s+(?:finished|completed|ended))\b([^\n\r\u2028\u2029]*)$"
    )
}

/// "It will wake me when it finishes", "I'll report once the suite is done": what has to end first.
fn when_done(sentence: &str) -> Option<&str> {
    if js_re!(r"\bif\b").is_match(sentence)
        || !js_re!(r"\b(?:i'll|i will|i'm going to|i am going to|wakes? me|resumes? me|notif(?:y|ies) me)\b").is_match(sentence)
    {
        return None;
    }
    let done = js_re!(
        r"\b(?:once|when|after|as soon as|until|till)\s+([^\n\r\u2028\u2029]{1,60}?)(?:'s|\s+(?:is|are|has|have))?\s+(?:all\s+)?(?:finish(?:es|ed)?|completed?s?|ends?|ended|done|exits?|exited|pass(?:es|ed)?|succeeds?|returns?)\b"
    );
    Some(done.captures(sentence)?.get(1)?.as_str())
}

/// What a phrase is about: "the tests against the dev server" is about the tests.
fn head_of(phrase: &str) -> String {
    js_re!(r"\s(?:against|using|with|for|from|of|in|on|that|which|so|because|before)\s[^\n\r\u2028\u2029]*$").replace(phrase, "").into_owned()
}

/// Without what it runs beside, or what comes after it: "still running beside the watcher", "before I open the PR".
fn without_asides(phrase: &str) -> String {
    js_re!(r"\s(?:against|with|using|beside|besides|alongside|next to|before|after|because)\s[^\n\r\u2028\u2029]*$").replace(phrase, "").into_owned()
}

/// Not a server's, a helper's or a person's, nor something that watches.
fn is_own(phrase: &str) -> bool {
    !js_re!(&format!("{SERVICE}|{HELPER}")).is_match(phrase) && !in_watch_mode(phrase)
}

/// What a reply that was given while commands still run says of them.
struct Waits {
    /// Its sentences, without the questions.
    said: Vec<String>,
    /// One of the commands follows work on another computer.
    following: bool,
    /// One of them runs checks on this one.
    checking: bool,
}

impl Waits {
    fn is_here(&self, phrase: &str) -> bool {
        self.following || (!is_remote(phrase) && (!says_checks(phrase) || self.checking || says_local(phrase)))
    }

    /// `place` is all that is said about the job: "still running in the simulator", "still running on CI".
    fn names(&self, phrase: &str, job: &Regex, place: &str) -> bool {
        let (head, about) = (head_of(phrase), without_asides(place));
        (job.is_match(&head) || (self.following && is_remote(&head))) && is_own(&head) && !in_watch_mode(&about) && self.is_here(&about)
    }

    /// "It" can be anything the reply spoke of. "I'll let you know" is not about the person.
    fn is_it(&self, phrase: &str) -> bool {
        js_re!(r"^(?:it|that|this|they|them|these|those|everything)\b").is_match(phrase)
            && self.said.iter().all(|each| is_own(&js_re!(r"\byou\b").replace_all(each, "")) && self.is_here(each))
    }

    fn waits(&self, phrase: &str) -> bool {
        self.names(phrase, has_result(), phrase) || self.is_it(phrase)
    }

    fn in_clause(&self, clause: &str) -> bool {
        if waits_for().captures(clause).is_some_and(|wait| self.waits(&wait[1])) {
            return true;
        }
        let Some(going) = still_going().captures(clause) else { return false };
        let (subject, rest) = (&going[1], &going[2]);
        !js_re!(r"\b(?:if|when|whether|unless|no|none|was|were|had|been)\b").is_match(subject)
            && self.names(subject, has_job(), clause)
            && is_own(&without_asides(rest))
    }

    fn in_sentence(&self, sentence: &str) -> bool {
        when_done(sentence).is_some_and(|done| self.waits(done))
            || js_re!(r"\s*[;,\u2013\u2014]\s*|\s+(?:and|but|so|while)\s+").split(sentence).any(|clause| self.in_clause(clause))
    }
}

/// Whether a reply says it is waiting for a command the bot left running, anywhere in it: "Waiting on
/// the full suite; it will wake me when it finishes. Nothing is pushed yet." `commands` are the ones
/// still running. A server, a watcher, a helper, a person, or a remote job no command follows is not
/// such a wait.
pub fn awaits_command<'a>(text: &str, commands: impl Iterator<Item = &'a str>) -> bool {
    let running: Vec<&str> = commands.collect();
    let here = || running.iter().filter(|command| !follows_remote(command));
    let following = running.iter().any(|command| follows_remote(command));
    // Nothing that runs will finish, whatever the reply says.
    if !running.is_empty() && !following && running.iter().all(|command| is_endless(command)) {
        return false;
    }
    let checking = here().any(|command| !is_endless(command) && runs_checks(command));
    // "Server tests" are tests: the word before a job only says which one.
    let kind = js_re!(&format!(r"(?:{SERVICE}|{HELPER})(?:-\w+)?\s+(?:(?:and|or|&)\s+\w+\s+)?({JOB})"));
    let aside = js_re!(r",\s+(in watch[ -]mode)");
    let prose = js_re!(r"```(?s:.)*?(?:```|$)").replace_all(text, "");
    let sentences = lines_of(&prose).iter().flat_map(|line| sentences_of(line)).map(|each| normal(&each)).collect::<Vec<_>>();
    let told = |each: &String| aside.replace_all(&kind.replace_all(each, "$1"), " $1").into_owned();
    let said = sentences.iter().filter(|each| !each.ends_with('?')).map(told).collect();
    let waits = Waits { said, following, checking };
    waits.said.iter().any(|sentence| waits.in_sentence(sentence))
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
    fn a_wait_for_its_own_command_is_told_as_every_host_tells_it() {
        let contract: Value = serde_json::from_str(include_str!("../../../../contracts/command-wait-v1.json")).expect("the contract");
        assert_eq!(contract.whole("version"), Some(1));
        let wrong: Vec<&Value> = contract
            .list("cases")
            .iter()
            .filter(|case| {
                let commands = case.texts("commands");
                Some(awaits_command(case.text("reply").expect("a reply"), commands.into_iter())) != case.at("waits").as_bool()
            })
            .collect();
        assert!(contract.list("cases").len() > 40 && wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn only_the_whole_reply_is_silent() {
        assert!(is_silent("  [SILENT]\n"));
        assert!(!is_silent("It said [SILENT]"));
    }
}
