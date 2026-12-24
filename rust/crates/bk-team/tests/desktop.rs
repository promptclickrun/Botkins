//! access.mjs, scoped-chats.mjs and team-revocation.mjs against what the JavaScript answers.

mod common;

use bk_base::{Map, Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};

use bk_team::{
    access,
    revocation::{self, Work},
    scoped_chats as scoped,
    team_cut::{self, CutTeam, HeldCut},
};
use common::{Answer, check, load};

fn some(value: Value) -> Answer {
    Ok(Some(value))
}

fn list(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default()
}

fn done(result: bk_base::Result<()>) -> Answer {
    result.map(|()| None).map_err(|error| error.to_string())
}

/// What the golden's workspace holds, and what was done to it.
struct World {
    chats: Vec<Value>,
    runs: Vec<Value>,
    workflows: Vec<Value>,
    queues: Map,
    active: Map,
    cancelled: Vec<Value>,
    stops: Vec<Value>,
    discards: Vec<Value>,
    saved: usize,
    rechecked: usize,
}

impl Work for World {
    fn chats(&mut self) -> &mut Vec<Value> {
        &mut self.chats
    }
    fn runs(&self) -> Vec<Value> {
        self.runs.clone()
    }
    fn workflows(&self) -> Vec<Value> {
        self.workflows.clone()
    }
    fn cancel_run(&mut self, run_id: &Value) {
        self.cancelled.push(run_id.clone());
    }
    fn queues(&mut self) -> &mut Map {
        &mut self.queues
    }
    fn active(&self, chat_id: &Value) -> Option<Value> {
        self.active.get(chat_id.as_str()?).cloned()
    }
    fn discard_private_output(&mut self, chat_id: &Value) {
        self.discards.push(chat_id.clone());
    }
    fn stop(&mut self, chat_id: &Value, _run: &Value, discard_private_output: bool) {
        self.stops.push(json!([chat_id, discard_private_output]));
    }
    fn save(&mut self) {
        self.saved += 1;
    }
    fn recheck_access(&mut self, _team: &Value) {
        self.rechecked += 1;
    }
}

fn reconcile(a: &[Value]) -> Answer {
    let world = a.first().cloned().unwrap_or(Value::Null);
    let mut work = World {
        chats: list(world.get("chats")),
        runs: list(world.get("runs")),
        workflows: list(world.get("workflows")),
        queues: world.get("queues").and_then(Value::as_object).cloned().unwrap_or_default(),
        active: world.get("active").and_then(Value::as_object).cloned().unwrap_or_default(),
        cancelled: Vec::new(),
        stops: Vec::new(),
        discards: Vec::new(),
        saved: 0,
        rechecked: 0,
    };
    // The JavaScript has no list of workflows at all when the golden gave none, and so no runs to look at.
    if world.get("workflows").is_none() {
        work.runs.clear();
    }
    let counts = revocation::reconcile_team_work(&mut work, a.get(1), a.get(2).unwrap_or(&Value::Null));
    let schedules: Map = work
        .chats
        .iter()
        .filter_map(|chat| {
            let entries = chat.get("schedules")?.as_array()?;
            let rows: Vec<Value> = entries
                .iter()
                .map(|entry| {
                    json!([
                        entry.get("id").cloned().unwrap_or(Value::Null),
                        entry.get("enabled").cloned().unwrap_or(Value::Null),
                        entry.get("nextAt").cloned().unwrap_or(Value::Null)
                    ])
                })
                .collect();
            Some((chat.get("id")?.as_str()?.to_owned(), Value::Array(rows)))
        })
        .collect();
    let queues: Map = work.queues.iter().map(|(id, items)| (id.clone(), Value::from(items.as_array().map_or(0, Vec::len) as u64))).collect();
    // The golden lists the marked turns in the order the workspace holds them.
    let marked: Vec<Value> =
        work.active.keys().filter(|id| work.discards.iter().any(|marked| marked.as_str() == Some(id.as_str()))).map(|id| Value::from(id.as_str())).collect();
    some(json!({
        "counts": counts.to_value(),
        "schedules": schedules,
        "queues": queues,
        "cancelled": work.cancelled,
        "stops": work.stops,
        "discards": marked,
        "saved": work.saved,
        "rechecked": work.rechecked,
    }))
}

