//! The host's own calls: status, logs, doctor, pairing, devices, gadgets, settings, relay, updates,
//! the agent identity (the first part of `controlApi` in `control.mjs`).

use std::sync::Arc;

use bk_base::{Json, Result, Value, js, json, time};
use bk_core::Workspace;

use crate::{
    api::{Api, Req, bad, coded, field, plain, text, truth, view, when_set},
    config,
    control::{WAIT, count},
    identity::AgentIdentity,
    lookup::{device, device_view, gadget, pairing_view, relay_view},
    remote::{Entry, Remote, working_ids},
    terminal::Terminal,
};

/// The agent identity of this host, from the folder the terminal gives.
pub fn identity(terminal: &Arc<dyn Terminal>) -> AgentIdentity {
    let (folder, said) = (terminal.clone(), terminal.clone());
    AgentIdentity::new(move || folder.data_dir(), move |line| said.log().info(line))
}

fn linked(terminal: &dyn Terminal, enabled: &str) -> Result<()> {
    if terminal.link().status().yes("enabled") {
        return Ok(());
    }
    let how = if terminal.in_app() { "Turn it on in the app's Settings, under Phone." } else { "Turn it on with `botkins config set link.enabled true`." };
    Err(coded("LINK_OFF", format!("{enabled}{how}")))
}

fn megabytes(bytes: f64) -> f64 {
    js::round(bytes / 1_048_576.0 * 10.0) / 10.0
}

/// The memory this process holds, in bytes: all of it that is in memory now, and the part that is its own.
/// The second is what `heapUsedMb` stands for, as there is no heap of a JavaScript engine to measure.
#[cfg(unix)]
fn memory_bytes() -> (f64, f64) {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: all zeros is a value of this struct of numbers.
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: the buffer is a live struct of the flavor that is asked for.
        let read = unsafe { libc::proc_pid_rusage(libc::getpid(), libc::RUSAGE_INFO_V2, (&raw mut info).cast()) };
        if read == 0 {
            return (info.ri_resident_size as f64, info.ri_phys_footprint as f64);
        }
    }
    let statm = std::fs::read_to_string("/proc/self/statm").unwrap_or_default();
    let pages: Vec<f64> = statm.split_whitespace().skip(1).take(2).filter_map(|pages| pages.parse().ok()).collect();
    let [resident, shared] = pages[..] else { return (0.0, 0.0) };
    // SAFETY: `sysconf` only reads a system constant.
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(1) as f64;
    (resident * page, (resident - shared).max(0.0) * page)
}

/// Only the control socket asks, and Windows has none.
#[cfg(not(unix))]
fn memory_bytes() -> (f64, f64) {
    (0.0, 0.0)
}

fn bots_of(entry: &Entry) -> usize {
    entry.bots().iter().filter(|bot| !bot.truthy("hidden")).count()
}

fn chats_of(entry: &Entry) -> usize {
    entry.chats().iter().filter(|chat| !chat.truthy("temporary")).count()
}

/// What this computer holds, and with it the other computers of the unified view (`others`).
fn workspace_summary(ws: &Workspace, others: &[Entry]) -> Value {
    let (bots, chats, routines) = {
        let state = ws.read();
        (
            state.bots().len(),
            state.chats().iter().filter(|chat| !truth(&chat.field("temporary"))).count(),
            bk_routines::routines::Routines::list(&state, None).len(),
        )
    };
    let sum = |count: &dyn Fn(&Entry) -> usize| others.iter().map(count).sum::<usize>();
    json!({
        "bots": bots + sum(&bots_of),
        "chats": chats + sum(&chats_of),
        "routines": routines,
        "working": ws.active.all().len() + sum(&|entry| working_ids(&entry.snapshot).len()),
        "waiting": ws.asks.views().len() + sum(&|entry| entry.snapshot.list("requests").len()),
    })
}

