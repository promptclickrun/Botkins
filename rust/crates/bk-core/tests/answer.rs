//! Whole-answer handoff and clipboard semantics shared with the Link clients.
use bk_base::{JsonMut, json};
use bk_core::rules::{complete_answer, latest_reply};
use bk_state::{Chat, Message};

fn part(segment: &str, text: &str) -> Message {
    let mut m = Message::new("assistant", text, 12);
    m.bot_id = Some("b".into());
    m.run_id = Some("r".into());
    m.extra.put("answerId", "a");
    m.extra.put("segmentId", segment);
    m
}

#[test]
fn copy_and_task_handoff_keep_both_parts_and_assets_once() {
    let mut chat = Chat::default();
    let mut first = part("one", "Again.");
    first.attachments = Some(vec![json!({"name":"book.pdf"})]);
    first.extra.put("a2uiSurfaces", json!([{"surfaceId":"page"}]));
    let second = part("two", "Again.");
    for m in [first.clone(), second.clone(), first, second, part("file", "")] {
        chat.messages.push(m);
    }
    let grouped = complete_answer(&chat, "r").unwrap();
    assert_eq!(grouped.first, 0);
    assert_eq!(grouped.parts.len(), 3);
    assert!(grouped.has_card());
    assert_eq!(grouped.text(), "Again.\n\nAgain.");
    chat.messages.push(Message::new("user", "/copy", 14));
    assert_eq!(latest_reply(&chat).as_deref(), Some("Again.\n\nAgain."));
}

#[test]
fn a_new_speaker_run_question_or_draft_ends_the_group_and_legacy_text_stays_copyable() {
    let mut other = part("one", "Earlier");
    other.bot_id = Some("another".into());
    let mut stale = part("one", "Earlier");
    stale.run_id = Some("other".into());
    let mut draft = part("one", "Earlier");
    draft.interim = Some(true);
    let mut user = part("one", "Earlier");
    user.role = "user".into();
    let mut past = part("one", "Earlier");
    past.extra.put("answerId", "previous");
    for earlier in [other, stale, draft, user, past, Message::new("assistant", "Earlier", 9)] {
        let mut chat = Chat::default();
        assert!(latest_reply(&chat).is_none());
        chat.messages.push(earlier);
        chat.messages.push(part("two", "Now"));
        assert_eq!(latest_reply(&chat).as_deref(), Some("Now"));
        chat.messages.push(Message::new("assistant", "Legacy", 18));
        assert_eq!(latest_reply(&chat).as_deref(), Some("Legacy"));
    }
}

#[test]
fn a_middle_update_in_the_same_group_neither_breaks_nor_enters_a_handoff() {
    let mut progress = part("update", "Checking.");
    progress.interim = Some(true);
    for kind in ["same", "legacy", "other", "untagged", "speaker", "user", "turn"] {
        let mut chat = Chat::default();
        let mut gap = progress.clone();
        match kind {
            "legacy" => {
                gap.extra.shift_remove("answerId");
            }
            "other" => gap.extra.put("answerId", "other"),
            "untagged" => {
                gap.extra.shift_remove("segmentId");
            }
            "speaker" => gap.bot_id = Some("other".into()),
            "user" => gap.role = "user".into(),
            "turn" => gap.run_id = Some("other".into()),
            _ => {}
        }
        chat.messages.push(part("proposal", "Plan"));
        chat.messages.push(gap);
        let mut note = part("note", "Cost");
        note.extra.put("answerPartCount", 2);
        chat.messages.push(note);
        let expected = if kind == "same" { "Plan\n\nCost" } else { "Cost" };
        assert_eq!(complete_answer(&chat, "r").unwrap().text(), expected, "{kind}");
        assert_eq!(latest_reply(&chat).as_deref(), Some(expected), "{kind}");
    }
}
