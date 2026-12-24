//! Replays what the JavaScript answered for speech text and samples (`tests/golden/gadget.json`).

mod common;

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Value};
use bk_linkextras::{LATER_PART_MAX, pcm_from_wav, resample, speakable, split_for_speech, strip_citation_links, wav_from_pcm};
use common::check;

pub fn sections() -> Value {
    common::golden_value("gadget")
}

fn cases(name: &str) -> Vec<Value> {
    sections().at(name).as_array().cloned().unwrap_or_default()
}

fn bytes(value: &Value) -> Vec<u8> {
    STANDARD.decode(value.as_str().unwrap_or_default()).expect("base64")
}

fn encoded(bytes: &[u8]) -> Value {
    Value::String(STANDARD.encode(bytes))
}

#[test]
fn markdown_becomes_words() {
    for case in cases("speakable") {
        let got = Value::String(speakable(case.at("text").as_str().unwrap_or_default()));
        check(&format!("speakable {:.80}", case.at("text").to_string()), &got, case.at("expect"));
    }
    for case in cases("citations") {
        let got = Value::String(strip_citation_links(case.at("text").as_str().unwrap_or_default()));
        check(&format!("citations {:.80}", case.at("text").to_string()), &got, case.at("expect"));
    }
}

#[test]
fn words_are_split_for_speech() {
    for case in cases("split") {
        let later = case.at("later").as_u64().map_or(LATER_PART_MAX, |later| later as usize);
        let got = Value::Array(split_for_speech(case.at("text").as_str().unwrap_or_default(), later).into_iter().map(Value::String).collect());
        check(&format!("split {:.80}", case.at("text").to_string()), &got, case.at("expect"));
    }
}

#[test]
fn samples_are_read_and_resampled() {
    for case in cases("wav") {
        let name = case.at("name").as_str().unwrap_or_default();
        if case.has("notBuffer") {
            continue;
        }
        let got = match pcm_from_wav(&bytes(case.at("wav"))) {
            Ok((pcm, rate)) => bk_base::json!({ "expect": { "pcm": encoded(&pcm), "rate": rate } }),
            Err(error) => bk_base::json!({ "error": error.message() }),
        };
        let want =
            if case.has("error") { bk_base::json!({ "error": case.at("error").clone() }) } else { bk_base::json!({ "expect": case.at("expect").clone() }) };
        check(&format!("wav {name}"), &got, &want);
    }
    for case in cases("resample") {
        let got = encoded(&resample(&bytes(case.at("pcm")), case.at("from").as_u64().unwrap_or(0) as u32, case.at("to").as_u64().unwrap_or(0) as u32));
        check(&format!("resample {}→{}", case.at("from"), case.at("to")), &got, case.at("expect"));
    }
    for case in cases("wrap") {
        let got = encoded(&wav_from_pcm(&bytes(case.at("pcm")), case.at("rate").as_u64().map_or(24_000, |rate| rate as u32)));
        check("wavFromPcm", &got, case.at("expect"));
    }
}

fn expect_of(case: &Value, got: Result<Value, bk_base::Error>) -> (Value, Value) {
    let got = match got {
        Ok(value) => bk_base::json!({ "expect": value }),
        Err(error) => bk_base::json!({ "error": error.message() }),
    };
    let want = if case.has("error") { bk_base::json!({ "error": case.at("error").clone() }) } else { bk_base::json!({ "expect": case.at("expect").clone() }) };
    (got, want)
}

#[test]
fn what_a_gadget_says_is_cleaned() {
    use bk_linkextras::{clean_hello, clean_introduction, clean_settings, clean_wifi_change};
    for case in cases("introduction") {
        let got = clean_introduction(case.at("input")).map(|made| {
            let mut out = bk_base::json!({ "publicKey": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&made.public_key), "name": made.name, "board": made.board });
            if let Some(bot) = made.bot_id {
                bk_base::JsonMut::put(&mut out, "botId", Value::String(bot));
            }
            out
        });
        let (got, want) = expect_of(&case, got);
        check(&format!("introduction {}", case.at("input")), &got, &want);
    }
    for case in cases("settings") {
        let (got, want) = expect_of(&case, clean_settings(case.at("patch")).map(Value::Object));
        check(&format!("settings {}", case.at("patch")), &got, &want);
    }
    for case in cases("wifi") {
        let (got, want) = expect_of(&case, clean_wifi_change(case.at("change")));
        check(&format!("wifi {}", case.at("change")), &got, &want);
    }
    for case in cases("hello") {
        let (got, want) = expect_of(&case, Ok(clean_hello(case.at("input"))));
        check(&format!("hello {}", case.at("input")), &got, &want);
    }
}

#[test]
fn the_part_a_gadget_follows() {
    use bk_linkextras::{PartInput, gadget_part};
    for case in cases("part") {
        let input = case.at("input");
        let bots = input.at("bots").as_array().cloned().unwrap_or_default();
        let wifi = input.at("wifi").as_array().cloned().unwrap_or_default();
        let words = |text: &str| {
            let plain = speakable(text);
            let parts = split_for_speech(&plain, LATER_PART_MAX).len();
            (plain, parts)
        };
        let chat = input.has("chat").then(|| input.at("chat"));
        let part = gadget_part(&PartInput {
            device: input.at("device"),
            bots: &bots,
            chat,
            live: input.at("live"),
            voice: input.at("voice"),
            words: &words,
            steps: input.at("steps").as_u64().unwrap_or(0) as usize,
            face: input.has("face").then(|| input.at("face")),
            wifi: &wifi,
            restart: input.at("restart").as_str(),
            now: input.at("now").as_i64().unwrap_or(bk_base::now_ms()),
        });
        let (got, want) = expect_of(&case, Ok(part));
        check(&format!("part {input}"), &got, &want);
    }
}
