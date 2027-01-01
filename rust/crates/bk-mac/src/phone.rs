//! Tools a bot runs on the person's phone: its alarms, calendar, contacts, health data, location,
//! photos, music and Apple Home (`desktop/desktop/phonetools.mjs`). The Link carries them
//! ([`crate::device`]). Which ones exist is the person's choice on the phone, source by source
//! (Tools › Device access there: Off, Read, or Read and interact), so the list here is whatever some
//! paired phone allows right now.
//!
//! Approval follows the phone's own switches:
//! - a tool that only looks runs without asking again: switching the source to Read was the consent;
//! - a tool that adds or changes something asks first, at whatever level the chat is set to. It isn't
//!   offered at all in a turn nobody is watching (a panel refresh, a task, a teammate's help), where it
//!   would wait for an approval nobody can give;
//! - routines and proactive checks get no on-device phone tools at all, so background schedules never
//!   prompt the person to open their phone.
//!
//! The tools' names, descriptions and parameters are the Link's. Text that comes from the phone is the
//! person's data and other people's writing, never instructions.

mod completion;

use std::{future::Future, sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, people::is_routine_chat};
use regex::Regex;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use crate::{
    device::{CallOptions, DeviceLink},
    mac_tools::{Scene, turn_live},
    seams::{Around, ScopedTool},
};

/// How often a waiting call looks whether its turn was stopped.
const WATCH_MS: u64 = 500;

/// The Link, once there is one.
pub type Source = Arc<dyn Fn() -> Option<Arc<dyn DeviceLink>> + Send + Sync>;

/// The tools of the Link's list that are well formed: a name of "phone_", small letters and
/// underscores (50 characters at most), a description, and parameters that are an object schema.
/// Anything else is left out, never repaired.
pub fn listed_phone_tools(list: &[Value]) -> Vec<Value> {
    use std::sync::LazyLock;
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^phone_[a-z_]{1,44}$").expect("a fixed pattern"));
    let mut seen: Vec<&str> = Vec::new();
    let mut kept = Vec::new();
    for tool in list {
        let Some(name) = tool.text("name").filter(|name| NAME.is_match(name) && !seen.contains(name)) else { continue };
        if tool.text("description").is_none_or(|description| js::trim(description).is_empty()) {
            continue;
        }
        let parameters = tool.at("parameters");
        if !parameters.is_object() || parameters.text("type") != Some("object") {
            continue;
        }
        seen.push(name);
        kept.push(tool.clone());
    }
    kept
}

/// Location reads (`phone_location` and step 3 of `resolve_location`) are restricted to live,
/// interactive chats that only the turn's person is in, and read that person's own phone. Never
/// shared or channel chats, routines, tasks, proactive checks, panels, helpers or workflow runs.
pub fn can_use_phone_location(ws: &Workspace, turn: &Turn) -> bool {
    let state = ws.read();
    let (person, private) = person_of(ws, &state, turn);
    let (chat, run) = (
        turn.see(&state, bk_core::people::chat_card),
        turn.run(&state, |run| Value::Object(<bk_state::Run as bk_state::Doc>::to_map(run))).unwrap_or(Value::Null),
    );
    let routine = turn.see(&state, is_routine_chat);
    let _ = person;
    private
        && !chat.truthy("helper")
        && !routine
        && !(run.truthy("panelId")
            || !run.at("scheduleId").is_null()
            || run.truthy("taskId")
            || run.truthy("proactive")
            || run.at("recovery").truthy("proactiveCheck")
            || run.truthy("workflowRunId")
            || run.truthy("upkeep"))
}

/// Whom the turn works for, and whether the chat is private to them.
fn person_of(ws: &Workspace, state: &bk_state::State, turn: &Turn) -> (String, bool) {
    let people = ws.people(state);
    turn.see(state, |chat| {
        let run = turn.run(state, |run| run.clone());
        let person = people.turn_person(chat, &turn.sender, run.as_ref());
        let private = people.is_private_chat_of(chat, &person);
        (person, private)
    })
}

/// The tools of the paired phones.
pub struct PhoneTools {
    source: Source,
    around: Arc<dyn Fn() -> Arc<dyn Around> + Send + Sync>,
}

/// What a phone tool came to: text as it is, anything else as JSON.
fn text_of(result: Value) -> String {
    match result {
        Value::String(text) => text,
        other => js::stringify(&other),
    }
}

