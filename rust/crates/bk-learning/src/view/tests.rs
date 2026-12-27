//! A digest reads a chat into memory and words it with the state let go: what may change meanwhile, and what it answers.

use std::{collections::HashSet, path::Path};

use bk_base::{JsonMut, json::json};
use bk_core::{Headless, Opening, Registry};
use bk_state::{Doc, Step};
use tokio::runtime::Runtime;
use tokio_util::sync::CancellationToken;

use super::*;
use crate::{
    feature::{Config, install_with},
    lessons::fingerprint,
    policy::Options,
};

/// Questions of the long chat, each with a reply and a turn with a failed tool: three pages of messages.
const ASKED: usize = 150;
/// The steps of the first turn: more than a page.
const MANY: usize = 300;
/// The looks a digest of the cold chat takes: it lacks messages, then steps, then nothing.
const LOOKS: usize = 3;

struct Rig {
    runtime: Runtime,
    ws: Arc<Workspace>,
    climber: Arc<Climber>,
    _dir: tempfile::TempDir,
}

fn open(dir: &Path, policy: bool) -> (Arc<Workspace>, Arc<Climber>) {
    let opening = Opening { dir: dir.into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).expect("a workspace");
    let options = Options { enabled: Some(policy), loaded_in_use: Some(true), ..Options::default() };
    let learns = install_with(&ws, &mut Registry::default(), Config { policy: options, ..Config::default() });
    (ws, learns.climber.clone())
}

fn failed(id: String, output: String) -> Step {
    Step { id, name: Some("shell".into()), status: Some("Failed".into()), output: Some(output), ..Step::default() }
}

/// Saved and opened again, so that nothing of the history but its end is in memory.
fn cold(policy: bool) -> Rig {
    let runtime = Runtime::new().expect("a runtime");
    let dir = tempfile::tempdir().expect("a folder");
    let (ws, _) = open(dir.path(), policy);
    {
        let mut state = ws.write();
        for id in ["pip", "scout"] {
            state.bots_mut().push(Bot::from_map(json!({"id": id, "name": id}).as_object().cloned().unwrap_or_default()));
        }
        let mut chat = Chat { id: "long".into(), bot_id: "pip".into(), ..Chat::default() };
        for at in 0..ASKED {
            let mut said = Message::new("user", format!("ask {at}"), at as i64 * 10);
            said.run_id = Some(format!("r{at}"));
            chat.messages.push(said);
            chat.messages.push(Message::new("assistant", format!("answer {at}"), at as i64 * 10 + 5));
            let mut run = Run { id: format!("r{at}"), chat_id: "long".into(), status: "Done".into(), ..Run::default() };
            for step in 1..if at == 0 { MANY } else { 2 } {
                run.steps.push(Step { id: format!("s{at}-{step}"), status: Some("Done".into()), ..Step::default() });
            }
            run.steps.push(failed(format!("f{at}"), format!("broke {at}")));
            state.add_run(run);
        }
        state.add_chat(chat);
    }
    runtime.block_on(ws.store().stop()).expect("saved");
    drop(ws);
    let (ws, climber) = open(dir.path(), policy);
    Rig { runtime, ws, climber, _dir: dir }
}

fn lines(asked: impl Iterator<Item = usize>) -> String {
    asked.map(|at| format!("PERSON: ask {at}\nTOOL FAILED shell: broke {at}\nBOT: answer {at}")).collect::<Vec<_>>().join("\n")
}

impl Rig {
    /// The digest, and how often it looked at the state. `change` is made after each look, and saved before it goes on.
    fn digest(&self, mut change: impl FnMut(&mut State, usize)) -> (Result<String>, usize) {
        let mut looks = 0;
        let out = self.climber.digest_beside(&self.ws, "pip", "long", &Value::from(12_000), || {
            looks += 1;
            change(&mut self.ws.write(), looks);
            self.saved();
        });
        (out, looks)
    }

    /// The same with nothing changing under it.
    fn again(&self) -> Result<String> {
        self.digest(|_, _| {}).0
    }

    fn saved(&self) {
        self.runtime.block_on(self.ws.store().flush()).expect("saved");
    }

    /// Has these messages in the place of the chat's, as a switch to another fork of it does, and saves them.
    fn switch(&self, messages: &[Message]) {
        {
            let mut state = self.ws.write();
            let chat = state.chat_mut("long").expect("the chat");
            chat.messages.truncate(0);
            messages.iter().for_each(|message| chat.messages.push(message.clone()));
        }
        self.saved();
    }

