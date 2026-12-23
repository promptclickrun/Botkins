//! What has to hold whatever comes at once and whenever the host is cut off: of two messages one
//! waits, none is lost or answered twice, and work at the end of a long chat leaves its beginning
//! on disk.

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc, Barrier,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, json};
use bk_core::{QUEUES, Workspace};
use bk_state::{Chat, Message};
use common::{Host, Play, Scripted, cut_off, open, says, start};
use tokio::sync::Semaphore;

/// Numbers that look random, and are the same for the same seed.
struct Dice(u64);

impl Dice {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % limit
    }
}

/// What must be true whenever the state can be read.
fn check(ws: &Workspace) {
    let state = ws.read();
    let turns: HashMap<String, String> = ws.active.all().into_iter().map(|turn| (turn.chat_id.clone(), turn.run_id.clone())).collect();
    for (chat, run) in &turns {
        let run = state.run(run).unwrap_or_else(|| panic!("the turn in {chat} has no run"));
        assert!(run.is_working(), "{chat} is held by a turn whose run says {}", run.status);
        assert!(state.chat(chat).unwrap().messages.iter().rev().any(|message| message.run_id.as_deref() == Some(&run.id)), "its message is there");
    }
    for run in state.runs().iter().filter(|run| run.is_working()) {
        assert_eq!(turns.get(&run.chat_id), Some(&run.id), "a run works that no turn does");
    }
    for chat in state.key(QUEUES).as_object().into_iter().flat_map(Map::keys) {
        assert!(turns.contains_key(chat), "messages wait in {chat}, where nothing works");
    }
}

/// Looks all the time, until it is told to stop. Gives how often it looked.
fn watch(ws: &Arc<Workspace>, over: &Arc<AtomicBool>) -> std::thread::JoinHandle<usize> {
    let (ws, over) = (ws.clone(), over.clone());
    std::thread::spawn(move || {
        let mut looks = 0;
        while !over.load(Ordering::Acquire) {
            check(&ws);
            looks += 1;
            std::thread::yield_now();
        }
        looks
    })
}

