//! What the screen must do whatever else happens, one rule to a test: a device that lost its right to the screen sees and does nothing
//! more; input goes in order and a held button is let go; a capture stops when the last viewer leaves; and nothing runs while nobody looks.
//! Time is the test's own (paused), so a second is a second without waiting for it. The last five tests are ports of
//! `desktop/test/screenshare.test.mjs`.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Value, json};
use bk_screen::{MOTION_QUALITY, MOTION_SETTLE_MS, Pressure, Screen, ScreenConfig, ScreenHost, VIEWER_MS};
use common::*;
use tokio::{task::JoinHandle, time::Instant};

type Fixture = (Arc<ScriptedCapture>, Arc<TestHost>, Arc<RecordingInjector>, Screen);

fn fixture(mode: &str) -> Fixture {
    let source = Arc::new(ScriptedCapture::two());
    *source.default_shot.lock() = shot(1);
    let host = TestHost::new(mode, Some(source.clone()));
    let injector = RecordingInjector::new();
    let screen = screen_with(&host, &injector);
    (source, host, injector, screen)
}

fn frame_task(screen: &Screen, device: &str, options: Value) -> JoinHandle<Result<Value, Error>> {
    let (screen, device) = (screen.clone(), device.to_owned());
    tokio::spawn(async move { screen.frame(&device, &options, None, "http").await })
}

async fn frame(screen: &Screen, device: &str, options: Value) -> Result<Value, Error> {
    screen.frame(device, &options, None, "http").await
}

fn click(x: f64, y: f64) -> Value {
    json!([{ "type": "click", "x": x, "y": y }])
}

