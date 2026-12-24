//! The pieces under the screen, each against stand-ins for what it talks to: the video queue, the desktop window's messages, macOS's own
//! tools, and the three injectors with tools that note what they were asked. Nothing here reaches a real screen, mouse or keyboard.
//!
//! The tools that are played here are shell scripts, as on macOS.

#![cfg(unix)]

mod common;

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Result, Value, json};
use bk_core::BoxFuture;
use bk_linkextras::{AVC_42, VideoMedia};
use bk_screen::{
    Bounds, Capture, Display, Event, Features, Inject, InjectJob, InputTools, MAC_SCRIPT, MacScreen, MacTools, NEED_ACCESSIBILITY, NEED_RECORDING, Permission,
    Pointer, Recording, ScreenVideo, ShellCapture, ShellLink, WIN_SCRIPT, injector_for,
};
use common::*;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

// ---- The video queue ----

fn stream() -> (Arc<ScreenVideo>, bk_screen::Opening, CancellationToken, Arc<AtomicUsize>) {
    let stop = CancellationToken::new();
    let disposed = Arc::new(AtomicUsize::new(0));
    let counted = disposed.clone();
    let (video, opening) = ScreenVideo::new(stop.clone(), move || {
        counted.fetch_add(1, Ordering::SeqCst);
    });
    (video, opening, stop, disposed)
}

async fn read(media: &Arc<dyn VideoMedia>) -> Result<Vec<u8>> {
    media.read().await
}

#[tokio::test(start_paused = true)]
async fn video_opens_at_the_first_bytes_and_is_read_in_pieces() {
    let (video, opening, _stop, _disposed) = stream();
    video.push(AVC_42, Vec::new());
    video.push(AVC_42, vec![7; 600 * 1024]);
    let media = opening.await.unwrap().unwrap();
    assert_eq!(media.mime_type(), AVC_42);
    let sizes = [read(&media).await.unwrap().len(), read(&media).await.unwrap().len(), read(&media).await.unwrap().len()];
    assert_eq!(sizes, [256 * 1024, 256 * 1024, 88 * 1024], "pieces of at most 256 KiB, nothing lost");
}

#[tokio::test(start_paused = true)]
async fn video_that_nobody_reads_ends_instead_of_filling_memory() {
    let (video, opening, _stop, disposed) = stream();
    video.push(AVC_42, vec![1; 1536 * 1024]);
    let media = opening.await.unwrap().unwrap();
    video.push(AVC_42, vec![1; 1024 * 1024]);
    assert_eq!(read(&media).await.err().unwrap().message(), "The screen video fell behind.");
    assert_eq!(disposed.load(Ordering::SeqCst), 1, "the encoder was told to stop");
}

#[tokio::test(start_paused = true)]
async fn video_that_falls_three_seconds_behind_ends() {
    let (video, opening, _stop, disposed) = stream();
    video.push(AVC_42, vec![1; 10]);
    let media = opening.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(3100)).await;
    assert_eq!(read(&media).await.err().unwrap().message(), "The screen video fell behind.", "a read of old bytes ends it");
    assert_eq!(disposed.load(Ordering::SeqCst), 1);

    let (video, opening, _stop, _disposed) = stream();
    video.push(AVC_42, vec![1; 10]);
    let media = opening.await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(3100)).await;
    video.push(AVC_42, vec![2; 10]);
    assert_eq!(read(&media).await.err().unwrap().message(), "The screen video fell behind.", "so does a push on top of them");
}

