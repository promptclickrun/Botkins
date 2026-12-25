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
        // A command whose end nobody saw may have done what it was for: such a turn is the person's to send again.
        let open = |run: &&bk_state::Run| run.extra.get("openCalls").is_some();
        let (unknown, goes_on) = {
            let state = second.ws.read();
            let working: Vec<&bk_state::Run> = state.runs().iter().filter(|run| run.is_working()).collect();
            let unknown: Vec<String> = working.iter().copied().filter(open).map(|run| run.id.clone()).collect();
            let goes_on = working.len() - unknown.len();
            (unknown, goes_on)
        };
        assert_eq!(second.engine.resume(&second.ws), goes_on, "seed {seed}");
        check(&second.ws);
        second.quiet().await;
        assert_eq!(texts(&second), before, "seed {seed}: each message is still there once");
        let state = second.ws.read();
        for run in state.runs() {
            let over: &[&str] = if unknown.contains(&run.id) { &["Interrupted"] } else { &["Completed", "Stopped"] };
            assert!(over.contains(&run.status.as_str()), "seed {seed}: {} ({:?})", run.status, run.detail);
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
    second.engine.take_up(&second.ws);
    assert!(second.send_with("c", "For four", json!({"delivery": "queue"})).queued);
    // A workflow's step, a task and an answer from outside don't wait in the queue: they are told that the chat is busy, and
    // come again as they do for any chat that works.
    let engine = second.ws.engine();
    assert!(engine.send(&second.ws, "c", "A step", Map::new()).is_err());
    assert!(engine.tell(&second.ws, "c", "An answer", Map::new()).is_err());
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

/// A bot's tools as the workspace knows them: which of them change nothing.
struct Known;

impl bk_core::Policy for Known {
    fn only_reads(&self, tool: &str) -> bool {
        tool == "read"
    }
}

/// How a run that was cut off is found by the next start: what it had open, what it waited for and when it was last at work.
struct Left {
    open: Vec<(&'static str, &'static str)>,
    asks: Vec<&'static str>,
    began: Duration,
    seen: Duration,
}

/// Cuts a host off in the middle of a reply, leaves its run like this, and starts again. Gives the run and what the model was asked.
async fn after_a_cut(left: Left) -> (bk_state::Run, Vec<String>) {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let never = Arc::new(Semaphore::new(0));
    let first = start(folder.path(), &["c"], move |_, _| {
        says("never").after(vec![("assistant.message_delta", json!({"messageId": "1", "deltaContent": "I was about to"}))]).when(&never)
    });
    first.send("c", "Book the table");
    first.until("it writes", |host| host.ws.active.get("c").is_some_and(|turn| !turn.state().live.stream.is_empty())).await;
    let ago = |time: Duration| bk_base::now_ms() - i64::try_from(time.as_millis()).unwrap();
    let id = {
        let mut state = first.ws.write();
        let id = state.runs().iter().find(|run| run.is_working()).unwrap().id.clone();
        state.chat_mut("c").unwrap().messages.get_mut(0).unwrap().time = Some(ago(left.began));
        let run = state.run_mut(&id).unwrap();
        run.time = ago(left.began);
        for (at, (name, status)) in left.open.iter().enumerate() {
            let step = json!({"id": format!("call-{at}"), "name": name, "label": format!("{name} it"), "status": status, "started": ago(left.began), "lastActivity": ago(left.seen)});
            run.steps.push(serde_json::from_value(step).unwrap());
        }
        let recovery = run.extra.get_mut("recovery").and_then(bk_base::Value::as_object_mut).unwrap();
        recovery.insert("seenAt".into(), ago(left.seen).into());
        recovery.insert("asks".into(), left.asks.iter().map(|call| json!({"id": format!("ask-{call}"), "call": call})).collect());
        id
    };
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    let harness = Scripted::new(|_, _| says("Booked."));
    let second = common::open_with(after.path(), &harness, |ws, _| ws.put_policy(Arc::new(Known)));
    second.engine.take_up(&second.ws);
    second.engine.resume(&second.ws);
    second.quiet().await;
    // It can be sent again by hand, or anything else can: the chat is free.
    second.send("c", "And now?").finished().await.unwrap();
    let run = second.ws.read().run(&id).unwrap().clone();
    let asked = harness.prompts();
    (run, asked[..asked.len() - 1].to_vec())
}

const MINUTE: Duration = Duration::from_secs(60);

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_goes_on_for_two_hours_after_it_was_last_at_work() {
    // It began long ago and worked until a moment before: how long it took says nothing.
    for (began, seen, goes_on) in [(5, 5, true), (119, 119, true), (60 * 30, 1, true), (125, 125, false), (60 * 30, 125, false)] {
        let (run, asked) = after_a_cut(Left { open: vec![("shell", "Done")], asks: vec![], began: MINUTE * began, seen: MINUTE * seen }).await;
        if goes_on {
            assert_eq!((run.status.as_str(), asked.len()), ("Completed", 1), "began {began}, seen {seen} minutes ago: {:?}", run.detail);
        } else {
            assert_eq!(
                (run.status.as_str(), run.ending.as_deref(), asked.len()),
                ("Interrupted", Some("interrupted"), 0),
                "began {began}, seen {seen} minutes ago"
            );
            assert!(run.detail.as_deref().unwrap().contains("more than two hours"), "{:?}", run.detail);
            assert_eq!(run.steps.len(), 1, "what it did stays");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_whose_end_nobody_saw_is_not_gone_past_by_itself() {
    let after = |open: Vec<(&'static str, &'static str)>, asks: Vec<&'static str>, seen: u32| {
        after_a_cut(Left { open, asks, began: MINUTE * seen, seen: MINUTE * seen })
    };
    // One that can change something, and one that nobody knows: it stops there and names the call.
    for name in ["shell", "bank__transfer"] {
        let (run, asked) = after(vec![("read", "Done"), (name, "Running")], vec![], 1).await;
        assert_eq!((run.status.as_str(), asked.len()), ("Interrupted", 0), "{name}");
        assert!(run.detail.as_deref().unwrap().contains(&format!("“{name} it”")), "{:?}", run.detail);
        assert!(run.extra.get("openCalls").is_none() && run.extra.get("recovery").is_none());
    }
    // One that only reads is done again, and one that has its result was seen.
    for open in [vec![("read", "Running")], vec![("shell", "Done")], vec![("shell", "Failed")]] {
        let (run, asked) = after(open.clone(), vec![], 1).await;
        assert_eq!((run.status.as_str(), asked.len()), ("Completed", 1), "{open:?}: {:?}", run.detail);
        assert!(run.extra.get("openCalls").is_none());
    }
    // One that waits for the person's word hasn't run, however long that takes. Another beside it may have.
    let (run, asked) = after(vec![("shell", "Running")], vec!["call-0"], 60 * 9).await;
    assert_eq!((run.status.as_str(), asked.len()), ("Completed", 1), "{:?}", run.detail);
    let (run, asked) = after(vec![("ask_person", "Running")], vec![""], 60 * 9).await;
    assert_eq!((run.status.as_str(), asked.len()), ("Completed", 1), "{:?}", run.detail);
    let (run, asked) = after(vec![("shell", "Running"), ("edit", "Running")], vec!["call-0"], 1).await;
    assert_eq!((run.status.as_str(), asked.len()), ("Interrupted", 0));
    assert!(run.detail.as_deref().unwrap().contains("“edit it”"), "{:?}", run.detail);
}

/// Cuts a host off in a reply that did this, and starts again. Gives the run and what the model was asked.
async fn after_doing(events: Vec<(&'static str, bk_base::Value)>) -> (bk_state::Run, Vec<String>) {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let never = Arc::new(Semaphore::new(0));
    let done = ("assistant.message_delta", json!({"messageId": "1", "deltaContent": "I sent it off"}));
    let first = start(folder.path(), &["c"], move |_, _| says("never").after(events.iter().cloned().chain([done.clone()]).collect()).when(&never));
    let id = first.send("c", "Send the parcel").run.unwrap();
    first.until("it writes", |host| host.ws.active.get("c").is_some_and(|turn| !turn.state().live.stream.is_empty())).await;
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    let harness = Scripted::new(|_, _| says("Sent."));
    let second = open(after.path(), &harness);
    second.engine.resume(&second.ws);
    second.quiet().await;
    let run = second.ws.read().run(&id).unwrap().clone();
    (run, harness.prompts())
}

/// A command that goes on in the background has given a receipt, which is no result. Until its end is known it may have done
/// what it was for, or may still do it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_in_the_background_has_no_result_until_its_end_is_known() {
    let started = |id: &str| ("tool.execution_start", json!({"toolCallId": id, "toolName": "shell", "arguments": {"command": format!("send {id}")}}));
    let left = |id: &str| {
        let receipt = json!({"toolCallId": id, "success": true, "result": {"content": "The command is still running."}});
        [("job.left_running", json!({"toolCallId": id})), ("tool.backgrounded", json!({"toolCallId": id})), ("tool.execution_complete", receipt)]
    };
    let ended = |id: &str| ("job.ended", json!({"toolCallId": id, "result": {"content": format!("{id} is on its way")}}));
    let waits = || ("session.background_wait", json!({"count": 1}));
    let begun = |id: &str| [vec![started(id)], left(id).to_vec()].concat();

    // It is left running, and the reply goes on or waits for it. Another's end says nothing about this one.
    let one_of_two = [begun("two"), begun("one"), vec![ended("two")]].concat();
    for events in [begun("one"), [begun("one"), vec![waits()]].concat(), [begun("one"), vec![started("two")]].concat(), one_of_two] {
        let (run, asked) = after_doing(events).await;
        assert_eq!((run.status.as_str(), run.ending.as_deref(), asked.len()), ("Interrupted", Some("interrupted"), 0));
        assert!(run.detail.as_deref().unwrap().contains("send one"), "{:?}", run.detail);
        assert!(run.extra.get("openCalls").is_none() && run.extra.get("recovery").is_none());
    }
    // So does a record that an earlier version left, which says only that the reply waited.
    let old = [vec![started("one")], left("one")[1..].to_vec(), vec![waits()]].concat();
    let (run, asked) = after_doing(old).await;
    assert_eq!((run.status.as_str(), asked.len()), ("Interrupted", 0));
    assert!(run.detail.as_deref().unwrap().contains("send one"), "{:?}", run.detail);

    // Its end is known: the reply goes on once, and is told how it ended.
    for wait in [vec![], vec![waits()]] {
        let (run, asked) = after_doing([begun("one"), wait, vec![ended("one")]].concat()).await;
        assert_eq!((run.status.as_str(), asked.len()), ("Completed", 1), "{:?}", run.detail);
        assert!(asked[0].contains("one is on its way"), "{}", asked[0]);
        assert!(run.extra.get("openCalls").is_none() && run.extra.get("recovery").is_none());
    }
}

/// A server that is left on belongs to a reply that is over. Nothing of it is kept, and the next reply goes on as any does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_that_outlives_its_reply_holds_nothing_back() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| {
        says("The server is on.").after(vec![
            ("tool.execution_start", json!({"toolCallId": "on", "toolName": "shell", "arguments": {"command": "serve", "background": true}})),
            ("job.left_running", json!({"toolCallId": "on"})),
            ("tool.execution_complete", json!({"toolCallId": "on", "success": true})),
        ])
    });
    let sent = host.send("c", "Turn it on");
    host.quiet().await;
    let run = host.run(&sent);
    assert_eq!(run.status, "Completed");
    assert!(run.extra.get("openCalls").is_none(), "{:?}", run.extra);
}

