//! A digest reads and words a chat with the state let go: what may change under it then, and what it answers.

use std::path::Path;

use bk_base::{JsonMut, json::json};
use bk_core::{Headless, Opening, Registry};
use bk_state::Doc;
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
    /// The digest, and how often it let the state go to read. `change` is made each of those times, and saved before it reads on.
    fn digest(&self, mut change: impl FnMut(&mut State, usize)) -> (Result<String>, usize) {
        let mut reads = 0;
        let out = self.climber.digest_beside(&self.ws, "pip", "long", &Value::from(12_000), || {
            reads += 1;
            change(&mut self.ws.write(), reads);
            self.runtime.block_on(self.ws.store().flush()).expect("saved");
        });
        (out, reads)
    }

    /// The same with nothing changing under it.
    fn again(&self) -> Result<String> {
        self.digest(|_, _| {}).0
    }
}

/// Takes the last messages from the chat and has other words said in their places, at `when`.
fn rewrite(state: &mut State, keep: usize, said: &str, when: usize) {
    let chat = state.chat_mut("long").expect("the chat");
    chat.messages.truncate(keep);
    for at in 0..(ASKED * 2 - keep) {
        chat.messages.push(Message::new("user", format!("{said} {at}"), (when * 100_000 + at) as i64));
    }
}

#[test]
fn a_long_cold_chat_is_read_with_the_state_free() {
    let rig = cold(false);
    let whole = lines(0..ASKED);
    assert_eq!(rig.again(), Ok(whole.clone()));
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
fn what_is_added_while_it_is_read_is_left_for_the_next_one() {
    let rig = cold(false);
    {
        let mut state = rig.ws.write();
        let run = state.run_mut("r149").expect("the turn");
        run.status = "Working".into();
    }
    let (out, reads) = rig.digest(|state, _| {
        state.chat_mut("long").expect("the chat").messages.push(Message::new("user", "later", 100_000));
        state.run_mut("r149").expect("the turn").steps.push(failed("late".into(), "late".into()));
    });
    assert_eq!((out, reads), (Ok(lines(0..ASKED)), 1));
    assert!(rig.again().expect("a digest").ends_with("PERSON: later"));
}

#[test]
fn a_history_rewritten_while_it_is_read_is_read_again() {
    let rig = cold(false);
    let (out, reads) = rig.digest(|state, read| {
        if read == 1 {
            rewrite(state, 40, "instead", 1);
        }
    });
    assert_eq!(reads, 2);
    let after = rig.again();
    assert!(after.as_ref().is_ok_and(|text| text.starts_with(&lines(0..20)) && text.ends_with("PERSON: instead 259") && !text.contains("answer 20")));
    assert_eq!(out, after);
}

#[test]
fn a_turn_taken_away_while_it_is_read_is_read_again() {
    let rig = cold(false);
    let (out, reads) = rig.digest(|state, read| {
        if read == 1 {
            state.retain_runs(|run| run.id != "r3");
        }
    });
    assert_eq!(reads, 2);
    assert_eq!(out, Ok(lines(0..ASKED).replace("TOOL FAILED shell: broke 3\n", "")));
}

#[test]
fn a_chat_rewritten_at_every_read_is_still_answered() {
    let rig = cold(false);
    let (out, reads) = rig.digest(|state, read| rewrite(state, 40, &format!("try{read}"), read));
    // The last read keeps the state, so nothing changes under it.
    assert_eq!(reads, DIGEST_READS);
    assert!(out.as_ref().is_ok_and(|text| text.ends_with(&format!("PERSON: try{DIGEST_READS} 259"))));
    assert_eq!(out, rig.again());
}

#[test]
fn access_taken_away_while_it_is_read_shows_nothing() {
    let refused = || Err(Error::new("No chat of yours with that id."));
    let set_aside = cold(false);
    let (out, _) = set_aside.digest(|state, _| state.chat_mut("long").expect("the chat").extra.put("temporary", true));
    assert_eq!(out, refused());

    let gone = cold(false);
    let (out, _) = gone.digest(|state, _| drop(state.remove_chat("long")));
    assert_eq!(out, refused());

    let group = cold(false);
    {
        let mut state = group.ws.write();
        let chat = state.chat_mut("long").expect("the chat");
        chat.bot_id = "scout".into();
        chat.bot_ids = Some(vec!["scout".into(), "pip".into()]);
    }
    assert!(group.again().is_ok_and(|text| !text.is_empty()));
    let (out, _) = group.digest(|state, _| state.chat_mut("long").expect("the chat").bot_ids = Some(vec!["scout".into()]));
    assert_eq!(out, refused());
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
    let learned = "PERSON: ask 0
PERSON: ask 1
PERSON: ask 2"
        .to_owned();
    let shared = cold(true);
    taught(&shared);
    assert_eq!(shared.again(), Ok(learned.clone()));
    let (out, _) = shared.digest(|state, _| state.chat_mut("long").expect("the chat").extra.put("hadGuest", true));
    assert_eq!(out, Ok(String::new()));

    let off = cold(true);
    taught(&off);
    let (out, _) = off.digest(|state, _| switch(&off, state, "pip"));
    assert_eq!(out, Ok(String::new()));

    // Another bot's switch drops what every bot may learn from, so this one is looked at again.
    let other = cold(true);
    taught(&other);
    let (out, reads) = other.digest(|state, read| {
        if read == 1 {
            switch(&other, state, "scout");
        }
    });
    assert_eq!((out.clone(), reads), (other.again(), 2));
    assert_eq!(out, Ok(String::new()));
}
