//! What the simulators promise, one test each, and the tests of `desktop/test/simulators.test.mjs`
//! that the golden scenarios do not already carry. Programs, paired computers and the helper are
//! stand-ins; the two tests that start a real program run a script they write themselves.

mod common;

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, Result, Value, json};
use bk_simulators::system::{Computers, Output, PeerHost};
use common::{Answering, FIXED_NOW, Helper, Log, Probe, Spec, World, jpeg, run};
use parking_lot::Mutex;

const IOS: &str = "28A56F1A-53DB-4918-958C-4F9D9D9E29A7";

fn b64(bytes: &[u8]) -> String {
    STANDARD.encode(bytes)
}

fn ok() -> Value {
    json!({"code": 0, "stdout": "", "stderr": ""})
}

/// A simulator that shows a picture of this size, and a world on a Mac with the helper loaded.
fn mac(extra: Vec<Value>) -> World {
    let mut exec = vec![json!({"cmd": "xcrun", "startsWith": ["simctl", "io", IOS], "reply": ok(), "writesLast": b64(&jpeg(390, 844))})];
    exec.extend(extra);
    World::new(&Spec {
        platform: "darwin".into(),
        settings: json!({"deviceSimulators": true, "deviceSimulatorAgentControl": true}),
        exec,
        native: Some(true),
        ..Spec::default()
    })
}

fn touch(phase: &str, gesture: &str) -> Value {
    json!({"kind": "touch", "gestureId": gesture, "phase": phase, "x": 0.25, "y": 0.5})
}

fn on(action: Value) -> Value {
    json!({"deviceId": IOS, "platform": "ios", "hostId": "local", "action": action})
}

fn natives(world: &World) -> Vec<Value> {
    world.log.all().into_iter().filter(|entry| entry.get("native").is_some()).collect()
}

async fn settle() {
    for _ in 0..30 {
        tokio::task::yield_now().await;
    }
}

// ---- 1. Input is checked before anything runs -------------------------------------------------------

#[test]
fn input_that_is_not_valid_is_refused_before_any_program_or_computer_is_asked() {
    run(async {
        let world = World::new(&Spec {
            platform: "linux".into(),
            settings: json!({"deviceSimulators": true, "deviceSimulatorAgentControl": true}),
            exec: vec![json!({"cmd": "adb", "startsWith": [], "reply": ok()})],
            peers: Some(json!({"available": true, "hosts": [{"serverId": "mac-studio", "name": "Mac Studio"}], "replies": []})),
            ..Spec::default()
        });
        let good = json!({"kind": "tap", "x": 0.5, "y": 0.5});
        let attempts = [
            json!({"deviceId": "emulator-5554", "action": {"kind": "shell"}}),
            json!({"deviceId": "emulator-5554", "action": {"kind": "tap", "x": 5, "y": 0}}),
            json!({"deviceId": "emulator-5554", "action": {"kind": "key", "key": "power_destroy"}}),
            json!({"deviceId": "emulator-5554", "action": {"kind": "text", "text": "a".repeat(501)}}),
            json!({"deviceId": "emulator-5554", "action": {"kind": "touch", "phase": "begin", "gestureId": "a/b", "x": 0, "y": 0}}),
            json!({"deviceId": "emulator-5554"}),
            json!({"deviceId": "bad id", "action": good}),
            json!({"deviceId": "emulator-5554", "platform": "windows", "action": good}),
            json!({"hostId": "mac-studio", "deviceId": IOS, "action": {"kind": "swipe", "x1": 0, "y1": 0, "x2": 2, "y2": 1}}),
            json!({"hostId": "bad host!", "deviceId": IOS, "action": {"kind": "shell"}}),
        ];
        for attempt in &attempts {
            assert!(world.sims.input(attempt).await.is_err(), "{attempt} was let through");
            assert!(world.log.all().is_empty(), "{attempt} ran {:?}", world.log.all());
        }
        let node = world.sims.handle_node_rpc(&json!({"action": "input", "deviceId": "emulator-5554", "input": {"kind": "key", "key": "power_destroy"}})).await;
        assert!(node.is_err(), "a paired computer's bad input was let through");
        let tool = world.use_tool(&world.turn, "simulator_input", json!({"deviceId": "emulator-5554", "action": {"type": "tap", "x": 9, "y": 0}})).await;
        assert!(tool.is_err(), "a bot's bad input was let through");
        assert!(world.log.all().is_empty(), "something ran: {:?}", world.log.all());
        assert!(world.peers.all().is_empty(), "a computer was asked: {:?}", world.peers.all());
    });
}

