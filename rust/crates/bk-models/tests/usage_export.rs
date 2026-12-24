//! The Usage export around the window's layout: which reports it is given, the plans' secrets left out, the size a
//! phone can be sent, and the picture. The layout and the host are made up here.

use std::sync::Mutex;

use bk_base::{Json, Map, Value};
use bk_models::usage_export::{ExportContext, ExportLayout, ExportTools, FileBody, HtmlParts, MAX_FILE, file_answer, usage_export_file};
use bk_state::{Doc, Run, State};

const NOW: i64 = 1_796_482_800_000;

/// A layout that writes what it was given, so a test can read it.
struct Layout;

impl ExportLayout for Layout {
    fn check_request(&self, request: &Value) -> Result<Value, String> {
        match request.text("format") {
            Some("csv" | "html" | "png") => {}
            _ => return Err("Choose CSV, PNG or HTML.".to_owned()),
        }
        let mut checked = request.as_object().cloned().unwrap_or_default();
        checked.entry("days").or_insert(7.into());
        Ok(Value::Object(checked))
    }

    fn name(&self, checked: &Value) -> String {
        format!("usage.{}", checked.text("format").unwrap_or("txt"))
    }

    fn tab_csv(&self, report: &Value, tab: &str, limits: &[Value]) -> String {
        format!("tab={tab};turns={};limits={}", report.at("totals").at("turns"), bk_base::js::stringify(&Value::Array(limits.to_vec())))
    }

    fn html(&self, parts: &HtmlParts) -> String {
        let big = parts.request.number("big").unwrap_or(0.0) as usize;
        format!(
            "<html>{}|{}|{}|{}{}</html>",
            parts.report.at("days"),
            parts.full.at("days"),
            parts.limits.len(),
            (parts.model_name)("opus", Some("claude")),
            "x".repeat(big)
        )
    }

    fn width(&self, checked: &Value) -> u32 {
        if checked.text("orientation") == Some("portrait") { 430 } else { 1200 }
    }
}

/// A host with plans and a snapshot that says what it was asked.
struct Host {
    limits: Result<Vec<Value>, String>,
    picture: Option<Result<Vec<u8>, String>>,
    asked: Mutex<Vec<(u32, u32)>>,
}

impl ExportTools for Host {
    async fn limits(&self) -> Result<Vec<Value>, String> {
        self.limits.clone()
    }

    async fn snapshot(&self, _html: &str, width: u32, scale: u32) -> Option<Result<Vec<u8>, String>> {
        self.asked.lock().expect("the lock").push((width, scale));
        self.picture.clone()
    }

    fn model_name(&self, id: &str, provider: Option<&str>) -> String {
        format!("{id}@{}", provider.unwrap_or("?"))
    }
}

fn host(picture: Option<Result<Vec<u8>, String>>) -> Host {
    let plan = serde_json::json!({
        "provider": "claude", "name": "Claude", "plan": "Max", "token": "sk-secret", "accessToken": "abc",
        "limits": [{ "label": "Session", "percentUsed": 40, "secret": "x", "resetsAt": 5 }],
        "note": "n", "error": "", "account": { "email": "me@example.com" }
    });
    Host { limits: Ok(vec![plan]), picture, asked: Mutex::new(Vec::new()) }
}

fn state() -> State {
    let mut state = State::default();
    let run = serde_json::json!({
        "id": "a", "chatId": "c1", "title": "One", "status": "Completed", "time": NOW - 3_600_000, "finished": NOW - 3_000_000,
        "model": { "model": "opus", "provider": "claude", "harness": "botkins" }, "usage": { "input": 100, "output": 10, "cacheRead": 900, "cacheWrite": 0 }
    });
    state.add_run(Run::from_map(run.as_object().cloned().expect("an object")));
    state
}

fn export(request: Value, host: &Host, unlimited: bool) -> bk_base::Result<bk_models::usage_export::ExportFile> {
    let state = state();
    let context = ExportContext { state: &state, time_zone: Some("UTC"), now: NOW, layout: &Layout, tools: host, unlimited };
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("a runtime");
    runtime.block_on(usage_export_file(&request, &context))
}

fn text_of(file: &bk_models::usage_export::ExportFile) -> &str {
    match &file.body {
        FileBody::Text(text) => text,
        FileBody::Bytes(_) => "",
    }
}

