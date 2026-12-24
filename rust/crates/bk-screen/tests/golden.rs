//! Replays what the real JavaScript modules answered (`tests/generate.mjs` wrote it to `tests/golden/`), case by case: the input checks and
//! scripts, the picture and video commands, what a phone is told of the screen, and how frames and input go through a `Screen`.
//!
//! The tools that are played here are shell scripts, as on macOS.

#![cfg(unix)]

mod common;

use std::{collections::HashMap, fs, os::unix::fs::PermissionsExt, path::PathBuf, sync::Arc, time::Duration};

use bk_base::{Error, Json, Value, json};
use bk_screen::{
    Bounds, Capture, Display, Event, FrameRequest, Granted, MAC_SCRIPT, Permissions, Pointer, PointerAt, Recording, Screen, ScreenConfig, Shot, WIN_SCRIPT,
    WIN_TYPES, X11Screen, capture_command, clean_events, jpeg_size, screen_status, video_limits, xdotool_commands,
};
use common::*;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

fn load(text: &str) -> Value {
    expand(serde_json::from_str(text).expect("golden file"))
}

fn cases(text: &str) -> Vec<Value> {
    load(text).as_array().cloned().expect("a list of cases")
}

/// `{ "$rep": [head, unit, count, tail] }` is a long string, written short.
fn expand(value: Value) -> Value {
    match value {
        Value::Object(map) if map.len() == 1 && map.contains_key("$rep") => {
            let parts = map["$rep"].as_array().expect("rep parts");
            let text = |at: usize| parts[at].as_str().unwrap().to_owned();
            Value::String(format!("{}{}{}", text(0), text(1).repeat(parts[2].as_u64().unwrap() as usize), text(3)))
        }
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, item)| (key, expand(item))).collect()),
        Value::Array(items) => Value::Array(items.into_iter().map(expand).collect()),
        other => other,
    }
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A number the way JavaScript's `Math.round(x) || fallback` and `Math.floor` take it: anything that is not a number is not one.
fn number(value: &Value) -> f64 {
    value.as_f64().unwrap_or(f64::NAN)
}

/// Checks `got` against a case's `ok` or `error`.
fn same(case: &Value, got: Result<Value, Error>, what: &str) {
    match (case.get("error"), got) {
        (Some(error), Err(got)) => assert_eq!(error.as_str().unwrap(), got.message(), "{what}: {case}"),
        (Some(error), Ok(got)) => panic!("{what}: JavaScript refused with {error}, Rust gave {got}: {case}"),
        (None, Err(got)) => panic!("{what}: JavaScript accepted, Rust refused with {}: {case}", got.message()),
        (None, Ok(got)) => assert_eq!(case["ok"], got, "{what}: {case}"),
    }
}

#[test]
fn events_are_cleaned_as_javascript_cleans_them() {
    let rows = cases(include_str!("golden/input-clean.json"));
    assert!(rows.len() > 90);
    for case in &rows {
        let got = clean_events(&case["events"], case["pressed"].as_bool().unwrap())
            .map(|cleaned| json!({ "events": cleaned.events.iter().map(Event::to_json).collect::<Vec<_>>(), "pressed": cleaned.pressed }));
        same(case, got, "cleanEvents");
    }
}

fn event_of(value: &Value) -> Event {
    let kind = value["type"].as_str().unwrap();
    let at = |key: &str| value[key].as_f64().unwrap();
    match kind {
        "scroll" => Event::Scroll { x: at("x"), y: at("y"), dx: value["dx"].as_i64().unwrap(), dy: value["dy"].as_i64().unwrap() },
        "text" => Event::Text(value["text"].as_str().unwrap().to_owned()),
        "key" => Event::Key {
            key: value["key"].as_str().unwrap().to_owned(),
            modifiers: value.list("modifiers").iter().map(|item| item.as_str().unwrap().to_owned()).collect(),
        },
        _ => {
            let pointer = match kind {
                "move" => Pointer::Move,
                "down" => Pointer::Down,
                "up" => Pointer::Up,
                "click" => Pointer::Click,
                "doubleClick" => Pointer::DoubleClick,
                _ => Pointer::RightClick,
            };
            Event::Pointer { kind: pointer, x: at("x"), y: at("y"), drag: value["drag"].as_bool().unwrap_or(false) }
        }
    }
}

