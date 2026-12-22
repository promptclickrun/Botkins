//! Replays what the real `desktop/link/peer.mjs` answered (`tests/generate.mjs` wrote it to `tests/golden/`), case by case:
//! ICE server checks and policy, the chunk framing, the offers and candidates a phone may send, and what the host says of itself.

mod common;

use std::sync::Arc;

use bk_peer::{
    ChunkAssembler, MAX_PEER_CHUNK, MAX_PEER_FRAME, PeerHost, PeerOptions, clean_ice_servers, clean_offer, encode_chunk_frames, peer_config_from_env,
    resolve_host_ice_servers,
};
use common::*;
use serde_json::{Value, json};

fn load(text: &str) -> Vec<Value> {
    expand(serde_json::from_str(text).expect("golden file")).as_array().cloned().expect("a list of cases")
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

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap()).collect()
}

fn payload(len: usize, seed: u64) -> Vec<u8> {
    (0..len as u64).map(|i| ((i * 7 + seed) & 255) as u8).collect()
}

/// Checks `got` against a case's `ok` or `error`.
fn same(case: &Value, got: Result<Value, bk_base::Error>, what: &str) {
    match (case.get("error"), got) {
        (Some(error), Err(got)) => assert_eq!(error.as_str().unwrap(), got.message(), "{what}: {case}"),
        (Some(error), Ok(got)) => panic!("{what}: JavaScript refused with {error}, Rust gave {got}: {case}"),
        (None, Err(got)) => panic!("{what}: JavaScript accepted, Rust refused with {}: {case}", got.message()),
        (None, Ok(got)) => assert_eq!(case["ok"], got, "{what}: {case}"),
    }
}

#[test]
fn ice_servers_are_checked_as_javascript_checks_them() {
    let cases = load(include_str!("golden/ice-servers.json"));
    assert!(cases.len() > 150);
    for case in &cases {
        let got = clean_ice_servers(&case["input"]).map(|list| Value::Array(list.iter().map(|server| server.to_json()).collect()));
        same(case, got, "cleanIceServers");
    }
}

#[test]
fn the_environment_is_read_as_javascript_reads_it() {
    let cases = load(include_str!("golden/ice-env.json"));
    assert!(cases.len() > 30);
    for case in &cases {
        let env = case["env"].as_object().unwrap().clone();
        let got = peer_config_from_env(&|name| env.get(name).and_then(Value::as_str).map(str::to_owned)).map(|config| config.to_json());
        same(case, got, "peerConfigFromEnv");
    }
}

#[test]
fn the_host_picks_its_ice_servers_as_javascript_does() {
    let cases = load(include_str!("golden/ice-resolve.json"));
    assert!(cases.len() > 400);
    let mut default_stun = 0;
    for case in &cases {
        let options = case["options"].as_object().unwrap().clone();
        let got = resolve_host_ice_servers(&options).map(|resolved| resolved.to_json());
        if got.as_ref().is_ok_and(|value| value["iceServers"] == json!([{ "urls": ["stun:stun.cloudflare.com:3478"] }])) {
            default_stun += 1;
        }
        same(case, got, "resolveHostIceServers");
    }
    assert!(default_stun > 0, "the default STUN is chosen somewhere");
}

#[test]
fn chunks_are_cut_as_javascript_cuts_them() {
    let cases = load(include_str!("golden/chunks-encode.json"));
    for case in &cases {
        let len = case["len"].as_u64().unwrap() as usize;
        let max = case["max"].as_u64().map_or(MAX_PEER_CHUNK, |max| max as usize);
        let msg_id = case["msgId"].as_i64().unwrap() as u32;
        if len > MAX_PEER_FRAME {
            assert!(encode_chunk_frames(msg_id, &vec![0; len], max).is_err());
            assert_eq!(case["error"], "Peer frame exceeds limit");
            continue;
        }
        let frames = encode_chunk_frames(msg_id, &payload(len, case["seed"].as_u64().unwrap()), max).unwrap();
        if let Some(count) = case.get("ok") {
            assert_eq!(count.as_u64().unwrap() as usize, frames.len(), "{case}");
            continue;
        }
        assert_eq!(case["count"].as_u64().unwrap() as usize, frames.len(), "{case}");
        assert_eq!(case["headers"], json!(frames.iter().map(|frame| hex(&frame[..10])).collect::<Vec<_>>()), "{case}");
        assert_eq!(case["sizes"], json!(frames.iter().map(Vec::len).collect::<Vec<_>>()), "{case}");
        assert_eq!(case["sha"], hex(&sha256(&frames.concat())), "{case}");
    }
    assert!(cases.len() >= 14);
}

