//! Keeping the work moving: when a turn that ended should get one more. Follows desktop/keep-moving.mjs
//! (the workspace runs these rules; this file only decides).
//!
//! A turn used to end whenever the model's reply ended, even with plan steps still open or right after
//! the model said "next I'll...". Three bounded rules give it one more turn in the same session:
//! plan auto-continue (at most 8 per chain, and not when the same open steps come back unchanged), the
//! "next step" catch (at most 2 per chain), and queued messages from one sender read together in one
//! turn ([`take_batch`]). Every rule yields to the person: a question to them, an open request, Stop, a
//! message waiting in the queue, or a routine or Proactive run all end the chain.

use std::collections::VecDeque;

use bk_base::{Json, Value, js};

use crate::{
    rx::{pattern, re},
    util::Fields,
};

/// Continuations in one chain, of both kinds together.
pub const MAX_CONTINUATIONS: usize = 8;
/// Of those, how many may be the "next step" catch.
pub const MAX_NEXT_STEP: usize = 2;

/// The steps of a plan (canvas `map_todos`) that are not done yet.
pub fn open_steps(todos: &Value) -> Vec<&Value> {
    todos.as_array().map(|todos| todos.iter().filter(|todo| matches!(todo.text("status"), Some("pending" | "in_progress"))).collect()).unwrap_or_default()
}

/// Starting a pending step is progress. Rewording or reordering the same steps isn't.
pub fn open_signature(open: &[&Value]) -> String {
    let mut pairs: Vec<Value> = open
        .iter()
        .map(|step| Value::Array(vec![step.get("id").map_or_else(|| "undefined".to_owned(), js::string).into(), step.at("status").clone()]))
        .collect();
    // `sort()` compares the pairs as the text `id,status`, by UTF-16 units.
    pairs.sort_by_cached_key(|pair| {
        pair.as_array().map(|pair| pair.iter().map(js::string).collect::<Vec<_>>().join(",")).unwrap_or_default().encode_utf16().collect::<Vec<u16>>()
    });
    js::stringify(&Value::Array(pairs))
}

/// `String(text ?? "")`, as one line.
fn one_line(text: &Value) -> String {
    if text.is_null() { String::new() } else { js::one_line(&js::string(text)) }
}

/// The note that goes to the model when a turn ended with open plan steps.
pub fn plan_note(open: &[&Value], count: usize) -> String {
    let mut lines =
        vec!["[Botkins] This is an automatic note from Botkins, not from the person. You ended your turn, but these plan steps are still open:".to_owned()];
    lines.extend(
        open.iter()
            .map(|step| format!("- {}: {}", if step.text("status") == Some("in_progress") { "in progress" } else { "pending" }, one_line(step.at("title")))),
    );
    lines.push("Pick up where you left off and work through them. The person can already read your previous reply, so don't restate it, and don't ask whether to keep going. This note gives no permission for anything risky. If a step needs the person's approval or input, or you're stuck, say that in one short sentence and stop.".to_owned());
    lines.push(format!("(Botkins kept going {count} of {MAX_CONTINUATIONS} times.)"));
    lines.join("\n")
}

/// The note for a reply that named the next step, or asked whether to go on, without doing it.
pub const STALL_NOTE: &str = "[Botkins] This is an automatic note from Botkins, not from the person. Your last reply said what you'd do next but stopped before doing it. Go ahead and do that step now. If it needs the person's approval or input, say so in one short sentence and stop.";

// ── Reading the end of a reply ──────────────────────────────────────────────────────────────────

