//! The pure parts of the crate, against what the JavaScript modules answer (`tests/golden/*.json`, made by
//! `tests/generate.mjs` from the real modules).

mod support;

use base64::Engine as _;
use bk_base::{Json, Map, Value, json::json};
use bk_voice::{
    citations::strip_citation_links,
    context,
    desk::ask_bot,
    digest::{
        Hashes, filter_sensitive_source, find_sensitive_match, format_voice_digest, hashes_equal, parse_voice_digest, sanitize_and_validate_digest_body,
        strip_hidden_chars, truncate_utf8_body,
    },
    history::VoiceTurns,
    hold::{HOLD_KEY_CHOICES, MAC_HOLD_MONITOR_SCRIPT, hold_dictate_field, permission_prompts},
    languages::display_name,
    rules::{self, clean_bot_voice, effective_live, effective_tts, effective_working},
    speak::{self, Heard, Location, Notes},
    wav,
};
use support::{cases, expand, load};

fn unb64(text: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(text).expect("a base64 text in the golden file")
}

fn floats_of(text: &str) -> Vec<f32> {
    unb64(text).as_chunks::<4>().0.iter().map(|bytes| f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])).collect()
}

fn same_floats(got: &[f32], want: &str, what: &str) {
    let want = floats_of(want);
    assert_eq!(got.len(), want.len(), "{what}: the number of samples");
    for (at, (got, want)) in got.iter().zip(&want).enumerate() {
        assert!(got.to_bits() == want.to_bits() || (got.is_nan() && want.is_nan()), "{what}: sample {at} is {got} and should be {want}");
    }
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// The test's reading of `{ value }` or `{ error }`.
fn outcome(out: &Value) -> Result<&Value, &str> {
    match out.text("error") {
        Some(error) => Err(error),
        None => Ok(out.at("value")),
    }
}

#[test]
fn wav_matches_javascript() {
    let golden = load("wav");
    for case in cases(&golden, "encode") {
        let samples = floats_of(case.at("in").text("samples").unwrap());
        let rate = case.at("in").whole("rate").unwrap() as u32;
        assert_eq!(b64(&wav::encode_wav(&samples, rate)), case.text("out").unwrap());
    }
    for case in cases(&golden, "decode") {
        let bytes = unb64(case.text("in").unwrap());
        match (wav::decode_wav(&bytes), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => {
                same_floats(&got.samples, want.text("samples").unwrap(), "decode");
                assert_eq!(i64::from(got.rate), want.whole("rate").unwrap());
            }
            (Err(got), Err(want)) => assert_eq!(got.message(), want),
            (got, want) => panic!("decode: got {got:?}, want {want:?}"),
        }
    }
    for case in cases(&golden, "resample") {
        let input = case.at("in");
        let samples = floats_of(input.text("samples").unwrap());
        same_floats(&wav::resample(&samples, input.whole("from").unwrap() as u32, input.whole("to").unwrap() as u32), case.text("out").unwrap(), "resample");
    }
    for case in cases(&golden, "pcm") {
        let input = case.at("in");
        same_floats(&wav::pcm16_to_mono(&unb64(input.text("pcm").unwrap()), input.whole("channels").unwrap() as usize), case.text("out").unwrap(), "pcm");
    }
    for case in cases(&golden, "normalize") {
        let bytes = unb64(case.text("in").unwrap());
        match (wav::normalize_wav(&bytes), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => assert_eq!(b64(&got), want.as_str().unwrap()),
            (Err(got), Err(want)) => assert_eq!(got.message(), want),
            (got, want) => panic!("normalize: got {got:?}, want {want:?}"),
        }
    }
    for case in cases(&golden, "stt") {
        assert_eq!(wav::is_stt_wav(&unb64(case.text("in").unwrap())), case.at("out").as_bool().unwrap());
    }
    for case in cases(&golden, "fromPcm") {
        let input = case.at("in");
        assert_eq!(b64(&wav::wav_from_pcm(&unb64(input.text("pcm").unwrap()), input.whole("rate").unwrap() as u32)), case.text("out").unwrap());
    }
    for case in cases(&golden, "speech") {
        let input = case.at("in");
        let file = match input.as_str() {
            Some(text) => unb64(text),
            None => {
                // A square wave, made from its recipe.
                let (count, amp) = (input.whole("count").unwrap(), input.whole("amp").unwrap() as i16);
                let (from, to) = (input.whole("from").unwrap_or(0), input.whole("to").unwrap_or(count));
                let pcm: Vec<u8> =
                    (0..count).flat_map(|at| if at >= from && at < to { if at % 40 < 20 { amp } else { -amp } } else { 0 }.to_le_bytes()).collect();
                wav::wav_from_pcm(&pcm, 16000)
            }
        };
        assert_eq!(wav::wav_has_speech(&file), case.at("out").as_bool().unwrap(), "speech of {input}");
    }
}

#[test]
fn speakable_text_matches_javascript() {
    let golden = load("speech");
    for case in cases(&golden, "strip") {
        assert_eq!(strip_citation_links(case.text("in").unwrap()), case.text("out").unwrap(), "{}", case.at("in"));
    }
    for case in cases(&golden, "speakable") {
        assert_eq!(speak::speakable(case.text("in").unwrap()), case.text("out").unwrap(), "{}", case.at("in"));
    }
    for case in cases(&golden, "split") {
        let input = case.at("in");
        let want: Vec<&str> = case.at("out").as_array().unwrap().iter().map(|part| part.as_str().unwrap()).collect();
        let text = expand(input.at("text"));
        assert_eq!(speak::split_sentences(text.as_str().unwrap(), input.whole("max").unwrap() as usize), want, "split of {input}");
    }
    for case in cases(&golden, "cut") {
        let input = case.at("in");
        let text = expand(input.at("text"));
        assert_eq!(speak::cut_for_speech(text.as_str().unwrap(), input.whole("max").unwrap() as usize), case.text("out").unwrap(), "cut of {input}");
    }
}

fn heard_of(messages: &Value) -> Vec<(String, String, bool, Option<String>)> {
    messages
        .as_array()
        .unwrap()
        .iter()
        .rev()
        .map(|message| {
            (
                message.text("role").unwrap_or("").to_owned(),
                message.text("text").unwrap_or("").to_owned(),
                message.truthy("interim"),
                message.text("botId").map(str::to_owned),
            )
        })
        .collect()
}

fn location_of(value: &Value) -> Option<Location> {
    let given = value.as_object().filter(|given| !given.is_empty())?;
    Some(Location {
        place: given.get("place").and_then(Value::as_str).map(str::to_owned),
        coordinates: given.get("latitude").and_then(Value::as_f64).zip(given.get("longitude").and_then(Value::as_f64)),
    })
}

fn bots_of(value: &Value) -> Vec<(String, String)> {
    value.as_array().unwrap().iter().map(|bot| (bot.text("id").unwrap().to_owned(), bot.text("name").unwrap().to_owned())).collect()
}

/// A text against what the golden file holds: the text itself, or its length and SHA-256 when it is long.
fn same(got: &str, want: &Value, what: &str) {
    match want.as_str() {
        Some(text) => assert_eq!(got, text, "{what}"),
        None => {
            assert_eq!(got.encode_utf16().count() as u64, want.at("len").as_u64().unwrap(), "{what}: length");
            assert_eq!(bk_voice::digest::sha256_hex(got.as_bytes()), want.text("sha").unwrap(), "{what}: bytes");
        }
    }
}

#[test]
fn live_instructions_match_javascript() {
    let golden = load("live");
    let fixtures = golden.at("fixtures");
    for case in cases(&golden, "instructions") {
        let input = case.at("in");
        let bot = expand(input.at("bot"));
        let messages = heard_of(fixtures.at(input.text("messages").unwrap()));
        let heard = messages.iter().map(|(role, text, interim, bot)| Heard { role, text, interim: *interim, bot_id: bot.as_deref() });
        let notes = Notes::of(&expand(input.at("notes")));
        let info = speak::BotInfo { name: bot.text("name"), role: bot.text("role"), instructions: bot.text("instructions") };
        let location = location_of(input.at("location"));
        let got = speak::live_instructions(info, heard, &bots_of(input.at("bots")), &notes, location.as_ref());
        same(&got, case.at("out"), &format!("instructions of {input}"));
    }
    for case in cases(&golden, "transcripts") {
        let input = case.at("in");
        let messages = heard_of(fixtures.at(input.text("messages").unwrap()));
        let heard = messages.iter().map(|(role, text, interim, bot)| Heard { role, text, interim: *interim, bot_id: bot.as_deref() });
        let got = speak::live_transcript(
            heard,
            input.text("botName").unwrap(),
            &bots_of(input.at("bots")),
            input.text("userName").unwrap(),
            input.whole("budget").unwrap() as usize,
        );
        assert_eq!(got, case.text("out").unwrap(), "transcript of {input}");
    }
    for case in cases(&golden, "contexts") {
        let input = expand(case.at("in"));
        let context = if input.as_str() == Some("undefined") { Value::Null } else { input };
        match (speak::live_context_of(&context), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => {
                let got = got.map(|location| {
                    let mut out = Map::new();
                    if let Some(place) = location.place {
                        out.insert("place".into(), json!(place));
                    }
                    if let Some((latitude, longitude)) = location.coordinates {
                        out.insert("latitude".into(), bk_base::json::number(latitude));
                        out.insert("longitude".into(), bk_base::json::number(longitude));
                    }
                    Value::Object(out)
                });
                let want = want.get("location").cloned();
                assert_eq!(got, want, "context {context}");
            }
            (Err(got), Err(want)) => assert_eq!(got.message(), want, "context {context}"),
            (got, want) => panic!("context {context}: got {got:?}, want {want:?}"),
        }
    }
    for case in cases(&golden, "ack") {
        let name = case.text("in").unwrap();
        assert_eq!(speak::ack_first_rule(if name.is_empty() { "the bot" } else { name }), case.text("out").unwrap());
    }
    for case in cases(&golden, "desk") {
        let input = case.at("in");
        let bot = input.at("bot");
        let got = speak::desk_instructions(bot.text("name"), bot.text("role"), bot.text("instructions"), input.text("profile").unwrap());
        assert_eq!(got, case.text("out").unwrap(), "desk instructions of {input}");
    }
    assert_eq!(speak::ASK_BOT_DESCRIPTION, golden.at("ask").text("description").unwrap());
    assert_eq!(&ask_bot(), golden.at("ask").at("tool"));
}

fn voice_of(input: &Value) -> Value {
    if input.as_str() == Some("undefined") { Value::Null } else { expand(input) }
}

fn choice(pairs: &[(&str, Value)]) -> Value {
    Value::Object(pairs.iter().filter(|(_, value)| !value.is_null()).map(|(key, value)| ((*key).to_owned(), value.clone())).collect())
}

fn text_of(value: &Option<String>) -> Value {
    value.as_ref().map_or(Value::Null, |text| json!(text))
}

#[test]
fn bot_voices_match_javascript() {
    let golden = load("rules");
    for case in cases(&golden, "check") {
        let input = voice_of(case.at("in"));
        let want = case.at("out").at("value");
        let got = match rules::check_bot_voice(&input) {
            Ok(voice) => json!({"voice": voice}),
            Err(error) => json!({"error": error}),
        };
        assert_eq!(&got, want, "check of {input}");
    }
    for case in cases(&golden, "clean") {
        let input = voice_of(case.at("in"));
        assert_eq!(&clean_bot_voice(&input).unwrap_or(Value::Null), case.at("out"), "clean of {input}");
    }
    for case in cases(&golden, "field") {
        let input = voice_of(case.at("in"));
        match (rules::bot_voice_field(&input), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => assert_eq!(&got.unwrap_or(Value::Null), want, "field of {input}"),
            (Err(got), Err(want)) => assert_eq!(got.message(), want, "field of {input}"),
            (got, want) => panic!("field of {input}: got {got:?}, want {want:?}"),
        }
    }
    for case in cases(&golden, "tts") {
        let input = case.at("in");
        let over = Some(input.at("override")).filter(|over| !over.is_null());
        let got = effective_tts(input.at("shared"), over);
        let speed = got.speed.map_or(Value::Null, bk_base::json::number);
        let want = choice(&[("provider", got.provider.clone()), ("model", text_of(&got.model)), ("voice", text_of(&got.voice)), ("speed", speed)]);
        assert_eq!(&want, case.at("out"), "tts of {input}");
    }
    for case in cases(&golden, "working") {
        let input = case.at("in");
        assert_eq!(effective_working(input.at("shared"), input.text("own")), case.text("out").unwrap(), "working of {input}");
    }
    for case in cases(&golden, "live") {
        let input = case.at("in");
        let over = Some(input.at("override")).filter(|over| !over.is_null());
        let asked = Some(input.at("asked")).filter(|asked| !asked.is_null());
        let got = effective_live(input.at("shared"), over, asked);
        let want = choice(&[("provider", got.provider.clone()), ("model", text_of(&got.model)), ("voice", text_of(&got.voice))]);
        assert_eq!(&want, case.at("out"), "live of {input}");
    }
}

fn hashes_of(value: &Value) -> Hashes {
    value.as_object().map(|map| map.iter().map(|(key, hash)| (key.clone(), hash.as_str().unwrap().to_owned())).collect()).unwrap_or_default()
}

fn digest_json(digest: &bk_voice::digest::Digest) -> Value {
    let hashes: Map = digest.source_hashes.iter().map(|(key, hash)| (key.clone(), json!(hash))).collect();
    json!({"formatVersion": digest.format_version, "generatedAt": digest.generated_at, "sourceHashes": hashes, "body": digest.body, "bytes": digest.bytes})
}

#[test]
fn digest_text_matches_javascript() {
    let golden = load("digest");
    for case in cases(&golden, "sensitive") {
        assert_eq!(find_sensitive_match(case.text("in").unwrap()).map_or(Value::Null, |found| json!(found)), *case.at("out"), "{}", case.at("in"));
    }
    for case in cases(&golden, "filter") {
        assert_eq!(filter_sensitive_source(expand(case.at("in")).as_str().unwrap()), case.text("out").unwrap(), "{}", case.at("in"));
    }
    for case in cases(&golden, "hidden") {
        assert_eq!(strip_hidden_chars(expand(case.at("in")).as_str().unwrap()), case.text("out").unwrap(), "{}", case.at("in"));
    }
    for case in cases(&golden, "sanitize") {
        match (sanitize_and_validate_digest_body(expand(case.at("in")).as_str().unwrap()), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => assert_eq!(&json!(got), want, "{}", case.at("in")),
            (Err(got), Err(want)) => assert_eq!(got.message(), want, "{}", case.at("in")),
            (got, want) => panic!("sanitize of {}: got {got:?}, want {want:?}", case.at("in")),
        }
    }
    for case in cases(&golden, "truncate") {
        let input = case.at("in");
        assert_eq!(truncate_utf8_body(input.text("body").unwrap(), input.whole("max").unwrap() as usize), case.text("out").unwrap(), "{input}");
    }
    for case in cases(&golden, "format") {
        let input = case.at("in");
        let body = expand(input.at("body"));
        let got = format_voice_digest(1, input.text("generatedAt").unwrap(), &hashes_of(input.at("sourceHashes")), body.as_str().unwrap());
        match (got, outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => {
                assert_eq!(got.full, want.text("full").unwrap());
                assert_eq!(got.bytes as i64, want.whole("bytes").unwrap());
                // The body is what follows the frontmatter.
                let rest = got.full.split_once("\n---\n").map(|(_, rest)| rest).unwrap();
                assert_eq!(format!("{}\n", got.body), rest);
            }
            (Err(got), Err(want)) => assert_eq!(got.message(), want),
            (got, want) => panic!("format: got {:?}, want {want:?}", got.map(|made| made.full)),
        }
    }
    for case in cases(&golden, "parse") {
        let input = expand(case.at("in"));
        let got = parse_voice_digest(input.as_str().unwrap()).map_or(Value::Null, |digest| digest_json(&digest));
        assert_eq!(&got, case.at("out"), "parse of {}", case.at("in"));
    }
    for case in cases(&golden, "equal") {
        let input = case.at("in");
        let (a, b) = (input.at("a"), input.at("b"));
        let got = !a.is_null() && !b.is_null() && hashes_equal(&hashes_of(a), &hashes_of(b));
        assert_eq!(got, case.at("out").as_bool().unwrap(), "{input}");
    }
    // The capability the apps are told of, and the files whose change moves the digest.
    assert_eq!(context::BOT_VOICE_CONTEXT, "bot-voice-context-v1");
    assert_eq!(context::VOICE_CONTEXT_PROFILE_FILES, ["IDENTITY.md", "USER.md", "PROACTIVE_PREFERENCES.md"]);
}

#[test]
fn hold_dictate_matches_javascript() {
    let golden = load("hold");
    for case in cases(&golden, "field") {
        let input = case.at("in");
        let marker = |value: &Value| if value.as_str() == Some("undefined") { None } else { Some(value.clone()) };
        let (patch, current) = (marker(input.at("patch")), marker(input.at("current")));
        match (hold_dictate_field(patch.as_ref(), current.as_ref()), outcome(case.at("out"))) {
            (Ok(got), Ok(want)) => assert_eq!(got.to_value(), *want, "{input}"),
            (Err(got), Err(want)) => assert_eq!(got.message(), want, "{input}"),
            (got, want) => panic!("hold field {input}: got {got:?}, want {want:?}"),
        }
    }
    let choices: Vec<Value> = HOLD_KEY_CHOICES
        .iter()
        .map(|choice| json!({"id": choice.id, "label": choice.label, "description": choice.description, "keyCodes": choice.key_codes, "altKeyCodes": choice.alt_key_codes}))
        .collect();
    assert_eq!(&Value::Array(choices), golden.at("choices"));
    assert_eq!(MAC_HOLD_MONITOR_SCRIPT, golden.text("script").unwrap());
    assert_eq!(&permission_prompts(), golden.at("prompts"));
}

#[test]
fn turns_match_javascript() {
    let golden = load("history");
    for case in cases(&golden, "sequences") {
        let mut turns = VoiceTurns::new(case.text("in").unwrap());
        for step in case.at("out").as_array().unwrap() {
            let item = step.text("item").unwrap();
            let got = match step.text("op").unwrap() {
                "claim" => json!(turns.claim()),
                "output" => {
                    let output = turns.output(item);
                    json!({"afterVoiceId": output.after_voice_id, "runId": output.run_id})
                }
                "tell" => {
                    turns.tell(&format!("run-{item}"));
                    Value::Null
                }
                "input" => json!(turns.input(item)),
                "start" => {
                    turns.start(item);
                    Value::Null
                }
                _ => {
                    turns.finish_output(item);
                    Value::Null
                }
            };
            assert_eq!(&got, step.at("out"), "{} after {step}", case.at("in"));
        }
    }
}

#[test]
fn language_names_match_javascript() {
    for case in cases(&load("languages"), "names") {
        assert_eq!(display_name(case.text("in").unwrap()), case.text("out").unwrap(), "{}", case.at("in"));
    }
}
