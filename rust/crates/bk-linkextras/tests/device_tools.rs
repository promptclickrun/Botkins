//! The phone tools' scenarios of `desktop/test/apple-device-tools.test.mjs` (the link side), and the waits.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Value, json};
use bk_linkextras::{DeviceCall, DeviceHost, DeviceTools};
use parking_lot::Mutex;
use tokio::task::JoinHandle;

#[derive(Default)]
struct Host {
    phones: Mutex<Vec<Value>>,
    settings: Mutex<HashMap<String, Value>>,
    live: Mutex<HashSet<String>>,
    private: AtomicBool,
    session: Mutex<Option<String>>,
    desktop: AtomicBool,
    present: AtomicBool,
    /// The phones with the app open, when a test tells them apart.
    open: Mutex<Option<HashSet<String>>>,
    log: Mutex<Vec<String>>,
}

impl DeviceHost for Host {
    fn devices(&self) -> Vec<Value> {
        self.phones.lock().clone()
    }
    fn sources(&self, device: &str) -> Value {
        self.settings.lock().get(device).cloned().unwrap_or_else(|| json!({}))
    }
    fn set_sources(&self, device: &str, sources: Value) {
        self.settings.lock().insert(device.into(), sources);
    }
    fn session(&self) -> Option<String> {
        self.session.lock().clone()
    }
    fn desktop_allowed(&self, device: &str, _person: &str, bot: &str) -> bool {
        self.desktop.load(Ordering::SeqCst) && device == "mac" && bot == "bot"
    }
    fn is_live(&self, device: &str) -> bool {
        self.live.lock().contains(device)
    }
    fn present(&self, device: &str) -> bool {
        self.open.lock().as_ref().map_or_else(|| self.present.load(Ordering::SeqCst), |open| open.contains(device))
    }
    fn wake(&self, device: &str) {
        self.log.lock().push(format!("wake {device}"));
    }
    fn notify(&self, device: &str, message: Value, urgent: bool, expiration: u64) {
        self.log.lock().push(format!("notify {device} {} {urgent} {expiration}", message.text("t").unwrap_or_default()));
    }
    fn private_chat(&self, chat: Option<&str>, bot: Option<&str>, _person: &str) -> bool {
        self.private.load(Ordering::SeqCst) && chat == Some("chat") && bot.is_some()
    }
    fn bot_name(&self, _bot: &str) -> Option<String> {
        Some("Botty".into())
    }
}

struct World {
    host: Arc<Host>,
    link: Arc<DeviceTools>,
}

fn world(phones: Vec<Value>) -> World {
    let host = Arc::new(Host::default());
    host.private.store(true, Ordering::SeqCst);
    host.live.lock().extend(phones.iter().filter_map(|phone| phone.text("id").map(str::to_owned)));
    *host.phones.lock() = phones;
    let link = DeviceTools::new(host.clone(), None);
    World { host, link }
}

fn two_iphones() -> World {
    world(["one", "two"].iter().map(|id| json!({ "id": id, "name": id, "kind": "phone", "platform": "ios" })).collect())
}

fn ctx() -> DeviceCall {
    DeviceCall { bot_id: Some("bot".into()), chat_id: Some("chat".into()), attended: true, ..DeviceCall::default() }
}

fn all() -> Value {
    json!({ "reminders": "interact", "homekit": "interact" })
}

fn grant(world: &World, id: &str, ceiling: Value, overrides: Value) -> bk_base::Result<()> {
    world.link.set_sources(id, &ceiling, &json!({ "v": 2, "ceiling": ceiling.clone(), "overrides": overrides }))
}

fn home_access(world: &World, id: &str, level: &str, overrides: Value, v2: bool) {
    let ceiling = json!({ "homekit": level });
    world.link.set_sources(id, &ceiling, &json!({ "v": 2, "ceiling": ceiling.clone(), "overrides": overrides, "homekitV2": v2 })).expect("a grant");
}

fn names(world: &World, bot: Option<&str>) -> Vec<String> {
    world.link.tools(bot, "owner").iter().filter_map(|tool| tool.text("name").map(str::to_owned)).collect()
}

fn start(world: &World, name: &str, args: Value, call: DeviceCall) -> JoinHandle<bk_base::Result<Value>> {
    let link = world.link.clone();
    let name = name.to_owned();
    tokio::spawn(async move { link.call(&name, &args, call).await })
}

/// Lets a started call reach its wait (or fail), then returns the asks.
async fn asks_after(world: &World, call: &JoinHandle<bk_base::Result<Value>>) -> Vec<Value> {
    for _ in 0..50 {
        if world.link.waiting() > 0 || call.is_finished() {
            break;
        }
        tokio::task::yield_now().await;
    }
    world.link.asks()
}

async fn failure(call: JoinHandle<bk_base::Result<Value>>) -> String {
    call.await.expect("joined").expect_err("a failure").message().to_owned()
}

#[tokio::test]
async fn home_and_reminders_need_current_ios_policy() {
    let world = two_iphones();
    world.link.set_sources("one", &json!({ "reminders": "interact", "homekit": "interact", "calendar": "interact" }), &Value::Null).expect("legacy sources");
    assert!(!names(&world, None).iter().any(|name| name.contains("phone_home") || name.contains("phone_reminder")));
    for data in [json!({ "platform": "android" }), json!({ "platform": "ios", "kind": "gadget" })] {
        let mut phones = world.host.phones.lock();
        for (key, value) in data.as_object().expect("an object") {
            phones[1].as_object_mut().expect("an object").insert(key.clone(), value.clone());
        }
        drop(phones);
        let error = grant(&world, "two", all(), json!([])).expect_err("refused");
        assert!(error.message().contains("iPhone"), "{}", error.message());
    }
    grant(&world, "one", json!({ "reminders": "read" }), json!([])).expect("a grant");
    assert_eq!(names(&world, None), ["phone_reminder_lists", "phone_reminders", "phone_reminder_get"]);
    assert!(world.link.tools(None, "owner").iter().all(|tool| tool.at("readOnly") == &Value::Bool(true)));
}

