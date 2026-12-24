//! The viewers of the computer's screen: one encoder each, retries that give the same bytes, and a late
//! close of an old selection that leaves its successor alone (`video.mjs`).

use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Result, json};
use bk_linkextras::{AVC_31, VideoCreate, VideoMedia, VideoStreams};
use futures_util::{FutureExt, future::BoxFuture};
use parking_lot::Mutex;

const A: &str = "11111111-aaaa-4bbb-8ccc-123456789abc";
const B: &str = "22222222-AAAA-4BBB-8CCC-123456789ABC";

#[derive(Default)]
struct Media {
    pieces: Mutex<VecDeque<Vec<u8>>>,
    closed: AtomicUsize,
    reads: AtomicUsize,
}

impl VideoMedia for Media {
    fn mime_type(&self) -> String {
        AVC_31.to_owned()
    }
    fn read(&self) -> BoxFuture<'_, Result<Vec<u8>>> {
        async move {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(self.pieces.lock().pop_front().unwrap_or_default())
        }
        .boxed()
    }
    fn close(&self) {
        self.closed.fetch_add(1, Ordering::SeqCst);
    }
}

fn media(pieces: &[&[u8]]) -> Arc<Media> {
    Arc::new(Media { pieces: Mutex::new(pieces.iter().map(|piece| piece.to_vec()).collect()), ..Media::default() })
}

fn made(media: &Arc<Media>, creates: &Arc<AtomicUsize>) -> VideoCreate {
    let (media, creates) = (media.clone(), creates.clone());
    Box::new(move |_| {
        async move {
            creates.fetch_add(1, Ordering::SeqCst);
            Ok(media as Arc<dyn VideoMedia>)
        }
        .boxed()
    })
}

fn said<T>(result: Result<T>) -> String {
    result.err().map(|error| error.message().to_owned()).unwrap_or_default()
}

#[tokio::test]
async fn a_retry_gets_the_same_answer_and_the_same_bytes() {
    let streams = VideoStreams::new();
    let (encoder, creates) = (media(&[b"one", b"two"]), Arc::new(AtomicUsize::new(0)));
    let opened = streams.open("phone", &json!(A), made(&encoder, &creates)).await.expect("opened");
    assert_eq!(opened, json!({ "mimeType": AVC_31 }));
    assert_eq!(streams.open("phone", &json!(A), made(&encoder, &creates)).await.expect("again"), opened);
    assert_eq!(creates.load(Ordering::SeqCst), 1, "a retry starts no second encoder");

    let first = streams.read("phone", &json!(A), &json!(0)).await.expect("a piece");
    assert_eq!(STANDARD.decode(&first).expect("base64"), b"one");
    assert_eq!(streams.read("phone", &json!(A), &json!(0)).await.expect("again"), first);
    assert_eq!(encoder.reads.load(Ordering::SeqCst), 1, "the same piece is not read twice");
    assert_eq!(STANDARD.decode(streams.read("phone", &json!(A), &json!(1)).await.expect("next")).expect("base64"), b"two");
    for bad in [json!(5), json!(-1), json!(1.5), json!("1"), json!(null), json!(0)] {
        assert_eq!(said(streams.read("phone", &json!(A), &bad).await), "Invalid desktop video sequence.", "{bad}");
    }
    assert_eq!(said(streams.read("phone", &json!(B), &json!(2)).await), "The desktop video session ended.");
    assert_eq!(said(streams.read("tablet", &json!(A), &json!(2)).await), "The desktop video session ended.");
}

#[tokio::test]
async fn a_piece_that_is_empty_or_too_large_ends_the_viewer() {
    for piece in [Vec::new(), vec![0u8; 256 * 1024 + 1]] {
        let streams = VideoStreams::new();
        let (encoder, creates) = (media(&[&piece]), Arc::new(AtomicUsize::new(0)));
        streams.open("phone", &json!(A), made(&encoder, &creates)).await.expect("opened");
        assert_eq!(said(streams.read("phone", &json!(A), &json!(0)).await), "The desktop video could not be read.");
        assert_eq!(encoder.closed.load(Ordering::SeqCst), 1);
        assert_eq!(said(streams.read("phone", &json!(A), &json!(0)).await), "The desktop video session ended.");
    }
    let streams = VideoStreams::new();
    let (encoder, creates) = (media(&[&vec![7u8; 256 * 1024]]), Arc::new(AtomicUsize::new(0)));
    streams.open("phone", &json!(A), made(&encoder, &creates)).await.expect("opened");
    assert!(streams.read("phone", &json!(A), &json!(0)).await.is_ok(), "the largest piece is taken");
}

