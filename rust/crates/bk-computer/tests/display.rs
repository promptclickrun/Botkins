//! The display of a computer with a stand-in screen and a stand-in injector: stop, close and the order of input. Ported from
//! desktop/test/computer-display.test.mjs. The real screen, mouse and keyboard are never touched.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Error, Json, Result, Value, json};
use bk_computer::{
    Abort, Signal,
    display::{LiveDisplay, OpenOptions, Surface, open_computer_display},
    neighbours::{Injection, Injector, Screen, Shot},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::oneshot;

/// A minimal valid baseline JPEG with a 640x400 SOF0 header.
const VALID_JPEG: [u8; 23] =
    [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9];

type Gate = Arc<Mutex<Option<oneshot::Receiver<Result<()>>>>>;

#[derive(Default)]
struct Stand {
    display_calls: AtomicUsize,
    hold_displays: Gate,
    hold_capture: Gate,
}

impl Screen for Stand {
    fn platform(&self) -> String {
        "darwin".into()
    }
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
        self.display_calls.fetch_add(1, Ordering::SeqCst);
        let gate = self.hold_displays.lock().take();
        Box::pin(async move {
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            Ok(vec![json!({"id": "1", "width": 1440, "height": 900, "primary": true})])
        })
    }
    fn capture(&self, _display: &str, _max_width: u32, _quality: u8) -> BoxFuture<Result<Shot>> {
        let gate = self.hold_capture.lock().take();
        Box::pin(async move {
            if let Some(gate) = gate {
                gate.await.map_err(|_| Error::new("gone"))??;
            }
            Ok(Shot { jpeg: VALID_JPEG.to_vec(), width: Some(640.0), height: Some(400.0) })
        })
    }
    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        Some(Box::pin(async { Ok(json!({"screenRecording": true, "accessibility": true})) }))
    }
}

#[derive(Default)]
struct Posts {
    log: Mutex<Vec<String>>,
    active: Arc<AtomicUsize>,
    most: AtomicUsize,
    hold: Gate,
}

impl Injector for Posts {
    fn inject(&self, request: Injection) -> BoxFuture<Result<()>> {
        let now = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.most.fetch_max(now, Ordering::SeqCst);
        let first = &request.events[0];
        self.log.lock().push(first.text("text").or(first.text("type")).unwrap_or_default().to_owned());
        let gate = self.hold.lock().take();
        let active = self.active.clone();
        Box::pin(async move {
            let result = match gate {
                Some(gate) => gate.await.unwrap_or(Ok(())),
                None => Ok(()),
            };
            active.fetch_sub(1, Ordering::SeqCst);
            result
        })
    }
}

impl Posts {
    fn log(&self) -> Vec<String> {
        self.log.lock().clone()
    }
}

fn surface(screen: Arc<dyn Screen>) -> Surface {
    Surface { screen, platform: "darwin".into(), env: Some(HashMap::new()) }
}

fn text(text: &str) -> Value {
    json!({"type": "text", "text": text})
}

async fn open(stand: &Arc<Stand>, posts: &Arc<Posts>, signal: Option<Signal>) -> Result<bk_computer::display::ComputerDisplay> {
    open_computer_display(surface(stand.clone()), OpenOptions { signal, inject: Some(posts.clone()), ..OpenOptions::default() }).await
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(20)).await;
}

