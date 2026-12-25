//! How long a prune holds the state in a workspace of a busy host's size. Not a check: run it by hand.
mod common;

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use bk_base::{Value, json};
use bk_care::prune::{Extra, NoKeeps, Phase, Pruner, protected_run_ids, run_from_json};
use bk_state::{Chat, Doc};
use common::{DAY, World};

const NOW: i64 = 1_800_000_000_000;
const CHATS: i64 = 1_995;
const RUNS: i64 = 11_100;
const OLD: i64 = 640;

fn run(at: i64) -> Value {
    let time = if at < RUNS - OLD { NOW - DAY - at * 1000 } else { NOW - (60 * DAY) - at * 1000 };
    let steps: Vec<Value> = (0..29)
        .map(|n| json!({"id": format!("call_{at}_{n}"), "name": "Read", "label": format!("src/file-{n}.rs"), "status": "done", "started": time, "finished": time + 10,
            "input": "i".repeat(200), "output": "o".repeat(400), "agentId": "main", "progress": "half of it"}))
        .collect();
    let mut run = json!({
        "id": format!("run_{at:08}"), "chatId": format!("chat_{:06}", at % CHATS), "botId": format!("bot_{}", at % 15), "time": time, "finished": time + 1000, "status": "Done",
        "title": "A turn of the day", "summary": "It did what was asked. ".repeat(10), "usage": {"input": 1000, "output": 200, "cacheRead": 90_000},
        "context": (0..20).map(|n| json!({"part": format!("part {n}"), "tokens": n * 100, "note": "n".repeat(60)})).collect::<Vec<_>>(),
        "reasoning": ["r".repeat(900), "s".repeat(700)], "steps": steps,
    });
    // Turns with many tools and helpers: megabytes, most of which goes in a trim.
    if std::env::var_os("HEAVY").is_some() && at >= RUNS - OLD {
        let size = 100_000 + (at % 7) as usize * 200_000;
        run["agents"] = json!([{"id": "a1", "name": "helper", "prompt": "do it", "result": "the text of an answer ".repeat(size * 2 / 3 / 22)}]);
        run["cards"] = json!([{"id": "card_1", "kind": "chart", "html": "<div class=\"row\">text</div>".repeat(size / 3 / 27)}]);
        return run;
    }
    if at % 3 == 0 {
        run["cards"] = json!([{"id": "card_1", "kind": "chart", "html": "<div class=\"row\">text</div>".repeat(300), "data": (0..60).map(|n| json!({"x": n, "y": n * 2})).collect::<Vec<_>>()}]);
    }
    if at % 5 == 0 {
        run["agents"] = json!([{"id": "a1", "name": "helper", "prompt": "p".repeat(1500), "result": "q".repeat(2500)}]);
    }
    run
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn measure() {
    for mode in ["trim", "delete"] {
        let world = World::new();
        for from in (0..RUNS).step_by(1000) {
            let mut state = world.ws.write();
            for at in from..(from + 1000).min(RUNS) {
                state.add_run(run_from_json(run(RUNS - 1 - at)));
            }
            drop(state);
            world.ws.store().flush().await.unwrap();
        }
        {
            let mut state = world.ws.write();
            for at in 0..CHATS {
                let map = json!({"id": format!("chat_{at:06}"), "botId": format!("bot_{}", at % 15), "title": "A chat", "time": NOW,
                    "childWork": (0..(at % 4)).map(|n| json!({"id": format!("w{n}"), "runId": format!("run_{:08}", at * 5 + n), "said": "x".repeat(500)})).collect::<Vec<_>>()});
                let Value::Object(map) = map else { unreachable!() };
                state.push_chat(Chat::from_map(map));
            }
        }
        world.ws.store().flush().await.unwrap();
        world.ws.store().rest(&std::collections::HashSet::new());
        let mut times = Vec::new();
        for _ in 0..7 {
            let state = world.ws.read();
            let begun = Instant::now();
            let kept = protected_run_ids(&world.ws, &state, &NoKeeps).ids.len();
            times.push(begun.elapsed().as_secs_f64() * 1000.0);
            assert!(kept > 0);
        }
        times.sort_by(f64::total_cmp);
        println!("{mode}: who is protected: median {:.1} ms", times[3]);
        // What another part of the host waits for the state while the runs are changed.
        let (applying, stop, waits) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)), Arc::new(Mutex::new(Vec::new())));
        let other = {
            let (ws, applying, stop, waits) = (world.ws.clone(), applying.clone(), stop.clone(), waits.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let begun = Instant::now();
                    drop(ws.read());
                    let took = begun.elapsed().as_secs_f64() * 1000.0;
                    if applying.load(Ordering::Relaxed) && took > 0.5 {
                        waits.lock().unwrap().push(took);
                    }
                    std::thread::sleep(Duration::from_micros(200));
                }
            })
        };
        let pruner = Pruner::new(&world.ws, Arc::new(NoKeeps));
        let on = applying.clone();
        pruner.watching(move |phase| match phase {
            Phase::Archived => on.store(true, Ordering::Relaxed),
            Phase::Applied => on.store(false, Ordering::Relaxed),
            _ => {}
        });
        let begun = Instant::now();
        let out = pruner.prune(Some(&json!({"mode": mode})), Extra { now: NOW, ..Extra::asked() }).await.unwrap().unwrap();
        println!("{mode}: {} of {RUNS} turns in {} ms", out["affectedCount"], begun.elapsed().as_millis());
        stop.store(true, Ordering::Relaxed);
        other.join().unwrap();
        let mut waits = std::mem::take(&mut *waits.lock().unwrap());
        waits.sort_by(f64::total_cmp);
        println!("{mode}: others waited {} times, median {:.1} ms, longest {:.1} ms", waits.len(), waits.get(waits.len() / 2).copied().unwrap_or(0.0), waits.last().copied().unwrap_or(0.0));
    }
}