pattern!(LIST_MARKER, r"^(?:[>\-*•+]\s+|\d+[.)]\s+)+");
pattern!(EMPHASIS, r"[*_~]+");
pattern!(PARAGRAPH_BREAK, r"\r?\n[ \t]*\r?\n");
pattern!(ENDING, r#"["')\]\s]+$"#);

/// A line without its list marker, markdown emphasis or curly quotes.
fn clean(line: &str) -> String {
    let line = LIST_MARKER.replace(line, "");
    let line = EMPHASIS.replace_all(&line, "");
    let line = line.replace(['‘', '’'], "'").replace(['“', '”'], "\"");
    js::trim(&line).to_owned()
}

/// The cleaned, non-empty lines of a piece of text.
fn lines_of(text: &str) -> Vec<String> {
    crate::util::split_lines(text).into_iter().map(|each| clean(js::trim(each))).filter(|line| !line.is_empty()).collect()
}

/// The reply's last non-empty line, without a list marker or markdown emphasis.
fn last_line(text: &str) -> String {
    lines_of(text).pop().unwrap_or_default()
}

/// `line.split(/(?<=[.!?…])\s+/)`, trimmed and without the empty ones.
fn sentences_of(line: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let (mut start, mut previous) = (0, ' ');
    let mut chars = line.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if js::is_space(c) && matches!(previous, '.' | '!' | '?' | '…') {
            sentences.push(&line[start..at]);
            let mut end = at + c.len_utf8();
            while let Some(&(next_at, next)) = chars.peek() {
                if !js::is_space(next) {
                    break;
                }
                end = next_at + next.len_utf8();
                chars.next();
            }
            start = end;
            previous = c;
            continue;
        }
        previous = c;
    }
    sentences.push(&line[start..]);
    sentences.into_iter().map(|each| js::trim(each).to_owned()).filter(|each| !each.is_empty()).collect()
}

/// A closing paragraph this short is a sign-off ("I'll wait for your answer."), not what the reply was about.
const SIGN_OFF: usize = 160;

/// The sentences where a reply asks something of the person: its last paragraph, and, when that is only
/// a short sign-off, the last sentence of the paragraph before it ("Which one?" ... "Thanks!").
fn closing(text: &str) -> Vec<String> {
    let paragraphs: Vec<Vec<String>> = PARAGRAPH_BREAK.split(text).map(lines_of).filter(|each| !each.is_empty()).collect();
    let Some(last) = paragraphs.last() else { return Vec::new() };
    let sentences: Vec<String> = last.iter().flat_map(|line| sentences_of(line)).collect();
    let sign_off = paragraphs.len() > 1 && js::len(&last.join(" ")) <= SIGN_OFF && sentences.len() <= 2;
    let mut out = Vec::new();
    if sign_off && let Some(before) = paragraphs[paragraphs.len() - 2].iter().flat_map(|line| sentences_of(line)).last() {
        out.push(before);
    }
    out.extend(sentences);
    out
}

fn normal(sentence: &str) -> String {
    ENDING.replace(&sentence.to_lowercase(), "").into_owned()
}

const GO: &str = "(?:continue|proceed|go on|go ahead|keep going|carry on|move on)";
const REST: &str = "(?:that|this|it|the (?:next|rest|remaining)(?: (?:step|steps|one|ones|part|parts|item|items|of (?:the|my) (?:plan|list|steps|work)))?|(?:the )?next (?:step|steps|one|part|item))";

// Asking whether to go on: "shall I continue?", "want me to proceed?". Not a question about anything else.
pattern!(
    CONTINUE_ASK,
    &format!(
        "^(?:(?:ok(?:ay)?|so|and|great|alright|all right),?\\s+)*(?:shall i|should i|shall we|should we|do you want me to|would you like me to|want me to|can i|may i|ready for me to)\\s+(?:now\\s+|just\\s+)?{GO}(?:\\s+(?:with|to|on)\\s+{REST})?(?:\\s+(?:now|then|too))?\\s*\\?$"
    )
);

const LEAD: &str = "(?:(?:ok(?:ay)?|alright|all right|great|good|perfect|so|and|then|now|next|first|finally|well|right|cool)[,.:!\\s\\u2014\\u2013-]+)*";
const WILL: &str =
    "(?:let me|let's|i'll|i will|i'm going to|i am going to|i'm about to|i am about to|i'm gonna|going to|time to|i need to now|i now need to|i should now)";
