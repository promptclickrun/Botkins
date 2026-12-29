//! What a reply leaves in the chat: the text that streams in is cut into updates and a final reply,
//! and a card's answer becomes a receipt. Follows desktop/transcript.mjs.
//!
//! The JavaScript keeps the raw text of each cut segment in a `WeakMap` by message object. Here it
//! is [`Live::raw_text`], by the message's place in the chat.

use std::collections::{HashMap, HashSet};

use bk_base::{Json, JsonMut, Value, js, now_ms, uuid};
use bk_state::{Chat, Message, Run};

use crate::{
    Live,
    ask::answers_receipt,
    rx::pattern,
    silent_reply::{is_silent, spoken},
    util::{join, same},
};

/// A cut is classified by its cause, never by the amount or shape of the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Boundary {
    Wait { progress_only: bool },
    Presentation,
    Message,
    Work,
    Progress,
    Interruption,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Purpose {
    #[default]
    Unmarked,
    Commentary,
    Answer,
}

#[derive(Debug, Default, Clone)]
pub(crate) struct Delivery {
    purpose: Purpose,
    // Chat positions are stable within a live reply, including across full snapshots.
    cuts: HashMap<usize, (Boundary, Purpose)>,
    // A later action or steer invalidates even a wait with the very same clock reading.
    floor: usize,
    previous: HashSet<String>,
    // Host-generated identifiers. A provider's own IDs can contain private
    // data. Several sources can form one visible segment without a cut.
    answer: Option<String>,
    segment: Option<String>,
    finalized: bool,
}

/// Link can associate the beginning of a visible stream with its eventual
/// message, without changing cursor offsets or exposing provider IDs.
impl Live {
    /// A new provider item following an explicit answer can be commentary.
    /// Seal the answer before a later phase marker can relabel its text.
    /// Ignore stale snapshots, empty deltas and continuations of this item.
    pub fn split_before(&self, data: &Value) -> bool {
        if self.stream.is_empty() || self.delivery.finalized || (self.delivery.purpose == Purpose::Unmarked && data.text("phase") != Some("commentary")) {
            return false;
        }
        let Some(id) = data.filled("messageId") else { return false };
        self.source_message_id.as_ref().and_then(Value::as_str).is_some_and(|previous| previous != id)
            && !self.delivery.previous.contains(id)
            && (data.filled("deltaContent").is_some() || data.filled("content").is_some())
    }

    pub fn ends_with_commentary(&self) -> bool {
        self.delivery.purpose == Purpose::Commentary && !self.stream.is_empty()
    }

    /// Closed labels for the internal diagnostic. No provider ID, text,
    /// original chat position or author identifier enters this record.
    pub fn classification(&self, index: usize, delivered: bool) -> (&'static str, &'static str, &'static str) {
        let cut = self.delivery.cuts.get(&index);
        let (boundary, purpose) = cut.map_or(("end", self.delivery.purpose), |&(boundary, purpose)| {
            (
                match boundary {
                    Boundary::Wait { progress_only: true } => "progress-wait",
                    Boundary::Wait { progress_only: false } => "wait",
                    Boundary::Presentation => "presentation",
                    Boundary::Message => "message",
                    Boundary::Work => "work",
                    Boundary::Progress => "progress",
                    Boundary::Interruption => "interruption",
                },
                purpose,
            )
        });
        let intention = match purpose {
            Purpose::Commentary => "commentary",
            Purpose::Answer => "answer",
            Purpose::Unmarked => "unmarked",
        };
        let reason = match (delivered, boundary, purpose) {
            (true, "end", _) => "terminal",
            (true, "wait", Purpose::Unmarked) => "unmarked-wait",
            (true, "message", Purpose::Unmarked) => "unmarked-item",
            (true, _, Purpose::Answer) => "explicit-answer",
            (true, _, _) => "presentation",
            (false, _, Purpose::Commentary) => "commentary",
            (false, "progress-wait" | "progress", _) => "progress",
            (false, "work" | "interruption", _) => boundary,
            (false, _, _) if !self.delivery.finalized => "unfinished",
            (false, _, _) if index < self.delivery.floor => "superseded",
            (false, _, _) => "intervening-message",
        };
        (boundary, intention, reason)
    }

