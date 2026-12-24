//! Replays what the JavaScript answered for the direct follow's frames and guard (`tests/golden/http.json`).

mod common;

use bk_base::{Json, Value, json};
use bk_linkextras::{FollowGuard, STREAM_MAX_BUFFERED, Socket, answer_frame, public_hello, stream_frame};
use common::check;

fn golden_http() -> Value {
    common::golden_value("http")
}

fn bytes(value: &Value) -> Vec<u8> {
    value.as_array().into_iter().flatten().filter_map(|byte| byte.as_u64().map(|byte| byte as u8)).collect()
}

#[test]
fn frames_are_made_as_the_javascript_makes_them() {
    for case in golden_http().at("frames").as_array().expect("frames") {
        let got: Vec<Value> = stream_frame(case.at("kind").as_u64().unwrap_or(0) as u8, &bytes(case.at("bytes"))).into_iter().map(Value::from).collect();
        check("frame", &Value::Array(got), case.at("expect"));
    }
    assert_eq!(answer_frame(200, b"ok"), vec![2, 0, 0, 0, 4, 0, 200, b'o', b'k']);
}

#[test]
fn a_stream_that_stops_reading_is_closed_and_pressure_follows_it() {
    for script in golden_http().at("follow").as_array().expect("scripts") {
        let mut guard = FollowGuard::default();
        for step in script.at("steps").as_array().expect("steps") {
            let now = step.at("at").as_i64().unwrap_or(0);
            let socket = Socket {
                destroyed: step.at("destroyed") == &Value::Bool(true),
                need_drain: step.at("drain") == &Value::Bool(true),
                buffered: step.at("length").as_u64().unwrap_or(0) as usize,
            };
            let mut destroyed = socket.destroyed;
            match step.text("op") {
                Some("ready") => {
                    let verdict = guard.ready(now, socket);
                    destroyed |= verdict.destroy;
                    check(&format!("ready {step}"), &Value::Bool(verdict.ready), step.at("ready"));
                }
                Some("pressure") => check(&format!("pressure {step}"), &Value::from(guard.pressure(now, socket)), step.at("pressure")),
                _ => destroyed |= guard.sent(now, step.at("ok") != &Value::Bool(false), socket),
            }
            check(&format!("destroyed {step}"), &Value::Bool(destroyed), step.at("destroyedAfter"));
        }
    }
    assert_eq!(STREAM_MAX_BUFFERED, 4 * 1024 * 1024);
}

#[test]
fn the_public_hello_shows_pairing_and_invite_only_while_open() {
    let hello = json!({ "name": "Mac", "join": { "code": "x" }, "pairing": false });
    assert_eq!(public_hello(&hello, 2000, 2000, 1000), json!({ "name": "Mac", "join": { "code": "x" }, "pairing": true }));
    assert_eq!(public_hello(&hello, 1000, 1000, 1000), json!({ "name": "Mac", "pairing": false }));
}