#[tokio::test]
async fn an_explicit_iphone_is_never_substituted() {
    let world = two_iphones();
    grant(&world, "one", all(), json!([])).expect("a grant");
    grant(&world, "two", all(), json!([])).expect("a grant");
    for tool in world.link.tools(None, "owner") {
        assert!(tool.at("parameters").at("required").as_array().expect("required").iter().any(|name| name == "deviceId"));
    }
    assert!(failure(start(&world, "phone_reminders", json!({}), ctx())).await.contains("Choose"));
    let pending = start(&world, "phone_reminders", json!({ "deviceId": "two" }), ctx());
    let asks = asks_after(&world, &pending).await;
    assert_eq!(asks[0].text("deviceId"), Some("two"));
    let id = asks[0].at("id").clone();
    let wrong = world.link.answer("one", &id, &json!({ "ok": true, "result": {} })).expect_err("refused");
    assert!(wrong.message().contains("no longer open"));
    world.link.answer("two", &id, &json!({ "ok": true, "result": { "reminders": [], "deviceId": "wrong" } })).expect("answered");
    assert_eq!(pending.await.expect("joined").expect("a result"), json!({ "reminders": [], "deviceId": "two" }));
    assert!(world.link.answer("two", &id, &json!({ "ok": true, "result": {} })).is_err());
    world.host.live.lock().remove("two");
    assert!(failure(start(&world, "phone_reminders", json!({ "deviceId": "two" }), ctx())).await.contains("selected iPhone"));
    assert!(world.link.asks().is_empty());
}

#[tokio::test]
async fn a_denied_agent_or_missing_identity_cannot_reach_the_iphone() {
    let world = two_iphones();
    grant(&world, "one", all(), json!([{ "agent": "bot", "person": "owner", "source": "reminders", "choice": "off" }])).expect("a grant");
    assert!(!world.link.tools(Some("bot"), "owner").iter().any(|tool| tool.text("source") == Some("reminders")));
    assert!(failure(start(&world, "phone_reminders", json!({}), ctx())).await.contains("cannot use"));
    grant(&world, "one", all(), json!([])).expect("a grant");
    let home = json!({ "accessory": "Desk", "power": false });
    for call in [DeviceCall { bot_id: None, ..ctx() }, DeviceCall { chat_id: None, ..ctx() }, DeviceCall { attended: false, ..ctx() }] {
        assert!(failure(start(&world, "phone_home_control", home.clone(), call)).await.contains("private"));
    }
    let request = start(&world, "phone_reminder_create", json!({ "title": "Tea" }), ctx());
    let asks = asks_after(&world, &request).await;
    assert_eq!(asks[0].at("args").text("deviceId"), Some("one"));
    grant(&world, "one", json!({}), json!([])).expect("a grant");
    assert!(failure(request).await.to_lowercase().contains("access changed"));
    assert!(world.link.answer("one", &asks[0].at("id").clone(), &json!({ "ok": true, "result": {} })).is_err());
}

#[tokio::test]
async fn a_homekit_write_exports_nothing_but_its_status() {
    let world = two_iphones();
    grant(&world, "one", all(), json!([])).expect("a grant");
    let control = || start(&world, "phone_home_control", json!({ "accessory": "Desk", "power": false }), ctx());
    let first = control();
    let asks = asks_after(&world, &first).await;
    world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": { "status": "applied", "room": "private", "power": true } })).expect("answered");
    assert_eq!(first.await.expect("joined").expect("a result"), json!({ "status": "applied" }));
    let second = control();
    let asks = asks_after(&world, &second).await;
    world.link.answer("one", asks[0].at("id"), &json!({ "ok": false, "error": "private" })).expect("answered");
    assert!(!failure(second).await.contains("private"));
}

#[tokio::test]
async fn only_a_consenting_v2_phone_offers_discovery() {
    let world = two_iphones();
    grant(&world, "one", json!({ "homekit": "interact" }), json!([])).expect("a grant");
    assert_eq!(names(&world, None), ["phone_home_control"]);
    home_access(&world, "two", "read", json!([]), true);
    let tools = world.link.tools(Some("bot"), "owner");
    let list = tools.iter().find(|tool| tool.text("name") == Some("phone_home_list")).expect("listed");
    assert_eq!(list.at("parameters").at("properties").at("deviceId").at("enum"), &json!(["two"]));
    assert_eq!(list.at("readOnly"), &Value::Bool(true));
    assert!(!list.at("parameters").at("required").as_array().expect("required").iter().any(|name| name == "deviceId"));
    assert!(start(&world, "phone_home_list", json!({ "deviceId": "one" }), ctx()).await.expect("joined").is_err());
    let pending = start(&world, "phone_home_list", json!({}), ctx());
    let asks = asks_after(&world, &pending).await;
    assert_eq!(asks[0].at("args"), &json!({ "deviceId": "two" }));
    home_access(&world, "two", "read", json!([]), false);
    assert!(failure(pending).await.contains("changed"));
    assert_eq!(names(&world, None), ["phone_home_control"]);
    home_access(&world, "two", "interact", json!([]), true);
    let command = start(&world, "phone_home_run_scene", json!({ "homeId": "h", "sceneId": "evening" }), ctx());
    let _ = asks_after(&world, &command).await;
    home_access(&world, "two", "interact", json!([]), false);
    assert!(failure(command).await.contains("changed"));
    assert!(world.link.asks().is_empty());
}