    pub fn reply_identity(&self, stream: &str) -> Option<(&str, &str)> {
        if stream.is_empty() || self.delivery.finalized || !self.stream.starts_with(stream) {
            return None;
        }
        Some((self.delivery.answer.as_deref()?, self.delivery.segment.as_deref()?))
    }
}

impl Delivery {
    fn begin_segment(&mut self) {
        self.answer.get_or_insert_with(uuid);
        self.segment.get_or_insert_with(uuid);
    }

    fn stamp(&mut self, message: &mut Message) {
        if let Some(segment) = self.segment.take()
            && let Some(group) = &self.answer
        {
            message.extra.put("segmentId", segment);
            message.extra.put("answerId", group.clone());
        }
    }

    fn candidate(&self, index: usize) -> bool {
        index >= self.floor
            && matches!(
                self.cuts.get(&index),
                Some(
                    (Boundary::Presentation | Boundary::Message | Boundary::Wait { progress_only: false }, Purpose::Answer | Purpose::Unmarked)
                        | (Boundary::Wait { .. }, Purpose::Answer)
                )
            )
    }
}

pub fn tool_boundary(name: &str) -> Boundary {
    if PRESENTATION_TOOL.is_match(name) { Boundary::Presentation } else { Boundary::Work }
}

/// The same source ID names the deltas and their final snapshot. A snapshot from a
/// previous item can be replayed when the transport reconnects.
pub fn observe_source(live: &mut Live, data: &Value) -> bool {
    if live.delivery.finalized {
        return false;
    }
    if let Some(id) = data.text("messageId")
        && live.source_message_id.as_ref().and_then(Value::as_str) != Some(id)
    {
        if live.delivery.previous.contains(id) {
            return false;
        }
        if live.stream.is_empty() {
            live.delivery.purpose = Purpose::Unmarked;
        }
        if let Some(old) = live.source_message_id.as_ref().and_then(Value::as_str) {
            live.delivery.previous.insert(old.to_owned());
        }
    }
    if live.delivery.segment.is_none() && data.filled("messageId").is_some() && (data.filled("deltaContent").is_some() || data.filled("content").is_some()) {
        live.delivery.begin_segment();
    }
    match data.text("phase") {
        Some("commentary") => live.delivery.purpose = Purpose::Commentary,
        Some("final_answer") => live.delivery.purpose = Purpose::Answer,
        _ => {}
    }
    true
}

/// A background yield can split an answer without any subsequent action. Keep
/// the candidate in work until successful completion, so Stop never exposes a draft.
pub fn cut(chat: &mut Chat, run: &mut Run, live: &mut Live, boundary: Boundary) {
    let index = chat.messages.len();
    let purpose = std::mem::take(&mut live.delivery.purpose);
    commit_interim(chat, run, live);
    if chat.messages.len() > index {
        live.delivery.cuts.insert(index, (boundary, purpose));
        if let Some(message) = chat.messages.get_mut(index) {
            live.delivery.stamp(message);
        }
    }
    if matches!(boundary, Boundary::Work | Boundary::Interruption) {
        live.delivery.floor = chat.messages.len();
        live.delivery.answer = None;
        live.delivery.segment = None;
    }
}

/// The text a segment had when it was cut from the stream: before it was changed, when it was.
pub fn raw_segment_text<'a>(live: &'a Live, chat: &'a Chat, index: usize) -> Option<&'a str> {
    live.raw_text.get(&index).map(String::as_str).or_else(|| chat.messages.get(index).and_then(|message| message.text.as_deref()))
}

/// Keeps the raw text of a segment, the first time only.
pub fn set_raw_segment_text(live: &mut Live, index: usize, text: &str) {
    live.raw_text.entry(index).or_insert_with(|| text.to_owned());
}

