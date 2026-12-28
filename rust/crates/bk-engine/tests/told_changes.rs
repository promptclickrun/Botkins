//! What a session is told when its bot's instructions change while the chat goes on: the start of its requests stays the
//! same, byte for byte. Sessions retaining the original messages hear each change once. Native history reconstructs
//! the user's words without the notes. After a compaction the prompt has it all.

mod common;

use std::{path::Path, sync::Arc};

use bk_base::{Json, JsonMut, Value, json};
use bk_proto::session::{CONTEXT_NOTE, PROMPT_RENEWED, call};
use common::{Host, Scripted, furnish, open, says};
use parking_lot::Mutex;

/// A bot's profile file and its memory.
#[derive(Default)]
struct Knows(Mutex<(String, String)>);

impl Knows {
    fn set(&self, rules: &str, memory: &str) {
        *self.0.lock() = (rules.into(), memory.into());
    }
}

impl bk_core::Personal for Knows {
    fn context(&self, _prompting: &bk_core::Prompting) -> bk_core::Known {
        let (rules, memory) = self.0.lock().clone();
        let parts = json!({"memory": format!("\n<bot_memory>\n{memory}\n</bot_memory>")});
        let profile = if rules.is_empty() { rules } else { format!("\n\n## Bot profile\n<bot_profile_file name=\"AGENTS.md\">\n{rules}\n</bot_profile_file>") };
        bk_core::Known { profile, parts: parts.as_object().cloned().unwrap() }
    }

    fn compose(&self, parts: &bk_base::Map) -> String {
        parts.text("memory").unwrap_or_default().to_owned()
    }
}

const RULES: &str = "# Rules\n- Answer in one paragraph, whatever is asked.\n- Check the calendar before a time is named.\n- Say which file was changed.";
const MEMORY: &str = "- Likes tea.\n- Lives in Lisbon.";

fn chat(dir: &Path) -> (Host, Arc<Knows>) {
    let host = furnish(open(dir, &Scripted::new(|_, _| says("ok"))), &["c"]);
    let knows = Arc::new(Knows::default());
    knows.set(RULES, MEMORY);
    host.ws.put_personal(knows.clone());
    (host, knows)
}

/// Sends a message, and gives what the harness was opened with and the note in the message.
async fn turn(host: &Host, text: &str) -> (Value, String) {
    host.send("c", text).finished().await.unwrap();
    let spec = host.harness.called(call::OPEN).last().unwrap().at("spec").clone();
    let prompt = host.harness.prompts().pop().unwrap();
    let note = prompt.find(CONTEXT_NOTE).map(|at| prompt[at..].to_owned()).unwrap_or_default();
    (spec, note)
}

/// The start of the session's requests, as far as the workspace says it.
fn start_of(spec: &Value) -> Value {
    json!([spec.at("sessionId"), spec.at("instructions"), spec.at("context"), spec.at("added"), spec.at("tools")])
}