#[test]
fn xdotool_commands_are_the_ones_javascript_builds() {
    let rows = cases(include_str!("golden/input-xdotool.json"));
    assert!(rows.len() > 100);
    for case in &rows {
        let events: Vec<Event> = case["events"].as_array().unwrap().iter().map(event_of).collect();
        let at = |key: &str| case["bounds"][key].as_i64().unwrap();
        let bounds = Bounds { x: at("x"), y: at("y"), width: at("width"), height: at("height") };
        let got: Vec<Value> = xdotool_commands(&events, &bounds).into_iter().map(|command| json!(command)).collect();
        assert_eq!(case["commands"], Value::Array(got), "xdotoolCommands: {case}");
    }
}

#[test]
fn the_scripts_are_byte_for_byte_the_ones_javascript_has() {
    let golden = load(include_str!("golden/input-scripts.json"));
    assert_eq!(golden["mac"].as_str().unwrap(), MAC_SCRIPT);
    assert_eq!(golden["winTypes"].as_str().unwrap(), WIN_TYPES);
    assert_eq!(golden["win"].as_str().unwrap(), WIN_SCRIPT);
}

#[test]
fn a_jpegs_size_is_read_as_javascript_reads_it() {
    let rows = cases(include_str!("golden/jpeg-size.json"));
    assert!(rows.len() > 20);
    for case in &rows {
        let got = jpeg_size(&unhex(case["bytes"].as_str().unwrap()));
        match case.get("ok") {
            Some(Value::Null) | None => assert_eq!(got, None, "{case}"),
            Some(size) => assert_eq!(got, Some((size["width"].as_u64().unwrap() as u32, size["height"].as_u64().unwrap() as u32)), "{case}"),
        }
    }
}

#[test]
fn capture_commands_are_the_ones_javascript_builds() {
    let rows = cases(include_str!("golden/capture-command.json"));
    assert!(rows.len() > 100);
    for case in &rows {
        let got = capture_command(case["tool"].as_str().unwrap(), case["display"].as_str().unwrap(), case["width"].as_i64().unwrap(), number(&case["quality"]));
        assert_eq!(case["args"], json!(got), "captureCommand: {case}");
    }
}

#[test]
fn video_limits_are_the_ones_javascript_gives() {
    let rows = cases(include_str!("golden/video-limits.json"));
    assert!(rows.len() > 100);
    for case in &rows {
        let got = video_limits(case["mime"].as_str().unwrap(), number(&case["maxWidth"]), number(&case["fps"]));
        let want = &case["limits"];
        assert_eq!(
            (want["long"].as_u64(), want["short"].as_u64(), want["width"].as_u64(), want["fps"].as_u64()),
            (Some(got.long.into()), Some(got.short.into()), Some(got.width.into()), Some(got.fps.into())),
            "videoLimits: {case}"
        );
    }
}

#[test]
fn the_screen_status_is_what_javascript_reports() {
    let rows = cases(include_str!("golden/screen-status.json"));
    assert!(rows.len() > 40);
    for case in &rows {
        let granted = Granted {
            system: case["granted"]["system"].as_bool().unwrap(),
            screen_recording: case["granted"]["screenRecording"].as_bool().unwrap(),
            accessibility: case["granted"]["accessibility"].as_bool().unwrap(),
        };
        let devices = case["devices"].as_array().unwrap();
        assert_eq!(case["out"], screen_status(&case["status"], granted, devices), "screenStatus: {case}");
    }
}

/// The stand-in tools the JavaScript ran against, written to a folder: they note their arguments and answer a fixed way.
struct Tools {
    dir: tempfile::TempDir,
}