/// Each boundary consumes the live tail exactly once. Source message ids are kept apart from chat
/// indexes: a steer or an answer can split one provider message into two.
pub fn commit_interim(chat: &mut Chat, run: &mut Run, live: &mut Live) {
    let text = js::trim(&live.stream).to_owned();
    if run.extra.truthy("noOutput") || text.is_empty() {
        return;
    }
    let said = js::trim(&spoken(&text)).to_owned();
    if !is_silent(&said) {
        let message = Message {
            role: "assistant".into(),
            text: Some(said),
            interim: Some(true),
            run_id: Some(run.id.clone()),
            time: Some(live.stream_time.unwrap_or_else(now_ms)),
            bot_id: live.speaker.clone().filter(|speaker| !speaker.is_empty()),
            ..Message::default()
        };
        live.raw_text.insert(chat.messages.len(), text);
        chat.messages.push(message);
    }
    live.stream.clear();
    live.stream_time = None;
    if let Some(recovery) = run.extra.get_mut("recovery").and_then(Value::as_object_mut) {
        recovery.shift_remove("draft");
    }
}

/// Adds the last words of a reply that was cut off to the update it was cut from: the turn's last one, at `index`, whose
/// text was streamed as `begun`. False when that update isn't the last one any more.
pub fn complete_interim(chat: &mut Chat, run: &mut Run, live: &mut Live, index: usize, begun: &str) -> bool {
    if run.extra.truthy("noOutput") || committed_interims(chat, run, live).last() != Some(&index) {
        return false;
    }
    if !js::trim(&live.stream).is_empty()
        && let Some(message) = chat.messages.get_mut(index)
    {
        let text = js::trim(&format!("{begun}{}", live.stream)).to_owned();
        let said = js::trim(&spoken(&text)).to_owned();
        if !is_silent(&said) {
            message.text = Some(said);
        }
        live.raw_text.insert(index, text);
    }
    live.stream.clear();
    live.stream_time = None;
    if let Some(recovery) = run.extra.get_mut("recovery").and_then(Value::as_object_mut) {
        recovery.shift_remove("draft");
    }
    true
}

fn is_interim(message: &Message) -> bool {
    message.interim == Some(true) || message.extra.truthy("interim")
}

/// The updates this turn's bot committed so far, by their place in the chat.
pub fn committed_interims(chat: &Chat, run: &Run, live: &Live) -> Vec<usize> {
    let from = live.from();
    chat.messages
        .since(from)
        .enumerate()
        .filter(|(_, message)| {
            !message.extra.truthy("voiceId") && is_interim(message) && message.run_id.as_deref() == Some(run.id.as_str()) && message.bot_id == live.speaker
        })
        .map(|(offset, _)| from + offset)
        .collect()
}

/// Whether a silent ending can still deliver a reply. A later progress update
/// must neither become an answer nor hide an earlier part that can be delivered.
/// Older providers can commit an interim without recording a cut.
pub fn has_committed_interim(chat: &Chat, run: &Run, live: &Live) -> bool {
    committed_interims(chat, run, live)
        .into_iter()
        .rev()
        .any(|index| live.delivery.candidate(index) || (index >= live.delivery.floor && !live.delivery.cuts.contains_key(&index)))
}

pattern!(PRESENTATION_TOOL, r"(?:^|__|\.)(?:render_ui|render_card|side_pane_show|react|emote)$");