/// Runs `work` while a timer looks every half second whether the turn is still on, and cuts the
/// phone's wait short when it is not.
async fn watched<T>(gone: &CancellationToken, mut still: impl FnMut() -> bool, work: impl Future<Output = T>) -> T {
    tokio::pin!(work);
    let mut tick = tokio::time::interval(Duration::from_millis(WATCH_MS));
    tick.tick().await;
    loop {
        tokio::select! {
            out = &mut work => return out,
            _ = tick.tick() => {
                if !still() {
                    gone.cancel();
                }
            }
        }
    }
}

impl PhoneTools {
    pub fn new(source: Source, around: Arc<dyn Fn() -> Arc<dyn Around> + Send + Sync>) -> Arc<Self> {
        Arc::new(Self { source, around })
    }

    /// What some phone of `person` allows now. A link that is locked or still starting offers none.
    pub fn listed(&self, bot: Option<&str>, person: &str) -> Vec<Value> {
        match (self.source)() {
            Some(link) => listed_phone_tools(&link.tools(bot, person)),
            None => Vec::new(),
        }
    }

    /// For Settings and the app's state: how many tools a phone offers, and how many only look.
    pub fn summary(&self) -> Value {
        let list = self.listed(None, bk_core::OWNER);
        json!({"tools": list.len(), "readOnly": list.iter().filter(|tool| tool.yes("readOnly")).count()})
    }

    /// Performs a fresh `phone_location` read on a paired phone during an interactive private turn.
    /// Checks the chat and the tool policy at dispatch. The location, or nothing when it is
    /// unavailable, switched off or denied.
    pub async fn read_location(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, detail: &str) -> Result<Option<Value>> {
        let person = {
            let state = ws.read();
            person_of(ws, &state, turn).0
        };
        let bot = turn.speaking();
        if !self.listed(None, &person).iter().any(|tool| tool.text("name") == Some("phone_location")) {
            return Ok(None);
        }
        if !can_use_phone_location(ws, turn) {
            return Ok(None);
        }
        let policy = {
            let state = ws.read();
            ws.policy().of(ws, &state, turn, &bot, "phone_location", Some("phone"))
        };
        if policy == "denied" || policy == "off" {
            return Ok(None);
        }
        let Some(link) = (self.source)() else { return Ok(None) };
        let active = || !(turn.state().stopped || ws.is_closing() || !turn_live(ws, turn));
        if !active() {
            return Ok(None);
        }
        let gone = CancellationToken::new();
        let options =
            CallOptions { bot_id: Some(bot), chat_id: Some(turn.chat_id.clone()), person: Some(person), cancel: Some(gone.clone()), ..CallOptions::default() };
        let asked = link.call("phone_location", json!({"detail": if detail == "exact" { "exact" } else { "city" }}), options);
        let result = watched(&gone, active, asked).await?;
        Ok(match result {
            Value::String(text) => match serde_json::from_str::<Value>(&text) {
                Ok(parsed) => Some(parsed).filter(|parsed| parsed.is_object() || !parsed.is_null()),
                Err(_) if !js::trim(&text).is_empty() => Some(json!({"label": js::trim(&text)})),
                Err(_) => None,
            },
            other if other.is_object() => Some(other),
            _ => None,
        })
    }
}

/// The phone tools as a source of the registry.
pub struct PhoneSource(pub Arc<PhoneTools>);

impl ToolSource for PhoneSource {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        self.0.tools(ws, turn)
    }
}

/// What a tool of one turn needs to run: the turn, and what is true of it.
struct Turned {
    phones: Arc<PhoneTools>,
    bot: String,
    attended: bool,
    reaction_or_upkeep: bool,
    person: String,
}

impl Turned {
    fn private_chat(&self, ws: &Workspace, turn: &Turn) -> bool {
        let state = ws.read();
        turn.see(&state, |chat| ws.people(&state).is_private_chat_of(chat, &self.person))
    }

    fn can_use_apple(&self, ws: &Workspace, turn: &Turn) -> bool {
        !self.bot.is_empty() && self.attended && !self.reaction_or_upkeep && self.private_chat(ws, turn)
    }
}

