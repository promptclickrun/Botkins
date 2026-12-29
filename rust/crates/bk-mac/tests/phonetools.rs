//! The tools a bot runs on a paired phone (ported from `desktop/test/phonetools.test.mjs`; the
//! Today-item mentions at its end belong to another part). The phone link is a stand-in: nothing
//! here pairs a phone, opens a socket or reads anyone's calendar.

mod common;

use std::sync::Arc;

use bk_base::{JsonMut, Value, json};
use bk_core::{BoxFuture, Tool};
use bk_mac::device::{CallOptions, DeviceLink};
use bk_mac::phone::listed_phone_tools;
use common::{World, world_with};
use parking_lot::Mutex;

const SIP_ON: &str = r#"{"version":"0.21.1","sip":"enabled","basic_features":true,"advanced_features":false}"#;

fn object(properties: Value) -> Value {
    json!({"type": "object", "properties": properties, "additionalProperties": false})
}

fn list() -> Vec<Value> {
    vec![
        json!({"name": "phone_calendar_events", "description": "Reads events.", "parameters": object(json!({"from": {"type": "string"}})), "readOnly": true, "source": "calendar"}),
        json!({"name": "phone_calendar_create", "description": "Adds an event.", "parameters": object(json!({"title": {"type": "string"}})), "readOnly": false, "source": "calendar"}),
    ]
}

type Answer = Arc<dyn Fn(&str, &Value, &CallOptions) -> BoxFuture<bk_base::Result<Value>> + Send + Sync>;

/// A phone link that offers a fixed list and records what it was asked.
struct Link {
    list: Vec<Value>,
    calls: Mutex<Vec<(String, Value, CallOptions)>>,
    answer: Answer,
}

impl DeviceLink for Link {
    fn tools(&self, _bot: Option<&str>, _person: &str) -> Vec<Value> {
        self.list.clone()
    }
    fn call(&self, name: &str, args: Value, options: CallOptions) -> BoxFuture<bk_base::Result<Value>> {
        self.calls.lock().push((name.to_owned(), args.clone(), options.clone()));
        (self.answer)(name, &args, &options)
    }
}

fn says(value: Value) -> Answer {
    Arc::new(move |_, _, _| {
        let value = value.clone();
        Box::pin(async move { Ok(value) })
    })
}

struct Rig {
    world: World,
    link: Arc<Link>,
}

fn rig_with(list: Vec<Value>, answer: Answer, shape: impl FnOnce(&mut bk_state::Chat, &mut bk_state::Run)) -> Rig {
    let link = Arc::new(Link { list, calls: Mutex::default(), answer });
    let made = link.clone();
    let world = world_with("{}", "darwin", &[], SIP_ON, move |options, chat, run| {
        let shared: Arc<dyn DeviceLink> = made;
        options.link = Arc::new(move || Some(shared.clone()));
        shape(chat, run);
    });
    Rig { world, link }
}

fn rig(shape: impl FnOnce(&mut bk_state::Chat, &mut bk_state::Run)) -> Rig {
    rig_with(list(), says(json!({"ok": true})), shape)
}

type Shape = Box<dyn FnOnce(&mut bk_state::Chat, &mut bk_state::Run)>;

fn named(tools: &[Tool]) -> Vec<String> {
    tools.iter().filter(|tool| tool.name.starts_with("phone_")).map(|tool| tool.name.clone()).collect()
}

impl Rig {
    fn names(&self) -> Vec<String> {
        named(&self.world.tools())
    }
}

#[test]
fn only_well_formed_phone_tools_are_taken_from_the_links_list_each_once() {
    let good = list()[0].clone();
    let with = |patch: Value| {
        let mut tool = good.as_object().cloned().unwrap_or_default();
        tool.extend(patch.as_object().cloned().unwrap_or_default());
        Value::Object(tool)
    };
    let kept = listed_phone_tools(&[
        good.clone(),
        good.clone(),
        with(json!({"name": "calendar_events"})),
        with(json!({"name": "phone_Calendar"})),
        with(json!({"name": format!("phone_{}", "a".repeat(45))})),
        with(json!({"name": "phone_x", "description": " "})),
        with(json!({"name": "phone_y", "parameters": "object"})),
        with(json!({"name": "phone_z", "parameters": {"type": "string"}})),
        Value::Null,
        json!("phone_events"),
    ]);
    assert_eq!(kept, [good]);
    assert!(listed_phone_tools(&[]).is_empty());
}