/// An earlier version could leave a run at work whose chat had gone on without it. The next start ends that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_that_was_left_at_work_is_settled_at_the_next_start() {
    let (folder, after) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let first = start(folder.path(), &["c"], |_, prompt| says(if prompt.contains("table") { "Booked." } else { "Four it is." }));
    first.send("c", "Book the table").finished().await.unwrap();
    first.send("c", "For four").finished().await.unwrap();
    first.quiet().await;
    let left = {
        let mut state = first.ws.write();
        let id = state.runs().iter().find(|run| run.title.as_deref() == Some("Book the table")).unwrap().id.clone();
        let run = state.run_mut(&id).unwrap();
        run.status = "Working".into();
        run.finished = None;
        id
    };
    first.ws.store().flush().await.unwrap();
    cut_off(&first, after.path());

    let second = open(after.path(), &Scripted::new(|_, _| says("done after all")));
    assert!(second.ws.read().run(&left).unwrap().is_working());
    second.engine.resume(&second.ws);
    second.quiet().await;
    let state = second.ws.read();
    assert!(state.runs().iter().all(|run| !run.is_working()), "{:?}", state.runs().iter().map(|run| (&run.title, &run.status)).collect::<Vec<_>>());
    drop(state);
    second.send("c", "And a chair").finished().await.unwrap();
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
    // that rested for long, whose conversation is summarized first and goes on in its session.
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
    assert!(asked[2].len() == 3 && asked[2][0].contains(last) && !asked[2][1].contains(last), "its session takes the summary");
    assert_eq!(host.ws.read().chat("rested").unwrap().extra["compacted"]["text"], "There you are.");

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