fn down(x: f64, y: f64) -> Value {
    json!([{ "type": "down", "x": x, "y": y }])
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

fn message(result: Result<Value, Error>) -> String {
    result.err().map(|error| error.message().to_owned()).unwrap_or_else(|| "no error".into())
}

#[tokio::test(start_paused = true)]
async fn a_device_that_is_not_paired_sees_and_does_nothing() {
    let (source, host, injector, screen) = fixture("control");
    host.unpair("phone");
    assert_eq!(message(frame(&screen, "phone", json!({})).await), "This phone isn't paired.");
    assert_eq!(screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.err().unwrap().message(), "This phone isn't paired.");
    let id = "01234567-89ab-cdef-0123-456789abcdef";
    let formats = json!({ "mimeTypes": ["video/webm; codecs=\"vp8\""] });
    assert_eq!(screen.open_video("phone", &json!(id), &formats).await.err().unwrap().message(), "This phone isn't paired.");
    assert_eq!(screen.read_video("phone", &json!(id), &json!(0)).await.err().unwrap().message(), "This phone isn't paired.");
    assert!(source.asked.lock().is_empty() && source.recordings.lock().is_empty());
    assert_eq!(injector.begun(), 0);
    assert!(host.emitted.lock().is_empty() && screen.viewers().is_empty(), "an unpaired phone is never a viewer");
}

#[tokio::test(start_paused = true)]
async fn a_device_that_loses_its_right_during_a_capture_gets_no_picture() {
    for (how, sentence) in [
        ("unpair", "This phone isn't paired."),
        ("off", "Screen sharing is off. Turn it on in the app on your computer."),
        ("forget", "Screen viewing stopped."),
    ] {
        for capture_ms in [100u64, 2000] {
            let (source, host, _injector, screen) = fixture("view");
            *source.delay.lock() = Duration::from_millis(capture_ms);
            let task = frame_task(&screen, "phone", json!({ "wait": false }));
            tokio::time::sleep(Duration::from_millis(50)).await;
            match how {
                "unpair" => host.unpair("phone"),
                "off" => {
                    host.set_mode("off");
                    screen.mode_changed();
                }
                _ => screen.forget("phone"),
            }
            let answer = task.await.unwrap();
            assert_eq!(message(answer), sentence, "{how} after {capture_ms} ms");
            // The host tells the screen when it takes a right away (`forget`); until then the lease runs out by itself, and nothing is sent.
            tokio::time::sleep(Duration::from_secs(10)).await;
            assert!(screen.viewers().is_empty(), "{how}: nobody is left looking");
            assert_eq!(source.asked.lock().len(), 1, "{how}: nothing is captured for them afterwards");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_waiting_phone_that_is_unpaired_is_told_within_a_poll() {
    let (source, host, _injector, screen) = fixture("view");
    let first = frame(&screen, "phone", json!({})).await.unwrap();
    let waiting = frame_task(&screen, "phone", json!({ "after": first["seq"] }));
    tokio::time::sleep(Duration::from_millis(100)).await;
    host.unpair("phone");
    let began = Instant::now();
    assert_eq!(message(waiting.await.unwrap()), "This phone isn't paired.");
    assert!(began.elapsed() <= Duration::from_millis(300), "told after {:?}", began.elapsed());
    let captured = source.asked.lock().len();
    tokio::time::sleep(Duration::from_secs(20)).await;
    assert_eq!(source.asked.lock().len(), captured);
}

#[tokio::test(start_paused = true)]
async fn input_that_is_posting_when_the_device_loses_its_right_lets_go_at_once() {
    let (_source, host, injector, screen) = fixture("control");
    *injector.posted.delay.lock() = Duration::from_millis(500);
    let posting = screen.input("phone", &json!("1"), &down(0.3, 0.4));
    let task = tokio::spawn(posting);
    tokio::time::sleep(Duration::from_millis(100)).await;
    host.unpair("phone");
    task.await.unwrap().unwrap();
    assert_eq!(injector.kinds(), ["down", "up"]);
    assert!(injector.posted.ended.lock()[1].release);
    // Nothing more is posted for it.
    assert_eq!(screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.err().unwrap().message(), "This phone isn't paired.");
    assert_eq!(injector.ended(), 2);
}

#[tokio::test(start_paused = true)]
async fn input_is_posted_one_at_a_time_in_the_order_it_was_asked() {
    let (_source, _host, injector, screen) = fixture("control");
    *injector.posted.delay.lock() = Duration::from_millis(100);
    // The place in the queue is taken when `input` is called, so polling the futures in another order changes nothing.
    let first = screen.input("phone", &json!("1"), &click(0.1, 0.5));
    let second = screen.input("phone", &json!("1"), &click(0.2, 0.5));
    let third = screen.input("phone", &json!("1"), &click(0.3, 0.5));
    let began = Instant::now();
    let (c, b, a) = tokio::join!(third, second, first);
    assert!(a.is_ok() && b.is_ok() && c.is_ok());
    let order: Vec<f64> = injector.posted.ended.lock().iter().map(|job| job.events[0].at().unwrap().0).collect();
    assert_eq!(order, [0.1, 0.2, 0.3]);
    assert!(began.elapsed() >= Duration::from_millis(300), "one after the other, not together: {:?}", began.elapsed());
}

#[tokio::test(start_paused = true)]
async fn the_ninth_waiting_input_is_refused() {
    let (_source, _host, injector, screen) = fixture("control");
    *injector.posted.delay.lock() = Duration::from_secs(1);
    let waiting: Vec<_> = (0..8).map(|at| screen.input("phone", &json!("1"), &click(f64::from(at) / 10.0, 0.5))).collect();
    let ninth = screen.input("phone", &json!("1"), &click(0.9, 0.5));
    assert_eq!(ninth.await.err().unwrap().message(), "Too many actions are waiting. Try again in a moment.");
    for done in futures_util::future::join_all(waiting).await {
        done.unwrap();
    }
    assert_eq!(injector.ended(), 8);
    // The queue is free again.
    screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.unwrap();
}

#[derive(Clone, Copy, Debug)]
enum Leave {
    Stop,
    Forget,
    Lease,
    ModeView,
    ModeOff,
    StopAll,
    Dispose,
}

#[tokio::test(start_paused = true)]
async fn a_held_button_is_let_go_when_the_viewer_leaves() {
    for how in [Leave::Stop, Leave::Forget, Leave::Lease, Leave::ModeView, Leave::ModeOff, Leave::StopAll, Leave::Dispose] {
        let (_source, host, injector, screen) = fixture("control");
        frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
        screen.input("phone", &json!("1"), &down(0.3, 0.4)).await.unwrap();
        assert_eq!(injector.kinds(), ["down"], "{how:?}");
        match how {
            Leave::Stop => screen.stop("phone"),
            Leave::Forget => screen.forget("phone"),
            Leave::Lease => tokio::time::sleep(Duration::from_millis(VIEWER_MS + 100)).await,
            Leave::ModeView => {
                host.set_mode("view");
                screen.mode_changed();
            }
            Leave::ModeOff => {
                host.set_mode("off");
                screen.mode_changed();
            }
            Leave::StopAll => screen.stop_all(),
            Leave::Dispose => screen.dispose(),
        }
        settle().await;
        assert_eq!(injector.kinds(), ["down", "up"], "{how:?}");
        let up = injector.posted.ended.lock()[1].clone();
        assert!(up.release, "{how:?}: only the button is let go");
        assert_eq!(up.events[0].at(), Some((0.3, 0.4)), "{how:?}: where it was held");
        // It is not held any more: a move is a move, not a drag.
        if !matches!(how, Leave::ModeView | Leave::ModeOff) {
            screen.input("phone", &json!("1"), &json!([{ "type": "move", "x": 0.5, "y": 0.5 }])).await.unwrap();
            assert!(injector.posted_json().last().unwrap()[0].get("drag").is_none(), "{how:?}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn another_phones_button_is_not_let_go() {
    let (_source, _host, injector, screen) = fixture("control");
    frame(&screen, "one", json!({ "wait": false })).await.unwrap();
    frame(&screen, "two", json!({ "wait": false })).await.unwrap();
    screen.input("one", &json!("1"), &down(0.3, 0.4)).await.unwrap();
    screen.stop("two");
    settle().await;
    assert_eq!(injector.kinds(), ["down"], "two never held anything");
    screen.stop("one");
    settle().await;
    assert_eq!(injector.kinds(), ["down", "up"]);
}

#[tokio::test(start_paused = true)]
async fn a_capture_stops_within_a_second_of_the_last_viewer() {
    let (source, _host, _injector, screen) = fixture("view");
    *source.delay.lock() = Duration::from_secs(60);
    let one = frame_task(&screen, "one", json!({ "wait": false }));
    let two = frame_task(&screen, "two", json!({ "wait": false }));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!((source.asked.lock().len(), source.counts.running()), (1, 1), "both share one capture");
    screen.stop("one");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(message(one.await.unwrap()), "Screen viewing stopped.");
    assert_eq!(source.counts.running(), 1, "the other viewer still waits for it");
    screen.stop("two");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(message(two.await.unwrap()), "Screen viewing stopped.");
    assert_eq!((source.counts.running(), source.counts.dropped.load(std::sync::atomic::Ordering::SeqCst)), (0, 1), "the tool was stopped");
}

#[tokio::test(start_paused = true)]
async fn a_connection_that_ends_stops_its_capture() {
    let (source, _host, _injector, screen) = fixture("view");
    *source.delay.lock() = Duration::from_secs(60);
    let gone = tokio_util::sync::CancellationToken::new();
    let task = {
        let (screen, gone) = (screen.clone(), gone.clone());
        tokio::spawn(async move { screen.frame("phone", &json!({ "wait": false }), Some(&gone), "peer").await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(source.counts.running(), 1);
    gone.cancel();
    assert_eq!(message(task.await.unwrap()), "Screen viewing stopped.");
    assert_eq!(source.counts.running(), 0);
}

#[tokio::test(start_paused = true)]
async fn nothing_runs_while_nobody_looks() {
    let baseline = tokio::runtime::Handle::current().metrics().num_alive_tasks();
    let (source, host, injector, screen) = fixture("control");
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), baseline, "a screen with no viewer has no task");
    frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
    screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.unwrap();
    assert_eq!(screen.viewers().len(), 1);
    tokio::time::sleep(Duration::from_millis(VIEWER_MS + 500)).await;
    assert!(screen.viewers().is_empty(), "the lease passed");
    assert_eq!(*host.emitted.lock(), [("phone".to_owned(), true), ("phone".to_owned(), false)]);
    let (asked, posted) = (source.asked.lock().len(), injector.begun());
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!((source.asked.lock().len(), injector.begun()), (asked, posted), "no capture, no post");
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), baseline, "and no task is left");
    // The same after a stop.
    frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
    screen.stop("phone");
    settle().await;
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), baseline);
    drop(host);
}

#[tokio::test(start_paused = true)]
async fn asking_again_within_the_lease_keeps_one_viewer() {
    let (_source, host, _injector, screen) = fixture("view");
    frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(screen.viewers().len(), 1, "6 seconds after the first, 3 after the second");
    assert_eq!(*host.emitted.lock(), [("phone".to_owned(), true)], "one start for two asks");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(screen.viewers().is_empty());
    assert_eq!(*host.emitted.lock(), [("phone".to_owned(), true), ("phone".to_owned(), false)]);
}

#[tokio::test(start_paused = true)]
async fn the_screen_is_told_nothing_new_when_the_picture_has_not_changed() {
    let (source, _host, _injector, screen) = fixture("view");
    let first = frame(&screen, "phone", json!({})).await.unwrap();
    assert!(first["jpeg"].is_string());
    let same = frame(&screen, "phone", json!({ "after": first["seq"], "wait": false })).await.unwrap();
    assert_eq!(same, json!({ "seq": first["seq"], "display": "1", "width": 640, "height": 480 }));
    source.set_fill(9);
    let changed = frame(&screen, "phone", json!({ "after": first["seq"], "wait": false })).await.unwrap();
    assert!(changed["jpeg"].is_string() && changed["seq"].as_i64() == Some(first["seq"].as_i64().unwrap() + 1));
}

#[tokio::test(start_paused = true)]
async fn pictures_get_smaller_under_pressure_and_a_congested_route_is_waited_out() {
    let (source, host, _injector, screen) = fixture("view");
    let ask = |width: u32, quality: u32| json!({ "maxWidth": width, "quality": quality, "wait": false });
    frame(&screen, "phone", ask(1280, 60)).await.unwrap();
    *host.pressure.lock() = Pressure::from_level(0.4);
    frame(&screen, "phone", ask(1280, 60)).await.unwrap();
    frame(&screen, "phone", ask(480, 30)).await.unwrap();
    *host.pressure.lock() = Pressure::from_level(0.6);
    frame(&screen, "phone", ask(1920, 85)).await.unwrap();
    *host.pressure.lock() = Pressure { level: 0.7, congested: true };
    let began = Instant::now();
    frame(&screen, "phone", ask(1280, 60)).await.unwrap();
    assert!(began.elapsed() >= Duration::from_millis(350), "a first picture waits for the route to clear, then goes: {:?}", began.elapsed());
    frame(&screen, "phone", ask(480, 30)).await.unwrap();
    let asked: Vec<(u32, u32)> = source.asked.lock().iter().map(|request| (request.max_width, request.quality)).collect();
    assert_eq!(asked, [(1280, 60), (960, 44), (480, 30), (960, 44), (640, 34), (480, 30)]);
}

#[tokio::test(start_paused = true)]
async fn a_congested_route_is_not_asked_for_a_refresh() {
    let (source, host, _injector, screen) = fixture("view");
    let first = frame(&screen, "phone", json!({ "wait": false })).await.unwrap();
    *host.pressure.lock() = Pressure { level: 0.9, congested: true };
    let began = Instant::now();
    let answer = frame(&screen, "phone", json!({ "after": first["seq"] })).await.unwrap();
    assert!(answer.get("jpeg").is_none() && answer["seq"] == first["seq"]);
    assert!(began.elapsed() <= Duration::from_millis(400), "{:?}", began.elapsed());
    assert_eq!(source.asked.lock().len(), 1, "nothing was captured for it");
    // The route clears while it waits: the picture is taken at the normal size.
    let waiting = frame_task(&screen, "phone", json!({ "wait": false, "quality": 80 }));
    tokio::time::sleep(Duration::from_millis(120)).await;
    *host.pressure.lock() = Pressure::default();
    waiting.await.unwrap().unwrap();
    assert_eq!(source.qualities(), [60, 80]);
}

#[tokio::test(start_paused = true)]
async fn the_bots_picture_is_shown_when_the_computer_has_no_screen_to_show() {
    let host = TestHost::new("view", None);
    let injector = RecordingInjector::new();
    let screen = screen_with(&host, &injector);
    assert_eq!(message(frame(&screen, "phone", json!({})).await), "Viewing the screen isn't available in this app yet.");
    let marker = screen
        .note_bot_activity(
            &json!({ "action": "click", "summary": "Opened the page" }),
            Some(bk_screen::BotFrame { jpeg: jpeg(300, 200, 5), width: 0, height: 0 }),
        )
        .unwrap();
    let answer = frame(&screen, "phone", json!({})).await.unwrap();
    assert_eq!((answer["width"].as_u64(), answer["height"].as_u64(), answer["activity"]["summary"].as_str()), (Some(300), Some(200), Some("Opened the page")));
    assert_eq!(answer["seq"], marker["seq"]);
    let again = frame(&screen, "phone", json!({ "after": answer["seq"] })).await.unwrap();
    assert!(again.get("jpeg").is_none());
    tokio::time::sleep(Duration::from_secs(21)).await;
    assert_eq!(message(frame(&screen, "phone", json!({})).await), "Viewing the screen isn't available in this app yet.");
    assert!(screen.recent_activity().is_none(), "a marker is only shown for 20 seconds");
}

// ---- Ports of desktop/test/screenshare.test.mjs ----

#[tokio::test(start_paused = true)]
async fn stopping_during_a_capture_cancels_that_viewers_wait_even_when_the_same_phone_opens_it_again() {
    let (source, _host, _injector, screen) = fixture("view");
    // A real capture takes time; one that is already done when the second ask comes could not be shared.
    *source.delay.lock() = Duration::from_millis(10);
    let (first, shared) = tokio::join!(frame(&screen, "phone", json!({})), frame(&screen, "phone", json!({})));
    *source.delay.lock() = Duration::ZERO;
    let first = first.unwrap();
    assert!(first["jpeg"].is_string() && shared.unwrap()["jpeg"].is_string());
    assert_eq!(source.asked.lock().len(), 1, "two asks at once share one capture");
    *source.delay.lock() = Duration::from_secs(5);
    let old = frame_task(&screen, "phone", json!({ "after": first["seq"] }));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(source.counts.running(), 1);
    screen.stop("phone");
    *source.delay.lock() = Duration::ZERO;
    let reopened = frame_task(&screen, "phone", json!({}));
    assert!(message(old.await.unwrap()).contains("stopped"));
    assert!(reopened.await.unwrap().unwrap()["jpeg"].is_string());
    assert!(source.asked.lock().len() <= 3, "the old long poll never captured again");
}

#[tokio::test(start_paused = true)]
async fn leaving_while_a_drag_is_being_posted_releases_its_button_and_discards_queued_input() {
    let (_source, _host, injector, screen) = fixture("control");
    *injector.posted.delay.lock() = Duration::from_secs(1);
    let posting = tokio::spawn(screen.input("phone", &json!("1"), &down(0.3, 0.4)));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(injector.begun(), 1);
    let queued = tokio::spawn(screen.input("phone", &json!("1"), &json!([{ "type": "text", "text": "late" }])));
    screen.stop("phone");
    posting.await.unwrap().unwrap();
    assert!(queued.await.unwrap().err().unwrap().message().contains("stopped"));
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(injector.kinds(), ["down", "up"]);
    screen.input("phone", &json!("1"), &json!([{ "type": "move", "x": 0.5, "y": 0.5 }])).await.unwrap();
    assert!(injector.posted_json().last().unwrap()[0].get("drag").is_none(), "nothing is held");
}

#[tokio::test(start_paused = true)]
async fn a_pane_and_a_full_viewer_on_the_same_display_keep_independent_unchanged_frame_cursors() {
    let (source, _host, _injector, screen) = fixture("view");
    // The picture depends on the width asked for, as a real one does.
    for _ in 0..4 {
        source.shots.lock().push_back(Ok(shot(1)));
    }
    let pane = frame(&screen, "one", json!({ "maxWidth": 640 })).await.unwrap();
    source.shots.lock().clear();
    source.shots.lock().push_back(Ok(shot(2)));
    let full = frame(&screen, "two", json!({ "maxWidth": 1280 })).await.unwrap();
    assert_ne!(pane["seq"], full["seq"]);
    source.shots.lock().push_back(Ok(shot(1)));
    assert!(frame(&screen, "one", json!({ "maxWidth": 640, "after": pane["seq"], "wait": false })).await.unwrap().get("jpeg").is_none());
    source.shots.lock().push_back(Ok(shot(2)));
    assert!(frame(&screen, "two", json!({ "maxWidth": 1280, "after": full["seq"], "wait": false })).await.unwrap().get("jpeg").is_none());
}

#[tokio::test(start_paused = true)]
async fn static_screen_capture_backs_off_instead_of_recapturing_every_300ms_and_resets_on_change() {
    let (source, _host, _injector, screen) = fixture("control");
    let first = frame(&screen, "phone", json!({})).await.unwrap();

    // One full wait of 1500 ms on a screen that does not change must not capture five or six times.
    let before = source.asked.lock().len();
    let began = Instant::now();
    let unchanged = frame(&screen, "phone", json!({ "after": first["seq"] })).await.unwrap();
    assert!(unchanged.get("jpeg").is_none());
    assert!(began.elapsed() >= Duration::from_millis(1500));
    let captures = source.asked.lock().len() - before;
    assert!(captures <= 3, "expected at most 3 captures during a static wait, got {captures}");

    // The more it stays the same the less often it is looked at, up to once in 1500 ms.
    for _ in 0..3 {
        frame(&screen, "phone", json!({ "after": first["seq"] })).await.unwrap();
    }
    let before = source.asked.lock().len();
    frame(&screen, "phone", json!({ "after": first["seq"] })).await.unwrap();
    assert!(source.asked.lock().len() - before <= 2, "a backed-off wait captures once, then once more at its end");

    // Input on a backed-off display shows within about one poll, not after the backed-off 1500 ms.
    let began = Instant::now();
    let waiting = frame_task(&screen, "phone", json!({ "after": first["seq"] }));
    tokio::time::sleep(Duration::from_millis(50)).await;
    source.set_fill(3);
    screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.unwrap();
    let after_input = waiting.await.unwrap().unwrap();
    assert!(after_input["jpeg"].is_string(), "the change after input is sent");
    assert!(began.elapsed() < Duration::from_millis(900), "took {:?}", began.elapsed());

    // And when the display changes by itself the next look is after 300 ms again.
    source.set_fill(2);
    let changed = frame(&screen, "phone", json!({ "after": first["seq"], "wait": false })).await.unwrap();
    assert!(changed["jpeg"].is_string());
    let before = source.asked.lock().len();
    frame(&screen, "phone", json!({ "after": changed["seq"] })).await.unwrap();
    let captures = source.asked.lock().len() - before;
    assert!((3..=5).contains(&captures), "a fresh wait looks every 300 ms and then slows: {captures}");
}

#[tokio::test(start_paused = true)]
async fn while_a_phone_scrolls_or_drags_frames_are_taken_at_a_lower_quality_until_input_settles() {
    let (source, _host, _injector, screen) = fixture("control");
    let ask = |quality: u32| json!({ "quality": quality, "wait": false });
    frame(&screen, "phone", ask(80)).await.unwrap();
    screen.input("phone", &json!("1"), &json!([{ "type": "scroll", "x": 0.5, "y": 0.5, "dx": 0, "dy": 120 }])).await.unwrap();
    frame(&screen, "phone", ask(80)).await.unwrap();
    frame(&screen, "phone", ask(40)).await.unwrap();
    tokio::time::sleep(Duration::from_millis(MOTION_SETTLE_MS + 20)).await;
    frame(&screen, "phone", ask(80)).await.unwrap();
    // A click is not motion: quality stays as asked.
    screen.input("phone", &json!("1"), &click(0.5, 0.5)).await.unwrap();
    frame(&screen, "phone", ask(80)).await.unwrap();
    assert_eq!(source.qualities(), [80, MOTION_QUALITY, 40, 80, 80]);
}

#[tokio::test(start_paused = true)]
async fn a_drag_is_motion_too() {
    let (source, _host, _injector, screen) = fixture("control");
    screen.input("phone", &json!("1"), &down(0.2, 0.2)).await.unwrap();
    frame(&screen, "phone", json!({ "quality": 80, "wait": false })).await.unwrap();
    assert_eq!(source.qualities(), [80], "pressing is not moving");
    screen.input("phone", &json!("1"), &json!([{ "type": "move", "x": 0.4, "y": 0.4 }])).await.unwrap();
    frame(&screen, "phone", json!({ "quality": 80, "wait": false })).await.unwrap();
    assert_eq!(source.qualities(), [80, MOTION_QUALITY]);
}

#[test]
fn the_screen_can_be_built_for_the_platform_it_runs_on() {
    let config = ScreenConfig::for_platform("linux", Vec::new());
    assert_eq!((config.platform.as_str(), config.idle, config.fallback.is_none()), ("linux", Duration::from_millis(VIEWER_MS), true));
    let host: Arc<dyn ScreenHost> = TestHost::new("off", None);
    assert_eq!(host.mode(), "off");
}
