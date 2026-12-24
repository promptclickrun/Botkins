//! The chat's side pane, as a bot can use it. Follows `desktop/desktop/sidepane.mjs`.
//!
//! A bot shows something beside the conversation instead of inside it: a page it wrote (a rich UI), a
//! table, a website, or the Screen panel. Each thing is a panel; a chat keeps its panels as tabs. The
//! pane never opens by itself: a new panel is marked `unseen`, and the chat header shows a dot until the
//! person opens the pane.
//!
//! ```text
//! chat.pane = { panels: [{ id, kind, title, botId, createdAt, updatedAt, pinned?, unseen?,
//!                          frame?, columns?, rows?, url? }],
//!               active, ask?, closed? }
//! ```

use std::net::IpAddr;
use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse, time::now_ms};
use bk_core::{Answer, Tool, Turn, Use, Workspace};
use bk_state::{Chat, State};
use url::Url;

use crate::apps::turn_live;
use crate::frames::{Frames, frame_fields};
use crate::link_preview::{Lookup, hostname, is_ip, is_private_address, system_lookup};
use crate::pattern;
use crate::seams::Checkout;

/// What a phone or another computer asks about before it shows a bot's panels.
pub const SIDE_PANE: &str = "side-pane-v1";
/// What it asks about before it shows a chat's files.
pub const ARTIFACTS: &str = "artifacts-v1";
/// The kinds of panel.
pub const PANEL_KINDS: [&str; 5] = ["rich_ui", "table", "web", "screen", "device"];
/// The most panels a chat keeps, and the most a reply may add.
pub const MAX_PANELS: usize = 8;
const MAX_TITLE: usize = 80;
const MAX_COLUMNS: usize = 12;
const MAX_ROWS: usize = 200;
const MAX_CELL: usize = 500;
const MAX_URL: usize = 2000;
const ACTIONS: [&str; 6] = ["select", "remove", "pin", "unpin", "closed", "opened"];

pattern!(LOOPBACK_V4, r"^127\.");
pattern!(LOOPBACK_MAPPED, r"(?i)^::ffff:127\.");

fn title(value: Option<&Value>, fallback: &str) -> String {
    match value.and_then(Value::as_str) {
        Some(text) if !js::trim(text).is_empty() => js::head(&js::one_line(text), MAX_TITLE).to_owned(),
        _ => fallback.to_owned(),
    }
}

fn cell(value: &Value) -> Result<String> {
    match value {
        Value::Number(_) | Value::Bool(_) => Ok(js::string(value)),
        Value::String(text) => Ok(js::head(text, MAX_CELL).to_owned()),
        _ => refuse!("Every cell of a table is text."),
    }
}

/// `tableFields`: a table as a bot sent it, checked: text cells only, every row as wide as the header.
pub fn table_fields(columns: &Value, rows: &Value) -> Result<(Vec<String>, Vec<Vec<String>>)> {
    let Some(columns) = columns.as_array().filter(|columns| !columns.is_empty() && columns.len() <= MAX_COLUMNS) else {
        refuse!("A table needs 1 to {MAX_COLUMNS} columns.")
    };
    let Some(rows) = rows.as_array().filter(|rows| rows.len() <= MAX_ROWS) else { refuse!("A table holds at most {MAX_ROWS} rows.") };
    let head = columns.iter().map(cell).collect::<Result<Vec<String>>>()?;
    let mut body = Vec::new();
    for row in rows {
        let Some(row) = row.as_array().filter(|row| row.len() == head.len()) else { refuse!("Every row needs {} cells, one for each column.", head.len()) };
        body.push(row.iter().map(cell).collect::<Result<Vec<String>>>()?);
    }
    Ok((head, body))
}

fn loopback(address: &str) -> bool {
    address == "::1" || LOOPBACK_V4.is_match(address) || LOOPBACK_MAPPED.is_match(address)
}

/// `localNetworkLiteral`: true for an address literal on the local network (not this computer's own):
/// never shown.
pub fn local_network_literal(host: &str) -> bool {
    let address = host.trim_start_matches('[').trim_end_matches(']');
    is_ip(address) != 0 && is_private_address(address) && !loopback(address)
}