/// What a lost engine leaves: the run, and what the model was asked.
async fn after_the_engine_is_lost(chat: &str, events: Vec<(&'static str, bk_base::Value)>, known: bool) -> (bk_state::Run, Vec<String>) {
    let folder = tempfile::tempdir().unwrap();
    let harness = Scripted::new(move |_, prompt| {
        if prompt.contains("Continue the unfinished reply") {
            says("Sent.")
        } else {
            Play { error: Some(bk_proto::RpcError::coded("BOTKINS_PROVIDER_EXIT", "Botkins stopped.")), ..Play::default() }.after(events.clone())
        }
    });
    let host = common::open_with(folder.path(), &harness, |ws, _| {
        if known {
            ws.put_policy(Arc::new(Known));
        }
    });
    let host = common::furnish(host, &["c"]);
    host.ws.write().add_chat(bk_state::Chat {
        id: "g".into(),
        bot_id: "ada".into(),
        bot_ids: Some(vec!["ada".into(), "bo".into()]),
        time: 1,
        ..bk_state::Chat::default()
    });
    let sent = host.send(chat, "Send the parcel");
    host.quiet().await;
    (host.run(&sent), host.harness.prompts())
}

/// The engine can go away while a command runs. Nobody saw how that ended, so the reply doesn't go on by itself: it would have
/// it done a second time. The same as when Botkins itself was closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_that_an_engine_took_with_it_is_not_made_again_by_itself() {
    let started = |id: &str, name: &str| ("tool.execution_start", json!({"toolCallId": id, "toolName": name, "arguments": {"command": format!("send {id}")}}));
    let ended = |id: &str| ("tool.execution_complete", json!({"toolCallId": id, "success": true, "result": {"content": "sent"}}));
    let background = |id: &str| [("job.left_running", json!({"toolCallId": id})), ("tool.backgrounded", json!({"toolCallId": id})), ended(id)].to_vec();

    // It was under way: on its own, beside one that ended, and in the background with only a receipt.
    let in_background = [vec![started("one", "shell")], background("one")].concat();
    for events in [vec![started("one", "shell")], vec![started("two", "shell"), started("one", "shell"), ended("two")], in_background.clone()] {
        let (run, asked) = after_the_engine_is_lost("c", events, false).await;
        assert_eq!((run.status.as_str(), run.ending.as_deref(), asked.len()), ("Needs you", Some("failed"), 1), "{:?}", run.detail);
        let detail = run.detail.as_deref().unwrap();
        assert!(detail.contains("“send one”") && detail.contains("It may have been done. Check that first"), "{detail}");
        assert!(run.extra.get("openCalls").is_none() && run.extra.get("recovery").is_none());
    }
    // In a group it is the same, and the detail says whose it was.
    let (run, asked) = after_the_engine_is_lost("g", vec![started("one", "shell")], false).await;
    assert!(run.detail.as_deref().unwrap().starts_with("Ada: ") && run.detail.as_deref().unwrap().contains("“send one”"), "{:?}", run.detail);
    assert_eq!(asked.iter().filter(|prompt| prompt.contains("Continue the unfinished reply")).count(), 0);

    // Its end is known, or it only reads: the reply goes on, once.
    let known_end = [in_background, vec![("job.ended", json!({"toolCallId": "one", "result": {"content": "on its way"}}))]].concat();
    for events in [vec![started("one", "shell"), ended("one")], vec![started("one", "read")], known_end, vec![]] {
        let (run, asked) = after_the_engine_is_lost("c", events, true).await;
        assert_eq!((run.status.as_str(), asked.len()), ("Completed", 2), "{:?}", run.detail);
    }
}