/// How often each text is in the chats and among what waits.
fn texts(host: &Host) -> HashMap<String, usize> {
    let state = host.ws.read();
    let mut count = HashMap::new();
    let said = state.chats().iter().flat_map(|chat| chat.messages.iter()).filter(|message| message.role == "user").map(|message| message.words().to_owned());
    let waits = state.key(QUEUES).as_object().into_iter().flat_map(Map::values).flat_map(|queue| queue.as_array().cloned().unwrap_or_default());
    for text in said.chain(waits.filter_map(|item| item.text("text").map(str::to_owned))) {
        *count.entry(text).or_default() += 1;
    }
    count
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn of_messages_that_come_at_once_one_begins_and_the_others_wait() {
    const SENDERS: usize = 12;
    const EACH: usize = 25;
    let folder = tempfile::tempdir().unwrap();
    let host = Arc::new(start(folder.path(), &["c"], |_, _| says("ok")));
    let over = Arc::new(AtomicBool::new(false));
    let watching = watch(&host.ws, &over);
    let (barrier, begun, runtime) = (Arc::new(Barrier::new(SENDERS)), Arc::new(AtomicUsize::new(0)), tokio::runtime::Handle::current());
    let senders: Vec<_> = (0..SENDERS)
        .map(|sender| {
            let (host, barrier, begun, runtime) = (host.clone(), barrier.clone(), begun.clone(), runtime.clone());
            std::thread::spawn(move || {
                let _inside = runtime.enter();
                barrier.wait();
                for at in 0..EACH {
                    // Up to 20 can wait: one that is refused is sent again.
                    let sent = loop {
                        match host.try_send("c", &format!("m{sender}-{at}"), json!({"delivery": "queue"})) {
                            Ok(sent) => break sent,
                            Err(error) => assert_eq!(error.message(), "Up to 20 messages can wait at once."),
                        }
                        std::thread::sleep(Duration::from_millis(1));
                    };
                    begun.fetch_add(usize::from(!sent.queued), Ordering::AcqRel);
                }
            })
        })
        .collect();
    for sender in senders {
        tokio::task::spawn_blocking(move || sender.join().unwrap()).await.unwrap();
    }
    host.quiet().await;
    over.store(true, Ordering::Release);
    assert!(watching.join().unwrap() > 0);
    let texts = texts(&host);
    assert_eq!((texts.len(), texts.values().max()), (SENDERS * EACH, Some(&1)), "each message is there once");
    let at_work = host.harness.at_work.lock().values().copied().collect::<Vec<_>>();
    assert_eq!(at_work, [(0, 1)], "one turn at a time");
    let state = host.ws.read();
    assert!(state.runs().iter().all(|run| run.status == "Completed"));
    let answered: usize = state.runs().len();
    assert!(begun.load(Ordering::Acquire) >= 1 && answered >= begun.load(Ordering::Acquire) && answered <= SENDERS * EACH);
    let has_run = |message: &Message| message.run_id.as_deref().or(message.extra.text("steeredRunId")).is_some_and(|run| state.run(run).is_some());
    assert!(state.chat("c").unwrap().messages.iter().all(has_run));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn a_message_that_comes_as_a_turn_ends_is_answered_once() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = Arc::new(start(folder.path(), &["c"], move |_, prompt| if prompt.contains("hold") { says("held").when(&held) } else { says("ok") }));
    let over = Arc::new(AtomicBool::new(false));
    let watching = watch(&host.ws, &over);
    let runtime = tokio::runtime::Handle::current();
    for round in 0..150 {
        let sent = host.send("c", &format!("hold {round}"));
        host.until("the turn is at the model", |host| host.harness.at_work.lock().get("c").is_some_and(|work| work.0 == 1)).await;
        // The answer and the next message are let go at the same moment.
        let barrier = Arc::new(Barrier::new(2));
        let (other, at_once, inside) = (host.clone(), barrier.clone(), runtime.clone());
        let sender = std::thread::spawn(move || {
            let _inside = inside.enter();
            at_once.wait();
            for _ in 0..round % 7 {
                std::hint::spin_loop();
            }
            other.send_with("c", &format!("next {round}"), json!({"delivery": "queue"}))
        });
        barrier.wait();
        gate.add_permits(1);
        tokio::task::spawn_blocking(move || sender.join().unwrap()).await.unwrap().finished().await.unwrap();
        sent.finished().await.unwrap();
        host.quiet().await;
        assert_eq!(host.harness.prompts().len(), (round + 1) * 2, "two messages, two answers");
    }
    over.store(true, Ordering::Release);
    watching.join().unwrap();
    assert!(texts(&host).values().all(|count| *count == 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn a_host_cut_off_at_any_moment_goes_on_and_answers_every_message_once() {
    for seed in 0..40 {
        let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let host = Arc::new(start(folder.path(), &["c", "d"], move |_, prompt| {
            let mut dice = Dice::new(seed + prompt.len() as u64);
            let words = ("assistant.message_delta", json!({"messageId": "1", "deltaContent": "Working on it. "}));
            let tool = ("tool.execution_start", json!({"toolCallId": "t", "toolName": "shell", "arguments": {"command": "ls"}}));
            let play = says("done").after(if dice.below(2) == 0 { vec![words, tool] } else { vec![] });
            // Some answers take a while.
            let gate = Arc::new(Semaphore::new(0));
            let (later, wait) = (gate.clone(), dice.below(12));
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(wait)).await;
                later.add_permits(1);
            });
            if dice.below(3) == 0 { play.when(&gate).steerable() } else { play.when(&gate) }
        }));
        host.ws.store().flush().await.unwrap();
        let mut dice = Dice::new(seed);
        let senders: Vec<_> = (0..3u64)
            .map(|sender| {
                let (host, mut dice) = (host.clone(), Dice::new(seed * 31 + sender));
                tokio::spawn(async move {
                    for at in 0..8 {
                        tokio::time::sleep(Duration::from_millis(dice.below(9))).await;
                        let chat = if dice.below(2) == 0 { "c" } else { "d" };
                        let options = if dice.below(2) == 0 { json!({"delivery": "steer"}) } else { json!({"delivery": "queue"}) };
                        host.send_with(chat, &format!("m{sender}-{at}"), options);
                        if dice.below(10) == 0 {
                            host.ws.engine().stop(&host.ws, chat, Map::new()).await.unwrap();
                        }
                    }
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(10 + dice.below(70))).await;
        if dice.below(2) == 0 {
            host.ws.store().flush().await.unwrap();
        }
        cut_off(&host, after.path());
        for sender in senders {
            sender.await.unwrap();
        }
        host.quiet().await;
        let all = texts(&host);
        assert_eq!((all.len(), all.values().max()), (24, Some(&1)), "seed {seed}: nothing is lost while the host runs");

        // The host that was cut off opens again.
        let second = open(after.path(), &Scripted::new(|_, _| says("done after all")));
        let before = texts(&second);
        assert!(before.values().all(|count| *count == 1), "seed {seed}: {before:?}");
        let goes_on = second.ws.read().runs().iter().filter(|run| run.is_working()).count();
        assert_eq!(second.engine.resume(&second.ws), goes_on, "seed {seed}");
        check(&second.ws);
        second.quiet().await;
        assert_eq!(texts(&second), before, "seed {seed}: each message is still there once");
        let state = second.ws.read();
        for run in state.runs() {
            assert!(matches!(run.status.as_str(), "Completed" | "Stopped"), "seed {seed}: {} ({:?})", run.status, run.detail);
        }
        for chat in state.chats() {
            for message in chat.messages.iter().filter(|message| message.role == "user") {
                // One that joined the reply under way belongs to that one's run.
                let run = message.run_id.as_deref().or(message.extra.text("steeredRunId")).and_then(|run| state.run(run));
                assert!(run.is_some_and(|run| !run.is_working()), "seed {seed}: {:?} has its run", message.text);
            }
            assert!(chat.messages.iter().all(|message| message.role == "user" || !message.words().is_empty()));
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_was_saved_before_a_crash_is_answered_after_it() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let never = Arc::new(Semaphore::new(0));
    let first = start(folder.path(), &["c"], move |_, _| {
        says("never").after(vec![("assistant.message_delta", json!({"messageId": "1", "deltaContent": "I was about to"}))]).when(&never)
    });
    first.send("c", "Book the table");
    first.until("it writes", |host| host.ws.active.get("c").is_some_and(|turn| !turn.state().live.stream.is_empty())).await;
    first.send_with("c", "For four", json!({"delivery": "queue"}));
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    let harness = Scripted::new(|_, prompt| if prompt.starts_with("Continue the unfinished reply") { says("Booked.") } else { says("Four it is.") });
    let second = open(after.path(), &harness);
    assert_eq!(second.engine.resume(&second.ws), 1);
    second.quiet().await;
    let said = second.said("c");
    assert_eq!(
        said.iter().map(|(role, text)| (role.as_str(), text.as_str())).collect::<Vec<_>>(),
        [("user", "Book the table"), ("assistant", "Booked."), ("user", "For four"), ("assistant", "Four it is.")]
    );
    let prompts = harness.prompts();
    assert!(prompts.len() == 2 && prompts[0].contains("Book the table"), "{prompts:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_that_comes_before_cut_off_turns_go_on_waits_for_its_chat() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let never = Arc::new(Semaphore::new(0));
    let first = start(folder.path(), &["c", "d"], move |_, _| {
        says("never").after(vec![("assistant.message_delta", json!({"messageId": "1", "deltaContent": "I was about to"}))]).when(&never)
    });
    first.send("c", "Book the table");
    first.until("it writes", |host| host.ws.active.get("c").is_some_and(|turn| !turn.state().live.stream.is_empty())).await;
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    // What a feature's start finds comes in while the features start: a message from a channel, or a routine that is due.
    let harness = Scripted::new(|_, prompt| if prompt.starts_with("Continue the unfinished reply") { says("Booked.") } else { says("Four it is.") });
    let second = open(after.path(), &harness);
    second.engine.hold_drains();
    assert!(second.send_with("c", "For four", json!({"delivery": "queue"})).queued);
    assert!(!second.send_with("d", "In the other chat", json!({"delivery": "queue"})).queued, "a chat that nothing holds is free");
    assert_eq!(second.engine.resume(&second.ws), 1);
    second.quiet().await;
    let said = second.said("c");
    assert_eq!(
        said.iter().map(|(role, text)| (role.as_str(), text.as_str())).collect::<Vec<_>>(),
        [("user", "Book the table"), ("assistant", "Booked."), ("user", "For four"), ("assistant", "Four it is.")]
    );
    assert!(second.ws.read().runs().iter().all(|run| !run.is_working()), "no run is left at work");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_at_the_end_of_a_long_chat_leaves_its_beginning_on_disk() {
    const LONG: usize = 100_000;
    const SHORTER: usize = 10_000;
    let folder = tempfile::tempdir().unwrap();
    {
        let host = start(folder.path(), &[], |_, _| says("ok"));
        let messages = (0..LONG)
            .map(|at| Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("message {at} {}", "and more ".repeat(30)), at as i64))
            .collect::<Vec<_>>();
        for (id, time, restarts) in [("goes-on", bk_base::now_ms(), false), ("anew", bk_base::now_ms(), true), ("rested", 1, false)] {
            let mut chat = Chat { id: id.into(), bot_id: "ada".into(), title: Some("Long".into()), time, established: Some(true), ..Chat::default() };
            // The first is the longest. The others show the same with less to write.
            chat.messages = messages[if id == "goes-on" { 0 } else { LONG - SHORTER }..].to_vec().into();
            let session = json!({"botkins": {"accountPerson": "owner", "through": chat.messages.len()}});
            chat.session_provider = Some("botkins".into());
            chat.extra.insert("sessions".into(), session);
            if restarts {
                chat.extra.insert("restartSession".into(), true.into());
            }
            host.ws.write().add_chat(chat);
        }
        host.ws.store().stop().await.unwrap();
    }
    let host = open(
        folder.path(),
        &Scripted::new(|_, _| says("There you are.").after(vec![("assistant.message_delta", json!({"messageId": "1", "deltaContent": "There "}))])),
    );
    host.engine.resume(&host.ws);
    let held = |id: &str| host.ws.read().chat(id).unwrap().messages.in_memory();
    // One that goes on with its session, one whose session is new and is told what was said, and one
    // that rested for long, whose conversation is summarized first.
    let mut asked = Vec::new();
    for (id, most) in [("goes-on", 150), ("anew", 600), ("rested", 800)] {
        assert!(held(id) < 20, "{id}: {} at the start", held(id));
        for text in ["What did I say last?", "Thank you"] {
            host.send(id, text).finished().await.unwrap();
        }
        assert_eq!(host.ws.read().chat(id).unwrap().messages.len(), if id == "goes-on" { LONG } else { SHORTER } + 4, "{id}");
        assert!(held(id) < most, "{} messages of {id} were read", held(id));
        asked.push(host.harness.prompts().split_off(asked.iter().map(Vec::len).sum()));
    }
    let (last, first) = ("message 99999", "message 90000 ");
    assert!(asked[0].len() == 2 && asked[0].iter().all(|prompt| !prompt.contains(last)), "its session knows it");
    assert!(
        asked[1].len() == 2 && asked[1][0].contains(last) && !asked[1][0].contains(first) && !asked[1][1].contains(last),
        "a new session is told the end of it, once"
    );
    assert!(asked[2].len() == 3 && asked[2][0].contains(last) && asked[2][1].contains("There you are."), "the summary is what the next session is told");

    // A stop, a copy, a reaction and a waiting message don't read it either.
    let busy = Arc::new(Semaphore::new(0));
    let waits = busy.clone();
    host.harness.plays(move |_, _| Play { text: "later".into(), gate: Some(waits.clone()), ..Play::default() });
    host.send("goes-on", "Take your time");
    let before = asked.iter().map(Vec::len).sum::<usize>();
    host.until("it works", |host| host.harness.prompts().len() == before + 1).await;
    host.send_with("goes-on", "And this", json!({"delivery": "queue"}));
    host.ws.engine().stop(&host.ws, "goes-on", Map::new()).await.unwrap();
    busy.add_permits(8);
    host.quiet().await;
    let time = host.ws.read().chat("goes-on").unwrap().messages.get(LONG + 1).unwrap().time;
    host.engine.react(&host.ws, "goes-on", &json!(LONG + 1), &json!(time), "👍", "owner", None).unwrap();
    let copy = host.engine.fork_chat(&host.ws, "goes-on", &json!(LONG + 1), None).await.unwrap();
    assert_eq!(host.ws.read().chat(&copy).unwrap().messages.len(), LONG + 2);
    assert!(held("goes-on") < 300, "{} messages are held", held("goes-on"));
}
