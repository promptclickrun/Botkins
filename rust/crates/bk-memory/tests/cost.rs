//! Run by hand: how long a rebuild of what bots know of people takes, on a folder that `tests/cost.mjs` made, and
//! whether the guard answers as JavaScript's does, on the texts of `tests/same.mjs`.

mod common;

use bk_base::{Json, Value, js, json};
use bk_memory::{
    guard, hill,
    people::{rebuild_all_domains, rebuild_all_people_indexes},
};

#[test]
#[ignore = "a measurement: BOTKINS_COST_DIR=<folder> cargo test --release -p bk-memory --test cost -- --ignored --nocapture"]
fn a_rebuild_is_timed() {
    let dir = std::path::PathBuf::from(std::env::var_os("BOTKINS_COST_DIR").expect("BOTKINS_COST_DIR"));
    let spec: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("world.json")).expect("world.json")).expect("JSON");
    let world = common::World::new(&spec, dir);
    let begun = std::time::Instant::now();
    rebuild_all_people_indexes(&world, None, 1_700_086_400_000).expect("people");
    println!("Rust people: {} ms", begun.elapsed().as_millis());
    let begun = std::time::Instant::now();
    rebuild_all_domains(&world, None).expect("domains");
    println!("Rust domains: {} ms", begun.elapsed().as_millis());
}

/// What the guard answers about one text, in the order of `tests/same.mjs`.
fn answers(text: &str) -> Value {
    let mut urls = Vec::new();
    guard::extract_urls(&Value::from(text), &mut urls, 0);
    let verdict = guard::continuity_guard(&Value::from(text), &guard::GuardOptions::default()).to_value();
    json!([
        guard::find_secret_or_id(text),
        guard::detect_sensitive_kind(text, &Value::Null).categories,
        guard::find_instruction_injection(text, false),
        guard::scrub_text(text, true, &[]),
        hill::scrub(text),
        guard::is_sensitive_text(text),
        guard::strip_precise_location_lines(text),
        guard::sanitize_outbound_import_text(text),
        urls,
        [verdict.at("ok"), verdict.at("reason"), verdict.at("text")],
    ])
}

#[test]
#[ignore = "a comparison with JavaScript: see tests/same.mjs"]
fn the_guard_answers_a_large_set_of_texts() {
    let dir = std::path::PathBuf::from(std::env::var_os("BOTKINS_SAME_DIR").expect("BOTKINS_SAME_DIR"));
    let list = std::fs::read_to_string(dir.join("texts.jsonl")).expect("texts.jsonl");
    let texts: Vec<String> = list.lines().map(|line| serde_json::from_str(line).expect("a text")).collect();
    let begun = std::time::Instant::now();
    let part = texts.len().div_ceil(std::thread::available_parallelism().map_or(4, usize::from) * 8);
    let next = std::sync::atomic::AtomicUsize::new(0);
    let parts: Vec<&[String]> = texts.chunks(part).collect();
    let done: Vec<std::sync::Mutex<String>> = parts.iter().map(|_| std::sync::Mutex::default()).collect();
    std::thread::scope(|scope| {
        for _ in 0..std::thread::available_parallelism().map_or(4, usize::from) {
            scope.spawn(|| {
                while let Some(at) = Some(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)).filter(|at| *at < parts.len()) {
                    let lines: String = parts[at].iter().map(|text| js::stringify(&answers(text)) + "\n").collect();
                    *done[at].lock().expect("one thread a part") = lines;
                }
            });
        }
    });
    println!("Rust answered {} texts in {} ms", texts.len(), begun.elapsed().as_millis());
    let out: String = done.into_iter().map(|part| part.into_inner().expect("written")).collect();
    std::fs::write(dir.join("rust.jsonl"), out).expect("rust.jsonl");
}