#[test]
fn a_tool_that_only_looks_runs_without_asking_and_one_that_changes_something_asks_first() {
    let rig = rig(|_, _| ());
    assert_eq!(rig.names(), ["phone_calendar_events", "phone_calendar_create"]);
    let events = rig.world.tool("phone_calendar_events");
    let create = rig.world.tool("phone_calendar_create");
    assert!(events.skip_permission, "switching the source to Read on the phone was the consent");
    assert!(!create.skip_permission, "adding or changing goes through the chat's approval");
    assert_eq!(events.description, "Reads events.");
    assert_eq!(events.parameters, list()[0]["parameters"]);
}

#[test]
fn a_tool_is_only_skipped_past_approval_when_the_link_itself_says_it_only_looks() {
    let mut odd = list();
    odd[0]["readOnly"] = json!("yes");
    odd[1]["name"] = json!("phone_calendar_update");
    odd[1].as_object_mut().map(|tool| tool.remove("readOnly"));
    let rig = rig_with(odd, says(json!({})), |_, _| ());
    for tool in rig.world.tools().iter().filter(|tool| tool.name.starts_with("phone_")) {
        assert!(!tool.skip_permission, "{}", tool.name);
    }
}

#[test]
fn a_turn_nobody_is_watching_gets_only_the_tools_that_look_and_routines_and_proactive_get_none() {
    for key in ["panelId", "taskId"] {
        let rig = rig(move |_, run| run.extra.put(key, "x"));
        assert_eq!(rig.names(), ["phone_calendar_events"], "{key}");
    }
    let helped = rig(|chat, _| chat.extra.put("helper", true));
    assert_eq!(helped.names(), ["phone_calendar_events"], "a teammate's help");
    let none: [Shape; 4] = [
        Box::new(|_, run| run.extra.put("scheduleId", "s")),
        Box::new(|_, run| run.extra.put("proactive", true)),
        Box::new(|_, run| run.extra.put("recovery", json!({"proactiveCheck": {"sweep": true}}))),
        Box::new(|chat, _| chat.schedules = Some(vec![json!({"id": "s", "routine": true})])),
    ];
    for shape in none {
        assert!(rig(shape).names().is_empty());
    }
}

#[tokio::test]
async fn a_call_goes_to_the_phone_with_the_bot_and_the_chat_and_its_answer_comes_back_as_text() {
    let answer: Answer = Arc::new(|name, _, _| {
        let said = if name == "phone_calendar_events" { json!({"events": [{"title": "Dentist"}]}) } else { json!("done") };
        Box::pin(async move { Ok(said) })
    });
    let rig = rig_with(list(), answer, |_, _| ());
    assert_eq!(rig.world.call("phone_calendar_events", json!({"from": "2026-01-01"})).await, Ok(json!({"events": [{"title": "Dentist"}]}).to_string()));
    assert_eq!(rig.world.call("phone_calendar_create", Value::Null).await, Ok("done".to_owned()), "text is passed on as it is");
    let calls = rig.link.calls.lock();
    let seen: Vec<(String, Value, Option<String>, Option<String>)> =
        calls.iter().map(|(name, args, options)| (name.clone(), args.clone(), options.bot_id.clone(), options.chat_id.clone())).collect();
    assert_eq!(
        seen,
        [
            ("phone_calendar_events".to_owned(), json!({"from": "2026-01-01"}), Some("pip".to_owned()), Some("chat".to_owned())),
            ("phone_calendar_create".to_owned(), json!({}), Some("pip".to_owned()), Some("chat".to_owned())),
        ]
    );
    assert!(calls[0].2.cancel.as_ref().is_some_and(|cancel| !cancel.is_cancelled()));
}

#[tokio::test]
async fn the_phones_own_words_for_a_refusal_reach_the_bot() {
    let answer: Answer = Arc::new(|_, _, _| Box::pin(async { Err(bk_base::Error::new("The phone didn't answer. It may be off.")) }));
    let rig = rig_with(list(), answer, |_, _| ());
    assert!(rig.world.call("phone_calendar_events", json!({})).await.expect_err("refused").contains("The phone didn't answer"));
}

