//! The tools a bot has for the simulators. Follows `tools` of `simulators.mjs`.
//!
//! They are offered only when the person turned on both switches, and never in a member's chat, a
//! helper's turn or an unattended run (a routine, a task, a panel refresh).

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Result, Value, js, json, json::truthy};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::State;

use crate::{
    devices::Search,
    input::{IOS_REQUIRES_MAC, LOCAL_HOST, clean_platform, is_device_id, validate_input},
    pane::{active_panel, device_panels},
    sim::Simulators,
};

fn parameters(extra: Value, required: &[&str]) -> Value {
    let mut out = json!({"type": "object", "properties": extra});
    if !required.is_empty() {
        out.put("required", json!(required));
    }
    out.put("additionalProperties", false);
    out
}

/// `typeof args.key === "string" && args.key.trim() ? args.key.trim() : ""`.
fn given(args: &Value, key: &str) -> String {
    args.at(key).as_str().map(js::trim).unwrap_or_default().to_owned()
}

/// The first of two that is true in a condition.
fn first(values: &[&Value]) -> Value {
    values.iter().find(|value| truthy(value)).map_or(Value::Null, |value| (*value).clone())
}

/// A turn as the tools see it.
#[derive(Clone)]
struct Context {
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
}

impl Context {
    fn of(used: &Use) -> Self {
        Self { ws: used.ws.clone(), turn: used.turn.clone() }
    }

    /// `assertActive`.
    fn assert_active(&self) -> Result<()> {
        active_in(&self.ws, &self.turn, &self.ws.read())
    }

    /// The device tab the chat has in front: the active one, else the last.
    fn active_device(&self) -> Option<Value> {
        self.turn.with_chat(&self.ws, |chat| {
            let panels = device_panels(chat);
            let active = active_panel(chat);
            panels.iter().find(|panel| panel.text("id") == active.as_deref()).or(panels.last()).cloned()
        })
    }

    fn device_tabs(&self) -> Vec<Value> {
        self.turn.with_chat(&self.ws, |chat| chat.extra.get("pane").map(|pane| pane.list("panels")).unwrap_or_default().to_vec())
    }

    fn chat_id(&self) -> &str {
        &self.turn.chat_id
    }

    /// `resolveToolDevice`: the device a tool means: the one it names, else the one open in this chat.
    async fn device(&self, sims: &Arc<Simulators>, args: &Value) -> Result<(Value, Value, Value)> {
        let active = self.active_device();
        let (device, host) = (given(args, "deviceId"), given(args, "hostId"));
        if device.is_empty()
            && let Some(active) = &active
        {
            let host_id = if !host.is_empty() {
                let resolved = sims.resolve_host_id(&json!(host)).await?;
                if resolved.is_empty() { active.at("hostId").clone() } else { json!(resolved) }
            } else if active.truthy("hostId") {
                active.at("hostId").clone()
            } else {
                json!(LOCAL_HOST)
            };
            let platform = clean_platform(args.at("platform"))?.map_or_else(|| active.at("platform").clone(), |platform| json!(platform));
            return Ok((host_id, active.at("deviceId").clone(), platform));
        }
        if device.is_empty() {
            return Err(Error::new("No simulator is open in this chat yet. Call simulator_open first or pass deviceId."));
        }
        let same = active.as_ref().filter(|active| active.text("deviceId") == Some(device.as_str()));
        let host_id = if !host.is_empty() { json!(host) } else { same.map_or(Value::Null, |active| active.at("hostId").clone()) };
        let platform =
            if args.at("platform").is_null() { same.map_or(Value::Null, |active| active.at("platform").clone()) } else { args.at("platform").clone() };
        let target = sims.resolve_execution_target(&host_id, &json!(device), &platform).await?;
        Ok((json!(target.host_id), json!(target.device_id), target.platform.map_or(Value::Null, |platform| json!(platform))))
    }
}

fn text(value: Value) -> Answer {
    Answer::Text(js::stringify(&value))
}

