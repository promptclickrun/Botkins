//! The bot tools: `guest_links`, `guest_invite`, `guest_change`. Follows the same part of
//! desktop/desktop/guests.mjs. Only the owner's own turn may share a channel, and no bot ever holds a
//! link's address.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json, now_ms, time};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, channel::channel_of, people::agent_origin};
use bk_state::Docs;
use bk_tools::background::is_background_turn;
use jiff::{Timestamp, tz::TimeZone};

use crate::{
    DAY, Guests,
    owner::{DEFAULT_DAYS, MAX_DAYS, access_of, expiry, guest_name},
    view::fold,
};

const NOT_OWN: &str = "Only the owner's own request can change who is a guest.";

pub(crate) struct GuestTools(pub Arc<Guests>);

/// Whether the turn is the owner's own: not a routine's, a task's, another bot's, a member's or a guest's.
fn own(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    let sender = &turn.sender;
    if sender.from.is_some() || sender.member().is_some() || !sender.also.is_empty() || sender.agent().is_some() || turn.child_id.is_some() {
        return false;
    }
    let state = ws.read();
    let ordinary = turn.run(&state, |run| {
        let extra = &run.extra;
        let marked = ["inbox", "taskReviewId", "reaction", "coordinatorWake", "widgetId", "proactive"].iter().any(|key| extra.truthy(key));
        agent_origin(extra).is_none()
            && !marked
            && run.task_id.as_deref().is_none_or(str::is_empty)
            && run.workflow_run_id.as_deref().is_none_or(str::is_empty)
            && !extra.at("recovery").truthy("proactiveCheck")
            && serde_json::to_value(run).is_ok_and(|run| !is_background_turn(&run))
    });
    ordinary == Some(true)
        && turn.see(&state, |chat| {
            !chat.extra.truthy("helper")
                && !chat.extra.truthy("channel")
                && chat.workflow_id.as_deref().is_none_or(str::is_empty)
                && chat.task_id.as_deref().is_none_or(str::is_empty)
        })
}

/// "Dec 29, 2026, 3:25 PM", in this computer's time: `toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })`.
fn when(ms: i64) -> String {
    when_in(ms, TimeZone::system())
}

pub(crate) fn when_in(ms: i64, zone: TimeZone) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let Ok(at) = Timestamp::from_millisecond(ms) else { return time::iso(ms) };
    let local = at.to_zoned(zone);
    let month = usize::try_from(local.month() - 1).ok().and_then(|month| MONTHS.get(month)).copied().unwrap_or_default();
    let hour = local.hour();
    let clock = if hour % 12 == 0 { 12 } else { hour % 12 };
    format!("{month} {}, {}, {clock}:{:02} {}", local.day(), local.year(), local.minute(), if hour < 12 { "AM" } else { "PM" })
}

/// A link as a bot is told of it: never its address.
fn told(link: &Value) -> Value {
    let mut out = link.as_object().cloned().unwrap_or_default();
    let names: Vec<&str> = link.list("guests").iter().filter_map(|guest| guest.text("name")).collect();
    let name = link.filled("name").map(str::to_owned).or_else(|| Some(names.join(", ")).filter(|names| !names.is_empty()));
    let iso = |value: &Value| value.as_f64().map_or(Value::Null, |ms| time::iso(ms as i64).into());
    let guests: Vec<Value> = link.list("guests").iter().map(|guest| json!({ "name": guest.at("name"), "lastVisitAt": iso(guest.at("lastVisitAt")) })).collect();
    out.insert("name".into(), name.unwrap_or_else(|| "Guest link".into()).into());
    out.shift_remove("guests");
    out.insert("can".into(), if link.text("access") == Some("write") { "read and write" } else { "read only" }.into());
    for key in ["expiresAt", "createdAt"] {
        out.insert(key.into(), iso(link.at(key)));
    }
    if link.truthy("lastVisitAt") {
        out.insert("lastVisitAt".into(), iso(link.at("lastVisitAt")));
    }
    out.insert("guests".into(), Value::Array(guests));
    Value::Object(out)
}