fn service(name: &str, with_value: bool) -> Value {
    let mut characteristic =
        json!({ "id": "c", "type": "brightness", "readable": true, "writable": true, "action": "brightness", "unit": "%", "min": 0, "max": 100, "step": 1 });
    if with_value {
        characteristic.as_object_mut().expect("an object").insert("value".into(), json!(0));
    }
    let mut dirty = characteristic.clone();
    dirty.as_object_mut().expect("an object").insert("diagnostics".into(), json!("private"));
    json!({ "id": "s", "name": name, "type": "lightbulb", "characteristics": [dirty] })
}

#[tokio::test]
async fn a_bot_limited_to_read_gets_typed_data_only() {
    let world = two_iphones();
    home_access(&world, "one", "interact", json!([{ "person": "owner", "agent": "bot", "source": "homekit", "choice": "read" }]), true);
    let mut offered = names(&world, Some("bot"));
    offered.sort();
    assert_eq!(offered, ["phone_home_list", "phone_home_status"]);
    assert_eq!(world.link.tools(Some("other"), "owner").len(), 5);
    let scene = json!({ "homeId": "h", "sceneId": "evening" });
    let set = json!({ "homeId": "h", "accessoryId": "a", "serviceId": "s", "characteristicId": "c", "action": "brightness", "value": 0 });
    for (name, args) in [("phone_home_control", json!({ "accessory": "Desk", "power": true })), ("phone_home_run_scene", scene), ("phone_home_set", set)] {
        assert!(start(&world, name, args, ctx()).await.expect("joined").is_err(), "{name}");
    }
    for name in ["phone_home_list", "phone_home_status"] {
        for input in [json!({ "power": true }), json!({ "limit": 51 }), json!({ "offset": -1 }), json!({ "homeId": " " }), json!({ "accessoryId": 1 })] {
            assert!(start(&world, name, input, ctx()).await.expect("joined").is_err());
        }
        assert!(world.link.asks().is_empty());
        let read = start(&world, name, json!({ "homeId": "h", "limit": 1 }), ctx());
        let asks = asks_after(&world, &read).await;
        assert_eq!(asks[0].text("tool"), Some(name));
        let accessory = json!({ "id": "a", "roomId": "r", "name": "Lamp", "reachable": true, "services": [service("Lamp", name == "phone_home_status")], "serial": "private" });
        let home = json!({ "id": "h", "name": "Demo", "rooms": [{ "id": "r", "name": "Office" }], "scenes": [{ "id": "evening", "name": "Evening" }], "accessories": [accessory] });
        world
            .link
            .answer(
                "one",
                asks[0].at("id"),
                &json!({ "ok": true, "result": { "homes": [home.clone()], "nextOffset": 1, "deviceId": "wrong", "nativeError": "private" } }),
            )
            .expect("answered");
        let reply = read.await.expect("joined").expect("a reading");
        assert_eq!(reply.text("deviceId"), Some("one"));
        assert_eq!(reply.at("nextOffset"), &json!(1));
        let mut want = service("Lamp", name == "phone_home_status");
        want.as_object_mut().expect("an object").get_mut("characteristics").and_then(Value::as_array_mut).expect("a list")[0]
            .as_object_mut()
            .expect("an object")
            .shift_remove("diagnostics");
        let got =
            &reply.at("homes").as_array().expect("homes")[0].at("accessories").as_array().expect("accessories")[0].at("services").as_array().expect("services")
                [0];
        assert_eq!(got.at("characteristics"), want.at("characteristics"));
        assert!(!reply.to_string().contains("private"));
        for result in [
            json!({ "status": "applied" }),
            json!({ "homes": [{}] }),
            json!({ "homes": [{ "id": "other", "name": "Demo", "rooms": [], "scenes": [], "accessories": [] }] }),
        ] {
            let invalid = start(&world, name, json!({ "homeId": "h" }), ctx());
            let asks = asks_after(&world, &invalid).await;
            world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": result })).expect("answered");
            assert!(failure(invalid).await.contains("Apple Home"));
        }
    }
}

#[tokio::test]
async fn targeted_home_reads_omit_unrelated_rooms_and_scenes() {
    let world = two_iphones();
    home_access(&world, "one", "read", json!([]), true);
    let room = json!({ "id": "r", "name": "Study" });
    let home = json!({ "id": "h", "name": "Demo", "rooms": [room.clone(), { "id": "other", "name": "private" }], "scenes": [{ "id": "s", "name": "private" }], "accessories": [{ "id": "lamp", "name": "Desk", "roomId": "r", "reachable": true, "services": [] }] });
    let mut unrelated = home.clone();
    unrelated.as_object_mut().expect("an object").extend([("id".into(), json!("other")), ("name".into(), json!("private")), ("accessories".into(), json!([]))]);
    let read = |tool: &'static str, query: Value| {
        let (world, home, unrelated) = (&world, home.clone(), unrelated.clone());
        async move {
            let pending = start(world, tool, query, ctx());
            let asks = asks_after(world, &pending).await;
            world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": { "homes": [home, unrelated] } })).expect("answered");
            pending.await.expect("joined").expect("a reading")
        }
    };
    for tool in ["phone_home_list", "phone_home_status"] {
        for filter in [json!({ "roomId": "r" }), json!({ "accessoryId": "lamp" })] {
            let reply = read(tool, filter).await;
            let mut want = home.clone();
            want.as_object_mut().expect("an object").extend([("rooms".into(), json!([room.clone()])), ("scenes".into(), json!([]))]);
            assert_eq!(reply.at("homes"), &json!([want]));
        }
    }
    assert_eq!(read("phone_home_status", json!({})).await.at("homes").as_array().expect("homes")[0].at("scenes"), &json!([]));
    let listed = read("phone_home_list", json!({})).await;
    assert_eq!(listed.at("homes").as_array().map(Vec::len), Some(2));
}

