//! A person's words in a chat, also when they were spoken.
//!
//! What is said in a live conversation comes as a transcript that grows, from a provider whose
//! input, answers and tool calls can arrive in any order. Each line keeps its id (`voiceId`), so the
//! message a turn starts from joins the line that was heard, and an answer's reading joins the
//! written answer.
//!
//! Follows mobile/link-host/voice-history.mjs.

use bk_base::{Json, JsonMut, Map, Result, js, now_ms, refuse};
use bk_state::{Chat, Message};

fn is_id(id: Option<&str>) -> Option<&str> {
    id.filter(|id| !id.is_empty() && js::len(id) <= 256)
}

fn same_author(message: &Message, author: Option<&Map>) -> bool {
    message.extra.object("author").and_then(|author| author.text("memberId")) == author.and_then(|author| author.text("memberId"))
}

fn heard(chat: &Chat, id: &str) -> Option<usize> {
    chat.messages.iter().rposition(|message| message.extra.text("voiceId") == Some(id))
}

/// Puts a person's message in the chat, or joins it with the line that was heard. Gives it as it is
/// there now.
pub(crate) fn add_user_message(chat: &mut Chat, mut message: Message, voice: Option<&str>) -> Message {
    let author = message.extra.object("author").cloned();
    if let Some(voice) = is_id(voice) {
        let at = heard(chat, voice);
        let line = at.and_then(|at| chat.messages.get(at));
        let free = |line: &Message| line.role == "user" && same_author(line, author.as_ref()) && line.run_id.is_none() && !line.extra.truthy("steeredRunId");
        if line.is_none_or(free) {
            let before = chat.messages.iter().position(|other| other.extra.text("afterVoiceId") == Some(voice) && same_author(other, author.as_ref()));
            if let Some(line) = at.and_then(|at| chat.messages.get_mut(at)) {
                // The words and the time stay as they were heard.
                line.run_id = message.run_id.or(line.run_id.take());
                line.client_message_id = message.client_message_id.or(line.client_message_id.take());
                line.attachments = message.attachments.or(line.attachments.take());
                line.extra.extend(message.extra);
                return line.clone();
            }
            message.extra.put("voiceId", voice);
            message.extra.put("voicePartial", true);
            if let Some(before) = before {
                chat.messages.insert(before, message.clone());
                return message;
            }
        }
    }
    chat.messages.push(message.clone());
    message
}

/// A line of a live conversation.
#[derive(Clone, Copy, Debug)]
pub struct Line<'a> {
    pub id: &'a str,
    /// All of it so far.
    pub text: &'a str,
    /// Whether nothing more of it comes.
    pub is_final: bool,
    pub author: Option<&'a Map>,
    /// "user" or "assistant".
    pub role: &'a str,
    /// The line of the person's that an answer belongs to.
    pub after: Option<&'a str>,
    /// The turn whose written reply an answer reads, where the voice was told it.
    pub run: Option<&'a str>,
}

