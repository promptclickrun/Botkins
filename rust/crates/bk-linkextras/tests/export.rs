//! A chat as a transcript: the cases `tests/generate.mjs` recorded from `chat-export.mjs`.

mod common;

use bk_base::{Json, Value, json};
use bk_linkextras::{ChatInput, ExportContext, RunInfo, export_options, export_to, plain_text, render, slug_of, transcript_of};
use common::{check, golden};

fn names(case: &Value, which: &str) -> std::collections::HashMap<String, String> {
    case.at("names")
        .at(which)
        .as_object()
        .map(|map| map.iter().map(|(key, name)| (key.clone(), name.as_str().unwrap_or_default().to_owned())).collect())
        .unwrap_or_default()
}

#[test]
fn chats_come_out_as_the_javascript_wrote_them() {
    let cases = golden("export");
    assert!(cases.len() > 50);
    for (number, case) in cases.iter().enumerate() {
        let label = format!("export #{number} ({} {})", case.at("format"), case.at("chat").at("title"));
        let (bots, people) = (names(case, "bots"), names(case, "people"));
        let bot_name = |id: &str| bots.get(id).cloned().unwrap_or_default();
        let person_name = |id: &str| people.get(id).cloned().unwrap_or_default();
        let runs: Vec<RunInfo> = case.list("runs").iter().filter_map(RunInfo::from_value).collect();
        let cx = ExportContext {
            bot_name: &bot_name,
            person_name: &person_name,
            runs,
            time_zone: case.text("timeZone"),
            include_tools: case.yes("includeTools"),
            fork: case.text("fork"),
            now: case.number("now").unwrap_or_default(),
            hide_alerts: case.flag("hideAlerts").map(|routine| bk_linkextras::ExportAlerts { routine }),
        };
        let format = case.text("format").unwrap_or("md");
        let outcome = ChatInput::from_value(case.at("chat")).and_then(|chat| render(&chat, &cx, format).map(|(head, text)| (chat, head, text)));
        if let Some(want) = case.get("error") {
            let error = outcome.err().unwrap_or_else(|| panic!("{label}: expected the error {want}"));
            check(&label, &json!(error.message()), want);
            continue;
        }
        let (chat, head, text) = outcome.unwrap_or_else(|error| panic!("{label}: {}", error.message()));
        let want = case.at("expect");
        check(&label, &json!(head.name), want.at("name"));
        check(&label, &json!(head.mime), want.at("mime"));
        assert_eq!(text, want.text("text").unwrap_or_default(), "{label}: the text");
        if want.has("transcript") {
            let transcript = transcript_of(&chat, &cx).unwrap_or_else(|error| panic!("{label}: {}", error.message()));
            check(&label, &transcript, want.at("transcript"));
        }
    }
}

#[test]
fn the_pieces_of_a_layout_agree_with_the_javascript() {
    for (number, case) in golden("export-helpers").iter().enumerate() {
        let function = case.text("fn").unwrap_or_default();
        let args = case.list("args");
        let first = args.first().unwrap_or(&Value::Null);
        let label = format!("{function} #{number} {args:?}");
        let got: Result<Value, String> = match function {
            "exportOptions" => export_options(first).map_err(|error| error.message().to_owned()).map(|options| {
                let mut out = json!({ "format": options.format });
                if let Some(fork) = options.fork {
                    out["fork"] = fork.into();
                }
                if options.include_tools {
                    out["includeTools"] = true.into();
                }
                if let Some(zone) = options.time_zone {
                    out["timeZone"] = zone.into();
                }
                out
            }),
            "validTimeZone" => Ok(json!(bk_linkextras::valid_time_zone(first))),
            "slugOf" => Ok(json!(slug_of(first.as_str().unwrap_or_default()))),
            "plainText" => Ok(json!(plain_text(first.as_str().unwrap_or_default()))),
            "csvCell" => Ok(json!(bk_linkextras::csv_cell(&if first.is_null() { String::new() } else { bk_base::js::string(first) }))),
            "cardTitle" => Ok(json!(bk_linkextras::card_title(first))),
            "timeIn" => {
                let (date, label_text, iso) =
                    bk_linkextras::time_in(first.as_f64().unwrap_or_default(), args[1].as_str().unwrap_or_default()).expect("a zone the test names");
                Ok(json!({ "date": date, "label": label_text, "iso": iso }))
            }
            other => panic!("no helper {other}"),
        };
        match (got, case.get("error")) {
            (Ok(got), None) => check(&label, &got, case.at("expect")),
            (Err(got), Some(want)) => check(&label, &json!(got), want),
            (got, want) => panic!("{label}: got {got:?}, the JavaScript gave {want:?} / {:?}", case.get("expect")),
        }
    }
}

#[test]
fn a_zone_this_computer_does_not_know_falls_back_to_its_own() {
    let chat = ChatInput::from_value(&json!({ "id": "c", "messages": [] })).expect("a chat");
    let cx = ExportContext { time_zone: Some("Mars/Base"), now: 1.7e12, ..ExportContext::default() };
    let transcript = transcript_of(&chat, &cx).expect("a transcript");
    assert_ne!(transcript.at("timeZone"), "Mars/Base");
    assert!(!transcript.text("timeZone").unwrap_or_default().is_empty());
}

#[test]
fn a_long_chat_is_written_in_pieces_and_never_held_whole() {
    let messages: Vec<Value> = (0..20_000)
        .map(
            |n| json!({ "role": if n % 2 == 0 { "user" } else { "assistant" }, "text": format!("message number {n}"), "time": 1.7e12 + f64::from(n) * 1000.0 }),
        )
        .collect();
    let chat = ChatInput::from_value(&json!({ "id": "big", "title": "Big", "botId": "b", "messages": messages })).expect("a chat");
    let cx = ExportContext { time_zone: Some("UTC"), now: 1.7e12, ..ExportContext::default() };
    let (mut pieces, mut longest, mut bytes) = (0usize, 0usize, 0usize);
    let head = export_to(&chat, &cx, "csv", &mut |piece| {
        pieces += 1;
        longest = longest.max(piece.len());
        bytes += piece.len();
        Ok(())
    })
    .expect("an export");
    assert_eq!(head.name, "big-2023-11-14.csv");
    assert!(pieces > 20_000, "one piece for each turn");
    assert!(longest < 200 && bytes > 600_000, "no piece is the whole file");
}