/// `webAddress`: a web address a bot wants shown, checked: http or https, no sign-in inside it, and not
/// a place on the local network (a router, a printer, another computer). The address as kept.
pub async fn web_address(value: &Value, resolve: &Lookup) -> Result<String> {
    let given = if value.is_null() { String::new() } else { js::string(value) };
    let Ok(url) = Url::parse(js::trim(&given)) else { refuse!("Give a full web address, such as https://example.com.") };
    if url.scheme() != "http" && url.scheme() != "https" {
        refuse!("Only http and https addresses can be shown.");
    }
    if !url.username().is_empty() || url.password().is_some() {
        refuse!("An address with a user name or a password in it can't be shown.");
    }
    if js::len(url.as_str()) > MAX_URL {
        refuse!("That address is too long.");
    }
    let host = hostname(&url);
    let host = host.trim_start_matches('[').trim_end_matches(']').to_owned();
    if host == "localhost" || host.ends_with(".localhost") {
        return Ok(url.to_string());
    }
    let addresses: Vec<String> = if is_ip(&host) != 0 {
        vec![host.clone()]
    } else {
        match resolve(host.clone()).await {
            Ok(found) => found.iter().map(IpAddr::to_string).collect(),
            Err(_) => refuse!("That address couldn't be found."),
        }
    };
    if addresses.is_empty() {
        refuse!("That address couldn't be found.");
    }
    if addresses.iter().any(|address| is_private_address(address) && !loopback(address)) {
        refuse!("An address on the local network can't be shown in the side pane. A public site can, and so can one that runs on this computer (localhost).");
    }
    Ok(url.to_string())
}

fn pane_of(chat: &mut Chat) -> &mut Map {
    if !chat.extra.get("pane").is_some_and(Value::is_object) {
        chat.extra.insert("pane".into(), json!({"panels": [], "active": null}));
    }
    let pane = chat.extra.get_mut("pane").and_then(Value::as_object_mut);
    let Some(pane) = pane else { unreachable!("made an object just above") };
    if !pane.get("panels").is_some_and(Value::is_array) {
        pane.insert("panels".into(), json!([]));
    }
    pane
}

fn panels(pane: &Map) -> &[Value] {
    pane.get("panels").and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn panels_mut(pane: &mut Map) -> &mut Vec<Value> {
    match pane.get_mut("panels") {
        Some(Value::Array(items)) => items,
        _ => unreachable!("the pane always has its panels"),
    }
}

/// `find`: a panel of the chat's pane.
fn find(pane: &Map, id: &str) -> Result<Value> {
    match panels(pane).iter().find(|panel| panel.text("id") == Some(id)) {
        Some(panel) => Ok(panel.clone()),
        None => refuse!("This panel no longer exists."),
    }
}

fn panel_mut<'a>(pane: &'a mut Map, id: &str) -> Option<&'a mut Value> {
    panels_mut(pane).iter_mut().find(|panel| panel.text("id") == Some(id))
}

/// `brief`: a panel as a bot is told of it.
pub fn brief(panel: &Value, pane: &Map) -> Value {
    let mut out = Map::new();
    for key in ["id", "kind", "title"] {
        out.insert(key.into(), panel.at(key).clone());
    }
    if panel.truthy("url") {
        out.insert("url".into(), panel.at("url").clone());
    }
    if panel.text("kind") == Some("device") {
        for key in ["hostId", "hostName", "deviceId", "deviceName", "platform"] {
            if let Some(value) = panel.get(key) {
                out.insert(key.into(), value.clone());
            }
        }
    }
    if panel.truthy("pinned") {
        out.insert("pinned".into(), json!(true));
    }
    if pane.get("active").and_then(Value::as_str) == panel.text("id") && panel.has("id") {
        out.insert("in_front".into(), json!(true));
    }
    Value::Object(out)
}

/// The side pane's rules, for the tools and for what a person does with the pane.
pub struct SidePane {
    resolve: Lookup,
    checkout: Option<Arc<dyn Checkout>>,
}