fn scope_answer(chats: &[Value], found: Option<usize>, changed: bool) -> Answer {
    let rows: Vec<Value> = chats
        .iter()
        .map(|chat| {
            json!([
                chat.get("id").cloned().unwrap_or(Value::Null),
                chat.get("scope").cloned().unwrap_or(Value::Null),
                chat.get("title").cloned().unwrap_or(Value::Null)
            ])
        })
        .collect();
    some(json!({ "index": found.map_or(Value::Null, |index| Value::from(index as u64)), "chats": rows, "changed": changed }))
}

/// Drives a held cut through steps on a clock the steps move, as the golden does.
fn held(a: &[Value]) -> Answer {
    let options = a.get(1).cloned().unwrap_or(Value::Null);
    let clock = Arc::new(AtomicU64::new(options.get("start").and_then(Value::as_f64).unwrap_or(0.0).to_bits()));
    let reader = Arc::clone(&clock);
    let fresh_for = options.get("freshFor").and_then(Value::as_f64).unwrap_or(team_cut::FRESH_MS);
    let mut cut = HeldCut::with_clock(Box::new(move || f64::from_bits(reader.load(Ordering::SeqCst))), fresh_for);
    let told = Arc::new(Mutex::new(Vec::<Value>::new()));
    let sink = Arc::clone(&told);
    cut.on_access_change = Some(Box::new(move |before, now| {
        let rev = |cut: Option<&Value>| cut.map_or(Value::Null, |cut| team_cut::cut_revision(cut).into());
        if let Ok(mut told) = sink.lock() {
            told.push(json!([rev(before), rev(Some(now))]));
        }
    }));
    let chats = options.get("chats").cloned().unwrap_or(Value::Null);
    let chat_of = |id: &str| chats.get(id).cloned();
    let mut out: Vec<Value> = Vec::new();
    for step in a.first().and_then(Value::as_array).map_or(&[][..], Vec::as_slice) {
        let step = step.as_array().cloned().unwrap_or_default();
        let name = step.first().and_then(Value::as_str).unwrap_or_default();
        let arg = |index: usize| step.get(index + 1);
        let text = |index: usize| arg(index).and_then(Value::as_str).unwrap_or("\u{0}undefined").to_owned();
        let answer = match name {
            "take" => match cut.take(arg(0), arg(1)) {
                Ok(rev) => json!({ "v": rev }),
                Err(error) => json!({ "e": error.to_string() }),
            },
            "heard" => json!({ "v": cut.heard(arg(0)).map_or(Value::Null, Value::from) }),
            "current" => json!({ "v": cut.current().cloned().unwrap_or(Value::Null) }),
            "tick" => {
                let now = f64::from_bits(clock.load(Ordering::SeqCst)) + arg(0).and_then(Value::as_f64).unwrap_or(0.0);
                clock.store(now.to_bits(), Ordering::SeqCst);
                json!({})
            }
            "team" => json!({ "v": CutTeam { held: &cut, chat_of: &chat_of }.team().cloned().unwrap_or(Value::Null) }),
            "people" => {
                let people = CutTeam { held: &cut, chat_of: &chat_of }.people(&text(0));
                json!({ "v": people.map_or(Value::Null, |people| json!({ "createdBy": people.created_by, "invited": people.invited })) })
            }
            "notifiesOwner" => json!({ "v": CutTeam { held: &cut, chat_of: &chat_of }.notifies_owner(&text(0)).map_or(Value::Null, Value::from) }),
            "spaceCan" => json!({ "v": CutTeam { held: &cut, chat_of: &chat_of }.space_can(arg(0), &text(1)).map_or(Value::Null, Value::from) }),
            other => panic!("no step {other}"),
        };
        out.push(answer);
    }
    let told = told.lock().map(|told| told.clone()).unwrap_or_default();
    some(json!({ "steps": out, "told": told }))
}

