//! Spaces, panels, the cards of Feed, Ideas and Goals, and goal workspaces (`control-spaces.mjs`).
//!
//! Each call finds a space, a panel, a card, a bot or a project by the name someone typed and hands the work to the
//! app's own call, which checks what it is given. Some rules are here:
//!  - What takes things away for good (a space, a panel, its routine, a note, a card, a rollback) needs the mark
//!    `{ agreed: true }` as the last argument: the caller showed what goes and got a yes.
//!  - A panel's routine runs a bot on a schedule with nobody watching. One that runs more often than every fifteen
//!    minutes needs the mark `{ fastSchedule: true }`, as a routine does.
//!  - `panel.new`, `space.ask`, `panel.ask` and `panel.refresh` start a turn of a bot's model.

use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js, json, json::number, now_ms};
use bk_routines::{cadence, cron};
use bk_state::Docs;
use regex::Regex;

use crate::{
    api::{Api, Req, bad, coded, text, truth, when},
    lookup::{bot, name_of, pick},
    routines::meaning,
};

/// The schedules that run more often than this are warned about (`FAST_SCHEDULE_WARN_MS`).
const FAST_SCHEDULE_WARN_MS: i64 = 15 * 60_000;
/// The ways a new panel can be started (`STARTS` of `spaces.mjs`).
const STARTS: [&str; 6] = ["checklist", "tracker", "chart", "table", "notes", "app"];
const PANEL_CHANGES: [&str; 7] = ["hide", "show", "small", "wide", "tall", "earlier", "later"];
const CARD_ACTIONS: [&str; 11] = ["read", "unread", "clear", "done", "reopen", "yes", "goal", "notToday", "up", "down", "delete"];
const CARD_STATUSES: [&str; 4] = ["open", "done", "cleared", "retired"];
const BOARD_KINDS: [&str; 3] = ["feed", "idea", "goal"];
const GOAL_CATEGORIES: [&str; 7] = ["health", "relationships", "finance", "career", "interests", "productivity", "other"];
const DOWN_REASONS: [&str; 4] = ["Not relevant", "Too frequent", "Already knew", "Wrong timing"];
const NO_SPACE: &str = "This space no longer exists.";
const PROMPT_WHAT: &str = "the refresh instructions (what the bot does at each refresh, up to 4,000 characters)";
const MESSAGE_WHAT: &str = "the message (up to 32,000 characters)";

fn one_of(list: &[&str], value: &Value, what: &str) -> Result<String> {
    match value.as_str().filter(|word| list.contains(word)) {
        Some(word) => Ok(word.to_owned()),
        None => Err(bad(format!("{what} is one of {}.", list.join(", ")))),
    }
}

fn title_of(entry: &Value) -> String {
    if entry.at("title").is_null() { String::new() } else { js::string(entry.at("title")) }
}

fn needs_agreement(what: &str) -> Error {
    coded(
        "NEEDS_AGREEMENT",
        format!(
            "{what} Show that to the person and ask first. `botkins` does that and needs --yes. A call to the socket carries {{ agreed: true }} as its last argument once the person agreed."
        ),
    )
}

/// How often a repeating schedule runs at its fastest, in whole minutes, when that is often enough to warn about.
fn fast_every(schedule: &Value, zone: &Value, now: i64) -> Result<Option<i64>> {
    let Some(line) = schedule.as_str().filter(|line| !line.is_empty()) else { return Ok(None) };
    if cron::slow_enough(line, FAST_SCHEDULE_WARN_MS, None) {
        return Ok(None);
    }
    let mut times = vec![cron::next_time(schedule, zone, now)?];
    while times.len() < 21 {
        times.push(cron::next_time(schedule, zone, times[times.len() - 1])?);
    }
    let closest = times.windows(2).map(|pair| pair[1] - pair[0]).min().unwrap_or(0);
    Ok(Some((js::round(closest as f64 / 60_000.0) as i64).max(1)))
}

fn needs_fast_agreement(minutes: i64) -> Error {
    let every = if minutes == 1 { "minute".to_owned() } else { format!("{minutes} minutes") };
    coded(
        "NEEDS_AGREEMENT",
        format!(
            "This schedule runs as often as every {every}. Each run uses one model turn, and a model turn can cost money. Show it to the person and ask first. `botkins panels` does that and needs --yes. A call to the socket carries {{ fastSchedule: true }} as its last argument once the person agreed."
        ),
    )
}

fn agreed_fast(mark: &Value) -> bool {
    truth(mark.at("fastSchedule"))
}

fn agreed(mark: &Value) -> bool {
    truth(mark.at("agreed"))
}

/// The schedule that a caller names: a cron line, or a kind with a time. A panel's routine repeats.
fn schedule(spec: &Value) -> Result<cadence::Compiled> {
    if !spec.is_object() {
        return Err(bad("Say when it refreshes."));
    }
    let kind = if !spec.at("cadence").is_null() {
        spec.at("cadence").clone()
    } else if spec.has("cron") {
        json!("custom")
    } else {
        Value::Null
    };
    if spec.has("cron") && spec.has("cadence") && spec.at("cadence") != &json!("custom") {
        return Err(bad("A cron line is for the cadence custom."));
    }
    if !truth(&kind) {
        return Err(bad("Say when it refreshes: a cadence (daily, weekdays or weekly) with a time, or a cron line."));
    }
    if kind == json!("once") {
        return Err(bad("A panel's routine repeats. Choose daily, weekdays, weekly or a cron line."));
    }
    let mut wanted = Map::new();
    wanted.insert("kind".into(), kind);
    for (given, key) in [("at", "time"), ("days", "days"), ("cron", "cron")] {
        if spec.has(given) {
            wanted.insert(key.into(), spec.at(given).clone());
        }
    }
    cadence::compile_cadence(&Value::Object(wanted), spec.at("timezone"), now_ms()).map_err(|error| bad(error.message()))
}

/// What the views read, copied once so the workspace is not held while they are made.
struct Look {
    spaces: Vec<Value>,
    panels: Vec<Value>,
    cards: Vec<Value>,
    projects: Vec<Value>,
    bots: Vec<(String, String)>,
    team: Value,
}