    /// Switches to another fork, and has a snapshot from before read all of this one there: its earlier messages are then the
    /// other fork's. The turns' steps are read too, so that the old state seems to have everything.
    fn switch_under_a_reader(&self, other: &[Message]) {
        let before = self.ws.snapshot();
        self.switch(other);
        for message in &before.chat("long").expect("the chat").messages {
            message.words();
        }
        for run in before.runs() {
            for _ in &run.steps {}
        }
    }

    /// The chat's messages as they are saved, read without bringing them into the rows.
    fn messages_apart(&self) -> Vec<Message> {
        let rows = self.ws.snapshot().chat("long").expect("the chat").messages.clone();
        rows.scan_from(0).map(|(_, message)| (*message).clone()).collect()
    }
}

/// Another fork of the chat: other words throughout.
fn fork() -> Vec<Message> {
    (0..ASKED * 2).map(|at| Message::new("user", format!("fork {at}"), 100_000 + at as i64)).collect()
}

#[test]
fn a_long_cold_chat_is_read_with_the_state_free() {
    let rig = cold(false);
    let whole = lines(0..ASKED);
    assert_eq!(rig.digest(|_, _| {}), (Ok(whole.clone()), LOOKS));
    #[cfg(debug_assertions)]
    {
        let store = rig.ws.store();
        assert!(store.message_page_reads() > 0 && store.step_page_reads() > ASKED as u64, "it was cold");
        assert_eq!((store.message_page_reads_held(), store.step_page_reads_held()), (0, 0));
    }
    let cut = rig.climber.digest(&rig.ws, "pip", &"long".into(), &1000.into()).expect("a digest");
    assert_eq!(cut, format!("{}\n[... middle omitted ...]\n{}", &whole[..400], &whole[whole.len() - 600..]));
}

#[test]
fn what_is_added_while_it_is_read_is_in_it() {
    let rig = cold(false);
    rig.ws.write().run_mut("r149").expect("the turn").status = "Working".into();
    let (out, _) = rig.digest(|state, look| {
        if look == 1 {
            state.chat_mut("long").expect("the chat").messages.push(Message::new("user", "later", 100_000));
            state.run_mut("r149").expect("the turn").steps.push(failed("late".into(), "late".into()));
        }
    });
    let whole = lines(0..ASKED).replace("broke 149\n", "broke 149\nTOOL FAILED shell: late\n");
    assert_eq!(out, Ok(format!("{whole}\nPERSON: later")));
}

/// Another fork was on disk when the earlier messages of an older state were read from there. None of it may show.
#[test]
fn a_switch_away_and_back_during_a_read_mixes_nothing() {
    // With what the state holds let go too, the older state is the one that seems to have everything.
    for (when, let_go) in (1..=LOOKS).flat_map(|when| [(when, false), (when, true)]) {
        let rig = cold(false);
        let mut looks = 0;
        let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
            looks += 1;
            if looks == when {
                let own = rig.messages_apart();
                rig.switch_under_a_reader(&fork());
                rig.switch(&own);
                if let_go {
                    rig.ws.store().rest(&HashSet::new());
                }
            }
        });
        assert_eq!(out, Ok(lines(0..ASKED)), "switched at look {when}, let go {let_go}");
    }
}

/// A turn's steps are written anew before they are read from the look, which then reads the new ones by the old count.
#[test]
fn a_turn_rewritten_before_it_is_read_is_read_again() {
    // Saved and let go after the look was taken: the chat then lacks pages that the look still has.
    let rig = cold(false);
    let mut looks = 0;
    let rewritten = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        if looks != 2 {
            return;
        }
        let mut steps: Vec<Step> = (0..MANY).map(|at| Step { id: format!("n{at}"), status: Some("Done".into()), ..Step::default() }).collect();
        steps.push(failed("n".into(), "anew".into()));
        rig.ws.write().run_mut("r0").expect("the turn").steps = steps.into();
        rig.saved();
        rig.ws.store().rest(&HashSet::new());
    });
    let expected = Ok(lines(0..ASKED).replace("broke 0\n", "anew\n"));
    assert_eq!(rewritten, expected);
}

/// The same when the other history ends in a message with the time, role and turn of this one's last.
#[test]
fn a_rewrite_that_ends_alike_mixes_nothing() {
    let rig = cold(false);
    let mut other = fork();
    let last = rig.messages_apart().pop().expect("a message");
    *other.last_mut().expect("a message") = Message { text: Some("another ending".into()), ..last };
    let mut looks = 0;
    let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        if looks != 1 {
            return;
        }
        rig.switch_under_a_reader(&other);
    });
    assert_eq!(out, rig.again());
    assert!(out.is_ok_and(|text| text.starts_with("PERSON: fork 0\n") && !text.contains("ask ")));
}