#[tokio::test]
async fn home_writes_need_one_unambiguous_target() {
    let world = two_iphones();
    home_access(&world, "one", "interact", json!([]), true);
    let target = json!({ "homeId": "h", "accessoryId": "a", "serviceId": "s", "characteristicId": "c", "action": "brightness", "value": 0 });
    for patch in [
        json!({ "action": "unlock" }),
        json!({ "characteristicId": "" }),
        json!({ "value": false }),
        json!({ "value": 101 }),
        json!({ "action": "power", "value": 1 }),
    ] {
        let mut args = target.clone();
        args.as_object_mut().expect("an object").extend(patch.as_object().expect("an object").clone());
        assert!(start(&world, "phone_home_set", args, ctx()).await.expect("joined").is_err(), "{patch}");
    }
    assert!(start(&world, "phone_home_run_scene", json!({ "sceneId": "evening" }), ctx()).await.expect("joined").is_err());
    assert!(world.link.asks().is_empty());
    for (tool, args) in [("phone_home_run_scene", json!({ "homeId": "h", "sceneId": "evening" })), ("phone_home_set", target)] {
        let pending = start(&world, tool, args.clone(), ctx());
        let asks = asks_after(&world, &pending).await;
        let mut want = args;
        want.as_object_mut().expect("an object").insert("deviceId".into(), json!("one"));
        assert_eq!(asks[0].at("args"), &want);
        world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": { "status": "applied", "homes": ["private"] } })).expect("answered");
        assert_eq!(pending.await.expect("joined").expect("a result"), json!({ "status": "applied" }));
    }
}

#[tokio::test]
async fn a_pending_request_does_not_survive_an_owner_change_or_a_revoked_rule() {
    let world = two_iphones();
    home_access(&world, "one", "read", json!([]), true);
    let read = start(&world, "phone_home_status", json!({}), ctx());
    let asks = asks_after(&world, &read).await;
    world.host.phones.lock()[0].as_object_mut().expect("an object").insert("memberId".into(), json!("different"));
    world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": { "homes": [] } })).expect("answered");
    assert!(failure(read).await.contains("changed"));
    world.host.phones.lock()[0].as_object_mut().expect("an object").shift_remove("memberId");
    let pending = start(&world, "phone_home_list", json!({}), ctx());
    let _ = asks_after(&world, &pending).await;
    home_access(&world, "one", "read", json!([{ "person": "owner", "source": "homekit", "agent": "bot", "choice": "off" }]), true);
    assert!(failure(pending).await.contains("changed"));
    assert!(world.link.asks().is_empty());
}

#[tokio::test]
async fn a_bot_never_selects_a_denied_phone() {
    let world = two_iphones();
    home_access(&world, "one", "read", json!([{ "person": "owner", "source": "homekit", "agent": "bot", "choice": "off" }]), true);
    home_access(&world, "two", "read", json!([]), true);
    assert_eq!(world.link.tools(Some("bot"), "owner")[0].at("parameters").at("properties").at("deviceId").at("enum"), &json!(["two"]));
    assert!(start(&world, "phone_home_list", json!({ "deviceId": "one" }), ctx()).await.expect("joined").is_err());
    let pending = start(&world, "phone_home_list", json!({}), ctx());
    let asks = asks_after(&world, &pending).await;
    assert_eq!(asks[0].text("deviceId"), Some("two"));
    world.link.answer("two", asks[0].at("id"), &json!({ "ok": true, "result": { "homes": [] } })).expect("answered");
    assert_eq!(pending.await.expect("joined").expect("a reading").text("deviceId"), Some("two"));
}

#[tokio::test]
async fn an_invite_withdraws_a_pending_apple_ask() {
    let world = two_iphones();
    grant(&world, "one", all(), json!([])).expect("a grant");
    let request = start(&world, "phone_reminders", json!({}), ctx());
    let asks = asks_after(&world, &request).await;
    world.host.private.store(false, Ordering::SeqCst);
    assert!(world.link.asks().is_empty());
    assert!(failure(request).await.contains("private"));
    assert!(world.link.answer("one", asks[0].at("id"), &json!({ "ok": true, "result": {} })).is_err());
}

#[tokio::test]
async fn an_enrolled_desktop_cannot_offer_phone_tools_or_receive_an_ask() {
    let world = world(vec![json!({"id":"mac", "kind":"desktop", "memberId":"m_sam", "desktopEnrollment":true})]);
    let sources = json!({"calendar":"read"});
    assert!(world.link.set_sources("mac", &sources, &Value::Null).is_err());
    assert!(grant(&world, "mac", sources.clone(), json!([])).is_err());
    world.host.settings.lock().insert("mac".into(), sources);
    assert!(world.link.tools(Some("bot"), "m_sam").is_empty());
    let sam = DeviceCall { person: "m_sam".into(), ..ctx() };
    assert!(failure(start(&world, "phone_calendar_events", json!({}), sam)).await.contains("No phone allows"));
    assert!(world.link.asks().is_empty());
}