/// The last committed updates that were followed by presentation tools only become replies.
fn promote_presentation_tail(chat: &mut Chat, run: &Run, live: &Live, segments: &[usize]) {
    let steps: Vec<(i64, bool)> = run
        .steps
        .iter()
        .filter_map(|step| step.started.map(|started| (started, PRESENTATION_TOOL.is_match(step.name.as_deref().unwrap_or_default()))))
        .collect();
    for &index in segments.iter().rev() {
        let Some(segment) = chat.messages.get(index) else { return };
        let time = segment.time.unwrap_or(0);
        let mut after = steps.iter().filter(|(started, _)| *started >= time).peekable();
        // Use the observed boundary on new turns. Keep the old presentation
        // rule for other harnesses which do not supply one.
        if live.delivery.cuts.contains_key(&index) {
            if !live.delivery.candidate(index) {
                continue;
            }
        } else if index < live.delivery.floor || after.peek().is_none() || !after.all(|(_, presentation)| *presentation) {
            return;
        }
        // An answer, a person's message or another bot's line after it means the turn went on past it.
        let bot = segment.bot_id.clone();
        if !chat
            .messages
            .since(index + 1)
            .all(|m| m.role == "assistant" && m.run_id.as_deref() == Some(run.id.as_str()) && m.bot_id == bot && !m.extra.truthy("answer"))
        {
            return;
        }
        if let Some(segment) = chat.messages.get_mut(index) {
            segment.interim = None;
            segment.extra.shift_remove("interim");
        }
    }
}

/// Ends the reply: what is left of the stream, or the final text, becomes the turn's last message.
pub fn finish_reply(chat: &mut Chat, run: &Run, live: &mut Live, final_text: Option<&str>) {
    if run.extra.truthy("noOutput") || (live.delivery.finalized && live.stream.is_empty()) {
        return;
    }
    live.delivery.finalized = true;
    let segments = committed_interims(chat, run, live);
    let from = segments.iter().copied().find(|index| live.delivery.candidate(*index)).unwrap_or_else(|| chat.messages.len());
    let last = chat.messages.len();
    finish_reply_text(chat, run, live, final_text, &segments);
    if let Some(message) = chat.messages.get_mut(last) {
        live.delivery.stamp(message);
    }
    let interim: Vec<usize> = segments.into_iter().filter(|&index| chat.messages.get(index).is_some_and(is_interim)).collect();
    promote_presentation_tail(chat, run, live, &interim);
    // Keep ordinary, readable messages for older clients. Backfill IDs if the
    // provider emitted only a terminal string. A continuation starts a new group.
    let parts: Vec<_> = chat
        .messages
        .since(from)
        .enumerate()
        .filter_map(|(offset, message)| {
            (message.role == "assistant"
                && message.run_id.as_deref() == Some(&run.id)
                && message.bot_id == live.speaker
                && !is_interim(message)
                && !message.extra.truthy("voiceId")
                && !message.extra.truthy("answer"))
            .then_some(from + offset)
        })
        .collect();
    if let Some(&end) = parts.last()
        && let Some(row) = chat.messages.get_mut(end)
    {
        // Clients can distinguish a complete group from the tail of a page.
        // A stream never carries this field.
        row.extra.put("answerPartCount", parts.len());
    }
    if parts.len() > 1 {
        let group = live.delivery.answer.get_or_insert_with(uuid);
        let adjacent = parts.windows(2).all(|pair| pair[1] == pair[0] + 1);
        for index in parts {
            if let Some(message) = chat.messages.get_mut(index) {
                message.extra.put("answerId", group.clone());
                if adjacent {
                    message.extra.put("answerGroup", group.clone());
                }
                if !message.extra.has("segmentId") {
                    message.extra.put("segmentId", uuid());
                }
            }
        }
    }
}