#[tokio::test(start_paused = true)]
async fn stopping_the_turn_stops_a_call_that_is_waiting_on_the_phone() {
    let answer: Answer = Arc::new(|_, _, options| {
        let cancel = options.cancel.clone().unwrap_or_default();
        Box::pin(async move {
            cancel.cancelled().await;
            Err(bk_base::Error::new("Stopped."))
        })
    });
    let rig = rig_with(list(), answer, |_, _| ());
    let list = rig.world.tools();
    let waiting = rig.world.call_in(&list, "phone_calendar_events", json!({}));
    let stop = async {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        rig.world.turn.state().stopped = true;
    };
    let (waited, ()) = tokio::join!(waiting, stop);
    assert!(waited.expect_err("stopped").contains("Stopped"));
    assert!(rig.link.calls.lock()[0].2.cancel.as_ref().is_some_and(|cancel| cancel.is_cancelled()), "the phone's wait was cut short");
    assert!(
        rig.world.call_in(&list, "phone_calendar_events", json!({})).await.expect_err("over").contains("no longer active"),
        "and a turn that is over runs nothing"
    );
}

#[test]
fn no_link_a_link_that_is_locked_and_a_link_without_tools_all_give_no_tools() {
    let world = world_with("{}", "darwin", &[], SIP_ON, |_, _, _| ());
    assert!(named(&world.tools()).is_empty(), "no link");
    assert_eq!(world.mac.phone.summary(), json!({"tools": 0, "readOnly": 0}));
    let empty = rig_with(Vec::new(), says(json!({})), |_, _| ());
    assert!(empty.names().is_empty());
    assert_eq!(empty.world.mac.phone.summary(), json!({"tools": 0, "readOnly": 0}));
}

#[test]
fn the_phones_tools_are_among_a_turns_tools_and_never_in_routines_or_a_helping_teammates_writes() {
    let all = rig(|_, _| ());
    assert_eq!(all.names(), ["phone_calendar_events", "phone_calendar_create"]);
    assert_eq!(all.world.mac.phone.summary(), json!({"tools": 2, "readOnly": 1}));
    let helper = rig(|chat, _| chat.extra.put("helper", true));
    assert!(!helper.names().contains(&"phone_calendar_create".to_owned()));
}

fn agenda_reply(last: bool) -> Value {
    let id = if last { "b" } else { "a" };
    let mut result = json!({"timeZone":"America/New_York","from":"2027-03-14T00:00:00-05:00","to":"2027-03-15T00:00:00-04:00","sourceVersion":"frozen",
        "coverage":{"expected":["work","personal"],"checked":["work","personal"],"complete":last},
        "events":[{"id":id,"calendarId":"work","occurrenceId":id,"title":"Coffee","start":"2027-03-14T11:00:00-04:00","end":"2027-03-14T12:00:00-04:00"}]});
    if !last {
        result["cursor"] = json!("continue");
        result["more"] = json!(1);
    }
    result
}

async fn ask_agenda(reply: Answer) -> (bk_base::Result<Value>, Rig) {
    let mut tools = list();
    tools[0]["agendaDevice"] = json!("one");
    let rig = rig_with(tools, reply, |_, run| run.time = "2027-03-14T04:59:00Z".parse::<jiff::Timestamp>().unwrap().as_millisecond());
    let tool = rig.world.tool("phone_calendar_events");
    let answer = tool
        .run(bk_core::Use {
            ws: rig.world.ws.clone(),
            turn: rig.world.turn.clone(),
            call_id: "calendar".into(),
            args: json!({"day":"tomorrow","view":"agenda"}),
            cancel: Default::default(),
        })
        .await
        .map(|answer| match answer {
            bk_core::Answer::Json(answer) => answer,
            _ => panic!("expected typed coverage"),
        });
    (answer, rig)
}

