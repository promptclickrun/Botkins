//! Puts routines, reminders and panels in the host: the calls they answer, what they show, the tools they give,
//! the events they listen to, and the one scheduler (what `runtime.mjs` and `workspace.mjs` do with these modules).

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Result, Value, json, now_ms};
use bk_core::{Call, Event, Feature, Listening, Registry, Sent, Workspace};
use bk_state::{Chat, Docs, State};
use parking_lot::Mutex;

use crate::{
    geofence::{self, Destinations, GeofenceRouter, Meta},
    outside::Outside,
    panel_tools::PanelTools,
    panels::Panels,
    reminders::Reminders,
    routine_runs::{routine_run_detail, routine_runs},
    routines::Routines,
    schedules::Scheduler,
    tools::RoutineTools,
};

/// Everything this crate puts in a host, for whoever needs to reach it (tests, the link, the other features).
pub struct Parts {
    pub routines: Arc<Routines>,
    pub panels: Arc<Panels>,
    pub reminders: Arc<Reminders>,
    pub scheduler: Arc<Scheduler>,
    /// The places the owner's phone came to and left.
    pub geofences: Arc<Mutex<GeofenceRouter>>,
}

/// What the workspace asks of routines (`bk_core::Routines`).
struct Hooks {
    routines: Arc<Routines>,
    outside: Arc<dyn Outside>,
}

impl bk_core::Routines for Hooks {
    fn destination_note(&self, ws: &Workspace, state: &State, chat: &Chat, schedule: &Value) -> String {
        self.routines.destination_note(ws, state, chat, schedule)
    }

    fn run(&self, ws: &Arc<Workspace>, chat: &str) -> Result<Sent> {
        self.routines.run_now(ws, chat)
    }

    fn panel_checked(&self, state: &mut State, panel: &str, about: &Value) {
        let Some(held) = state.doc_mut(Docs::Panels, panel) else { return };
        // A finished turn says whether its own publish changed the panel.
        let mut about = about.clone();
        if about.text("status") == Some("Completed") {
            let wrote = about.text("runId").is_some_and(|run| held.text("lastWriter") == Some(run));
            about.put("status", if wrote { "Updated" } else { "No change published" });
        }
        held.put("lastCheck", about);
        let space = held.text("spaceId").map(str::to_owned);
        if let Some(space) = space.as_deref() {
            self.outside.spaces().touch(state, space, now_ms());
        }
    }
}

/// The part of the host that listens: events in, the scheduler going.
struct Clock {
    parts: Arc<Parts>,
    outside: Arc<dyn Outside>,
    listening: Mutex<Vec<Listening>>,
}

impl Feature for Clock {
    fn start(&self, ws: &Arc<Workspace>) {
        let (parts, outside) = (self.parts.clone(), self.outside.clone());
        let listening = ws.events.on(move |ws, event| match event {
            Event::Turn { chat, run } => {
                // A finished routine run goes where its routine says. Delivery never fails the run.
                let check = outside.proactive_check(run);
                parts.routines.deliver(ws, chat, run, check.as_ref());
                parts.routines.maybe_self_destruct(ws, chat, run);
                parts.scheduler.poke();
            }
            Event::Request { .. } => parts.scheduler.poke(),
            // A to-do got a reminder or lost one: the next time to wake may be another.
            Event::Told { name: "inbox.todos", .. } => parts.scheduler.poke(),
            _ => {}
        });
        self.listening.lock().push(listening);
        self.parts.scheduler.recover(ws);
        self.parts.scheduler.start(ws);
    }

    fn stop(&self, ws: &Arc<Workspace>) -> bk_core::BoxFuture<()> {
        for listening in self.listening.lock().drain(..) {
            ws.events.off(listening);
        }
        self.parts.scheduler.stop();
        Box::pin(async {})
    }
}

/// Where a place transition goes after the router has let it through.
struct Targets {
    ws: Arc<Workspace>,
    routines: Arc<Routines>,
    outside: Arc<dyn Outside>,
}

#[async_trait]
impl Destinations for Targets {
    async fn routines(&self, event: &Value) -> Vec<String> {
        self.routines.on_geofence(&self.ws, event)
    }

    async fn workflows(&self, event: &Value) -> Vec<Value> {
        self.outside.workflows_on_geofence(&self.ws, event).await
    }

    async fn proactive(&self, event: &Value) -> Value {
        self.outside.proactive().on_geofence(&self.ws, event).await
    }
}

/// The person a panel call is for, as the call says it ("owner" for this computer's window).
fn person_of(call: &Call) -> String {
    call.caller.person.clone()
}

