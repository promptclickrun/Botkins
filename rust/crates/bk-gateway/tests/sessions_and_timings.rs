//! The registries the gateway and the harness share: sessions (`harness/botkins-sessions.mjs`) and timing hooks
//! (`harness/botkins-timing.mjs`). The frame rules replay golden vectors; the rest follow the classes' own code.
mod common;

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use bk_gateway::{
    BotkinsSessions, BotkinsTimings, SessionRoute,
    sessions::{default_route, track_generation},
    timing::{Timing, TimingHook},
};
use common::{golden, recorded};
use serde_json::json;

fn route(connection: &str, owner: Option<u64>) -> SessionRoute {
    SessionRoute { connection: connection.to_owned(), owner, ..SessionRoute::default() }
}

#[test]
fn frames_that_end_steering() {
    for case in golden("sessions-frames") {
        let sessions = BotkinsSessions::default();
        sessions.set("s", route("claude", None));
        let session = sessions.get("s").expect("the session");
        let (_generation, mut observe) = track_generation(&session);
        let event = recorded(&case["event"]);
        // A falsy frame (`undefined`, `null`, 0, "") is a frame with nothing in it.
        let empty = event.is_null() || event == json!(0) || event == json!("");
        observe(if empty { None } else { Some(&event) });
        assert_eq!(session.hold().is_some(), case["steerable"] == true, "case {case}");
    }
}

#[test]
fn registry() {
    let sessions = BotkinsSessions::default();
    sessions.set("", route("claude", None));
    assert!(sessions.get("").is_none(), "an empty id registers nothing");
    sessions.set("a", route("claude", Some(1)));
    assert_eq!(sessions.get("a").map(|session| session.route.connection.clone()).as_deref(), Some("claude"));
    // A newer session took the id: the older owner may not remove it.
    sessions.set("a", route("copilot", Some(2)));
    sessions.delete("a", Some(1));
    assert_eq!(sessions.get("a").map(|session| session.route.connection.clone()).as_deref(), Some("copilot"));
    sessions.delete("a", Some(2));
    assert!(sessions.get("a").is_none());
    sessions.set("b", route("claude", Some(1)));
    sessions.delete("b", None);
    assert!(sessions.get("b").is_none(), "no owner removes any entry");
    sessions.set("c", route("claude", None));
    sessions.set("d", route("claude", None));
    sessions.clear();
    assert!(sessions.get("c").is_none() && sessions.get("d").is_none());
}

#[test]
fn routes_of_a_session() {
    assert_eq!(default_route("chatgpt").as_deref(), Some("/chatgpt"));
    assert_eq!(default_route("openrouter").as_deref(), Some("/key/openrouter"));
    assert_eq!(default_route("foundry").as_deref(), Some("/key/foundry"));
    assert_eq!(default_route("other"), None);
    let plain = route("claude", None);
    assert_eq!(plain.route_for("claude").as_deref(), Some("/claude"));
    assert_eq!(plain.route_for("copilot"), None);
    let mut own = route("claude", None);
    own.routes.insert("claude".to_owned(), "/claude/s/chat1".to_owned());
    assert_eq!(own.route_for("claude").as_deref(), Some("/claude/s/chat1"));
    assert_eq!(own.route_for("copilot"), None, "with routes of its own, only they count");
}

#[test]
fn a_newer_response_replaces_the_older() {
    let sessions = BotkinsSessions::default();
    sessions.set("s", route("claude", None));
    let session = sessions.get("s").expect("the session");
    let (older, mut older_observe) = track_generation(&session);
    let (_newer, _) = track_generation(&session);
    assert!(older.hold().is_none(), "the older response is no longer the session's");
    older_observe(None);
    assert!(session.hold().is_some(), "an old response's frames do not touch the newer one");
}

#[test]
fn timings() {
    let timings = BotkinsTimings::default();
    let seen = Arc::new(AtomicUsize::new(0));
    let counter = seen.clone();
    let first: TimingHook = Arc::new(move |_: Timing| {
        counter.fetch_add(1, Ordering::SeqCst);
    });
    let second: TimingHook = Arc::new(|_: Timing| {});
    timings.set("b", first.clone());
    (timings.get("b").expect("the hook"))(Timing::Request(1));
    assert_eq!(seen.load(Ordering::SeqCst), 1);
    // Only the hook that is still the session's takes itself away.
    timings.set("b", second.clone());
    timings.delete("b", Some(&first));
    assert!(timings.get("b").is_some());
    timings.delete("b", Some(&second));
    assert!(timings.get("b").is_none());
    timings.set("b", first);
    timings.delete("b", None);
    assert!(timings.get("b").is_none());

    timings.set_retention("", "long");
    assert_eq!(timings.get_retention(""), None, "no bridge, nothing stored");
    timings.set_retention("b", "long");
    assert_eq!(timings.get_retention("b").as_deref(), Some("long"));
    timings.delete_retention("b");
    assert_eq!(timings.get_retention("b"), None);
    timings.set_retention("b", "short");
    timings.set("b", second);
    timings.clear();
    assert!(timings.get("b").is_none() && timings.get_retention("b").is_none());
}