impl Look {
    fn new(req: &Req) -> Self {
        let team = (*req.ws.team()).clone();
        let state = req.ws.read();
        Self {
            spaces: state.docs(Docs::Spaces).to_vec(),
            panels: state.docs(Docs::Panels).to_vec(),
            cards: state.key("board").as_array().cloned().unwrap_or_default(),
            projects: state.docs(Docs::Projects).to_vec(),
            bots: state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect(),
            team,
        }
    }

    fn bot_name(&self, id: &Value) -> Value {
        self.bots.iter().find(|(bot, _)| id.as_str() == Some(bot)).map_or(Value::Null, |(_, name)| json!(name))
    }

    fn project_of(&self, id: &Value) -> Value {
        match self.projects.iter().find(|project| truth(id) && project.at("id") == id) {
            Some(found) => json!({"id": found.at("id"), "name": found.at("name")}),
            None => Value::Null,
        }
    }

    fn project(&self, reference: &Value) -> Result<Value> {
        pick(&self.projects, reference, "project", "botkins projects list", &name_of, false, 200).cloned()
    }

    /// The id of the project someone names, or null to take what it names off its project.
    fn project_id(&self, reference: &Value) -> Result<Value> {
        if reference.is_null() { Ok(Value::Null) } else { Ok(self.project(reference)?.at("id").clone()) }
    }

    /// What a person of this computer is called (`spaces.named`).
    fn person_name(&self, id: &Value) -> String {
        let name = |list: &str| self.team.list(list).iter().find(|item| item.at("id") == id).map(|item| item.at("name"));
        match [name("people"), name("members")].into_iter().flatten().find(|value| !value.is_null()).and_then(Value::as_str) {
            Some(name) if !name.is_empty() => name.to_owned(),
            _ if id == &json!("owner") => "Owner".into(),
            _ => "A member".into(),
        }
    }

    /// A space by its id or name. A name is looked for among the owner's own spaces first (every person has a Today, a
    /// Feed, Ideas and Goals); another person's space is found by its id.
    fn space(&self, reference: &Value) -> Result<Value> {
        let own: Vec<Value> = self.spaces.iter().filter(|space| !truth(space.at("createdBy"))).cloned().collect();
        let find = |list: &[Value]| pick(list, reference, "space", "botkins spaces list", &name_of, false, 200).cloned();
        match find(&own) {
            Err(error) if error.code() == Some("NOT_FOUND") => find(&self.spaces),
            found => found,
        }
    }

    fn space_by_id(&self, id: &Value) -> Result<&Value> {
        self.spaces.iter().find(|space| space.at("id") == id).ok_or_else(|| Error::new(NO_SPACE))
    }

    /// The space a panel or a card is in.
    fn space_of(&self, item: &Value) -> Result<Value> {
        let found = self.space_by_id(item.at("spaceId"))?;
        Ok(json!({"id": found.at("id"), "name": found.at("name")}))
    }

    /// A panel by its id or title, in one space when one is given.
    fn panel_in(&self, reference: &Value, space: Option<&Value>) -> Result<Value> {
        match space {
            Some(space) => {
                let inside: Vec<Value> = self.panels.iter().filter(|panel| panel.at("spaceId") == space.at("id")).cloned().collect();
                pick(&inside, reference, "panel", "botkins panels list", &title_of, false, 200).cloned()
            }
            None => pick(&self.panels, reference, "panel", "botkins panels list", &title_of, false, 200).cloned(),
        }
    }

    fn panel(&self, reference: &Value) -> Result<Value> {
        self.panel_in(reference, None)
    }

    fn card(&self, reference: &Value) -> Result<Value> {
        pick(&self.cards, reference, "card", "botkins cards list", &title_of, false, 200).cloned()
    }

    fn views(list: &[&Value]) -> usize {
        list.iter().map(|item| item.list("blocks").iter().filter(|block| block.text("type") == Some("html")).count()).sum()
    }

    fn space_view(&self, space: &Value) -> Value {
        let inside: Vec<&Value> = self.panels.iter().filter(|panel| panel.at("spaceId") == space.at("id")).collect();
        let there: Vec<&Value> = self.cards.iter().filter(|card| card.at("spaceId") == space.at("id")).collect();
        let mut out = Map::new();
        out.insert("id".into(), space.at("id").clone());
        out.insert("name".into(), space.at("name").clone());
        if truth(space.at("builtin")) {
            out.insert("builtin".into(), space.at("builtin").clone());
        }
        let mine = !truth(space.at("createdBy"));
        out.insert("maker".into(), json!(if mine { "owner".to_owned() } else { self.person_name(space.at("createdBy")) }));
        out.insert("mine".into(), json!(mine));
        out.insert("project".into(), self.project_of(space.at("projectId")));
        out.insert("panels".into(), json!(inside.len()));
        out.insert("routines".into(), json!(inside.iter().filter(|panel| truth(panel.at("routine"))).count()));
        out.insert("views".into(), json!(Self::views(&inside)));
        out.insert("cards".into(), json!({"open": there.iter().filter(|card| card.text("status") == Some("open")).count(), "total": there.len()}));
        out.insert("rev".into(), if space.at("rev").is_null() { json!(0) } else { space.at("rev").clone() });
        out.insert("createdAt".into(), when(space.at("createdAt")));
        out.insert("updatedAt".into(), when(space.at("updatedAt")));
        Value::Object(out)
    }

    fn routine_view(&self, routine: &Value, with_prompt: bool) -> Result<Value> {
        if !truth(routine) {
            return Ok(Value::Null);
        }
        let fast = fast_every(routine.at("cron"), routine.at("timezone"), now_ms())?;
        let enabled = routine.at("enabled") != &json!(false);
        let mut out = Map::new();
        for key in ["cron", "timezone"] {
            if routine.has(key) {
                out.insert(key.into(), routine.at(key).clone());
            }
        }
        out.insert("meaning".into(), json!(meaning(&cadence::describe_cadence, &json!({"kind": "custom", "cron": routine.at("cron")}))?));
        out.insert("enabled".into(), json!(enabled));
        out.insert("nextAt".into(), if enabled { when(routine.at("nextAt")) } else { Value::Null });
        if truth(routine.at("setBy")) {
            out.insert("setBy".into(), json!(self.person_name(routine.at("setBy"))));
        }
        if let Some(minutes) = fast {
            out.insert("fastMinutes".into(), json!(minutes));
        }
        if with_prompt && routine.has("prompt") {
            out.insert("prompt".into(), routine.at("prompt").clone());
        }
        Ok(Value::Object(out))
    }