#[test]
fn a_views_csv_is_its_tab_and_the_plans_show_no_secrets() {
    let file = export(serde_json::json!({ "format": "csv", "tab": "limits", "scope": "view" }), &host(None), false).expect("an export");
    assert_eq!(file.name, "usage.csv");
    let text = text_of(&file);
    assert!(text.starts_with("tab=limits;turns=1;limits=[{"), "{text}");
    for secret in ["sk-secret", "abc", "me@example.com", "secret", "resetsAt", "\"error\""] {
        assert!(!text.contains(secret), "{secret} leaked: {text}");
    }
    assert!(text.contains("\"plan\":\"Max\"") && text.contains("\"percentUsed\":40") && text.contains("\"note\":\"n\""), "{text}");
    // A tab that isn't Limits asks the host for no plans.
    let other = export(serde_json::json!({ "format": "csv", "tab": "models", "scope": "view" }), &host(None), false).expect("an export");
    assert!(text_of(&other).ends_with("limits=[]"));
}

#[test]
fn the_full_csv_is_every_turn() {
    let file = export(serde_json::json!({ "format": "csv", "tab": "models", "scope": "full" }), &host(None), false).expect("an export");
    let text = text_of(&file);
    assert!(text.starts_with("time,date,bot,chat,title,status,trigger,model,input_tokens"), "{text}");
    assert_eq!(text.lines().count(), 2, "{text}");
    assert!(text.contains(",Completed,"), "{text}");
}

#[test]
fn a_page_for_a_view_and_for_everything() {
    let view = export(serde_json::json!({ "format": "html", "tab": "models", "scope": "view" }), &host(None), false).expect("an export");
    assert_eq!(text_of(&view), "<html>7|7|0|opus@claude</html>");
    // The full page reads the plans too, whatever the tab.
    let full = export(serde_json::json!({ "format": "html", "tab": "models", "scope": "full" }), &host(None), false).expect("an export");
    assert_eq!(text_of(&full), "<html>7|7|1|opus@claude</html>");
    // A plans lookup that fails counts as none.
    let broken = Host { limits: Err("no".into()), ..host(None) };
    let none = export(serde_json::json!({ "format": "html", "tab": "limits", "scope": "full" }), &broken, false).expect("an export");
    assert_eq!(text_of(&none), "<html>7|7|0|opus@claude</html>");
}

#[test]
fn a_picture_is_the_page_drawn_by_the_host() {
    let picture = host(Some(Ok(vec![137, 80, 78, 71])));
    let file = export(serde_json::json!({ "format": "png", "tab": "models", "scope": "view", "orientation": "portrait" }), &picture, false).expect("an export");
    assert_eq!(file.to_json(), serde_json::json!({ "name": "usage.png", "base64": "iVBORw==" }));
    export(serde_json::json!({ "format": "png", "tab": "models", "scope": "full", "orientation": "portrait" }), &picture, false).expect("an export");
    export(serde_json::json!({ "format": "png", "tab": "models", "scope": "full", "orientation": "landscape" }), &picture, false).expect("an export");
    // A long portrait page at twice the pixels would be too big for a phone.
    assert_eq!(*picture.asked.lock().expect("the lock"), vec![(430, 2), (430, 1), (1200, 2)]);
}

#[test]
fn a_computer_that_cannot_draw_says_so() {
    let error = export(serde_json::json!({ "format": "png", "tab": "models", "scope": "view" }), &host(None), false).expect_err("a refusal");
    assert_eq!(error.message(), "This computer can't make a picture. Export HTML or CSV instead.");
    let error = export(serde_json::json!({ "format": "png", "tab": "models", "scope": "view" }), &host(Some(Err("the window is gone".into()))), false)
        .expect_err("a refusal");
    assert_eq!(error.message(), "the window is gone");
}

#[test]
fn a_request_that_is_not_one_of_the_choices_is_refused_in_words() {
    let error = export(serde_json::json!({ "format": "pdf" }), &host(None), false).expect_err("a refusal");
    assert_eq!(error.message(), "Choose CSV, PNG or HTML.");
}

#[test]
fn a_file_too_large_for_a_phone_is_refused_unless_it_stays_on_the_computer() {
    let request = serde_json::json!({ "format": "html", "tab": "models", "scope": "view", "big": MAX_FILE });
    let error = export(request.clone(), &host(None), false).expect_err("a refusal");
    assert_eq!(error.message(), "That file is 4 MB, and at most 4 MB can be sent in one piece. Export less at once, or export it on the computer itself.");
    let file = export(request, &host(None), true).expect("a file on the computer itself");
    assert!(text_of(&file).len() > MAX_FILE);
    let large = file_answer("a.txt", FileBody::Text("x".repeat(5_500_000))).expect_err("a refusal");
    assert!(large.message().starts_with("That file is 5.5 MB, and at most 4 MB"), "{}", large.message());
    assert!(file_answer("a.bin", FileBody::Bytes(vec![0; MAX_FILE])).is_ok());
    let mut map = Map::new();
    map.insert("name".into(), "a.txt".into());
    assert_eq!(
        file_answer("a.txt", FileBody::Text(String::new())).expect("a file").to_json(),
        Value::Object({
            map.insert("text".into(), "".into());
            map
        })
    );
}