fn lines(note: &str) -> Vec<&str> {
    note.lines().skip(1).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_history_keeps_current_instructions_on_followups_and_restart() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    host.harness.native_history.set(()).unwrap();
    let (first, note) = turn(&host, "one").await;
    assert!(note.is_empty());
    knows.set(&RULES.replace("one paragraph", "two"), &MEMORY.replace("Lisbon", "Porto"));
    let (second, change) = turn(&host, "two").await;
    assert_eq!(start_of(&second), start_of(&first));
    assert!(change.contains("+ [# Rules] - Answer in two,") && change.contains("+ - Lives in Porto."), "{change}");
    let (third, note) = turn(&host, "three").await;
    assert_eq!(start_of(&third), start_of(&first));
    assert_eq!(note, change, "the replayed user messages contain no earlier context notes");
    host.ws.store().flush().await.unwrap();
    drop(host);

    let again = open(folder.path(), &Scripted::new(|_, _| says("ok")));
    again.harness.native_history.set(()).unwrap();
    again.ws.put_personal(knows.clone());
    let (fourth, note) = turn(&again, "four").await;
    assert_eq!(start_of(&fourth), start_of(&first));
    assert_eq!(note, change);
    knows.set(RULES, MEMORY);
    let (last, note) = turn(&again, "five").await;
    assert_eq!(start_of(&last), start_of(&first));
    assert!(note.is_empty(), "reverting to the cached instructions needs no correction: {note}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_history_ignores_old_delivery_marks_until_the_prompt_is_renewed() {
    let folder = tempfile::tempdir().unwrap();
    let (host, _) = chat(folder.path());
    let guidance = |text: &str| json!({"skills": "", "guidance": text, "mode": "attended"});
    *host.harness.added.lock() = guidance("Use tabs.");
    turn(&host, "one").await;
    *host.harness.added.lock() = guidance("Use spaces.");
    let (before, change) = turn(&host, "two").await;
    assert!(change.contains("Use spaces."), "{change}");

    // An existing record has already marked this note delivered. Native
    // history has none of that note, even with the very same session id.
    host.harness.native_history.set(()).unwrap();
    host.harness.plays(|_, _| says("ok").after(vec![("session.compaction_complete", json!({})), (PROMPT_RENEWED, json!({}))]));
    let (native, note) = turn(&host, "three").await;
    assert_eq!(start_of(&native), start_of(&before));
    assert_eq!(note, change);

    host.harness.plays(|_, _| says("ok"));
    let (after, note) = turn(&host, "four").await;
    assert_eq!(after.at("added"), &guidance("Use spaces."));
    assert!(note.is_empty(), "the renewed prompt contains the current guidance: {note}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_an_addition_and_a_removal_are_each_told_once_at_the_end() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    let (first, note) = turn(&host, "one").await;
    assert!(first.text("instructions").unwrap().contains("- Answer in one paragraph") && note.is_empty());

    // An edit, in both.
    let two = RULES.replace("one paragraph", "two");
    knows.set(&two, &MEMORY.replace("Lisbon", "Porto"));
    let (spec, note) = turn(&host, "two").await;
    assert_eq!(start_of(&spec), start_of(&first));
    assert_eq!(
        lines(&note),
        [
            "Your AGENTS.md, now also:",
            "+ [# Rules] - Answer in two, whatever is asked.",
            "Your AGENTS.md, no longer:",
            "- [# Rules] - Answer in one paragraph, whatever is asked.",
            "Your memory, now also:",
            "+ - Lives in Porto.",
            "Your memory, no longer:",
            "- - Lives in Lisbon."
        ]
    );
    let (spec, note) = turn(&host, "three").await;
    assert_eq!((start_of(&spec), note.as_str()), (start_of(&first), ""), "told once");

    // The same line again: what is replaced is what was last told.
    let three = RULES.replace("one paragraph", "three");
    knows.set(&three, &MEMORY.replace("Lisbon", "Porto"));
    let (spec, note) = turn(&host, "four").await;
    assert_eq!(start_of(&spec), start_of(&first));
    assert!(note.contains("the newest counts"), "{note}");
    assert_eq!(
        lines(&note),
        [
            "Your AGENTS.md, now also:",
            "+ [# Rules] - Answer in three, whatever is asked.",
            "Your AGENTS.md, no longer:",
            "- [# Rules] - Answer in two, whatever is asked."
        ]
    );

    // An addition and a removal.
    knows.set(&three.replace("\n- Say which file was changed.", ""), "- Likes tea.\n- Lives in Porto.\n- Has a dog.");
    let (spec, note) = turn(&host, "five").await;
    assert_eq!(start_of(&spec), start_of(&first));
    assert_eq!(lines(&note), ["Your AGENTS.md, no longer:", "- [# Rules] - Say which file was changed.", "Your memory, now also:", "+ - Has a dog."]);

    // The person's own instructions are no other matter.
    host.ws.write().bot_mut("ada").unwrap().instructions = Some("You are Ada, and brief.".into());
    let (spec, note) = turn(&host, "six").await;
    assert_eq!(start_of(&spec), start_of(&first));
    assert_eq!(
        lines(&note),
        ["The person's instructions for you, now also:", "+ You are Ada, and brief.", "The person's instructions for you, no longer:", "- You are Ada."]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_in_between_changes_neither_the_start_nor_what_is_told() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    let (first, _) = turn(&host, "one").await;
    knows.set(&RULES.replace("one paragraph", "two"), MEMORY);
    turn(&host, "two").await;
    host.ws.store().flush().await.unwrap();
    drop(host);

    let again = open(folder.path(), &Scripted::new(|_, _| says("ok")));
    let knows = Arc::new(Knows::default());
    knows.set(&RULES.replace("one paragraph", "two"), "- Likes tea.");
    again.ws.put_personal(knows);
    let (spec, note) = turn(&again, "three").await;
    assert_eq!((spec.at("instructions"), spec.at("context")), (first.at("instructions"), first.at("context")));
    assert_eq!(lines(&note), ["Your memory, no longer:", "- - Lives in Lisbon."]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn after_a_compaction_the_prompt_has_what_is_current_and_nothing_is_told_again() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    let (first, _) = turn(&host, "one").await;
    let two = RULES.replace("one paragraph", "two");
    knows.set(&two, MEMORY);
    let (spec, _) = turn(&host, "two").await;
    let renewed = spec.at("renewed").clone();
    assert!(renewed.text("instructions").unwrap().contains("- Answer in two,"), "the harness has what is current for the next compaction");

    // The conversation is compacted in the middle of a turn, and its next request has that prompt. It may be heard of first.
    let compacted = ("session.compaction_complete", json!({}));
    for events in [vec![compacted.clone(), (PROMPT_RENEWED, json!({}))], vec![(PROMPT_RENEWED, json!({})), compacted, (PROMPT_RENEWED, json!({}))]] {
        host.harness.plays(move |_, _| says("ok").after(events.clone()));
        turn(&host, "three").await;
        host.harness.plays(|_, _| says("ok"));
        let (spec, note) = turn(&host, "four").await;
        assert_eq!(json!([spec.at("instructions"), spec.at("context")]), json!([renewed.at("instructions"), renewed.at("context")]));
        assert_eq!((note.as_str(), spec.at("renewed"), spec.at("tools")), ("", &Value::Null, first.at("tools")));
    }

    // What changes from then on is told as before.
    knows.set(&two, "- Likes tea.");
    let (spec, note) = turn(&host, "five").await;
    assert_eq!(spec.at("instructions"), renewed.at("instructions"));
    assert_eq!(lines(&note), ["Your memory, no longer:", "- - Lives in Lisbon."]);
}

/// The skills, the folder's guidance and whether somebody is there are the harness's own words. It hears what they were,
/// and says what they are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_harness_adds_stays_as_it_began_and_its_changes_are_told() {
    let folder = tempfile::tempdir().unwrap();
    let (host, _) = chat(folder.path());
    let added = |skills: &str, mode: &str| json!({"skills": format!("Your skills:\n{skills}"), "guidance": "Use tabs.", "mode": mode});
    let began = added("- alpha: Does alpha.", "attended");
    *host.harness.added.lock() = began.clone();
    let (first, note) = turn(&host, "one").await;
    assert_eq!((first.at("added"), note.as_str()), (&Value::Null, ""), "it begins with what is there");
    *host.harness.added.lock() = added("- alpha: Does alpha.\n- beta: Does beta.", "unattended");
    let (spec, note) = turn(&host, "two").await;
    assert_eq!(spec.at("added"), &began);
    assert!(note.contains("Nobody watches this turn.") && note.ends_with("Your skills, now also:\n+ - beta: Does beta."), "{note}");
    let (spec, note) = turn(&host, "three").await;
    assert_eq!((spec.at("added"), note.as_str()), (&began, ""));
}

/// When the provider's cache of the chat ran out, everything is written anew anyway.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_goes_into_the_prompt_when_nothing_is_cached_any_more() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    let usage = json!({"model": "claude-x", "inputTokens": 10, "cacheWriteTokens": 5_000, "cacheReadTokens": 0, "outputTokens": 5});
    host.ws.write().settings_mut().put("model", json!({"provider": "claude", "model": "claude-x"}));
    host.harness.plays(move |_, _| says("ok").after(vec![("assistant.usage", usage.clone())]));
    let (first, _) = turn(&host, "one").await;
    let two = RULES.replace("one paragraph", "two");
    knows.set(&two, MEMORY);
    let (spec, note) = turn(&host, "two").await;
    assert_eq!((spec.at("instructions"), note.is_empty()), (first.at("instructions"), false), "it is cached still");
    let rows = host.ws.store().execute("UPDATE cache_windows SET expires_at = 1", &[]).unwrap();
    assert!(rows > 0, "the requests were written down");
    let (spec, note) = turn(&host, "three").await;
    assert!(spec.text("instructions").unwrap().contains("- Answer in two,") && note.is_empty(), "{note}");
}

/// What is erased must be in no prompt and no file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_was_erased_is_in_no_prompt_any_more() {
    let folder = tempfile::tempdir().unwrap();
    let (host, knows) = chat(folder.path());
    turn(&host, "one").await;
    knows.set(RULES, "- Likes tea.");
    host.engine.forget_told(Some("ada"));
    let (spec, note) = turn(&host, "two").await;
    assert!(!spec.to_string().contains("Lisbon") && note.is_empty(), "{note}");
    for file in std::fs::read_dir(folder.path().join("session-prompts")).unwrap().flatten() {
        assert!(!std::fs::read_to_string(file.path()).unwrap().contains("Lisbon"));
    }
}