impl Tools {
    fn new() -> Self {
        let tools = Self { dir: tempfile::tempdir().unwrap() };
        let root = tools.dir.path().to_path_buf();
        fs::create_dir(root.join("logs")).unwrap();
        fs::write(root.join("frame.jpg"), &jpeg(640, 480, 0)[..21]).unwrap();
        let log =
            |name: &str| format!("printf '%s\\n' \"$@\" > {0}/logs/{name}.args; printf '%s\\n' \"$DISPLAY|$XAUTHORITY\" > {0}/logs/{name}.env", root.display());
        tools.script(
            "ffmpeg",
            &format!("{}\ncase \"$*\" in *image2pipe*) cat {}/frame.jpg;; *) printf 'FRAGMENT'; exec sleep 30;; esac", log("ffmpeg"), root.display()),
        );
        tools.script("import", &format!("{}\ncat {}/frame.jpg", log("import"), root.display()));
        tools.script("xdotool", &format!("{}\ncase \"$1\" in getdisplaygeometry) echo \"1920 1080\";; getmouselocation) printf 'X=960\\nY=540\\nSCREEN=0\\nWINDOW=123\\n1920 1080\\n';; esac", log("xdotool")));
        tools
    }

    fn script(&self, name: &str, body: &str) {
        let path = self.dir.path().join(name);
        // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
        // it open too for a moment, and Linux starts no file that is ("Text file busy").
        let written = std::process::Command::new("/bin/sh")
            .args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""])
            .arg(&path)
            .arg(format!("#!/bin/sh\n{body}\n"))
            .status();
        assert!(written.expect("a shell").success());
    }

    fn path(&self) -> PathBuf {
        self.dir.path().to_path_buf()
    }

    fn log(&self, name: &str) -> String {
        fs::read_to_string(self.dir.path().join("logs").join(name)).unwrap()
    }
}

#[tokio::test]
async fn the_x11_source_runs_its_tools_as_javascript_does() {
    let want = load(include_str!("golden/x11-tools.json"));
    let tools = Tools::new();
    let screen = X11Screen::new(":20.0", Some("/tmp/x-auth".into()), vec![tools.path()]);

    let displays: Vec<Value> = screen.sources().await.unwrap().iter().map(|display| display.to_json()).collect();
    assert_eq!(want["displays"], Value::Array(displays));
    assert_eq!(want["geometryArgs"].as_str().unwrap(), tools.log("xdotool.args"));
    let pointer = screen.pointer().await.unwrap();
    assert_eq!(
        (want["pointer"]["display"].as_str().unwrap(), want["pointer"]["x"].as_f64().unwrap(), want["pointer"]["y"].as_f64().unwrap()),
        (pointer.display.as_str(), pointer.x, pointer.y)
    );
    assert_eq!(want["pointerArgs"].as_str().unwrap(), tools.log("xdotool.args"));

    let shot = screen.frame(FrameRequest { display: "1".into(), max_width: 800, quality: 70 }).await.unwrap();
    let capture = &want["capture"];
    assert_eq!(
        (capture["jpeg"].as_str().unwrap().to_owned(), capture["width"].as_u64(), capture["height"].as_u64()),
        (hex(&shot.jpeg), Some(shot.width.into()), Some(shot.height.into()))
    );
    assert_eq!(capture["args"].as_str().unwrap(), tools.log("ffmpeg.args"));
    assert_eq!(capture["env"].as_str().unwrap(), tools.log("ffmpeg.env"));

    for video in want["videos"].as_array().unwrap() {
        let stop = CancellationToken::new();
        let request = Recording {
            display: "1".into(),
            max_width: video["maxWidth"].as_f64().unwrap_or(0.0) as u32,
            fps: bk_base::js::round(number(&video["fps"]).clamp(0.0, 1e9)).max(0.0) as u32,
            formats: video["mimeTypes"].as_array().unwrap().iter().map(|item| item.as_str().unwrap().to_owned()).collect(),
            stop: stop.clone(),
        };
        let media = screen.record(request).await.unwrap();
        assert_eq!(video["mimeType"].as_str().unwrap(), media.mime_type(), "{video}");
        assert_eq!(video["first"].as_str().unwrap(), hex(&media.read().await.unwrap()), "{video}");
        assert_eq!(video["args"].as_str().unwrap(), tools.log("ffmpeg.args"), "{video}");
        media.close();
        stop.cancel();
    }

    for refusal in want["videoRefusals"].as_array().unwrap() {
        let request = Recording {
            display: refusal["display"].as_str().unwrap().into(),
            max_width: 0,
            fps: 0,
            formats: refusal["mimeTypes"].as_array().map(|list| list.iter().map(|item| item.as_str().unwrap().to_owned()).collect()).unwrap_or_default(),
            stop: CancellationToken::new(),
        };
        let error = screen.record(request).await.err().expect("a refusal");
        assert_eq!(refusal["error"].as_str().unwrap(), error.message(), "{refusal}");
    }

    let permissions = screen.permissions().await.unwrap();
    assert_eq!(
        (want["permissions"]["screenRecording"].as_bool(), want["permissions"]["accessibility"].as_bool()),
        (permissions.screen_recording, permissions.accessibility)
    );
    assert_eq!(want["granted"], screen.granted().await.to_json());

    let bare = X11Screen::new(":1", None, vec![tools.path()]);
    bare.frame(FrameRequest { display: "1".into(), max_width: 100, quality: 60 }).await.unwrap();
    assert_eq!(want["bareEnv"].as_str().unwrap(), tools.log("ffmpeg.env"));
    let error = screen.frame(FrameRequest { display: "2".into(), max_width: 100, quality: 60 }).await.expect_err("a refusal");
    assert_eq!(want["badDisplay"]["error"].as_str().unwrap(), error.message());

    let empty = tempfile::tempdir().unwrap();
    let none = X11Screen::new(":1", None, vec![empty.path().to_path_buf()]);
    let error = none.frame(FrameRequest { display: "1".into(), max_width: 100, quality: 60 }).await.expect_err("a refusal");
    assert_eq!(want["noTools"]["capture"]["error"].as_str().unwrap(), error.message());
    let error = none.sources().await.expect_err("a refusal");
    assert_eq!(want["noTools"]["displays"]["error"].as_str().unwrap(), error.message());
    assert!(none.pointer().await.is_none() && want["noTools"]["pointer"].is_null());
    assert!(!none.can_record() && want["noTools"]["video"] == true);
}