/// What the focused computer holds.
fn focused_summary(entry: &Entry) -> Value {
    json!({
        "bots": bots_of(entry),
        "chats": chats_of(entry),
        "routines": entry.chats().iter().map(|chat| chat.list("schedules").len()).sum::<usize>(),
        "working": working_ids(&entry.snapshot).len(),
        "waiting": entry.snapshot.list("requests").len(),
    })
}

async fn status(req: Req) -> Result<Value> {
    let terminal = &req.terminal;
    let link = terminal.link();
    let status = link.status();
    let keys = terminal.keys();
    let started = terminal.started();
    let now = bk_base::now_ms();
    let listening = status.yes("listening");
    let addresses: Vec<Value> =
        if listening { link.hosts().into_iter().filter(|host| !host.starts_with("relay!")).map(|host| json!(host)).collect() } else { Vec::new() };
    let devices = status.at("devices").as_array().cloned().unwrap_or_default();
    let paths = terminal.paths();
    // `botkins status` answers whatever the other computers are like.
    let remote = Remote::of(&req).ok();
    let unified = remote.as_ref().is_some_and(Remote::unified);
    let focused = remote.as_ref().and_then(Remote::focused);
    let summary = match remote.as_ref().and_then(Remote::focused_now) {
        Some(entry) => focused_summary(&entry),
        None => workspace_summary(&req.ws, &remote.as_ref().map(Remote::entries).unwrap_or_default()),
    };
    let (rss, own) = memory_bytes();
    Ok(view([
        ("running", Some(json!(true))),
        ("version", Some(json!(terminal.version()))),
        ("pid", Some(json!(std::process::id()))),
        ("startedAt", Some(json!(time::iso(started)))),
        ("uptimeSeconds", Some(json!(js::round((now - started) as f64 / 1000.0)))),
        ("node", Some(Value::Null)),
        ("platform", Some(json!(format!("{}/{}", platform(), arch())))),
        ("dataDir", Some(paths.as_ref().map(|paths| json!(paths.root.to_string_lossy())).unwrap_or(Value::Null))),
        ("socket", Some(paths.as_ref().map(|paths| json!(paths.socket.to_string_lossy())).unwrap_or(Value::Null))),
        ("memory", Some(json!({"rssMb": megabytes(rss), "heapUsedMb": megabytes(own)}))),
        (
            "link",
            Some(view([
                ("enabled", Some(status.at("enabled").clone())),
                ("locked", when_set(status.at("locked")).map(|_| json!(true))),
                ("listening", Some(status.at("listening").clone())),
                ("port", Some(status.at("port").clone())),
                ("name", Some(status.at("name").clone())),
                ("addresses", Some(Value::Array(addresses))),
                ("pairing", Some(json!(truth(status.at("pairing"))))),
                ("devices", Some(json!(devices.len()))),
                ("connected", Some(json!(devices.iter().filter(|entry| entry.yes("connected")).count()))),
                ("peer", Some(status.at("peer").clone())),
                ("traffic", Some(link.transport_stats())),
            ])),
        ),
        ("relay", Some(relay_view(terminal.as_ref()))),
        ("workspace", Some(summary)),
        ("unified", unified.then(|| json!(true))),
        ("hosts", remote.as_ref().filter(|_| unified).map(|remote| Value::Array(remote.hosts_status()))),
        ("using", focused),
        (
            "secrets",
            Some(match keys {
                Some(keys) => json!({"source": keys.at("source"), "where": keys.at("where")}),
                None => json!({"source": "file", "where": "key files in the data folder (a trial run)"}),
            }),
        ),
        ("vault", Some(terminal.vault())),
        ("nodeHost", Some(terminal.node_host())),
        ("update", Some(terminal.updates().map(|updates| updates.status()).unwrap_or_else(|| json!({"status": "unavailable"})))),
        ("disk", Some(terminal.disk_problems().unwrap_or_else(|| json!([])))),
    ]))
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS }
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// What only the desktop app does (desktop/desktop/host/headless.mjs, `DESKTOP_ONLY`).
const DESKTOP_ONLY: [&str; 7] = [
    "Viewing and controlling the screen, unless the service is given an X11 display (DISPLAY)",
    "The app's window: side panes, html apps in their own window, the side-pane website viewer (Linux with X11 uses the built-in Chromium browser)",
    "File and folder dialogs, opening a file or a link on the computer, and the clipboard",
    "Desktop notifications (a paired phone is still notified)",
    "Dictation and live voice in the app's own window (a phone's voice still works)",
    "Exporting the wiki as a PDF",
    "Picture thumbnails of files",
];