#[tokio::test]
async fn desktop_calendar_creation_belongs_to_one_live_session_person_and_authorized_bot() {
    const SAM: &str = "m_sam";
    const CREATE: &str = "phone_calendar_create_event";
    let world = world(vec![json!({"id":"mac","kind":"desktop","platform":"darwin","memberId":SAM})]);
    let grant = bk_base::uuid();
    let sources = |id: &str, bots: &[&str]| json!({"desktopCalendar":{"id":id,"bots":bots}});
    let register = || world.link.set_desktop("mac", SAM, &sources(&grant, &["bot"]));
    assert!(register().is_err()); // No authenticated session.
    *world.host.session.lock() = Some("original".into());
    assert!(register().is_err()); // No active enrollment or role grant.
    world.host.desktop.store(true, Ordering::SeqCst);
    assert!(world.link.set_desktop("mac", "owner", &sources(&grant, &["bot"])).is_err());
    assert!(world.link.set_desktop("mac", SAM, &sources(&grant, &["other"])).is_err());
    assert_eq!(register().unwrap(), json!({"desktopGrant":grant}));
    assert_eq!(world.link.desktop_calendar_bots("mac", SAM), ["bot"]);
    assert!(world.link.desktop_calendar_bots("mac", "owner").is_empty());
    assert!(world.host.settings.lock().is_empty());
    assert!(world.link.tools(Some("bot"), "owner").is_empty());
    assert!(world.link.tools(Some("other"), SAM).is_empty());
    let offered = world.link.tools(Some("bot"), SAM);
    assert_eq!(offered.len(), 1);
    assert!(offered[0].yes("desktopCalendar"));
    assert_eq!(offered[0].text("name"), Some(CREATE));
    assert_eq!(offered[0]["parameters"]["properties"]["deviceId"]["enum"], json!(["mac"]));
    let sam = DeviceCall { person: SAM.into(), ..ctx() };
    let mut args = json!({"title":"Test event","start":"2030-08-20T14:00:00Z","end":"2030-08-20T15:00:00Z"});
    let mut target = args.clone();
    target["deviceId"] = json!("mac");
    for bad in [DeviceCall { attended: false, ..sam.clone() }, DeviceCall { bot_id: Some("other".into()), ..sam.clone() }, ctx()] {
        assert!(world.link.call(CREATE, &target, bad).await.is_err());
    }
    assert!(world.link.call(CREATE, &args, sam.clone()).await.is_err());
    args["notes"] = json!("unrequested");
    args["deviceId"] = json!("mac");
    assert!(world.link.call(CREATE, &args, sam.clone()).await.is_err());
    let create = || start(&world, CREATE, target.clone(), sam.clone());
    let first = create();
    let asks = asks_after(&world, &first).await;
    let ask = &asks[0];
    assert_eq!(ask["desktopGrant"], grant);
    assert!(!ask.at("args").has("deviceId"));
    assert_eq!(ask.text("person"), Some(SAM));
    let review = json!({"review":grant});
    let reply = json!({"desktopGrant":grant,"ok":true,"result":{"created":true,"extra":"not returned"}});
    let answer = |value: &Value| world.link.desktop_answer("mac", SAM, &ask["id"], value);
    assert!(world.link.answer("mac", &ask["id"], &reply).is_err());
    assert!(answer(&reply).is_err());
    assert!(answer(&json!({"review":bk_base::uuid()})).is_err());
    *world.host.session.lock() = Some("other".into());
    assert!(answer(&review).is_err());
    *world.host.session.lock() = Some("original".into());
    assert_eq!(answer(&review).unwrap(), json!({"approved":true,"args":ask["args"],"botId":"bot"}));
    assert!(answer(&review).is_err());
    answer(&reply).unwrap();
    assert_eq!(first.await.unwrap().unwrap(), json!({"created":true}));
    assert!(answer(&reply).is_err());
    let private = create();
    let _ = asks_after(&world, &private).await;
    world.host.private.store(false, Ordering::SeqCst);
    assert!(world.link.asks().is_empty());
    assert!(failure(private).await.contains("changed"));
    world.host.private.store(true, Ordering::SeqCst);
    let pending = create();
    let _ = asks_after(&world, &pending).await;
    world.host.desktop.store(false, Ordering::SeqCst);
    assert!(world.link.desktop_calendar_bots("mac", SAM).is_empty());
    world.link.prune_desktops();
    assert!(failure(pending).await.contains("changed"));
    world.host.desktop.store(true, Ordering::SeqCst);
    assert!(world.link.tools(Some("bot"), SAM).is_empty());
    assert!(world.host.log.lock().is_empty());
}

#[tokio::test]
async fn desktop_calendar_expiry_never_redirects_to_the_phone() {
    let world = world(vec![json!({"id":"mac","kind":"desktop","platform":"darwin"}), json!({"id":"phone","kind":"phone"})]);
    *world.host.session.lock() = Some("live".into());
    world.host.desktop.store(true, Ordering::SeqCst);
    world.link.set_sources("phone", &json!({"calendar":"interact"}), &Value::Null).unwrap();
    let grant = bk_base::uuid();
    world.link.set_desktop("mac", "owner", &json!({"desktopCalendar":{"id":grant,"bots":["bot"]}})).unwrap();
    world.link.set_desktop("mac", "owner", &json!({"desktopCalendar":{"id":bk_base::uuid(),"bots":[]}})).unwrap();
    let name = "phone_calendar_create_event";
    let offered = world.link.tools(Some("bot"), "owner");
    let schema = offered.iter().find(|tool| tool.text("name") == Some(name)).unwrap();
    assert_eq!(schema["parameters"]["properties"]["deviceId"]["enum"], json!(["phone", "mac"]));
    let mut args = json!({"deviceId":"mac","title":"Test","start":"2030-08-20T14:00:00Z","end":"2030-08-20T15:00:00Z"});
    let pending = start(&world, name, args.clone(), ctx());
    let asks = asks_after(&world, &pending).await;
    world.link.end_desktop("stale", "mac");
    assert_eq!(world.link.waiting(), 1);
    world.link.end_desktop("live", "mac");
    assert!(failure(pending).await.contains("changed"));
    assert!(world.link.desktop_answer("mac", "owner", &asks[0]["id"], &json!({"review":grant})).is_err());
    assert!(world.link.call(name, &args, ctx()).await.is_err());
    assert!(world.link.asks().is_empty());
    args["deviceId"] = json!("phone");
    let phone = start(&world, name, args, ctx());
    let asks = asks_after(&world, &phone).await;
    assert_eq!(asks[0].text("deviceId"), Some("phone"));
    assert!(!asks[0].at("args").has("deviceId"));
    world.link.answer("phone", &asks[0]["id"], &json!({"ok":true,"result":{"id":"event"}})).unwrap();
    assert_eq!(phone.await.unwrap().unwrap(), json!({"id":"event"}));
}