fn run(name: &str, a: &[Value]) -> Answer {
    let arg = |index: usize| a.get(index);
    let state = || arg(0).cloned().unwrap_or(Value::Null);
    match name {
        "defaultBotAccess" => some(access::default_bot_access()),
        "botAccess" => some(access::bot_access(arg(0))),
        "globalAccess" => some(access::global_access(&state()).into()),
        "canUseProject" => some(access::can_use_project(&state(), arg(1), arg(2)).into()),
        "projectRefusal" => some(access::project_refusal(&state(), arg(1), arg(2)).into()),
        "assertProject" => done(access::assert_project(&state(), arg(1), arg(2))),
        "accessField" => access::access_field(&state(), arg(1)).map(Some).map_err(|error| error.to_string()),
        "normalizeBots" => {
            let mut state = state();
            access::normalize_bots(&mut state);
            some(state["bots"].clone())
        }
        "setBotAccess" => {
            let mut state = state();
            access::normalize_bots(&mut state);
            access::set_bot_access(&mut state, arg(1).and_then(Value::as_str).unwrap_or("\u{0}undefined"), arg(2))
                .map(|()| Some(state["bots"].clone()))
                .map_err(|error| error.to_string())
        }
        "assertChat" => {
            let bots = list(arg(2));
            let bots: Vec<&Value> = bots.iter().collect();
            done(access::assert_chat(&state(), arg(1), &bots))
        }
        "inScope" => some(scoped::in_scope(arg(0).unwrap_or(&Value::Null), arg(1), arg(2).unwrap_or(&Value::Null)).into()),
        "findScopedChat" | "scopedChat" => {
            let mut chats = list(arg(0));
            let legacy_map = arg(if name == "scopedChat" { 4 } else { 3 }).cloned();
            let legacy = |scope: &Value| -> Option<Value> { legacy_map.as_ref()?.get(scope.get("kind")?.as_str()?)?.get(scope.get("id")?.as_str()?).cloned() };
            let legacy: Option<bk_team::scoped_chats::Legacy> = legacy_map.as_ref().map(|_| &legacy as bk_team::scoped_chats::Legacy);
            if name == "findScopedChat" {
                let found = scoped::find_scoped_chat(&mut chats, arg(1), &list(arg(2)), legacy);
                return scope_answer(&chats, found.map(|found| found.index), found.is_some_and(|found| found.adopted));
            }
            let mut made = 0;
            let result = scoped::scoped_chat(&mut chats, arg(1), arg(2).unwrap_or(&Value::Null), arg(3), legacy, |chats, title| {
                made += 1;
                chats.push(json!({ "id": format!("new{made}"), "botId": arg(1).cloned().unwrap_or(Value::Null), "title": title }));
                Ok(chats.len() - 1)
            });
            match result {
                Ok(found) => scope_answer(&chats, Some(found.index), found.changed),
                Err(error) => Err(error.to_string()),
            }
        }
        "reconcileTeamWork" => reconcile(a),
        "normalCut" => team_cut::normal_cut(arg(0)).map(Some).map_err(|error| error.to_string()),
        "cutRevision" => some(team_cut::cut_revision(arg(0).unwrap_or(&Value::Null)).into()),
        "teamCut" => team_cut::team_cut(arg(0), arg(1)).map(|made| Some(json!({ "cut": made.cut, "rev": made.rev }))).map_err(|error| error.to_string()),
        "heldCut" => held(a),
        other => panic!("no function named {other}"),
    }
}

#[test]
fn desktop_goldens() {
    check(&load("desktop.json"), run);
}