async fn doctor(req: Req) -> Result<Value> {
    let terminal = &req.terminal;
    let statuses = req.handler("providers", vec![json!(true)]).await.unwrap_or_else(|_| json!([]));
    let status = terminal.link().status();
    let vault = terminal.vault();
    let providers: Vec<Value> = statuses
        .as_array()
        .into_iter()
        .flatten()
        .map(|entry| {
            view([
                ("id", Some(entry.at("id").clone())),
                ("name", Some(entry.at("name").clone())),
                ("enabled", Some(entry.at("enabled").clone())),
                ("installed", Some(json!(!entry.no("installed")))),
                ("connected", Some(json!(entry.yes("connected")))),
                ("account", when_set(entry.at("account"))),
                ("plan", when_set(entry.at("plan"))),
                ("message", when_set(entry.at("message"))),
                ("error", when_set(entry.at("error"))),
            ])
        })
        .collect();
    let hosts: Vec<Value> = terminal
        .remote()
        .map(|remote| {
            remote
                .list()
                .iter()
                .map(|host| json!({"id": host.at("id"), "name": host.at("name"), "state": host.text("state").unwrap_or("idle"), "current": host.at("current"), "included": host.at("included")}))
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "version": terminal.version(),
        "node": null,
        "user": bk_base::os::uid(),
        "link": {"enabled": status.at("enabled"), "listening": status.at("listening"), "port": status.at("port"), "locked": status.yes("locked")},
        "relay": relay_view(terminal.as_ref()),
        "vault": view([("locked", Some(json!(vault.yes("locked")))), ("reason", when_set(vault.at("reason")))]),
        "secrets": terminal.keys().unwrap_or_else(|| json!({"source": "file", "where": "key files in the data folder (a trial run)"})),
        "providers": providers,
        "hosts": hosts,
        "unified": terminal.remote().is_some_and(|remote| remote.is_unified()),
        "desktopOnly": DESKTOP_ONLY,
        "botShell": terminal.reach().await,
        "health": terminal.health().unwrap_or(Value::Null),
    }))
}

async fn pair_start(req: Req) -> Result<Value> {
    linked(req.terminal.as_ref(), "Phone access is off. ")?;
    let options = req.options(0);
    let minutes = options.at("minutes");
    let open_for = if minutes.is_null() && !options.has("minutes") {
        None
    } else {
        match js::integer(minutes) {
            Some(whole) if (1..=24 * 60).contains(&whole) => Some(whole * 60_000),
            _ => return Err(coded("BAD_ARGUMENT", "A pairing code stays open for 1 to 1440 minutes.")),
        }
    };
    let opened = req.terminal.link().start_pairing(open_for);
    Ok(pairing_view(&opened.await.unwrap_or(Value::Null)))
}

async fn alarm(req: Req, tool: &'static str, extra: Vec<(&'static str, Value)>) -> Result<Value> {
    let found = device(req.terminal.as_ref(), req.arg(0))?;
    let mut args = bk_base::Map::new();
    args.insert("deviceId".into(), found.at("id").clone());
    for (key, value) in extra {
        args.insert(key.into(), value);
    }
    req.terminal.link().call_device_tool(tool, Value::Object(args), req.cancel.clone()).await
}