/// A source as the generator described it.
fn source_of(desc: &Value) -> ScriptedCapture {
    let displays = desc["displays"].as_array().map(|list| {
        list.iter()
            .map(|item| Display {
                id: item["id"].as_str().unwrap().into(),
                label: item["label"].as_str().unwrap().into(),
                width: item["width"].as_u64().unwrap() as u32,
                height: item["height"].as_u64().unwrap() as u32,
                primary: item["primary"].as_bool().unwrap_or(false),
            })
            .collect::<Vec<_>>()
    });
    let mut source = ScriptedCapture::new(displays.clone().unwrap_or_default());
    if let Some(sentence) = desc["displays"].as_str() {
        *source.displays.lock() = Err(sentence.to_owned());
    }
    if desc.get("permissions").is_some() {
        source.knows_permissions = true;
        let at = &desc["permissions"];
        *source.permissions.lock() =
            at.is_object().then(|| Permissions { screen_recording: at["screenRecording"].as_bool(), accessibility: at["accessibility"].as_bool() });
    }
    source.can_record = desc["video"] == true;
    if desc.get("pointer").is_some() {
        source.has_pointer = true;
        let at = &desc["pointer"];
        *source.pointer.lock() =
            at.is_object().then(|| PointerAt { display: at["display"].as_str().unwrap().into(), x: at["x"].as_f64().unwrap(), y: at["y"].as_f64().unwrap() });
    }
    source.super_key = desc["superKey"] == true;
    if let Some(bounds) = desc["bounds"].as_object() {
        source.bounds = bounds
            .iter()
            .map(|(id, at)| {
                (
                    id.clone(),
                    Bounds {
                        x: at["x"].as_i64().unwrap(),
                        y: at["y"].as_i64().unwrap(),
                        width: at["width"].as_i64().unwrap(),
                        height: at["height"].as_i64().unwrap(),
                    },
                )
            })
            .collect();
    }
    source
}

