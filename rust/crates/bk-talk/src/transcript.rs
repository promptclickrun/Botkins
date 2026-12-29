//! What a reply leaves in the chat: the text that streams in is cut into updates and a final reply,
//! and a card's answer becomes a receipt. Follows desktop/transcript.mjs.
//!
//! The JavaScript keeps the raw text of each cut segment in a `WeakMap` by message object. Here it
//! is [`Live::raw_text`], by the message's place in the chat.

use bk_base::{Json, JsonMut, Value, js, now_ms, uuid};
use bk_state::{Chat, Message, Run};

use crate::{
    Live,
    ask::answers_receipt,
    rx::pattern,
    silent_reply::{is_silent, spoken},
    util::{join, same},
};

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

/// Whether a committed interim can still provide the answer if the last
/// message is silent. Progress by itself must not suppress silent delivery.
pub fn has_committed_interim(chat: &Chat, run: &Run, live: &Live) -> bool {
    committed_interims(chat, run, live).last().is_some_and(|&last| last >= live.progress_before)
}

pattern!(PRESENTATION_TOOL, r"(?:^|__|\.)(?:render_ui|render_card|side_pane_show|react|emote)$");

/// What caused a live reply to be split. A wait for existing work can separate
/// parts of the answer even though no new tool appears in the activity log.
#[derive(Clone, Copy, Debug)]
pub enum Boundary {
    Progress,
    Work,
    Wait,
    Presentation,
}

impl Boundary {
    pub fn tool(name: &str) -> Self {
        if PRESENTATION_TOOL.is_match(name) { Self::Presentation } else { Self::Work }
    }
}

/// Retain the cut's purpose on the live reply. Only a successful finalization
/// may expose the candidate as an answer. An interruption leaves an interim.
pub fn cut(chat: &mut Chat, run: &mut Run, live: &mut Live, boundary: Boundary) {
    let at = chat.messages.len();
    commit_interim(chat, run, live);
    match boundary {
        Boundary::Wait | Boundary::Presentation => {
            if chat.messages.len() > at {
                live.answer_parts.push((at, live.stream_message.clone()));
            }
        }
        Boundary::Progress => {
            live.answer_parts.clear();
            live.progress_before = chat.messages.len();
        }
        Boundary::Work => {
            if !live.answer_parts.is_empty() {
                live.answer_parts.clear();
                live.progress_before = at;
            }
        }
    }
}

/// Promote only an uninterrupted tail of this speaker's current reply. The
/// group is persisted on ordinary reply messages for readers of a single result.
fn finish_parts(chat: &mut Chat, run: &Run, live: &mut Live, before: usize) {
    let parts = std::mem::take(&mut live.answer_parts);
    let Some(&(start, _)) = parts.first() else { return };
    if start < live.from()
        || !parts.iter().map(|(at, _)| *at).eq(start..before)
        || !chat.messages.since(start).all(|m| {
            m.role == "assistant" && m.bot_id == live.speaker && m.run_id.as_deref() == Some(&run.id) && !m.extra.truthy("answer") && !m.extra.truthy("voiceId")
        })
    {
        return;
    }
    let group = (chat.messages.len() > start + 1).then(uuid);
    for index in start..chat.messages.len() {
        if let Some(message) = chat.messages.get_mut(index) {
            message.interim = None;
            message.extra.shift_remove("interim");
            if let Some(id) = &group {
                message.extra.put("answerGroup", id.clone());
            }
        }
    }
    live.answer_finished = true;
}