fn short(at: usize) -> [Message; 1] {
    let mut said = Message::new("user", format!("other {at}"), 9_000 + at as i64);
    said.run_id = Some(format!("r{at}"));
    [said]
}

/// Short histories come and go, and the last is a long one whose turns were never visited.
#[test]
fn a_long_history_that_comes_late_is_not_read_under_the_state() {
    let rig = cold(false);
    let long = rig.messages_apart();
    rig.switch(&short(0));
    // The switch itself reads the long history it takes the place of, with the state held.
    #[cfg(debug_assertions)]
    let held = || (rig.ws.store().message_page_reads_held(), rig.ws.store().step_page_reads_held());
    #[cfg(debug_assertions)]
    let before = held();
    let mut looks = 0;
    let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        match looks {
            1..=2 => rig.switch(&short(looks)),
            3 => rig.switch(&long),
            _ => {}
        }
    });
    assert_eq!((out, looks), (Ok(lines(0..ASKED)), 5));
    #[cfg(debug_assertions)]
    assert_eq!(held(), before);
}

/// The state lets go of what was read before it is looked at again, as it can with a history that takes long to read.
#[test]
fn what_is_let_go_while_it_is_read_is_taken_from_the_look_before() {
    let rig = cold(false);
    let (out, looks) = rig.digest(|_, _| {});
    assert_eq!((out, looks), (Ok(lines(0..ASKED)), LOOKS));

    let rig = cold(false);
    let mut looks = 0;
    let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        // Without the look before it would never end.
        assert!(looks <= FREE_LOADS, "it reads the same again and again");
        rig.ws.store().rest(&HashSet::new());
    });
    assert_eq!(out, Ok(lines(0..ASKED)));
    #[cfg(debug_assertions)]
    assert_eq!((rig.ws.store().message_page_reads_held(), rig.ws.store().step_page_reads_held()), (0, 0));
}

/// A message comes in at every look and what was read is let go, so that reading with the state free never gets there.
#[test]
fn what_never_holds_still_is_read_a_page_at_a_time_with_the_state_held() {
    let rig = cold(false);
    #[cfg(debug_assertions)]
    let mut held = Vec::new();
    let mut looks = 0;
    let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        rig.ws.write().chat_mut("long").expect("the chat").messages.push(Message::new("user", "more", 100_000 + looks as i64));
        rig.saved();
        // The last time after the last free load, so that all of it is left to read.
        if looks <= FREE_LOADS + 1 {
            rig.ws.store().rest(&HashSet::new());
        }
        #[cfg(debug_assertions)]
        held.push(rig.ws.store().message_page_reads_held() + rig.ws.store().step_page_reads_held());
    });
    assert!(out.is_ok_and(|text| text.contains("broke 149\nBOT: answer 149\nPERSON: more")));
    assert!(looks > FREE_LOADS + ASKED, "a look for each page");
    #[cfg(debug_assertions)]
    {
        assert!(held[FREE_LOADS] == 0 && held.last() > Some(&(ASKED as u64)), "read with the state held at last");
        assert!(held.windows(2).all(|pair| pair[1] - pair[0] <= 1), "more than a page in one hold");
    }
}

/// Exhaust the free reads, then let the store evict every page after each look, even mid-turn.
fn evict_after_each_page(rig: &Rig, mut change: impl FnMut(usize)) -> Result<String> {
    let original = rig.messages_apart();
    rig.switch(&short(0));
    let store = rig.ws.store();
    #[cfg(debug_assertions)]
    let held = || store.message_page_reads_held() + store.step_page_reads_held();
    #[cfg(debug_assertions)]
    let mut previous = held();
    let mut looks = 0;
    let out = rig.climber.digest_beside(&rig.ws, "pip", "long", &Value::from(12_000), || {
        looks += 1;
        #[cfg(debug_assertions)]
        assert!(held() - previous <= 1, "more than one page under a guard");
        if looks < FREE_LOADS {
            rig.switch(&short(looks));
        } else if looks == FREE_LOADS {
            rig.switch(&original);
        } else {
            change(looks - FREE_LOADS);
            store.rest(&HashSet::new());
        }
        #[cfg(debug_assertions)]
        {
            previous = held();
        }
    });
    #[cfg(debug_assertions)]
    assert!(store.step_page_reads_held() > ASKED as u64, "the fallback read the cold steps");
    out
}

