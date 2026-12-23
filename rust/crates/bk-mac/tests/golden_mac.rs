//! iMessage tools, replayed from the JavaScript (`tests/golden/mac_imsg.json`): the programs a tool
//! starts are a stand-in that records what it was asked (never a real imsg or AppleScript).

mod common;

use bk_base::{Json, Value, json};
use bk_mac::{mac, scripts};
use common::{cases, check, digest_matches, dispatch, golden, norm, rig, words};
use sha2::{Digest, Sha256};

#[test]
fn the_applescript_texts_are_the_javascripts_byte_for_byte() {
    let file = golden("mac_imsg");
    for (name, text) in [
        ("MAIL_MAILBOXES", scripts::MAIL_MAILBOXES),
        ("MAIL_SEARCH", scripts::MAIL_SEARCH),
        ("MAIL_READ", scripts::MAIL_READ),
        ("MAIL_MARK", scripts::MAIL_MARK),
        ("MAIL_SEND", scripts::MAIL_SEND),
        ("AUTOMATION_PROBE", scripts::AUTOMATION_PROBE),
    ] {
        let want = file.at("scripts").at(name);
        let hex: String = Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(want.text("sha256"), Some(hex.as_str()), "{name}");
        assert_eq!(want.at("length").as_u64(), Some(bk_base::js::len(text) as u64), "{name}");
    }
}

#[test]
fn the_small_functions_and_words_are_the_javascripts() {
    let file = golden("mac_imsg");
    for case in cases(&file, "field") {
        let input = if case.at("input").as_str() == Some("@undefined") { Value::Null } else { case.at("input").clone() };
        check(&json!({"value": case.at("value")}), Ok(mac::mac_tools_field(&input)));
    }
    for case in cases(&file, "options") {
        let value = case.at("value");
        let text = if value.is_null() { "null".to_owned() } else { bk_base::js::string(value) };
        check(&json!({"value": case.at("result")}), Ok(json!(mac::option(case.text("name").unwrap_or(""), &text))));
    }
    let words = file.at("words");
    assert_eq!(words.text("missing"), Some(mac::IMSG_MISSING));
    assert_eq!(words.text("noDisk"), Some(mac::NO_DISK_ACCESS));
    assert_eq!(words.text("mail"), Some(mac::no_automation("Mail").as_str()));
    assert_eq!(words.text("messages"), Some(mac::no_automation("Messages").as_str()));
    assert_eq!(words.text("other"), Some(mac::no_automation("Calendar").as_str()));
    assert_eq!(words.at("install").text("command"), Some(mac::IMSG_INSTALL_COMMAND));
    assert_eq!(words.at("install").text("url"), Some(mac::IMSG_INSTALL_URL));
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "iMessage and Mail are only on a Mac, and these answers hold its local times; feature.rs tests the refusal elsewhere")]
async fn imessage_tools_start_what_the_javascript_starts_and_answer_what_it_answers() {
    let file = golden("mac_imsg");
    let list = cases(&file, "cases");
    assert!(list.len() > 350);
    for case in list {
        let rig = rig(case, file.at("statuses"));
        let got = words(dispatch(&rig, case.text("method").unwrap_or(""), case.at("args")).await);
        let label = format!("{} {} {}", case.text("method").unwrap_or(""), case.at("args"), case.text("scenario").unwrap_or(""));
        assert_eq!(
            rig.rec.asked().iter().map(norm).collect::<Vec<_>>(),
            case.at("calls").as_array().cloned().unwrap_or_default().iter().map(norm).collect::<Vec<_>>(),
            "calls of {label}"
        );
        match (&got, case.get("value")) {
            (Ok(got), Some(want)) if want.get("@digest").is_some() => assert!(digest_matches(want, got), "digest of {label}"),
            _ => check(case, got),
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
#[cfg_attr(windows, ignore = "iMessage and Mail are only on a Mac, and these answers hold its local times; feature.rs tests the refusal elsewhere")]
async fn mail_tools_run_what_the_javascript_runs_and_answer_what_it_answers() {
    let file = golden("mac_mail");
    let imsg = golden("mac_imsg");
    let list = cases(&file, "cases");
    assert!(list.len() > 200);
    for case in list {
        let rig = rig(case, imsg.at("statuses"));
        let got = words(dispatch(&rig, case.text("method").unwrap_or(""), case.at("args")).await);
        let label = format!("{} {} {}", case.text("method").unwrap_or(""), case.at("args"), case.text("scenario").unwrap_or(""));
        assert_eq!(
            rig.rec.asked().iter().map(norm).collect::<Vec<_>>(),
            case.at("calls").as_array().cloned().unwrap_or_default().iter().map(norm).collect::<Vec<_>>(),
            "calls of {label}"
        );
        match (&got, case.get("value")) {
            (Ok(got), Some(want)) if want.get("@digest").is_some() => assert!(digest_matches(want, got), "digest of {label}"),
            _ => check(case, got),
        }
    }
}