/// Registers everything and gives the parts. Call it once, before the host starts.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, outside: Arc<dyn Outside>) -> Arc<Parts> {
    let routines = Routines::new(outside.clone());
    let panels = Arc::new(Panels::new(outside.clone()));
    let reminders = Arc::new(Reminders::new(outside.clone()));
    let scheduler = Scheduler::new(routines.clone(), panels.clone(), reminders.clone(), outside.clone());
    let geofences = Arc::new(Mutex::new(GeofenceRouter::new(geofence::DEBOUNCE_MS, geofence::MAX_AGE_MS, geofence::MAX_FUTURE_MS)));
    let parts = Arc::new(Parts { routines: routines.clone(), panels: panels.clone(), reminders: reminders.clone(), scheduler, geofences: geofences.clone() });
    ws.put_routines(Arc::new(Hooks { routines: routines.clone(), outside: outside.clone() }));
    ws.add_feature(Arc::new(Clock { parts: parts.clone(), outside: outside.clone(), listening: Mutex::new(Vec::new()) }));

    // A routine: a chat's schedule entry that runs by itself. A member who makes or duplicates one is its maker.
    let r = routines.clone();
    registry.call("createRoutine", move |call| {
        let r = r.clone();
        async move { r.create_with_model(&call.ws, call.args.at(0), now_ms(), call.caller.member()).await.map(Value::String) }
    });
    let r = routines.clone();
    registry.call("updateRoutine", move |call| {
        let r = r.clone();
        async move {
            let data = if call.args.at(1).is_null() { json!({}) } else { call.args.at(1).clone() };
            r.update_with_model(&call.ws, &call.args.string(0), &data, now_ms(), call.caller.member().unwrap_or(bk_core::OWNER)).await
        }
    });
    let r = routines.clone();
    registry.answer("setRoutineEnabled", move |call| r.set_enabled(&call.ws, &call.args.string(0), None, call.args.at(1), now_ms()));
    let r = routines.clone();
    registry.call("deleteRoutine", move |call| {
        let r = r.clone();
        async move { r.remove(&call.ws, &call.args.string(0)).await.map(|()| Value::Null) }
    });
    let r = routines.clone();
    registry.answer("runRoutine", move |call| {
        // The turn runs on by itself; what keeps it from starting is refused.
        r.run_now(&call.ws, &call.args.string(0))?;
        Ok(Value::Null)
    });
    let r = routines.clone();
    registry.answer("duplicateRoutine", move |call| {
        r.duplicate(&call.ws, &call.args.string(0), &call.args.string(1), now_ms(), call.caller.member()).map(Value::String)
    });
    registry.answer("routineRuns", |call| {
        let state = call.ws.read();
        Ok(routine_runs(&state, &call.args.string(0), call.args.at(1)).unwrap_or(Value::Null))
    });
    let o = outside.clone();
    registry.answer("routineRunDetail", move |call| {
        let state = call.ws.read();
        let read = |run: &str, step: &str| o.step_output(run, step);
        Ok(routine_run_detail(&state, &call.args.string(0), &call.args.string(1), Some(&read)).unwrap_or(Value::Null))
    });
    registry.answer("previewCadence", |call| Routines::preview(call.args.at(0), call.args.at(1), now_ms()));
    let r = routines.clone();
    registry.answer("changeSchedule", move |call| {
        let (chat, id) = (call.args.string(0), call.args.at(1).clone());
        if call.args.text(2) == Some("delete") {
            r.remove_schedule(&call.ws, &chat, &id)?;
        } else {
            r.set_enabled(&call.ws, &chat, Some(&id), &Value::Bool(call.args.text(2) == Some("resume")), now_ms())?;
        }
        Ok(Value::Null)
    });

    // A panel's calls are for a person ("owner" for this window; a paired device's is the caller), who has to be able to change the
    // panel's space.
    let p = panels.clone();
    registry.call("changePanel", move |call| {
        let p = p.clone();
        async move {
            let (id, action, person) = (call.args.string(0), call.args.string(1), person_of(&call));
            let standalone = {
                let mut state = call.ws.write();
                let source = p.outside.spaces().of(&state, p.get(&state, &id)?);
                p.need(&state, &source, &person, "change")?;
                if action == "delete" && source.truthy("standalone") {
                    source.text("id").map(str::to_owned)
                } else {
                    p.change(&mut state, &id, &action)?;
                    None
                }
            };
            if let Some(space) = standalone {
                p.outside.spaces().remove(&call.ws, &space, &person)?;
            }
            Ok(Value::Null)
        }
    });
    let p = panels.clone();
    registry.answer("routine", move |call| {
        let (id, person) = (call.args.string(0), person_of(call));
        let mut state = call.ws.write();
        let source = p.outside.spaces().of(&state, p.get(&state, &id)?);
        p.need(&state, &source, &person, "change")?;
        p.routine(&mut state, &id, call.args.at(1), Some(&person))
    });
    let p = panels.clone();
    registry.answer("refreshPanel", move |call| {
        let (id, person) = (call.args.string(0), person_of(call));
        {
            let state = call.ws.read();
            let source = p.outside.spaces().of(&state, p.get(&state, &id)?);
            p.need(&state, &source, &person, "change")?;
        }
        if let Some(Err(error)) = p.refresh(&call.ws, &id, "manual", now_ms(), Some(&person))? {
            call.ws.host.show_error("Panel refresh", error.message());
        }
        Ok(Value::Null)
    });

    // A place transition from the owner's phone.
    let (router, r, o) = (geofences, routines.clone(), outside.clone());
    registry.call("onGeofence", move |call| {
        let (router, targets) = (router.clone(), Targets { ws: call.ws.clone(), routines: r.clone(), outside: o.clone() });
        async move {
            let about = call.args.at(1);
            let meta = Meta {
                member_id: about.text("memberId").map(str::to_owned),
                kind: about.text("kind").map(str::to_owned),
                now: about.at("now").as_f64().filter(|now| now.is_finite()).map(|now| now.round() as i64),
            };
            geofence::receive(&router, &targets, call.args.at(0), &meta, now_ms()).await
        }
    });

    let reminders_view = reminders.clone();
    registry.show("reminders", &["reminders"], move |_, _| Value::Array(reminders_view.recent(now_ms())));
    let o = outside.clone();
    registry.show("homeWidgets", &["chats", "panels"], move |_, state| o.widgets().views(state));
    registry.tools(Arc::new(RoutineTools::new(routines)));
    registry.tools(Arc::new(PanelTools::new(panels)));
    parts
}