#[tokio::test]
async fn a_checked_agenda_joins_only_the_pages_of_the_same_local_day_and_grant() {
    let (answer, rig) = ask_agenda(Arc::new(|_, args, _| {
        let last = args["cursor"] == "continue";
        Box::pin(async move { Ok(agenda_reply(last)) })
    }))
    .await;
    let answer = answer.unwrap();
    assert_eq!(answer["coverage"]["complete"], true);
    assert_eq!(answer["events"].as_array().unwrap().len(), 2);
    let calls = rig.link.calls.lock();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].2.agenda, calls[1].2.agenda);
    assert_eq!(calls[0].2.agenda.as_ref().unwrap()["deviceId"], "one");
    assert_eq!(calls[0].1, json!({"day":"tomorrow","view":"agenda"}));
    assert_eq!(calls[1].1, json!({"day":"tomorrow","view":"agenda","cursor":"continue"}));
}

#[tokio::test]
async fn a_timeout_cannot_discard_the_first_page_or_prove_the_day_is_complete() {
    let (answer, rig) = ask_agenda(Arc::new(|_, args, _| {
        let last = args["cursor"] == "continue";
        Box::pin(async move { if last { Err(bk_base::Error::coded("CALENDAR_PAGE_UNAVAILABLE", "private details")) } else { Ok(agenda_reply(false)) } })
    }))
    .await;
    let answer = answer.unwrap();
    assert_eq!(answer["coverage"]["complete"], false);
    assert_eq!(answer["events"][0]["id"], "a");
    assert_eq!(answer["partial"], true);
    assert!(!answer.to_string().contains("private details"));
    assert_eq!(rig.link.calls.lock().iter().filter(|(_, args, _)| args.get("cursor").is_none()).count(), 1);
}

#[tokio::test]
async fn never_accept_stale_or_unverifiable_page_changes() {
    for (path, value) in [
        ("/from", json!("2027-03-14T00:00:00-04:00")),
        ("/sourceVersion", json!("updated")),
        ("/coverage/expected", json!(["work"])),
        ("/events/0/calendarId", json!("other")),
        ("/events/0/start", json!("2027-03-14T15:00:00Z")),
        ("/events/0/occurrenceId", json!("a")),
        ("/events", json!([])),
        ("/coverage/checked", json!(["work"])),
        ("/to", json!("2027-03-15T01:00:00-04:00")),
    ] {
        let (answer, _) = ask_agenda(Arc::new(move |_, args, _| {
            let last = args["cursor"] == "continue";
            let mut page = agenda_reply(last);
            if last {
                *page.pointer_mut(path).unwrap() = value.clone();
            }
            Box::pin(async move { Ok(page) })
        }))
        .await;
        assert!(answer.is_err(), "{path}");
    }
}

#[tokio::test]
async fn unavailable_and_legacy_calendars_cannot_certify_empty_days() {
    for (available, checked) in [(json!([]), json!([])), (json!(["work", "personal"]), json!(["work"]))] {
        let mut answer = agenda_reply(true);
        answer["events"] = json!([]);
        answer["coverage"]["expected"] = available;
        answer["coverage"]["checked"] = checked;
        let (reply, _) = ask_agenda(says(answer)).await;
        assert_eq!(reply.unwrap()["coverage"]["complete"], false);
    }
    let mut tools = list();
    tools[0]["legacyAgenda"] = true.into();
    let rig = rig_with(tools, says(json!({"events":[],"coverage":{"complete":true}})), |_, _| ());
    let result = rig
        .world
        .tool("phone_calendar_events")
        .run(bk_core::Use { ws: rig.world.ws.clone(), turn: rig.world.turn.clone(), call_id: "calendar".into(), args: json!({}), cancel: Default::default() })
        .await
        .unwrap();
    let bk_core::Answer::Json(value) = result else { panic!("typed reply") };
    assert_eq!(value["coverage"]["complete"], false);
}

async fn absolute_calendar(args: Value, answer: Value) -> (bk_base::Result<bk_core::Answer>, Rig) {
    let mut tools = list();
    tools[0]["coverageDevice"] = json!("one");
    let rig = rig_with(tools, says(answer), |_, _| ());
    let outcome = rig
        .world
        .tool("phone_calendar_events")
        .run(bk_core::Use { ws: rig.world.ws.clone(), turn: rig.world.turn.clone(), call_id: "single".into(), args, cancel: Default::default() })
        .await;
    (outcome, rig)
}