/// The channel the tool means: the one named, or the one this chat is in.
fn here(ws: &Workspace, turn: &Arc<Turn>, named: Option<&Value>) -> Result<String> {
    let state = ws.read();
    let Some(named) = named else {
        let place = turn.see(&state, |chat| chat.project_id.clone().unwrap_or_else(|| chat.id.clone()));
        return channel_of(&state, &place).map(|channel| channel.id.to_owned()).ok_or_else(|| Error::new("Name the channel."));
    };
    let named = named.as_str().unwrap_or_default();
    let wanted = fold(named);
    let projects = state.docs(Docs::Projects).iter().filter_map(|project| project.text("id"));
    let topics = state.chats().iter().filter(|chat| chat.extra.truthy("topicChannel") && chat.archived != Some(true)).map(|chat| chat.id.as_str());
    let mut found: Vec<&str> = Vec::new();
    for channel in projects.chain(topics).filter_map(|id| channel_of(&state, id)) {
        if (channel.id == named || fold(&channel.title) == wanted) && !found.contains(&channel.id) {
            found.push(channel.id);
        }
    }
    match found.as_slice() {
        [only] => Ok((*only).to_owned()),
        [] => Err(Error::new("There is no channel called that.")),
        more => Err(Error::new(format!("More than one channel is called that. Use the id: {}", more.join(", ")))),
    }
}

fn title_of(ws: &Workspace, channel: &str) -> Result<String> {
    channel_of(&ws.read(), channel).map(|found| found.title).ok_or_else(|| Error::new("This channel no longer exists."))
}

/// The chat's own approval mode decides, like any change a bot makes. Where it asks, the owner sees
/// exactly what would change. A new link opens nothing until the owner takes its address in the app.
async fn check(used: &Use, tool: &str, channel: &str, title: &str, asked: &Value) -> Result<()> {
    let live = || own(&used.ws, &used.turn) && used.turn.is_live();
    if !live() {
        return Err(Error::new(NOT_OWN));
    }
    let preview = [
        asked.filled("name").map(|name| format!("For: {name}")),
        Some(format!("Can: {}", if asked.text("access") == Some("write") { "read and write" } else { "read only" })),
        Some(format!("Until: {}", when(asked.at("expiresAt").as_f64().unwrap_or_default() as i64))),
        Some("Anyone with the link sees this channel's chat, wiki, notes and files, and nothing else.".to_owned()),
    ];
    let request = json!({
        "kind": "custom-tool", "toolName": tool, "label": "Guest links", "title": title,
        "preview": preview.into_iter().flatten().collect::<Vec<_>>().join("\n"),
        "remember": [format!("guest links of {}", title_of(&used.ws, channel)?), "guest-links", channel],
    });
    let decision = used.ws.asks.permission(&used.ws, &used.turn, request, &used.cancel).await?;
    if !live() || !decision.truthy("allow") {
        return Err(Error::new("The owner said no."));
    }
    Ok(())
}

async fn list(guests: Arc<Guests>, used: Use) -> Result<Value> {
    if !own(&used.ws, &used.turn) {
        return Err(Error::new("Open a chat of your own to see guests."));
    }
    let channel = here(&used.ws, &used.turn, used.args.get("channel"))?;
    let listed = guests.list(&used.ws, &channel)?;
    Ok(json!({ "guests": listed.list("links").iter().map(told).collect::<Vec<_>>() }))
}

/// Days from now, as a time.
fn until(days: Option<&Value>) -> Option<Value> {
    days.map(|days| days.as_f64().map_or(Value::Null, |days| json!(now_ms() as f64 + days * DAY as f64)))
}

async fn invite(guests: Arc<Guests>, used: Use) -> Result<Value> {
    let args = &used.args;
    let channel = here(&used.ws, &used.turn, args.get("channel"))?;
    Guests::reachable(&guests.kept.lock())?;
    let access = access_of(args.get("can"))?;
    let expires = expiry(until(args.get("days")).as_ref(), now_ms())?;
    let asked = json!({ "name": guest_name(args.at("name")), "access": access, "expiresAt": expires });
    let title = title_of(&used.ws, &channel)?;
    check(&used, "guest_invite", &channel, &format!("Make a guest link for {title}?"), &asked).await?;
    let made = guests.create(&used.ws, &channel, &asked, true)?;
    let next = format!("The person opens {title} > Invite > Guest link and presses Get link, then sends it themselves.");
    Ok(json!({ "made": told(made.at("link")), "channel": title, "next": next }))
}