#[test]
fn chunks_are_put_together_and_refused_as_javascript_does() {
    let cases = load(include_str!("golden/chunks-assemble.json"));
    assert!(cases.len() >= 29);
    let mut refusals = 0;
    for case in &cases {
        let mut assembler = ChunkAssembler::new();
        for (packet, expected) in case["packets"].as_array().unwrap().iter().zip(case["results"].as_array().unwrap()) {
            let got = assembler.push(&unhex(packet.as_str().unwrap()));
            match (expected.get("error"), got) {
                (Some(error), Err(got)) => {
                    refusals += 1;
                    assert_eq!(error.as_str().unwrap(), got, "{}", case["name"]);
                }
                (Some(error), Ok(_)) => panic!("{}: JavaScript refused with {error}, Rust accepted", case["name"]),
                (None, Err(got)) => panic!("{}: JavaScript accepted, Rust refused with {got}", case["name"]),
                (None, Ok(frame)) => assert_eq!(expected["ok"], frame.map_or(Value::Null, |frame| Value::String(hex(&frame))), "{}", case["name"]),
            }
        }
    }
    assert!(refusals > 15);
}

#[test]
fn offers_and_their_candidates_are_checked_as_javascript_checks_them() {
    let cases = load(include_str!("golden/signal-offers.json"));
    assert!(cases.len() > 45);
    for case in &cases {
        match (case.get("error"), clean_offer(&case["input"])) {
            (Some(error), Err(got)) => assert_eq!(error.as_str().unwrap(), got.message(), "{case}"),
            (Some(error), Ok(_)) => panic!("JavaScript refused with {error}, Rust accepted: {case}"),
            (None, Err(got)) => panic!("JavaScript accepted, Rust refused with {}: {case}", got.message()),
            (None, Ok(offer)) => {
                assert_eq!(case["ok"]["remote"], offer.sdp, "{case}");
                let added = Value::Array(offer.candidates.iter().map(|candidate| candidate.to_json()).collect());
                assert_eq!(case["ok"]["added"], added, "{case}");
            }
        }
    }
}

fn host_options(options: &Value) -> PeerOptions {
    let mut out = PeerOptions { from_env: false, ..PeerOptions::default() };
    out.enabled = options.get("enabled").map(|value| value == &Value::Bool(true));
    out.ice_servers = options.get("iceServers").cloned();
    out.stun = options.get("stun").cloned();
    out.turn = options.get("turn").cloned();
    out.ice_transport_policy = options.get("iceTransportPolicy").cloned();
    out.allow_default_stun = options.get("allowDefaultStun").map(|value| value != &Value::Bool(false));
    out
}

#[test]
fn the_host_tells_a_phone_what_javascript_tells_it() {
    let cases = load(include_str!("golden/host-config.json"));
    assert!(cases.len() >= 60);
    for case in &cases {
        let link = FakeLink::new();
        *link.relay.lock() = case["relay"].as_str().map(str::to_owned);
        let built = PeerHost::new(host_options(&case["options"]), link, Arc::new(FakeConnector::default()));
        match (case.get("error"), built) {
            (Some(error), Err(got)) => assert_eq!(error.as_str().unwrap(), got.message(), "{case}"),
            (Some(error), Ok(_)) => panic!("JavaScript refused to start with {error}, Rust started: {case}"),
            (None, Err(got)) => panic!("JavaScript started, Rust refused with {}: {case}", got.message()),
            (None, Ok(host)) => {
                same(&case["ok"]["config"], host.config(), "config");
                assert_eq!(case["ok"]["status"], host.status(), "{case}");
            }
        }
    }
}

#[tokio::test]
async fn candidate_and_close_calls_are_answered_as_javascript_answers_them() {
    let cases = load(include_str!("golden/signal-calls.json"));
    assert!(cases.len() >= 19);
    let rig = new_rig(options());
    // The JavaScript run had a session on another device and one of another name; here they are two more sessions.
    rig.link.open("s2", "d1", true);
    rig.link.open("s3", "d2", true);
    let answer = rig.host.signal("s1", "link.peer.offer", &[offer()]).await.expect("the offer is accepted");
    let mine = answer["peerId"].as_str().unwrap().to_owned();
    for case in &cases {
        let session = match (case.get("session").map(|session| (session["id"].as_str().unwrap(), session["deviceId"].as_str().unwrap())), ()) {
            (Some(("s2", _)), ()) => "s2",
            (Some((_, "d2")), ()) => "s3",
            _ => "s1",
        };
        let mut input = case["input"].clone();
        if input["peerId"] == "<mine>" {
            input["peerId"] = Value::String(mine.clone());
        }
        let method = format!("link.peer.{}", case["method"].as_str().unwrap());
        let got = rig.host.signal(session, &method, &[input]).await;
        match (case.get("error"), got) {
            (Some(error), Err(got)) => assert_eq!(error.as_str().unwrap(), got.message(), "{case}"),
            (Some(error), Ok(got)) => panic!("JavaScript refused with {error}, Rust gave {got}: {case}"),
            (None, Err(got)) => panic!("JavaScript accepted, Rust refused with {}: {case}", got.message()),
            (None, Ok(got)) if case["method"] == "close" => assert_eq!(case["ok"], got, "{case}"),
            (None, Ok(got)) => assert!(got["candidates"].is_array() && got["done"].is_boolean(), "{got}"),
        }
    }
    assert_eq!(rig.host.active_count(), 0, "the last case closed the peer");
}

/// SHA-256, so that the test needs no hash crate.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in message.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            v = [t1.wrapping_add(s0.wrapping_add(maj)), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for i in 0..8 {
            h[i] = h[i].wrapping_add(v[i]);
        }
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}
