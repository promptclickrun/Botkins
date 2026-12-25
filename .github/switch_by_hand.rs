//! How long going back to an old fork of a Main chat holds the state. Not a check: run it by hand.
mod common;

use std::{
    collections::HashSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_state::{Chat, Doc};
use common::{says, start};

fn messages(count: usize, of: &str) -> Vec<Value> {
    (0..count)
        .map(|n| json!({"role": if n % 2 == 0 { "user" } else { "assistant" }, "text": format!("{of} {n} {}", "a word or two ".repeat(if n % 2 == 0 { 10 } else { 60 })), "time": n, "id": format!("{of}-{n}")}))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn measure() {
    for count in [224usize, 1_000, 5_000] {
        let folder = tempfile::tempdir().unwrap();
        let host = start(folder.path(), &["other"], |_, _| says("ok"));
        let Value::Object(map) = json!({"id": "main", "botId": "ada", "main": true, "title": "Main", "time": 1, "established": true, "messages": messages(count, "now"),
            "forks": [{"id": "now", "title": "Now"}, {"id": "old", "title": "Old"}], "activeFork": "now", "savedForks": {"old": {"messages": messages(count, "old"), "established": true}}}) else { unreachable!() };
        host.ws.write().push_chat(Chat::from_map(map));
        let (on, stop, waits) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(Vec::<f64>::new())));
        let other = {
            let (ws, on, stop, waits) = (host.ws.clone(), on.clone(), stop.clone(), waits.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let begun = Instant::now();
                    drop(ws.read());
                    if on.load(Ordering::Relaxed) {
                        waits.lock().unwrap().push(begun.elapsed().as_secs_f64() * 1000.0);
                    }
                    std::thread::sleep(Duration::from_micros(200));
                }
            })
        };
        let mut longest = Vec::new();
        for turn in 0..10 {
            let (from, to) = if turn % 2 == 0 { ("now", "old") } else { ("old", "now") };
            host.ws.store().flush().await.unwrap();
            host.ws.store().rest(&HashSet::new());
            waits.lock().unwrap().clear();
            on.store(true, Ordering::Relaxed);
            host.engine.change_main(&host.ws, "main", "switch", Some(to), Some(from), "owner").await.unwrap();
            on.store(false, Ordering::Relaxed);
            let state = host.ws.read();
            let chat = state.chat("main").unwrap();
            assert_eq!((chat.messages.len(), chat.messages.last().unwrap().text.as_deref().unwrap().starts_with(to)), (count, true));
            drop(state);
            longest.push(waits.lock().unwrap().iter().copied().fold(0.0, f64::max));
        }
        stop.store(true, Ordering::Relaxed);
        other.join().unwrap();
        longest.sort_by(f64::total_cmp);
        println!("switch: {count} messages in each: the longest wait of a switch: median {:.1} ms, longest {:.1} ms", longest[longest.len() / 2], longest[longest.len() - 1]);
    }
}