#[tokio::test]
async fn an_absolute_calendar_read_preserves_one_checked_page_without_enabling_another() {
    let dates = json!({"from":"2027-03-14","to":"2027-03-15"});
    for complete in [true, false] {
        let mut page = agenda_reply(complete);
        page["events"][0]["notes"] = json!("Invite details");
        let (response, rig) = absolute_calendar(dates.clone(), page).await;
        let bk_core::Answer::Json(answer) = response.unwrap() else { panic!("expected typed coverage") };
        assert_eq!(answer["coverage"]["complete"], complete);
        assert_eq!(answer["events"][0]["notes"], "Invite details");
        assert!(answer.get("cursor").is_none());
        if !complete {
            assert_eq!(answer["more"], 1);
            assert!(answer.get("gap").is_some());
        }
        let calls = rig.link.calls.lock();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].1, json!({"from":"2027-03-14","to":"2027-03-15","view":"details"}));
        assert_eq!(calls[0].2.agenda.as_ref().unwrap()["deviceId"], "one");
    }
    let mut day = agenda_reply(true);
    day["events"] = json!([]);
    let (response, _) = absolute_calendar(dates.clone(), day.clone()).await;
    let bk_core::Answer::Json(clear) = response.unwrap() else { panic!("expected typed coverage") };
    assert_eq!(clear["coverage"]["complete"], true);
    day["coverage"]["checked"] = json!(["work"]);
    let (response, _) = absolute_calendar(dates.clone(), day.clone()).await;
    let bk_core::Answer::Json(partial) = response.unwrap() else { panic!("expected typed coverage") };
    assert_eq!(partial["coverage"]["complete"], false);
    day["from"] = json!("2027-03-14T00:00:00-04:00");
    assert!(absolute_calendar(dates, day).await.0.is_err());
}

#[tokio::test]
async fn an_absolute_calendar_read_cannot_unlock_private_paging_parameters() {
    for field in ["day", "view", "cursor"] {
        let mut dates = json!({"from":"2027-03-14","to":"2027-03-15"});
        dates[field] = json!("earlier");
        let (reply, rig) = absolute_calendar(dates, agenda_reply(true)).await;
        assert!(reply.is_err());
        assert!(rig.link.calls.lock().is_empty());
    }
}

#[tokio::test]
async fn a_lost_final_page_retries_only_the_cursor_and_needs_no_new_decision() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let lost = AtomicBool::new(false);
    let (answer, rig) = ask_agenda(Arc::new(move |_, args, _| {
        let last = args["cursor"] == "continue";
        let miss = last && !lost.swap(true, Ordering::SeqCst);
        Box::pin(async move { if miss { Err(bk_base::Error::coded("CALENDAR_PAGE_UNAVAILABLE", "lost")) } else { Ok(agenda_reply(last)) } })
    }))
    .await;
    let answer = answer.unwrap();
    assert_eq!(answer["coverage"]["complete"], true);
    assert_eq!(answer["events"][1]["id"], "b");
    let calls = rig.link.calls.lock();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[1].1, calls[2].1);
    assert_eq!(calls[1].2.agenda, calls[2].2.agenda);
}

fn home_rig(answer: Answer) -> Rig {
    let params = object(json!({"deviceId":{"type":"string","enum":["one"]}}));
    rig_with(
        vec![json!({"name":"phone_home_set","description":"Apply one setting.","source":"homekit","parameters":params,"readOnly":false})],
        answer,
        |_, _| (),
    )
}

async fn set_lamp(rig: &Rig, explicit: bool) -> bk_base::Result<bk_core::Answer> {
    let mut args = json!({"homeId":"h","accessoryId":"a","serviceId":"s","characteristicId":"c","action":"power","value":false});
    if explicit {
        args["deviceId"] = "one".into();
    }
    rig.world
        .tool("phone_home_set")
        .run(bk_core::Use { ws: rig.world.ws.clone(), turn: rig.world.turn.clone(), call_id: format!("call-{explicit}"), args, cancel: Default::default() })
        .await
}