#[tokio::test]
async fn a_members_turn_reaches_only_that_members_phone() {
    let world = world(vec![
        json!({ "id": "own", "name": "Owner phone", "kind": "phone", "platform": "ios" }),
        json!({ "id": "sam", "name": "Sam's phone", "kind": "phone", "platform": "ios", "memberId": "m_sam" }),
    ]);
    for id in ["own", "sam"] {
        world.host.settings.lock().insert(id.into(), json!({ "calendar": "read" }));
    }
    world.host.present.store(true, Ordering::SeqCst);
    assert!(world.link.tools(Some("bot"), "m_sam").iter().any(|tool| tool.text("name") == Some("phone_calendar_events")));
    assert!(world.link.tools(Some("bot"), "m_other").is_empty());
    let args = json!({ "from": "2026-12-18", "to": "2026-12-19" });
    let sam = DeviceCall { person: "m_sam".into(), ..ctx() };
    let call = start(&world, "phone_calendar_events", args.clone(), sam.clone());
    let asks = asks_after(&world, &call).await;
    assert_eq!((asks[0].text("deviceId"), asks[0].text("person")), (Some("sam"), Some("m_sam")));
    assert!(world.link.answer("own", asks[0].at("id"), &json!({ "ok": true, "result": [] })).is_err());
    world.link.answer("sam", asks[0].at("id"), &json!({ "ok": true, "result": [] })).expect("answered");
    call.await.expect("joined").expect("a result");
    world.host.settings.lock().insert("sam".into(), json!({}));
    assert!(failure(start(&world, "phone_calendar_events", args.clone(), sam)).await.contains("No phone allows"));
    let own = start(&world, "phone_calendar_events", args, ctx());
    let asks = asks_after(&world, &own).await;
    assert_eq!(asks.last().and_then(|ask| ask.text("deviceId")), Some("own"));
    own.abort();
    world.link.set_sources("sam", &json!({ "alarms": "read" }), &Value::Null).expect("a phone may share alarms");
    world.host.phones.lock().push(json!({ "id": "gadget", "kind": "gadget" }));
    assert!(world.link.set_sources("gadget", &json!({ "alarms": "read" }), &Value::Null).expect_err("refused").message().contains("phone"));
}

#[tokio::test(start_paused = true)]
async fn a_phone_that_sleeps_is_woken_then_told_and_the_wait_ends() {
    let world = world(vec![json!({ "id": "p", "name": "P", "kind": "phone", "platform": "android" })]);
    world.host.settings.lock().insert("p".into(), json!({ "calendar": "read" }));
    let call = start(&world, "phone_calendar_events", json!({ "from": "2026-12-18", "to": "2026-12-19" }), ctx());
    tokio::time::sleep(Duration::from_millis(1)).await;
    assert_eq!(world.host.log.lock().clone(), ["wake p"]);
    tokio::time::sleep(Duration::from_millis(9_000)).await;
    assert_eq!(world.host.log.lock().clone(), ["wake p", "notify p Botty is waiting on your phone true 120"]);
    tokio::time::sleep(Duration::from_millis(36_100)).await;
    assert!(failure(call).await.starts_with("The phone didn't answer."));
    assert_eq!(world.link.waiting(), 0);
}

#[tokio::test]
async fn stopping_and_closing_end_the_wait() {
    let world = world(vec![json!({ "id": "p", "name": "P", "kind": "phone", "platform": "android" })]);
    world.host.settings.lock().insert("p".into(), json!({ "calendar": "read" }));
    world.host.present.store(true, Ordering::SeqCst);
    let cancel = tokio_util::sync::CancellationToken::new();
    let stopped = start(&world, "phone_calendar_events", json!({}), DeviceCall { cancel: Some(cancel.clone()), ..ctx() });
    let _ = asks_after(&world, &stopped).await;
    cancel.cancel();
    assert_eq!(failure(stopped).await, "Stopped.");
    let closing = start(&world, "phone_calendar_events", json!({}), ctx());
    let _ = asks_after(&world, &closing).await;
    world.link.dispose();
    assert_eq!(failure(closing).await, "Botkins is closing.");
    let early = tokio_util::sync::CancellationToken::new();
    early.cancel();
    assert_eq!(failure(start(&world, "phone_calendar_events", json!({}), DeviceCall { cancel: Some(early), ..ctx() })).await, "Stopped.");
    let removed = start(&world, "phone_calendar_events", json!({}), ctx());
    let _ = asks_after(&world, &removed).await;
    world.link.forget("p");
    assert_eq!(failure(removed).await, "That phone was removed.");
    for bad in [json!([]), json!(null), json!("x")] {
        assert_eq!(failure(start(&world, "phone_calendar_events", bad, ctx())).await, "The arguments must be an object.");
    }
    assert_eq!(failure(start(&world, "phone_nope", json!({}), ctx())).await, "There is no phone tool named phone_nope.");
}

