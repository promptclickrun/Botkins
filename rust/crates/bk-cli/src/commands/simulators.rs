//! The commands of `desktop/cli/commands/simulators.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::node_error,
};
use base64::{Engine, alphabet, engine::GeneralPurpose, engine::general_purpose::NO_PAD};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/simulators.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("simulators", Node::group("Run, inspect and control iOS Simulators and Android Emulators", vec![
                ("status", Node::leaf("Show simulator status, local capabilities, MIT toolchain and paired Node Hosts", "botkins simulators status", simulators_status)),
                ("install", Node::leaf("Install the optional pinned MIT simulator toolchain (expo-device-hub + agent-device)", "botkins simulators install", simulators_install)),
                ("hosts", Node::leaf("List local and paired Node Hosts that can run simulators", "botkins simulators hosts", simulators_hosts)),
                ("list", Node::leaf("List available iOS Simulators and Android Emulators", "botkins simulators list [--host <id|local|all>]", simulators_list)
                    .options(vec![Opt::text("host", "id", "Target host id, `local`, or `all`")])),
                ("boot", Node::leaf("Boot an iOS Simulator or Android Emulator", "botkins simulators boot <device-id> [--host <id>] [--platform ios|android]", simulators_boot)
                    .options(vec![Opt::text("host", "id", "Target host id (default local)"), Opt::text("platform", "ios|android", "Device platform")])),
                ("shutdown", Node::leaf("Shut down a running simulator or emulator", "botkins simulators shutdown <device-id> [--host <id>] [--platform ios|android]", simulators_shutdown)
                    .options(vec![Opt::text("host", "id", "Target host id (default local)"), Opt::text("platform", "ios|android", "Device platform")])),
                ("frame", Node::leaf("Capture one frame from a booted simulator", "botkins simulators frame <device-id> [--host <id>] [--platform ios|android] [--out <file>]", simulators_frame)
                    .options(vec![Opt::text("host", "id", "Target host id (default local)"), Opt::text("platform", "ios|android", "Device platform"), Opt::text("out", "file", "Write the captured image bytes to this path")])),
                ("input", Node::leaf("Send tap, swipe, text or hardware key input to a booted simulator", "botkins simulators input <device-id> (--tap x,y | --swipe x1,y1,x2,y2 | --text <str> | --key <name>) [--host <id>] [--platform ios|android]", simulators_input)
                    .options(vec![Opt::text("host", "id", "Target host id (default local)"), Opt::text("platform", "ios|android", "Device platform"), Opt::text("tap", "x,y", "Normalized tap point (0..1,0..1)"), Opt::text("swipe", "x1,y1,x2,y2", "Normalized swipe endpoints"), Opt::text("text", "text", "Text to type"), Opt::text("key", "home|back|lock|enter|backspace|volume_up|volume_down", "Hardware key")])),
                ("open", Node::leaf("Open a live device simulator tab in a chat's side pane", "botkins simulators open <chat-id> [--device <id>] [--host <id>] [--platform ios|android]", simulators_open)
                    .options(vec![Opt::text("device", "id", "Optional device id"), Opt::text("host", "id", "Target host id (default local)"), Opt::text("platform", "ios|android", "Device platform")])),
            ])),
    ]
}

/// `String(value ?? "")` with its control characters taken out, 200 units at most.
fn safe(value: Option<&Value>) -> String {
    let text: String = jsv::show_or(value, "").chars().filter(|c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}')).collect();
    js::head(&text, 200).to_owned()
}

fn said(value: &Value, key: &str) -> String {
    safe(get(value, key))
}

/// `safe(value.reason || "unavailable")`.
fn reason(value: Option<&Value>) -> String {
    let reason = field(value, "reason");
    if yes(reason) { safe(reason) } else { "unavailable".to_owned() }
}