const ADV: &str = "(?:(?:now|next|first|then|just|quickly|also|go ahead and|start by|begin by|proceed to|move on to)\\s+)*";
const VERB: &str = "(?:run|rerun|re-run|execute|check|look|inspect|examine|read|open|view|scan|search|grep|find|list|fetch|pull|download|install|build|compile|test|verify|validate|confirm|review|edit|update|modify|change|fix|patch|apply|write|create|add|implement|refactor|rename|move|delete|remove|commit|push|deploy|start|begin|continue|proceed|dig|try|make|do|set|configure|see|take|get|go|work|tackle|handle|address|investigate|diagnose|debug|reproduce|migrate|generate|draft|prepare)";

// A step named as the next thing to do: "let me now run the tests", "next I'll update the config".
pattern!(NAMES_STEP, &format!("^(?:.{{0,120}}?[,;:\\u2014\\u2013-]\\s*)?{LEAD}{WILL}\\s+{ADV}{VERB}\\b"));

// Words that make an "I'll..." an offer, a promise for later, or a goodbye rather than the next step.
pattern!(
    NOT_NEXT,
    r"\b(?:if you(?:'d)? (?:need|want|like|prefer|wish)|if needed|if that helps|whenever|when you(?:'re)?|once you|should you|unless|feel free|let me know|happy to|glad to|here (?:if|to|for)|be here|on standby|at your service|check back|check in|later|tomorrow|next time|in the future|until)\b"
);
pattern!(STARTS_IF, r"^if\b");

// Saying that the reply is waiting for the person: "I'll wait for your answer", "let me know which...", "once you confirm...".
static WAITING: std::sync::LazyLock<Vec<regex::Regex>> = std::sync::LazyLock::new(|| {
    [
        r"\b(?:i'll|i will|i'm going to|i am going to|i shall)\s+(?:just\s+)?(?:wait|hold off|hold on|pause|stand by|sit tight)\b(?:\s+(?:here\s+)?(?:for|on|until|till)\s+(?:your|you|an? (?:answer|reply|response|go-ahead|confirmation|decision|approval)|confirmation|input|approval|the person|their)\b|\s*(?:here)?[.!]?$)",
        r"\b(?:waiting|awaiting|await)\s+(?:for\s+|on\s+)?(?:your|you|the person's|their)\b",
        r"\blet me know (?:which|what|how|whether|when|where|who)\b",
        r"\b(?:once|after|when|until|till|as soon as) you(?:'ve)? (?:confirm|answer|reply|respond|tell|let me know|provide|approve|choose|decide|pick|share|send|give|specify|say)",
        r"\bplease (?:confirm|choose|tell me|let me know|reply|answer|respond|provide|specify|clarify|advise|pick|decide|approve|share|send)\b",
        r"\bi(?:'ll| will)? need (?:your|you to|a decision|a go-ahead|a confirmation|an answer)\b",
    ]
    .into_iter()
    .map(re)
    .collect()
});

/// Whether a reply ends with something for the person: a question other than whether to go on, or the
/// words of one waiting for them. Looks at the closing paragraph (and the question before a short
/// sign-off), not just the last line, so "Which one?" followed by "I'll wait for your answer." still counts.
pub fn asks_user(text: &str) -> bool {
    closing(text).iter().any(|sentence| {
        let said = normal(sentence);
        (said.ends_with('?') && !CONTINUE_ASK.is_match(&said)) || WAITING.iter().any(|waiting| waiting.is_match(&said))
    })
}

/// Whether a reply ends having named the next step (or asked to go on) without doing it.
pub fn names_next_step(text: &str) -> bool {
    let Some(sentence) = sentences_of(&last_line(text)).pop() else { return false };
    let said = normal(&sentence);
    if CONTINUE_ASK.is_match(&said) {
        return true;
    }
    if said.ends_with('?') || NOT_NEXT.is_match(&said) || STARTS_IF.is_match(&said) {
        return false;
    }
    NAMES_STEP.is_match(&said)
}