#[tokio::test]
async fn alarms_are_checked_before_and_after_the_phone() {
    use bk_linkextras::{alarm_id, alarm_time};
    let world = world(vec![json!({ "id": "p", "name": "P", "kind": "phone", "platform": "android" })]);
    world.link.set_sources("p", &json!({ "alarms": "interact" }), &Value::Null).expect("alarms");
    for (args, sentence) in [
        (json!({ "title": " ", "at": "2099-01-01T00:00:00Z" }), "Give the alarm a title of 1 to 120 characters."),
        (json!({ "title": "Tea", "at": "2020-01-01T00:00:00Z" }), "Give a future ISO date and time with Z or an explicit offset."),
        (json!({ "title": "Tea", "at": "2099-01-01T00:00:00" }), "Give a future ISO date and time with Z or an explicit offset."),
        (json!({ "title": "Tea", "at": "2099-01-01T00:00:00Z", "extra": 1 }), "Unknown phone alarm argument."),
        (
            json!({ "title": "Tea", "at": "2099-01-01T00:00:00Z", "deviceId": "q" }),
            "Connect the selected phone and allow Alarms in Botkins under Device access.",
        ),
    ] {
        assert_eq!(failure(start(&world, "phone_alarm_create", args, ctx())).await, sentence);
    }
    let at = "2099-01-01T00:00:00Z";
    let ms = alarm_time(&json!(at)).expect("a time");
    let call = start(&world, "phone_alarm_create", json!({ "title": "  Tea ", "at": at }), ctx());
    let asks = asks_after(&world, &call).await;
    assert_eq!(asks[0].at("args"), &json!({ "deviceId": "p", "title": "Tea", "at": at }));
    let wrong = json!({ "ok": true, "result": { "id": "00000000-0000-8000-8000-000000000000", "title": "Tea", "at": ms } });
    world.link.answer("p", asks[0].at("id"), &wrong).expect("answered");
    assert!(failure(call).await.starts_with("The phone didn't confirm the alarm request."));
    let call = start(&world, "phone_alarm_create", json!({ "title": "Tea", "at": at }), ctx());
    let asks = asks_after(&world, &call).await;
    let id = alarm_id("p", "Tea", ms);
    world.link.answer("p", asks[0].at("id"), &json!({ "ok": true, "result": { "id": id.clone(), "title": "Tea", "at": ms } })).expect("answered");
    assert_eq!(call.await.expect("joined").expect("a result"), json!({ "id": id.clone(), "title": "Tea", "at": ms, "deviceId": "p" }));
    let cancel = start(&world, "phone_alarm_cancel", json!({ "id": id.to_uppercase() }), ctx());
    let asks = asks_after(&world, &cancel).await;
    assert_eq!(asks[0].at("args").text("id"), Some(id.as_str()));
    world.link.set_sources("p", &json!({ "alarms": "read" }), &Value::Null).expect("alarms");
    assert_eq!(failure(cancel).await, "Alarm access was withdrawn on this phone.");
}

#[tokio::test]
async fn draft_events_recheck_the_private_chat_bot_and_target_phone() {
    for (source, tool) in [("mail", "phone_mail_compose"), ("messages", "phone_messages_compose")] {
        let world = world(vec![
            json!({"id":"other","kind":"phone","platform":"ios","memberId":"m_lee"}),
            json!({"id":"selected","kind":"phone","platform":"ios","memberId":"m_sam"}),
        ]);
        let switches = json!({(source):"interact"});
        let limits = json!([{"agent":"excluded","person":"m_sam","source":source,"choice":"off"}]);
        for id in ["selected", "other"] {
            grant(&world, id, switches.clone(), limits.clone()).unwrap();
        }
        let context = DeviceCall { person: "m_sam".into(), ..ctx() };
        let args = if source == "mail" { json!({"to":["test@example.invalid"],"subject":"Sample","body":"Sample"}) } else { json!({"body":"Sample"}) };
        assert!(world.link.tools(Some("excluded"), "m_sam").is_empty());
        assert!(world.link.tools(Some("bot"), "owner").is_empty());
        assert_eq!(world.link.tools(Some("bot"), "m_sam")[0]["name"], tool);
        let open = |who| start(&world, tool, args.clone(), who);
        for denied in [DeviceCall { attended: false, ..context.clone() }, DeviceCall { bot_id: Some("excluded".into()), ..context.clone() }] {
            let pending = open(denied);
            assert!(asks_after(&world, &pending).await.is_empty());
            assert!(pending.await.unwrap().is_err());
        }
        let pending = open(context.clone());
        let ask = asks_after(&world, &pending).await.pop().unwrap();
        assert_eq!(ask["deviceId"], "selected");
        let answer = json!({"ok":true,"result":{"status":"cancelled"}});
        assert!(world.link.answer("other", &ask["id"], &answer).is_err());
        world.host.private.store(false, Ordering::SeqCst);
        world.link.answer("selected", &ask["id"], &answer).unwrap();
        assert!(pending.await.unwrap().is_err());
        world.host.private.store(true, Ordering::SeqCst);
        let pending = open(context.clone());
        let ask = asks_after(&world, &pending).await.pop().unwrap();
        world.host.live.lock().remove("selected");
        assert!(world.link.asks().is_empty());
        assert!(world.link.answer("selected", &ask["id"], &answer).is_err());
        assert!(pending.await.unwrap().is_err());
        world.host.live.lock().insert("selected".into());
        let pending = open(context.clone());
        let ask = asks_after(&world, &pending).await.pop().unwrap();
        grant(&world, "selected", json!({}), json!([])).unwrap();
        assert!(world.link.asks().is_empty());
        assert!(world.link.answer("selected", &ask["id"], &answer).is_err());
        assert!(pending.await.unwrap().is_err());
    }
}

#[tokio::test]
async fn draft_events_never_guess_between_two_active_mail_phones() {
    let world = two_iphones();
    for id in ["one", "two"] {
        grant(&world, id, json!({"mail":"interact"}), json!([])).unwrap();
    }
    let draft = || start(&world, "phone_mail_compose", json!({"subject":"Sample"}), ctx());
    *world.host.open.lock() = Some(HashSet::from(["one".to_owned(), "two".to_owned()]));
    assert!(failure(draft()).await.contains("Several connected phones"));
    *world.host.open.lock() = Some(HashSet::from(["two".to_owned()]));
    let pending = draft();
    let ask = asks_after(&world, &pending).await.pop().unwrap();
    assert_eq!(ask["deviceId"], "two");
    world.link.answer("two", &ask["id"], &json!({"ok":true,"result":{"status":"cancelled"}})).unwrap();
    assert!(pending.await.unwrap().is_ok());
}

