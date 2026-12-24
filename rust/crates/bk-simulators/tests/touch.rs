//! Touch on a simulator: contacts that queue, coalesce and release, on iOS through the native helper
//! and on Android through `adb`. Follows `desktop/test/simulator-touch.test.mjs`; the programs and
//! the helper are stand-ins.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Value, json};
use bk_simulators::{system::Output, validate_simulator_input};
use common::{Answering, Helper, Log, Probe, Spec, World, jpeg, png, run};
use parking_lot::Mutex;
use tokio::sync::oneshot;

const IOS: &str = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";
const ANDROID: &str = "emulator-5554";

fn touch(phase: &str, gesture: &str, x: f64, y: f64) -> Value {
    json!({"kind": "touch", "gestureId": gesture, "phase": phase, "x": x, "y": y})
}

fn on(device: &str, platform: &str, action: Value) -> Value {
    json!({"deviceId": device, "platform": platform, "hostId": "local", "action": action})
}

/// The simulator shows a picture of this size, so its size is known.
fn showing(width: u16, height: u16) -> common::Responder {
    Box::new(move |_, args| {
        if args.get(1).is_some_and(|word| word == "io") {
            std::fs::write(args.last().expect("a path"), jpeg(width, height)).expect("a picture");
            return Output::success("");
        }
        Output::failure("")
    })
}

fn ios_world(probe: &Arc<Probe>, size: (u16, u16)) -> World {
    World::new(&Spec {
        platform: "darwin".into(),
        settings: json!({"deviceSimulators": true}),
        programs: Some(Arc::new(Answering { answer: showing(size.0, size.1), compressed: None, log: Log::default() })),
        loader: Some(Arc::new(Helper(probe.clone()))),
        ..Spec::default()
    })
}

async fn settle() {
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
}

#[test]
fn touch_validation_accepts_the_edges_and_refuses_malformed_contacts() {
    let valid = touch("begin", &"z".repeat(64), 0.0, 1.0);
    let mut extra = valid.clone();
    extra["extra"] = json!(true);
    let mut want = valid.clone();
    want["type"] = json!("touch");
    assert_eq!(validate_simulator_input(&extra).expect("valid"), want);
    for change in [
        json!({"phase": "down"}),
        json!({"gestureId": ""}),
        json!({"gestureId": "a/b"}),
        json!({"gestureId": 1}),
        json!({"gestureId": "z".repeat(65)}),
        json!({"x": "0"}),
        json!({"y": null}),
        json!({"y": -1}),
        json!({"x": 1.1}),
    ] {
        let mut bad = valid.clone();
        for (key, value) in change.as_object().expect("a change") {
            bad[key.as_str()] = value.clone();
        }
        let refusal = validate_simulator_input(&bad).expect_err("refused").to_string();
        assert!(refusal.to_lowercase().contains("touch"), "{bad}: {refusal}");
    }
}

#[test]
fn contacts_queue_one_at_a_time_and_waiting_moves_become_the_last_one() {
    run(async {
        let (open, gate) = oneshot::channel();
        let probe = Probe::new(Some(gate), false);
        let world = ios_world(&probe, (1170, 2532));
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a picture, so its size");
        let send = |action: Value| {
            let sims = world.sims.clone();
            tokio::spawn(async move { sims.input(&on(IOS, "ios", action)).await })
        };
        let waiting = [
            send(touch("begin", "a", 0.25, 0.5)),
            send(touch("move", "a", 0.3, 0.5)),
            send(touch("move", "a", 0.4, 0.5)),
            send(touch("begin", "b", 0.25, 0.5)),
        ];
        settle().await;
        assert_eq!(probe.events.lock().clone(), vec![("begin".to_owned(), 0.25, 0.5, 1170.0, 2532.0, 0)], "only the first contact is on its way");
        open.send(()).expect("the helper waits");
        for task in waiting {
            task.await.expect("a task").expect("every waiting contact is answered");
        }
        let send_now = |action: Value| async { world.sims.input(&on(IOS, "ios", action)).await };
        let gone = send_now(touch("end", "a", 0.25, 0.5)).await.expect_err("a ended").to_string();
        assert!(gone.contains("no longer active"), "{gone}");
        let twice = send_now(touch("begin", "b", 0.25, 0.5)).await.expect_err("b is held").to_string();
        assert!(twice.contains("already started"), "{twice}");
        send_now(touch("cancel", "b", 0.9, 0.5)).await.expect("b ends");
        let seen: Vec<(String, f64)> = probe.phases();
        assert_eq!(
            seen,
            [("begin", 0.25), ("move", 0.4), ("end", 0.4), ("begin", 0.25), ("end", 0.9)].map(|(phase, x)| (phase.to_owned(), x)),
            "the two waiting moves were one, and a new begin lets the old contact go first"
        );
    });
}