#[tokio::test]
async fn a_late_close_of_an_old_selection_leaves_its_successor_alone() {
    let streams = VideoStreams::new();
    let (old, new, creates) = (media(&[b"x"]), media(&[b"y"]), Arc::new(AtomicUsize::new(0)));
    streams.open("phone", &json!(A), made(&old, &creates)).await.expect("opened");
    streams.open("phone", &json!(B), made(&new, &creates)).await.expect("replaced");
    assert_eq!(old.closed.load(Ordering::SeqCst), 1);
    streams.close("phone", Some(A));
    assert_eq!(new.closed.load(Ordering::SeqCst), 0);
    assert!(streams.read("phone", &json!(B), &json!(0)).await.is_ok());
    streams.close_all();
    assert_eq!(new.closed.load(Ordering::SeqCst), 1);
    assert_eq!(old.closed.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn ids_the_count_of_viewers_and_a_failed_start() {
    let streams = VideoStreams::new();
    let creates = Arc::new(AtomicUsize::new(0));
    for bad in [json!("nope"), json!(5), json!(null), json!(format!("{A}0")), json!("11111111-aaaa-4bbb-8ccc-123456789abg")] {
        assert_eq!(said(streams.open("phone", &bad, made(&media(&[]), &creates)).await), "Invalid desktop video session.");
    }
    assert_eq!(creates.load(Ordering::SeqCst), 0);
    for n in 0..4 {
        streams.open(&format!("owner{n}"), &json!(A), made(&media(&[]), &creates)).await.expect("one of four");
    }
    assert_eq!(said(streams.open("owner4", &json!(A), made(&media(&[]), &creates)).await), "The computer is already streaming to four viewers.");
    streams.close_all();

    let failing: VideoCreate = Box::new(|_| async { Err(bk_base::Error::new("No encoder here.")) }.boxed());
    assert_eq!(said(streams.open("phone", &json!(A), failing).await), "No encoder here.");
    assert_eq!(said(streams.read("phone", &json!(A), &json!(0)).await), "The desktop video session ended.");
    // The viewer was dropped: a new one may start.
    assert!(streams.open("phone", &json!(A), made(&media(&[]), &creates)).await.is_ok());
}

#[tokio::test]
async fn a_close_while_the_encoder_starts_stops_it() {
    let streams = VideoStreams::new();
    let encoder = media(&[]);
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let held = encoder.clone();
    let slow: VideoCreate = Box::new(move |_| {
        async move {
            let _ = wait.await;
            Ok(held as Arc<dyn VideoMedia>)
        }
        .boxed()
    });
    let opening = tokio::spawn({
        let streams = streams.clone();
        async move { streams.open("phone", &json!(A), slow).await }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    streams.close("phone", None);
    release.send(()).expect("still waiting");
    let result = opening.await.expect("joined");
    assert_eq!(said(result), "The desktop video session ended.");
    assert_eq!(encoder.closed.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn a_viewer_nobody_reads_is_dropped_after_ten_seconds() {
    let streams = VideoStreams::new();
    let (encoder, creates) = (media(&[b"a", b"b", b"c"]), Arc::new(AtomicUsize::new(0)));
    streams.open("phone", &json!(A), made(&encoder, &creates)).await.expect("opened");
    tokio::time::sleep(Duration::from_millis(9_000)).await;
    streams.read("phone", &json!(A), &json!(0)).await.expect("a read renews it");
    tokio::time::sleep(Duration::from_millis(9_000)).await;
    assert!(streams.read("phone", &json!(A), &json!(1)).await.is_ok());
    tokio::time::sleep(Duration::from_millis(10_001)).await;
    assert_eq!(encoder.closed.load(Ordering::SeqCst), 1);
    assert_eq!(said(streams.read("phone", &json!(A), &json!(2)).await), "The desktop video session ended.");
}