/// What a tool of the pane does with the pane and one use.
type Work = Arc<dyn Fn(Arc<SidePane>, Use) -> bk_core::BoxFuture<Result<Value>> + Send + Sync>;

impl SidePane {
    /// A pane that looks names up with `resolve` (tests give a stand-in, so nothing reaches a network).
    pub fn new(resolve: Option<Lookup>, checkout: Option<Arc<dyn Checkout>>) -> Self {
        Self { resolve: resolve.unwrap_or_else(system_lookup), checkout }
    }

    /// Takes a panel away, with its page. The frame to remove is given back; remove it with
    /// [`Frames::remove`] once the chat is released.
    fn drop_panel(chat: &mut Chat, panel: &Value) -> Option<String> {
        let pane = pane_of(chat);
        let id = panel.text("id").unwrap_or_default().to_owned();
        panels_mut(pane).retain(|other| other.text("id") != Some(&id));
        if pane.get("active").and_then(Value::as_str) == Some(&id) {
            let last = panels(pane).last().and_then(|panel| panel.text("id")).map(str::to_owned);
            pane.insert("active".into(), last.map_or(Value::Null, Value::from));
        }
        panel.text("frame").map(str::to_owned)
    }

    /// `add`: adds a panel, making room first: the oldest one the person didn't pin goes. `panes` is how
    /// many this reply added so far. The new panel's id, the frames that went with the panels made room
    /// for, and the new count.
    fn add(chat: &mut Chat, bot_id: &str, panes: usize, fields: Map) -> Result<(String, Vec<String>, usize)> {
        if panes >= MAX_PANELS {
            refuse!("Show at most {MAX_PANELS} panels in one reply. Update one you already showed instead.");
        }
        let mut gone = Vec::new();
        while panels(pane_of(chat)).len() >= MAX_PANELS {
            let oldest = panels(pane_of(chat)).iter().find(|panel| !panel.truthy("pinned")).cloned();
            let Some(oldest) = oldest else { refuse!("The person pinned every panel of this chat. Update one of them, or ask the person to close one.") };
            gone.extend(Self::drop_panel(chat, &oldest));
        }
        let now = now_ms();
        let id = bk_base::uuid();
        let mut panel = Map::new();
        panel.insert("id".into(), json!(id));
        panel.insert("botId".into(), json!(bot_id));
        panel.insert("createdAt".into(), json!(now));
        panel.insert("updatedAt".into(), json!(now));
        panel.extend(fields);
        panels_mut(pane_of(chat)).push(Value::Object(panel));
        Ok((id, gone, panes + 1))
    }

    /// `front`: puts a panel in front, unless the person pinned another tab, and marks it new. The pane
    /// never opens by itself. `by_person` is for a button the person pressed: that opens the pane.
    fn front(chat: &mut Chat, bot_id: &str, run_id: &str, panel: Option<&str>, by_person: bool) -> Value {
        let pane = pane_of(chat);
        if by_person {
            pane.insert("active".into(), panel.map_or(Value::Null, Value::from));
            if let Some(panel) = panel.and_then(|id| panel_mut(pane, id)) {
                panel.fields().shift_remove("unseen");
            }
            pane.shift_remove("closed");
            let seq = pane.get("ask").and_then(|ask| ask.whole("seq")).unwrap_or(0) + 1;
            let active = pane.get("active").cloned().unwrap_or(Value::Null);
            pane.insert("ask".into(), json!({"seq": seq, "panelId": active, "byPerson": true, "runId": run_id, "botId": bot_id, "at": now_ms()}));
            return json!({"opened": true});
        }
        let active = pane.get("active").and_then(Value::as_str).map(str::to_owned);
        let held = active
            .as_deref()
            .and_then(|id| panels(pane).iter().find(|panel| panel.text("id") == Some(id)))
            .is_some_and(|current| current.truthy("pinned") && current.text("id") != panel);
        if !held {
            pane.insert("active".into(), panel.map_or(Value::Null, Value::from));
        }
        if let Some(panel) = panel.and_then(|id| panel_mut(pane, id)) {
            panel.put("unseen", true);
        }
        let note = format!(
            "{}The side pane doesn't open by itself. The person opens it from the chat header; say in your reply that it is ready.",
            if held { "The person pinned another panel, so this one waits as a tab behind it. " } else { "" }
        );
        json!({"opened": false, "note": note})
    }