/// The tools, for one turn or (with no turn) for the list of what exists.
fn definitions(sims: &Arc<Simulators>) -> Vec<Tool> {
    let agent_hint = |sims: &Simulators| match sims.agent_device_bin() {
        Some(bin) => format!("Local agent-device CLI: {}", bin.to_string_lossy()),
        None => "Install simulator toolchain in Settings › Simulators for local agent-device CLI.".to_owned(),
    };
    let agent_bin = sims.agent_device_bin().map_or(Value::Null, |bin| json!(bin.to_string_lossy()));
    let hint = agent_hint(sims);
    let mut tools = Vec::new();

    let me = sims.clone();
    tools.push(
        Tool::new(
            "simulator_list",
            "List available iOS Simulators and Android Emulators across this computer and paired Node Hosts, including booted/shutdown state, host IDs, and host names.",
            parameters(json!({"hostId": {"type": "string", "description": "Optional host ID or host name ('local', 'all', a Node Host ID, or a computer name). Defaults to 'all'."}}), &[]),
            move |used: Use| {
                let (me, agent_bin) = (me.clone(), agent_bin.clone());
                async move {
                    Context::of(&used).assert_active()?;
                    let host = used.args.get("hostId").filter(|host| !host.is_null()).cloned().unwrap_or_else(|| json!("all"));
                    let mut result = me.list(&json!({"hostId": host})).await?;
                    result.put("agentDeviceBin", agent_bin);
                    Ok(text(result))
                }
            },
        )
        .family("simulators")
        .deferred(),
    );

    let me = sims.clone();
    tools.push(
        Tool::new(
            "simulator_open",
            "Load an interactive iOS Simulator or Android Emulator into this chat's Side Pane so the user can see and control it on any device (desktop or phone). Automatically finds local simulators and paired Node Host simulators (such as a Mac Node Host from a Linux host), boots the device if needed, and displays it immediately. All parameters are optional: pass platform ('ios' or 'android'), a friendly device name like 'iPhone 16 Pro', an exact deviceId, or nothing to open the best available simulator.",
            parameters(
                json!({
                    "deviceId": {"type": "string", "description": "Optional simulator UDID, ADB serial, AVD name, or friendly device name (e.g. 'iPhone 16 Pro'). Omit to pick a booted or best available simulator."},
                    "device": {"type": "string", "description": "Optional device name or query to match (e.g. 'iPhone 16', 'Pixel 9')."},
                    "platform": {"type": "string", "enum": ["ios", "android"], "description": "Optional platform filter ('ios' or 'android')."},
                    "hostId": {"type": "string", "description": "Optional host ID or friendly computer name (e.g. 'local', 'all', Node Host ID, or 'Mac Studio'). Defaults to searching all available hosts."},
                    "deviceName": {"type": "string", "description": "Optional display name for the Side Pane tab."},
                    "boot": {"type": "boolean", "description": "Boot the simulator if it is currently shut down (default true)."},
                }),
                &[],
            ),
            move |used: Use| {
                let (me, hint) = (me.clone(), hint.clone());
                async move { open(&me, &Context::of(&used), &used.args, &hint).await.map(text) }
            },
        )
        .family("simulators")
        .asks()
        .deferred(),
    );

    let me = sims.clone();
    tools.push(
        Tool::new(
            "simulator_screenshot",
            "Capture a current screenshot of a running iOS Simulator or Android Emulator (local or on a paired Node Host) and return image metadata + base64 JPEG. Omit deviceId/hostId to capture the simulator currently open in this chat.",
            parameters(
                json!({
                    "deviceId": {"type": "string", "description": "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat."},
                    "platform": {"type": "string", "enum": ["ios", "android"]},
                    "hostId": {"type": "string", "description": "Optional host ID or friendly name. Auto-resolved when omitted."},
                    "maxWidth": {"type": "number", "description": "Optional max width in pixels (240..1280, default 720)."},
                }),
                &[],
            ),
            move |used: Use| {
                let me = me.clone();
                async move {
                    let context = Context::of(&used);
                    context.assert_active()?;
                    let (host, device, platform) = context.device(&me, &used.args).await?;
                    context.assert_active()?;
                    let width = used.args.get("maxWidth").filter(|width| !width.is_null()).cloned().unwrap_or_else(|| json!(720));
                    Ok(text(me.frame(&json!({"hostId": host, "deviceId": device, "platform": platform, "maxWidth": width})).await?))
                }
            },
        )
        .family("simulators")
        .deferred(),
    );

    let me = sims.clone();
    tools.push(
        Tool::new(
            "simulator_input",
            "Send an interactive touch, swipe, text, or hardware key event to a running iOS Simulator or Android Emulator. Omit deviceId/hostId to target the simulator currently open in this chat.",
            parameters(
                json!({
                    "deviceId": {"type": "string", "description": "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat."},
                    "platform": {"type": "string", "enum": ["ios", "android"]},
                    "hostId": {"type": "string", "description": "Optional host ID or friendly name. Auto-resolved when omitted."},
                    "action": {"type": "object", "description": "One action: {type:'tap',x,y}, {type:'swipe',x1,y1,x2,y2,durationMs?}, {type:'text',text}, or {type:'key',key}. Coordinates are 0..1 normalized."},
                }),
                &["action"],
            ),
            move |used: Use| {
                let me = me.clone();
                async move {
                    let context = Context::of(&used);
                    context.assert_active()?;
                    // An action that is not valid is refused before any device is looked for, so no program runs for it. Having no
                    // simulator to send it to is still said first.
                    if let Err(refusal) = validate_input(used.args.at("action"))
                        && (!given(&used.args, "deviceId").is_empty() || context.active_device().is_some())
                    {
                        return Err(refusal);
                    }
                    let (host, device, platform) = context.device(&me, &used.args).await?;
                    context.assert_active()?;
                    Ok(text(me.input(&json!({"hostId": host, "deviceId": device, "platform": platform, "action": used.args.at("action")})).await?))
                }
            },
        )
        .family("simulators")
        .asks()
        .deferred(),
    );

    let me = sims.clone();
    tools.push(
        Tool::new(
            "simulator_close",
            "Close a simulator's Side Pane tab in this chat, and optionally shut down the simulator/emulator. Omit deviceId/hostId to close the simulator currently open in this chat.",
            parameters(
                json!({
                    "deviceId": {"type": "string", "description": "Optional simulator UDID or ADB serial. Defaults to the active simulator in this chat."},
                    "platform": {"type": "string", "enum": ["ios", "android"]},
                    "hostId": {"type": "string", "description": "Optional host ID or friendly name. Auto-resolved when omitted."},
                    "shutdown": {"type": "boolean", "description": "Also shut down the simulator/emulator (default false)."},
                }),
                &[],
            ),
            move |used: Use| {
                let me = me.clone();
                async move { close(&me, &Context::of(&used), &used.args).await.map(text) }
            },
        )
        .family("simulators")
        .asks()
        .deferred(),
    );
    tools
}