fn finish_reply_text(chat: &mut Chat, run: &Run, live: &mut Live, final_text: Option<&str>, segments: &[usize]) {
    // A continuation of the turn (keep_moving) is its own reply: it is not made of the text before it.
    let mut text = js::trim(final_text.unwrap_or_default()).to_owned();
    if is_silent(&spoken(&text)) {
        text.clear();
    }
    if let Some(&last) = segments.last() {
        let live_text = spoken(js::trim(&live.stream));
        let live_text = if is_silent(&live_text) { String::new() } else { live_text.into_owned() };
        let raws: Vec<Value> = segments.iter().map(|&index| raw_segment_text(live, chat, index).map_or(Value::Null, Value::from)).collect();
        let shown: Vec<Value> =
            segments.iter().map(|&index| chat.messages.get(index).and_then(|m| m.text.as_deref()).map_or(Value::Null, Value::from)).collect();
        let mut prefixes = vec![join(&raws, "\n\n")];
        let by_text = join(&shown, "\n\n");
        if !prefixes.contains(&by_text) {
            prefixes.push(by_text);
        }
        let last_texts = [raw_segment_text(live, chat, last).map(str::to_owned), chat.messages.get(last).and_then(|m| m.text.clone())];
        let matched = prefixes.iter().find(|prefix| text.starts_with(prefix.as_str()) && text.len() > prefix.len()).cloned();
        if !live_text.is_empty() {
            text = live_text;
        } else if let Some(prefix) = matched {
            text = js::trim(&text[prefix.len()..]).to_owned();
        } else if text.is_empty() || last_texts.iter().flatten().any(|seen| *seen == text) || prefixes.contains(&text) {
            if !live.delivery.cuts.contains_key(&last)
                && last >= live.delivery.floor
                && let Some(message) = chat.messages.get_mut(last)
            {
                message.interim = None;
                message.extra.shift_remove("interim");
            }
            live.stream.clear();
            return;
        }
    }
    let text = js::trim(&spoken(&text)).to_owned();
    if !text.is_empty() && !is_silent(&text) {
        live.raw_text.remove(&chat.messages.len());
        chat.messages.push(Message {
            role: "assistant".into(),
            text: Some(text),
            run_id: Some(run.id.clone()),
            time: Some(live.stream_time.unwrap_or_else(now_ms)),
            bot_id: live.speaker.clone().filter(|speaker| !speaker.is_empty()),
            ..Message::default()
        });
    }
    live.stream.clear();
}

/// Some providers emit only a completed message (and some emit it after every delta).
pub fn whole_message(live: &mut Live, data: &Value) {
    let Some(content) = data.filled("content") else { return };
    let id = data.at("messageId");
    if id.is_null() || !observe_source(live, data) {
        return;
    }
    if live.source_message_id.as_ref().is_some_and(|known| same(known, id)) {
        let previous = live.source_text.take().unwrap_or_default();
        if content.starts_with(&previous) {
            let missing = &content[previous.len()..];
            if !js::trim(missing).is_empty() && live.stream_time.is_none() {
                live.stream_time = Some(now_ms());
            }
            live.stream.push_str(missing);
        }
        // A stale, shorter snapshot cannot move the source cursor backwards.
        live.source_text = Some(if content.starts_with(&previous) { content.to_owned() } else { previous });
        return;
    }
    live.source_message_id = Some(id.clone());
    live.source_text = Some(content.to_owned());
    live.stream_message = Some(id.clone());
    live.stream_time.get_or_insert_with(now_ms);
    live.stream = if live.stream.is_empty() { content.to_owned() } else { format!("{}\n\n{content}", live.stream) };
}

fn pick(table: &[(&str, &str)], action: &str) -> Option<String> {
    table.iter().find(|(name, _)| *name == action).map(|(_, words)| (*words).to_owned())
}

