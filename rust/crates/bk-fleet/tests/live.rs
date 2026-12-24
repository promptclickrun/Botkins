//! The address checks and the offer exchange of `live-endpoints.mjs` against what the JavaScript gave
//! (tests/golden/live.json), with the post of the offer replaced by one that records what it was given.

use async_trait::async_trait;
use bk_base::Error;
use bk_base::json::{Json, Value, json};
use bk_fleet::live_endpoints::{OfferReply, Offers, WRONG_PLACE, check_session, exchange_offer, provider_address};
use parking_lot::Mutex;

fn load() -> Value {
    let path = format!("{}/tests/golden/live.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"))).expect("golden is JSON")
}

#[test]
fn the_sentence_is_the_javascripts() {
    assert_eq!(load().at("wrongPlace").as_str(), Some(WRONG_PLACE));
}

#[test]
fn an_address_is_the_providers_when_the_javascript_says_so() {
    let golden = load();
    let providers: Vec<&str> = golden.list("providers").iter().filter_map(Value::as_str).collect();
    let mut checked = 0;
    for row in golden.list("providerAddress") {
        let (address, scheme, answers) = (&row[0], row[1].as_str().unwrap().trim_end_matches(':'), row[2].as_str().unwrap());
        // `String(address)` in the JS: a number or a list is its text, `null` is "null", a missing one is "undefined"; none of them is an address.
        let given = address.as_str().map(|_| address);
        for (provider, want) in providers.iter().zip(answers.chars()) {
            assert_eq!(provider_address(provider, given, scheme), want == '1', "{provider} {address} {scheme}");
            checked += 1;
        }
    }
    assert!(checked > 800);
}

#[test]
fn a_session_is_checked_as_the_javascript_checks_it() {
    let golden = load();
    let mut count = 0;
    for case in golden.list("sessions") {
        let azure = case.get("azureOrigin").and_then(Value::as_str);
        let got = check_session(&case["session"], case["webrtc"].as_bool().unwrap(), azure);
        match &case["out"] {
            Value::Number(one) if one.as_u64() == Some(1) => assert!(got.is_ok(), "{case}: {got:?}"),
            Value::Number(_) => assert_eq!(got.expect_err("refused").message(), WRONG_PLACE, "{case}"),
            other => assert_eq!(got.expect_err("refused").message(), other.as_str().unwrap(), "{case}"),
        }
        count += 1;
    }
    assert!(count > 80);
}

struct Recorder {
    reply: Result<OfferReply, Error>,
    sent: Mutex<Vec<Value>>,
}

#[async_trait]
impl Offers for Recorder {
    async fn post(&self, url: &str, token: &str, sdp: &str) -> bk_base::Result<OfferReply> {
        self.sent.lock().push(json!({ "url": url, "auth": format!("Bearer {token}"), "sdp": bk_base::js::len(sdp) }));
        self.reply.clone()
    }
}

#[tokio::test]
async fn an_offer_goes_to_the_provider_and_the_answer_comes_back_as_the_javascript_has_it() {
    let golden = load();
    let mut count = 0;
    for case in golden.list("exchanges") {
        let reply = if case["reply"].get("fail").is_some() {
            Err(Error::new("fetch failed"))
        } else {
            let reply = &case["reply"];
            Ok(OfferReply {
                ok: reply["ok"].as_bool().unwrap(),
                status: reply["status"].as_u64().unwrap() as u16,
                text: reply["text"].as_str().unwrap().to_owned(),
                location: reply.get("location").and_then(Value::as_str).map(str::to_owned),
            })
        };
        let sdp = match &case["sdp"] {
            Value::String(text) => text.clone(),
            Value::Object(long) => format!("{}{}", long["from"].as_str().unwrap(), "a".repeat(long["total"].as_u64().unwrap() as usize - 3)),
            _ => String::new(),
        };
        let recorder = Recorder { reply, sent: Mutex::new(Vec::new()) };
        let got = exchange_offer(&case["session"], &sdp, &recorder, Some("https://my-res.openai.azure.com")).await;
        match case["out"].get("ok") {
            Some(want) => assert_eq!(&got.expect("an answer"), want, "{case}"),
            None => assert_eq!(got.expect_err("an error").message(), case["out"]["error"].as_str().unwrap(), "{case}"),
        }
        let sent = recorder.sent.lock();
        match case.get("sent").filter(|sent| !sent.is_null()) {
            Some(want) => {
                assert_eq!(sent.len(), 1, "{case}");
                assert_eq!(sent[0]["url"], want["url"], "{case}");
                assert_eq!(sent[0]["auth"], want["auth"], "{case}");
                assert_eq!(sent[0]["sdp"], want["sdp"], "{case}");
                assert_eq!(want["method"], "POST");
            }
            None => assert!(sent.is_empty(), "nothing is sent for {case}"),
        }
        count += 1;
    }
    assert!(count > 50);
}