#[test]
fn a_contact_is_let_go_ten_seconds_after_its_last_motion_and_cleanup_lets_go_only_of_live_ones() {
    run(async {
        let probe = Probe::new(None, false);
        let world = ios_world(&probe, (1170, 2532));
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a picture");
        let send = |action: Value| async { world.sims.input(&on(IOS, "ios", action)).await };
        send(touch("begin", "finger_1-A", 0.25, 0.5)).await.expect("begin");
        tokio::time::advance(Duration::from_millis(9000)).await;
        send(touch("move", "finger_1-A", 0.6, 0.5)).await.expect("move");
        tokio::time::advance(Duration::from_millis(2000)).await;
        settle().await;
        assert_eq!(probe.events.lock().len(), 2, "motion started the ten seconds again");
        tokio::time::advance(Duration::from_millis(8000)).await;
        settle().await;
        assert_eq!(probe.phases().last(), Some(&("end".to_owned(), 0.6)));
        let gone = send(touch("move", "finger_1-A", 0.25, 0.5)).await.expect_err("released").to_string();
        assert!(gone.contains("no longer active"), "{gone}");
        send(touch("begin", "second", 0.25, 0.5)).await.expect("a new contact");
        world.sims.release_touches(None).await;
        world.sims.release_touches(None).await;
        let phases: Vec<String> = probe.phases().into_iter().map(|(phase, _)| phase).collect();
        assert_eq!(phases, ["begin", "move", "end", "begin", "end"]);
    });
}

#[test]
fn a_move_the_helper_refuses_lets_go_at_the_last_point_it_got() {
    run(async {
        let probe = Probe::new(None, true);
        let world = ios_world(&probe, (1170, 2532));
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a picture");
        let send = |action: Value| async { world.sims.input(&on(IOS, "ios", action)).await };
        send(touch("begin", "finger_1-A", 0.25, 0.5)).await.expect("begin");
        let failed = send(touch("move", "finger_1-A", 0.9, 0.5)).await.expect_err("the helper refuses").to_string();
        assert!(failed.contains("HID disconnected"), "{failed}");
        assert_eq!(probe.phases().last(), Some(&("end".to_owned(), 0.25)));
        let gone = send(touch("end", "finger_1-A", 0.25, 0.5)).await.expect_err("released").to_string();
        assert!(gone.contains("no longer active"), "{gone}");
    });
}

fn android_world(answer: impl Fn(&str, &[String]) -> Output + Send + Sync + 'static, compressed: Option<Vec<u8>>) -> World {
    World::new(&Spec {
        platform: "linux".into(),
        settings: json!({"deviceSimulators": true}),
        programs: Some(Arc::new(Answering { answer: Box::new(answer), compressed, log: Log::default() })),
        ..Spec::default()
    })
}

fn is_probe(args: &[String]) -> bool {
    matches!(args, [only] if only == "version" || only == "-version")
}

