//! The calls these features answer, put in a host and called as a window and a paired device call them.

mod common;

use std::sync::Arc;

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Device, Registry};
use bk_linkextras::{Extras, install};
use common::World;
use tokio_util::sync::CancellationToken;

fn host() -> (World, Arc<Extras>) {
    let world = World::new();
    let mut registry = Registry::default();
    let extras = install(&world.ws, &mut registry);
    world.ws.set_registry(registry);
    (world, extras)
}

fn caller(person: &str, device: Option<&str>) -> Caller {
    Caller { person: person.into(), device: device.map(|id| Device { id: id.into(), kind: "phone".into() }) }
}

async fn call(world: &World, who: Caller, method: &str, args: Vec<Value>) -> Result<Value, String> {
    let call = Call { ws: world.ws.clone(), method: method.into(), args: Args(args), caller: who, cancel: CancellationToken::new() };
    world.ws.call(call).await.map_err(|error| error.message().to_owned())
}

/// A team whose members may see chats and bots, with the chats each was invited to.
fn team(members: &[(&str, &str)], invited: Value) -> Value {
    json!({
        "members": members.iter().map(|(id, name)| json!({ "id": id, "name": name, "groupId": "g" })).collect::<Vec<_>>(),
        "groups": [{ "id": "g", "roleId": "r" }],
        "roles": [{ "id": "r", "bots": "all", "perms": { "agents": ["view"], "chats": ["view"] } }],
        "chats": invited,
    })
}

fn chat(id: &str, by: Option<&str>, messages: &[(&str, &str)]) -> Value {
    let mut chat = json!({ "id": id, "botId": "b1", "title": format!("Chat {id}"), "time": 1_700_000_000_000i64, "messages": messages.iter().enumerate().map(|(n, (role, text))| json!({ "role": role, "text": text, "time": 1_700_000_000_000i64 + n as i64 })).collect::<Vec<_>>() });
    if let Some(by) = by {
        chat["createdBy"] = json!(by);
    }
    chat
}

#[tokio::test]
async fn sections_and_pins_are_the_callers_own() {
    let (world, _extras) = host();
    world.chats(&[chat("c1", None, &[("user", "hello")]), chat("c2", Some("m1"), &[("user", "hi")])]);
    world.ws.set_team(team(&[("m1", "Ana")], json!({})));
    let owner = || caller("owner", None);
    let member = || caller("m1", Some("d1"));
    let id = call(&world, owner(), "link.chats.addSection", vec![json!("Work")]).await.expect("added");
    let id = id.as_str().expect("an id").to_owned();
    assert_eq!(call(&world, owner(), "link.chats.setSection", vec![json!("c1"), json!(id)]).await.expect("set"), json!(null));
    // The member has sections of their own, and may not file the owner's chat.
    assert!(!call(&world, member(), "link.chats.setSection", vec![json!("c1"), json!(id)]).await.expect_err("refused").is_empty());
    let own = call(&world, member(), "link.chats.addSection", vec![json!("Mine")]).await.expect("added").as_str().expect("an id").to_owned();
    call(&world, member(), "link.chats.setSection", vec![json!("c2"), json!(own)]).await.expect("filed");
    let team = world.ws.team();
    assert_eq!(team.at("views").at("owner").at("chatSections").at("of").at("c1"), &json!(id));
    assert_eq!(team.at("views").at("m1").at("chatSections").at("of").at("c2"), &json!(own));
    assert!(!team.at("views").at("owner").at("chatSections").at("of").has("c2"));
    // The window reads the owner's list.
    let shown = world.ws.registry().shown().iter().find(|shown| shown.name == "chatSections").expect("a field").clone();
    let list = (shown.make)(&world.ws, &world.ws.read());
    assert_eq!(list.as_array().map(Vec::len), Some(1));
    assert_eq!(list[0].text("name"), Some("Work"));
    // A pin.
    let pinned = call(&world, owner(), "link.chats.setMessagePin", vec![json!("c1"), json!(0), json!(true)]).await;
    assert!(pinned.is_ok(), "{pinned:?}");
}

#[tokio::test]
async fn typing_is_shown_for_people_in_the_chat() {
    let (world, extras) = host();
    world.chats(&[chat("c1", None, &[("user", "hello")])]);
    world.ws.set_team(team(&[("m1", "Ana"), ("m2", "Bo")], json!({ "c1": ["m1"] })));
    call_typing(&world, "m1", "d1", "c1", json!(true)).await;
    call_typing(&world, "m2", "d2", "c1", json!(true)).await;
    call_typing(&world, "m1", "d3", "nope", json!(true)).await;
    call_typing(&world, "m1", "d3", "", json!(true)).await;
    let shown = extras.typing_snapshot(&world.ws);
    assert_eq!(shown, json!({ "c1": [{ "id": "m1", "name": "Ana" }] }), "Bo is not in the chat, and a chat that isn't there has nobody");
    call_typing(&world, "owner", "", "c1", json!("yes")).await;
    assert_eq!(extras.typing_snapshot(&world.ws), shown, "only `true` is typing");
    call_typing(&world, "m1", "d1", "c1", json!(false)).await;
    assert_eq!(extras.typing_snapshot(&world.ws), json!({}));
    extras.typing.dispose();
}

