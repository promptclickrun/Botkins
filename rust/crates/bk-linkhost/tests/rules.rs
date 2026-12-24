//! The rules of who may do what live in `bk-team`; what this crate owes them is that it asks them every time, never reads a device as more
//! than it is, and never lets a key or a code out. Each test here is one of those promises.

mod common;

use std::sync::{Arc, Once};

use bk_base::{Json, JsonMut, Value, json};
use bk_credentials::keystore::KeyStore;
use bk_linkhost::{host::LinkEvent, store::NewDevice};
use common::{Failing, OWNER_ID, World};
use parking_lot::Mutex;

const NOT_ON_THE_TEAM: &str = "This device is no longer on the team.";

// ── what the logs say ───────────────────────────────────────────────────────────────────────────

static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

struct Say<'a>(&'a mut String);

impl tracing::field::Visit for Say<'_> {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        self.0.push_str(&format!("{}={value:?} ", field.name()));
    }
}

/// A subscriber that keeps every event as one text, to look through.
struct Keep;

impl tracing::Subscriber for Keep {
    fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
        true
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        let mut text = String::new();
        event.record(&mut Say(&mut text));
        LOG.lock().push(text);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

fn keep_the_log() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = tracing::subscriber::set_global_default(Keep);
    });
}

/// The link's private key as text, from its file: the one thing no log, event or answer may hold.
fn private_key_of(world: &World) -> String {
    let body: Value = serde_json::from_str(&std::fs::read_to_string(world.link_dir().join("link.json")).expect("the file")).expect("JSON");
    let wrapped = body.text("privateKey").expect("a key");
    KeyStore::unwrap(&common::FakeKeys, wrapped).map_or_else(|| wrapped.to_owned(), |key| key.expose().to_owned())
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

fn member_device(world: &World, member: &str, key: u8, kind: Option<&str>) -> String {
    world
        .link
        .store
        .add_device(NewDevice {
            name: "Phone".into(),
            platform: "ios".into(),
            kind: kind.map(str::to_owned),
            public_key: bk_link::crypto::b64u(&[key; 32]),
            presence_key: Some(format!("presence-{key}")),
            member_id: Some(member.to_owned()),
            ..NewDevice::default()
        })
        .expect("a device")
        .text("id")
        .expect("an id")
        .to_owned()
}

// ── a device whose member left gets nothing ─────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_device_whose_member_left_gets_nothing() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    let phone = member_device(&world, "m_sam0000001", 1, None);
    assert!(world.link.principal(&phone).is_some_and(|who| who.member() == Some("m_sam0000001")));

    // The member is gone from the team and the device is still in the file (an older file, or a write that stopped half way).
    let mut team = world.link.team_value();
    team.list_mut("members").clear();
    world.link.set_team(team).expect("a team");
    assert!(world.link.principal(&phone).is_none(), "a device of a member who left is the owner's, or is somebody");
    for method in ["link.team.get", "link.devices.list", "spaces.list", "state"] {
        assert_eq!(world.from(&phone, method, vec![]).await.expect_err(method).shown(), NOT_ON_THE_TEAM, "{method}");
    }
    // Nor does a device that is not paired at all.
    assert!(world.link.principal("nobody").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_removed_member_leaves_no_device_that_answers() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    let phone = member_device(&world, "m_sam0000001", 1, None);
    world.local("link.team.removeMember", vec![Value::from("m_sam0000001")]).await.expect("removed");
    assert!(world.link.principal(&phone).is_none());
    assert!(world.link.device(&phone).is_none());
    assert_eq!(world.from(&phone, "link.team.get", vec![]).await.expect_err("gone").shown(), NOT_ON_THE_TEAM);
}

// ── a member's device never becomes the owner's ─────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_members_device_is_never_the_owners() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    // A gadget or a browser that says so, with a member's name on it, is a phone with a member's cut.
    for (key, kind) in [(1, "gadget"), (2, "browser"), (3, "desktop"), (4, "owner")] {
        let device = member_device(&world, "m_sam0000001", key, Some(kind));
        let who = world.link.principal(&device).expect("a principal");
        assert!(!who.is_owner() && !who.is_admin(), "{kind}: the device is the owner's");
        assert_eq!(who.member(), Some("m_sam0000001"), "{kind}");
        assert_eq!(who.person(), "m_sam0000001", "{kind}");
        let kind_kept = world.link.store.device(&device).expect("kept").text("kind").map(str::to_owned);
        assert_ne!(kind_kept.as_deref(), Some("gadget"), "{kind}");
        assert_ne!(kind_kept.as_deref(), Some("browser"), "{kind}");
    }
    // A member's device that names an admin's rights has none: the owner's switch is the owner's devices'.
    let device = member_device(&world, "m_sam0000001", 9, None);
    assert!(world.link.store.set_admin(&device, true).is_ok());
    assert!(!world.link.principal(&device).expect("a principal").is_admin());
    // What it asks of the owner's own calls is refused in the rules' words, whatever the device says it is.
    for method in ["link.team.removeMember", "link.team.createInvite", "link.devices.remove", "link.team.saveRole"] {
        let refusal = world.from(&device, method, vec![json!("m_sam0000001")]).await.expect_err(method);
        assert!(!refusal.is_system(), "{method}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_member_who_joins_as_a_gadget_gets_a_phone() {
    let world = World::new(false);
    let (_, code) = world.invite(5).await;
    let mut sealed = common::Sealed::new(&code, 5, "Sam");
    sealed.hello = json!({"name": "Sam", "platform": "esp32", "kind": "gadget"});
    let joined = world.link.join(&sealed, "somewhere", true).expect("a request");
    let request = joined.answer.text("requestId").expect("a request").to_owned();
    world.local("link.team.approve", vec![Value::from(request)]).await.expect("approved");
    let kinds: Vec<String> = world.link.store.read(|data| {
        data.devices.iter().filter(|device| device.filled("memberId").is_some()).filter_map(|device| device.text("kind").map(str::to_owned)).collect()
    });
    assert_eq!(kinds, ["phone"]);
}

// ── removing a member ends everything of theirs at once ─────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn removing_a_member_ends_their_sessions_and_tells_the_rest_at_once() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    world.add_member("m_kim0000002", "Kim", "g_everyone");
    let (sam, kim) = (member_device(&world, "m_sam0000001", 1, None), member_device(&world, "m_kim0000002", 2, None));
    let tablet = member_device(&world, "m_sam0000001", 3, None);
    let heard = Arc::new(Mutex::new(Vec::new()));
    let hear = heard.clone();
    world.link.on_event(Arc::new(move |event| hear.lock().push(event.clone())));
    let changes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = changes.clone();
    world.link.on_change(Arc::new(move || {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));

    world.local("link.team.removeMember", vec![Value::from("m_sam0000001")]).await.expect("removed");

    // Every session of theirs ended before the answer, and the rest of the host forgot their devices.
    let ended = world.edge.ended.lock().clone();
    assert!(ended.contains(&sam) && ended.contains(&tablet) && !ended.contains(&kim), "{ended:?}");
    let forgotten = world.rest.forgotten.lock().clone();
    assert!(forgotten.contains(&sam) && forgotten.contains(&tablet), "{forgotten:?}");
    assert_eq!(world.counts(), (1, 1, 0.0));
    assert!(world.link.principal(&sam).is_none() && world.link.principal(&tablet).is_none());
    assert!(world.link.principal(&kim).is_some());
    assert!(changes.load(std::sync::atomic::Ordering::SeqCst) > 0, "the devices that are left were not sent the new team");
    // Their waiting requests and work stop through the listener of `TeamAccess`: it is told, with the access before and after.
    let events = heard.lock().clone();
    let access = events.iter().find_map(|event| match event {
        LinkEvent::TeamAccess { before, after } => Some((before.clone(), after.clone())),
        _ => None,
    });
    let (before, after) = access.expect("the team's access change was told");
    assert_ne!(before, after);
    assert!(!js_text(&after).contains("m_sam0000001"), "the access they had is still there");
    assert!(js_text(&before).contains("m_sam0000001"));
    let log = world.link.team_value();
    assert!(log.list("audit").iter().any(|line| line.text("action").is_some_and(|action| action.contains("Removed"))), "the log does not say who was removed");
}

fn js_text(value: &Value) -> String {
    serde_json::to_string(value).expect("JSON")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_work_a_removal_stopped_is_written_down_in_the_logs_own_words() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    member_device(&world, "m_sam0000001", 1, None);
    world.link.audit_work(bk_team::revocation::Counts { stopped: 2, discarded: 1, paused: 0, cancelled: 3 });
    let actions: Vec<(String, String)> = world
        .link
        .team_value()
        .list("audit")
        .iter()
        .filter(|line| line.text("actor") == Some("system"))
        .map(|line| (line.text("action").unwrap_or_default().to_owned(), js_text(line.at("target"))))
        .collect();
    let mut actions = actions;
    actions.sort();
    let said = |action: &str, count: &str| (action.to_owned(), format!("\"{count}\""));
    assert_eq!(actions, [said("Cancelled workflow runs", "3"), said("Removed queued messages", "1"), said("Stopped active turns", "2")]);
}

// ── keys and codes ──────────────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_key_or_code_reaches_a_log_an_event_an_error_or_another_persons_answer() {
    keep_the_log();
    let failing = Arc::new(Failing::default());
    let world = World::open_with(tempfile::tempdir().expect("a folder"), true, failing.clone());
    let heard = Arc::new(Mutex::new(Vec::new()));
    let hear = heard.clone();
    world.link.on_event(Arc::new(move |event| hear.lock().push(js_text(&json!(format!("{event:?}"))))));

    let (invite, code) = world.invite(5).await;
    let secrets = |extra: &[String]| -> Vec<String> {
        let mut found = vec![code.clone(), bk_link::crypto::b64u(&[1; 32]), bk_link::crypto::b64u(&[2; 32]), "presence-2".to_owned(), private_key_of(&world)];
        found.extend_from_slice(extra);
        found
    };
    // A phone joins, and the owner lets it in; the owner's window and phones hear of it.
    let request = world.ask(&code, 1, "Sam").expect("a request");
    world.link.approve(&Value::from(request.clone()), &Value::Null).await.expect("approved");
    let sam = world
        .link
        .store
        .read(|data| data.devices.iter().find(|device| device.filled("memberId").is_some()).and_then(|device| device.text("id").map(str::to_owned)))
        .expect("a device");
    // A second member with a presence key of their own, and a device of the owner's.
    world.add_member("m_kim0000002", "Kim", "g_everyone");
    let kim = member_device(&world, "m_kim0000002", 2, None);
    let owner = world.add_device("Owner", 3, None, "Colt");

    // Wrong codes, a revoked invite and a write that fails: what each says in answers, events and the log.
    let _ = world.ask("WRONGCODE1", 4, "Eve");
    world.local("link.team.revokeInvite", vec![Value::from(invite)]).await.expect("revoked");
    let _ = world.ask(&code, 5, "Eve");
    *failing.step.lock() = Some("write");
    let _ = world.local("link.devices.rename", vec![Value::from(owner.clone()), Value::from("Mac")]).await;
    let _ = world.local("link.team.removeMember", vec![Value::from("m_kim0000002")]).await;
    // A line of the log that can't be kept is logged: with the reason, and nothing the line was about.
    world.link.audit("owner", "Created invite", Some(Value::from(code.clone())));
    *failing.step.lock() = None;

    let must_not_show = secrets(&[]);
    let nothing = |text: &str, whose: &str| {
        for secret in &must_not_show {
            assert!(!text.contains(secret.as_str()), "{whose} shows a secret: {secret}");
        }
    };
    assert!(!LOG.lock().is_empty(), "nothing was logged, so the log was not looked at");
    for line in LOG.lock().iter() {
        nothing(line, "the log");
    }
    for line in heard.lock().iter() {
        nothing(line, "an event");
    }
    // What a member is shown of the team and of the devices: no keys, no codes, nobody else's presence.
    for device in [&sam, &kim] {
        let Some(who) = world.link.principal(device) else { continue };
        nothing(&js_text(&world.link.team_part(&who.value)), "a member's team");
        let list = world.from(device, "link.devices.list", vec![]).await;
        nothing(&js_text(&list.unwrap_or(Value::Null)), "a member's list of devices");
    }
    nothing(&js_text(&world.local("link.devices.list", vec![]).await.expect("a list")), "the list of devices");
    nothing(&js_text(&world.link.team_for_app()), "the app's team");
    // The refusals a stranger gets are the same whatever the reason, and say nothing of the code.
    let (first, second) = (world.ask("WRONGCODE1", 6, "Eve").expect_err("refused"), world.ask(&code, 7, "Eve").expect_err("refused"));
    assert_eq!(first, second, "a stranger can tell a wrong code from a revoked one");
    nothing(&format!("{first:?}"), "a refusal");
}

// ── every refusal in the same words ─────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_refusal_of_one_kind_is_in_the_same_words() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    let phone = member_device(&world, "m_sam0000001", 1, None);
    let mut words = std::collections::BTreeSet::new();
    for (method, args) in [
        ("link.team.removeMember", vec![json!("m_sam0000001")]),
        ("link.team.saveRole", vec![json!({})]),
        ("link.team.createInvite", vec![json!({})]),
        ("link.team.approve", vec![json!("q_x")]),
        ("link.devices.remove", vec![json!("x")]),
        ("link.host.rename", vec![json!("Mine")]),
    ] {
        let refusal = world.from(&phone, method, args).await.expect_err(method);
        words.insert(refusal.shown().to_owned());
    }
    assert_eq!(words.len(), 1, "owner-only calls from a member are refused in different words: {words:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stranger_is_refused_the_same_way_for_a_wrong_code_a_revoked_invite_and_a_used_up_one() {
    let world = World::new(false);
    let (revoked, code_revoked) = world.invite(1).await;
    let (_, code_used) = world.invite(1).await;
    let request = world.ask(&code_used, 1, "Sam").expect("a request");
    world.local("link.team.approve", vec![Value::from(request)]).await.expect("approved");
    world.local("link.team.revokeInvite", vec![Value::from(revoked)]).await.expect("revoked");
    let refusals: Vec<_> = ["NOSUCHCODE", code_revoked.as_str(), code_used.as_str()]
        .into_iter()
        .enumerate()
        .map(|(index, code)| world.ask(code, 10 + index as u8, "Eve").expect_err(code))
        .collect();
    assert!(refusals.iter().all(|refusal| *refusal == refusals[0]), "{refusals:?}");
    assert_eq!((refusals[0].status, refusals[0].code), (403, "join_closed"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_source_that_keeps_guessing_is_told_to_wait_and_a_known_owner_is_not_let_ask() {
    let world = World::new(false);
    let (_, code) = world.invite(5).await;
    let mut last = None;
    for index in 0..bk_linkhost::pairing::JOIN_TRIES_PER_SOURCE {
        last = world.ask("GUESSGUESS", 20 + index as u8, "Eve").err();
    }
    assert_eq!(last.map(|refusal| refusal.status), Some(429));
    // Even the right code is held back for that source until it has waited.
    assert_eq!(world.ask(&code, 40, "Eve").expect_err("held").status, 429);
    // A key that is an owner's device asks for nothing.
    let owner_key = bk_link::crypto::b64u(&[50; 32]);
    world.add_device("Owner", 50, None, "Colt");
    let sealed = common::Sealed::new(&code, 50, "Colt");
    assert_eq!(sealed.key, owner_key);
    let refusal = world.link.join(&sealed, "elsewhere", true).expect_err("an owner");
    assert_eq!((refusal.status, refusal.code), (409, "join_owner"));
}

// ── what happens in a space is told ─────────────────────────────────────────────────────────────

/// The alerts go through what each device is shown while the memory of spaces is held. That view is made from the same
/// memory: asking for it again there waits for ever, and with it everything that needs a space, the window among it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_note_in_a_space_is_told_to_a_phone_with_notifications() {
    let world = World::new(false);
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    let phone = world.add_device("Phone", 7, None, "");
    world.rest.pushes.store(true, std::sync::atomic::Ordering::SeqCst);
    world.link.ensure_spaces(OWNER_ID);
    let spaces = world.link.spaces_for(OWNER_ID, true);
    let today = spaces.iter().find(|space| space.text("builtin") == Some("today")).and_then(|space| space.text("id")).expect("Today").to_owned();
    let link = world.link.clone();
    // On a thread of its own, which nobody waits for: one that never comes back fails the test, and doesn't hold it.
    let (done, heard) = std::sync::mpsc::channel();
    std::thread::spawn(move || done.send(link.space_event(&json!({"spaceId": today, "by": "m_sam0000001", "kind": "note", "text": "Tea at four."}))));
    let told = heard.recv_timeout(std::time::Duration::from_secs(10)).expect("the alert waits for nothing");
    assert_eq!(told, 1);
    let pushed = world.rest.pushed.lock().clone();
    assert_eq!(pushed.iter().map(|(device, content)| (device.as_str(), content.text("m"))).collect::<Vec<_>>(), [(phone.as_str(), Some("Tea at four."))]);
}

/// A bot's tools ask it for every phone at the start of every turn. The addresses of this computer, which only the system knows, are nothing to it.
#[test]
fn whether_a_phone_is_there_asks_for_nothing_else() {
    let world = World::new(false);
    world.edge.live.lock().extend([("here".to_owned(), json!(bk_base::now_ms())), ("gone".to_owned(), json!(bk_base::now_ms() - 100_000))]);
    assert!(world.link.is_live("here"));
    assert!(!world.link.is_live("gone") && !world.link.is_live("never"));
    assert_eq!(world.link.live_devices().into_iter().collect::<Vec<_>>(), ["here"]);
    assert_eq!(world.edge.asked.load(std::sync::atomic::Ordering::SeqCst), 0);
}