#[tokio::test(start_paused = true)]
async fn video_with_no_bytes_in_twelve_seconds_never_opened() {
    let (_video, opening, _stop, disposed) = stream();
    assert_eq!(opening.await.unwrap().err().unwrap().message(), "The desktop video encoder didn't start.");
    assert_eq!(disposed.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn one_read_waits_at_a_time() {
    let (video, opening, _stop, _disposed) = stream();
    video.push(AVC_42, vec![1; 4]);
    let media = opening.await.unwrap().unwrap();
    assert_eq!(read(&media).await.unwrap(), [1; 4]);
    let first = {
        let media = media.clone();
        tokio::spawn(async move { media.read().await })
    };
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(read(&media).await.err().unwrap().message(), "A screen video read is already waiting.");
    video.push(AVC_42, vec![9; 3]);
    assert_eq!(first.await.unwrap().unwrap(), [9; 3], "the first read is the one that gets the bytes");
}

#[tokio::test(start_paused = true)]
async fn video_stops_once_when_closed_or_told_to_stop_and_leaves_no_task() {
    let baseline = tokio::runtime::Handle::current().metrics().num_alive_tasks();
    let (video, opening, stop, disposed) = stream();
    video.push(AVC_42, vec![1; 4]);
    let media = opening.await.unwrap().unwrap();
    let waiting = {
        let media = media.clone();
        tokio::spawn(async move {
            let _ = media.read().await;
            media.read().await
        })
    };
    tokio::time::sleep(Duration::from_millis(10)).await;
    stop.cancel();
    assert_eq!(waiting.await.unwrap().err().unwrap().message(), "Screen video stopped.");
    media.close();
    media.close();
    assert_eq!(disposed.load(Ordering::SeqCst), 1);
    tokio::time::sleep(Duration::from_millis(10)).await;
    drop((video, media));
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), baseline);

    // Closed without the token: the task that waited for it goes too.
    let (video, opening, _stop, disposed) = stream();
    video.push(AVC_42, vec![1; 4]);
    let media = opening.await.unwrap().unwrap();
    media.close();
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(disposed.load(Ordering::SeqCst), 1);
    assert_eq!(tokio::runtime::Handle::current().metrics().num_alive_tasks(), baseline);
}

// ---- The desktop window over messages ----

#[derive(Default)]
struct Link {
    sent: Mutex<Vec<Value>>,
    answers: Mutex<HashMap<String, std::result::Result<Value, String>>>,
}

impl Link {
    fn answer(&self, op: &str, value: Value) {
        self.answers.lock().insert(op.into(), Ok(value));
    }

    fn fail(&self, op: &str, sentence: &str) {
        self.answers.lock().insert(op.into(), Err(sentence.into()));
    }

    fn ops(&self) -> Vec<String> {
        self.sent.lock().iter().map(|message| message["op"].as_str().unwrap().to_owned()).collect()
    }
}

impl ShellLink for Link {
    fn request(&self, message: Value) -> BoxFuture<Result<Value>> {
        let answer = self.answers.lock().get(message["op"].as_str().unwrap_or_default()).cloned();
        self.sent.lock().push(message);
        Box::pin(async move {
            match answer {
                Some(Ok(value)) => Ok(value),
                Some(Err(sentence)) => Err(Error::coded("failure", sentence)),
                None => Err(Error::new("nothing answers that")),
            }
        })
    }
}