async fn call_typing(world: &World, who: &str, device: &str, chat: &str, active: Value) {
    let device = (!device.is_empty()).then_some(device);
    assert_eq!(call(world, caller(who, device), "link.chat.typing", vec![json!(chat), active]).await, Ok(Value::Null));
}

#[tokio::test]
async fn a_transcript_is_for_the_person_who_may_read_it() {
    let (world, _extras) = host();
    world.chats(&[
        chat("c1", None, &[("user", "Plan it."), ("assistant", "Done.")]),
        chat("c2", Some("m1"), &[("user", "Mine."), ("assistant", "Yes.")]),
        json!({ "id": "t1", "botId": "b1", "temporary": true, "messages": [] }),
    ]);
    world.ws.set_team(team(&[("m1", "Ana"), ("m2", "Bo")], json!({})));
    let options = json!({ "format": "md" });
    // The owner's window and a device of the owner.
    let here = call(&world, caller("owner", None), "exportChatHere", vec![json!("c1"), options.clone()]).await.expect("exported");
    assert!(here.text("name").is_some_and(|name| name.starts_with("chat-c1") || name.ends_with(".md")), "{here}");
    assert!(here.text("text").is_some_and(|text| text.contains("Plan it.") && text.contains("Done.")));
    let sent = call(&world, caller("owner", Some("d0")), "exportChatText", vec![json!("c1"), options.clone()]).await.expect("exported");
    assert_eq!(sent, here);
    // A member reads a chat of theirs, not the owner's, and a device can't name another person.
    assert!(call(&world, caller("m1", Some("d1")), "exportChatText", vec![json!("c2"), options.clone()]).await.is_ok());
    assert_eq!(
        call(&world, caller("m1", Some("d1")), "exportChatText", vec![json!("c1"), options.clone()]).await,
        Err("That chat belongs to the owner or another member.".into())
    );
    assert_eq!(
        call(&world, caller("m2", Some("d2")), "exportChatText", vec![json!("c2"), options.clone(), json!("owner")]).await,
        Err("That chat belongs to the owner or another member.".into())
    );
    // The window may look as another person.
    assert_eq!(call(&world, caller("owner", None), "exportChatHere", vec![json!("c2"), options.clone(), json!("m2")]).await.map(|_| ()), Ok(()));
    // Chats that aren't there, and options that aren't.
    for id in [json!("t1"), json!("zz"), json!(7), Value::Null] {
        assert_eq!(call(&world, caller("owner", None), "exportChatText", vec![id, options.clone()]).await, Err("This chat no longer exists.".into()));
    }
    let bad = call(&world, caller("owner", None), "exportChatText", vec![json!("c1"), json!({ "format": "pdf" })]).await;
    assert!(bad.is_err(), "{bad:?}");
}

#[tokio::test]
async fn a_transcript_over_four_megabytes_is_not_sent_in_one_piece() {
    let (world, _extras) = host();
    let big = "x".repeat(1_000_000);
    world.chats(&[chat("c1", None, &[("user", &big), ("assistant", &big), ("user", &big), ("assistant", &big), ("user", &big)])]);
    let options = json!({ "format": "csv" });
    let error = call(&world, caller("owner", Some("d0")), "exportChatText", vec![json!("c1"), options.clone()]).await.expect_err("too large");
    assert!(error.starts_with("That file is 5 MB, and at most 4 MB can be sent in one piece."), "{error}");
    assert!(error.ends_with("Export less at once, or export it on the computer itself."));
    // The computer's own window has no limit.
    let here = call(&world, caller("owner", None), "exportChatHere", vec![json!("c1"), options]).await.expect("exported");
    assert!(here.text("text").is_some_and(|text| text.len() > 5_000_000));
}

#[tokio::test]
async fn a_device_sends_a_file_and_the_window_cannot() {
    let (world, extras) = host();
    let part = json!({ "name": "note.txt", "data": STANDARD.encode("hello") });
    let refused = call(&world, caller("owner", None), "link.upload", vec![part.clone()]).await;
    assert_eq!(refused, Err("That file can't be sent.".into()));
    let answer = call(&world, caller("owner", Some("phone1")), "link.upload", vec![part]).await;
    assert!(answer.is_ok(), "{answer:?}");
    let path = answer.expect("answered").text("path").map(str::to_owned).expect("a path");
    assert_eq!(std::fs::read_to_string(&path).expect("the file"), "hello");
    assert!(path.starts_with(world.ws.dir().to_str().expect("text")));
    extras.forget_device("phone1");
}