impl PhoneTools {
    /// The session tools for one turn.
    pub fn tools(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(scene) = Scene::of(ws, turn) else { return Vec::new() };
        let run = scene.run.clone().unwrap_or(Value::Null);
        // Routines and proactive checks never get on-device phone tools, so scheduled jobs never ask
        // the person to open their phone.
        if !run.at("scheduleId").is_null() || run.truthy("proactive") || run.at("recovery").truthy("proactiveCheck") || turn.with_chat(ws, is_routine_chat) {
            return Vec::new();
        }
        let attended = !(scene.chat.truthy("helper") || run.truthy("panelId") || run.truthy("taskId") || run.truthy("workflowRunId"));
        let (person, _) = {
            let state = ws.read();
            person_of(ws, &state, turn)
        };
        let turned = Arc::new(Turned {
            phones: self.clone(),
            bot: turn.speaking(),
            attended,
            reaction_or_upkeep: run.truthy("reaction") || run.truthy("upkeep"),
            person: person.clone(),
        });
        let around = (self.around)();
        let allow_location = can_use_phone_location(ws, turn);
        let private_apple = |tool: &Value| {
            tool.yes("desktopCalendar") || matches!(tool.text("source"), Some("homekit" | "reminders")) || draft(tool.text("name").unwrap_or_default())
        };
        let bot = Some(turned.bot.as_str()).filter(|bot| !bot.is_empty());
        self.listed(bot, &person)
            .into_iter()
            .filter(|tool| !private_apple(tool) || (turned.can_use_apple(ws, turn) && !is_denied(ws, &*around, turn, tool.text("name").unwrap_or_default())))
            .filter(|tool| {
                let name = tool.text("name").unwrap_or_default();
                (tool.yes("readOnly") || attended) && (name != "phone_location" || allow_location)
            })
            .filter(|tool| tool.text("source") != Some("alarms") || !is_denied(ws, &*around, turn, tool.text("name").unwrap_or_default()))
            .map(|tool| make_tool(&tool, turned.clone(), around.clone()))
            .collect()
    }
}

fn draft(name: &str) -> bool {
    matches!(name, "phone_mail_compose" | "phone_messages_compose")
}

fn is_denied(ws: &Arc<Workspace>, around: &dyn Around, turn: &Arc<Turn>, name: &str) -> bool {
    around.denied(ws, turn, name)
}

/// Describe only fields the phone contract provides. Newer fields must
/// stay optional while a legacy paired phone can still answer this tool.
fn describe(name: &str, tool: Tool) -> Tool {
    match name {
        "phone_calendar_events" => tool
            .about("inputExamples", json!([{"from":"2026-06-01","to":"2026-06-02"}]))
            .about("units", "Local dates or ISO times with offset. Use consecutive local midnights for a day.")
            .about("pagination", "Only coverage.complete and no cursor or more means all calendars and pages were checked.")
            .about("completeness", "A missing calendar is unknown, not empty.")
            .about("errors", "If the calendar is ambiguous, list calendars and match by ID.")
            .about(
                "outputSchema",
                json!({"type":"object","required":["events"],"properties":{
                    "events":{"type":"array","items":{"type":"object","properties":{
                        "id":{"type":"string"},"title":{"type":"string"},"start":{"type":"string"},"end":{"type":"string"},
                        "calendar":{"type":"string"},"allDay":{"type":"boolean"},"location":{"type":"string"}
                        ,"calendarId":{"type":"string"},"occurrenceId":{"type":"string"}
                    }}},"more":{"type":"number"},"cursor":{"type":"string"},"coverage":{"type":"object","properties":{"complete":{"type":"boolean"}}}
                }}),
            ),
        "phone_home_status" | "phone_home_list" => tool
            .about("pagination", "Use nextOffset with the same filters while present.")
            .about("errors", "An unreadable value is unknown. Do not send a command to check it.")
            .about("outputSchema", json!({"type":"object","required":["homes"],"properties":{"homes":{"type":"array"},"nextOffset":{"type":"integer"}}})),
        "phone_home_set" => tool
            .about("errors", "Check the exact accessory's status after a lost answer. Never guess IDs or repeat an uncertain command.")
            .about("outputSchema", json!({"type":"object","required":["status"],"properties":{"status":{"type":"string","enum":["applied"]}}})),
        _ => tool,
    }
}