/// An old iPhone stays paired, with all it allowed, after its person moved to a new one.
#[tokio::test]
async fn a_text_goes_to_the_iphone_in_use_and_an_old_one_is_no_obstacle() {
    let world = two_iphones();
    for id in ["one", "two"] {
        grant(&world, id, json!({ "messages": "interact" }), json!([])).expect("a grant");
    }
    let text = || start(&world, "phone_messages_compose", json!({ "body": "Hi" }), ctx());

    // Only the new one is connected.
    world.host.live.lock().remove("one");
    let call = text();
    let asks = asks_after(&world, &call).await;
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0].text("deviceId"), Some("two"));
    call.abort();

    // Both are: the one with Botkins open, and none when that doesn't tell.
    let world = two_iphones();
    for id in ["one", "two"] {
        grant(&world, id, json!({ "messages": "interact" }), json!([])).expect("a grant");
    }
    let text = || start(&world, "phone_messages_compose", json!({ "body": "Hi" }), ctx());
    *world.host.open.lock() = Some(HashSet::from(["one".to_owned()]));
    let call = text();
    assert_eq!(asks_after(&world, &call).await[0].text("deviceId"), Some("one"));
    call.abort();
    *world.host.open.lock() = Some(HashSet::from(["one".to_owned(), "two".to_owned()]));
    assert!(failure(text()).await.starts_with("Several connected iPhones allow Messages."));

    // Neither is connected.
    world.host.live.lock().clear();
    assert!(failure(text()).await.starts_with("No iPhone that allows Messages is connected."));

    // Not a chat that someone reads.
    let call = start(&world, "phone_messages_compose", json!({ "body": "Hi" }), DeviceCall { attended: false, ..ctx() });
    assert_eq!(failure(call).await, "Use this iPhone tool in a private chat.");
}

#[tokio::test]
async fn agenda_pages_stay_on_one_current_phone_and_never_send_another_alert() {
    let world = two_iphones();
    let advertise = |id: &str, modern: bool| {
        world.link.set_sources(id, &json!({}), &json!({"v":2,"ceiling":{"calendar":"read"},"calendarAgenda":modern,"overrides":[]})).unwrap();
    };
    let shown = || world.link.tools(Some("bot"), "owner").into_iter().find(|tool| tool.at("name") == "phone_calendar_events").unwrap();
    advertise("one", false);
    assert!(shown()["parameters"]["properties"].get("view").is_none());
    assert!(shown().get("coverageDevice").is_none());
    assert_eq!(shown()["legacyAgenda"], true);
    advertise("one", true);
    if bk_base::experiments::enabled("agenda") {
        assert_eq!(shown()["agendaDevice"], "one");
        assert!(shown()["parameters"]["properties"].get("view").is_some());
    } else {
        assert_eq!(shown()["coverageDevice"], "one");
        assert!(shown().get("agendaDevice").is_none());
        assert!(shown().get("legacyAgenda").is_none());
        assert!(shown()["parameters"]["properties"].get("view").is_none());
    }
    advertise("two", true);
    let context = || DeviceCall { agenda: Some(json!({"deviceId":"two","scope":"q","at":1234})), ..ctx() };
    let page = json!({"day":"tomorrow","cursor":"next"});
    let read = start(&world, "phone_calendar_events", page.clone(), context());
    let asks = asks_after(&world, &read).await;
    assert_eq!(asks.len(), 1);
    assert_eq!(asks[0]["deviceId"], "two");
    assert_eq!(asks[0]["agenda"], json!({"scope":"q","at":1234}));
    assert_eq!(asks[0]["args"], page);
    assert!(world.host.log.lock().is_empty());
    world.link.answer("two", &asks[0]["id"], &json!({"ok":true,"result":{"events":[]}})).unwrap();
    read.await.unwrap().unwrap();
    advertise("two", false);
    assert!(failure(start(&world, "phone_calendar_events", page.clone(), context())).await.contains("changed"));
    assert!(failure(start(&world, "phone_calendar_events", page, ctx())).await.contains("start"));
    assert!(world.link.asks().is_empty());
}

#[tokio::test]
async fn only_the_current_home_acknowledgment_can_settle_an_exact_action() {
    let world = two_iphones();
    let grant = json!({"v":2,"ceiling":{"homekit":"interact"},"overrides":[],"homekitV2":true,"homeReadback":true});
    world.link.set_sources("one", &json!({"homekit":"interact"}), &grant).unwrap();
    let args = json!({"homeId":"h","accessoryId":"a","serviceId":"s","characteristicId":"c","action":"power","value":false});
    let trial = bk_base::experiments::enabled("verified-home");
    let mut old = Value::Null;
    for i in 0..3 {
        let pending = start(&world, "phone_home_set", args.clone(), ctx());
        let asks = asks_after(&world, &pending).await;
        let ask = &asks[0];
        let check = ask.at("homeCheck").clone();
        assert_eq!(check.is_string(), trial);
        assert!(!ask.at("args").has("homeCheck"));
        let mut reply = json!({"ok":true,"result":{"status":"applied","private":"never shared"}});
        if i > 0 {
            reply["homeCheck"] = if i == 1 { old.clone() } else { check.clone() };
        }
        world.link.answer("one", ask.at("id"), &reply).expect("answer the pending call");
        let result = pending.await.unwrap();
        if trial && i < 2 {
            assert!(result.is_err())
        } else {
            assert_eq!(result.unwrap(), json!({"status":"applied"}))
        }
        old = check;
        assert!(world.link.answer("one", ask.at("id"), &reply).is_err());
    }
}
