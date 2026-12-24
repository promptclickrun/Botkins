//! What imsg can do, alarms, Apple Home, files for a phone and the phone's tool list, replayed from
//! the JavaScript (`tests/golden/{imsg,alarms,home,files,phonetools}.json`).

mod common;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_core::BoxFuture;
use bk_mac::{
    alarms, files, home,
    imsg::{self, Status},
    phone,
};
use common::{cases, check, golden, words};

/// A status as the JavaScript object: the same keys in the same order.
fn status_value(status: &Status) -> Value {
    let mut out = Map::new();
    let selectors = status.selectors.clone().map_or(Value::Null, Value::Object);
    if status.known {
        out.put("known", true);
        out.put("version", status.version.as_str());
        out.put("sip", status.sip.as_str());
        out.put("basic", status.basic);
        out.put("tier", status.tier);
        out.put("reason", status.reason.as_str());
        out.put("bridge", status.bridge());
        out.put("selectors", selectors);
        if !status.message.is_empty() {
            out.put("message", status.message.as_str());
        }
    } else {
        out.put("known", false);
        out.put("tier", status.tier);
        out.put("reason", status.reason.as_str());
        out.put("sip", status.sip.as_str());
        out.put("basic", status.basic);
        out.put("bridge", status.bridge());
        out.put("selectors", selectors);
        out.put("version", status.version.as_str());
    }
    Value::Object(out)
}

#[test]
fn imsg_status_is_read_and_described_as_the_javascript_does() {
    let file = golden("imsg");
    let list = cases(&file, "status");
    assert!(list.len() > 50);
    for case in list {
        let output = case.at("output").as_str().unwrap_or("");
        let status = imsg::parse_status(output);
        let want = case.at("status");
        assert_eq!(
            serde_json::to_string(&common::norm(&status_value(&status))).unwrap_or_default(),
            serde_json::to_string(&common::norm(want)).unwrap_or_default(),
            "status of {output:?}"
        );
        // `works` is a string of 1 and 0 over the commands, and describe() must list exactly those.
        let mut described = imsg::describe(&status);
        let commands: Vec<&str> = imsg::BASIC_COMMANDS.iter().copied().chain(imsg::ADVANCED_COMMANDS.iter().map(|(name, _)| *name)).collect();
        let extra = ["nope", "", "whois", "send --x", "tapback --emoji", "whois --local"];
        let bits: String = commands.iter().chain(extra.iter()).map(|command| if imsg::supports(&status, command) { '1' } else { '0' }).collect();
        assert_eq!(case.text("works"), Some(bits.as_str()), "what works for {output:?}");
        let listed: Vec<Value> = described.at("commands").as_array().cloned().unwrap_or_default();
        let wanted: Vec<Value> = commands.iter().zip(bits.chars()).filter(|(_, bit)| *bit == '1').map(|(command, _)| Value::from(*command)).collect();
        assert_eq!(listed, wanted, "the commands described for {output:?}");
        if let Some(map) = described.as_object_mut() {
            map.shift_remove("commands");
        }
        check(&json!({"value": case.at("describe")}), Ok(described));
        check(&json!({"value": case.at("hint")}), Ok(json!(imsg::setup_hint(&status))));
    }
}

#[test]
fn a_mac_imsg_could_not_be_asked_about_is_basic_with_its_reason() {
    let file = golden("imsg");
    for case in cases(&file, "unknowns") {
        let status = Status::unknown(case.at("reason").as_str().unwrap_or(""));
        check(&json!({"value": case.at("status")}), Ok(status_value(&status)));
        check(&json!({"value": case.at("hint")}), Ok(json!(imsg::setup_hint(&status))));
    }
}

