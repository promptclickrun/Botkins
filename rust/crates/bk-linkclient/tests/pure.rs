//! The pure parts of the client, held to what the phone's own TypeScript answers
//! (`tests/generate.mjs` writes `tests/golden/pure.json`).

use bk_linkclient::pairing::{self, PairTarget};
use bk_linkclient::pr_reference;
use bk_linkclient::relay::{self, Direction, Way};
use serde_json::{Value, json};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/pure.json")).expect("the golden file is JSON")
}

fn target(found: Option<PairTarget>) -> Value {
    match found {
        None => Value::Null,
        Some(target) => {
            let mut out = serde_json::Map::new();
            out.insert("hosts".into(), json!(target.hosts));
            out.insert("code".into(), json!(target.code));
            if let Some(key) = target.server_key {
                out.insert("serverKey".into(), json!(key));
            }
            if let Some(id) = target.server_id {
                out.insert("serverId".into(), json!(id));
            }
            if let Some(name) = target.name {
                out.insert("name".into(), json!(name));
            }
            Value::Object(out)
        }
    }
}

fn way(name: &Value) -> Way {
    if name == "relay" { Way::Relay } else { Way::Direct }
}

fn number(value: &Value) -> f64 {
    if value == "nan" { f64::NAN } else { value.as_f64().unwrap_or(f64::NAN) }
}

#[test]
fn hosts_are_normalised_as_the_phone_does() {
    for case in golden()["hosts"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let port = case["port"].as_u64().unwrap() as u16;
        let got = pairing::normalize_host(input, port).map_or(Value::Null, Value::String);
        assert_eq!(got, case["out"], "{input:?}");
    }
}

#[test]
fn pairing_links_are_read_as_the_phone_does() {
    for case in golden()["pairUrls"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        assert_eq!(target(pairing::parse_pairing_url(input)), case["out"], "{input:?}");
    }
}

#[test]
fn codes_are_cleaned_and_grouped_as_the_phone_does() {
    for case in golden()["codes"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        assert_eq!(pairing::normalize_code(input), case["normal"].as_str().unwrap(), "{input:?}");
        assert_eq!(pairing::format_code(input), case["format"].as_str().unwrap(), "{input:?}");
    }
}

#[test]
fn join_links_are_read_as_the_phone_does() {
    for case in golden()["joins"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let got = pairing::parse_join_url(input).map_or(Value::Null, |(code, key)| json!({"code": code, "serverKey": key}));
        assert_eq!(got, case["out"], "{input:?}");
    }
}

#[test]
fn relay_entries_are_read_as_the_phone_does() {
    for case in golden()["relays"].as_array().unwrap() {
        let input = case["input"].as_str().unwrap();
        let got = relay::parse_relay_host(input)
            .map_or(Value::Null, |host| json!({"entry": host.entry, "room": host.room, "authority": host.authority, "host": host.host, "url": host.url}));
        assert_eq!(got, case["out"], "{input:?}");
        assert_eq!(relay::is_relay_host(input), case["is"].as_bool().unwrap(), "{input:?}");
    }
    for case in golden()["made"].as_array().unwrap() {
        assert_eq!(relay::make_relay_host(case["room"].as_str().unwrap(), case["authority"].as_str().unwrap()), case["out"].as_str().unwrap());
    }
}

#[test]
fn requests_are_ranked_as_the_phone_ranks_them() {
    for case in golden()["priorities"].as_array().unwrap() {
        let got = relay::classify_request_priority(
            case["route"].as_str().unwrap(),
            case["bodyBytes"].as_u64().unwrap() as usize,
            case["hasOnPart"].as_bool().unwrap(),
            case["priority"].as_str(),
        );
        assert_eq!(got.name(), case["out"].as_str().unwrap(), "{case}");
    }
}

#[test]
fn pressure_is_counted_as_the_phone_counts_it() {
    for case in golden()["pressures"].as_array().unwrap() {
        let input = &case["input"];
        let rtt = match &input["rttMs"] {
            Value::Null => None,
            other => Some(number(other)),
        };
        let got = relay::compute_pressure(
            input["bufferedBytes"].as_f64().unwrap_or(0.0),
            input["queuedBytes"].as_f64().unwrap_or(0.0),
            input["queuedFrames"].as_f64().unwrap_or(0.0),
            input["bulkInFlight"].as_f64().unwrap_or(0.0),
            rtt,
        );
        let out = &case["out"];
        assert_eq!(got.level, out["level"].as_f64().unwrap(), "{case}");
        assert_eq!(got.buffered_bytes, out["bufferedBytes"].as_f64().unwrap(), "{case}");
        assert_eq!(got.queued_bytes, out["queuedBytes"].as_f64().unwrap(), "{case}");
        assert_eq!(got.bulk_in_flight, out["bulkInFlight"].as_f64().unwrap(), "{case}");
        assert_eq!(got.congested, out["congested"].as_bool().unwrap(), "{case}");
        assert_eq!(got.rtt_ms, out["rttMs"].as_f64(), "{case}");
    }
}