/// Writes a line of a live conversation. False when it changes nothing.
pub(crate) fn record_line(chat: &mut Chat, line: &Line) -> Result<bool> {
    let Line { id, text, is_final, author, role, after, run } = *line;
    if is_id(Some(id)).is_none() || js::len(text) > 32_000 || !matches!(role, "user" | "assistant") {
        refuse!("Invalid voice transcript.");
    }
    let words = js::trim(text);
    if words.is_empty() {
        return Ok(false);
    }
    let mut at = heard(chat, id);
    if at.and_then(|at| chat.messages.get(at)).is_some_and(|message| message.role != role) {
        return Ok(false);
    }
    let answers = role == "assistant";
    let after = is_id(after).filter(|_| answers);
    let asked = after.and_then(|after| {
        let of = |message: &&Message| message.role == "user" && message.extra.text("voiceId") == Some(after) && same_author(message, author);
        chat.messages.iter().rev().find(of).and_then(|message| message.run_id.clone())
    });
    let is_new = at.is_none();
    // The turn whose reply this reads: the one the voice was told about, else the one these words started.
    let read = is_id(run).filter(|_| answers).map(str::to_owned).or(asked);
    if is_new && let Some(run) = &read {
        let written = |message: &Message| message.role == "assistant" && message.interim != Some(true) && message.run_id.as_ref() == Some(run);
        // The reading is a caption in the written answer's row, whose text, links and files stay.
        if let Some(found) = chat.messages.iter().rposition(written).filter(|at| chat.messages.get(*at).is_some_and(|message| !message.extra.truthy("voiceId")))
        {
            chat.messages.get_mut(found).into_iter().for_each(|message| message.extra.put("voiceId", id));
            at = Some(found);
        }
    }
    let there = at.and_then(|at| chat.messages.get(at)).cloned();
    if let (Some(at), Some(message)) = (at, &there)
        && message.run_id.is_some()
        && answers
        && message.interim != Some(true)
    {
        if read != message.run_id || (!is_new && !message.extra.truthy("voiceCaption")) {
            return Ok(false);
        }
        if let Some(message) = chat.messages.get_mut(at) {
            message.extra.set("voiceCaption", (!is_final).then_some(words));
        }
        return Ok(true);
    }
    let at = match (at, &there) {
        (Some(at), Some(message)) => {
            let settled = !(message.extra.truthy("voicePartial") || answers && is_final);
            if !same_author(message, author) || settled || (message.words() == words && !is_final) {
                return Ok(false);
            }
            at
        }
        _ => {
            let now = now_ms();
            let mut message = Message { role: role.into(), time: Some(now), ..Message::default() };
            message.extra.put("voiceId", id);
            message.extra.set("author", author.cloned().map(bk_base::Value::Object));
            message.extra.set("afterVoiceId", after);
            let of = |other: &Message| other.extra.text("afterVoiceId") == Some(id) && same_author(other, author);
            let before = if answers { None } else { chat.messages.iter().position(of) };
            chat.time = now;
            match before {
                Some(before) => {
                    chat.messages.insert(before, message);
                    before
                }
                None => {
                    chat.messages.push(message);
                    chat.messages.len() - 1
                }
            }
        }
    };
    if let Some(message) = chat.messages.get_mut(at) {
        message.text = Some(words.to_owned());
        message.extra.set("voicePartial", (!is_final).then_some(true));
    }
    if is_final && !answers && at == 0 && !chat.extra.truthy("topicChannel") && chat.title.as_deref() == Some("New chat") {
        chat.title = Some(js::head(words, 80).to_owned());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use bk_base::{Value, json};

    use super::*;

    fn line<'a>(id: &'a str, text: &'a str, is_final: bool) -> Line<'a> {
        Line { id, text, is_final, author: None, role: "user", after: None, run: None }
    }

    fn texts(chat: &Chat) -> Vec<(&str, &str, bool)> {
        chat.messages.iter().map(|message| (message.role.as_str(), message.words(), message.extra.truthy("voicePartial"))).collect()
    }

    #[test]
    fn a_line_grows_until_it_is_final_and_names_a_new_chat() {
        let mut chat = Chat { title: Some("New chat".into()), ..Chat::default() };
        assert_eq!(record_line(&mut chat, &line("v:1", " What is ", false)), Ok(true));
        assert_eq!(record_line(&mut chat, &line("v:1", "What is", false)), Ok(false), "the same words");
        assert_eq!(texts(&chat), [("user", "What is", true)]);
        assert_eq!(record_line(&mut chat, &line("v:1", "What is new?", true)), Ok(true));
        assert_eq!(texts(&chat), [("user", "What is new?", false)]);
        assert_eq!(chat.title.as_deref(), Some("What is new?"));
        assert_eq!(record_line(&mut chat, &line("v:1", "Other", false)), Ok(false), "a final line stays");
        assert_eq!(record_line(&mut chat, &line("", "x", true)).unwrap_err().message(), "Invalid voice transcript.");
    }

    #[test]
    fn the_voice_reading_a_told_reply_captions_it_also_for_a_turn_from_before_the_call() {
        let mut chat = Chat::default();
        let mut asked = Message::new("user", "Order seeds", 5);
        asked.run_id = Some("r1".into());
        let mut answer = Message::new("assistant", "Ordered. [Receipt](https://example.com)", 6);
        answer.run_id = Some("r1".into());
        chat.messages.push(asked);
        chat.messages.push(answer);
        let read = |text, is_final| Line { id: "s:o1", text, is_final, author: None, role: "assistant", after: None, run: Some("r1") };
        assert_eq!(record_line(&mut chat, &read("Your seeds are ordered.", false)), Ok(true));
        assert_eq!(record_line(&mut chat, &read("Your seeds are ordered.", true)), Ok(true));
        assert_eq!(chat.messages.len(), 2, "no second message");
        assert_eq!(chat.messages.last().unwrap().words(), "Ordered. [Receipt](https://example.com)");
        assert_eq!(chat.messages.last().unwrap().extra.text("voiceId"), Some("s:o1"));
    }

    #[test]
    fn a_turns_message_joins_the_line_that_was_heard() {
        let mut chat = Chat::default();
        record_line(&mut chat, &line("v:1", "Turn on the lights", true)).unwrap();
        let mut sent = Message::new("user", "Turn on the lights.", 5);
        sent.run_id = Some("r1".into());
        let placed = add_user_message(&mut chat, sent, Some("v:1"));
        assert_eq!((chat.messages.len(), placed.words(), placed.run_id.as_deref()), (1, "Turn on the lights", Some("r1")), "the words that were heard stay");
        // The answer is written, then read out: its reading is a caption while it is spoken.
        let mut answer = Message::new("assistant", "The lights are on. [Open](x)", 6);
        answer.run_id = Some("r1".into());
        chat.messages.push(answer);
        let said = |text, is_final| Line { id: "v:2", text, is_final, author: None, role: "assistant", after: Some("v:1"), run: None };
        assert_eq!(record_line(&mut chat, &said("The lights", false)), Ok(true));
        assert_eq!(chat.messages.last().unwrap().extra.at("voiceCaption"), &json!("The lights"));
        assert_eq!(record_line(&mut chat, &said("The lights are on.", true)), Ok(true));
        assert_eq!((chat.messages.last().unwrap().extra.at("voiceCaption"), chat.messages.len()), (&Value::Null, 2));
        assert_eq!(chat.messages.last().unwrap().words(), "The lights are on. [Open](x)");
    }

    #[test]
    fn a_question_that_comes_after_its_answer_goes_before_it() {
        let mut chat = Chat::default();
        record_line(&mut chat, &Line { id: "v:9", text: "Hello!", is_final: true, author: None, role: "assistant", after: Some("v:8"), run: None }).unwrap();
        record_line(&mut chat, &line("v:8", "Hi", true)).unwrap();
        assert_eq!(texts(&chat), [("user", "Hi", false), ("assistant", "Hello!", false)]);
        let placed = add_user_message(&mut chat, Message::new("user", "New", 9), Some("v:10"));
        assert!(placed.extra.truthy("voicePartial"), "its words may still come");
    }
}