// ── The decision ────────────────────────────────────────────────────────────────────────────────

/// The continuations so far in a chain.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Chain {
    /// How many turns the chain has had.
    pub count: usize,
    /// How many of them made no progress.
    pub stalls: usize,
    /// What the open steps looked like at the last turn.
    pub signature: Option<String>,
}

/// How much of a plan is open.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Plan {
    /// How many steps are open.
    pub open: usize,
    /// How many steps there are.
    pub total: usize,
}

impl Plan {
    fn to_json(self) -> Value {
        Fields::new().put("open", self.open).put("total", self.total).value()
    }
}

/// Why a turn gets one more.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// The plan has steps that are open.
    Plan,
    /// The model said what comes next.
    NextStep,
}

/// What happens when a turn has ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Move {
    /// Another turn, with `input` as its message.
    Continue {
        /// Why there is one more.
        reason: Reason,
        /// The steps that are open.
        open: Vec<Value>,
        /// What the open steps looked like.
        signature: Option<String>,
        /// The plan, when there is one.
        plan: Option<Plan>,
        /// The message of the next turn.
        input: String,
    },
    /// The chain ends; `stopped_open` when open steps remain.
    Stop {
        /// The plan, when there is one.
        plan: Option<Plan>,
        /// Whether steps were still open.
        stopped_open: bool,
    },
}

impl Move {
    /// The decision as the JavaScript returns it.
    pub fn to_json(&self) -> Value {
        match self {
            Move::Continue { reason, open, signature, plan, input } => Fields::new()
                .put("move", "continue")
                .put("reason", if *reason == Reason::Plan { "plan" } else { "next-step" })
                .put("open", Value::Array(open.clone()))
                .maybe("signature", signature.clone())
                .maybe("plan", plan.map(Plan::to_json))
                .put("input", input.clone())
                .value(),
            Move::Stop { plan, stopped_open } => {
                Fields::new().put("move", "stop").maybe("plan", plan.map(Plan::to_json)).put("stoppedOpen", *stopped_open).value()
            }
        }
    }
}

/// What happens when a turn has ended. `blocked` is a reason from the host (the person pressed Stop, a
/// message waits, a request is open...).
pub fn next_move(text: &str, todos: &Value, chain: &Chain, blocked: bool) -> Move {
    let open = open_steps(todos);
    let plan = todos.as_array().filter(|todos| !todos.is_empty()).map(|todos| Plan { open: open.len(), total: todos.len() });
    let stop = Move::Stop { plan, stopped_open: !open.is_empty() };
    if blocked || asks_user(text) || chain.count >= MAX_CONTINUATIONS {
        return stop;
    }
    if !open.is_empty() {
        let signature = open_signature(&open);
        // The same steps again: another continuation would only repeat the last one.
        if Some(&signature) == chain.signature.as_ref() {
            return stop;
        }
        return Move::Continue {
            reason: Reason::Plan,
            input: plan_note(&open, chain.count + 1),
            open: open.into_iter().cloned().collect(),
            signature: Some(signature),
            plan,
        };
    }
    if chain.stalls < MAX_NEXT_STEP && names_next_step(text) {
        return Move::Continue { reason: Reason::NextStep, open: Vec::new(), signature: None, plan, input: STALL_NOTE.to_owned() };
    }
    stop
}

// ── Queued messages ─────────────────────────────────────────────────────────────────────────────

