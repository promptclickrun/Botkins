//! What this Mac's imsg can do, and the iMessage adapter's pure helpers, against what the JavaScript answers (tests/golden/imsg.json).

mod common;

use bk_base::{Json, Map, Value, js};
use bk_channels::{
    adapters::imessage::{
        channel_capabilities, is_automation_permission_block, is_full_disk_permission_block, normalize_imsg_event, permission_waiting_detail, presence_args,
        tier_label,
    },
    imsg::{
        ADVANCED_COMMANDS, BASIC_COMMANDS, IMSG_INSTALL_COMMAND, IMSG_INSTALL_URL, IMSG_MISSING, NO_DISK_ACCESS, describe_capabilities, option,
        parse_imsg_status, selectors_allow, setup_hint, supports, unknown_status,
    },
};
use common::{golden, norm, same, same_ok};

fn cases(name: &str) -> Vec<Value> {
    golden("imsg.json").at(name).as_array().cloned().unwrap_or_default()
}

fn is(want: &Value, got: Value) {
    assert_eq!(norm(&got), norm(want));
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(js::string).collect()).unwrap_or_default()
}

/// The commands the vectors ask about, in the order the generator listed them.
fn commands() -> Vec<String> {
    let mut all: Vec<String> = BASIC_COMMANDS.iter().map(|name| (*name).to_owned()).collect();
    all.extend(ADVANCED_COMMANDS.iter().map(|(name, _)| (*name).to_owned()));
    all.extend(["typing", "read", "unknown-command", "", "edit", "chat-delete", "chat-leave"].map(str::to_owned));
    all
}

#[test]
fn the_command_lists_and_the_words_are_the_javascripts() {
    let golden = golden("imsg.json");
    let lists = golden.at("commands");
    assert_eq!(strings(lists.at("basic")), BASIC_COMMANDS.map(str::to_owned));
    assert_eq!(strings(lists.at("advanced")), ADVANCED_COMMANDS.map(|(name, _)| name.to_owned()));
    let words = golden.at("words");
    assert_eq!(words.text("missing"), Some(IMSG_MISSING.as_str()));
    assert_eq!(words.text("noDisk"), Some(NO_DISK_ACCESS));
    assert_eq!(words.at("install").text("command"), Some(IMSG_INSTALL_COMMAND));
    assert_eq!(words.at("install").text("url"), Some(IMSG_INSTALL_URL));
}

#[test]
fn status_reports_are_read_as_the_javascript_reads_them() {
    let all = cases("statuses");
    assert!(all.len() > 20);
    for case in &all {
        same_ok(case, parse_imsg_status(case.text("output").unwrap_or_default()));
    }
    for case in cases("unknown") {
        let reason = if case.text("reason") == Some("undefined") { "" } else { case.text("reason").unwrap_or_default() };
        // The JavaScript has no default reason for an undefined one; only the words it was given matter.
        if reason.is_empty() {
            continue;
        }
        same_ok(&case, unknown_status(reason));
    }
}

#[test]
fn what_a_status_supports_and_says_matches() {
    let statuses = cases("statuses");
    let commands = commands();
    let all = cases("supportCases");
    assert!(all.len() > 15);
    for case in &all {
        let status = statuses[case.at("at").as_u64().unwrap_or_default() as usize].at("ok").clone();
        let want: Vec<bool> =
            case.at("supports").as_array().map(|items| items.iter().map(|item| item.as_bool().unwrap_or(false)).collect()).unwrap_or_default();
        let got: Vec<bool> = commands.iter().map(|command| supports(&status, command)).collect();
        assert_eq!(got, want, "supports for {status}");
        is(case.at("describe"), describe_capabilities(Some(&status)));
        assert_eq!(case.text("hint"), Some(setup_hint(&status).as_str()), "hint for {status}");
        assert_eq!(case.text("label"), Some(tier_label(&status)), "label for {status}");
        let channel = channel_capabilities(&status);
        let shown = case.at("channel");
        assert_eq!(shown.at("maxLength").as_u64(), Some(channel.max_length as u64));
        assert_eq!(shown.text("markdownFlavor"), Some(channel.markdown_flavor));
        assert_eq!(shown.flag("threads"), Some(channel.threads));
        assert_eq!(shown.flag("files"), Some(channel.files));
        assert_eq!(shown.flag("typing"), Some(channel.typing), "typing for {status}");
        assert_eq!(shown.flag("readReceipts"), Some(channel.read_receipts), "read receipts for {status}");
        assert_eq!(shown.text("tier"), channel.tier);
    }
}