    fn panel_summary(&self, req: &Req, p: &Value) -> Result<Map> {
        let refreshing = p.filled("refreshChatId").is_some_and(|chat| req.ws.active.has(chat));
        let count = |key: &str| json!(p.list(key).len());
        let mut out = Map::new();
        for key in ["id", "key", "title"] {
            if p.has(key) {
                out.insert(key.into(), p.at(key).clone());
            }
        }
        out.insert("bot".into(), self.bot_name(p.at("botId")));
        if p.has("botId") {
            out.insert("botId".into(), p.at("botId").clone());
        }
        out.insert("space".into(), self.space_of(p)?);
        out.insert("size".into(), if p.at("size").is_null() { json!("wide") } else { p.at("size").clone() });
        out.insert("hidden".into(), json!(truth(p.at("hidden"))));
        out.insert("project".into(), self.project_of(p.at("projectId")));
        out.insert("revision".into(), if p.at("revision").is_null() { json!(0) } else { p.at("revision").clone() });
        out.insert("updatedAt".into(), when(p.at("updatedAt")));
        out.insert("refreshing".into(), json!(refreshing));
        out.insert("routine".into(), self.routine_view(p.at("routine"), false)?);
        out.insert("blocks".into(), count("blocks"));
        out.insert("views".into(), json!(Self::views(&[p])));
        out.insert("notes".into(), count("notes"));
        out.insert("hasState".into(), json!(p.has("state")));
        if truth(p.at("createdBy")) {
            out.insert("createdBy".into(), json!(self.person_name(p.at("createdBy"))));
        }
        Ok(out)
    }

    /// A panel whole: what it shows, the saved state of an app panel, and its notes.
    fn panel_view(&self, req: &Req, p: &Value) -> Result<Value> {
        let mut out = self.panel_summary(req, p)?;
        out.insert("routine".into(), self.routine_view(p.at("routine"), true)?);
        out.insert("blocks".into(), Value::Array(p.list("blocks").to_vec()));
        out.insert("state".into(), p.at("state").clone());
        out.insert("stateRev".into(), if p.at("stateRev").is_null() { json!(0) } else { p.at("stateRev").clone() });
        let notes = p.list("notes").iter().enumerate().map(|(index, note)| {
            let mut shown = Map::new();
            shown.insert("id".into(), note.at("id").clone());
            shown.insert("position".into(), json!(index + 1));
            if note.has("name") {
                shown.insert("by".into(), note.at("name").clone());
            }
            if note.has("text") {
                shown.insert("text".into(), note.at("text").clone());
            }
            shown.insert("at".into(), when(note.at("at")));
            Value::Object(shown)
        });
        out.insert("notes".into(), notes.collect());
        let last = p.at("last");
        out.insert(
            "last".into(),
            if truth(last) {
                let mut shown = Map::new();
                if last.has("name") {
                    shown.insert("by".into(), last.at("name").clone());
                }
                if truth(last.at("label")) {
                    shown.insert("label".into(), last.at("label").clone());
                }
                shown.insert("at".into(), when(last.at("at")));
                Value::Object(shown)
            } else {
                Value::Null
            },
        );
        out.insert("asks".into(), if p.at("asks").is_null() { json!([]) } else { p.at("asks").clone() });
        for key in ["chatId", "refreshChatId"] {
            if truth(p.at(key)) {
                out.insert(key.into(), p.at(key).clone());
            }
        }
        Ok(Value::Object(out))
    }

    fn card_view(&self, c: &Value) -> Result<Value> {
        let mut out = Map::new();
        for key in ["id", "kind", "title"] {
            if c.has(key) {
                out.insert(key.into(), c.at(key).clone());
            }
        }
        out.insert("body".into(), if c.at("body").is_null() { json!("") } else { c.at("body").clone() });
        out.insert("links".into(), if c.at("links").is_null() { json!([]) } else { c.at("links").clone() });
        if truth(c.at("category")) {
            out.insert("category".into(), c.at("category").clone());
        }
        if c.has("status") {
            out.insert("status".into(), c.at("status").clone());
        }
        out.insert("read".into(), json!(truth(c.at("read"))));
        for key in ["answer", "rating", "reason"] {
            if truth(c.at(key)) {
                out.insert(key.into(), c.at(key).clone());
            }
        }
        if c.at("snoozedUntil").as_f64().is_some_and(|until| until > now_ms() as f64) {
            out.insert("notToday".into(), json!(true));
        }
        for key in ["deadlineAt", "expiresAt", "retiredAt"] {
            if c.at(key).is_number() {
                out.insert(key.into(), when(c.at(key)));
            }
        }
        for key in ["retiredReason", "provenance", "parentGoalId"] {
            if truth(c.at(key)) {
                out.insert(key.into(), c.at(key).clone());
            }
        }
        if !c.list("linkedRoutineIds").is_empty() {
            out.insert("linkedRoutineIds".into(), c.at("linkedRoutineIds").clone());
        }
        if c.at("progressCount").is_number() {
            out.insert("progressCount".into(), c.at("progressCount").clone());
        }
        if c.at("lastProgressAt").is_number() {
            out.insert("lastProgressAt".into(), when(c.at("lastProgressAt")));
        }
        if c.at("subgoalCount").is_number() {
            out.insert("subgoalCount".into(), c.at("subgoalCount").clone());
        }
        if truth(c.at("latestBrief")) {
            out.insert("latestBrief".into(), c.at("latestBrief").clone());
        }
        out.insert("bot".into(), self.bot_name(c.at("botId")));
        if c.has("botId") {
            out.insert("botId".into(), c.at("botId").clone());
        }
        if truth(c.at("source")) {
            out.insert("source".into(), c.at("source").clone());
        }
        out.insert("space".into(), self.space_of(c)?);
        out.insert("createdAt".into(), when(c.at("createdAt")));
        out.insert("updatedAt".into(), when(c.at("updatedAt")));
        Ok(Value::Object(out))
    }

