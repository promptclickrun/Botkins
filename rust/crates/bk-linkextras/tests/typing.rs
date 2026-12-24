//! Who is typing: the sequence `tests/generate.mjs` ran through `typing.mjs` with a clock of its own,
//! and the timer that sweeps while someone is typing and stops when no one is.

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicI64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_linkextras::{Typing, TypingOptions};
use common::{check, golden};

fn clocked(sweep_ms: i64) -> (Typing, Arc<AtomicI64>, Arc<AtomicUsize>) {
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let changed = Arc::new(AtomicUsize::new(0));
    let (now, count) = (clock.clone(), changed.clone());
    let typing = Typing::new(TypingOptions {
        changed: Arc::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
        }),
        now: Arc::new(move || now.load(Ordering::SeqCst)),
        ttl_ms: 5_000,
        sweep_ms,
    });
    (typing, clock, changed)
}

#[test]
fn typing_follows_the_javascript_step_by_step() {
    let case = golden("typing").remove(0);
    let names: HashMap<String, String> = case
        .at("names")
        .as_object()
        .map(|map| map.iter().map(|(id, name)| (id.clone(), name.as_str().unwrap_or_default().to_owned())).collect())
        .unwrap_or_default();
    let (typing, clock, changed) = clocked(0);
    for (number, step) in case.list("ops").iter().enumerate() {
        let label = format!("step {number} {} {}", step.at("call"), step.at("args"));
        clock.fetch_add(step.whole("advance").unwrap_or(0), Ordering::SeqCst);
        let args = step.list("args");
        let text = |at: usize| args.get(at).and_then(Value::as_str);
        // A chat or person that isn't text is refused before anything else; an empty one is too.
        let got = match step.text("call").unwrap_or_default() {
            "snapshot" => typing.snapshot(&names),
            "rawIds" => typing.raw_ids(),
            "set" => json!(match (text(0), text(1), text(2)) {
                (Some(chat), Some(person), Some(source)) => typing.set(chat, person, source, args.get(3) == Some(&Value::Bool(true))),
                _ => false,
            }),
            "clearPerson" => json!(typing.clear_person(text(0).unwrap_or_default(), text(1).unwrap_or_default())),
            "clearChat" => json!(typing.clear_chat(text(0).unwrap_or_default())),
            "forgetSource" => json!(typing.forget_source(text(0).unwrap_or_default())),
            "forgetPerson" => json!(typing.forget_person(text(0).unwrap_or_default())),
            "sweep" => json!(typing.sweep()),
            other => panic!("no call {other}"),
        };
        check(&label, &got, step.at("expect"));
        assert_eq!(changed.load(Ordering::SeqCst) as i64, step.whole("changed").unwrap_or(-1), "{label}: how often the listener was told");
    }
}

#[tokio::test(start_paused = true)]
async fn the_sweep_runs_only_while_someone_is_typing() {
    let (typing, clock, changed) = clocked(1_000);
    assert!(typing.set("c1", "owner", "host", true));
    assert_eq!(changed.load(Ordering::SeqCst), 1);
    // Nobody refreshes: the entry expires and the sweep tells the listener on its own.
    clock.fetch_add(6_000, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    assert_eq!(changed.load(Ordering::SeqCst), 2, "the sweep noticed");
    assert_eq!(typing.raw_ids(), json!({}));
    // Idle again: no timer, so time passing tells no one anything.
    clock.fetch_add(60_000, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_secs(30)).await;
    assert_eq!(changed.load(Ordering::SeqCst), 2);
    typing.dispose();
}