#[test]
fn a_mac_nobody_asked_is_basic() {
    let golden = golden("imsg.json");
    let none = golden.at("none");
    let nothing = Value::Null;
    is(none.at("describe"), describe_capabilities(None));
    same_ok(none.at("describeNull"), describe_capabilities(Some(&nothing)));
    let want: Vec<bool> =
        none.at("supportsNone").as_array().map(|items| items.iter().map(|item| item.as_bool().unwrap_or(false)).collect()).unwrap_or_default();
    let got: Vec<bool> = commands().iter().map(|command| supports(&nothing, command)).collect();
    assert_eq!(got, want);
    assert_eq!(none.text("label"), Some(tier_label(&nothing)));
    let channel = channel_capabilities(&nothing);
    assert_eq!(none.at("channel").flag("typing"), Some(channel.typing));
    assert_eq!(none.at("channel").text("tier"), channel.tier);
}

#[test]
fn bridge_selectors_decide_a_command_as_the_javascript_does() {
    let all = cases("selectorCases");
    assert!(all.len() > 150);
    for case in &all {
        let name = case.text("command").unwrap_or_default();
        let need = ADVANCED_COMMANDS.iter().find(|(command, _)| *command == name).map(|(_, need)| *need);
        let selectors: Option<Map> = case.at("selectors").as_object().cloned();
        same_ok(case, Value::Bool(selectors_allow(need, selectors.as_ref())));
    }
    // A command nobody listed is never allowed.
    assert!(!selectors_allow(None, None));
}

#[test]
fn a_presence_signal_names_a_chat_number_or_is_refused() {
    let all = cases("presence");
    assert!(all.len() > 60);
    for case in &all {
        let action = if case.text("action") == Some("undefined") { "" } else { case.text("action").unwrap_or_default() };
        // The generator wrote an undefined chat as the word "undefined"; the JavaScript got nothing at all.
        let chat = match case.at("chat") {
            Value::Null => String::new(),
            Value::String(text) if text == "undefined" => String::new(),
            other => js::string(other),
        };
        same(case, presence_args(action, &chat).map(Value::from));
    }
}

#[test]
fn inbound_imsg_events_are_read_as_the_javascript_reads_them() {
    let all = cases("events");
    assert!(all.len() > 35);
    for case in &all {
        let raw = if case.at("raw") == "undefined" { Value::Null } else { case.at("raw").clone() };
        let aliases = strings(case.at("aliases"));
        let got = normalize_imsg_event(&raw, case.text("handle").unwrap_or_default(), &aliases).unwrap_or(Value::Null);
        same_ok(case, got);
    }
}

#[test]
fn permission_blocks_are_told_apart_as_the_javascript_tells_them() {
    let all = cases("blocks");
    assert!(all.len() > 10);
    for case in &all {
        let text = case.text("text").filter(|text| *text != "undefined").unwrap_or_default();
        same_ok(case.at("automation"), Value::Bool(is_automation_permission_block(text, false)));
        same_ok(case.at("automationTimed"), Value::Bool(is_automation_permission_block(text, true)));
        same_ok(case.at("disk"), Value::Bool(is_full_disk_permission_block(text)));
    }
}

#[test]
fn imsg_options_keep_a_leading_dash_from_passing_for_another_option() {
    for case in cases("options") {
        same(case.at("args"), Ok(Value::from(option(case.text("name").unwrap_or_default(), case.text("value").unwrap_or_default()))));
    }
}

#[test]
fn the_waiting_words_name_the_computer_when_there_is_one() {
    for case in cases("waiting") {
        let label = if case.text("label") == Some("undefined") { "" } else { case.text("label").unwrap_or_default() };
        assert_eq!(case.text("text"), Some(permission_waiting_detail(label).as_str()));
    }
}