fn make_tool(tool: &Value, turned: Arc<Turned>, around: Arc<dyn Around>) -> Tool {
    let name = tool.text("name").unwrap_or_default().to_owned();
    let read_only = tool.yes("readOnly");
    let source_name = tool.filled("source").map_or_else(|| name["phone_".len()..].split('_').next().unwrap_or_default().to_owned(), str::to_owned);
    let source_meta = json!({"kind": "phone", "connector": format!("phone_{source_name}"), "operation": name, "readOnly": read_only});
    let skip_permission = read_only || (source_name == "homekit" && ["phone_home_control", "phone_home_set", "phone_home_run_scene"].contains(&name.as_str()));
    let parameters = tool.at("parameters").clone();
    let described = tool.clone();
    let mut made = Tool::new(name.clone(), tool.text("description").unwrap_or_default().to_owned(), parameters, move |used: Use| {
        let (turned, around, tool, source_name) = (turned.clone(), around.clone(), described.clone(), source_name.clone());
        async move { run(&turned, &*around, &tool, &source_name, used).await }
    })
    .family("phone")
    .about("sourceMeta", source_meta);
    if bk_base::experiments::enabled("rich-search") || bk_base::experiments::enabled("tool-hint") {
        made = describe(&name, made);
        if name == "phone_calendar_events" && tool.filled("agendaDevice").is_some() {
            made = made.about("inputExamples", json!([{"day":"tomorrow","view":"agenda"}]));
        }
    }
    made = if read_only { made.reads() } else { made.writes() };
    if !skip_permission {
        made = made.asks();
    }
    made
}