fn gate() -> (oneshot::Sender<Result<()>>, Gate) {
    let (send, receive) = oneshot::channel();
    (send, Arc::new(Mutex::new(Some(receive))))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stop_before_or_while_opening_never_reaches_the_screen_or_hangs() {
    let (stand, posts) = (Arc::new(Stand::default()), Arc::new(Posts::default()));
    let abort = Abort::new();
    abort.abort(Error::new("The operation was aborted."));
    assert!(open(&stand, &posts, Some(abort.signal())).await.is_err());
    assert_eq!(stand.display_calls.load(Ordering::SeqCst), 0);

    let (release, held) = gate();
    *stand.hold_displays.lock() = held.lock().take();
    let abort = Abort::new();
    let opening = tokio::spawn({
        let (stand, posts, signal) = (stand.clone(), posts.clone(), abort.signal());
        async move { open(&stand, &posts, Some(signal)).await.map(|_| ()) }
    });
    settle().await;
    abort.abort(Error::new("The operation was aborted."));
    let ended = tokio::time::timeout(Duration::from_secs(2), opening).await.expect("it does not hang").expect("task");
    assert!(ended.is_err());
    let _ = release.send(Ok(()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_close_and_serialization_leave_no_stale_send_and_no_overlapping_injector() {
    let (stand, posts) = (Arc::new(Stand::default()), Arc::new(Posts::default()));
    let session = Abort::new();
    let display = Arc::new(open(&stand, &posts, Some(session.signal())).await.expect("a display"));

    // A capture that is stopped mid-flight ends at once; its late failure is not heard.
    let (late, held) = gate();
    *stand.hold_capture.lock() = held.lock().take();
    let capture_stop = Abort::new();
    let pending = tokio::spawn({
        let (display, signal) = (display.clone(), capture_stop.signal());
        async move { display.capture(Some(signal)).await.map(|_| ()) }
    });
    settle().await;
    capture_stop.abort(Error::new("The operation was aborted."));
    assert!(tokio::time::timeout(Duration::from_secs(2), pending).await.expect("ends at once").expect("task").is_err());
    let _ = late.send(Err(Error::new("late capture error")));
    settle().await;

    // A send stopped while the displays are being read never injects.
    let (release, held) = gate();
    *stand.hold_displays.lock() = held.lock().take();
    let preflight_stop = Abort::new();
    let preflight = tokio::spawn({
        let (display, signal) = (display.clone(), preflight_stop.signal());
        async move { display.send(vec![text("never-preflight")], Some(signal), None).await }
    });
    settle().await;
    preflight_stop.abort(Error::new("The operation was aborted."));
    assert!(tokio::time::timeout(Duration::from_secs(2), preflight).await.expect("ends at once").expect("task").is_err());
    let _ = release.send(Ok(()));
    settle().await;
    assert!(posts.log().is_empty());

    // send1 is in flight, send2 waits and is stopped, send3 waits behind both.
    let (finish, held) = gate();
    *posts.hold.lock() = held.lock().take();
    let (stop1, stop2) = (Abort::new(), Abort::new());
    let send = |name: &'static str, signal: Option<Signal>| {
        let display = display.clone();
        tokio::spawn(async move { display.send(vec![text(name)], signal, None).await })
    };
    let first = send("first", Some(stop1.signal()));
    for _ in 0..500 {
        if !posts.log().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let dropped = send("dropped", Some(stop2.signal()));
    let third = send("third", None);
    settle().await;
    assert_eq!(posts.active.load(Ordering::SeqCst), 1);
    stop2.abort(Error::new("The operation was aborted."));
    assert!(tokio::time::timeout(Duration::from_secs(2), dropped).await.expect("ends at once").expect("task").is_err());
    stop1.abort(Error::new("The operation was aborted."));
    assert!(tokio::time::timeout(Duration::from_secs(2), first).await.expect("ends at once").expect("task").is_err());
    settle().await;
    assert_eq!(posts.log(), ["first"], "the third send waits until the first one's injector has finished");
    let _ = finish.send(Err(Error::new("late inject error")));
    tokio::time::timeout(Duration::from_secs(2), third).await.expect("goes on").expect("task").expect("sent");
    assert_eq!(posts.log(), ["first", "third"]);
    assert_eq!(posts.most.load(Ordering::SeqCst), 1);

    // The session's own stop closes the display for good.
    session.abort(Error::new("The operation was aborted."));
    assert!(display.capture(None).await.is_err());
    assert!(display.send(vec![json!({"type": "click", "x": 0.5, "y": 0.5})], None, None).await.is_err());
    display.close().await;
    display.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_refuses_later_calls_and_posts_nothing_in_the_background() {
    let (stand, posts) = (Arc::new(Stand::default()), Arc::new(Posts::default()));
    let display = open(&stand, &posts, None).await.expect("a display");
    display.send(vec![json!({"type": "down", "x": 0.3, "y": 0.4})], None, None).await.expect("sent");
    display.close().await;
    display.close().await;
    let error = display.capture(None).await.err().unwrap_or_else(|| panic!("closed"));
    assert!(error.message().to_lowercase().contains("closed"), "{}", error.message());
    let error = display.send(vec![json!({"type": "up", "x": 0.3, "y": 0.4})], None, None).await.err().unwrap_or_else(|| panic!("closed"));
    assert!(error.message().to_lowercase().contains("closed"), "{}", error.message());
    settle().await;
    assert_eq!(posts.log().len(), 1, "close() must not trigger background sends");
}

#[tokio::test]
async fn a_picture_that_is_not_a_jpeg_and_a_display_that_is_not_there_are_refused() {
    struct Bad(Vec<u8>, Vec<Value>);
    impl Screen for Bad {
        fn platform(&self) -> String {
            "darwin".into()
        }
        fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
            let shown = self.1.clone();
            Box::pin(async move { Ok(shown) })
        }
        fn capture(&self, _: &str, _: u32, _: u8) -> BoxFuture<Result<Shot>> {
            let jpeg = self.0.clone();
            Box::pin(async move { Ok(Shot { jpeg, width: Some(640.0), height: Some(400.0) }) })
        }
        fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
            Some(Box::pin(async { Ok(json!({"screenRecording": true, "accessibility": true})) }))
        }
    }
    let posts = Arc::new(Posts::default());
    let shown = vec![json!({"id": "1", "width": 1440, "height": 900, "primary": true})];
    let bad = open_computer_display(
        surface(Arc::new(Bad(b"not a jpeg".to_vec(), shown.clone()))),
        OpenOptions { inject: Some(posts.clone()), ..OpenOptions::default() },
    )
    .await;
    let display = match bad {
        Ok(display) => display,
        Err(_) => return,
    };
    assert!(display.capture(None).await.is_err());
    let none =
        open_computer_display(surface(Arc::new(Bad(VALID_JPEG.to_vec(), Vec::new()))), OpenOptions { inject: Some(posts), ..OpenOptions::default() }).await;
    assert!(none.is_err());
}