    /// A simulator can manage its own device tabs, never a different kind of panel.
    /// The caller already holds the chat's state.
    pub fn front_device(&self, chat: &mut Chat, bot: &str, run: &str, id: &str) -> Value {
        if !panels(pane_of(chat)).iter().any(|item| item.text("id") == Some(id) && item.text("kind") == Some("device")) {
            return json!({"opened":false});
        }
        Self::front(chat, bot, run, Some(id), false)
    }

    /// A device tab has no frame to clean up.
    pub fn drop_device(&self, chat: &mut Chat, id: &str) {
        if let Some(panel) = panels(pane_of(chat)).iter().find(|item| item.text("id") == Some(id) && item.text("kind") == Some("device")).cloned() {
            Self::drop_panel(chat, &panel);
        }
    }

    /// `act`: what the person did with the pane of a chat (the window and a paired phone both call
    /// this): "select" a tab (none for Details), "remove" a panel, "pin" or "unpin" one, and "closed" or
    /// "opened" for the pane itself.
    pub fn act(&self, ws: &Arc<Workspace>, chat_id: &str, action: &str, panel_id: Option<&str>) -> Result<()> {
        let mut dismiss: Option<(Option<String>, bool)> = None;
        let mut gone_frames = Vec::new();
        {
            let mut state = ws.write();
            let Some(chat) = state.chat(chat_id) else { refuse!("Unknown chat") };
            if !ACTIONS.contains(&action) {
                refuse!("Unknown side pane action");
            }
            // Opening or closing the pane of a chat no bot has shown anything in is nothing to remember.
            let has_panels = chat.extra.get("pane").is_some_and(|pane| pane.at("panels").as_array().is_some_and(|p| !p.is_empty()));
            let has_ask = chat.extra.get("pane").is_some_and(|pane| pane.truthy("ask"));
            if (action == "closed" || action == "opened") && !has_panels && !has_ask {
                return Ok(());
            }
            let owner_only = ws.people(&state).is_owner_only(chat);
            let run = state.runs().iter().rev().find(|run| run.chat_id == chat_id && run.status == "Working").map(|run| run.id.clone());
            let Some(chat) = state.chat_mut(chat_id) else { refuse!("Unknown chat") };
            let pane = pane_of(chat);
            match action {
                "closed" => {
                    // The turn in progress, if there is one: its bot doesn't open the pane again.
                    pane.insert("closed".into(), json!({"runId": run, "at": now_ms()}));
                    if owner_only {
                        dismiss = Some((None, true));
                    }
                }
                "opened" => {
                    pane.shift_remove("closed");
                    let active = pane.get("active").and_then(Value::as_str).map(str::to_owned);
                    if let Some(panel) = active.as_deref().and_then(|id| panel_mut(pane, id)) {
                        panel.fields().shift_remove("unseen");
                    }
                }
                "select" => match panel_id {
                    None => {
                        pane.insert("active".into(), Value::Null);
                    }
                    Some(id) => {
                        let panel = find(pane, id)?;
                        pane.insert("active".into(), panel.at("id").clone());
                        if let Some(panel) = panel_mut(pane, id) {
                            panel.fields().shift_remove("unseen");
                        }
                    }
                },
                "remove" => {
                    let panel = find(pane, panel_id.unwrap_or("null"))?;
                    gone_frames.extend(Self::drop_panel(chat, &panel));
                    if panel.text("kind") == Some("screen") && owner_only {
                        dismiss = Some((panel.text("id").map(str::to_owned), true));
                    }
                }
                _ => {
                    let id = panel_id.unwrap_or("null");
                    find(pane, id)?;
                    if let Some(panel) = panel_mut(pane, id) {
                        if action == "pin" {
                            panel.put("pinned", true);
                        } else {
                            panel.fields().shift_remove("pinned");
                        }
                    }
                }
            }
            if !gone_frames.is_empty() {
                let frames = ws.get::<Frames>();
                if let Some(frames) = frames {
                    frames.remove(&mut state, &gone_frames);
                }
            }
        }
        if let (Some((panel, _)), Some(checkout)) = (dismiss, &self.checkout)
            && checkout.is_active()
        {
            checkout.dismiss(ws, chat_id, panel.as_deref());
        }
        Ok(())
    }

