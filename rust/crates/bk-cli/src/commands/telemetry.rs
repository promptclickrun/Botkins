//! The commands of `desktop/cli/commands/telemetry.mjs`.

use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc};

use crate::tree::Node;
use crate::{
    config,
    context::Context,
    jsv::{field, get, items, show, show_or, string, yes},
    output::{CliError, Exit, Result, usage},
};
use bk_base::{Map, Value, js, json};
use bk_care::{
    telemetry::{MapEnv, Source, Telemetry, TelemetryOptions},
    web::{Web, WebFailure, WebRequest, WebResponse},
};

/// The commands of `cli/commands/telemetry.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("resources", Node::leaf("Show compute capacity and recent commands on this computer", "botkins resources [--json]", resources)),
        ("telemetry", Node::group("Usage and diagnostics: on, off, or status", vec![
                ("status", Node::leaf("Say whether usage and diagnostics are on, and show the Object and Device IDs", "botkins telemetry status", status)),
                ("on", Node::leaf("Turn usage and diagnostics on", "botkins telemetry on", on)),
                ("off", Node::leaf("Turn usage and diagnostics off, and drop what waits to be sent", "botkins telemetry off", off)),
            ])
                .details("On by default. It sends feature use, timings, errors, crashes and hangs as fixed codes and numbers, with a random Object ID and Device ID. It never sends what you write, what your bots say, file names, names, emails or addresses. Also off with DO_NOT_TRACK=1, BOTKINS_TELEMETRY=0, or `botkins config set telemetry.enabled false`. See docs/telemetry.md.")),
        ("ids", Node::leaf("Print this computer's Object ID and Device ID", "botkins ids", ids)
                .details("Random ids, not made from your account or this computer. Add them to a bug report so a report and its diagnostics can be matched.")),
    ]
}

/// The network of a command that only reads and changes the switch: nothing is sent from here.
struct Nowhere;

impl Web for Nowhere {
    fn send(&self, _: WebRequest) -> Pin<Box<dyn Future<Output = Result<WebResponse, WebFailure>> + Send>> {
        Box::pin(async { Ok(WebResponse { status: 202, ..WebResponse::default() }) })
    }
}

/// The kernel's release, as `os.release()` says it.
pub(crate) fn kernel_release() -> String {
    // SAFETY: uname fills the structure it is given, and the name it writes ends in NUL.
    unsafe {
        let mut names: libc::utsname = std::mem::zeroed();
        if libc::uname(&mut names) != 0 {
            return String::new();
        }
        std::ffi::CStr::from_ptr(names.release.as_ptr()).to_string_lossy().into_owned()
    }
}

/// The switch straight from the data folder, for when no service runs.
fn local(context: &mut Context) -> Arc<Telemetry> {
    let enabled = match config::load(&context.paths.config) {
        Ok((value, notes)) => {
            for note in notes {
                context.err(&note);
            }
            config::read(&value, "telemetry.enabled").and_then(Value::as_bool)
        }
        Err(_) => None,
    };
    Telemetry::new(TelemetryOptions {
        data_dir: context.paths.data_dir.clone(),
        source: Source::Host,
        version: String::new(),
        channel: "release".to_owned(),
        env: Arc::new(MapEnv(context.env.0.iter().map(|(key, value)| (key.clone(), value.clone())).collect::<BTreeMap<_, _>>())),
        config: Arc::new(move || enabled),
        web: Arc::new(Nowhere),
        trial: false,
        platform: if cfg!(target_os = "macos") { "darwin" } else { "linux" }.to_owned(),
        os_release: kernel_release(),
        arch: std::env::consts::ARCH.to_owned(),
    })
}

/// The switch through the running service, or straight from the data folder; `set` changes it first.
fn switch(context: &mut Context, set: Option<bool>) -> Result<Value> {
    if context.client.running() {
        return match set {
            Some(on) => context.call("telemetry.set", [json!(on)]),
            None => context.call("telemetry.status", []),
        };
    }
    let store = local(context);
    Ok(match set {
        Some(on) => store.set_enabled(on, "here"),
        None => store.status(),
    })
}