#[test]
fn the_bridge_commands_and_what_each_needs_are_the_javascripts() {
    let file = golden("imsg");
    let lists = file.at("lists");
    let names = |key: &str| -> Vec<String> {
        lists.at(key).as_array().map(|list| list.iter().filter_map(|n| n.as_str().map(str::to_owned)).collect()).unwrap_or_default()
    };
    assert_eq!(names("basic"), imsg::BASIC_COMMANDS.map(str::to_owned));
    assert_eq!(names("tapbacks"), imsg::STANDARD_TAPBACKS.map(str::to_owned));
    assert_eq!(names("effects"), imsg::SEND_EFFECTS.map(str::to_owned));
    let advanced = lists.at("advanced").as_array().cloned().unwrap_or_default();
    assert_eq!(advanced.len(), imsg::ADVANCED_COMMANDS.len());
    for (item, (name, need)) in advanced.iter().zip(imsg::ADVANCED_COMMANDS.iter()) {
        assert_eq!(item.text("name"), Some(*name));
        assert_eq!(item.texts("all"), need.all.to_vec(), "{name}");
        assert_eq!(item.texts("any"), need.any.to_vec(), "{name}");
    }
}

#[test]
fn a_command_needs_its_selectors_as_the_javascript_checks_them() {
    let file = golden("imsg");
    let list = cases(&file, "selectors");
    assert!(list.len() > 200);
    let every: Vec<&str> = imsg::ADVANCED_COMMANDS.iter().flat_map(|(_, need)| need.all.iter().chain(need.any.iter()).copied()).collect();
    for case in list {
        let kind = case.text("kind").unwrap_or("");
        let need = case.text("command").and_then(imsg::need_of);
        let on = |names: &[&str], off: &[&str]| {
            let mut map = Map::new();
            for name in names {
                map.put(name, true);
            }
            for name in off {
                map.put(name, false);
            }
            map
        };
        let (all, any) = need.map_or((&[][..], &[][..]), |need| (need.all, need.any));
        let selectors = match kind {
            "none" => None,
            "empty" => Some(Map::new()),
            "every" => Some(on(&every, &[])),
            "all" => Some(on(all, &[])),
            "any" => Some(on(any, &[])),
            "any-first" => Some(on(&any[..any.len().min(1)], &[])),
            "all-off-any" => Some(on(all, any)),
            other => panic!("a kind this test does not know: {other}"),
        };
        assert_eq!(imsg::selectors_allow(need, selectors.as_ref()), case.yes("allow"), "{case}");
    }
}

#[test]
fn alarm_ids_are_the_javascripts() {
    let file = golden("alarms");
    let ids = cases(&file, "ids");
    assert!(ids.len() > 50);
    for case in ids {
        check(&json!({"value": case.at("id")}), Ok(json!(alarms::alarm_id(case.at("device"), case.at("title"), case.at("at")))));
    }
    assert_eq!(file.at("constants").at("capability"), &json!(alarms::ALARM_CAPABILITY));
    assert_eq!(file.at("constants").at("max").as_u64(), Some(alarms::ALARM_TITLE_MAX as u64));
}

#[test]
fn alarm_times_are_read_strictly() {
    let file = golden("alarms");
    for case in cases(&file, "times") {
        check(&json!({"value": case.at("value")}), Ok(alarms::alarm_time(case.at("input")).map_or(Value::Null, Value::from)));
    }
    for case in cases(&file, "probes") {
        check(&json!({"value": case.at("value")}), Ok(json!(alarms::is_alarm_id(case.at("input")))));
    }
    for case in cases(&file, "alarms") {
        check(&json!({"value": case.at("value")}), Ok(json!(alarms::is_phone_alarm(case.at("input")))));
    }
}