pub(crate) fn active_in(ws: &Workspace, turn: &Arc<Turn>, state: &State) -> Result<()> {
    let live = turn.is_live() && (ws.active.is(turn) || turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)));
    if ws.is_closing() || !live {
        return Err(Error::new("This turn is no longer active"));
    }
    if !Simulators::agent_control_in(state.settings()) {
        return Err(Error::new("Simulator agent control is turned off in Settings › Simulators."));
    }
    Ok(())
}

async fn open(sims: &Arc<Simulators>, context: &Context, args: &Value, hint: &str) -> Result<Value> {
    context.assert_active()?;
    let should_boot = !args.no("boot");
    let requested_platform = clean_platform(args.at("platform"))?;
    let requested = [given(args, "deviceId"), given(args, "device")].into_iter().find(|text| !text.is_empty()).unwrap_or_default();
    let platform_value = requested_platform.as_deref().map_or(Value::Null, |platform| json!(platform));
    let search = Search {
        host_id: args.at("hostId").clone(),
        device_id: args.at("deviceId").clone(),
        device: args.at("device").clone(),
        platform: platform_value.clone(),
        allow_auto_pick: true,
        ..Search::default()
    };
    let mut resolved: Option<Value> = sims.resolve_device(&search).await?.map(|found| {
        json!({"hostId": found.host_id, "hostName": found.host_name, "deviceId": found.device_id, "deviceName": found.device_name, "platform": found.platform, "state": found.state})
    });
    if resolved.is_none() && !requested.is_empty() && is_device_id(&requested) {
        let direct = sims.resolve_execution_target(args.at("hostId"), &json!(requested), &platform_value).await?;
        let name = first(&[args.at("deviceName"), &direct.device_name.as_deref().map_or(Value::Null, |name| json!(name)), &json!(direct.device_id)]);
        resolved = Some(json!({
            "hostId": direct.host_id, "hostName": direct.host_name, "deviceId": direct.device_id, "deviceName": name,
            "platform": direct.platform, "state": "shutdown"
        }));
    }
    let Some(mut resolved) = resolved else {
        if requested_platform.as_deref() == Some("ios") && !sims.is_mac() {
            return Err(Error::new(IOS_REQUIRES_MAC));
        }
        return Err(Error::new(if requested.is_empty() {
            "No simulators found on this computer or paired Node Hosts. Install Xcode / Android SDK locally or pair a Mac/Android Node Host with Device simulators enabled.".to_owned()
        } else {
            format!("No matching simulator found for '{requested}'. Run simulator_list to inspect available local and Node Host simulators.")
        }));
    };
    if should_boot && resolved.text("state") != Some("booted") {
        context.assert_active()?;
        sims.boot(&json!({"hostId": resolved.at("hostId"), "deviceId": resolved.at("deviceId"), "platform": resolved.at("platform")})).await?;
        resolved.put("state", "booted");
    }
    let host_id = resolved.text("hostId").unwrap_or_default().to_owned();
    let mut host_name = resolved.filled("hostName").map(str::to_owned);
    if host_name.is_none() {
        let hosts = sims.hosts().await;
        host_name = Some(
            hosts
                .iter()
                .find(|host| host.text("id") == Some(host_id.as_str()))
                .and_then(|host| host.filled("name").map(str::to_owned))
                .unwrap_or_else(|| if host_id == LOCAL_HOST { "This computer".into() } else { host_id.clone() }),
        );
    }
    let device_name = first(&[args.at("deviceName"), resolved.at("deviceName"), resolved.at("deviceId")]);
    let (panel, front) = sims
        .open_for(
            context.chat_id(),
            &json!({
                "botId": context.turn.bot_id, "hostId": host_id, "hostName": host_name, "deviceId": resolved.at("deviceId"),
                "deviceName": device_name, "platform": resolved.at("platform"), "boot": false
            }),
            Some(&context.turn),
        )
        .await?;
    let mut out = json!({
        "opened": front.at("opened"), "panelId": panel.at("id"), "hostId": panel.at("hostId"), "hostName": panel.at("hostName"),
        "deviceId": panel.at("deviceId"), "deviceName": panel.at("deviceName"), "platform": panel.at("platform"), "state": resolved.at("state"), "hint": hint
    });
    if truthy(front.at("note")) {
        out.put("note", front.at("note").clone());
    }
    Ok(out)
}