fn locked(status: &Value) -> String {
    match string(get(status, "locked")) {
        Some("DO_NOT_TRACK") => "DO_NOT_TRACK=1 is set".to_owned(),
        Some("BOTKINS_TELEMETRY") => "BOTKINS_TELEMETRY=0 is set".to_owned(),
        Some("config") => "the config says telemetry.enabled: false".to_owned(),
        _ => show(get(status, "locked")),
    }
}

fn words(status: &Value) -> Result<String> {
    if status.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'enabled')"));
    }
    let lock = if yes(get(status, "locked")) { format!(" ({})", locked(status)) } else { String::new() };
    let mut lines = vec![
        format!("Usage and diagnostics: {}{lock}", if yes(get(status, "enabled")) { "on" } else { "off" }),
        format!("Object ID: {}", show(get(status, "objectId"))),
        format!("Device ID: {}", show(get(status, "deviceId"))),
    ];
    if yes(get(status, "trial")) {
        lines.push("This is a trial run: it never sends.".to_owned());
    }
    Ok(lines.join("\n"))
}

fn status(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins telemetry status` takes no words."));
    }
    let answer = switch(context, None)?;
    let said = words(&answer)?;
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn set(context: &mut Context, on: bool) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage(format!("`botkins telemetry {}` takes no words.", if on { "on" } else { "off" })));
    }
    let answer = switch(context, Some(on))?;
    if answer.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'enabled')"));
    }
    let said = if on && !yes(get(&answer, "enabled")) && yes(get(&answer, "locked")) { format!("It stays off: {}.", locked(&answer)) } else { words(&answer)? };
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn on(context: &mut Context) -> Result<i32> {
    set(context, true)
}

fn off(context: &mut Context) -> Result<i32> {
    set(context, false)
}

fn ids(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins ids` takes no words."));
    }
    let answer = switch(context, None)?;
    if answer.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'objectId')"));
    }
    let mut device = Map::new();
    if let Some(id) = get(&answer, "deviceId") {
        device.insert("deviceId".into(), id.clone());
    }
    let source = get(&answer, "source").filter(|source| !source.is_null()).cloned().unwrap_or_else(|| json!("host"));
    device.insert("source".into(), source);
    device.insert("current".into(), json!(true));
    let mut shown = Map::new();
    if let Some(id) = get(&answer, "objectId") {
        shown.insert("objectId".into(), id.clone());
    }
    shown.insert("devices".into(), json!([device]));
    let said = format!("Object ID: {}\nDevice ID: {} (this computer)", show(get(&answer, "objectId")), show(get(&answer, "deviceId")));
    context.print(&Value::Object(shown), said);
    Ok(Exit::OK)
}

fn resources(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("Choose botkins resources or botkins resources --json."));
    }
    let view = context.call("resources", [])?;
    let Some(metrics) = get(&view, "metrics").filter(|metrics| !metrics.is_null()) else {
        let what = if get(&view, "metrics").is_some() { "null" } else { "undefined" };
        return Err(CliError::new(format!("Cannot destructure property 'cores' of 'view.metrics' as it is {what}.")));
    };
    let pressure = get(metrics, "pressure").filter(|pressure| !pressure.is_null());
    let mut lines = vec![
        format!("{} CPUs · {} workers · {}", show(get(metrics, "cores")), show(get(&view, "capacity")), show(get(&view, "isolation"))),
        format!(
            "Runnable {} · CPU pressure {}",
            show_or(get(metrics, "runnable"), "unavailable"),
            pressure.map_or_else(|| "unavailable".to_owned(), |pressure| format!("{}%", js::string(pressure)))
        ),
    ];
    let Some(jobs) = get(&view, "jobs") else { return Err(CliError::new("Cannot read properties of undefined (reading 'map')")) };
    for job in items(Some(jobs)) {
        let name = field(Some(job), "botName").filter(|name| yes(Some(name))).map_or_else(|| "Computer".to_owned(), js::string);
        let mut words = vec![name];
        words.extend(["kind", "state", "reason"].iter().filter_map(|key| get(job, key).filter(|value| yes(Some(value))).map(js::string)));
        words.push(format!("{} workers", show(get(job, "workers"))));
        words.push(format!("{} ms CPU", js::number(js::round(crate::jsv::number(get(job, "cpuMs"))))));
        lines.push(words.join(" · "));
    }
    context.print(&view, lines.join("\n"));
    Ok(Exit::OK)
}
