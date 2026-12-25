//! The engine against a real Chrome (headless, a temporary profile, a page from a local server).
//! Skipped on a computer without Chrome, Chromium, Edge or Brave.
//!
//! A browser and its process group as macOS and Linux have them.

#![cfg(unix)]

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json};
use bk_browser::engine::{EngineOptions, FixedSettings, NativeBrowserEngine};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const PAGE: &str = r#"<!doctype html><html><head><title>Test page</title></head><body>
<h1>Hello there</h1>
<form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'sent:' + document.getElementById('q').value + ':' + document.getElementById('s').value">
<label>Search <input id="q" name="q" autocomplete="off"></label>
<select id="s" name="s" aria-label="Kind"><option value="a">Alpha</option><option value="b">Beta</option></select>
<button id="go" type="submit">Go</button></form>
<p id="out"></p><a href="/two">Second page</a>
<div style="height:3000px"></div></body></html>"#;

/// Half an emoji wherever a page can put one, an upload of bytes that Chromium shows as half characters, and a
/// document that is nested deeply.
const ODD: &str = r#"<!doctype html><title>Odd</title><p id="p" tabindex="0"></p><p id="sent"></p><script>
const half = 'cut \ud83d';
console.log(half);
document.title = half;
document.getElementById('p').textContent = half;
document.getElementById('p').setAttribute('aria-label', half);
let at = document.body;
for (let i = 0; i < 100; i++) at = at.appendChild(document.createElement('div'));
fetch('/two', { method: 'POST', body: new Uint8Array([0x1f, 0x8b, 8, 0, 0xed, 0xa0, 0xbd, 0x41]) })
  .then((answer) => { document.getElementById('sent').textContent = 'upload ' + answer.status; });
</script>"#;

async fn serve() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut buffer = vec![0u8; 4096];
                let count = stream.read(&mut buffer).await.unwrap_or(0);
                let head = String::from_utf8_lossy(&buffer[..count]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_owned();
                let body = match path.as_str() {
                    "/two" => "<!doctype html><title>Second</title><p>The second page</p>",
                    "/dialog" => "<!doctype html><title>Dialog</title><button id=\"alert\" onclick=\"setTimeout(() => alert('Hello'), 0)\">Alert</button>",
                    "/odd" => ODD,
                    "/field" => {
                        "<!doctype html><title>Field</title><body style=\"margin:0\"><input style=\"position:fixed;inset:0;width:100%;height:100%\" aria-label=\"Whole page\">"
                    }
                    _ => PAGE,
                };
                let _ = stream
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes(),
                    )
                    .await;
            });
        }
    });
    format!("http://127.0.0.1:{}", address.port())
}