/// A call that waits for the person's word hasn't run. Its question goes away with the engine, and the reply goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_that_was_never_allowed_does_not_hold_the_reply_back() {
    let folder = tempfile::tempdir().unwrap();
    let lost = Arc::new(Semaphore::new(0));
    let gate = lost.clone();
    let host = start(folder.path(), &["c"], move |_, prompt| {
        if prompt.contains("Continue the unfinished reply") {
            return says("Sent.");
        }
        let play = Play { error: Some(bk_proto::RpcError::coded("BOTKINS_PROVIDER_EXIT", "Botkins stopped.")), ..Play::default() };
        play.after(vec![("tool.execution_start", json!({"toolCallId": "one", "toolName": "shell", "arguments": {"command": "send one"}}))]).when(&gate)
    });
    let sent = host.send("c", "Send the parcel");
    host.until("the call", |host| !host.run(&sent).steps.is_empty()).await;
    // The engine asks for it, and goes away before the person says anything.
    let cancel = tokio_util::sync::CancellationToken::new();
    let session = host.harness.called(bk_proto::session::call::OPEN)[0].at("spec").text("sessionId").unwrap().to_owned();
    let request = json!({"sessionId": session, "request": {"kind": "shell", "toolCallId": "one", "title": "Run this command?", "command": "send one"}});
    let asking = {
        let (engine, ws, cancel) = (host.engine.clone(), host.ws.clone(), cancel.clone());
        tokio::spawn(async move { engine.asked(&ws, bk_proto::session::ask::PERMISSION, request, cancel).await })
    };
    host.until("the question", |host| host.run(&sent).extra.get("recovery").is_some_and(|recovery| !recovery.list("asks").is_empty())).await;
    cancel.cancel();
    let _ = asking.await;
    lost.add_permits(1);
    host.quiet().await;
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), host.harness.prompts().len()), ("Completed", 2), "{:?}", run.detail);
}