/// Who a queued message, or the turn under way, is from, as one key to compare: a channel's guest by their link and
/// id, an outside agent by its own id, a member by theirs, and the owner otherwise. An agent is nobody's author, so without its id
/// here its messages would be read together with the owner's and steered into the owner's turn, under
/// the owner's name and the owner's tools. One agent's own messages still go together, and two agents
/// never do. A bot's mark is left as it always was: a task's or a teammate's turn is the person's to steer.
pub fn sender_key(item: &Value) -> String {
    // The person's own message on a channel runs with their approval level: never in one turn with anybody else's.
    if item.truthy("channelOwner") {
        return "channel-owner".to_owned();
    }
    let from = item.at("from");
    let agent = from.text("kind") == Some("agent");
    let outside = agent || from.text("kind") == Some("guest");
    // `agentOriginOf`: the turn's own mark, else an outside agent's or a guest's `from`.
    let origin = if item.at("agentOrigin").is_null() { outside.then_some(from) } else { Some(item.at("agentOrigin")) };
    if let Some(origin) = origin.filter(|origin| bk_base::json::truthy(origin)) {
        if origin.text("kind") == Some("guest") {
            return format!("guest:{}:{}", js::string(origin.at("linkId")), js::string(origin.at("id")));
        }
        let id = origin.at("agentId");
        return format!("{}{}", if agent { "agent:" } else { "delegated:" }, if id.is_null() { String::new() } else { js::string(id) });
    }
    let member = item.at("author").at("memberId");
    if bk_base::json::truthy(member) { format!("member:{}", js::string(member)) } else { "owner".to_owned() }
}

/// Whether a queued message may be read together with the ones beside it: a command (`/compact`) and a
/// spoken line each need a turn of their own. A recipe event is data, not a person's message. A message
/// a hook sent (`hookChain`) is its own turn: read with another, its chain would be lost and the hook
/// would run again.
pub fn mergeable(item: &Value) -> bool {
    item.text("text").is_some_and(|text| !text.starts_with('/'))
        && ["voiceId", "taskId", "taskReviewId", "recipeEvent", "hookChain", "retryOf"].iter().all(|key| !item.truthy(key))
}

/// `isDeepStrictEqual` for JSON: the same values, whatever order an object's fields are in.
fn deep_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(a)), Some(Value::Array(b))) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| deep_equal(Some(a), Some(b))),
        (Some(Value::Object(a)), Some(Value::Object(b))) => a.len() == b.len() && a.iter().all(|(key, a)| deep_equal(Some(a), b.get(key))),
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Takes the next turn's messages off the front of a chat's queue: the first one, and each message
/// after it from the same sender that can be read with it (one person, or one outside agent). A message
/// from someone else, or one that needs its own turn, ends the run and stays in the queue, so turns
/// keep their order and an agent's words are never read as a person's. `accepts` lets the host refuse
/// one that can't be sent (a mentioned record is gone).
pub fn take_batch(list: &mut VecDeque<Value>, accepts: &dyn Fn(&Value) -> bool) -> (Option<Value>, Vec<Value>) {
    let Some(first) = list.pop_front() else { return (None, Vec::new()) };
    let mut rest = Vec::new();
    // Only the first message chooses the project speaker and model for the whole batch.
    if mergeable(&first) {
        let key = sender_key(&first);
        while let Some(next) = list.front() {
            let together = mergeable(next)
                && sender_key(next) == key
                && deep_equal(next.get("agent"), first.get("agent"))
                && (next.at("notify") == &Value::Bool(false)) == (first.at("notify") == &Value::Bool(false))
                && accepts(next);
            if !together {
                break;
            }
            rest.extend(list.pop_front());
        }
    }
    (Some(first), rest)
}

/// The prompt of a turn that starts with several messages. `parts` are the messages' prompts, in order;
/// `agent` is an outside agent's name when they are an agent's, so a batch of an agent's is never told
/// as the person's. A person's reads as it did.
pub fn merged_prompt(parts: &[String], agent: Option<&str>) -> String {
    let who = match agent {
        Some(agent) if !agent.is_empty() => format!("{agent}, an external agent, sent"),
        _ => "The person sent".to_owned(),
    };
    let numbered: Vec<String> = parts.iter().enumerate().map(|(i, part)| format!("Message {}:\n{part}", i + 1)).collect();
    format!(
        "[Botkins] {who} {} messages while you were busy. Here they are in order; read them all before you reply.\n\n{}",
        parts.len(),
        numbered.join("\n\n")
    )
}