/// What a card's answer says in the chat afterwards. Nothing (`undefined`) for an action the card
/// does not offer.
pub fn answer_receipt(view: &Value, answer: &Value) -> Option<String> {
    let action = answer.text("action").unwrap_or_default();
    if action == "cancel" {
        return Some("Dismissed".into());
    }
    if view.text("kind") == Some("secure") {
        let content = answer.at("content");
        let labels: Vec<String> = view
            .list("fields")
            .iter()
            .filter(|field| content.has(&js::string(field.at("key"))))
            .map(|field| if field.at("label").is_null() { String::new() } else { js::string(field.at("label")) })
            .collect();
        let said = if labels.is_empty() { "No fields supplied".to_owned() } else { format!("Provided {}", labels.join(", ")) };
        return Some(format!("{} · {said}", js::string(view.at("title"))));
    }
    if view.truthy("dispatch") {
        return pick(
            &[("approve", "Allow this time"), ("today", "Allow for today"), ("remember", "Always allow"), ("deny", "Deny"), ("deny_always", "Always deny")],
            action,
        );
    }
    if view.truthy("otpGrant") {
        let approve = if view.truthy("otpSubmit") { "Fill and submit code" } else { "Fill code" };
        return Some(pick(&[("approve", approve), ("deny", "Deny")], action).unwrap_or_else(|| "Denied".into()));
    }
    if view.truthy("recipientGrant") {
        let who =
            ["recipientLabel", "recipient"].iter().find(|key| view.truthy(key)).map_or_else(|| "this recipient".to_owned(), |key| js::string(view.at(key)));
        let remember = format!("Always allow for {who}");
        return Some(pick(&[("approve", "Allow once"), ("remember", &remember), ("deny", "Deny")], action).unwrap_or_else(|| "Denied".into()));
    }
    if view.truthy("artifactGrant") {
        return pick(&[("approve", "Allow for this chat"), ("remember", "Always allow"), ("deny", "Deny")], action);
    }
    if view.text("kind") == Some("permission") {
        return pick(&[("approve", "Allow once"), ("remember", "Allow for this chat"), ("deny", "Deny")], action);
    }
    if view.text("kind") == Some("question") && !view.list("questions").is_empty() && answer.truthy("answers") {
        return Some(answers_receipt(view, answer.at("answers")));
    }
    if view.text("kind") == Some("question") && view.no("freeform") && view.list("choices").iter().any(|choice| same(choice, answer.at("value"))) {
        return Some(js::string(answer.at("value")));
    }
    Some("Answered".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_silent_end_can_deliver_a_pending_answer_but_never_just_a_status_update() {
        let mut chat = Chat::default();
        let mut run = Run { id: "r".into(), ..Default::default() };
        let mut live = Live::new();
        live.stream = "Checking.".into();
        cut(&mut chat, &mut run, &mut live, Boundary::Wait { progress_only: true });
        assert!(!has_committed_interim(&chat, &run, &live));

        live.stream = "Here are the results.".into();
        cut(&mut chat, &mut run, &mut live, Boundary::Wait { progress_only: false });
        assert!(has_committed_interim(&chat, &run, &live));

        live.stream = "Drawing the chart.".into();
        observe_source(&mut live, &serde_json::json!({"phase":"commentary"}));
        cut(&mut chat, &mut run, &mut live, Boundary::Presentation);
        assert!(has_committed_interim(&chat, &run, &live));

        cut(&mut chat, &mut run, &mut live, Boundary::Interruption);
        assert!(!has_committed_interim(&chat, &run, &live));
    }

    #[test]
    fn snapshots_keep_source_identity_and_finalization_is_idempotent() {
        let mut chat = Chat::default();
        let mut run = Run { id: "r".into(), ..Default::default() };
        let mut live = Live::new();
        let snapshot = |id: &str, content: &str| serde_json::json!({"messageId":id,"content":content});
        for value in ["Part", "Part one", "Part", "Part one"] {
            whole_message(&mut live, &snapshot("a", value));
        }
        assert_eq!(live.stream, "Part one");
        cut(&mut chat, &mut run, &mut live, Boundary::Wait { progress_only: false });
        let earlier = chat.messages.get(0).unwrap().extra.clone();
        whole_message(&mut live, &snapshot("b", "Part two"));
        let (answer, second_id) = live.reply_identity("Part two").unwrap();
        assert_eq!(answer, earlier.at("answerId"));
        let second_id = second_id.to_owned();
        assert!(live.reply_identity("An unrelated stream").is_none());
        assert!(!observe_source(&mut live, &serde_json::json!({"messageId":"a","phase":"commentary"})));
        whole_message(&mut live, &snapshot("a", "Part one"));
        finish_reply(&mut chat, &run, &mut live, Some("Part two"));
        let first = chat.messages.get(0).unwrap().extra.clone();
        finish_reply(&mut chat, &run, &mut live, Some("Part two"));
        assert_eq!(chat.messages.len(), 2);
        assert_eq!(first, chat.messages.get(0).unwrap().extra);
        let second = &chat.messages.get(1).unwrap().extra;
        assert!(!earlier.has("answerGroup"));
        let mut expected = earlier;
        expected.put("answerGroup", expected.at("answerId").clone());
        assert_eq!(first, expected);
        assert_eq!(second.at("answerGroup"), first.at("answerGroup"));
        assert_eq!(second.at("answerPartCount"), 2);
        assert!(!first.has("answerPartCount"));
        assert_eq!(first.at("answerId"), second.at("answerId"));
        assert_eq!(second.at("segmentId"), &second_id);
        whole_message(&mut live, &snapshot("b", "Part two later"));
        assert!(live.stream.is_empty());
        assert_ne!(first.at("segmentId"), second.at("segmentId"));
        assert!(chat.messages.iter().all(|m| !is_interim(m)));
    }

    #[test]
    fn later_work_steering_or_another_speaker_invalidates_a_wait_without_using_timestamps() {
        for cause in [Some(Boundary::Work), Some(Boundary::Interruption), None] {
            let mut chat = Chat::default();
            let mut run = Run { id: "r".into(), ..Default::default() };
            let mut live = Live::kept("Obsolete draft".into(), Some("a".into()));
            cut(&mut chat, &mut run, &mut live, Boundary::Wait { progress_only: false });
            if let Some(boundary) = cause {
                cut(&mut chat, &mut run, &mut live, boundary);
            } else {
                chat.messages.push(Message {
                    role: "assistant".into(),
                    bot_id: Some("b".into()),
                    run_id: Some("r".into()),
                    text: Some("From B".into()),
                    ..Default::default()
                });
            }
            finish_reply(&mut chat, &run, &mut live, Some("Correction"));
            assert!(is_interim(chat.messages.get(0).unwrap()));
            assert_eq!(chat.messages.last().unwrap().words(), "Correction");
            assert_eq!(chat.messages.last().unwrap().extra.at("answerPartCount"), 1);
            assert!(!chat.messages.last().unwrap().extra.has("answerId"));
        }
    }

    /// The turn waits for a command in the background. Its model has answered the person, and says
    /// nothing when the command ends.
    fn answered_then_silent(more: &str) -> Vec<Message> {
        let mut chat = Chat::default();
        let mut run = Run { id: "r".into(), ..Run::default() };
        let mut live = Live { stream: format!("Two fixes are in.\n\n[SILENT]{more}"), ..Live::default() };
        commit_interim(&mut chat, &mut run, &mut live);
        live.stream = "[SILENT]".into();
        finish_reply(&mut chat, &run, &mut live, None);
        chat.messages.iter().cloned().collect()
    }

    #[test]
    fn a_silent_reply_does_not_stay_under_the_answer_before_it() {
        let messages = answered_then_silent("");
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text.as_deref(), Some("Two fixes are in."));
        assert_eq!(messages[0].interim, None);
        assert_eq!(answered_then_silent("\n\nThe third one too.")[0].text.as_deref(), Some("Two fixes are in.\n\nThe third one too."));
    }

    #[test]
    fn the_last_words_of_a_reply_that_was_cut_off_lose_the_marker_too() {
        let ended = |begun: &str, late: &str| {
            let (mut chat, mut run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
            let mut live = Live { stream: begun.into(), ..Live::default() };
            commit_interim(&mut chat, &mut run, &mut live);
            live.stream = late.into();
            assert!(complete_interim(&mut chat, &mut run, &mut live, 0, begun));
            assert!(live.stream.is_empty());
            chat.messages.iter().map(|message| message.text.clone().unwrap()).collect::<Vec<_>>()
        };
        assert_eq!(ended("Considering ", "red "), ["Considering red"]);
        assert_eq!(ended("Two fixes are in.", "\n\n[SILENT]"), ["Two fixes are in."]);
        assert_eq!(ended("Considering ", " "), ["Considering"]);
    }

    #[test]
    fn a_last_reply_loses_the_marker_too() {
        let (mut chat, run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
        finish_reply(&mut chat, &run, &mut Live::default(), Some("Done.\n\n[SILENT]"));
        assert_eq!(chat.messages.iter().map(|message| message.text.clone()).collect::<Vec<_>>(), [Some("Done.".to_owned())]);
    }
}