/// A call acts only once its start is known after a crash, also when it asks before its start was heard.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_is_on_disk_before_it_acts() {
    use bk_proto::session::{ask, call, tell};
    let folder = tempfile::tempdir().unwrap();
    let done = Arc::new(Semaphore::new(0));
    let gate = done.clone();
    let host = start(folder.path(), &["c"], move |_, _| says("Sent.").when(&gate));
    let sent = host.send("c", "Send the parcel");
    host.until("the request", |host| !host.harness.prompts().is_empty()).await;
    let (session, turn) = (host.harness.called(call::OPEN)[0].at("spec").text("sessionId").unwrap().to_owned(), host.run(&sent).id);
    let acts = |id: &str, name: &str| {
        let (engine, ws) = (host.engine.clone(), host.ws.clone());
        let asked = json!({"sessionId": session, "turn": turn, "callId": id, "name": name});
        tokio::spawn(async move { engine.asked(&ws, ask::STARTED, asked, Default::default()).await })
    };
    let mut asking = acts("one", "shell");
    assert!(tokio::time::timeout(Duration::from_millis(200), &mut asking).await.is_err(), "it acted before its start was heard");
    let start = json!({"toolCallId": "one", "toolName": "shell", "arguments": {"command": "send one"}});
    host.engine.heard(&host.ws, tell::EVENT, json!({"sessionId": session, "turn": turn, "type": "tool.execution_start", "data": start})).await;
    asking.await.unwrap().expect("it may act");
    // What a host finds that starts after this one was killed right now.
    let killed = tempfile::tempdir().unwrap();
    cut_off(&host, killed.path());
    let after = open(killed.path(), &Scripted::new(|_, _| says("nothing")));
    assert_eq!(after.run(&sent).steps.len(), 1, "{:?}", after.run(&sent));
    drop(after);
    done.add_permits(1);
    host.quiet().await;
    // With the turn over nobody would write down what it does.
    assert!(acts("two", "shell").await.unwrap().is_err());
}