#[tokio::test(start_paused = true)]
async fn the_desktop_window_is_asked_in_its_own_words() {
    let link = Arc::new(Link::default());
    let capture = ShellCapture::new(link.clone(), Features { video: true, pointer: true, super_key: true, permissions: true });

    link.answer(
        "displays",
        json!({ "displays": [
            { "id": 1, "label": "Studio", "width": 2560, "height": 1440, "primary": true, "bounds": { "x": 0, "y": 0, "width": 2560, "height": 1440 } },
            { "id": "2", "width": 800, "height": 600, "bounds": { "x": 2560, "y": 100, "width": 800, "height": 600 } },
            { "id": "3" },
        ] }),
    );
    let displays = capture.sources().await.unwrap();
    let shown: Vec<Value> = displays.iter().map(Display::to_json).collect();
    assert_eq!(
        shown,
        [
            json!({ "id": "1", "label": "Studio", "width": 2560, "height": 1440, "primary": true }),
            json!({ "id": "2", "label": "Display 2", "width": 800, "height": 600, "primary": false }),
            json!({ "id": "3", "label": "Display 3", "width": 0, "height": 0, "primary": false }),
        ]
    );
    assert_eq!(capture.input_bounds("2").unwrap(), Some(Bounds { x: 2560, y: 100, width: 800, height: 600 }));
    assert_eq!(capture.input_bounds("3").unwrap(), None, "a display with no bounds has none");

    link.answer("capture", json!({ "jpeg": STANDARD.encode(jpeg(10, 20, 0)), "width": 10, "height": 20 }));
    let shot = capture.frame(bk_screen::FrameRequest { display: "2".into(), max_width: 800, quality: 55 }).await.unwrap();
    assert_eq!((shot.jpeg, shot.width, shot.height), (jpeg(10, 20, 0), 10, 20));
    assert_eq!(link.sent.lock().last().unwrap(), &json!({ "op": "capture", "display": "2", "maxWidth": 800, "quality": 55 }));
    link.answer("capture", json!({ "width": 1 }));
    assert_eq!(
        capture.frame(bk_screen::FrameRequest { display: "1".into(), max_width: 1, quality: 1 }).await.err().unwrap().message(),
        "The screen couldn't be captured."
    );

    link.answer("permissions", json!({ "screenRecording": false, "accessibility": true }));
    let permissions = capture.permissions().await.unwrap();
    assert_eq!((permissions.screen_recording, permissions.accessibility), (Some(false), Some(true)));
    link.answer("permissions", json!({}));
    let permissions = capture.permissions().await.unwrap();
    assert_eq!((permissions.screen_recording, permissions.accessibility), (None, None), "what it doesn't say is not known");

    link.answer("pointer", json!({ "display": "1", "x": 0.25, "y": 0.5 }));
    let at = capture.pointer().await.unwrap();
    assert_eq!((at.display.as_str(), at.x, at.y), ("1", 0.25, 0.5));
    link.answer("pointer", Value::Null);
    assert!(capture.pointer().await.is_none());

    link.answer("granted", json!({ "system": true, "screenRecording": false, "accessibility": true }));
    assert_eq!(capture.granted().await.to_json(), json!({ "system": true, "screenRecording": false, "accessibility": true }));
    link.answer("request", json!({ "system": true, "screenRecording": true, "accessibility": false }));
    assert_eq!(capture.request(Permission::Accessibility).await.unwrap().to_json(), json!({ "system": true, "screenRecording": true, "accessibility": false }));
    assert_eq!(link.sent.lock().last().unwrap(), &json!({ "op": "request", "permission": "accessibility" }));
    link.fail("request", "No.");
    assert_eq!(capture.request(Permission::ScreenRecording).await.err().unwrap().message(), "No.");
    link.fail("granted", "gone");
    assert_eq!(
        capture.granted().await.to_json(),
        json!({ "system": false, "screenRecording": true, "accessibility": true }),
        "a window that can't say is trusted"
    );
    assert!(capture.can_record() && capture.has_pointer() && capture.super_key() && capture.knows_permissions());
}

#[tokio::test(start_paused = true)]
async fn a_window_that_cannot_say_does_not_get_asked() {
    let link = Arc::new(Link::default());
    let capture = ShellCapture::new(link.clone(), Features::default());
    assert!(capture.permissions().await.is_none() && capture.pointer().await.is_none());
    assert!(!capture.can_record() && !capture.has_pointer() && !capture.super_key() && !capture.knows_permissions());
    assert!(link.sent.lock().is_empty());
}

