//! What the tests of computer use share: a driver program that is made of nothing (the answers of tests/fixtures/fake-cua-driver.mjs of
//! the JavaScript host, kept in a list).

use std::{
    collections::HashMap,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
};

use bk_base::{Error, Json, Result, Value, json};
use bk_computer::{
    Signal,
    driver::Driver,
    tree::{Image, Reply},
};
use bk_core::BoxFuture;
use parking_lot::Mutex;

pub const TINY_JPEG: &str = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

/// A driver program that is made of nothing: the answers of tests/fixtures/fake-cua-driver.mjs, kept in a list.
#[derive(Default)]
pub struct Fake {
    pub log: Mutex<Vec<(String, Value)>>,
    /// The label of the first control changes after this many reads of a window.
    pub changed: AtomicBool,
    pub focused: Mutex<HashMap<i64, String>>,
    pub stopped: AtomicUsize,
}

impl Fake {
    pub fn calls(&self, name: &str) -> Vec<Value> {
        self.log.lock().iter().filter(|(called, _)| called == name).map(|(_, args)| args.clone()).collect()
    }
}

pub fn payload_reply(payload: Value, image: bool) -> Reply {
    let image = image.then(|| Image { data: TINY_JPEG.into(), mime_type: "image/jpeg".into(), width: Value::Null, height: Value::Null });
    Reply { data: payload, image }
}

impl Driver for Fake {
    fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>> {
        let aborted = signal.and_then(Signal::reason);
        self.log.lock().push((name.to_owned(), args.clone()));
        let answer = (|| {
            if let Some(reason) = aborted {
                return Err(reason);
            }
            let pid = args.at("pid").as_i64().unwrap_or(4242);
            match name {
                "list_apps" => {
                    let apps = json!([
                        {"pid": 4242, "name": "Safari", "bundle_id": "com.apple.Safari", "kind": "window", "active": true, "running": true, "windows": [{"window_id": 1001, "title": "Safari - Sign In", "visible": true}]},
                        {"pid": 5151, "name": "Notes", "bundle_id": "com.apple.Notes", "kind": "window", "active": false, "running": true, "windows": [{"window_id": 1002, "title": "Notes - Main", "visible": true}]},
                        {"pid": 1, "name": "systemd", "bundle_id": null, "kind": "daemon", "active": false, "running": true, "windows": []},
                        {"pid": 2, "name": "kthreadd", "bundle_id": null, "kind": "daemon", "active": false, "running": true, "windows": []},
                        {"pid": 8888, "name": "HiddenAgent", "bundle_id": "com.example.HiddenAgent", "kind": "agent", "active": false, "running": true, "windows": [{"window_id": 1009, "title": "Hidden Utility", "visible": false}]},
                        {"pid": 9999, "name": "HelperDaemon", "bundle_id": "com.example.Helper", "kind": "daemon", "active": false, "running": true, "windows": []},
                        {"pid": 0, "name": "About Xfce", "bundle_id": "xfce4-about.desktop", "kind": "installed", "active": false, "running": false, "windows": []}
                    ]);
                    Ok(payload_reply(json!({"apps": apps, "processes": [{"pid": 4242, "name": "Safari"}], "driver_pid": 1}), false))
                }
                "get_window_state" => {
                    let focused = self.focused.lock().get(&pid).cloned();
                    let on = |token: &str| focused.as_deref() == Some(token);
                    let label = if self.changed.load(Ordering::SeqCst) { "Other field" } else { "Search" };
                    let elements = json!([
                        {"element_token": "tok-search", "role": "AXTextField", "label": label, "value": "", "secure": false, "focused": on("tok-search")},
                        {"element_token": "tok-needs-escalation", "role": "AXButton", "label": "Open", "secure": false},
                        {"element_token": "tok-password", "role": "AXSecureTextField", "label": "Password", "value": "", "secure": true, "focused": on("tok-password")},
                        {"element_token": "tok-submit", "role": "AXButton", "label": "Sign In", "secure": false, "focused": on("tok-submit")}
                    ]);
                    let data = json!({"pid": pid, "app": "Safari", "window_id": args.at("window_id").as_i64().unwrap_or(1001), "window_title": "Safari - Sign In", "ui_tree_revision": 1, "elements": elements});
                    Ok(payload_reply(data, args.at("include_screenshot").as_bool() == Some(true)))
                }
                "click" | "double_click" | "right_click" | "type_text" | "set_value" | "hotkey" | "press_key" | "scroll" | "drag" => {
                    if let Some(token) = args.text("element_token") {
                        self.focused.lock().insert(pid, token.to_owned());
                    }
                    let mode = args.text("delivery_mode").unwrap_or("background").to_owned();
                    let escalate = args.text("element_token") == Some("tok-needs-escalation");
                    let data = json!({
                        "ok": true, "action": name, "pid": pid, "window_id": 1001, "app": "Safari", "window_title": "Safari - Sign In",
                        "element_token": args.at("element_token"), "delivery_mode": mode,
                        "effect": {"delivered": true, "method": if mode == "background" { "ax_action" } else { "cgevent" }, "pointer_moved": mode == "foreground", "focus_changed": mode == "foreground"},
                        "escalation": if escalate { json!({"suggested": true, "reason": "Control ignored background AXPress; retry with delivery_mode: foreground."}) } else { json!({"suggested": false}) }
                    });
                    Ok(payload_reply(data, true))
                }
                other => Err(Error::new(format!("unknown tool: {other}"))),
            }
        })();
        Box::pin(async move { answer })
    }

    fn stop(&self) {
        self.stopped.fetch_add(1, Ordering::SeqCst);
    }
}
