//! Exercise real SQLite pages, not a vector that was already resident.
mod common;
use bk_base::{Json, json};
use bk_proto::shell::Seen;
use bk_state::{Bot, Message, Store};
use bk_window::Bare;
use common::Event;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
fn thread_ns() -> u64 {
    let mut now = std::mem::MaybeUninit::uninit();
    // SAFETY: clock_gettime fills exactly one timespec on success. This is the
    // current test thread's CPU time, unaffected by the gaps between window pushes.
    let now = unsafe {
        assert_eq!(libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, now.as_mut_ptr()), 0);
        now.assume_init()
    };
    now.tv_sec as u64 * 1_000_000_000 + now.tv_nsec as u64
}

#[cfg(unix)]
async fn samples(world: &common::World, mut count: usize, size: &str) {
    // Same pushes in both fixtures. Time includes state mutation, making and serializing
    // the patch, delivery to Collect, and the single-thread runtime's own scheduling.
    for appending in [false, true] {
        let mut cpu = Vec::new();
        let mut peak = 0;
        for iteration in 0..36 {
            let start = thread_ns();
            if appending {
                world.ws.write().chat_mut("large-0").unwrap().messages.push(Message::new("user", "Another row", 1700000100001 + iteration));
            } else {
                *world.stream.lock() = format!("one more word {iteration:04}");
                world.ws.mark("stream");
            }
            count = world.sink.next(count).await;
            if iteration < 4 {
                continue;
            }
            cpu.push(thread_ns() - start);
            let events = world.sink.events.lock();
            let bytes = match &events[count - 1] {
                Event::State { bytes, patch } if appending => {
                    assert_eq!(patch.lists["chats"]["items"][0].list("edits").len(), 1);
                    assert!(!patch.lists.contains_key("runs"));
                    *bytes
                }
                Event::Hot { bytes, .. } if !appending => *bytes,
                _ => panic!("unexpected kind of update"),
            };
            peak = peak.max(bytes);
        }
        cpu.sort_unstable();
        let kind = if appending { "append" } else { "stream" };
        println!("{size} {kind} n={} median={} ns p95={} ns max={peak} bytes", cpu.len(), cpu[16], cpu[30]);
        assert!(peak < if appending { 1500 } else { 200 });
    }
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
#[ignore = "builds a 180 MB temporary workspace; run with --test large -- --ignored --nocapture"]
async fn a_window_can_cross_the_ipc_limit_without_reading_unopened_chats() {
    exercise(false).await;
    exercise(true).await;
}

async fn exercise(large: bool) {
    let dir = tempfile::tempdir().unwrap();
    {
        let store = Store::open(&dir.path().join("data"), Default::default()).unwrap();
        store.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Default::default() });
        store.settle().await;
        let sql = include_str!("../../../tests/integration_astra/window-seed.sql");
        let small = sql.replace("n<59)", "n<1)").replace("n<4999)", "n<599)").replace("n<19999)", "n<19)").replace("n%60", "n%2");
        store.with(|db| db.execute_batch(if large { sql } else { &small })).unwrap();
        let bytes: u64 = store.with(|db| db.query_row("SELECT sum(length(data)) FROM messages", [], |row| row.get(0))).unwrap();
        assert_eq!(bytes > 128 * 1024 * 1024, large);
        println!("raw messages: {bytes} bytes");
    }
    let world = common::open(dir, 0, 0, Arc::new(Bare), |_| {});
    let (chats, rows, runs) = if large { (60, 5000, 20_000) } else { (2, 600, 20) };
    let check_cold = || {
        let state = world.ws.read();
        assert_eq!((state.chats().len(), state.runs().len()), (chats, runs));
        for chat in state.chats().iter().filter(|chat| chat.id != "large-0") {
            assert_eq!(chat.messages.len(), rows);
            assert!(chat.messages.loaded().all(|(at, _)| at >= rows - 6), "older page in {}", chat.id);
        }
    };
    check_cold();
    world.windows.seen(Seen { open: true, visible: true, focused: true, ..Seen::default() });
    let windows = world.windows.clone();
    let sink = world.sink.clone();
    tokio::spawn(async move { windows.run(sink).await });
    let mut count = world.sink.next(0).await;
    {
        let events = world.sink.events.lock();
        let Event::State { bytes, patch } = &events[count - 1] else { panic!() };
        println!("reset: {bytes} bytes");
        assert!(*bytes < 12 * 1024 * 1024);
        assert_eq!(patch.lists["runs"].list("items").len(), runs);
        assert!(patch.lists["chats"].list("items").iter().all(|chat| chat.list("messages").len() == 1));
    }
    check_cold();
    let cancel = CancellationToken::new();
    world.windows.call("main", "viewing", vec![json!("large-0")], &cancel).await.unwrap();
    count = world.sink.next(count).await;
    let held = world.ws.read().chat("large-0").unwrap().messages.in_memory();
    let mut cursor = rows;
    while cursor != 0 {
        let page = world
            .windows
            .call("main", "artifactMessagePage", vec![json!("large-0"), json!(cursor - 1), json!({"before":cursor})], &cancel)
            .await
            .unwrap()
            .into_json();
        let first = page["from"].as_u64().unwrap() as usize;
        assert!(first < cursor);
        assert_eq!(first + page.list("messages").len(), cursor);
        assert!(page["messages"][0]["text"].as_str().unwrap().starts_with(&format!("Garden row {first:04}.")));
        cursor = first;
    }
    let hit = world
        .windows
        .call("main", "artifactMessagePage", vec![json!("large-1"), json!(0), json!({"before":120, "search":"ROw 0004."})], &cancel)
        .await
        .unwrap()
        .into_json();
    assert_eq!(hit["index"], 4);
    assert_eq!(world.ws.read().chat("large-0").unwrap().messages.in_memory(), held);
    world.ws.write().chat_mut("large-0").unwrap().messages.push(Message::new("user", "Another row", 1700000100000));
    count = world.sink.next(count).await;
    {
        let events = world.sink.events.lock();
        let Event::State { patch, bytes } = &events[count - 1] else { panic!() };
        println!("append: {bytes} bytes");
        assert!(*bytes < 1500 && !patch.lists.contains_key("runs"));
        assert_eq!(patch.lists["chats"]["items"][0]["edits"][0]["at"], rows);
    }
    for piece in ["one", "one more", "one more word"] {
        *world.stream.lock() = piece.into();
        world.ws.mark("stream");
        count = world.sink.next(count).await;
    }
    {
        let events = world.sink.events.lock();
        let Event::Hot { bytes, .. } = &events[count - 1] else { panic!() };
        println!("stream: {bytes} bytes");
        assert!(*bytes < 200);
    }
    #[cfg(unix)]
    samples(&world, count, if large { "large" } else { "small" }).await;
    check_cold();
    world.ws.closing().cancel();
}