#[test]
fn android_touches_use_the_pixels_of_the_raw_capture_and_cancel_before_a_shutdown() {
    run(async {
        let commands = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let seen = commands.clone();
        let world = android_world(
            move |_, args| {
                if args.iter().any(|arg| arg == "screencap") {
                    return Output::success(png(1080, 2400, 80));
                }
                if args.last().is_some_and(|arg| arg == "input") {
                    return Output::success("MotionEvent without the AXIS_ prefix\n      motionevent <DOWN|UP|MOVE|CANCEL> <x> <y>");
                }
                if !is_probe(args) {
                    seen.lock().push(args[if args.iter().any(|arg| arg == "emu") { 2 } else { 4 }..].to_vec());
                }
                Output::success("")
            },
            Some(png(540, 1200, 40)),
        );
        let device = json!({"deviceId": ANDROID, "platform": "android", "hostId": "local"});
        let frame = world.sims.frame(&device).await.expect("a frame");
        assert_eq!((frame["inputMode"].as_str(), frame["width"].as_i64(), frame["height"].as_i64()), (Some("touch"), Some(540), Some(1200)));
        for action in [
            touch("begin", "finger_1-A", 0.25, 0.5),
            touch("move", "finger_1-A", 1.0, 0.0),
            touch("end", "finger_1-A", 0.25, 0.5),
            json!({"kind": "tap", "x": 0.5, "y": 0.5}),
            json!({"kind": "swipe", "x1": 0, "y1": 0, "x2": 1, "y2": 1}),
            touch("begin", "b", 0.25, 0.5),
        ] {
            world.sims.input(&on(ANDROID, "android", action)).await.expect("input");
        }
        world.sims.shutdown(&device).await.expect("shutdown");
        let want: Vec<Vec<&str>> = vec![
            vec!["motionevent", "DOWN", "270", "1200"],
            vec!["motionevent", "MOVE", "1079", "0"],
            vec!["motionevent", "UP", "270", "1200"],
            vec!["tap", "540", "1200"],
            vec!["swipe", "0", "0", "1079", "2399", "300"],
            vec!["motionevent", "DOWN", "270", "1200"],
            vec!["motionevent", "CANCEL", "270", "1200"],
            vec!["emu", "kill"],
        ];
        assert_eq!(*commands.lock(), want);
    });
}

#[test]
fn android_without_touch_events_is_refused_and_older_ones_are_let_go_with_up() {
    run(async {
        let plain = android_world(|_, _| Output::success("tap <x> <y>"), None);
        let refused = plain.sims.input(&on(ANDROID, "android", touch("begin", "finger_1-A", 0.25, 0.5))).await.expect_err("no touch events").to_string();
        assert!(refused.contains("does not support"), "{refused}");

        let events = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let seen = events.clone();
        let older = android_world(
            move |_, args| {
                if args.last().is_some_and(|arg| arg == "input") {
                    return Output::failure("motionevent <DOWN|UP|MOVE> <x> <y>");
                }
                if args.last().is_some_and(|arg| arg == "size") {
                    return Output::success("Physical size: 1080x2400\nOverride size: 720x1600");
                }
                if args.iter().any(|arg| arg == "motionevent") {
                    seen.lock().push(args[args.len() - 3..].to_vec());
                }
                Output::success("")
            },
            None,
        );
        older.sims.input(&on(ANDROID, "android", touch("begin", "finger_1-A", 0.25, 0.5))).await.expect("begin");
        older.sims.release_touches(None).await;
        let want: Vec<Vec<&str>> = vec![vec!["DOWN", "180", "800"], vec!["UP", "180", "800"]];
        assert_eq!(*events.lock(), want);
    });
}

#[test]
fn without_the_native_helper_agent_device_taps_in_points_of_the_current_orientation() {
    run(async {
        let calls = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
        let seen = calls.clone();
        let world = World::new(&Spec {
            platform: "darwin".into(),
            settings: json!({"deviceSimulators": true}),
            agent_device: true,
            programs: Some(Arc::new(Answering {
                answer: Box::new(move |file, args| {
                    if file == "xcrun" && args.get(1).is_some_and(|word| word == "io") {
                        std::fs::write(args.last().expect("a path"), jpeg(2532, 1170)).expect("a picture");
                        return Output::success("");
                    }
                    if file == "xcrun" {
                        return match args.last().map(String::as_str) {
                            Some("SIMULATOR_MAINSCREEN_WIDTH") => Output::success("1170"),
                            Some("SIMULATOR_MAINSCREEN_HEIGHT") => Output::success("2532"),
                            Some("SIMULATOR_MAINSCREEN_SCALE") => Output::success("3.000000"),
                            _ => Output::failure(""),
                        };
                    }
                    if file.ends_with("agent-device") {
                        seen.lock().push(args[2..].to_vec());
                        return Output::success("");
                    }
                    Output::failure("")
                }),
                compressed: None,
                log: Log::default(),
            })),
            ..Spec::default()
        });
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a picture, turned on its side");
        world.sims.input(&on(IOS, "ios", json!({"kind": "tap", "x": 0.5, "y": 0.5}))).await.expect("a tap");
        let want: Vec<Vec<&str>> = vec![vec!["press", "422", "195"]];
        assert_eq!(*calls.lock(), want);
        let refused = world.sims.input(&on(IOS, "ios", touch("begin", "finger_1-A", 0.25, 0.5))).await.expect_err("no contact without the helper").to_string();
        assert!(refused.contains("native simulator input"), "{refused}");
    });
}