    /// What a routine will be, before it is saved. `panel` is the panel that gets it, or none for a panel that is not
    /// made yet (then `spec.bot` is its bot).
    fn review(&self, req: &Req, panel: Option<&Value>, spec: &Value) -> Result<Value> {
        let when_it_runs = schedule(spec)?;
        let prompt = text(spec.at("prompt"), 4000, PROMPT_WHAT)?;
        let now = now_ms();
        let (name, id) = match panel {
            Some(panel) => (self.bot_name(panel.at("botId")), panel.at("botId").clone()),
            None => {
                let owner = bot(&req.ws, spec.at("bot"))?;
                (owner.at("name").clone(), owner.at("id").clone())
            }
        };
        let line = when_it_runs.cron.clone().map_or(Value::Null, Value::from);
        let zone = json!(when_it_runs.timezone);
        let fast = fast_every(&line, &zone, now)?;
        let mut out = Map::new();
        if let Some(panel) = panel {
            out.insert("panel".into(), titled(panel));
            out.insert("replaces".into(), self.routine_view(panel.at("routine"), false)?);
        }
        out.insert("bot".into(), name);
        out.insert("botId".into(), id);
        if !line.is_null() {
            out.insert("cron".into(), line.clone());
        }
        out.insert("timezone".into(), zone.clone());
        out.insert("meaning".into(), json!(meaning(&cadence::describe_cadence, &when_it_runs.cadence)?));
        let first = cron::next_time(&line, &zone, now)?;
        let second = cron::next_time(&line, &zone, first)?;
        out.insert("next".into(), json!([when(&number(first as f64)), when(&number(second as f64))]));
        out.insert("prompt".into(), json!(prompt));
        if let Some(minutes) = fast {
            out.insert("fastMinutes".into(), json!(minutes));
        }
        Ok(Value::Object(out))
    }

    /// A note of a panel by its id, its place in the list (1 is the first), or the start of its id.
    fn note(panel: &Value, reference: &Value) -> Result<Value> {
        static PLACE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[1-9][0-9]{0,2}$").expect("a fixed pattern"));
        let notes = panel.list("notes");
        let place = match reference {
            Value::Number(_) => Some(js::string(reference)),
            Value::String(words) => Some(js::trim(words).to_owned()).filter(|words| PLACE.is_match(words)),
            _ => None,
        };
        if let Some(place) = place
            && let Ok(at) = place.parse::<usize>()
            && let Some(found) = at.checked_sub(1).and_then(|at| notes.get(at))
            && !notes.iter().any(|item| item.text("id") == Some(&place))
        {
            return Ok(found.clone());
        }
        let label = |item: &Value| item.text("id").unwrap_or_default().to_owned();
        pick(notes, reference, "note", "botkins panels show", &label, false, 200).cloned()
    }
}

fn titled(panel: &Value) -> Value {
    json!({"id": panel.at("id"), "title": panel.at("title")})
}

fn small(entry: &Value) -> Value {
    json!({"id": entry.at("id"), "name": entry.at("name")})
}

/// The panel's routine, or a refusal when it has none.
fn routine_of(panel: &Value) -> Result<&Value> {
    let routine = panel.at("routine");
    if truth(routine) {
        return Ok(routine);
    }
    Err(coded("NO_ROUTINE", format!("The panel {} has no routine. Give it one with `botkins panels routine set`.", js::string(panel.at("title")))))
}

/// The panel as it is now: whole, or as its summary.
fn shown(req: &Req, id: &Value, whole: bool) -> Result<Value> {
    let look = Look::new(req);
    let panel = look.panel(id)?;
    if whole { look.panel_view(req, &panel) } else { look.panel_summary(req, &panel).map(Value::Object) }
}

fn space_shown(req: &Req, id: &Value) -> Result<Value> {
    let look = Look::new(req);
    let found = look.space(id)?;
    Ok(look.space_view(&found))
}

/// The panel a call names.
fn panel_named(req: &Req) -> Result<(Look, Value)> {
    let look = Look::new(req);
    let panel = look.panel(req.arg(0))?;
    Ok((look, panel))
}

/// The card a call names.
fn card_named(req: &Req) -> Result<(Look, Value)> {
    let look = Look::new(req);
    let card = look.card(req.arg(0))?;
    Ok((look, card))
}

/// A space's name as a caller gave it, 40 characters at most.
fn space_name(value: &Value) -> Result<&Value> {
    match value.as_str().map(js::trim) {
        Some(name) if !name.is_empty() && js::len(name) <= 40 => Ok(value),
        _ => Err(bad("Give the space a name (40 characters at most).")),
    }
}

/// `{ panel, ...answer }`.
fn with_panel(panel: &Value, answer: &Value) -> Value {
    let mut out = Map::new();
    out.insert("panel".into(), titled(panel));
    if let Some(more) = answer.as_object() {
        out.extend(more.clone());
    }
    Value::Object(out)
}

/// When a card's time was last set, as text, on an answer that carries `updatedAt` in milliseconds.
fn with_time(mut answer: Value) -> Value {
    let at = when(answer.at("updatedAt"));
    if let Some(map) = answer.as_object_mut() {
        map.insert("updatedAt".into(), at);
    }
    answer
}

pub fn add(api: &mut Api) {
    spaces(api);
    panels(api);
    panel_routines(api);
    panel_contents(api);
    cards(api);
    goals(api);
}