#[tokio::test]
async fn verified_home_set_requires_an_applied_result_and_does_not_repeat_after_a_lost_answer() {
    if !bk_base::experiments::enabled("verified-home") {
        return;
    }
    let clean = home_rig(says(json!({"status":"applied","ignored":"private"})));
    let result = set_lamp(&clean, false).await.unwrap();
    assert!(matches!(result,bk_core::Answer::Json(v) if v==json!({"status":"applied"})));
    assert!(set_lamp(&clean, true).await.is_err());
    assert_eq!(clean.link.calls.lock().len(), 1);
    let lost = home_rig(Arc::new(|_, _, _| Box::pin(async { Err(bk_base::Error::new("disconnected")) })));
    assert!(set_lamp(&lost, true).await.is_err());
    assert!(set_lamp(&lost, false).await.is_err());
    assert_eq!(lost.link.calls.lock().len(), 1);
    let unverified = home_rig(says(json!({"status":"sent"})));
    assert!(set_lamp(&unverified, false).await.is_err());
}

#[tokio::test]
async fn another_provider_call_id_does_not_authorize_a_second_home_write() {
    let clean = home_rig(says(json!({"status":"applied"})));
    set_lamp(&clean, false).await.unwrap();
    let repeated = set_lamp(&clean, true).await;
    assert_eq!(clean.link.calls.lock().len(), 1, "a provider can choose another call id or explicitly name the default phone");
    assert!(repeated.is_err_and(|e| e.code() == Some("CHECK_EFFECT")));
}

/// The paired phone observes the write. Lose the response, the whole
/// in-memory operation table and the original provider call ID.
#[tokio::test]
async fn a_restarted_home_turn_cannot_send_the_same_applied_setting_again() {
    let mut rig = home_rig(Arc::new(|_, _, _| Box::pin(async { Err(bk_base::Error::new("reply lost")) })));
    let ws = &rig.world.ws;
    let durable = bk_core::Turn::new(ws, bk_core::Begin { chat_id: "chat".into(), bot_id: "pip".into(), run_id: "r1".into(), ..Default::default() });
    {
        let mut state = ws.write();
        let mut run = rig.world.turn.run(&state, Clone::clone).unwrap();
        run.status = "Working".into();
        state.add_run(run);
        assert!(ws.active.hand_on(&mut state, &rig.world.turn, &durable));
    }
    rig.world.turn = durable;
    assert!(set_lamp(&rig, false).await.is_err());
    assert_eq!(rig.link.calls.lock().len(), 1);
    ws.store().flush().await.unwrap();
    let Rig { world: World { dir, .. }, link, .. } = rig;
    let reopened = common::workspace(dir.path());
    let saved = reopened.read().run("r1").unwrap().clone();
    let resumed = home_rig(says(json!({"status":"applied"})));
    // A brand new workspace and session receive only the persisted run.
    resumed.world.turn.change_run(&mut resumed.world.ws.write(), |run| *run = saved).unwrap();
    let result = set_lamp(&resumed, true).await;
    assert_eq!(link.calls.lock().len() + resumed.link.calls.lock().len(), 1, "the phone saw another write after a lost acknowledgment");
    assert!(result.is_err_and(|e| e.code() == Some("CHECK_EFFECT")));
}

#[tokio::test]
async fn losing_access_to_the_selected_target_before_dispatch_cannot_start_a_write() {
    use std::sync::atomic::{AtomicBool, Ordering};
    if !bk_base::experiments::enabled("verified-home") || !bk_base::experiments::enabled("target-guard") {
        return;
    }
    let rig = home_rig(says(json!({"status":"applied"})));
    let objective = Arc::new(bk_core::objective::Objective::new("Turn off the den lamp.").unwrap());
    let target = json!({"deviceId":"one","homeId":"h","accessoryId":"a","serviceId":"s","characteristicId":"c","action":"power","value":false});
    let available = AtomicBool::new(true);
    objective.inventory(&json!({}), Some(&target), Arc::new(move || available.swap(false, Ordering::SeqCst)));
    rig.world.turn.parts.put(objective);
    let result = set_lamp(&rig, false).await;
    assert!(rig.link.calls.lock().is_empty(), "the inventory grant expired during admission");
    assert_eq!(result.err().and_then(|e| e.code().map(String::from)).as_deref(), Some("CHECK_TARGET"));
    assert!(!rig.world.turn.instructions().operations.unsettled());
    assert!(!rig.world.turn.run(&rig.world.ws.read(), |r| r.extra.contains_key(bk_core::operations::EFFECTS)).unwrap());
}