fn engine(dir: &std::path::Path) -> Arc<NativeBrowserEngine> {
    NativeBrowserEngine::new(EngineOptions {
        data_dir: Some(dir.to_path_buf()),
        settings: Arc::new(FixedSettings { display_mode: Some(json!("headless")), persist: false, ..FixedSettings::default() }),
        allow_private: true,
        ..EngineOptions::default()
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_engine_drives_a_real_page_and_leaves_no_browser_behind() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(dir.path());
    if engine.executable().is_none() {
        eprintln!("skipped: no Chrome on this computer");
        return;
    }
    let base = serve().await;
    let call = |name: &'static str, args: Value| {
        let engine = engine.clone();
        async move { engine.call(name, &args, Some("chat-1"), None).await }
    };

    let opened = call("browser_open", json!({"url": format!("{base}/"), "snapshot": true})).await.unwrap();
    assert_eq!(opened.text("title"), Some("Test page"));
    let snapshot = opened.at("snapshot");
    assert_eq!(snapshot.text("title"), Some("Test page"));
    assert!(snapshot.text("text").unwrap().contains("Hello there"));
    let tree = snapshot.text("interactiveTree").unwrap().to_owned();
    assert!(tree.contains("textbox \"Search\""), "{tree}");
    assert!(tree.contains("button \"Go\""), "{tree}");
    let find = |role: &str| snapshot.list("elements").iter().find(|element| element.text("role") == Some(role)).unwrap().text("ref").unwrap().to_owned();
    let (textbox, button, link) = (find("textbox"), find("button"), find("link"));

    let typed = call("browser_type", json!({"ref": textbox, "text": "cats", "clear": true})).await.unwrap();
    assert_eq!((typed.yes("typed"), typed.whole("length")), (true, Some(4)));
    let selected = call("browser_select", json!({"selector": "#s", "label": "Beta"})).await.unwrap();
    assert_eq!(selected.text("value"), Some("b"));
    let clicked = call("browser_click", json!({"ref": button})).await.unwrap();
    assert!(clicked.yes("clicked"));
    let waited = call("browser_wait", json!({"text": "sent:cats:b", "timeoutMs": 3000})).await.unwrap();
    assert!(waited.yes("matched"));
    let scrolled = call("browser_scroll", json!({"direction": "bottom"})).await.unwrap();
    assert!(scrolled.whole("scrollY").unwrap() > 0);
    let evaluated = call("browser_eval", json!({"expression": "document.getElementById('out').textContent"})).await.unwrap();
    assert_eq!(evaluated.text("value"), Some("sent:cats:b"));
    let blocked = call("browser_cdp", json!({"method": "Storage.getCookies"})).await.unwrap_err();
    assert_eq!(blocked.message(), "CDP method \"Storage.getCookies\" is blocked on the built-in browser for security.");

    let batch = call(
        "browser_batch",
        json!({"steps": [{"action": "scroll", "direction": "top"}, {"action": "type", "selector": "#q", "text": "dogs", "clear": true}, {"action": "click", "selector": "#go"}],
               "verify": [{"text": "sent:dogs:b"}], "snapshot": true}),
    )
    .await
    .unwrap();
    assert!(batch.yes("ok"), "{batch}");
    assert_eq!(batch.whole("completedSteps"), Some(3));
    assert!(batch.yes("verified"));

    let navigated = call("browser_navigate", json!({"action": "goto", "url": format!("{base}/two")})).await.unwrap();
    assert_eq!(navigated.text("title"), Some("Second"));
    let back = call("browser_navigate", json!({"action": "back"})).await.unwrap();
    assert_eq!(back.text("title"), Some("Test page"));
    let _ = link;

    let shot = call("browser_screenshot", json!({})).await.unwrap();
    let path = shot.text("path").unwrap();
    assert!(path.contains("browser-shots") && std::fs::metadata(path).unwrap().len() > 100);

    let tabs = call("browser_tabs", json!({})).await.unwrap();
    // The blank tab the browser started with, and the page that was opened.
    assert_eq!(tabs.list("tabs").len(), 2);
    let second = call("browser_open", json!({"url": format!("{base}/two")})).await.unwrap();
    assert_eq!(call("browser_tabs", json!({})).await.unwrap().list("tabs").len(), 3);
    call("browser_close_tab", json!({"tabId": second.at("tabId")})).await.unwrap();
    assert_eq!(call("browser_tabs", json!({})).await.unwrap().list("tabs").len(), 2);

    let refused = call("browser_open", json!({"url": "file:///etc/passwd"})).await.unwrap_err();
    assert!(refused.message().contains("http"), "{}", refused.message());

    assert!(engine.status(true).yes("running"));
    engine.close().await;
    assert!(!engine.status(true).yes("running"));
    tokio::time::sleep(Duration::from_millis(200)).await;
}

/// Whether anything of the browser's process group is still alive.
fn group_alive(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process_group};
    Pid::from_raw(i32::try_from(pid).unwrap()).is_some_and(|pid| test_kill_process_group(pid).is_ok())
}