fn status_text(status: &Value) -> String {
    let local = get(status, "local");
    let ios = field(local, "ios");
    let android = field(local, "android");
    let toolchain = get(status, "toolchain");
    let android_text = if yes(field(android, "available")) {
        let avds = length(field(android, "avds"));
        if avds > 0 { format!("ready ({avds} AVD)") } else { "ready".to_owned() }
    } else {
        reason(android)
    };
    let rows: Vec<Vec<String>> = [
        ("Enabled", if yes(get(status, "enabled")) { "yes" } else { "no (turn on with `botkins preferences set deviceSimulators true`)" }.to_owned()),
        ("Bot control", if yes(get(status, "agentControl")) { "yes (attended owner chats)" } else { "no" }.to_owned()),
        ("Platform", format!("{} ({})", safe(field(local, "platform")), safe(field(local, "arch")))),
        ("iOS (xcrun simctl)", if yes(field(ios, "available")) { "ready".to_owned() } else { reason(ios) }),
        ("Android (adb)", android_text),
        (
            "MIT toolchain",
            if yes(field(toolchain, "installed")) {
                format!("installed ({})", safe(field(field(toolchain, "packages"), "expoDeviceHub")))
            } else {
                "not installed (run `botkins simulators install`)".to_owned()
            },
        ),
        ("Paired Node Hosts", length(get(status, "remoteHosts")).to_string()),
    ]
    .into_iter()
    .map(|(name, value)| vec![name.to_owned(), value])
    .collect();
    // The two columns have no headings.
    table(&["", ""], &rows).split_once('\n').map_or_else(String::new, |(_, rest)| rest.to_owned())
}

fn hosts_text(hosts: &Value) -> String {
    let all = items(Some(hosts));
    if all.is_empty() {
        return "No simulator hosts available.".to_owned();
    }
    let flag = |host: &Value, key: &str, on: &str, off: &str| if yes(get(host, key)) { on } else { off }.to_owned();
    let rows: Vec<Vec<String>> = all
        .iter()
        .map(|host| {
            vec![
                said(host, "id"),
                said(host, "name"),
                flag(host, "local", "local", "node"),
                flag(host, "ios", "yes", "no"),
                flag(host, "android", "yes", "no"),
                flag(host, "online", "online", "offline"),
            ]
        })
        .collect();
    table(&["ID", "NAME", "WHERE", "IOS", "ANDROID", "STATE"], &rows)
}

fn devices_text(result: &Value) -> String {
    let devices = items(get(result, "devices"));
    let mut lines = Vec::new();
    if devices.is_empty() {
        lines.push("No simulators found.".to_owned());
    } else {
        let rows: Vec<Vec<String>> = devices
            .iter()
            .map(|device| {
                let host = if yes(get(device, "hostName")) { said(device, "hostName") } else { said(device, "hostId") };
                vec![host, said(device, "platform"), said(device, "state"), said(device, "name"), said(device, "id")]
            })
            .collect();
        lines.push(table(&["HOST", "PLATFORM", "STATE", "NAME", "ID"], &rows));
    }
    let errors = items(get(result, "errors"));
    if !errors.is_empty() {
        lines.push(String::new());
        lines.extend(errors.iter().map(|one| format!("Note ({}): {}", said(one, "hostName"), said(one, "error"))));
    }
    lines.join("\n")
}

fn given<'a>(context: &'a Context, name: &str) -> Option<&'a str> {
    context.opt(name).filter(|value| !value.is_empty())
}

/// `{ hostId, deviceId, platform? }` of the device that the first word names.
fn device(context: &Context) -> Map {
    let mut data = Map::new();
    data.insert("hostId".to_owned(), json!(given(context, "host").unwrap_or("local")));
    data.insert("deviceId".to_owned(), json!(context.args[0]));
    if let Some(platform) = given(context, "platform") {
        data.insert("platform".to_owned(), json!(platform));
    }
    data
}

fn simulators_status(context: &mut Context) -> Result<i32> {
    let status = context.call("simulators.status", [])?;
    context.print_with(&status, status_text);
    Ok(Exit::OK)
}

fn simulators_install(context: &mut Context) -> Result<i32> {
    let status = context.call("simulators.install", [])?;
    context.print_with(&status, status_text);
    Ok(Exit::OK)
}

fn simulators_hosts(context: &mut Context) -> Result<i32> {
    let hosts = context.call("simulators.hosts", [])?;
    context.print_with(&hosts, hosts_text);
    Ok(Exit::OK)
}

fn simulators_list(context: &mut Context) -> Result<i32> {
    let host = given(context, "host").unwrap_or("all").to_owned();
    let result = context.call("simulators.list", [json!({"hostId": host})])?;
    context.print_with(&result, devices_text);
    Ok(Exit::OK)
}

fn power(context: &mut Context, method: &str, missing: &str, done: &str) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage(missing));
    }
    let data = device(context);
    let result = context.call(method, [Value::Object(data)])?;
    context.print_with(&result, |result| format!("{done} {} ({}).", said(result, "deviceId"), said(result, "platform")));
    Ok(Exit::OK)
}

fn simulators_boot(context: &mut Context) -> Result<i32> {
    power(context, "simulators.boot", "Give the device id to boot: `botkins simulators boot <device-id>`.", "Booted")
}