#[tokio::test(start_paused = true)]
async fn what_a_phone_is_told_of_the_screen_is_what_javascript_tells() {
    let rows = cases(include_str!("golden/screen-info.json"));
    assert!(rows.len() > 60);
    let with_xdotool = tempfile::tempdir().unwrap();
    let path = with_xdotool.path().join("xdotool");
    fs::write(&path, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    let without = tempfile::tempdir().unwrap();
    for case in &rows {
        let capture: Option<Arc<dyn Capture>> = case["adapter"].is_object().then(|| Arc::new(source_of(&case["adapter"])) as Arc<dyn Capture>);
        let host = TestHost::new(case["mode"].as_str().unwrap(), capture);
        let platform = case["platform"].as_str().unwrap();
        let mut config = ScreenConfig::for_platform(platform, vec![if case["xdotool"] == true { with_xdotool.path() } else { without.path() }.to_path_buf()]);
        config.fallback = None;
        if case["override"] == true {
            config.injector = Some(RecordingInjector::new());
        }
        let wayland = case["wayland"] == true;
        config.env = Arc::new(move |name| (wayland && name == "XDG_SESSION_TYPE").then(|| "wayland".to_owned()));
        let screen = Screen::new(host, config);
        let got = screen.info(case["includePointer"] == true).await;
        assert_eq!(case["info"], got, "info: {}", case["name"]);
        screen.dispose();
    }
}

#[tokio::test(start_paused = true)]
async fn input_goes_through_as_javascript_posts_it() {
    let rows = cases(include_str!("golden/screen-input.json"));
    assert!(rows.len() > 15);
    for case in &rows {
        let mut source = ScriptedCapture::two();
        if let Some(permissions) = case.get("permissions") {
            source.knows_permissions = true;
            *source.permissions.lock() =
                Some(Permissions { screen_recording: permissions["screenRecording"].as_bool(), accessibility: permissions["accessibility"].as_bool() });
        }
        if let Some(bounds) = case["bounds"].as_object() {
            source.bounds = bounds
                .iter()
                .map(|(id, at)| {
                    (
                        id.clone(),
                        Bounds {
                            x: at["x"].as_i64().unwrap(),
                            y: at["y"].as_i64().unwrap(),
                            width: at["width"].as_i64().unwrap(),
                            height: at["height"].as_i64().unwrap(),
                        },
                    )
                })
                .collect();
        }
        let host = TestHost::new(case["mode"].as_str().unwrap_or("control"), Some(Arc::new(source)));
        if case["paired"] == false {
            host.unpair("phone");
        }
        let injector = RecordingInjector::new();
        let screen = screen_with(&host, &injector);
        let mut results = Vec::new();
        for call in case["calls"].as_array().unwrap() {
            let got = screen.input("phone", &call["display"], &call["events"]).await.map(|()| Value::Null);
            results.push(match got {
                Ok(value) => json!({ "ok": value }),
                Err(error) => json!({ "error": error.message() }),
            });
        }
        let before_stop = injector.begun();
        if case["stop"] == true {
            screen.stop("phone");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(case["results"], Value::Array(results), "results: {}", case["name"]);
        let jobs: Vec<Value> = injector
            .posted
            .begun
            .lock()
            .iter()
            .map(|job| {
                json!({
                    "display": job.display.id,
                    "displays": job.displays.iter().map(|display| display.id.clone()).collect::<Vec<_>>(),
                    "release": job.release,
                    "bounds": job.bounds.map_or(Value::Null, |at| json!({ "x": at.x, "y": at.y, "width": at.width, "height": at.height })),
                    "events": job.events.iter().map(Event::to_json).collect::<Vec<_>>(),
                })
            })
            .collect();
        assert_eq!(case["jobs"], Value::Array(jobs.clone()), "jobs: {}", case["name"]);
        assert_eq!(case["releasedAfter"], Value::Array(jobs[before_stop..].to_vec()), "released: {}", case["name"]);
        screen.dispose();
    }
}

/// A picture that is a JPEG header of that size and nothing more, as the generator makes them.
fn plain(width: u16, height: u16) -> Vec<u8> {
    jpeg(width, height, 0)[..21].to_vec()
}

#[tokio::test(start_paused = true)]
async fn frames_are_answered_as_javascript_answers_them() {
    let rows = cases(include_str!("golden/screen-frames.json"));
    assert!(rows.len() > 10);
    for case in &rows {
        let source = ScriptedCapture::two();
        *source.default_shot.lock() = Shot { jpeg: plain(640, 480), width: 640, height: 480 };
        for planned in case["captures"].as_array().cloned().unwrap_or_default() {
            source.shots.lock().push_back(match &planned {
                Value::Null => Ok(Shot { jpeg: plain(640, 480), width: 640, height: 480 }),
                Value::String(sentence) => Err(sentence.clone()),
                shot => Ok(Shot {
                    jpeg: unhex(shot["jpeg"].as_str().unwrap()),
                    width: shot["width"].as_u64().unwrap_or(0) as u32,
                    height: shot["height"].as_u64().unwrap_or(0) as u32,
                }),
            });
        }
        let source = Arc::new(source);
        let host = TestHost::new(case["mode"].as_str().unwrap_or("view"), Some(source.clone()));
        if case["paired"] == false {
            host.unpair("phone");
        }
        let screen = Screen::new(host, ScreenConfig::for_platform("linux", Vec::new()));
        let mut bases: HashMap<String, i64> = HashMap::new();
        let (mut first, mut last) = (None::<i64>, None::<i64>);
        let mut results = Vec::new();
        for options in case["frames"].as_array().unwrap() {
            let mut asking = options.clone();
            match options["after"].as_str() {
                Some("seq0") => asking["after"] = json!(first),
                Some("seq") => asking["after"] = json!(last),
                _ => {}
            }
            results.push(match screen.frame("phone", &asking, None, "http").await {
                Err(error) => json!({ "error": error.message() }),
                Ok(mut frame) => {
                    let raw = frame["seq"].as_i64().unwrap();
                    let display = frame["display"].as_str().unwrap().to_owned();
                    first.get_or_insert(raw);
                    last = Some(raw);
                    let base = *bases.entry(display).or_insert(raw);
                    frame["seq"] = json!(raw - base);
                    if let Some(jpeg) = frame["jpeg"].as_str().filter(|jpeg| jpeg.len() > 1000) {
                        // A big picture is recorded by length and hash: the generator wrote both of the base64 it was sent.
                        let digest = hex(&Sha256::digest(jpeg.as_bytes()));
                        let length = jpeg.len();
                        let object = frame.as_object_mut().unwrap();
                        object.remove("jpeg");
                        object.insert("jpegLength".into(), json!(length));
                        object.insert("jpegSha256".into(), json!(digest));
                    }
                    json!({ "ok": frame })
                }
            });
        }
        assert_eq!(case["results"], Value::Array(results), "results: {}", case["name"]);
        let asked: Vec<Value> = source
            .asked
            .lock()
            .iter()
            .map(|request| json!({ "display": request.display, "maxWidth": request.max_width, "quality": request.quality }))
            .collect();
        assert_eq!(case["asked"], Value::Array(asked), "asked: {}", case["name"]);
        screen.dispose();
    }
}

#[tokio::test(start_paused = true)]
async fn what_the_bot_did_is_marked_as_javascript_marks_it() {
    let rows = cases(include_str!("golden/bot-activity.json"));
    assert!(rows.len() > 20);
    for case in &rows {
        let screen = Screen::new(TestHost::new("view", None), ScreenConfig::for_platform("linux", Vec::new()));
        let mut got = screen.note_bot_activity(&case["activity"], None).unwrap_or(Value::Null);
        if let Some(marker) = got.as_object_mut() {
            marker.remove("at");
        }
        assert_eq!(case["marker"], got, "noteBotActivity: {}", case["activity"]);
    }
}
