//! A client that reads a reply slowly slows Claude Code down: what waits to be read is bounded in bytes at each step, nothing
//! piles up, and the person's Stop ends the request and the process at once however much is waiting.

#![cfg(unix)]

mod support;

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use bk_claude::{
    command::Env,
    launch::Command,
    proc::{Launch, Launcher, Proc},
};
use futures_util::StreamExt;
use support::*;

const COUNT: usize = 3000;
const SIZE: usize = 4096;
/// What a reply waits to be read at, and what the turn waits to take at.
const BOUND: usize = 64 * 1024;

fn flood_program() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/flood.mjs").to_string_lossy().into_owned()
}

/// Starts the flood program where Claude Code would be started, in a copy that is its own to this test.
fn flood(dir: &Path, count: usize, size: usize) -> (Launcher, String, PathBuf) {
    let script = dir.join("flood.mjs");
    std::fs::copy(flood_program(), &script).unwrap();
    let progress = dir.join("progress.txt");
    let (node, file, mark) = (node(), script.to_string_lossy().into_owned(), progress.clone());
    let launcher: Launcher = Arc::new(move |mut launch| {
        launch.command.args = vec![file.clone()];
        launch.command.file = node.clone();
        launch.env.insert("FLOOD_COUNT".to_owned(), count.to_string());
        launch.env.insert("FLOOD_SIZE".to_owned(), size.to_string());
        launch.env.insert("FLOOD_PROGRESS".to_owned(), mark.to_string_lossy().into_owned());
        launch
    });
    (launcher, script.to_string_lossy().into_owned(), progress)
}

fn written(progress: &Path) -> usize {
    std::fs::read_to_string(progress).ok().and_then(|text| text.trim().parse().ok()).unwrap_or(0)
}