fn gadget_settings(req: &Req) -> Result<Value> {
    let found = gadget(req.terminal.as_ref(), req.arg(0))?;
    let id = found.text("id").unwrap_or("").to_owned();
    let given = req.options(1);
    let mut settings = if plain(given) { given.as_object().cloned().unwrap_or_default() } else { bk_base::Map::new() };
    let bot = settings.shift_remove("bot");
    if let Some(reference) = bot {
        let found = crate::lookup::bot(&req.ws, &reference)?;
        settings.insert("botId".into(), found.at("id").clone());
    }
    match req.terminal.link().configure_gadget(&id, &Value::Object(settings)) {
        None => Err(coded("UNSUPPORTED", "This version of Botkins has no gadget settings yet.")),
        Some(Err(error)) => Err(coded("BAD_ARGUMENT", error.message())),
        Some(Ok(())) => Ok(req.terminal.link().gadget_view(&id)),
    }
}

async fn apply_config(req: &Req, next: Value) -> Result<Value> {
    let terminal = &req.terminal;
    let before = terminal.config()?;
    let checked = config::validate(&next);
    if !checked.problems.is_empty() {
        return Err(coded("INVALID_CONFIG", checked.problems.join("\n")));
    }
    let keys = config::changed(&before, &checked.config);
    terminal.set_config(checked.config).await?;
    let restart: Vec<&str> = keys.iter().copied().filter(|key| config::setting(key).is_some_and(|setting| setting.restart)).collect();
    Ok(json!({"changed": keys, "restart": restart}))
}

fn updates(req: &Req) -> Result<Arc<dyn crate::terminal::Updates>> {
    req.terminal
        .updates()
        .ok_or_else(|| coded("UNSUPPORTED", "This copy of Botkins doesn't update itself. Install the new release the way this one was installed."))
}