fn spaces(api: &mut Api) {
    // Every space on this computer: the owner's own first.
    api.now("space.list", |req| {
        let look = Look::new(req);
        let mut views = look.spaces.iter().map(|space| look.space_view(space)).collect::<Vec<_>>();
        views.sort_by_key(|view| !truth(view.at("mine")));
        Ok(Value::Array(views))
    });
    // One space with its panels (a summary of each) and its cards.
    api.add("space.get", |req| async move {
        let found = Look::new(&req).space(req.arg(0))?;
        let answer = req.handler("spaces.read", vec![found.at("id").clone()]).await?;
        let look = Look::new(&req);
        let mut out = look.space_view(&found).as_object().cloned().unwrap_or_default();
        let mut panels = Vec::new();
        for panel in answer.list("panels") {
            panels.push(Value::Object(look.panel_summary(&req, panel)?));
        }
        let cards = answer.list("cards").iter().map(|card| look.card_view(card)).collect::<Result<Vec<_>>>()?;
        out.insert("panelList".into(), Value::Array(panels));
        out.insert("cardList".into(), Value::Array(cards));
        Ok(Value::Object(out))
    });
    api.add("space.add", |req| async move {
        let name = space_name(req.arg(0))?;
        let id = req.handler("spaces.create", vec![json!({"name": name})]).await?;
        space_shown(&req, &id)
    });
    api.add("space.rename", |req| async move {
        let found = Look::new(&req).space(req.arg(0))?;
        let name = space_name(req.arg(1))?.clone();
        req.handler("spaces.rename", vec![found.at("id").clone(), name]).await?;
        space_shown(&req, found.at("id"))
    });
    // Deletes the space with its panels, their routines and views, and its cards.
    api.add("space.remove", |req| async move {
        let look = Look::new(&req);
        let found = look.space(req.arg(0))?;
        let view = look.space_view(&found);
        let counted = |key: &str| js::string(view.at(key));
        if !agreed(req.arg(1)) {
            return Err(needs_agreement(&format!(
                "This removes the space {} with its {} panels, their {} routines, their {} views and its {} cards.",
                js::string(found.at("name")),
                counted("panels"),
                counted("routines"),
                counted("views"),
                js::string(view.at("cards").at("total")),
            )));
        }
        req.handler("spaces.remove", vec![found.at("id").clone()]).await?;
        Ok(json!({
            "removed": found.at("id"),
            "name": found.at("name"),
            "panels": view.at("panels"),
            "routines": view.at("routines"),
            "views": view.at("views"),
            "cards": view.at("cards").at("total"),
        }))
    });
    // Attaches the space to a project, or (a null project) takes it off.
    api.add("space.project", |req| async move {
        let look = Look::new(&req);
        let found = look.space(req.arg(0))?;
        let project = look.project_id(req.arg(1))?;
        req.handler("spaces.setProject", vec![found.at("id").clone(), project]).await?;
        space_shown(&req, found.at("id"))
    });
    // Starts a chat with a bot about the space: a turn of the bot's model. `{ bot, text, panel? }`.
    api.add("space.ask", |req| async move {
        let look = Look::new(&req);
        let found = look.space(req.arg(0))?;
        let options = req.options(1);
        if !options.is_object() {
            return Err(bad("Give the bot and the message."));
        }
        let owner = bot(&req.ws, options.at("bot"))?;
        let about = if options.has("panel") { Some(look.panel_in(options.at("panel"), Some(&found))?) } else { None };
        let mut ask = Map::new();
        ask.insert("spaceId".into(), found.at("id").clone());
        ask.insert("botId".into(), owner.at("id").clone());
        ask.insert("text".into(), json!(text(options.at("text"), 32_000, MESSAGE_WHAT)?));
        if let Some(panel) = &about {
            ask.insert("panelId".into(), panel.at("id").clone());
        }
        let asked = req.handler("spaces.ask", vec![Value::Object(ask)]).await?;
        let mut out = json!({"chatId": asked.at("chatId"), "space": small(&found), "bot": small(&owner)});
        if let Some(panel) = &about {
            out["panel"] = titled(panel);
        }
        Ok(out)
    });
}