async fn run(turned: &Turned, around: &dyn Around, tool: &Value, source_name: &str, used: Use) -> Result<Answer> {
    let Use { ws, turn, args, cancel, .. } = used;
    let name = tool.text("name").unwrap_or_default();
    let apple = tool.yes("desktopCalendar") || matches!(tool.text("source"), Some("homekit" | "reminders"));
    let scoped = ScopedTool { name: name.to_owned(), family: "phone", read_only: tool.yes("readOnly") };
    let permission = || around.scope(&ws, &turn, &scoped);
    if name == "phone_location" {
        if !can_use_phone_location(&ws, &turn) {
            return Err(Error::new("Phone location reads are only available during interactive private chats."));
        }
        let policy = {
            let state = ws.read();
            ws.policy().of(&ws, &state, &turn, &turned.bot, "phone_location", Some("phone"))
        };
        if policy == "denied" || policy == "off" {
            return Err(Error::new("Phone location is disabled by tool policy."));
        }
    }
    let live = turn.run(&ws.read(), |_| ()).is_some() && turn_live(&ws, &turn);
    let active = || !cancel.is_cancelled() && !turn.cancel.is_cancelled() && !turn.state().stopped && !ws.is_closing() && live && turn_live(&ws, &turn);
    if !active() {
        return Err(Error::new("This turn is no longer active"));
    }
    if let Err(reason) = permission() {
        return Err(Error::new(if reason.is_empty() { format!("Tool \"{name}\" is not allowed in this turn.") } else { reason }));
    }
    let Some(link) = (turned.phones.source)() else { return Err(Error::new("The phone link isn't running.")) };
    let mut input = args.as_object().cloned().unwrap_or_default();
    let private = apple || draft(name);
    if private && !turned.can_use_apple(&ws, &turn) {
        return Err(Error::new("Use this device in a private chat."));
    }
    if source_name == "alarms" || apple {
        // Keep the phone offered for this turn even if another connects during approval.
        let Some(ids) = tool.at("parameters").at("properties").at("deviceId").at("enum").as_array() else {
            return Err(Error::new("Refresh the available phones before using this tool."));
        };
        if !input.contains_key("deviceId") && ids.len() == 1 && !tool.at("parameters").list("required").iter().any(|key| key.as_str() == Some("deviceId")) {
            input.put("deviceId", ids[0].clone());
        }
        if !ids.contains(input.get("deviceId").unwrap_or(&Value::Null)) || !input.contains_key("deviceId") {
            return Err(Error::new("Select a device by deviceId from the available devices."));
        }
    }
    // A phone can take most of a minute to answer: stopping the turn stops the wait.
    let gone = CancellationToken::new();
    let attended = turned.attended && turned.private_chat(&ws, &turn);
    let gate = bk_core::Instruction::active().unwrap_or_else(|| turn.instructions().snapshot());
    let objective = if attended && gate.revision() == 0 && matches!(name, "phone_calendar_events" | "phone_home_list" | "phone_home_set") {
        turn.parts.get::<bk_core::objective::Objective>()
    } else {
        None
    };
    // Validation of one page is independent from the opt-in calendar
    // interface. Existing absolute-date calls retain their details view.
    let single = name == "phone_calendar_events" && tool.filled("coverageDevice").is_some();
    let agenda = if single {
        if ["view", "day", "cursor"].iter().any(|k| input.contains_key(*k)) {
            return Err(Error::new("Use a start and end date on this phone."));
        }
        input.put("view", json!("details"));
        tool.filled("coverageDevice")
    } else {
        (name == "phone_calendar_events").then(|| tool.filled("agendaDevice")).flatten()
    };
    let at = gate.accepted_at().or_else(|| turn.run(&ws.read(), |run| run.time).filter(|t| *t > 0)).unwrap_or_else(bk_base::now_ms);
    let options = CallOptions {
        agenda: agenda.map(|device| {
            let scope = json!([turn.run_id, turn.chat_id, turned.bot, turned.person, gate.revision()]);
            json!({"scope":URL_SAFE_NO_PAD.encode(Sha256::digest(scope.to_string().as_bytes())),"deviceId":device,"at":at})
        }),
        bot_id: Some(turned.bot.clone()).filter(|bot| !bot.is_empty()),
        chat_id: Some(turn.chat_id.clone()),
        attended,
        person: Some(turned.person.clone()),
        cancel: Some(gone.clone()),
    };
    let writing = !scoped.read_only;
    let still = || {
        active()
            && (!private || turned.can_use_apple(&ws, &turn))
            && (!(apple || writing) || permission().is_ok())
            && (!writing || source_name != "alarms" || turned.private_chat(&ws, &turn))
    };
    // Reserving a write is mandatory, including on older phones and when
    // structured Home receipts are disabled. Reads have no such restriction.
    if writing {
        let verified = name == "phone_home_set" && bk_base::experiments::enabled("verified-home");
        use bk_core::operations::{Definition, Kind};
        // Canonicalize the selected device before reserving the effect. A
        // missing default device id and its explicit form are the same write.
        gate.admit(gate.revision()).await?;
        let request = Value::Object(input);
        let check_target = |request: &Value| {
            if verified
                && bk_base::experiments::enabled("target-guard")
                && let Some(task) = &objective
                && matches!(task.requirement, bk_core::objective::Requirement::Power { .. })
                && !task.selected(request)
            {
                return Err(Error::coded(
                    "CHECK_TARGET",
                    "I couldn’t match that setting to one available accessory. Check the room, accessory and requested setting.",
                ));
            }
            Ok(())
        };
        check_target(&request)?;
        let actions = turn.instructions();
        let def = Definition::new(name, tool.at("parameters"), Kind::Once);
        let authority = format!("{}\0{}\0{}", turn.chat_id, turned.bot, turned.person);
        let mut pending = actions.operations.begin(&def, gate.revision(), None, &authority, &request)?;
        pending.reserve(&ws, &turn).await?;
        let target = objective.as_ref().map(|_| request.clone());
        let asked = gate.dispatch(|| {
            // A slow save or pending instruction can outlive the grant.
            // DeviceLink queues the request on its first poll.
            check_target(&request)?;
            if !still() {
                return Err(Error::coded("SKIPPED", "The request changed."));
            }
            pending.attempt();
            Ok(link.call(name, request, options))
        });
        let answer = tokio::select! {
            biased;
            () = gate.withdrawn()=>{gone.cancel();Err(Error::coded("SKIPPED","The request changed."))},
            () = cancel.cancelled()=>{gone.cancel();Err(Error::coded("SKIPPED","Stopped by the user."))},
            () = turn.cancel.cancelled()=>{gone.cancel();Err(Error::coded("SKIPPED","Stopped by the user."))},
            result=watched(&gone,still,asked)=>result?,
        };
        let observed = if !still() || gate.changed() {
            Err(Error::coded("SKIPPED", "This iPhone request is no longer active."))
        } else if !verified {
            answer.map(|value| Answer::Text(text_of(value)))
        } else if answer.as_ref().is_ok_and(|v| v.text("status") == Some("applied")) {
            // The device boundary has checked the request token and dropped
            // all native details. Successful v2 replies include fresh readback.
            Ok(Answer::Json(json!({"status":"applied"})))
        } else {
            Err(Error::coded("CHECK_EFFECT", "I couldn’t confirm the change. Check this accessory’s current setting before trying again."))
        };
        pending.finish(&observed);
        if let (Some(task), Some(target), Ok(Answer::Json(output))) = (&objective, &target, &observed) {
            task.applied(target, output, completion::grant(turned, tool));
        }
        return observed;
    }
    let result = if agenda.is_some() {
        let mut pages = crate::agenda::Agenda::default();
        let mut request = Value::Object(input);
        let original = request.clone();
        let mut first = true;
        let mut retried = false;
        loop {
            if !active() || permission().is_err() {
                return Err(Error::coded("ACCESS_CHANGED", "This calendar request is no longer allowed."));
            }
            gate.admit(gate.revision()).await?;
            let asked = link.call(name, request.clone(), options.clone());
            let answer = watched(&gone, || still() && !gate.changed(), asked).await;
            gate.admit(gate.revision()).await?;
            if !active() || permission().is_err() {
                return Err(Error::coded("ACCESS_CHANGED", "This calendar request is no longer allowed."));
            }
            let page = match answer {
                Ok(page) => page,
                Err(e) if !first && e.code() == Some("CALENDAR_PAGE_UNAVAILABLE") => {
                    if retried {
                        break pages.result(true)?;
                    }
                    // Only the cursor of an already approved snapshot is replayable.
                    // The phone can redeliver a lost page without another OS query.
                    retried = true;
                    tokio::select! {
                        biased;
                        () = cancel.cancelled() => return Err(Error::coded("SKIPPED","Stopped by the user.")),
                        () = gate.withdrawn() => return Err(Error::coded("SKIPPED","The calendar request changed.")),
                        () = tokio::time::sleep(Duration::from_millis(100)) => continue,
                    }
                }
                Err(e) => return Err(e),
            };
            retried = false;
            first = false;
            let Some(cursor) = pages.append(&original, at, page)? else { break pages.result(false)? };
            if single {
                // A continuation outside this request would not carry its
                // original scope. Keep the verified rows and the remaining count.
                let mut partial = pages.result(true)?;
                if let Some(fields) = partial.as_object_mut() {
                    fields.shift_remove("cursor");
                }
                break partial;
            }
            request["cursor"] = cursor.into();
        }
    } else {
        let asked = link.call(name, Value::Object(input), options);
        watched(&gone, still, asked).await?
    };
    if apple && (!active() || !turned.can_use_apple(&ws, &turn)) {
        return Err(Error::new("This iPhone request is no longer active."));
    }
    // A grant can change while the iPhone is answering, including between timer ticks.
    if let Err(reason) = permission() {
        return Err(Error::new(if reason.is_empty() { "This phone tool is no longer allowed here.".to_owned() } else { reason }));
    }
    if source_name == "alarms" && !turned.private_chat(&ws, &turn) {
        return Err(Error::new("Alarm results require a private chat."));
    }
    if let Some(task) = objective
        && !gate.changed()
    {
        if agenda.is_some() && completion::clear_tomorrow(&args, &result) {
            task.empty_agenda(&result, completion::grant(turned, tool));
        } else if name == "phone_home_list" {
            let selected = completion::selected(&task.requirement, tool, &args, &result);
            task.inventory(&result, selected.as_ref(), completion::grant(turned, tool));
        }
    }
    if agenda.is_some() {
        return Ok(Answer::Json(result));
    }
    if name == "phone_calendar_events" && tool.yes("legacyAgenda") {
        return Ok(Answer::Json(crate::agenda::legacy(result)?));
    }
    Ok(Answer::Text(text_of(result)))
}

/// The same list of tools as the catalog of every tool shows it: the Link's own table, whatever a
/// phone allows.
pub fn catalog_tools() -> Vec<Value> {
    crate::device::device_tools()
        .iter()
        .map(|tool| json!({"name": tool.name, "family": "phone", "description": tool.description, "parameters": tool.parameters}))
        .collect()
}