/// An identity call: the store's own refusal said as the socket's error (it is one already).
fn identity_call(work: Result<Option<Value>>) -> Result<Value> {
    work.map(|identity| json!({"identity": identity}))
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("status", status);
    api.add("logs.read", logs_read);
    api.add("doctor", doctor);
    api.now("stop", |req| {
        let (terminal, handle) = (req.terminal.clone(), tokio::runtime::Handle::try_current());
        // Answer first, then stop, as the service manager would.
        if let Ok(handle) = handle {
            handle.spawn(async move {
                tokio::task::yield_now().await;
                terminal.stop("asked to stop");
            });
        }
        Ok(json!({"stopping": true}))
    });
    api.add("events.wait", |req| async move {
        let after = count(req.arg(0));
        let revision = req.counter.wait_for_change(after, WAIT, &req.cancel).await;
        Ok(json!({"revision": revision}))
    });

    api.add("pair.start", pair_start);
    api.now("pair.status", |req| {
        let status = req.terminal.link().status();
        let devices: Vec<Value> = status.at("devices").as_array().into_iter().flatten().map(device_view).collect();
        Ok(json!({"pairing": pairing_view(status.at("pairing")), "devices": devices}))
    });
    api.now("pair.cancel", |req| {
        req.terminal.link().cancel_pairing();
        Ok(Value::Null)
    });
    api.now("devices.list", |req| {
        let status = req.terminal.link().status();
        Ok(Value::Array(status.at("devices").as_array().into_iter().flatten().map(device_view).collect()))
    });
    api.add("alarms.list", |req| alarm(req, "phone_alarm_list", vec![]));
    api.add("alarms.create", |req| {
        let (title, at) = (req.arg(1).clone(), req.arg(2).clone());
        alarm(req, "phone_alarm_create", vec![("title", title), ("at", at)])
    });
    api.add("alarms.cancel", |req| {
        let id = req.arg(1).clone();
        alarm(req, "phone_alarm_cancel", vec![("id", id)])
    });
    api.now("devices.rename", |req| {
        let found = device(req.terminal.as_ref(), req.arg(0))?;
        let id = found.text("id").unwrap_or("");
        req.terminal.link().rename_phone(id, &text(req.arg(1), 60, "the device a name")?)?;
        Ok(device_view(&device(req.terminal.as_ref(), &json!(id))?))
    });
    api.now("devices.setPerson", |req| {
        let found = device(req.terminal.as_ref(), req.arg(0))?;
        let id = found.text("id").unwrap_or("");
        let person = req.arg(1).as_str().unwrap_or("");
        match req.terminal.link().set_device_person(id, person) {
            None => Err(coded("UNSUPPORTED", "This version of Botkins doesn't keep a person's name for a device yet.")),
            Some(done) => {
                done?;
                Ok(device_view(&device(req.terminal.as_ref(), &json!(id))?))
            }
        }
    });
    api.now("devices.remove", |req| {
        let found = device(req.terminal.as_ref(), req.arg(0))?;
        let id = found.text("id").unwrap_or("");
        req.terminal.link().remove_phone(id)?;
        Ok(json!({"removed": id, "name": found.at("name")}))
    });
    api.now("gadgets.get", |req| {
        let found = gadget(req.terminal.as_ref(), req.arg(0))?;
        Ok(req.terminal.link().gadget_view(found.text("id").unwrap_or("")))
    });
    api.now("gadgets.set", gadget_settings);
    api.now("gadgets.wifi", |req| {
        let found = gadget(req.terminal.as_ref(), req.arg(0))?;
        let id = found.text("id").unwrap_or("");
        req.terminal.link().gadget_wifi(id, req.arg(1)).map_err(|error| coded("BAD_ARGUMENT", error.message()))?;
        let mut shown = req.terminal.link().gadget_view(id);
        if let Some(map) = shown.as_object_mut() {
            map.insert("queued".into(), json!(true));
        }
        Ok(shown)
    });
    api.now("gadgets.restart", |req| {
        let found = gadget(req.terminal.as_ref(), req.arg(0))?;
        let id = found.text("id").unwrap_or("");
        req.terminal.link().restart_gadget(id);
        Ok(req.terminal.link().gadget_view(id))
    });
    api.add("gadgets.add", gadgets_add);

    api.now("config.get", |req| {
        let config = req.terminal.config()?;
        let key = req.arg(0);
        if key.is_null() {
            return Ok(config);
        }
        let name = js::string(key);
        if config::setting(&name).is_none() {
            return Err(coded("NOT_FOUND", format!("{name} is not a setting. Run `botkins config get` to see them all.")));
        }
        Ok(config::read(&config, &name).cloned().unwrap_or(Value::Null))
    });
    api.now("config.describe", |req| {
        let config = req.terminal.config()?;
        Ok(Value::Array(
            config::SETTINGS
                .iter()
                .map(|setting| {
                    json!({"key": setting.key, "value": config::read(&config, setting.key).cloned().unwrap_or(Value::Null), "default": (setting.default)(), "about": setting.about, "restart": setting.restart})
                })
                .collect(),
        ))
    });
    api.add("config.set", |req| async move {
        let key = js::string(req.arg(0));
        let next = config::parse_value(&key, req.arg(1))
            .and_then(|value| config::with_setting(&req.terminal.config()?, &key, value))
            .map_err(|error| coded("INVALID_CONFIG", error.message()))?;
        apply_config(&req, next).await
    });
    api.add("config.replace", |req| async move { apply_config(&req, req.arg(0).clone()).await });
    api.now("relay.status", |req| Ok(relay_view(req.terminal.as_ref())));
    api.add("relay.set", |req| async move {
        let on = req.arg(0) == &json!(true);
        let config = req.terminal.config()?;
        if on && !truth(field(field(&config, "link"), "enabled")) {
            return Err(coded("LINK_OFF", "Phone access is off, and the relay only runs with it. Turn it on with `botkins config set link.enabled true`."));
        }
        apply_config(&req, config::with_setting(&config, "relay.enabled", json!(on))?).await?;
        Ok(relay_view(req.terminal.as_ref()))
    });
    api.now("relay.reset", |req| {
        req.terminal.link().reset_phone_relay();
        Ok(relay_view(req.terminal.as_ref()))
    });

    api.now("update.status", |req| {
        Ok(req
            .terminal
            .updates()
            .map(|updates| updates.status())
            .unwrap_or_else(|| json!({"status": "unavailable", "message": "This copy of Botkins doesn't update itself."})))
    });
    api.add("update.check", |req| async move {
        let updates = updates(&req)?;
        updates.check().await?;
        Ok(updates.status())
    });
    api.add("update.install", |req| async move {
        let updates = updates(&req)?;
        updates.install().await?;
        Ok(updates.status())
    });
    // From a preview build to the latest stable release (`botkins update --back`).
    api.add("update.back", |req| async move {
        let updates = updates(&req)?;
        updates.go_back().await?;
        Ok(updates.status())
    });

    api.add("feedback.send", |req| async move { req.handler("sendFeedback", vec![req.arg(0).clone()]).await });
    api.add("resources", |req| async move { req.handler("hostResources", vec![]).await });
    api.add("telemetry.status", |req| async move { req.handler("telemetryStatus", vec![]).await });
    api.add("telemetry.set", |req| async move { req.handler("setTelemetry", vec![json!(req.arg(0) == &json!(true))]).await });

    api.now("identity.get", |req| identity_call(identity(&req.terminal).get()));
    api.now("identity.set", |req| identity_call(identity(&req.terminal).set(req.arg(0)).map(Some)));
    api.now("identity.clear", |req| identity_call(identity(&req.terminal).clear()));
    api.now("methods", |req| {
        let mut workspace: Vec<&str> = req.ws.registry().methods();
        workspace.sort_unstable();
        let mut control: Vec<&str> = req.names.iter().map(String::as_str).collect();
        control.sort_unstable();
        Ok(json!({"control": control, "workspace": workspace}))
    });
}