fn panels(api: &mut Api) {
    api.now("panel.list", |req| {
        let look = Look::new(req);
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give the options as an object."));
        }
        let space = if options.has("space") { Some(look.space(options.at("space"))?) } else { None };
        let only = if options.has("bot") { Some(bot(&req.ws, options.at("bot"))?.at("id").clone()) } else { None };
        let mut out = Vec::new();
        for panel in &look.panels {
            if space.as_ref().is_none_or(|space| panel.at("spaceId") == space.at("id")) && only.as_ref().is_none_or(|bot| panel.at("botId") == bot) {
                out.push(Value::Object(look.panel_summary(req, panel)?));
            }
        }
        Ok(Value::Array(out))
    });
    api.now("panel.get", |req| {
        let look = Look::new(req);
        let options = req.options(1);
        let space = if options.has("space") { Some(look.space(options.at("space"))?) } else { None };
        let panel = look.panel_in(req.arg(0), space.as_ref())?;
        look.panel_view(req, &panel)
    });
    // Hide, show, size or order. A panel's removal is `panel.remove`.
    api.add("panel.change", |req| async move {
        let (_, found) = panel_named(&req)?;
        let action = one_of(&PANEL_CHANGES, req.arg(1), "A change")?;
        req.handler("changePanel", vec![found.at("id").clone(), json!(action)]).await?;
        let mut out = shown(&req, found.at("id"), false)?;
        out["action"] = json!(action);
        Ok(out)
    });
    // Takes the panel away with its routine, its views and its saved state.
    api.add("panel.remove", |req| async move {
        let (look, found) = panel_named(&req)?;
        let view = Value::Object(look.panel_summary(&req, &found)?);
        if !agreed(req.arg(1)) {
            let mut what = format!("This removes the panel {}", js::string(found.at("title")));
            if truth(view.at("routine")) {
                what.push_str(", its routine");
            }
            if truth(view.at("views")) {
                what.push_str(&format!(", its {} views", js::string(view.at("views"))));
            }
            if truth(view.at("notes")) {
                what.push_str(&format!(" and its {} notes", js::string(view.at("notes"))));
            }
            what.push('.');
            return Err(needs_agreement(&what));
        }
        req.handler("changePanel", vec![found.at("id").clone(), json!("delete")]).await?;
        Ok(json!({
            "removed": found.at("id"),
            "title": found.at("title"),
            "space": view.at("space"),
            "routine": truth(view.at("routine")),
            "views": view.at("views"),
            "notes": view.at("notes"),
        }))
    });
    // Puts the panel in a space, at its end or before one of its panels.
    api.add("panel.move", |req| async move {
        let (look, found) = panel_named(&req)?;
        let to = look.space(req.arg(1))?;
        let options = req.options(2);
        let before = if options.has("before") { Some(look.panel_in(options.at("before"), Some(&to))?) } else { None };
        let mut wanted = json!({"spaceId": to.at("id"), "before": before.map_or(Value::Null, |panel| panel.at("id").clone())});
        if options.at("standalone") == &json!(true) {
            wanted["standalone"] = json!(true);
        }
        req.handler("spaces.movePanel", vec![found.at("id").clone(), wanted]).await?;
        shown(&req, found.at("id"), false)
    });
    api.add("panel.project", |req| async move {
        let (look, found) = panel_named(&req)?;
        let project = look.project_id(req.arg(1))?;
        req.handler("spaces.setPanelProject", vec![found.at("id").clone(), project]).await?;
        shown(&req, found.at("id"), false)
    });
    // Has the panel's bot refresh it now: a turn of the bot's model. It does not wait for the turn.
    api.add("panel.refresh", |req| async move {
        let (_, found) = panel_named(&req)?;
        if found.filled("refreshChatId").is_some_and(|chat| req.ws.active.has(chat)) {
            return Err(coded("BUSY", format!("The panel {} is refreshing already.", js::string(found.at("title")))));
        }
        req.handler("refreshPanel", vec![found.at("id").clone()]).await?;
        let mut out = shown(&req, found.at("id"), false)?;
        out["started"] = json!(true);
        out["chatId"] = Look::new(&req).panel(found.at("id"))?.at("refreshChatId").clone();
        Ok(out)
    });
    // Starts a chat with a bot that makes a new panel from the person's sentence: a turn of the bot's model.
    api.add("panel.new", |req| async move {
        let data = req.arg(0);
        if !data.is_object() {
            return Err(bad("Give the space, the bot and a sentence."));
        }
        let look = Look::new(&req);
        let into = look.space(data.at("space"))?;
        let owner = bot(&req.ws, data.at("bot"))?;
        let sentence = text(data.at("text"), 4000, "a sentence that says what the panel is for (up to 4,000 characters)")?;
        let start = if data.has("start") { Some(one_of(&STARTS, data.at("start"), "A start")?) } else { None };
        let chosen = if data.has("project") { Some(look.project(data.at("project"))?) } else { None };
        let mut review = None;
        if data.has("refresh") {
            let mut spec = data.at("refresh").as_object().cloned().unwrap_or_default();
            spec.insert("bot".into(), owner.at("id").clone());
            spec.insert("prompt".into(), json!(sentence));
            let checked = look.review(&req, None, &Value::Object(spec))?;
            if let Some(minutes) = checked.at("fastMinutes").as_i64()
                && !agreed_fast(req.arg(1))
            {
                return Err(needs_fast_agreement(minutes));
            }
            review = Some(checked);
        }
        let mut wanted = Map::new();
        wanted.insert("spaceId".into(), into.at("id").clone());
        wanted.insert("botId".into(), owner.at("id").clone());
        wanted.insert("prompt".into(), json!(sentence));
        let standalone = data.at("standalone") == &json!(true);
        if standalone {
            wanted.insert("standalone".into(), json!(true));
        }
        if let Some(start) = &start {
            wanted.insert("start".into(), json!(start));
        }
        if let Some(review) = &review {
            let mut refresh = Map::new();
            for key in ["cron", "timezone"] {
                if review.has(key) {
                    refresh.insert(key.into(), review.at(key).clone());
                }
            }
            wanted.insert("refresh".into(), Value::Object(refresh));
        }
        if let Some(project) = &chosen {
            wanted.insert("projectId".into(), project.at("id").clone());
        }
        let made = req.handler("spaces.newPanel", vec![Value::Object(wanted)]).await?;
        let destination = if standalone {
            let id = made.at("chatId").as_str().unwrap_or_default();
            let space = req.ws.read().chat(id).map(|chat| chat.field("spaceId"));
            Look::new(&req).space(&space.unwrap_or(Value::Null))?
        } else {
            into
        };
        let mut out = Map::new();
        out.insert("chatId".into(), made.at("chatId").clone());
        out.insert("space".into(), small(&destination));
        out.insert("bot".into(), small(&owner));
        if let Some(start) = start {
            out.insert("start".into(), json!(start));
        }
        if let Some(project) = &chosen {
            out.insert("project".into(), small(project));
        }
        if let Some(review) = review {
            out.insert("routine".into(), review);
        }
        Ok(Value::Object(out))
    });
    // Starts a chat with a bot about one panel: a turn of the bot's model. `{ bot, text }`.
    api.add("panel.ask", |req| async move {
        let (look, found) = panel_named(&req)?;
        let options = req.options(1);
        if !options.is_object() {
            return Err(bad("Give the bot and the message."));
        }
        let owner = bot(&req.ws, options.at("bot"))?;
        let words = text(options.at("text"), 32_000, MESSAGE_WHAT)?;
        let ask = json!({"spaceId": found.at("spaceId"), "botId": owner.at("id"), "text": words, "panelId": found.at("id")});
        let asked = req.handler("spaces.ask", vec![ask]).await?;
        Ok(json!({"chatId": asked.at("chatId"), "panel": titled(&found), "space": look.space_of(&found)?, "bot": small(&owner)}))
    });
}

fn panel_routines(api: &mut Api) {
    // What a routine will be, before it is saved. Nothing is changed.
    api.now("panel.routine.review", |req| {
        let look = Look::new(req);
        let panel = if req.arg(0).is_null() { None } else { Some(look.panel(req.arg(0))?) };
        look.review(req, panel.as_ref(), req.arg(1))
    });
    // Sets the panel's routine, a new one or in place of the old one.
    api.add("panel.routine.set", |req| async move {
        let (look, found) = panel_named(&req)?;
        let review = look.review(&req, Some(&found), req.arg(1))?;
        if let Some(minutes) = review.at("fastMinutes").as_i64()
            && !agreed_fast(req.arg(2))
        {
            return Err(needs_fast_agreement(minutes));
        }
        let mut wanted = Map::new();
        wanted.insert("action".into(), json!("set"));
        for key in ["cron", "timezone", "prompt"] {
            if review.has(key) {
                wanted.insert(key.into(), review.at(key).clone());
            }
        }
        req.handler("routine", vec![found.at("id").clone(), Value::Object(wanted)]).await?;
        shown(&req, found.at("id"), true)
    });
    api.add("panel.routine.pause", |req| async move {
        let (_, found) = panel_named(&req)?;
        routine_of(&found)?;
        req.handler("routine", vec![found.at("id").clone(), json!({"action": "pause"})]).await?;
        shown(&req, found.at("id"), true)
    });
    api.add("panel.routine.resume", |req| async move {
        let (_, found) = panel_named(&req)?;
        let routine = routine_of(&found)?;
        if let Some(minutes) = fast_every(routine.at("cron"), routine.at("timezone"), now_ms())?
            && !agreed_fast(req.arg(1))
        {
            return Err(needs_fast_agreement(minutes));
        }
        req.handler("routine", vec![found.at("id").clone(), json!({"action": "resume"})]).await?;
        shown(&req, found.at("id"), true)
    });
    api.add("panel.routine.remove", |req| async move {
        let (_, found) = panel_named(&req)?;
        routine_of(&found)?;
        if !agreed(req.arg(1)) {
            return Err(needs_agreement(&format!("This removes the routine of the panel {}, with its prompt.", js::string(found.at("title")))));
        }
        req.handler("routine", vec![found.at("id").clone(), json!({"action": "remove"})]).await?;
        shown(&req, found.at("id"), true)
    });
}