// ---- 2. A contact somebody else holds is not touched ------------------------------------------------

#[test]
fn a_gesture_that_is_not_the_holders_never_reaches_the_device() {
    run(async {
        let world = mac(vec![]);
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a picture, so its size");
        world.sims.input(&on(touch("begin", "a"))).await.expect("a holds the device");
        let before = natives(&world).len();
        for (action, said) in [
            (touch("move", "b"), "no longer active"),
            (touch("end", "b"), "no longer active"),
            (touch("cancel", "b"), "no longer active"),
            (touch("begin", "a"), "already started"),
        ] {
            let refused = world.sims.input(&on(action)).await.expect_err("not the holder's").to_string();
            assert!(refused.contains(said), "{refused}");
        }
        assert_eq!(natives(&world).len(), before, "the device was touched on behalf of somebody who does not hold it");
        world.sims.input(&on(touch("end", "a"))).await.expect("the holder lets go");
        let last = natives(&world).pop().expect("an event");
        assert_eq!((last["native"].as_str(), last["phase"].as_str()), (Some("touch"), Some("end")));
        // Another device is not held by it.
        let other = world
            .sims
            .input(&json!({"deviceId": "BBBBBBBB-2222-3333-4444-555555555555", "platform": "ios", "hostId": "local", "action": touch("move", "a")}))
            .await;
        assert!(other.expect_err("nothing held there").to_string().contains("no longer active"));
    });
}

// ---- 3. Frames stop with the last viewer ------------------------------------------------------------

#[test]
fn nothing_is_captured_or_started_after_the_last_request() {
    run(async {
        let world = mac(vec![]);
        world.sims.frame(&json!({"deviceId": IOS, "platform": "ios", "hostId": "local"})).await.expect("a frame");
        world.sims.input(&on(touch("begin", "a"))).await.expect("begin");
        world.sims.input(&on(touch("end", "a"))).await.expect("end");
        let seen = world.log.len();
        for _ in 0..12 {
            tokio::time::advance(Duration::from_secs(5)).await;
            settle().await;
        }
        assert_eq!(world.log.len(), seen, "something ran with nobody asking: {:?}", world.log.since(seen));
        assert_eq!(world.sims.status(false).await["hubRunning"], json!(false));
        assert_eq!(world.sims.toolchain().await.to_value()["installing"], json!(false));
    });
}

// ---- 4. A helper that does not answer is ended with its children ------------------------------------

#[cfg(unix)]
mod real_programs {
    use std::path::{Path, PathBuf};

    use bk_simulators::system::{Programs, Run, SystemPrograms};
    use rustix::process::{Pid, test_kill_process};

    use super::*;