#[tokio::test(start_paused = true)]
async fn the_desktop_windows_video_is_read_and_closed_once() {
    let link = Arc::new(Link::default());
    let capture = ShellCapture::new(link.clone(), Features { video: true, ..Features::default() });
    link.answer("openVideo", json!({ "id": "v1", "mimeType": AVC_42 }));
    link.answer("videoRead", json!({ "bytes": STANDARD.encode([1u8, 2, 3]) }));
    let stop = CancellationToken::new();
    let request = Recording { display: "1".into(), max_width: 1280, fps: 30, formats: vec![AVC_42.into()], stop: stop.clone() };
    let media = capture.record(request).await.unwrap();
    assert_eq!(media.mime_type(), AVC_42);
    assert_eq!(link.sent.lock()[0], json!({ "op": "openVideo", "display": "1", "maxWidth": 1280, "fps": 30, "mimeTypes": [AVC_42] }));
    assert_eq!(media.read().await.unwrap(), [1, 2, 3]);
    link.answer("videoRead", json!({}));
    assert_eq!(media.read().await.err().unwrap().message(), "The desktop video could not be read.");
    stop.cancel();
    tokio::time::sleep(Duration::from_millis(10)).await;
    media.close();
    assert_eq!(link.ops().iter().filter(|op| *op == "videoClose").count(), 1, "closed once, whether by the stop or by the caller");

    link.answer("openVideo", json!({}));
    let again = Recording { display: "1".into(), max_width: 1280, fps: 30, formats: vec![AVC_42.into()], stop: CancellationToken::new() };
    assert_eq!(capture.record(again).await.err().unwrap().message(), "No compatible desktop video format is available.");
}

// ---- macOS's own tools ----

struct Folder {
    dir: tempfile::TempDir,
}

impl Folder {
    fn new() -> Self {
        Self { dir: tempfile::tempdir().unwrap() }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().to_path_buf()
    }

    fn at(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.at(name);
        // Written by a process of its own. While this one had it open for writing, a program that another test starts would
        // have it open too for a moment, and Linux starts no file that is ("Text file busy").
        let written = std::process::Command::new("/bin/sh")
            .args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""])
            .arg(&path)
            .arg(format!("#!/bin/sh\n{body}\n"))
            .status();
        assert!(written.unwrap().success());
        path
    }

    fn put(&self, name: &str, text: &str) {
        fs::write(self.at(name), text).unwrap();
    }

    fn read(&self, name: &str) -> String {
        fs::read_to_string(self.at(name)).unwrap_or_default()
    }
}