    /// The side pane's tools of one turn. A turn nobody is watching (a routine, a task, a panel refresh)
    /// gets none.
    pub fn tools(self: &Arc<Self>, state: &State, turn: &Arc<Turn>) -> Vec<Tool> {
        let helper = turn.see(state, |chat| chat.extra.truthy("helper"));
        let quiet = turn
            .run(state, |run| run.panel_id.is_some() || run.task_id.is_some() || run.extra.truthy("scheduleId") || run.extra.truthy("panelId"))
            .unwrap_or(false);
        if helper || quiet {
            return Vec::new();
        }
        let string = json!({"type": "string"});
        let schema =
            |properties: Value, required: &[&str]| json!({"type": "object", "properties": properties, "required": required, "additionalProperties": false});
        let columns = json!({"type": "array", "items": string});
        let rows = json!({"type": "array", "items": {"type": "array", "items": string}});
        let tool = |name: &str, description: &str, parameters: Value, run: Work| {
            let pane = self.clone();
            Tool::new(name, description, parameters, move |used: Use| {
                let (pane, run) = (pane.clone(), run.clone());
                async move {
                    let live = turn_live(&used.ws, &used.turn) && used.turn.run(&used.ws.read(), |_| ()).is_some();
                    if !live {
                        refuse!("This turn is no longer active");
                    }
                    Ok(Answer::Json(run(pane, used).await?))
                }
            })
            .family("sidepane")
        };
        vec![
            tool(
                "side_pane_show",
                "Open a tabbed panel in the side pane beside this chat (Studio on desktop) for work that should stay visible. Choose `kind`. For \"rich_ui\", send self-contained offline `html` with inline CSS/JS and optional JSON `data`. Read it via window.botkins.getData() or onData. On a user action, window.botkins.sendAnswer(text) adds a draft for review. For \"table\", send text `columns` and `rows`. \"screen\" offers a clickable card for live browser or desktop actions worth watching. Skip terminal, code and background work. Only the person can change screen access. \"details\" puts chat details in front. Use side_pane_web for websites. The pane never opens by itself: the tab waits with a badge until the person opens it. Point to it briefly. Revise via side_pane_update and remove via side_pane_close when done.",
                schema(
                    json!({
                        "kind": {"type": "string", "enum": ["rich_ui", "table", "screen", "details"]},
                        "title": {"type": "string", "description": "A few words for the tab."},
                        "html": string,
                        "data": {},
                        "columns": columns,
                        "rows": rows,
                    }),
                    &["kind"],
                ),
                Arc::new(|pane, used| Box::pin(async move { pane.show(&used) })),
            ),
            tool(
                "side_pane_web",
                "Open a website in the side pane beside this chat. The viewer stores nothing and the person can open the site in their browser. Provide a full public or localhost HTTP(S) URL. Other local network addresses are blocked. Never include personal data in the URL. Chat approval settings apply. Pass `id` to navigate your existing web panel.",
                schema(json!({"url": string, "title": {"type": "string", "description": "A few words for the tab. Left out, the site's name is used."}, "id": string}), &["url"]),
                Arc::new(|pane, used| Box::pin(async move { pane.web(&used).await })),
            )
            .asks(),
            tool(
                "side_pane_update",
                "Update a side pane tab you opened without opening or selecting it. Send new `data` (via onData), `html`, table `columns` and `rows`, or a new `title`. Use side_pane_web to change a website’s address.",
                schema(json!({"id": string, "title": string, "html": string, "data": {}, "columns": columns, "rows": rows}), &["id"]),
                Arc::new(|pane, used| Box::pin(async move { pane.update(&used) })),
            ),
            tool(
                "side_pane_close",
                "Close your side pane tab by `id` on all devices when it is no longer needed. Omit `id` to hide the pane but keep its tabs. Leave pinned tabs and work in use alone.",
                schema(json!({"id": string}), &[]),
                Arc::new(|pane, used| Box::pin(async move { pane.close(&used) })),
            ),
            tool(
                "side_pane_list",
                "List this chat's side pane tabs, the front panel, and whether the person closed the pane this turn.",
                schema(json!({}), &[]),
                Arc::new(|pane, used| Box::pin(async move { pane.list(&used) })),
            ),
        ]
    }