async fn logs_read(req: Req) -> Result<Value> {
    let options = req.options(0);
    let after = js::integer(options.at("after")).filter(|_| options.at("after").is_number()).map_or(0, |after| after.max(0) as u64);
    let log = req.terminal.log();
    if truth(options.at("wait")) {
        return Ok(log.wait(after, WAIT, &req.cancel).await.view());
    }
    let tail = options.at("tail").is_number().then(|| js::integer(options.at("tail"))).flatten().map(|tail| tail.max(0) as usize);
    Ok(log.read(after, tail).view())
}

async fn gadgets_add(req: Req) -> Result<Value> {
    let terminal = req.terminal.clone();
    linked(terminal.as_ref(), "Phone access is off, so a gadget couldn't reach this computer. ")?;
    let options = req.options(0);
    let port = text(options.at("port"), 200, "the gadget's serial port")?;
    let bot = match options.get("bot") {
        None => None,
        Some(reference) => Some(crate::lookup::bot(&req.ws, reference)?),
    };
    let wifi = options.get("wifi");
    if let Some(wifi) = wifi {
        let ssid = wifi.text("ssid");
        let password = wifi.text("password");
        if ssid.is_none_or(|ssid| ssid.is_empty() || js::len(ssid) > 32) || password.is_none_or(|password| js::len(password) > 64) {
            return Err(bad("Give the Wi-Fi network's name and its password."));
        }
    }
    let name = match options.get("name") {
        Some(name) => Some(text(name, 60, "the gadget a name")?),
        None => None,
    };
    let bot_id = bot.as_ref().and_then(|bot| bot.text("id")).map(str::to_owned);
    let Some(done) = terminal.link().add_gadget(&port, name.as_deref(), bot_id.as_deref(), wifi) else {
        return Err(coded("UNSUPPORTED", "This version of Botkins has no gadgets yet."));
    };
    let done = done.await?;
    let mut shown = device_view(&device(terminal.as_ref(), done.at("deviceId"))?);
    if let Some(map) = shown.as_object_mut() {
        for key in ["board", "firmware", "mac"] {
            map.insert(key.into(), done.at(key).clone());
        }
    }
    Ok(shown)
}