async fn gone(pid: u32) -> bool {
    for _ in 0..100 {
        if !group_alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_closed_browser_and_a_dropped_engine_leave_no_process_behind() {
    let dir = tempfile::tempdir().unwrap();
    let first = engine(dir.path());
    if first.executable().is_none() {
        eprintln!("skipped: no Chrome on this computer");
        return;
    }
    first.call("browser_tabs", &json!({}), None, None).await.unwrap();
    let pid = first.browser_pid().unwrap();
    first.close().await;
    assert!(gone(pid).await, "closing left browser processes");

    // The host ends without closing: the browser and its helpers go with it.
    let second = engine(dir.path());
    second.call("browser_tabs", &json!({}), None, None).await.unwrap();
    let pid = second.browser_pid().unwrap();
    drop(second);
    assert!(gone(pid).await, "dropping the engine left browser processes");
}

/// Ported from `desktop/test/working-tab-smoke.mjs` (its React viewer is replaced by calls to the working tab): showing the browser controls
/// the exact native page, taking control pauses the tools, input reaches the page, and handing back needs a confirmation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_working_tab_shows_takes_types_into_and_hands_back_the_exact_native_page() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(dir.path());
    if engine.executable().is_none() {
        eprintln!("skipped: no Chrome on this computer");
        return;
    }
    let base = serve().await;
    let working = bk_browser::working::WorkingTab::new(engine.clone());
    let opened = engine.call("browser_open", &json!({"url": format!("{base}/field")}), None, None).await.unwrap();
    let tab = opened.at("tabId").as_u64().unwrap();
    engine.call("browser_snapshot", &json!({"tabId": tab}), None, None).await.unwrap();
    working.target("native", Some(tab), None, None);
    let request = |action: &'static str, options: Value| {
        let working = working.clone();
        async move { working.request(action, "viewer", &options).await }
    };
    let value = || {
        let engine = engine.clone();
        async move { engine.call("browser_eval", &json!({"tabId": tab, "expression": "document.querySelector('input').value"}), None, None).await }
    };
    let shown = request("show", json!({})).await.unwrap();
    assert!(shown.at("frame").text("jpeg").is_some_and(|jpeg| jpeg.len() > 100), "a real picture of the page");
    assert_eq!(shown.text("kind"), Some("native"));
    let lease = request("take", json!({})).await.unwrap().text("lease").unwrap().to_owned();
    let paused = engine.call("browser_snapshot", &json!({"tabId": tab}), None, None).await;
    assert!(paused.is_ok(), "the engine itself is not fenced: the lane is");
    let fenced = working.run("browser_snapshot", |_| async { Ok(json!({})) }, None, false).await.unwrap_err();
    assert!(fenced.message().to_lowercase().contains("paused"), "{}", fenced.message());
    request("input", json!({"lease": lease, "events": [{"type": "click", "x": 0.5, "y": 0.5}, {"type": "text", "text": "ok"}]})).await.unwrap();
    for _ in 0..50 {
        if value().await.unwrap().text("value") == Some("ok") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(value().await.unwrap().text("value"), Some("ok"));
    let asked = request("back", json!({"lease": lease})).await.unwrap_err();
    assert!(asked.message().to_lowercase().contains("confirm") || asked.message().to_lowercase().contains("finish"), "{}", asked.message());
    assert!(working.is_paused());
    request("back", json!({"lease": lease, "confirmed": true})).await.unwrap();
    assert!(!working.is_paused());
    request("stop", json!({})).await.unwrap();
    assert!(!working.has_viewer());
    engine.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_first_blank_tab_still_answers_after_a_dialog_was_dismissed_in_another() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(dir.path());
    if engine.executable().is_none() {
        eprintln!("skipped: no Chrome on this computer");
        return;
    }
    let base = serve().await;
    let call = |name: &'static str, args: Value| {
        let engine = engine.clone();
        async move { engine.call(name, &args, Some("chat-1"), None).await }
    };
    call("browser_tabs", json!({})).await.unwrap();
    call("browser_open", json!({"url": format!("{base}/dialog")})).await.unwrap();
    call("browser_click", json!({"selector": "#alert"})).await.unwrap();
    let dismissed = call("browser_press", json!({"key": "Escape"})).await.unwrap();
    assert_eq!(dismissed.get("dismissedDialog"), Some(&json!(true)));
    let second = call("browser_open", json!({"url": format!("{base}/two")})).await.unwrap();
    call("browser_close_tab", json!({"tabId": second.at("tabId").clone()})).await.unwrap();
    let started = std::time::Instant::now();
    let answer = call("browser_batch", json!({"steps": [{"action": "click", "ref": "e999"}]})).await.unwrap();
    assert!(answer.text("error").unwrap_or("").contains("is stale or unknown"), "{answer}");
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    engine.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_with_half_characters_uploads_and_a_deep_document_keeps_its_browser() {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine(dir.path());
    if engine.executable().is_none() {
        eprintln!("skipped: no Chrome on this computer");
        return;
    }
    let base = serve().await;
    let call = |name: &'static str, args: Value| {
        let engine = engine.clone();
        async move { engine.call(name, &args, Some("chat-1"), None).await }
    };
    let opened = call("browser_open", json!({"url": format!("{base}/odd"), "snapshot": true})).await.unwrap();
    let tab = opened.at("tabId").clone();
    // The upload was held, read and let through.
    let waited = call("browser_wait", json!({"tabId": tab, "text": "upload 200", "timeoutMs": 5000})).await.unwrap();
    assert!(waited.yes("matched"), "{waited}");
    let value = call("browser_eval", json!({"tabId": tab, "expression": "document.title"})).await.unwrap();
    assert_eq!(value.text("value"), Some("cut \u{fffd}"));
    let snapshot = call("browser_snapshot", json!({"tabId": tab})).await.unwrap();
    assert!(snapshot.text("text").unwrap().contains("cut \u{fffd}"), "{snapshot}");
    let document = call("browser_cdp", json!({"tabId": tab, "method": "DOM.getDocument", "params": {"depth": -1}})).await.unwrap();
    assert!(document.at("result").at("root").is_object());
    // More than Chromium itself can send is its own error, and the page is still there.
    call("browser_eval", json!({"tabId": tab, "expression": "for (let i = 0; i < 300; i++) at = at.appendChild(document.createElement('div')); 1"}))
        .await
        .unwrap();
    call("browser_cdp", json!({"tabId": tab, "method": "DOM.getDocument", "params": {"depth": -1}})).await.unwrap_err();
    assert_eq!(call("browser_eval", json!({"tabId": tab, "expression": "1 + 1"})).await.unwrap().whole("value"), Some(2));
    engine.close().await;
}