async fn close(sims: &Arc<Simulators>, context: &Context, args: &Value) -> Result<Value> {
    context.assert_active()?;
    let tabs = context.device_tabs();
    let kind_device = |panel: &&Value| panel.text("kind") == Some("device");
    let raw = given(args, "deviceId");
    let mut platform = clean_platform(args.at("platform"))?.map_or(Value::Null, |platform| json!(platform));
    let (mut host_id, mut device_id) = (json!(LOCAL_HOST), json!(raw));
    let panel: Option<Value>;
    if raw.is_empty() {
        panel = context.active_device().or_else(|| tabs.iter().find(kind_device).cloned());
        if let Some(panel) = &panel {
            host_id = if panel.truthy("hostId") { panel.at("hostId").clone() } else { json!(LOCAL_HOST) };
            device_id = if panel.truthy("deviceId") { panel.at("deviceId").clone() } else { json!("") };
            if platform.is_null() {
                platform = panel.at("platform").clone();
            }
        }
    } else {
        let (host, device, plat) = context.device(sims, args).await?;
        (host_id, device_id, platform) = (host, device, plat);
        let local = json!(LOCAL_HOST);
        let hosted = |panel: &&Value| (if panel.truthy("hostId") { panel.at("hostId") } else { &local }) == &host_id;
        panel = tabs
            .iter()
            .filter(kind_device)
            .find(|panel| panel.at("deviceId") == &device_id && hosted(panel))
            .or_else(|| tabs.iter().filter(kind_device).find(|panel| panel.at("deviceId") == &device_id))
            .cloned();
    }
    if let Some(panel) = &panel {
        let mut state = context.ws.write();
        active_in(&context.ws, &context.turn, &state)?;
        sims.options.panes.drop_panel(&mut state, context.chat_id(), panel.text("id").unwrap_or_default());
    }
    let shutdown = args.yes("shutdown") && truthy(&device_id);
    if shutdown {
        context.assert_active()?;
        sims.shutdown(&json!({"hostId": host_id, "deviceId": device_id, "platform": platform})).await?;
    }
    Ok(json!({"closed": panel.is_some(), "shutdown": shutdown, "hostId": host_id, "deviceId": device_id}))
}

/// What gives a bot the simulator tools.
pub struct SimulatorTools {
    sims: Arc<Simulators>,
}

impl SimulatorTools {
    pub fn new(sims: Arc<Simulators>) -> Self {
        Self { sims }
    }

    /// The tools whatever the turn: for the list of what exists.
    pub fn catalog(&self) -> Vec<Tool> {
        definitions(&self.sims)
    }
}

impl ToolSource for SimulatorTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if turn.state().more.yes("catalog") {
            return self.catalog();
        }
        {
            let state = ws.read();
            if !Simulators::agent_control_in(state.settings()) {
                return Vec::new();
            }
            let skipped = turn.see(&state, |chat| chat.extra.truthy("helper") || ws.people(&state).access(chat, &turn.sender).member);
            let unattended = turn.run(&state, |run| run.panel_id.is_some() || run.task_id.is_some() || run.extra.truthy("scheduleId")).unwrap_or(false);
            if skipped || unattended {
                return Vec::new();
            }
        }
        definitions(&self.sims)
    }
}