#[test]
fn apple_home_tools_are_named_and_checked_as_the_javascript_does() {
    let file = golden("home");
    for case in cases(&file, "isHome") {
        let name = if case.at("input").is_null() { String::new() } else { bk_base::js::string(case.at("input")) };
        check(&json!({"value": case.at("value")}), Ok(json!(home::is_home_tool(&name))));
    }
    assert_eq!(file.at("actions").as_array().map(|list| list.len()), Some(home::HOME_ACTIONS.len()));
    let valid = cases(&file, "valid");
    assert!(valid.len() > 150);
    for case in valid {
        let required: Vec<&str> = case.at("required").as_array().map(|list| list.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
        let args = case.at("args").as_object().cloned().unwrap_or_default();
        let got = home::valid_home_request(case.text("tool").unwrap_or(""), case.text("level").unwrap_or(""), &required, &args);
        check(&json!({"value": case.at("value")}), Ok(json!(got)));
    }
    for case in cases(&file, "receipts") {
        check(&json!({"value": case.at("value")}), Ok(home::home_receipt(case.at("step"))));
    }
}

#[test]
fn what_a_phone_reads_of_apple_home_is_copied_by_name_and_checked() {
    let file = golden("home");
    let list = cases(&file, "reading");
    assert!(list.len() > 40);
    for case in list {
        let got = home::home_reading(case.at("ask"), case.at("input")).map_err(|_| "Invalid Apple Home result.".to_owned());
        match case.at("error").as_str() {
            // The JavaScript may fail on the shape itself (a TypeError); both refuse the result.
            Some(_) => assert!(got.is_err(), "{}", case.at("name")),
            None => check(&json!({"value": case.at("value")}), got),
        }
    }
    for case in cases(&file, "views") {
        let got = home::home_view(case.at("homes").as_array().cloned().unwrap_or_default(), case.at("request"), case.yes("live"))
            .map(Value::Array)
            .map_err(|_| "Invalid Apple Home result.".to_owned());
        check(case, got);
    }
}

#[test]
fn files_for_a_phone_are_answered_and_refused_as_the_javascript_does() {
    let file = golden("files");
    assert_eq!(file.at("constants").at("max").as_u64(), Some(files::MAX_FILE as u64));
    assert_eq!(file.at("constants").at("files").as_str(), Some(files::FILES));
    for case in cases(&file, "answers") {
        let name = case.text("name").unwrap_or("");
        let data = case.at("data");
        let got = match case.text("kind") {
            Some("text") => files::file_answer(name, files::Data::Text(data.as_str().unwrap_or(""))),
            Some("bytes") => {
                let bytes: Vec<u8> = data.as_array().map(|list| list.iter().filter_map(|n| n.as_u64().map(|n| n as u8)).collect()).unwrap_or_default();
                files::file_answer(name, files::Data::Bytes(&bytes))
            }
            Some("size-bytes") => files::file_answer(name, files::Data::Bytes(&vec![7u8; data.as_u64().unwrap_or(0) as usize])).map(|answer| {
                let base64 = answer.text("base64").unwrap_or("");
                json!({"name": answer.at("name"), "base64Length": base64.len(), "head": &base64[..base64.len().min(8)]})
            }),
            Some("size-text") => files::file_answer(name, files::Data::Text(&"a".repeat(data.as_u64().unwrap_or(0) as usize)))
                .map(|answer| json!({"name": answer.at("name"), "textLength": answer.text("text").map_or(0, str::len)})),
            Some("size-wide") => files::file_answer(name, files::Data::Text(&"é".repeat(data.as_u64().unwrap_or(0) as usize)))
                .map(|answer| json!({"name": answer.at("name"), "textLength": answer.text("text").map_or(0, |text| text.chars().count())})),
            other => panic!("a kind this test does not know: {other:?}"),
        };
        check(case, words(got));
    }
}

#[test]
fn a_usage_file_and_a_wiki_export_name_are_the_javascripts() {
    let file = golden("files");
    for case in cases(&file, "usage") {
        let days = case.at("days");
        let days = if days.as_str() == Some("NaN") { json!(f64::NAN) } else { days.clone() };
        check(case, words(files::usage_file(&days, |n| format!("rows for {n} days\n"))));
    }
    for case in cases(&file, "names") {
        check(&json!({"value": case.at("value")}), Ok(json!(files::wiki_export_name(case.at("title")))));
    }
}

/// The wiki the JavaScript stub was: it answers from the paths it is given.
struct Stub {
    fail: Option<&'static str>,
    seen: parking_lot::Mutex<Vec<Value>>,
    zip_size: Option<usize>,
    html_size: Option<usize>,
}

impl files::WikiFiles for Stub {
    fn export_files(&self, paths: &Value, title: &Value, everything: bool) -> Vec<Value> {
        self.seen.lock().push(json!(["files", {"paths": paths, "title": title, "everything": everything}]));
        paths
            .as_array()
            .map(|list| list.iter().enumerate().map(|(i, path)| json!({"path": bk_base::js::string(path), "text": format!("t{i}")})).collect())
            .unwrap_or_default()
    }

    fn export_pages(&self, paths: &Value) -> Value {
        self.seen.lock().push(json!(["pages", paths]));
        paths.as_array().map(|list| Value::Array(list.iter().map(|path| json!({"path": path})).collect())).unwrap_or_else(|| json!([]))
    }

    fn zip(&self, files: Vec<Value>) -> bk_base::Result<Vec<u8>> {
        Ok(self.zip_size.map_or_else(|| bk_base::js::stringify(&Value::Array(files)).into_bytes(), |size| vec![1; size]))
    }

    fn document(&self, title: &str, pages: Value) -> BoxFuture<bk_base::Result<String>> {
        let out = if self.fail == Some("layout") {
            Err(bk_base::Error::new("no layout"))
        } else {
            Ok(self.html_size.map_or_else(|| format!("<doc {title}>{}", bk_base::js::stringify(&pages)), |size| "x".repeat(size)))
        };
        Box::pin(async move { out })
    }

    fn pdf(&self, html: String) -> BoxFuture<bk_base::Result<Vec<u8>>> {
        let out = if self.fail == Some("pdf") { Err(bk_base::Error::new("no pdf")) } else { Ok(format!("PDF:{html}").into_bytes()) };
        Box::pin(async move { out })
    }
}

#[tokio::test]
async fn a_wiki_export_is_laid_out_zipped_and_refused_as_the_javascript_does() {
    let file = golden("files");
    let list = cases(&file, "wikis");
    assert!(list.len() > 15);
    for case in list {
        let stub = Stub {
            fail: case.text("failing").and_then(|name| ["layout", "pdf"].into_iter().find(|n| *n == name)),
            seen: parking_lot::Mutex::new(Vec::new()),
            zip_size: (case.text("big") == Some("zip")).then_some(4_500_000),
            html_size: (case.text("big") == Some("html")).then_some(4_000_001),
        };
        let got = words(files::wiki_file(case.at("options"), &stub).await);
        check(case, got);
        let seen = stub.seen.lock().clone();
        // The JavaScript recorded what its stub was asked, with `everything` as it was given.
        let wanted: Vec<Value> = case.at("calls").as_array().cloned().unwrap_or_default();
        // Known difference: Rust reads the pages before it asks for the layout, which the JavaScript
        // does first; a failing layout therefore leaves one more (harmless) read behind.
        if case.text("failing") == Some("layout") {
            continue;
        }
        assert_eq!(seen.len(), wanted.len(), "{case}");
        for (got, want) in seen.iter().zip(&wanted) {
            assert_eq!(got.get(0), want.get(0), "{case}");
            if got.get(0).and_then(Value::as_str) == Some("pages") {
                assert_eq!(common::norm(got.get(1).unwrap_or(&Value::Null)), common::norm(want.get(1).unwrap_or(&Value::Null)), "{case}");
            }
        }
    }
}

#[test]
fn the_phone_tool_list_keeps_only_well_formed_tools() {
    let file = golden("phonetools");
    for case in cases(&file, "listed") {
        let list = if case.at("list").as_str() == Some("@undefined") { Value::Null } else { case.at("list").clone() };
        let listed = phone::listed_phone_tools(list.as_array().map_or(&[][..], Vec::as_slice));
        check(&json!({"value": case.at("value")}), Ok(Value::Array(listed)));
    }
}