fn simulators_shutdown(context: &mut Context) -> Result<i32> {
    power(context, "simulators.shutdown", "Give the device id to shut down: `botkins simulators shutdown <device-id>`.", "Shut down")
}

/// `Buffer.from(text, "base64")`: what is not of the alphabet is passed over, and "=" ends it.
fn from_base64(text: &str) -> Vec<u8> {
    let mut clean: String = text
        .chars()
        .take_while(|c| *c != '=')
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if clean.len() % 4 == 1 {
        clean.pop();
    }
    GeneralPurpose::new(&alphabet::STANDARD, NO_PAD.with_decode_allow_trailing_bits(true)).decode(clean).unwrap_or_default()
}

fn simulators_frame(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the device id: `botkins simulators frame <device-id> [--out frame.jpg]`."));
    }
    let data = device(context);
    let frame = context.call("simulators.frame", [Value::Object(data)])?;
    let out = given(context, "out").map(str::to_owned);
    if let Some(out) = &out {
        let payload = get(&frame, "data").filter(|data| !data.is_null()).or_else(|| get(&frame, "dataBase64"));
        let Some(payload) = payload.and_then(Value::as_str).filter(|payload| !payload.is_empty()) else {
            return Err(CliError::new("Simulator frame response did not include image data."));
        };
        std::fs::write(out, from_base64(payload)).map_err(|error| CliError::new(node_error(&error, "open", Some(out))))?;
    }
    context.print_with(&frame, |frame| {
        let written = out.as_ref().map_or_else(String::new, |out| format!(" -> {out}"));
        format!("Captured {}x{} {} ({} bytes){written}.", show(get(frame, "width")), show(get(frame, "height")), said(frame, "mime"), show(get(frame, "bytes")))
    });
    Ok(Exit::OK)
}

/// `count` coordinates between 0 and 1, in "x,y,…".
fn coordinates(raw: &str, count: usize) -> Option<Vec<f64>> {
    let parts: Vec<f64> = raw.split(',').map(|part| js::to_number(&json!(js::trim(part)))).collect();
    (parts.len() == count && parts.iter().all(|n| n.is_finite() && (0.0..=1.0).contains(n))).then_some(parts)
}

fn simulators_input(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the device id and one of --tap, --swipe, --text or --key."));
    }
    let point = |n: f64| bk_base::json::number(n);
    let (kind, action) = if let Some(tap) = given(context, "tap") {
        let Some(at) = coordinates(tap, 2) else {
            return Err(usage("Give --tap as two normalized coordinates between 0 and 1 (for example 0.5,0.5)."));
        };
        ("tap", json!({"kind": "tap", "x": point(at[0]), "y": point(at[1])}))
    } else if let Some(swipe) = given(context, "swipe") {
        let Some(at) = coordinates(swipe, 4) else {
            return Err(usage("Give --swipe as four normalized coordinates x1,y1,x2,y2 between 0 and 1."));
        };
        ("swipe", json!({"kind": "swipe", "x1": point(at[0]), "y1": point(at[1]), "x2": point(at[2]), "y2": point(at[3])}))
    } else if let Some(text) = context.opt("text") {
        ("text", json!({"kind": "text", "text": text}))
    } else if let Some(key) = given(context, "key") {
        ("key", json!({"kind": "key", "key": key}))
    } else {
        return Err(usage("Pass one of --tap, --swipe, --text or --key."));
    };
    let mut data = device(context);
    data.insert("action".to_owned(), action);
    let result = context.call("simulators.input", [Value::Object(data)])?;
    let target = safe(Some(&json!(context.args[0])));
    context.print(&result, format!("Sent {kind} input to {target}."));
    Ok(Exit::OK)
}

fn simulators_open(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the chat id: `botkins simulators open <chat-id>`."));
    }
    let chat = context.args[0].clone();
    let mut data = Map::new();
    data.insert("chatId".to_owned(), json!(chat));
    data.insert("hostId".to_owned(), json!(given(context, "host").unwrap_or("local")));
    for (option, key) in [("device", "deviceId"), ("platform", "platform")] {
        if let Some(value) = given(context, option) {
            data.insert(key.to_owned(), json!(value));
        }
    }
    let result = context.call("simulators.open", [Value::Object(data)])?;
    context.print_with(&result, |result| format!("Opened simulator tab {} in chat {}.", safe(field(get(result, "panel"), "id")), safe(Some(&json!(chat)))));
    Ok(Exit::OK)
}