    fn script(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("helper.sh");
        // Written by a process of its own. While this one had it open for writing, a program that another test starts would have
        // it open too for a moment, and Linux starts no file that is ("Text file busy").
        let written = std::process::Command::new("/bin/sh")
            .args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""])
            .arg(&path)
            .arg(format!("#!/bin/sh\n{body}\n"))
            .status();
        assert!(written.expect("a shell").success());
        path
    }

    async fn child_of(pidfile: &Path) -> i32 {
        for _ in 0..200 {
            if let Some(pid) = std::fs::read_to_string(pidfile).ok().and_then(|text| text.trim().parse().ok()) {
                return pid;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the script never wrote its child's id");
    }

    fn alive(pid: i32) -> bool {
        Pid::from_raw(pid).is_some_and(|pid| test_kill_process(pid).is_ok())
    }

    async fn gone(pid: i32) -> bool {
        for _ in 0..300 {
            if !alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        false
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_program_that_does_not_answer_in_time_is_ended_with_what_it_started() {
        let dir = tempfile::tempdir().expect("a folder");
        let pidfile = dir.path().join("child.pid");
        let helper = script(dir.path(), "sleep 600 &\necho $! > \"$1\"\nwait");
        let out = SystemPrograms.run(&helper.to_string_lossy(), &[pidfile.to_string_lossy().into_owned()], &Run::within(400)).await;
        assert!(out.timed_out, "it was not given up on");
        let child = child_of(&pidfile).await;
        assert!(gone(child).await, "the child it started is still running");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_program_that_answers_gives_what_it_printed_and_a_missing_one_says_so() {
        let dir = tempfile::tempdir().expect("a folder");
        let helper = script(dir.path(), "echo out; echo err >&2; exit 3");
        let out = SystemPrograms.run(&helper.to_string_lossy(), &[], &Run::within(5000)).await;
        assert_eq!((out.code, out.text().trim(), out.stderr.trim(), out.timed_out, out.missing), (3, "out", "err", false, false));
        let missing = SystemPrograms.run(&dir.path().join("nothing").to_string_lossy(), &[], &Run::within(5000)).await;
        assert!(missing.missing);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn a_program_that_prints_more_than_it_may_is_ended() {
        let dir = tempfile::tempdir().expect("a folder");
        let helper = script(dir.path(), "echo $$ > \"$1\"\nwhile true; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done");
        let pidfile = dir.path().join("pid");
        let out = SystemPrograms.run(&helper.to_string_lossy(), &[pidfile.to_string_lossy().into_owned()], &Run::within(20_000).with_buffer(4096)).await;
        assert!(!out.timed_out && out.code != 0, "it should have been ended for printing too much");
        assert!(gone(child_of(&pidfile).await).await, "it is still running");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn the_hub_and_what_it_started_end_together() {
        let dir = tempfile::tempdir().expect("a folder");
        let pidfile = dir.path().join("child.pid");
        let helper = script(dir.path(), "sleep 600 &\necho $! > \"$1\"\nwait");
        let hub = SystemPrograms.spawn_hub(&helper.to_string_lossy(), &[pidfile.to_string_lossy().into_owned()], &[]).expect("it starts");
        let child = child_of(&pidfile).await;
        assert!(alive(child));
        assert!(!hub.ended());
        hub.end();
        assert!(hub.ended());
        assert!(gone(child).await, "what the hub started is still running");
        for _ in 0..300 {
            if hub.exited() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(hub.exited());
    }
}

// ---- 5. A download that is cut off or has another checksum is not used ------------------------------

mod download {
    use std::path::Path;

    use bk_simulators::stage::{Download, HELPER_URL, stage_from, stage_simulator_touch};
    use flate2::{Compression, write::GzEncoder};
    use sha2::{Digest, Sha512};

    use super::*;

    struct Served {
        status: u16,
        body: Vec<u8>,
        asked: Mutex<Vec<String>>,
        fails: bool,
    }

    impl Served {
        fn new(status: u16, body: Vec<u8>) -> Self {
            Self { status, body, asked: Mutex::default(), fails: false }
        }
    }

    #[async_trait]
    impl Download for Served {
        async fn get(&self, url: &str, _timeout: Duration) -> Result<(u16, Vec<u8>)> {
            self.asked.lock().push(url.to_owned());
            if self.fails { Err(Error::new("connection reset")) } else { Ok((self.status, self.body.clone())) }
        }
    }

    const DIST: &str = "package/vendor/serve-sim/dist";

    fn package(files: &[(&str, &[u8])], links: &[(&str, &str)]) -> Vec<u8> {
        let mut tar = tar::Builder::new(Vec::new());
        for (path, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_data(&mut header, path, *data).expect("a file");
        }
        for (path, target) in links {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_link(&mut header, path, target).expect("a link");
        }
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        std::io::Write::write_all(&mut gz, &tar.into_inner().expect("a tar")).expect("compressed");
        gz.finish().expect("compressed")
    }

    fn whole() -> Vec<u8> {
        package(
            &[
                (&format!("{DIST}/native/serve-sim-native.node"), b"native"),
                (&format!("{DIST}/bin/LiveKitWebRTC.framework/Versions/A/LiveKitWebRTC"), b"framework"),
                (&format!("{DIST}/bin/other-thing"), b"not wanted"),
                ("package/vendor/serve-sim/LICENSE", b"serve-sim license"),
                ("package/LICENSE", b"hub license"),
                ("package/package.json", b"{}"),
            ],
            &[(&format!("{DIST}/bin/LiveKitWebRTC.framework/Current"), "Versions/A")],
        )
    }

    fn sum(bytes: &[u8]) -> String {
        STANDARD.encode(Sha512::digest(bytes))
    }

    fn untouched(dest: &Path) -> bool {
        !dest.exists()
    }

    #[test]
    fn a_whole_download_with_its_checksum_is_unpacked_and_only_what_is_needed() {
        run(async {
            let dir = tempfile::tempdir().expect("a folder");
            let dest = dir.path().join("simulator-touch");
            let body = whole();
            stage_from(&dest, &Served::new(200, body.clone()), "https://example.test/helper.tgz", &sum(&body)).await.expect("staged");
            assert_eq!(std::fs::read(dest.join("native/serve-sim-native.node")).expect("the helper"), b"native");
            assert_eq!(std::fs::read(dest.join("bin/LiveKitWebRTC.framework/Versions/A/LiveKitWebRTC")).expect("the framework"), b"framework");
            assert_eq!(std::fs::read(dest.join("LICENSE-serve-sim")).expect("a license"), b"serve-sim license");
            assert_eq!(std::fs::read(dest.join("LICENSE-expo-device-hub")).expect("a license"), b"hub license");
            assert!(!dest.join("bin/other-thing").exists() && !dest.join("package.json").exists(), "something that was not asked for was unpacked");
            // Windows needs a privilege to make a link, and this helper runs only on a Mac: the framework's link is not made there.
            #[cfg(unix)]
            assert_eq!(std::fs::read_link(dest.join("bin/LiveKitWebRTC.framework/Current")).expect("a link"), Path::new("Versions/A"));
        });
    }

    #[test]
    fn a_download_that_is_cut_off_or_has_another_checksum_writes_nothing() {
        run(async {
            let dir = tempfile::tempdir().expect("a folder");
            let body = whole();
            let wanted = sum(&body);
            let mut changed = body.clone();
            let middle = changed.len() / 2;
            changed[middle] ^= 0xff;
            for (what, served) in [("cut off", body[..body.len() / 2].to_vec()), ("changed", changed), ("empty", Vec::new())] {
                let dest = dir.path().join(what);
                let refused = stage_from(&dest, &Served::new(200, served), "https://example.test/helper.tgz", &wanted).await.expect_err("refused").to_string();
                assert_eq!(refused, "Simulator helper checksum mismatch", "{what}");
                assert!(untouched(&dest), "{what}: something was written");
            }
        });
    }

    #[test]
    fn a_download_that_failed_or_answered_with_an_error_writes_nothing() {
        run(async {
            let dir = tempfile::tempdir().expect("a folder");
            let body = whole();
            let dest = dir.path().join("a");
            let refused = stage_from(&dest, &Served::new(404, body.clone()), "https://example.test/x", &sum(&body)).await.expect_err("refused").to_string();
            assert_eq!(refused, "Simulator helper download failed: HTTP 404");
            assert!(untouched(&dest));
            let dest = dir.path().join("b");
            let mut broken = Served::new(200, body.clone());
            broken.fails = true;
            assert_eq!(stage_from(&dest, &broken, "https://example.test/x", &sum(&body)).await.expect_err("refused").to_string(), "connection reset");
            assert!(untouched(&dest));
        });
    }

    #[test]
    fn a_package_with_the_right_checksum_that_is_not_what_it_should_be_writes_nothing() {
        run(async {
            let dir = tempfile::tempdir().expect("a folder");
            let cases: Vec<(&str, Vec<u8>, &str)> = vec![
                ("not a package", b"just text".to_vec(), "damaged"),
                ("no licenses", package(&[(&format!("{DIST}/native/serve-sim-native.node"), b"native")], &[]), "package/vendor/serve-sim/LICENSE is missing"),
                ("no helper", package(&[("package/vendor/serve-sim/LICENSE", b"a"), ("package/LICENSE", b"b")], &[]), "the helper is missing"),
                (
                    "a link out of the folder",
                    package(
                        &[(&format!("{DIST}/native/serve-sim-native.node"), b"native"), ("package/vendor/serve-sim/LICENSE", b"a"), ("package/LICENSE", b"b")],
                        &[(&format!("{DIST}/bin/LiveKitWebRTC.framework/Escape"), "../../../../../../etc")],
                    ),
                    "a link leaves the helper's folder",
                ),
            ];
            for (what, body, said) in cases {
                let dest = dir.path().join(what);
                let refused = stage_from(&dest, &Served::new(200, body.clone()), "https://example.test/x", &sum(&body)).await.expect_err("refused").to_string();
                assert!(refused.contains(said), "{what}: {refused}");
                assert!(untouched(&dest), "{what}: something was written");
            }
        });
    }

    #[test]
    fn the_pinned_release_is_asked_for_and_its_own_checksum_is_the_one_held_to() {
        run(async {
            let dir = tempfile::tempdir().expect("a folder");
            let dest = dir.path().join("pinned");
            let served = Served::new(200, whole());
            let refused = stage_simulator_touch(&dest, &served).await.expect_err("not the pinned release").to_string();
            assert_eq!(refused, "Simulator helper checksum mismatch");
            assert_eq!(*served.asked.lock(), [HELPER_URL]);
            assert!(untouched(&dest));
        });
    }
}

// ---- The tests of simulators.test.mjs the golden file does not carry ---------------------------------

#[test]
fn both_switches_are_off_by_default_and_gate_everything() {
    run(async {
        let world = World::new(&Spec { platform: "linux".into(), settings: json!({}), ..Spec::default() });
        assert!(!world.sims.enabled() && !world.sims.agent_control_enabled());
        assert!(world.tool_names(&world.turn).is_empty());
        let refused = world.sims.list(&json!({"hostId": "local"})).await.expect_err("off").to_string();
        assert!(refused.to_lowercase().contains("disabled"), "{refused}");
        assert!(world.log.all().is_empty());
    });
}

#[test]
fn a_packaged_mac_controls_a_simulator_with_its_own_helper_and_closing_lets_go_of_the_contact() {
    run(async {
        let probe = Probe::new(None, false);
        let world = World::new(&Spec {
            platform: "darwin".into(),
            settings: json!({"deviceSimulators": true}),
            loader: Some(Arc::new(Helper(probe.clone()))),
            ..Spec::default()
        });
        assert!(!world.sims.toolchain().await.installed);
        assert_eq!(world.sims.ios_controls().await["inputMode"], json!("touch"));
        world.sims.input(&on(touch("begin", "a"))).await.expect("begin");
        assert_eq!(probe.phases().last().map(|event| event.0.as_str()), Some("begin"));
        world.ws.write().settings_mut()["deviceSimulators"] = json!(false);
        world.sims.close().await;
        assert_eq!(probe.phases().last().map(|event| event.0.as_str()), Some("end"));
    });
}

#[test]
fn a_device_panel_is_made_and_the_same_device_reuses_it() {
    run(async {
        let world = World::new(&Spec { platform: "linux".into(), settings: json!({"deviceSimulators": true}), ..Spec::default() });
        let picker = world.sims.open_from_call(&json!({"chatId": "chat-1", "botId": "bot-1"})).await.expect("a picker");
        assert_eq!(
            (picker["panel"]["kind"].as_str(), picker["panel"]["title"].as_str(), picker["panel"]["hostId"].as_str()),
            (Some("device"), Some("Simulator"), Some("local"))
        );
        let device = json!({"chatId": "chat-1", "botId": "bot-1", "hostId": "node-mac", "hostName": "Mac Studio", "deviceId": "UDID-1", "deviceName": "iPhone 16 Pro", "platform": "ios"});
        let opened = world.sims.open_from_call(&device).await.expect("a panel");
        assert_eq!(
            (opened["panel"]["deviceId"].as_str(), opened["panel"]["platform"].as_str(), opened["panel"]["hostName"].as_str()),
            (Some("UDID-1"), Some("ios"), Some("Mac Studio"))
        );
        let again = world.sims.open_from_call(&device).await.expect("the same panel");
        assert_eq!(again["panel"]["id"], opened["panel"]["id"]);
        assert_eq!(world.pane("chat-1").list("panels").len(), 2);
    });
}

#[test]
fn a_list_is_asked_of_the_paired_computer_and_a_computer_with_simulators_off_refuses_the_ask() {
    run(async {
        let reply = json!({"hostName": "Mac Studio", "devices": [{"id": "SIM-1", "name": "iPhone 16", "platform": "ios", "state": "booted"}]});
        let world = World::new(&Spec {
            platform: "linux".into(),
            settings: json!({"deviceSimulators": true}),
            peers: Some(json!({"available": true, "hosts": [{"serverId": "mac-studio", "name": "Mac Studio"}], "replies": [
                {"host": "mac-studio", "operation": "capabilities", "reply": {"simulators": {"enabled": true, "platform": "darwin", "ios": true}, "operations": ["simulator.list"]}},
                {"host": "mac-studio", "operation": "simulator.rpc", "action": "list", "reply": reply}]})),
            ..Spec::default()
        });
        let listed = world.sims.list(&json!({"hostId": "mac-studio"})).await.expect("a list");
        let asked: Vec<Value> = world.peers.all().into_iter().filter(|entry| entry["operation"] == json!("simulator.rpc")).collect();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0]["payload"]["action"], json!("list"));
        let devices = listed.list("devices");
        assert_eq!((devices.len(), devices[0]["hostId"].as_str(), devices[0]["local"].as_bool()), (1, Some("mac-studio"), Some(false)));
        world.ws.write().settings_mut()["deviceSimulators"] = json!(false);
        let refused = world.sims.handle_node_rpc(&json!({"action": "list"})).await.expect_err("off").to_string();
        assert!(refused.contains("off") || refused.to_lowercase().contains("disabled"), "{refused}");
    });
}

#[test]
fn a_frame_is_captured_in_a_folder_of_its_own_that_is_removed_after_success_and_failure() {
    run(async {
        let sample = jpeg(390, 844);
        let paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (seen, failing, picture) = (paths.clone(), fail.clone(), sample.clone());
        let world = World::new(&Spec {
            platform: "darwin".into(),
            settings: json!({"deviceSimulators": true}),
            programs: Some(Arc::new(Answering {
                answer: Box::new(move |file, args| {
                    if file == "xcrun" && args.get(1).is_some_and(|word| word == "io") {
                        let out = args.last().expect("a path").clone();
                        assert_ne!(out, "-", "simctl io screenshot must not write to standard output");
                        seen.lock().push(out.clone());
                        if failing.load(std::sync::atomic::Ordering::SeqCst) {
                            return Output::failure("simctl capture failed");
                        }
                        std::fs::write(&out, &picture).expect("a picture");
                        return Output::success(format!("Wrote screenshot to: {out}\n"));
                    }
                    Output::failure("")
                }),
                compressed: None,
                log: Log::default(),
            })),
            ..Spec::default()
        });
        let device = json!({"hostId": "local", "deviceId": IOS, "platform": "ios"});
        let frame = world.sims.frame(&device).await.expect("a frame");
        let first = std::path::PathBuf::from(paths.lock()[0].clone());
        assert!(first.starts_with(world.dir.path().join("os-tmp")), "the capture was not made under the temporary folder");
        assert!(!first.parent().expect("a folder").exists(), "the capture folder was left behind");
        assert_eq!(
            (frame["mime"].as_str(), frame["width"].as_i64(), frame["height"].as_i64(), frame["bytes"].as_u64()),
            (Some("image/jpeg"), Some(390), Some(844), Some(sample.len() as u64))
        );
        assert_eq!(frame["data"], json!(b64(&sample)));
        assert!(frame.get("dataBase64").is_none());
        assert_eq!(frame["inputMode"], json!("unavailable"));
        assert!(frame["inputError"].as_str().is_some_and(|text| text.contains("Mac")));
        fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let refused = world.sims.frame(&device).await.expect_err("capture failed").to_string();
        assert!(refused.contains("simctl capture failed"), "{refused}");
        let second = std::path::PathBuf::from(paths.lock()[1].clone());
        assert!(!second.parent().expect("a folder").exists(), "the capture folder was left behind after a failure");
    });
}

#[derive(Default)]
struct DelayedList {
    asked: tokio::sync::Notify,
    answer: tokio::sync::Notify,
}

#[async_trait]
impl Computers for DelayedList {
    fn available(&self) -> bool {
        true
    }

    async fn hosts(&self) -> Result<Vec<PeerHost>> {
        Ok(vec![PeerHost { server_id: "other".into(), name: "Second computer".into() }])
    }

    async fn call(&self, _: &str, operation: &str, payload: Value) -> Result<Value> {
        if operation == "capabilities" {
            return Ok(json!({"simulators":{"enabled":true,"platform":"darwin","ios":true},"operations":["simulator.list"]}));
        }
        assert_eq!(operation, "simulator.rpc");
        assert_eq!(payload.text("action"), Some("list"));
        self.asked.notify_one();
        self.answer.notified().await;
        Ok(json!({"hostName":"Second computer","devices":[{"id":IOS,"name":"Phone","platform":"ios","state":"booted"}]}))
    }
}

#[test]
fn a_late_device_list_cannot_override_a_pin_a_stopped_turn_or_revocation() {
    run(async {
        for change in ["pin", "stop", "revoke"] {
            let peers = Arc::new(DelayedList::default());
            let world = World::new(&Spec {
                platform: "linux".into(),
                settings: json!({"deviceSimulators":true,"deviceSimulatorAgentControl":true}),
                computers: Some(peers.clone()),
                ..Spec::default()
            });
            let original = json!({"active":"mine","panels":[{"id":"mine","kind":"table","pinned":true}]});
            let open = world.use_tool(&world.turn, "simulator_open", json!({"hostId":"other","deviceId":IOS,"boot":false}));
            tokio::pin!(open);
            tokio::select! {
                result = &mut open => panic!("expected a peer request, got {result:?}"),
                _ = peers.asked.notified() => {}
            }
            {
                let mut state = world.ws.write();
                state.chat_mut("chat-1").unwrap().extra.insert("pane".into(), original.clone());
                match change {
                    "stop" => assert!(world.ws.active.end(&mut state, &world.turn)),
                    "revoke" => state.settings_mut()["deviceSimulatorAgentControl"] = json!(false),
                    _ => {}
                }
            }
            peers.answer.notify_one();
            let result = open.await;
            let pane = world.pane("chat-1");
            if change == "pin" {
                assert!(result.unwrap().text("note").unwrap().contains("pinned"));
                assert_eq!(pane.text("active"), Some("mine"));
                assert!(pane.list("panels")[1].yes("unseen"));
            } else {
                let message = result.unwrap_err().to_string();
                assert!(message.contains(if change == "stop" { "no longer active" } else { "turned off" }), "{message}");
                assert_eq!(pane, original);
            }
        }
    });
}

/// A paired computer that is a second `Simulators`, reached the way a node host is.
struct Bridge {
    remote: Arc<bk_simulators::Simulators>,
    log: Log,
}

#[async_trait]
impl Computers for Bridge {
    fn available(&self) -> bool {
        true
    }

    async fn hosts(&self) -> Result<Vec<PeerHost>> {
        Ok(vec![PeerHost { server_id: "mac-studio".into(), name: "Mac Studio".into() }])
    }

    async fn call(&self, server: &str, operation: &str, payload: Value) -> Result<Value> {
        self.log.push(json!({"host": server, "operation": operation, "payload": payload}));
        match operation {
            "capabilities" => {
                Ok(json!({"simulators": {"enabled": true, "platform": "darwin", "ios": true, "android": false}, "operations": ["simulator.list"]}))
            }
            "simulator.rpc" => self.remote.handle_node_rpc(&payload).await,
            other => Err(Error::new(format!("Unexpected {other}"))),
        }
    }
}

#[test]
fn a_remote_input_keeps_its_rpc_action_and_runs_on_the_other_computer() {
    run(async {
        let remote = World::new(&Spec {
            platform: "darwin".into(),
            settings: json!({"deviceSimulators": true}),
            exec: vec![
                json!({"cmd": "xcrun", "startsWith": ["simctl", "io"], "reply": ok(), "writesLast": b64(&jpeg(390, 844))}),
                json!({"cmd": "xcrun", "startsWith": ["simctl", "boot"], "reply": ok()}),
                json!({"cmd": "xcrun", "startsWith": ["simctl", "shutdown"], "reply": ok()}),
            ],
            native: Some(true),
            ..Spec::default()
        });
        let sent = Log::default();
        let local = World::new(&Spec {
            platform: "linux".into(),
            settings: json!({"deviceSimulators": true}),
            computers: Some(Arc::new(Bridge { remote: remote.sims.clone(), log: sent.clone() })),
            ..Spec::default()
        });
        let last = |key: &str| {
            sent.all()
                .into_iter()
                .rev()
                .find(|entry| entry["operation"] == json!("simulator.rpc"))
                .map(|entry| entry["payload"][key].clone())
                .unwrap_or(Value::Null)
        };
        let refused = local
            .sims
            .forward_to_node("mac-studio", "nonexistent_rpc", json!({"action": {"kind": "key", "key": "home"}}))
            .await
            .expect_err("unknown")
            .to_string();
        assert!(refused.contains("Unknown simulator RPC action 'nonexistent_rpc'"), "{refused}");
        assert_eq!(last("action"), json!("nonexistent_rpc"));
        let device = json!({"hostId": "mac-studio", "deviceId": IOS, "platform": "ios"});
        local.sims.boot(&device).await.expect("boot");
        assert_eq!(last("action"), json!("boot"));
        local.sims.shutdown(&device).await.expect("shutdown");
        assert_eq!(last("action"), json!("shutdown"));
        let frame = local.sims.frame(&device).await.expect("a frame");
        assert_eq!(last("action"), json!("frame"));
        assert_eq!(frame["data"], json!(b64(&jpeg(390, 844))));
        assert_eq!(frame["inputMode"], json!("touch"));
        let actions = [
            touch("begin", "drag"),
            touch("move", "drag"),
            touch("end", "drag"),
            json!({"kind": "tap", "x": 0.5, "y": 0.5}),
            json!({"kind": "swipe", "x1": 0.5, "y1": 0.8, "x2": 0.5, "y2": 0.2, "durationMs": 80}),
            json!({"kind": "text", "text": "Hi!"}),
            json!({"kind": "key", "key": "home"}),
            json!({"kind": "key", "key": "lock"}),
        ];
        for action in actions {
            let kind = action["kind"].clone();
            let done = local.sims.input(&json!({"hostId": "mac-studio", "deviceId": IOS, "platform": "ios", "action": action})).await.expect("input");
            assert_eq!(done["ok"], json!(true));
            assert_eq!((last("action"), last("input")["kind"].clone()), (json!("input"), kind));
        }
        let heard = natives(&remote);
        let did = |name: &str, field: &str, value: Value| heard.iter().any(|entry| entry["native"] == json!(name) && entry[field] == value);
        assert!(["begin", "move", "end"].iter().all(|phase| did("touch", "phase", json!(phase))));
        assert!(did("key", "usage", json!(0x0b)), "the h of Hi!");
        assert!(did("button", "name", json!("home")) && did("button", "name", json!("lock")));
    });
}

#[test]
fn the_clock_of_the_tests_is_the_one_the_golden_file_was_made_at() {
    run(async { assert_eq!(bk_base::now_ms(), FIXED_NOW) });
}