#[test]
fn the_digest_keeps_partial_reads_when_the_store_evicts_every_page() {
    let out = evict_after_each_page(&cold(false), |look| {
        // Transition, three message pages, three pages for the first turn, one per other turn, and a final look.
        assert!(look <= ASKED + 7, "the digest lost progress at look {look}");
    });
    assert_eq!(out, Ok(lines(0..ASKED)));
}

#[test]
fn a_turn_added_during_a_partial_read_is_not_skipped() {
    let rig = cold(false);
    rig.ws.write().retain_runs(|run| run.id != "r100");
    rig.saved();
    let out = evict_after_each_page(&rig, |look| {
        assert!(look <= 2 * ASKED);
        if look == 20 {
            let steps = vec![failed("new".into(), "added".into())].into();
            rig.ws.write().add_run(Run { id: "r100".into(), chat_id: "long".into(), steps, ..Run::default() });
            rig.saved();
        }
    });
    assert_eq!(out, Ok(lines(0..ASKED).replace("broke 100\n", "added\n")));
}

#[test]
fn a_turn_taken_away_while_it_is_read_is_gone_from_it() {
    let rig = cold(false);
    let (out, _) = rig.digest(|state, look| {
        if look == 1 {
            state.retain_runs(|run| run.id != "r3");
        }
    });
    assert_eq!(out, Ok(lines(0..ASKED).replace("TOOL FAILED shell: broke 3\n", "")));
}

#[test]
fn access_taken_away_while_it_is_read_shows_nothing() {
    let refused = || Err(Error::new("No chat of yours with that id."));
    // While it is read, and once it is read and worded.
    for when in [1, LOOKS] {
        let set_aside = cold(false);
        let (out, _) = set_aside.digest(|state, look| {
            if look == when {
                state.chat_mut("long").expect("the chat").extra.put("temporary", true);
            }
        });
        assert_eq!(out, refused());

        let gone = cold(false);
        let (out, _) = gone.digest(|state, look| {
            if look == when {
                state.remove_chat("long");
            }
        });
        assert_eq!(out, refused());

        let group = cold(false);
        {
            let mut state = group.ws.write();
            let chat = state.chat_mut("long").expect("the chat");
            chat.bot_id = "scout".into();
            chat.bot_ids = Some(vec!["scout".into(), "pip".into()]);
        }
        let (out, _) = group.digest(|state, look| {
            if look == when {
                state.chat_mut("long").expect("the chat").bot_ids = Some(vec!["scout".into()]);
            }
        });
        assert_eq!(out, refused());
    }
}

/// Lets the bot learn from what was asked in the first three turns.
fn taught(rig: &Rig) {
    let epoch = rig.climber.policy.epoch();
    let inputs: Map = (0..3).map(|at| (format!("r{at}"), json!(["long", at * 10, fingerprint(&json!([format!("r{at}"), format!("ask {at}")]))]))).collect();
    rig.climber.store.save_state("pip", &json!({"inputEpoch": epoch, "inputs": inputs})).expect("saved");
}

fn switch(rig: &Rig, state: &mut State, bot: &str) {
    let revision = rig.climber.policy.revision().unwrap_or(0);
    let change = json!({"requestId": format!("off-{bot}"), "expectedRevision": revision, "agent": {"botId": bot, "on": false}});
    assert!(rig.climber.policy.set(&rig.ws, state, &change).expect("applied").yes("applied"));
}

#[test]
fn under_the_policy_what_changed_while_it_was_read_counts() {
    let learned = "PERSON: ask 0\nPERSON: ask 1\nPERSON: ask 2".to_owned();
    // Without steps to read, it lacks messages, then nothing.
    for when in 1..=2 {
        let shared = cold(true);
        taught(&shared);
        let (out, _) = shared.digest(|state, look| {
            if look == when {
                state.chat_mut("long").expect("the chat").extra.put("hadGuest", true);
            }
        });
        assert_eq!(out, Ok(String::new()));

        let off = cold(true);
        taught(&off);
        let (out, _) = off.digest(|state, look| {
            if look == when {
                switch(&off, state, "pip");
            }
        });
        assert_eq!(out, Ok(String::new()));

        // Another bot's switch drops what every bot may learn from, so this one is looked at again.
        let other = cold(true);
        taught(&other);
        let (out, looks) = other.digest(|state, look| {
            if look == when {
                switch(&other, state, "scout");
            }
        });
        assert_eq!((out.clone(), looks), (other.again(), when.max(2) + usize::from(when == 2)));
        assert_eq!(out, Ok(String::new()));
    }
    let untouched = cold(true);
    taught(&untouched);
    assert_eq!(untouched.digest(|_, _| {}), (Ok(learned), 2));
}