/// What people do in a panel: a value of an app panel's saved state, notes, its database and its versions.
fn panel_contents(api: &mut Api) {
    api.add("panel.state", |req| async move {
        let (_, found) = panel_named(&req)?;
        if !req.arg(1).is_object() {
            return Err(bad("Give the keys to set as an object (a null value takes a key away)."));
        }
        let done = req.handler("spaces.patchState", vec![found.at("id").clone(), req.arg(1).clone(), req.arg(2).clone()]).await?;
        let after = Look::new(&req).panel(found.at("id"))?;
        let keys: Vec<&String> = after.at("state").as_object().map(|state| state.keys().collect()).unwrap_or_default();
        Ok(json!({"panel": titled(&found), "rev": done.at("rev"), "keys": keys}))
    });
    api.add("panel.note", |req| async move {
        let (_, found) = panel_named(&req)?;
        let words = text(req.arg(1), 2000, "the note (up to 2,000 characters)")?;
        let id = req.handler("spaces.note", vec![found.at("id").clone(), json!(words)]).await?;
        let after = Look::new(&req).panel(found.at("id"))?;
        let written = after.list("notes").iter().find(|item| item.at("id") == &id).cloned().unwrap_or(Value::Null);
        let mut note = Map::new();
        note.insert("id".into(), id);
        if written.has("name") {
            note.insert("by".into(), written.at("name").clone());
        }
        if written.has("text") {
            note.insert("text".into(), written.at("text").clone());
        }
        note.insert("at".into(), when(written.at("at")));
        Ok(json!({"panel": titled(&found), "note": note}))
    });
    api.add("panel.noteRemove", |req| async move {
        let (_, found) = panel_named(&req)?;
        let target = Look::note(&found, req.arg(1))?;
        if !agreed(req.arg(2)) {
            return Err(needs_agreement(&format!("This removes a note from the panel {}, and it cannot be got back.", js::string(found.at("title")))));
        }
        req.handler("spaces.removeNote", vec![found.at("id").clone(), target.at("id").clone()]).await?;
        Ok(json!({"panel": titled(&found), "removed": target.at("id")}))
    });
    api.add("panel.dbQuery", |req| async move {
        let (_, found) = panel_named(&req)?;
        if req.arg(1).as_str().is_none_or(|sql| js::trim(sql).is_empty()) {
            return Err(bad("Give a SQL SELECT statement."));
        }
        req.handler("spaces.dbQuery", vec![found.at("id").clone(), req.arg(1).clone(), req.arg(2).clone()]).await
    });
    api.add("panel.dbExec", |req| async move {
        let (_, found) = panel_named(&req)?;
        if req.arg(1).as_str().is_none_or(|sql| js::trim(sql).is_empty()) {
            return Err(bad("Give a SQL statement."));
        }
        let done = req.handler("spaces.dbExec", vec![found.at("id").clone(), req.arg(1).clone(), req.arg(2).clone()]).await?;
        Ok(with_panel(&found, &done))
    });
    api.add("panel.versions", |req| async move {
        let (_, found) = panel_named(&req)?;
        let info = req.handler("spaces.versions", vec![found.at("id").clone()]).await?;
        Ok(with_panel(&found, &info))
    });
    api.add("panel.rollback", |req| async move {
        static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new("^v[1-9][0-9]*$").expect("a fixed pattern"));
        let (_, found) = panel_named(&req)?;
        let Some(version) = req.arg(1).as_str().filter(|version| VERSION.is_match(version)) else {
            return Err(bad("Give a version id such as v1."));
        };
        if !agreed(req.arg(2)) {
            return Err(needs_agreement(&format!(
                "This rolls back the panel {} to {version}, restoring its HTML and paired database snapshot.",
                js::string(found.at("title"))
            )));
        }
        let done = req.handler("spaces.rollback", vec![found.at("id").clone(), json!(version)]).await?;
        Ok(with_panel(&found, &done))
    });
    api.add("panel.snapshot", |req| async move {
        let (_, found) = panel_named(&req)?;
        let snapshot = req.handler("spaces.exportSnapshot", vec![found.at("id").clone()]).await?;
        Ok(with_panel(&found, &snapshot))
    });
}

fn cards(api: &mut Api) {
    api.now("card.list", |req| {
        let look = Look::new(req);
        let options = req.options(0);
        if !options.is_object() {
            return Err(bad("Give the options as an object."));
        }
        let space = if options.has("space") { Some(look.space(options.at("space"))?) } else { None };
        let only = if options.has("bot") { Some(bot(&req.ws, options.at("bot"))?.at("id").clone()) } else { None };
        let kind = if options.has("kind") { Some(one_of(&BOARD_KINDS, options.at("kind"), "A kind")?) } else { None };
        let status = if options.has("status") { Some(one_of(&CARD_STATUSES, options.at("status"), "A status")?) } else { None };
        let kept = |card: &&Value| {
            space.as_ref().is_none_or(|space| card.at("spaceId") == space.at("id"))
                && only.as_ref().is_none_or(|bot| card.at("botId") == bot)
                && kind.as_deref().is_none_or(|kind| card.text("kind") == Some(kind))
                && status.as_deref().is_none_or(|status| card.text("status") == Some(status))
        };
        look.cards.iter().filter(kept).map(|card| look.card_view(card)).collect::<Result<Vec<_>>>().map(Value::Array)
    });
    api.now("card.get", |req| {
        let (look, card) = card_named(req)?;
        look.card_view(&card)
    });
    // What a person does with a card, as the owner (the app's `boardAct`).
    api.add("card.act", |req| async move {
        let (look, found) = card_named(&req)?;
        let action = one_of(&CARD_ACTIONS, req.arg(1), "An action")?;
        let value = req.arg(2);
        if action == "goal" && !value.is_null() {
            one_of(&GOAL_CATEGORIES, value, "A goal's category")?;
        }
        if action == "down" && !value.is_null() {
            one_of(&DOWN_REASONS, value, "A reason")?;
        }
        if action == "delete" && !agreed(req.arg(3)) {
            return Err(needs_agreement(&format!("This deletes the card {}.", js::string(found.at("title")))));
        }
        let before = look.card_view(&found)?;
        let created = req.handler("boardAct", vec![found.at("id").clone(), json!(action), value.clone()]).await?;
        let look = Look::new(&req);
        let by_id = |id: &Value| look.cards.iter().find(|card| card.at("id") == id);
        let after = match by_id(found.at("id")) {
            Some(card) => look.card_view(card)?,
            None => before,
        };
        let mut out = json!({"card": after, "action": action});
        if action == "delete" {
            out["deleted"] = json!(true);
        }
        if let Some(goal) = by_id(&created).filter(|_| truth(&created)) {
            out["created"] = look.card_view(goal)?;
        }
        Ok(out)
    });
    api.add("card.brief", |req| async move {
        let brief = req.handler("feedBrief", vec![]).await?;
        Ok(json!({"text": brief.at("text"), "updatedAt": when(brief.at("updatedAt"))}))
    });
    api.add("card.setBrief", |req| async move {
        if !req.arg(0).is_string() {
            return Err(bad("Give the Feed Brief text (pass an empty string to clear it)."));
        }
        let saved = req.handler("setFeedBrief", vec![req.arg(0).clone()]).await?;
        Ok(with_time(saved))
    });
}

