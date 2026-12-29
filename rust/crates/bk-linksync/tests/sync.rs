//! A device in step with its workspace: what it is sent, when, and how often.

mod common;

use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use bk_base::{Json, Value, json};
use bk_core::Marks;
use bk_linksync::{side::Principal, sync::Via};
use bk_state::{Message, Run};
use common::{
    Link, Phone, Wire, build, fresh,
    host::{says, start},
    link,
};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

fn delta(message: &str, text: &str) -> (&'static str, Value) {
    ("assistant.message_delta", json!({"messageId": message, "deltaContent": text}))
}

/// What the phone holds is what the host has.
fn same(phone: &Phone, link: &Link, watching: &[&str]) {
    let whole = fresh(&link.host, &link.desk, watching);
    for (name, part) in &whole.held {
        if name == "quietLive" || name == "live" || name.starts_with("context:") {
            continue;
        }
        let mut value: Value = serde_json::from_str(&part.json).unwrap();
        if name == "chats" {
            for row in value.as_array_mut().unwrap() {
                row.as_object_mut().unwrap().shift_remove("context");
            }
        }
        if name.starts_with("chat:") || name.starts_with("run:") {
            value = bk_linkextras::light_part(&value);
        }
        assert_eq!(phone.parts.get(name), Some(&value), "{name}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_gets_everything_once_and_then_what_changed() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a", "b"], |_, _| says("Fine.").after(vec![delta("1", "Fine.")])));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    assert!(phone.sync(0).await);
    same(&phone, &link, &["a"]);
    assert!(!phone.sync(0).await, "it has everything");

    link.host.ws.write().chat_mut("b").unwrap().title = Some("Another".into());
    let before = phone.versions.clone();
    let request = phone.request(0);
    let answer: Value = serde_json::from_str(&phone.link.sync(phone.asking(CancellationToken::new()), &request).await.unwrap()).unwrap();
    let rows = answer.at("parts").at("chats");
    assert_eq!(
        (answer.at("parts").as_object().unwrap().len(), rows.text("patch"), rows.list("set").len()),
        (1, Some("chats"), 1),
        "the one row alone: {answer}"
    );
    assert!(phone.take(&answer.to_string()));
    assert_ne!(phone.versions.at("chats"), before.at("chats"));
    same(&phone, &link, &["a"]);

    for message in ["Hello", "And now?", "Good"] {
        link.host.send("a", message).finished().await.unwrap();
        phone.sync(0).await;
    }
    while phone.sync(0).await {}
    same(&phone, &link, &["a"]);
    assert_eq!(phone.said("a"), ["Hello", "Fine.", "And now?", "Fine.", "Good", "Fine."]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wait_ends_when_something_happens_and_nothing_is_made_while_nobody_waits() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.sync(0).await;
    let rename = |to: &str| link.host.ws.write().chat_mut("a").unwrap().title = Some(to.into());

    let begun = Instant::now();
    let (answered, ()) = tokio::join!(phone.sync(20_000), async {
        tokio::time::sleep(Duration::from_millis(150)).await;
        rename("One");
    });
    assert!(answered && begun.elapsed() < Duration::from_secs(3), "{:?}", begun.elapsed());

    // Nobody looks: a thousand changes cost no build. The first who looks has them all.
    let builds = link.sync.builds();
    for at in 0..1000 {
        rename(&format!("{at}"));
        if at % 100 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(link.sync.builds(), builds);
    assert!(phone.sync(0).await);
    assert_eq!(phone.parts["chats"][0].text("title"), Some("999"));
    assert_eq!(link.sync.builds(), builds + 1);

    // With nothing new a wait ends when it said it would.
    let begun = Instant::now();
    assert!(!phone.sync(300).await);
    assert!(begun.elapsed() >= Duration::from_millis(290) && begun.elapsed() < Duration::from_secs(3));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_comes_in_pieces_at_the_pace_of_its_way() {
    let folder = tempfile::tempdir().unwrap();
    let words: Vec<String> = (0..400).map(|at| format!("word{at} ")).collect();
    let whole = words.concat();
    let (sent, gate) = (words.clone(), Arc::new(Semaphore::new(0)));
    let held = gate.clone();
    let link = link(start(folder.path(), &["a"], move |_, _| says("never").when(&held)));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.sync(0).await;
    link.host.send("a", "Write");
    link.host.until("it works", |host| host.ws.active.has("a")).await;
    link.host.until("it is asked", |host| !host.harness.prompts().is_empty()).await;

    let wire = Arc::new(Wire::default());
    let (asking, request) = (phone.asking(CancellationToken::new()), phone.request(0));
    let (sync, way) = (link.sync.clone(), wire.clone());
    let following = tokio::spawn(async move { sync.follow(asking, &request, &*way).await.unwrap() });
    let begun = Instant::now();
    let turn = link.host.ws.active.get("a").unwrap();
    for word in &sent {
        let event = json!({"sessionId": "a", "turn": turn.run_id, "type": "assistant.message_delta", "data": {"messageId": "1", "deltaContent": word}});
        link.host.engine.heard(&link.host.ws, bk_proto::session::tell::EVENT, event).await;
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(600)).await;
    let took = begun.elapsed().as_millis() as i64;
    let pieces: Vec<(i64, String, bool)> = std::mem::take(&mut *wire.sent.lock());
    let with_words: Vec<i64> = pieces.iter().filter(|(_, text, _)| text.contains("\"text:a\"")).map(|(at, ..)| *at).collect();
    for (_, text, _) in &pieces {
        phone.take(text);
    }
    assert_eq!(phone.reply("a"), whole);
    // At most one each 125 ms, and not much less often.
    assert!(with_words.len() as i64 <= took / 125 + 2, "{} pieces in {took} ms", with_words.len());
    assert!(with_words.len() as i64 >= took / 400, "{} pieces in {took} ms", with_words.len());
    assert!(with_words.windows(2).all(|two| two[1] - two[0] >= 115), "{with_words:?}");

    // Whoever leaves ends it.
    assert_eq!(link.sync.watched_chats().get("a"), Some(&i64::MAX), "for as long as it follows");
    link.sync.end_session("session-phone");
    assert!(link.sync.watched_chats().is_empty());
    let end: Value = serde_json::from_str(&tokio::time::timeout(Duration::from_secs(3), following).await.unwrap().unwrap()).unwrap();
    assert_eq!(end, json!({"epoch": "e", "v": null, "parts": {}}));
    gate.add_permits(1);
}

/// A turn that is at work in chat `a`, and what a follow of it with this request is sent while its thoughts and its reply grow
/// by `rounds` words each, one after the other was told.
async fn told_while_it_grows(principal: Principal, change: impl Fn(&mut Value), rounds: usize) -> (Vec<Value>, Phone) {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let link = link(start(folder.path(), &["a"], move |_, _| says("never").when(&held)));
    link.desk.people.lock().insert("window".into(), principal);
    let phone = Phone::new(&link, "window", &["a"]);
    link.host.send("a", "Write");
    link.host.until("it is asked", |host| !host.harness.prompts().is_empty()).await;

    let wire = Arc::new(Wire::default());
    let (asking, mut request) = (phone.asking(CancellationToken::new()), phone.request(0));
    change(&mut request);
    let (sync, way) = (link.sync.clone(), wire.clone());
    let following = tokio::spawn(async move { sync.follow(asking, &request, &*way).await.unwrap() });
    link.host.until("the first answer", |_| wire.count() > 0).await;
    let turn = link.host.ws.active.get("a").unwrap();
    for round in 0..rounds {
        let deltas = [
            ("assistant.reasoning_delta", json!({"reasoningId": "t", "deltaContent": format!("Thought {round}. ")})),
            ("assistant.message_delta", json!({"messageId": "1", "deltaContent": format!("word{round} ")})),
        ];
        for (kind, data) in deltas {
            let before = wire.count();
            let event = json!({"sessionId": "a", "turn": turn.run_id, "type": kind, "data": data});
            link.host.engine.heard(&link.host.ws, bk_proto::session::tell::EVENT, event).await;
            link.host.until("the next answer", |_| wire.count() > before).await;
        }
    }
    let sent = wire.sent.lock().iter().filter(|(.., news)| *news).map(|(_, text, _)| serde_json::from_str(text).unwrap()).collect();
    link.sync.end_session("session-window");
    following.await.unwrap();
    gate.add_permits(1);
    (sent, phone)
}

/// A paired computer's window asks for no appends, and reads the live text as text. After the first answer of a follow it was
/// sent whether there is any instead, and the window broke on `true`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_that_asked_for_no_appends_is_sent_whole_texts_until_it_ends() {
    let plain = |request: &mut Value| {
        for key in ["appends", "text"] {
            request.as_object_mut().unwrap().shift_remove(key);
        }
    };
    // As the parts are, and cut to what the person's devices see.
    for principal in [Principal::owner(true), Principal::owner(false)] {
        let (sent, _) = told_while_it_grows(principal, plain, 4).await;
        let lives: Vec<&Value> = sent.iter().map(|answer| answer.at("parts").at("live")).filter(|live| !live.is_null()).collect();
        assert!(lives.len() >= 8, "{} answers with live text", lives.len());
        for (kind, one) in [("streams", "word"), ("thinking", "Thought")] {
            let texts: Vec<&str> = lives
                .iter()
                .filter_map(|live| live.at(kind).get("a"))
                .map(|text| text.as_str().unwrap_or_else(|| panic!("live.{kind} is not text: {text}")))
                .collect();
            let whole = texts.last().expect("some text");
            assert_eq!(whole.matches(one).count(), 4, "{kind}: {whole}");
            assert!(texts.iter().all(|text| whole.starts_with(text)) && texts.len() >= 4, "{kind}: {texts:?}");
        }
        let names: Vec<&String> = sent.iter().flat_map(|answer| answer.at("parts").as_object().unwrap().keys()).collect();
        assert!(!names.iter().any(|name| name.starts_with("text:")), "a part it does not read: {names:?}");
    }
}

/// Beside it, a phone that asked for them still gets indicators, and of the text what was added.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_follow_that_asked_for_appends_is_sent_what_was_added() {
    for principal in [Principal::owner(true), Principal::owner(false)] {
        let (sent, mut phone) = told_while_it_grows(principal, |request| request["text"] = json!("live"), 4).await;
        let mut added = Vec::new();
        for answer in &sent {
            let live = answer.at("parts").at("live");
            for kind in ["streams", "thinking"] {
                assert!(live.at(kind).get("a").is_none_or(Value::is_boolean), "live.{kind}: {}", live.at(kind));
            }
            added.extend(answer.at("parts").at("text:a").at("stream").text("add").filter(|add| !add.is_empty()).map(str::to_owned));
            phone.take(&answer.to_string());
        }
        assert_eq!(added, ["word0 ", "word1 ", "word2 ", "word3 "]);
        assert_eq!(phone.texts["a"].1, "word0 word1 word2 word3 ");
        assert_eq!(phone.texts["a"].2.matches("Thought").count(), 4);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_that_does_not_keep_up_gets_the_latest_when_it_does() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.sync(0).await;
    let wire = Arc::new(Wire::default());
    let (asking, request) = (phone.asking(CancellationToken::new()), phone.request(0));
    let (sync, way) = (link.sync.clone(), wire.clone());
    tokio::spawn(async move { sync.follow(asking, &request, &*way).await.unwrap() });
    tokio::time::sleep(Duration::from_millis(100)).await;
    wire.stopped.store(true, Ordering::SeqCst);
    for at in 0..50 {
        link.host.ws.write().chat_mut("a").unwrap().title = Some(format!("{at}"));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(wire.count(), 0);
    wire.go_on();
    link.host.until("it is told", |_| wire.count() > 0).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(wire.count(), 1);
    phone.take(&wire.sent.lock()[0].1);
    assert_eq!(phone.parts["chats"][0].text("title"), Some("49"));
}

/// Waits until these calls have ended, however slow the computer is.
async fn ended<T>(calls: &[&tokio::task::JoinHandle<T>]) {
    let begun = std::time::Instant::now();
    while !calls.iter().all(|call| call.is_finished()) {
        assert!(begun.elapsed() < Duration::from_secs(20), "a call that had to end is still waiting");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}

/// On one thread, so that the calls come in the order they are made here: which one is the oldest depends on it.
#[tokio::test]
async fn a_later_call_stands_above_an_earlier_one() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.sync(0).await;
    let waits = |phone: &Phone| {
        let (sync, asking, request) = (link.sync.clone(), phone.asking(CancellationToken::new()), phone.request(20_000));
        tokio::spawn(async move { sync.sync(asking, &request).await.unwrap() })
    };
    // Two can wait at once. A third ends the oldest.
    let (first, second) = (waits(&phone), waits(&phone));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!first.is_finished() && !second.is_finished());
    let third = waits(&phone);
    ended(&[&first]).await;
    assert!(first.is_finished() && !second.is_finished() && !third.is_finished());

    // A follow ends every wait, and a call that was late to come changes nothing.
    let wire = Arc::new(Wire::default());
    let late = phone.asking(CancellationToken::new());
    let (sync, asking, request, way) = (link.sync.clone(), phone.asking(CancellationToken::new()), phone.request(0), wire.clone());
    let follow = tokio::spawn(async move { sync.follow(asking, &request, &*way).await.unwrap() });
    ended(&[&second, &third]).await;
    assert!(second.is_finished() && third.is_finished() && !follow.is_finished());
    let answer: Value = serde_json::from_str(&link.sync.sync(late, &phone.request(20_000)).await.unwrap()).unwrap();
    assert_eq!(answer, json!({"epoch": "e", "v": null, "parts": {}}));
    assert!(!follow.is_finished());
    assert_eq!(link.sync.unfollow(&phone.asking(CancellationToken::new())), "null");
    tokio::time::timeout(Duration::from_secs(2), follow).await.unwrap().unwrap();

    // Who goes away leaves nothing behind.
    let gone = CancellationToken::new();
    let (sync, asking, request) = (link.sync.clone(), phone.asking(gone.clone()), phone.request(20_000));
    let wait = tokio::spawn(async move { sync.sync(asking, &request).await.unwrap() });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(link.sync.waiting(), 1);
    gone.cancel();
    wait.await.unwrap();
    assert_eq!(link.sync.waiting(), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_whose_person_left_gets_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    link.desk.people.lock().insert("theirs".into(), Principal { value: json!({"kind": "member", "memberId": "m1", "name": "Mo", "groupId": "g"}) });
    let mut phone = Phone::new(&link, "theirs", &["a"]);
    phone.sync(0).await;
    assert!(phone.parts.get("chat:a").is_none_or(Value::is_null), "{:?}", phone.parts.get("chat:a"));
    link.desk.people.lock().remove("theirs");
    link.host.ws.write().chat_mut("a").unwrap().title = Some("Secret".into());
    assert!(!phone.sync(200).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn through_the_relay_answers_are_further_apart() {
    let folder = tempfile::tempdir().unwrap();
    let link = link(start(folder.path(), &["a"], |_, _| says("Fine.")));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.via = Via::Relay;
    phone.sync(0).await;
    let done = CancellationToken::new();
    let (ws, over) = (link.host.ws.clone(), done.clone());
    let changes = tokio::spawn(async move {
        for at in 0.. {
            if over.is_cancelled() {
                return;
            }
            ws.write().chat_mut("a").unwrap().title = Some(format!("{at}"));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    });
    let begun = Instant::now();
    for _ in 0..6 {
        assert!(phone.sync(20_000).await);
    }
    let took = begun.elapsed();
    assert!(took >= Duration::from_millis(6 * 240) && took < Duration::from_secs(6), "{took:?}");
    done.cancel();
    changes.await.unwrap();
}

/// A reply that grows in one chat costs nothing for the others, however many there are and however
/// much was said in them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_growing_reply_looks_at_nothing_else() {
    let folder = tempfile::tempdir().unwrap();
    let (gate, chats) = (Arc::new(Semaphore::new(0)), (0..300).map(|at| format!("c{at}")).collect::<Vec<_>>());
    let held = gate.clone();
    let names: Vec<&str> = chats.iter().map(String::as_str).collect();
    let host = start(folder.path(), &names, move |_, _| says("never").when(&held));
    {
        let mut state = host.ws.write();
        for at in 0..10_000 {
            let run = json!({"id": format!("run{at}"), "chatId": format!("c{}", at % 300), "status": "Completed", "time": at, "title": "Old", "steps": []});
            state.add_run(<Run as bk_state::Doc>::from_map(run.as_object().cloned().unwrap()));
        }
        let long = state.chat_mut("c1").unwrap();
        for at in 0..100_000 {
            long.messages.push(Message::new(if at % 2 == 0 { "user" } else { "assistant" }, format!("Message {at}"), at));
        }
    }
    host.ws.store().flush().await.unwrap();
    let link = link(host);
    let host = &link.host;
    let mut following = host.ws.notices.follow();
    let mut parts = fresh(host, &link.desk, &["c0"]);
    host.send("c0", "Write");
    host.until("it is asked", |host| !host.harness.prompts().is_empty()).await;
    let turn = host.ws.active.get("c0").unwrap();
    build(&mut parts, host, &link.desk, host.ws.notices.take_all(&mut following), &["c0"]);
    let loaded = host.ws.read().chat("c1").unwrap().messages.loaded().count();
    let version = parts.held["chats"].version;
    let mut spent = Duration::ZERO;
    for at in 0..300 {
        let event = json!({"sessionId": "c0", "turn": turn.run_id, "type": "assistant.message_delta", "data": {"messageId": "1", "deltaContent": format!("word{at} ")}});
        host.engine.heard(&host.ws, bk_proto::session::tell::EVENT, event).await;
        let marks: Marks = host.ws.notices.take_all(&mut following);
        let begun = Instant::now();
        build(&mut parts, host, &link.desk, marks, &["c0"]);
        spent += begun.elapsed();
    }
    assert!(parts.texts["c0"].stream.ends_with("word299 "));
    assert_eq!(parts.held["chats"].version, version, "the rows of the chats were not touched");
    assert_eq!(host.ws.read().chat("c1").unwrap().messages.loaded().count(), loaded);
    println!("{:?} for one piece", spent / 300);
    assert!(spent / 300 < Duration::from_millis(3), "{:?} for one piece", spent / 300);
    gate.add_permits(1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reconnected_phone_sees_the_same_opaque_parts_on_the_stream_and_the_saved_answer() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let link = link(start(folder.path(), &["a"], move |_, _| says("Second.").when(&held)));
    let mut phone = Phone::new(&link, "phone", &["a"]);
    phone.sync(0).await;
    let sent = link.host.send("a", "Write");
    link.host.until("it is asked", |host| !host.harness.prompts().is_empty()).await;
    let turn = link.host.ws.active.get("a").unwrap();
    let event = |(kind, data): (&str, Value)| {
        let event = json!({"sessionId": "a", "turn": turn.run_id, "type": kind, "data": data});
        link.host.engine.heard(&link.host.ws, bk_proto::session::tell::EVENT, event)
    };
    async fn next(phone: &mut Phone) -> Value {
        let request = phone.request(0);
        let answer = phone.link.sync(phone.asking(CancellationToken::new()), &request).await.unwrap();
        phone.take(&answer);
        let answer: Value = serde_json::from_str(&answer).unwrap();
        answer["parts"]["text:a"].clone()
    }
    event(delta("untold-provider-id-1", "First")).await;
    let first = next(&mut phone).await;
    assert!(first.filled("segmentId").is_some(), "{first}");
    assert!(first.filled("answerId").is_some());
    assert!(!first.to_string().contains("untold-provider"));
    event(delta("untold-provider-id-1", ".")).await;
    let suffix = next(&mut phone).await;
    assert_eq!(suffix["stream"], json!({"from":5,"add":"."}));
    assert!(!suffix.has("segmentId"), "no repeated metadata on small suffixes");
    let mut unknown = Phone::new(&link, "unpaired", &["a"]);
    assert!(next(&mut unknown).await.is_null());
    link.desk.people.lock().insert("second-phone".into(), Principal::owner(false));
    let mut second_phone = Phone::new(&link, "second-phone", &["a"]);
    let reconnected = next(&mut second_phone).await;
    assert_eq!(reconnected["segmentId"], first["segmentId"]);
    assert_eq!(reconnected["stream"]["add"], "First.");
    event(("session.background_wait", json!({"count":1}))).await;
    event(delta("untold-provider-id-2", "Second.")).await;
    let second = next(&mut phone).await;
    assert_ne!(second["segmentId"], first["segmentId"]);
    assert_eq!(second["answerId"], first["answerId"]);
    event(("assistant.message_phase", json!({"messageId":"untold-provider-id-1","phase":"commentary"}))).await;
    assert_eq!(turn.state().live.stream, "Second.");
    gate.add_permits(1);
    sent.finished().await.unwrap();
    link.host.quiet().await;
    for phone in [&mut phone, &mut second_phone] {
        phone.sync(0).await;
        let rows = phone.parts["chat:a"].list("messages").iter().filter(|m| m.text("role") == Some("assistant") && !m.truthy("interim")).collect::<Vec<_>>();
        assert_eq!(rows.len(), 2);
        for (message, part) in rows.iter().zip([&first, &second]) {
            assert_eq!(message["answerId"], part["answerId"]);
            assert_eq!(message["segmentId"], part["segmentId"]);
        }
        assert_eq!(rows[0]["text"], "First.");
        assert_eq!(rows[1]["text"], "Second.");
        assert_eq!(phone.reply("a"), "");
    }
}