/// The last committed updates that were followed by presentation tools only become replies.
fn promote_presentation_tail(chat: &mut Chat, run: &Run, segments: &[usize]) {
    let steps: Vec<(i64, bool)> = run
        .steps
        .iter()
        .filter_map(|step| step.started.map(|started| (started, PRESENTATION_TOOL.is_match(step.name.as_deref().unwrap_or_default()))))
        .collect();
    for &index in segments.iter().rev() {
        let Some(segment) = chat.messages.get(index) else { return };
        let time = segment.time.unwrap_or(0);
        let mut after = steps.iter().filter(|(started, _)| *started >= time).peekable();
        if after.peek().is_none() || !after.all(|(_, presentation)| *presentation) {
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
    if run.extra.truthy("noOutput") || live.answer_finished {
        return;
    }
    let before = chat.messages.len();
    let segments = committed_interims(chat, run, live);
    finish_reply_text(chat, run, live, final_text, &segments);
    finish_parts(chat, run, live, before);
    let interim: Vec<usize> = segments.into_iter().filter(|&index| index >= live.progress_before && chat.messages.get(index).is_some_and(is_interim)).collect();
    promote_presentation_tail(chat, run, &interim);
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
        // A final snapshot may repeat only the answer since the clarification,
        // leaving out the progress committed before it.
        if let Some(&(first, _)) = live.answer_parts.first()
            && let Some(offset) = segments.iter().position(|&at| at == first).filter(|&at| at > 0)
        {
            for values in [&raws, &shown] {
                let tail = join(&values[offset..], "\n\n");
                if !prefixes.contains(&tail) {
                    prefixes.push(tail);
                }
            }
        }
        let matched = prefixes
            .iter()
            .filter(|prefix| {
                text.strip_prefix(prefix.as_str()).is_some_and(|rest| !rest.is_empty() && (live.answer_parts.is_empty() || rest.starts_with("\n\n")))
            })
            .max_by_key(|prefix| prefix.len());
        if !live_text.is_empty() {
            text = live_text;
        } else if text.is_empty() || last_texts.iter().flatten().any(|seen| *seen == text) || prefixes.contains(&text) {
            // Pending parts still have to pass the run, speaker and adjacency
            // checks in finish_parts, including when the addendum is silent.
            if live.answer_parts.is_empty()
                && last >= live.progress_before
                && let Some(message) = chat.messages.get_mut(last)
            {
                message.interim = None;
                message.extra.shift_remove("interim");
            }
            live.stream.clear();
            return;
        } else if let Some(prefix) = matched {
            text = js::trim(&text[prefix.len()..]).to_owned();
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
    if id.is_null() || live.answer_finished {
        return;
    }
    if live
        .answer_parts
        .iter()
        .any(|(at, source)| source.as_ref().is_some_and(|known| same(known, id)) && live.raw_text.get(at).is_some_and(|text| text == js::trim(content)))
    {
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
        live.source_text = Some(content.to_owned());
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
    fn a_final_snapshot_can_repeat_the_answer_without_earlier_progress() {
        let (mut chat, mut run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
        let mut live = Live { stream: "Checking".into(), ..Live::default() };
        cut(&mut chat, &mut run, &mut live, Boundary::Progress);
        chat.messages.push(Message::new("user", "Use Monday", now_ms()));
        live.stream = "Yes".into();
        cut(&mut chat, &mut run, &mut live, Boundary::Wait);
        live.stream = "Here is why.".into();
        cut(&mut chat, &mut run, &mut live, Boundary::Presentation);
        let card = bk_base::json!([{"surfaceId":"agenda"}]);
        let file = vec![bk_base::json!({"name":"agenda.pdf"})];
        let part = chat.messages.get_mut(3).unwrap();
        part.extra.put("a2uiSurfaces", card.clone());
        part.attachments = Some(file.clone());
        let text = "Yes\n\nHere is why.\n\nMonday is free.";
        for _ in 0..2 {
            finish_reply(&mut chat, &run, &mut live, Some(text));
        }
        assert_eq!(chat.messages.len(), 5);
        assert!(is_interim(chat.messages.get(0).unwrap()));
        let id = chat.messages.get(2).unwrap().extra.filled("answerGroup").unwrap();
        assert!(chat.messages.since(2).all(|m| !is_interim(m) && m.extra.filled("answerGroup") == Some(id)));
        assert_eq!(chat.messages.since(2).map(Message::words).collect::<Vec<_>>().join("\n\n"), text);
        let owners: Vec<_> = chat.messages.iter().filter(|m| m.attachments.is_some() || m.extra.has("a2uiSurfaces")).collect();
        assert_eq!(owners.len(), 1);
        assert_eq!(owners[0].words(), "Here is why.");
        assert_eq!(owners[0].attachments.as_ref(), Some(&file));
        assert_eq!(owners[0].extra.at("a2uiSurfaces"), &card);
    }

    #[test]
    fn an_addendum_can_start_with_the_same_letters_as_the_answer() {
        let (mut chat, mut run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
        let mut live = Live { stream: "Yes".into(), ..Live::default() };
        cut(&mut chat, &mut run, &mut live, Boundary::Wait);
        let note = format!("Yesterday's report {}", ".".repeat(8_022));
        finish_reply(&mut chat, &run, &mut live, Some(&note));
        assert_eq!(chat.messages.len(), 2);
        assert!(chat.messages.iter().all(|m| !is_interim(m)));
        assert_eq!(chat.messages.last().unwrap().words(), note);
    }

    #[test]
    fn a_silent_finish_cannot_promote_a_draft_across_another_group_reply() {
        let (mut chat, mut run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
        let mut live = Live { stream: "Draft".into(), speaker: Some("pip".into()), ..Live::default() };
        cut(&mut chat, &mut run, &mut live, Boundary::Wait);
        let mut other = Message::new("assistant", "Tom's answer", now_ms());
        other.bot_id = Some("tom".into());
        other.run_id = Some(run.id.clone());
        chat.messages.push(other);
        finish_reply(&mut chat, &run, &mut live, Some("[SILENT]"));
        assert!(is_interim(chat.messages.get(0).unwrap()));
        assert_eq!(chat.messages.len(), 2);
        assert!(chat.messages.iter().all(|m| !m.extra.has("answerGroup")));
    }

    #[test]
    fn a_new_task_or_another_speaker_ends_the_waiting_reply() {
        for boundary in [Some(Boundary::Work), Some(Boundary::Progress), None] {
            let (mut chat, mut run) = (Chat::default(), Run { id: "r".into(), ..Run::default() });
            let mut live = Live { stream: "Draft".into(), speaker: Some("pip".into()), ..Live::default() };
            cut(&mut chat, &mut run, &mut live, Boundary::Wait);
            if let Some(cut_at) = boundary {
                cut(&mut chat, &mut run, &mut live, cut_at);
            } else {
                live.speaker = Some("tom".into());
            }
            finish_reply(&mut chat, &run, &mut live, Some("Confirmed."));
            assert!(is_interim(chat.messages.get(0).unwrap()));
            assert_eq!(chat.messages.last().unwrap().words(), "Confirmed.");
            assert!(chat.messages.iter().all(|m| !m.extra.has("answerGroup")));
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