/// Stand-ins for `screencapture`, `sips` and `osascript`: the first copies `frame.jpg` to its last argument (or fails when `fail` exists),
/// the second notes its arguments, the third answers with the contents of `osascript.out` and notes its arguments.
fn mac_tools(folder: &Folder) -> MacTools {
    folder.put("frame.jpg", &String::from_utf8_lossy(&[]));
    fs::write(folder.at("frame.jpg"), &jpeg(640, 480, 0)[..21]).unwrap();
    let dir = folder.path();
    let screencapture = folder.script(
        "screencapture",
        &format!("printf '%s\\n' \"$@\" > {0}/screencapture.args\nfor last; do :; done\nif [ -e {0}/fail ]; then echo denied >&2; exit 1; fi\ncp {0}/frame.jpg \"$last\"", dir.display()),
    );
    let sips = folder.script("sips", &format!("printf '%s\\n' \"$@\" > {}/sips.args", dir.display()));
    let osascript = folder.script("osascript", &format!("printf '%s\\n' \"$@\" > {0}/osascript.args\ncat {0}/osascript.out", dir.display()));
    folder.put("osascript.out", r#"{"width":1440,"height":900,"accessibility":true,"ok":true}"#);
    MacTools { screencapture, sips, osascript }
}

#[tokio::test]
async fn macs_own_tools_take_the_picture_as_the_javascript_fallback_does() {
    let folder = Folder::new();
    let tools = mac_tools(&folder);
    let mac = MacScreen::new(vec![folder.path()], tools);
    let displays = mac.sources().await.unwrap();
    assert_eq!(
        displays.iter().map(Display::to_json).collect::<Vec<_>>(),
        [json!({ "id": "1", "label": "Main display", "width": 1440, "height": 900, "primary": true })]
    );

    let shot = mac.frame(bk_screen::FrameRequest { display: "1".into(), max_width: 800, quality: 70 }).await.unwrap();
    assert_eq!((shot.width, shot.height, shot.jpeg), (640, 480, jpeg(640, 480, 0)[..21].to_vec()));
    let taken = folder.read("screencapture.args");
    let taken: Vec<&str> = taken.lines().collect();
    assert_eq!(&taken[..5], ["-x", "-t", "jpg", "-D", "1"]);
    let file = taken[5];
    assert!(file.ends_with("/screen.jpg"), "{file}");
    assert_eq!(folder.read("sips.args"), format!("-Z\n800\n-s\nformatOptions\n70\n{file}\n"));
    assert!(!Path::new(file).exists(), "the picture's folder is gone");

    for id in ["", "0", "10", "x", "１"] {
        let error = mac.frame(bk_screen::FrameRequest { display: id.into(), max_width: 800, quality: 70 }).await.err().unwrap();
        assert_eq!(error.message(), "That display isn't available.", "{id}");
    }
}

#[tokio::test]
async fn a_refused_capture_says_which_permission_to_give() {
    let folder = Folder::new();
    let mac = MacScreen::new(vec![folder.path()], mac_tools(&folder));
    let ask = || bk_screen::FrameRequest { display: "1".into(), max_width: 800, quality: 70 };
    folder.put("fail", "");
    assert_eq!(mac.frame(ask()).await.err().unwrap().message(), NEED_RECORDING);
    fs::remove_file(folder.at("fail")).unwrap();
    fs::write(folder.at("frame.jpg"), b"not a picture").unwrap();
    assert_eq!(mac.frame(ask()).await.err().unwrap().message(), NEED_RECORDING, "a file that is no JPEG means the system gave a blank");
}

#[tokio::test]
async fn macs_accessibility_is_what_the_script_says() {
    let folder = Folder::new();
    let mac = MacScreen::new(vec![folder.path()], mac_tools(&folder));
    assert!(mac.knows_permissions());
    let permissions = mac.permissions().await.unwrap();
    assert_eq!((permissions.screen_recording, permissions.accessibility), (Some(true), Some(true)));
    folder.put("osascript.out", r#"{"accessibility":false}"#);
    assert_eq!(mac.permissions().await.unwrap().accessibility, Some(false));
    folder.put("osascript.out", "garbage");
    assert_eq!(mac.permissions().await.unwrap().accessibility, Some(false), "an answer that is not understood grants nothing");
    let args = folder.read("osascript.args");
    assert!(args.starts_with("-l\nJavaScript\n-e\n") && args.trim_end().ends_with(r#"{"action":"info"}"#), "{args}");
}

// ---- The injectors ----

fn job(display: &Display, displays: &[Display], bounds: Option<Bounds>, events: Vec<Event>, release: bool) -> InjectJob {
    InjectJob { display: display.clone(), displays: displays.to_vec(), bounds, events, release }
}

fn at(kind: Pointer, x: f64, y: f64) -> Event {
    Event::Pointer { kind, x, y, drag: false }
}

fn none(_: &str) -> Option<String> {
    None
}

fn ready(inject: Inject) -> Arc<dyn bk_screen::Injector> {
    match inject {
        Inject::Ready(injector) => injector,
        Inject::Problem(problem) => panic!("no injector: {problem}"),
    }
}

fn problem(inject: Inject) -> String {
    match inject {
        Inject::Problem(problem) => problem,
        Inject::Ready(_) => panic!("an injector was given"),
    }
}

#[tokio::test]
async fn xdotool_gets_each_command_and_the_display_it_must_use() {
    let folder = Folder::new();
    folder.script("xdotool", &format!("printf '%s|%s|%s\\n' \"$DISPLAY\" \"$XAUTHORITY\" \"$*\" >> {}/xdotool.log", folder.path().display()));
    let env = |name: &str| match name {
        "DISPLAY" => Some(":9".to_owned()),
        "XAUTHORITY" => Some("/tmp/auth".to_owned()),
        _ => None,
    };
    let injector = ready(injector_for("linux", &[folder.path()], &InputTools::default(), &env));
    let (one, two) = (display("1", 1920, 1080, true), display("2", 800, 600, false));
    let bounds = Bounds { x: 100, y: 50, width: 801, height: 601 };
    let done = injector.inject(job(&two, &[one.clone(), two.clone()], Some(bounds), vec![at(Pointer::Click, 0.5, 0.5), Event::Text("hi".into())], false)).await;
    if let Err(error) = done {
        // The host says no more than that it failed: this is how the stand-in answers when it is started here.
        let direct = std::process::Command::new(folder.at("xdotool")).arg("asked").output();
        panic!("{error:?}\nthe stand-in by itself: {direct:?}\nits log: {:?}", folder.read("xdotool.log"));
    }
    let commands = bk_screen::xdotool_commands(&[at(Pointer::Click, 0.5, 0.5), Event::Text("hi".into())], &bounds);
    let want: String = commands.iter().map(|command| format!(":9|/tmp/auth|{}\n", command.join(" "))).collect();
    assert_eq!(folder.read("xdotool.log"), want);

    // Without bounds the only display is aimed at whole; with two there is no way to know which, and nothing is posted.
    fs::remove_file(folder.at("xdotool.log")).unwrap();
    injector.inject(job(&one, std::slice::from_ref(&one), None, vec![at(Pointer::Move, 1.0, 1.0)], false)).await.unwrap();
    assert_eq!(folder.read("xdotool.log"), ":9|/tmp/auth|mousemove 1919 1079\n");
    fs::remove_file(folder.at("xdotool.log")).unwrap();
    let refused = injector.inject(job(&one, &[one.clone(), two.clone()], None, vec![at(Pointer::Move, 1.0, 1.0)], false)).await.err().unwrap();
    assert_eq!(refused.message(), "The selected X11 monitor could not be located.");
    assert_eq!(folder.read("xdotool.log"), "");

    // Letting go works with no display known at all.
    injector.inject(job(&one, std::slice::from_ref(&one), None, vec![at(Pointer::Up, 0.0, 0.0)], true)).await.unwrap();
    assert_eq!(folder.read("xdotool.log"), ":9|/tmp/auth|mouseup 1\n");
}

#[test]
fn input_says_why_it_cannot_be_posted() {
    let empty = Folder::new();
    let tools = InputTools::default();
    assert_eq!(problem(injector_for("linux", &[empty.path()], &tools, &none)), "Install xdotool on your computer to control its screen.");
    empty.script("xdotool", "");
    let wayland = |name: &str| (name == "XDG_SESSION_TYPE").then(|| "wayland".to_owned());
    assert_eq!(
        problem(injector_for("linux", &[empty.path()], &tools, &wayland)),
        "Controlling the screen needs an X11 session. It doesn't work on Wayland yet."
    );
    assert_eq!(problem(injector_for("freebsd", &[], &tools, &none)), "Controlling the screen isn't available on this system yet.");
    assert!(matches!(injector_for("linux", &[empty.path()], &tools, &none), Inject::Ready(_)));
    assert!(matches!(injector_for("darwin", &[], &tools, &none), Inject::Ready(_)));
    assert!(matches!(injector_for("win32", &[], &tools, &none), Inject::Ready(_)));
}

#[tokio::test]
async fn the_mac_script_is_started_with_the_events_as_its_argument() {
    let folder = Folder::new();
    let osascript = folder.script("osascript", &format!("printf '%s\\n' \"$@\" > {0}/args\ncat {0}/out", folder.path().display()));
    let tools = InputTools { osascript, powershell: None };
    let injector = ready(injector_for("darwin", &[folder.path()], &tools, &none));
    let (one, two) = (display("1", 1920, 1080, true), display("2", 800, 600, false));
    let events = vec![at(Pointer::Click, 0.5, 0.25), Event::Key { key: "c".into(), modifiers: vec!["cmd".into()] }];

    folder.put("out", r#"{"ok":true}"#);
    injector.inject(job(&two, &[one.clone(), two.clone()], None, events.clone(), false)).await.unwrap();
    let args = folder.read("args");
    assert!(args.starts_with("-l\nJavaScript\n-e\n"), "{args}");
    assert!(args.contains(MAC_SCRIPT.lines().next().unwrap()), "the script is the JavaScript one");
    let sent = args.trim_end().rsplit('\n').next().unwrap();
    assert_eq!(serde_json::from_str::<Value>(sent).unwrap(), json!({ "action": "input", "display": 2, "events": [events[0].to_json(), events[1].to_json()] }));

    folder.put("out", r#"{"error":"accessibility"}"#);
    assert_eq!(injector.inject(job(&one, std::slice::from_ref(&one), None, events.clone(), false)).await.err().unwrap().message(), NEED_ACCESSIBILITY);
    folder.put("out", r#"{"ok":false}"#);
    assert_eq!(
        injector.inject(job(&one, std::slice::from_ref(&one), None, events.clone(), false)).await.err().unwrap().message(),
        "Mouse and keyboard control didn't work."
    );
    folder.put("out", "what?");
    assert_eq!(
        injector.inject(job(&one, std::slice::from_ref(&one), None, events, false)).await.err().unwrap().message(),
        "Mouse and keyboard control sent back something unexpected."
    );
}

#[tokio::test]
async fn the_windows_script_is_saved_privately_and_started_with_the_events_as_its_argument() {
    let folder = Folder::new();
    let powershell = folder.script("powershell", &format!("printf '%s\\n' \"$@\" > {0}/args\ncp \"$6\" {0}/seen.ps1\ncat {0}/out", folder.path().display()));
    let tools = InputTools { osascript: "/nonexistent".into(), powershell: Some(powershell) };
    let injector = ready(injector_for("win32", &[folder.path()], &tools, &none));
    let one = display("1", 1920, 1080, true);
    let events = vec![at(Pointer::DoubleClick, 0.1, 0.9), Event::Text("a b".into())];
    folder.put("out", "ok");
    injector.inject(job(&one, std::slice::from_ref(&one), None, events.clone(), false)).await.unwrap();
    let args = folder.read("args");
    let lines: Vec<&str> = args.lines().collect();
    assert_eq!(&lines[..5], ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]);
    assert_eq!(folder.read("seen.ps1"), WIN_SCRIPT);
    let sent = String::from_utf8(STANDARD.decode(lines[6]).unwrap()).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&sent).unwrap(), json!({ "display": 1, "events": [events[0].to_json(), events[1].to_json()] }));
    assert!(!Path::new(lines[5]).exists(), "the script's folder is gone");

    folder.put("out", "no");
    assert_eq!(
        injector.inject(job(&one, std::slice::from_ref(&one), None, events, false)).await.err().unwrap().message(),
        "Mouse and keyboard control didn't work."
    );
}

#[tokio::test]
async fn a_missing_tool_is_a_sentence_for_the_person() {
    let folder = Folder::new();
    let injector = ready(injector_for("darwin", &[folder.path()], &InputTools { osascript: folder.at("not-there"), powershell: None }, &none));
    let one = display("1", 1920, 1080, true);
    let error = injector.inject(job(&one, std::slice::from_ref(&one), None, vec![at(Pointer::Click, 0.5, 0.5)], false)).await.err().unwrap();
    assert!(!error.message().is_empty() && !error.message().contains("not-there"), "{}", error.message());
}
