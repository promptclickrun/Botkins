//! Behaviour the golden files cannot show: that the data files are the JavaScript's, what a handler sees,
//! and that dates follow the clock and time zone the caller sets.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bk_a2ui::exec::{CallOptions, Handlers, SideEffect, execute_renderer_function_call};
use bk_a2ui::format::{format_date, with_time_zone};
use bk_a2ui::tables::botkins_catalog;
use bk_base::time::with_now;
use serde_json::{Value, json};

fn repo(path: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").join(path)
}

fn read(path: PathBuf) -> Value {
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

#[test]
fn the_botkins_catalog_is_the_one_the_javascript_ships() {
    assert_eq!(botkins_catalog(), &read(repo("mobile/link-host/a2ui-botkins-catalog.json")));
    let ours = std::fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("data/botkins-catalog.json")).unwrap_or_default();
    let theirs = std::fs::read(repo("mobile/link-host/a2ui-botkins-catalog.json")).unwrap_or_default();
    assert_eq!(ours, theirs, "run `node tests/tables.mjs` in crates/bk-a2ui");
}

#[tokio::test]
async fn a_confirmed_link_is_opened_once_and_asked_about_first() {
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let (asked, opened) = (seen.clone(), seen.clone());
    let handlers = Handlers {
        confirm_side_effect: Some(Box::new(move |effect: SideEffect| {
            if let Ok(mut seen) = asked.lock() {
                seen.push(format!("ask {}", effect.args["url"]));
            }
            Box::pin(async { Ok(true) })
        })),
        open_url: Some(Box::new(move |url| {
            if let Ok(mut seen) = opened.lock() {
                seen.push(format!("open {url}"));
            }
            Box::pin(async { Ok(()) })
        })),
        ..Handlers::default()
    };
    let message = json!({ "functionCallId": "c1", "callFunction": { "@call": "openUrl", "args": { "url": "https://example.com/a" } } });
    let reply = execute_renderer_function_call(&message, CallOptions { handlers, ..CallOptions::default() }).await;
    assert_eq!(reply.map(|reply| reply["rendererFunctionResponse"]["value"].clone()).ok(), Some(Value::Null));
    assert_eq!(seen.lock().map(|seen| seen.clone()).unwrap_or_default(), ["ask \"https://example.com/a\"", "open https://example.com/a"]);
}

#[tokio::test]
async fn a_link_nobody_confirmed_is_not_opened() {
    let message = json!({ "functionCallId": "c1", "callFunction": { "@call": "openUrl", "args": { "url": "https://example.com/a" } } });
    let reply = execute_renderer_function_call(&message, CallOptions::default()).await;
    let code = reply.map(|reply| reply["rendererFunctionResponse"]["error"]["code"].clone()).ok();
    assert_eq!(code, Some(json!("USER_ACTIVATION_REQUIRED")));
}

#[test]
fn a_date_is_read_in_the_zone_the_caller_sets() {
    let when = json!("2026-01-15T03:30:00Z");
    let in_zone = |zone: &str| with_time_zone(zone, || format_date(Some(&when), "yyyy-MM-dd HH:mm"));
    assert_eq!(in_zone("America/New_York"), "2026-01-14 22:30");
    assert_eq!(in_zone("Asia/Tokyo"), "2026-01-15 12:30");
}

#[test]
fn now_follows_the_clock_the_caller_sets() {
    let at = |ms: i64| with_now(ms, bk_base::time::now_ms);
    assert_eq!(at(1_768_480_245_123), 1_768_480_245_123);
    assert_eq!(at(5), 5);
}