fn processes(script: &str) -> usize {
    let out = std::process::Command::new("pgrep").args(["-f", script]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter(|line| !line.trim().is_empty()).count()
}

/// The numbers the text deltas of a reply carry, in the order they came.
fn numbers(text: &str) -> Vec<usize> {
    events(text)
        .iter()
        .filter(|(name, _)| name == "content_block_delta")
        .map(|(_, data)| data["delta"]["text"].as_str().unwrap()[..8].parse().unwrap())
        .collect()
}

/// A service whose runs are the flood program, with small bounds.
fn service(dir: &Path) -> (Fixture, String, PathBuf) {
    let (launcher, script, progress) = flood(dir, COUNT, SIZE);
    let fixture = Fixture::with("text", 0, move |options| {
        options.launcher = Some(launcher);
        options.backlog_bytes = BOUND;
        options.read_ahead_bytes = BOUND;
    });
    (fixture, script, progress)
}

#[tokio::test]
async fn a_slow_reader_makes_claude_code_wait_and_every_event_still_arrives_in_order() {
    let scratch = tempfile::tempdir().unwrap();
    let (fixture, script, progress) = service(scratch.path());
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    // The client takes nothing for a while. The program is far from done: it wrote 12 MiB over, and a few hundred KiB fit.
    tokio::time::sleep(Duration::from_millis(800)).await;
    let held = fixture.service.queued_bytes();
    let first = written(&progress);
    assert!(held <= BOUND + SIZE + 1024, "{held} bytes of the reply wait for the client");
    assert!(held >= BOUND / 2, "{held}: the reply was queued up to its bound, so the wait is real");
    assert!(first * SIZE < 2 * 1024 * 1024, "the program wrote {first} of {COUNT} lines before it was held up");
    assert!(first < COUNT && processes(&script) == 1, "it is still there, waiting on its pipe");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!((fixture.service.queued_bytes(), written(&progress)), (held, first), "and it does not go on while nothing is read");

    // Now it is read, a little at a time, with a look at what waits throughout.
    let peak = Arc::new(AtomicUsize::new(0));
    let sampler = {
        let (service, peak) = (fixture.service.clone(), peak.clone());
        tokio::spawn(async move {
            loop {
                peak.fetch_max(service.queued_bytes(), Ordering::SeqCst);
                tokio::time::sleep(Duration::from_micros(200)).await;
            }
        })
    };
    let mut body = response.body;
    let mut text = Vec::new();
    let mut chunks = 0;
    while let Some(chunk) = body.next().await {
        text.extend_from_slice(&chunk.unwrap());
        chunks += 1;
        if chunks % 50 == 0 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }
    sampler.abort();
    let text = String::from_utf8(text).unwrap();
    assert!(peak.load(Ordering::SeqCst) <= BOUND + SIZE + 1024, "at most {} bytes waited", peak.load(Ordering::SeqCst));
    // Nothing is missing or out of order.
    assert_eq!(numbers(&text), (0..COUNT).collect::<Vec<_>>());
    let seen = events(&text);
    assert_eq!(seen.first().unwrap().0, "message_start");
    assert_eq!(seen.last().unwrap().0, "message_stop");
    assert_eq!(written(&progress), COUNT);
    assert_eq!(fixture.service.queued_bytes(), 0);
    fixture.service.stop().await;
}

#[tokio::test]
async fn the_persons_stop_ends_the_request_and_the_program_at_once_when_everything_is_full() {
    let scratch = tempfile::tempdir().unwrap();
    let (fixture, script, progress) = service(scratch.path());
    let asked = request(question("Hi"));
    let stop = asked.signal.clone();
    let response = fixture.service.messages(asked).await.unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(fixture.service.queued_bytes() >= BOUND / 2 && processes(&script) == 1 && written(&progress) < COUNT, "everything is full");
    let stopped = Instant::now();
    stop.cancel();
    until("the program to end", || processes(&script) == 0).await;
    assert!(stopped.elapsed() < Duration::from_secs(2), "it took {:?}", stopped.elapsed());
    // The reply ends where it was cut, with no error event: the client asked for that.
    let text = text_of(response.body).await;
    assert!(events(&text).iter().all(|(name, _)| name != "error" && name != "message_stop"));
    assert!(numbers(&text).windows(2).all(|pair| pair[1] == pair[0] + 1), "what was sent has no gap");
    until("nothing to wait for the client", || fixture.service.queued_bytes() == 0).await;
    fixture.service.stop().await;
}

#[tokio::test]
async fn a_client_that_leaves_with_everything_full_ends_the_program_too() {
    let scratch = tempfile::tempdir().unwrap();
    let (fixture, script, progress) = service(scratch.path());
    let response = fixture.service.messages(request(question("Hi"))).await.unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert!(fixture.service.queued_bytes() >= BOUND / 2 && processes(&script) == 1 && written(&progress) < COUNT);
    let left = Instant::now();
    drop(response);
    until("the program to end", || processes(&script) == 0).await;
    assert!(left.elapsed() < Duration::from_secs(2), "it took {:?}", left.elapsed());
    assert_eq!(fixture.service.queued_bytes(), 0);
    fixture.service.stop().await;
}

fn launch_flood(dir: &Path, count: usize, size: usize) -> (Launch, String, PathBuf) {
    let (launcher, script, progress) = flood(dir, count, size);
    let launch = launcher(Launch { command: Command { file: String::new(), args: vec![], verbatim: false }, cwd: dir.to_path_buf(), env: Env::new() });
    (launch, script, progress)
}

#[tokio::test]
async fn what_a_process_says_waits_in_bounded_bytes_and_the_process_waits_on_its_pipe() {
    let scratch = tempfile::tempdir().unwrap();
    let (launch, script, progress) = launch_flood(scratch.path(), 2000, 2000);
    let proc = Proc::spawn_bounded(&launch, BOUND).unwrap();
    proc.end_input().await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    let (queued, first) = (proc.queued_bytes(), written(&progress));
    assert!((BOUND / 2..=BOUND).contains(&queued), "{queued} bytes wait");
    // About 4 MiB to write; the queue and the pipe hold a small part, and the process is waiting.
    assert!(first * 2000 < 1024 * 1024 && !proc.exited(), "it wrote {first} lines");
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!((proc.queued_bytes(), written(&progress)), (queued, first), "nothing more was read, so nothing more was written");

    // Taken in order, none missing, and the bound holds all the way.
    let mut taken = Vec::new();
    let mut most = 0;
    while let Some(event) = proc.next(Some(Duration::from_secs(20))).await.unwrap() {
        most = most.max(proc.queued_bytes());
        if event["type"] == "stream_event" && event["event"]["type"] == "content_block_delta" {
            taken.push(event["event"]["delta"]["text"].as_str().unwrap()[..8].parse::<usize>().unwrap());
        }
    }
    assert!(most <= BOUND);
    assert_eq!(taken, (0..2000).collect::<Vec<_>>());
    proc.wait_exit().await;
    assert_eq!(proc.queued_bytes(), 0);
    assert_eq!(processes(&script), 0);
}

#[tokio::test]
async fn a_line_longer_than_the_bound_waits_alone_and_is_not_lost() {
    let scratch = tempfile::tempdir().unwrap();
    // One line is about 20 KiB, over the bound of 4 KiB.
    let (launch, _, _) = launch_flood(scratch.path(), 40, 20_000);
    let proc = Proc::spawn_bounded(&launch, 4096).unwrap();
    proc.end_input().await;
    let mut seen = Vec::new();
    while let Some(event) = proc.next(Some(Duration::from_secs(20))).await.unwrap() {
        if event["event"]["type"] == "content_block_delta" {
            seen.push(event["event"]["delta"]["text"].as_str().unwrap()[..8].parse::<usize>().unwrap());
        }
        assert!(proc.queued_bytes() <= 4096);
    }
    assert_eq!(seen, (0..40).collect::<Vec<_>>());
}

#[tokio::test]
async fn stopping_the_reading_frees_a_reader_that_waits_for_room_at_once() {
    let scratch = tempfile::tempdir().unwrap();
    let (launch, script, progress) = launch_flood(scratch.path(), 2000, 2000);
    let proc = Proc::spawn_bounded(&launch, BOUND).unwrap();
    proc.end_input().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(proc.queued_bytes() >= BOUND / 2 && written(&progress) < 2000);
    let stopped = Instant::now();
    proc.stop_reading();
    proc.kill();
    proc.wait_exit().await;
    assert!(stopped.elapsed() < Duration::from_secs(2), "{:?}", stopped.elapsed());
    until("the process to be gone", || processes(&script) == 0).await;
    // What had been read is still there to take, and then it ends: no hang.
    let mut count = 0;
    while let Ok(Some(_)) = proc.next(Some(Duration::from_secs(5))).await {
        count += 1;
    }
    assert!(count > 0);
}