    /// `{ id, kind, title, ...result }` for a panel.
    fn shown(chat: &mut Chat, id: &str, result: Value) -> Result<Value> {
        let pane = pane_of(chat);
        let panel = find(pane, id)?;
        let mut out = Map::new();
        for key in ["id", "kind", "title"] {
            out.insert(key.into(), panel.at(key).clone());
        }
        if let Value::Object(more) = result {
            out.extend(more);
        }
        Ok(Value::Object(out))
    }

    /// The panel `id` when this bot opened it.
    fn mine(chat: &mut Chat, bot_id: &str, id: &str) -> Result<Value> {
        let panel = find(pane_of(chat), id)?;
        if panel.text("botId") != Some(bot_id) {
            refuse!("Another bot opened this panel. Only that bot or the person changes it.");
        }
        Ok(panel)
    }

    fn panes_of(used: &Use) -> usize {
        used.turn.run(&used.ws.read(), |run| run.extra.whole("panes")).flatten().unwrap_or(0).max(0) as usize
    }

    fn set_panes(used: &Use, state: &mut State, panes: usize) {
        used.turn.change_run(state, |run| run.extra.put("panes", panes));
    }

    fn screen_panel(&self, ws: &Arc<Workspace>, state: &mut State, turn: &Turn, bot: &str) -> Result<String> {
        let chat = chat_of(state, turn)?;
        if let Some(id) = panels(pane_of(chat)).iter().find(|panel| panel.text("kind") == Some("screen")).and_then(|panel| panel.text("id")) {
            return Ok(id.to_owned());
        }
        let panes = turn.run(state, |run| run.extra.whole("panes")).flatten().unwrap_or(0).max(0) as usize;
        let mut fields = Map::new();
        fields.insert("kind".into(), json!("screen"));
        fields.insert("title".into(), json!("Screen"));
        let (id, gone, count) = Self::add(chat_of(state, turn)?, bot, panes, fields)?;
        turn.change_run(state, |run| run.extra.put("panes", count));
        self.remove_frames(ws, state, &gone);
        Ok(id)
    }

    /// The person explicitly pressed Show browser on a review. The caller checks
    /// the owner, checkout tab and turn before handing over the held state.
    pub fn open_checkout_screen(&self, ws: &Arc<Workspace>, state: &mut State, turn: &Turn, bot: &str) -> Result<()> {
        let id = self.screen_panel(ws, state, turn, bot)?;
        Self::front(chat_of(state, turn)?, bot, &turn.run_id, Some(&id), true);
        Ok(())
    }