async fn change(guests: Arc<Guests>, used: Use) -> Result<Value> {
    let args = &used.args;
    let channel = here(&used.ws, &used.turn, args.get("channel"))?;
    let id = args.text("id").unwrap_or_default();
    if args.truthy("turn_off") {
        if !own(&used.ws, &used.turn) {
            return Err(Error::new(NOT_OWN));
        }
        return Ok(json!({ "turnedOff": told(&guests.turn_off(&used.ws, &channel, id)?) }));
    }
    let link = Guests::find(&used.ws, &guests.kept.lock(), &channel, id)?;
    let name = match args.get("name") {
        Some(name) => Value::from(guest_name(name)),
        None => link.get("name").cloned().unwrap_or(Value::Null),
    };
    let access = match args.get("can") {
        Some(can) => Value::from(access_of(Some(can))?),
        None => link.get("access").cloned().unwrap_or(Value::Null),
    };
    let expires = match args.get("days") {
        Some(days) => Value::from(expiry(until(Some(days)).as_ref(), now_ms())?),
        None => link.get("expiresAt").cloned().unwrap_or(Value::Null),
    };
    let asked = json!({ "name": name, "access": access, "expiresAt": expires });
    let title = format!("Change a guest link of {}?", title_of(&used.ws, &channel)?);
    check(&used, "guest_change", &channel, &title, &asked).await?;
    let mut patch = Map::new();
    patch.insert("name".into(), name);
    patch.insert("access".into(), access);
    if args.get("days").is_some() {
        patch.insert("expiresAt".into(), expires);
    }
    Ok(json!({ "changed": told(&guests.update(&used.ws, &channel, id, &Value::Object(patch))?) }))
}

impl ToolSource for GuestTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if !own(ws, turn) {
            return Vec::new();
        }
        let channel = json!({ "type": "string", "maxLength": 200, "description": "The channel's name or id. Leave out for the channel this chat is in." });
        let can = json!({ "type": "string", "enum": ["read", "write"], "description": "write (the default) also reads." });
        let days = json!({
            "type": "number", "minimum": 0.05, "maximum": MAX_DAYS,
            "description": format!("Days from now until it expires. New links last {DEFAULT_DAYS}."),
        });
        fn tool<F: Future<Output = Result<Value>> + Send + 'static>(
            guests: &Arc<Guests>,
            name: &str,
            description: &str,
            properties: Value,
            required: Value,
            run: fn(Arc<Guests>, Use) -> F,
        ) -> Tool {
            let guests = guests.clone();
            let parameters = json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false });
            Tool::new(name, description, parameters, move |used| {
                let answer = run(guests.clone(), used);
                async move { Ok(Answer::Text(js::stringify(&answer.await?))) }
            })
            .family("projects")
        }
        vec![
            tool(
                &self.0,
                "guest_links",
                "List a channel's guest links: who came, what they can do, when they last visited and when each link ends.",
                json!({ "channel": channel }),
                json!([]),
                list,
            )
            .reads(),
            tool(
                &self.0,
                "guest_invite",
                "Make a private browser link that lets someone without Botkins into one channel. Do it only when the person asks to invite someone from outside. They get the link itself in the app: you never see it, so you can't send it to anyone.",
                json!({ "channel": channel, "name": { "type": "string", "maxLength": 40, "description": "Who it is for." }, "can": can, "days": days }),
                json!([]),
                invite,
            )
            .writes(),
            tool(
                &self.0,
                "guest_change",
                "Change a guest link's name, what the guest can do or when it ends, or turn it off. Turning it off ends it for everyone using it, at once.",
                json!({
                    "channel": channel, "id": { "type": "string", "maxLength": 100, "description": "The link's id, from guest_links." },
                    "name": { "type": "string", "maxLength": 40 }, "can": can, "days": days, "turn_off": { "type": "boolean" },
                }),
                json!(["id"]),
                change,
            )
            .writes(),
        ]
    }
}