#[test]
fn transfers_are_paced_as_the_phone_paces_them() {
    let golden = golden();
    for case in golden["bounds"].as_array().unwrap() {
        let direction = if case["direction"] == "upload" { Direction::Upload } else { Direction::Download };
        let got = relay::transfer_chunk_bounds(way(&case["route"]), direction);
        assert_eq!(
            [got.min, got.initial, got.max],
            [case["out"]["min"].as_u64().unwrap() as usize, case["out"]["initial"].as_u64().unwrap() as usize, case["out"]["max"].as_u64().unwrap() as usize]
        );
    }
    for case in golden["chunks"].as_array().unwrap() {
        let direction = if case["direction"] == "upload" { Direction::Upload } else { Direction::Download };
        let got = relay::next_transfer_chunk_bytes(
            case["current"].as_u64().map(|c| c as usize),
            way(&case["route"]),
            direction,
            case["rttMs"].as_f64(),
            number(&case["pressure"]),
            case["cap"].as_u64().map(|c| c as usize),
        );
        assert_eq!(got as u64, case["out"].as_u64().unwrap(), "{case}");
    }
    for case in golden["yields"].as_array().unwrap() {
        let got = relay::transfer_yield_ms(way(&case["route"]), case["rttMs"].as_f64().unwrap(), number(&case["pressure"]));
        assert_eq!(got, case["out"].as_u64().unwrap(), "{case}");
    }
}

#[test]
fn pull_requests_are_linked_as_the_phone_links_them() {
    let golden = golden();
    for case in golden["pulls"].as_array().unwrap() {
        let pull = &case["pull"];
        assert_eq!(
            pr_reference::pull_reference(pull["number"].as_u64().unwrap(), pull["title"].as_str().unwrap(), pull["url"].as_str().unwrap()),
            case["out"].as_str().unwrap()
        );
    }
    for case in golden["drafts"].as_array().unwrap() {
        let got: Vec<Value> =
            pr_reference::draft_pulls(case["input"].as_str().unwrap()).into_iter().map(|pull| json!({"url": pull.url, "label": pull.label})).collect();
        assert_eq!(Value::Array(got), case["out"], "{case}");
    }
}

fn bytes_of(value: &Value) -> Vec<u8> {
    value.as_array().map(|items| items.iter().filter_map(|item| item.as_u64().map(|n| n as u8)).collect()).unwrap_or_default()
}

#[test]
fn base64_reads_and_writes_as_the_phone_does() {
    use bk_linkclient::keys::{b64u, unb64u};
    let golden = golden();
    for case in golden["b64"].as_array().expect("cases") {
        let input = case["input"].as_str().expect("input");
        match unb64u(input) {
            Ok(bytes) => assert_eq!(case["out"], json!(bytes), "{input:?}"),
            Err(error) => {
                assert_eq!(case["out"]["error"], json!(error.message), "{input:?}");
            }
        }
    }
    for case in golden["encoded"].as_array().expect("cases") {
        assert_eq!(case["out"], json!(b64u(&bytes_of(&case["bytes"]))));
    }
}

#[test]
fn nonces_codes_and_keys_match_the_phone() {
    use bk_linkclient::keys::{Pairing, clean_code, grant_message, push_key_of, push_nonce, seq_bytes, seq_nonce};
    let golden = golden();
    for case in golden["nonces"].as_array().expect("cases") {
        let seq = case["seq"].as_u64().expect("seq");
        assert_eq!(case["nonce"], json!(seq_nonce(seq)), "{seq}");
        assert_eq!(case["push"], json!(push_nonce(seq)), "{seq}");
        assert_eq!(case["bytes"], json!(seq_bytes(seq)), "{seq}");
    }
    for case in golden["cleaned"].as_array().expect("cases") {
        assert_eq!(case["out"], json!(clean_code(case["input"].as_str().expect("input"))));
    }
    for case in golden["push"].as_array().expect("cases") {
        let pairing = Pairing {
            server_id: "s".into(),
            server_key: case["serverKey"].as_str().expect("key").into(),
            device_id: case["deviceId"].as_str().expect("id").into(),
            secret_key: case["secretKey"].as_str().expect("secret").into(),
            hosts: vec![],
            name: "n".into(),
            member: None,
            presence_tag: None,
            extra: Default::default(),
        };
        assert_eq!(case["out"], json!(push_key_of(&pairing).expect("a key")));
    }
    for case in golden["grants"].as_array().expect("cases") {
        let args: Vec<&str> = case["args"].as_array().expect("args").iter().filter_map(Value::as_str).collect();
        assert_eq!(case["out"], json!(grant_message(args[0], args[1], args[2], args[3])));
    }
    for case in golden["hk"].as_array().expect("cases") {
        let key = bk_link::crypto::hkdf32(
            case["secret"].as_str().expect("s").as_bytes(),
            case["salt"].as_str().expect("salt").as_bytes(),
            case["info"].as_str().expect("info"),
        );
        assert_eq!(case["out"], json!(key));
    }
}