    fn show(&self, used: &Use) -> Result<Value> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        let bot = turn.speaking();
        let panes = Self::panes_of(used);
        let mut state = ws.write();
        let kind = args.text("kind").unwrap_or_default().to_owned();
        let mut fields = Map::new();
        match kind.as_str() {
            "details" => {
                let chat = chat_of(&mut state, turn)?;
                let result = Self::front(chat, &bot, &turn.run_id, None, false);
                let mut out = json!({"kind": "details"});
                out.fields().extend(result.as_object().cloned().unwrap_or_default());
                return Ok(out);
            }
            "screen" => {
                let id = self.screen_panel(ws, &mut state, turn, &bot)?;
                let chat = chat_of(&mut state, turn)?;
                return Self::shown(chat, &id, json!({"opened": false, "note": "Screen is available in chat. The person can open it."}));
            }
            "rich_ui" => {
                let frame = frame_fields(args.at("html"), args.get("data"))?;
                fields.insert("kind".into(), json!("rich_ui"));
                fields.insert("title".into(), json!(title(args.get("title"), "View")));
                let chat = chat_of(&mut state, turn)?;
                let (id, gone, count) = Self::add(chat, &bot, panes, fields)?;
                Self::set_panes(used, &mut state, count);
                self.remove_frames(ws, &mut state, &gone);
                let frames = ws.need::<Frames>()?;
                let created = frames.create(&mut state, &format!("chat:{}", turn.chat_id), Some(&bot), &frame, &Default::default())?;
                let chat = chat_of(&mut state, turn)?;
                if let Some(panel) = panel_mut(pane_of(chat), &id) {
                    panel.put("frame", created);
                }
                let result = Self::front(chat, &bot, &turn.run_id, Some(&id), false);
                return Self::shown(chat, &id, result);
            }
            "table" => {
                let (columns, rows) = table_fields(args.at("columns"), args.at("rows"))?;
                fields.insert("kind".into(), json!("table"));
                fields.insert("title".into(), json!(title(args.get("title"), "Table")));
                fields.insert("columns".into(), json!(columns));
                fields.insert("rows".into(), json!(rows));
                let chat = chat_of(&mut state, turn)?;
                let (id, gone, count) = Self::add(chat, &bot, panes, fields)?;
                Self::set_panes(used, &mut state, count);
                self.remove_frames(ws, &mut state, &gone);
                let chat = chat_of(&mut state, turn)?;
                let result = Self::front(chat, &bot, &turn.run_id, Some(&id), false);
                return Self::shown(chat, &id, result);
            }
            _ => {}
        }
        refuse!("`kind` is rich_ui, table, screen or details.")
    }

    fn remove_frames(&self, ws: &Arc<Workspace>, state: &mut State, ids: &[String]) {
        if let (false, Some(frames)) = (ids.is_empty(), ws.get::<Frames>()) {
            frames.remove(state, ids);
        }
    }

    async fn web(&self, used: &Use) -> Result<Value> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        let address = web_address(args.at("url"), &self.resolve).await?;
        let host = crate::text::re(r"^www\.").replace(&hostname(&Url::parse(&address).map_err(|_| Error::new("Invalid URL"))?), "").into_owned();
        let bot = turn.speaking();
        let panes = Self::panes_of(used);
        let mut state = ws.write();
        let chat = chat_of(&mut state, turn)?;
        let id;
        if let Some(wanted) = args.filled("id") {
            let panel = Self::mine(chat, &bot, wanted)?;
            if panel.text("kind") != Some("web") {
                refuse!("That panel isn't a website.");
            }
            id = wanted.to_owned();
            if let Some(panel) = panel_mut(pane_of(chat), &id) {
                panel.put("url", address.as_str());
                panel.put("title", title(args.get("title"), &host));
                panel.put("updatedAt", now_ms());
            }
        } else {
            let mut fields = Map::new();
            fields.insert("kind".into(), json!("web"));
            fields.insert("title".into(), json!(title(args.get("title"), &host)));
            fields.insert("url".into(), json!(address));
            let (new_id, gone, count) = Self::add(chat, &bot, panes, fields)?;
            id = new_id;
            Self::set_panes(used, &mut state, count);
            self.remove_frames(ws, &mut state, &gone);
        }
        let chat = chat_of(&mut state, turn)?;
        let mut result = json!({"url": address});
        result.fields().extend(Self::front(chat, &bot, &turn.run_id, Some(&id), false).as_object().cloned().unwrap_or_default());
        Self::shown(chat, &id, result)
    }

    fn update(&self, used: &Use) -> Result<Value> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        let bot = turn.speaking();
        let mut state = ws.write();
        let id = args.text("id").unwrap_or_default().to_owned();
        let chat = chat_of(&mut state, turn)?;
        let panel = Self::mine(chat, &bot, &id)?;
        let kind = panel.text("kind").unwrap_or_default().to_owned();
        if kind == "rich_ui" && (args.has("html") || args.has("data")) {
            let frames = ws.need::<Frames>()?;
            let old = panel.text("frame").unwrap_or_default().to_owned();
            let html = match args.get("html").filter(|html| !html.is_null()) {
                Some(html) => html.clone(),
                None => json!(frames.html(&state, &old)?),
            };
            let data = if args.has("data") { args.at("data").clone() } else { frames.data(&state, &old)? };
            let fields = frame_fields(&html, Some(&data))?;
            let created = frames.create(&mut state, &format!("chat:{}", turn.chat_id), Some(&bot), &fields, &Default::default())?;
            let chat = chat_of(&mut state, turn)?;
            if let Some(panel) = panel_mut(pane_of(chat), &id) {
                panel.put("frame", created);
            }
            frames.remove(&mut state, &[old]);
        } else if kind == "table" && (args.has("columns") || args.has("rows")) {
            let columns = args.get("columns").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| panel.at("columns").clone());
            let rows = args.get("rows").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| panel.at("rows").clone());
            let (columns, rows) = table_fields(&columns, &rows)?;
            let chat = chat_of(&mut state, turn)?;
            if let Some(panel) = panel_mut(pane_of(chat), &id) {
                panel.put("columns", json!(columns));
                panel.put("rows", json!(rows));
            }
        } else if !args.has("title") {
            refuse!(
                "{}",
                match kind.as_str() {
                    "rich_ui" => "Send `html`, `data` or `title`.",
                    "table" => "Send `columns`, `rows` or `title`.",
                    _ => "Only this panel's `title` can change here.",
                }
            );
        }
        let chat = chat_of(&mut state, turn)?;
        if args.has("title") {
            let current = panel.at("title").as_str().unwrap_or_default().to_owned();
            if let Some(panel) = panel_mut(pane_of(chat), &id) {
                panel.put("title", title(args.get("title"), &current));
            }
        }
        if let Some(panel) = panel_mut(pane_of(chat), &id) {
            panel.put("updatedAt", now_ms());
        }
        Self::shown(chat, &id, json!({"updated": true}))
    }

    fn close(&self, used: &Use) -> Result<Value> {
        let (ws, turn, args) = (&used.ws, &used.turn, &used.args);
        let bot = turn.speaking();
        let mut state = ws.write();
        let chat = chat_of(&mut state, turn)?;
        if let Some(id) = args.filled("id") {
            let panel = Self::mine(chat, &bot, id)?;
            let frame = Self::drop_panel(chat, &panel);
            let left = panels(pane_of(chat)).len();
            if let Some(frame) = frame {
                self.remove_frames(ws, &mut state, &[frame]);
            }
            return Ok(json!({"closed": panel.at("id"), "left": left}));
        }
        let pane = pane_of(chat);
        let seq = pane.get("ask").and_then(|ask| ask.whole("seq")).unwrap_or(0) + 1;
        pane.insert("ask".into(), json!({"seq": seq, "close": true, "runId": turn.run_id, "botId": bot, "at": now_ms()}));
        Ok(json!({"closed": "pane", "left": panels(pane).len()}))
    }

    fn list(&self, used: &Use) -> Result<Value> {
        let (ws, turn) = (&used.ws, &used.turn);
        let bot = turn.speaking();
        let mut state = ws.write();
        let chat = chat_of(&mut state, turn)?;
        let pane = pane_of(chat);
        let listed: Vec<Value> = panels(pane)
            .iter()
            .map(|panel| {
                let mut out = brief(panel, pane);
                out.put("yours", panel.text("botId") == Some(bot.as_str()));
                out
            })
            .collect();
        let closed = pane.get("closed").is_some_and(|closed| closed.truthy("runId") && closed.text("runId") == Some(turn.run_id.as_str()));
        Ok(json!({"panels": listed, "closed_by_person": closed}))
    }
}

fn chat_of<'a>(state: &'a mut State, turn: &Turn) -> Result<&'a mut Chat> {
    match state.chat_mut(&turn.chat_id) {
        Some(chat) => Ok(chat),
        None => refuse!("Unknown chat"),
    }
}