fn goals(api: &mut Api) {
    api.add("goal.create", |req| async move {
        let spec = req.options(0);
        if !spec.is_object() {
            return Err(bad("Give goal options as an object."));
        }
        let look = Look::new(&req);
        let mut data = Map::new();
        data.insert("title".into(), json!(text(spec.at("title"), 120, "the goal title (up to 120 characters)")?));
        if spec.has("body") {
            data.insert("body".into(), json!(js::string(spec.at("body"))));
        }
        if spec.has("category") {
            data.insert("category".into(), json!(one_of(&GOAL_CATEGORIES, spec.at("category"), "A goal's category")?));
        }
        if spec.has("parent") {
            data.insert("parentGoalId".into(), look.card(spec.at("parent"))?.at("id").clone());
        }
        if spec.has("space") {
            data.insert("spaceId".into(), look.space(spec.at("space"))?.at("id").clone());
        }
        if spec.has("bot") {
            data.insert("botId".into(), bot(&req.ws, spec.at("bot"))?.at("id").clone());
        }
        if spec.at("linkedRoutineIds").is_array() {
            data.insert("linkedRoutineIds".into(), spec.at("linkedRoutineIds").clone());
        }
        let made = req.handler("goalCreate", vec![Value::Object(data)]).await?;
        Look::new(&req).card_view(&made)
    });
    api.add("goal.read", |req| async move {
        let (_, found) = card_named(&req)?;
        let options = if req.arg(1).is_object() { req.arg(1).clone() } else { json!({}) };
        let read = req.handler("goalRead", vec![found.at("id").clone(), options]).await?;
        let look = Look::new(&req);
        let mut out = read.as_object().cloned().unwrap_or_default();
        out.insert("goal".into(), look.card_view(read.at("goal"))?);
        let subgoals = read.list("subgoals").iter().map(|card| look.card_view(card)).collect::<Result<Vec<_>>>()?;
        out.insert("subgoals".into(), Value::Array(subgoals));
        Ok(Value::Object(out))
    });
    api.add("goal.progress", |req| async move {
        let (_, found) = card_named(&req)?;
        let entry = req.options(1);
        if !entry.is_object() {
            return Err(bad("Give a progress entry object."));
        }
        let mut note = Map::new();
        note.insert("text".into(), json!(text(entry.at("text"), 2000, "the progress note (up to 2,000 characters)")?));
        if entry.at("tags").is_array() {
            note.insert("tags".into(), entry.at("tags").clone());
        }
        if entry.has("sensitivity") {
            note.insert("sensitivity".into(), entry.at("sensitivity").clone());
        }
        note.insert("by".into(), json!("owner"));
        req.handler("goalProgressAdd", vec![found.at("id").clone(), Value::Object(note)]).await
    });
    api.add("goal.doc", |req| async move {
        let (_, found) = card_named(&req)?;
        if !req.arg(1).is_string() {
            return Err(bad("Give GOAL.md text."));
        }
        req.handler("goalDocSave", vec![found.at("id").clone(), req.arg(1).clone()]).await
    });
    api.add("goal.note", |req| async move {
        let (_, found) = card_named(&req)?;
        let Some(path) = req.arg(1).as_str().map(js::trim).filter(|path| !path.is_empty()) else {
            return Err(bad("Give a note file name under notes/."));
        };
        if !req.arg(2).is_string() {
            return Err(bad("Give note text."));
        }
        req.handler("goalNoteSave", vec![found.at("id").clone(), json!(path), req.arg(2).clone()]).await
    });
    api.add("goal.letterRead", |req| async move {
        static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("a fixed pattern"));
        let (_, found) = card_named(&req)?;
        let Some(date) = req.arg(1).as_str().filter(|date| DATE.is_match(date)) else {
            return Err(bad("Give the letter date as YYYY-MM-DD."));
        };
        let read = !req.has(2) || truth(req.arg(2));
        req.handler("goalLetterRead", vec![found.at("id").clone(), json!(date), json!(read)]).await
    });
    api.add("goal.leads", |req| async move {
        let owner = bot(&req.ws, req.arg(0))?;
        let leads = req.handler("goalLeads", vec![owner.at("id").clone(), json!(truth(req.arg(1)))]).await?;
        Ok(json!({"bot": small(&owner), "leads": leads}))
    });
    api.add("goal.leadRespond", |req| async move {
        let owner = bot(&req.ws, req.arg(0))?;
        let action = one_of(&["convert", "dismiss"], req.arg(2), "A decision")?;
        let lead = text(req.arg(1), 160, "the lead id")?;
        let options = if req.arg(3).is_object() { req.arg(3).clone() } else { json!({}) };
        req.handler("goalLeadRespond", vec![owner.at("id").clone(), json!(lead), json!(action), options]).await
    });
}
