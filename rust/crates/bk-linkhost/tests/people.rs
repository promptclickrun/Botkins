//! What must stay true of the people's part of the Link whatever happens at the same moment or to the disk: one request is one member with
//! one device, a write that fails leaves the file as it was and says so, and a removal that can't be kept still ends the device's sessions.

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, json};
use bk_linkhost::LinkStore;
use common::{Failing, FakeKeys, World};

const STEPS: [&str; 5] = ["folder", "create", "write", "sync", "rename"];

#[tokio::test]
async fn device_enrollment_belongs_to_one_member_and_cannot_be_reinstated_by_an_outdated_team_edit() {
    let world = World::new(true);
    world.add_member("m_sam", "Sam", "g_everyone");
    world.add_member("m_lee", "Lee", "g_everyone");
    let owner = world.add_device("Phone", 1, None, "");
    let admin = world.add_device_on("Mac", "darwin", 2, Some("m_sam"), "");
    let method = "link.team.setDeviceEnrollment";
    let mut team = world.link.team_value();
    team.list_mut("groups")[0].put("roleId", "r_admin");
    world.link.set_team(team).unwrap();
    let server = world.link.store.read(|data| data.server_id.clone());
    let grant = vec![json!("m_sam"), json!(true), json!(server)];
    assert!(world.from(&admin, method, grant.clone()).await.unwrap_err().shown().contains("Only the owner"));
    assert!(world.from(&owner, method, vec![json!("m_sam"), json!(true), json!("different-host")]).await.is_err());
    assert!(world.from(&owner, method, vec![json!("m_sam"), json!("yes")]).await.is_err());
    assert!(world.from(&owner, method, vec![json!("missing"), json!(true)]).await.is_err());
    let shown = world.from(&owner, method, grant).await.unwrap();
    assert!(shown.list("members")[0].yes("canEnrollDevices"));
    let me = |id: &str| world.link.team_part(&json!({"kind":"member","memberId":id,"groupId":"g_everyone"}));
    assert!(me("m_sam").at("me").yes("canEnrollDevices"));
    assert!(!me("m_lee").to_string().contains("canEnrollDevices"));
    let stale = world.link.team_value();
    let reopened = || LinkStore::open(&world.link_dir(), Some(Arc::new(FakeKeys)));
    assert!(bk_team::roles::can_enroll_devices(&reopened().team(), "m_sam"));
    world.local(method, vec![json!("m_sam"), json!(false)]).await.unwrap();
    world.link.set_team(stale).unwrap();
    assert!(!me("m_sam").at("me").yes("canEnrollDevices"));
    assert!(!bk_team::roles::can_enroll_devices(&reopened().team(), "m_sam"));
}

/// The Link's file as it is, without the day of the last alert about spaces, which the alerts write by themselves a moment after the start.
fn file_of(world: &World) -> Value {
    let mut body: Value = serde_json::from_str(&std::fs::read_to_string(world.link_dir().join("link.json")).expect("the file")).expect("JSON");
    body.object_mut("team").drop_field("spaceDigest");
    body
}

/// The members and devices a reopened file holds: no device may belong to nobody, and no member may be without a device.
fn assert_whole(dir: &std::path::Path, members: usize) {
    let reopened = LinkStore::open(&dir.join("link"), Some(Arc::new(FakeKeys)));
    let team = reopened.team();
    let ids: Vec<&str> = team.list("members").iter().filter_map(|member| member.text("id")).collect();
    assert_eq!(ids.len(), members, "members in the file: {ids:?}");
    reopened.read(|data| {
        for device in data.devices.iter().filter_map(|device| device.filled("memberId")) {
            assert!(ids.contains(&device), "a device of {device} is in the file, and the member is not");
        }
        for member in &ids {
            assert!(data.devices.iter().any(|device| device.text("memberId") == Some(member)), "{member} is in the file without a device");
        }
        assert!(
            team.list("requests").iter().all(|request| request.text("status") != Some("approved")) || members > 0,
            "a request is approved without a member"
        );
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_approvals_of_one_request_make_one_member_with_one_device() {
    let world = Arc::new(World::new(true));
    let (_, code) = world.invite(5).await;
    let request = world.ask(&code, 1, "Sam").expect("a request");
    let approvals: Vec<_> = (0..8)
        .map(|_| {
            let (link, request) = (world.link.clone(), request.clone());
            tokio::spawn(async move { link.approve(&Value::from(request), &Value::Null).await })
        })
        .collect();
    let mut made = 0;
    for approval in approvals {
        match approval.await.expect("a task") {
            Ok(_) => made += 1,
            Err(error) => assert_eq!(error.shown(), "That join request is no longer pending."),
        }
    }
    assert_eq!(made, 1);
    assert_eq!(world.counts(), (1, 1, 1.0));
    assert_whole(world.dir.path(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_requests_for_the_last_use_of_an_invite_let_one_in() {
    let world = Arc::new(World::new(true));
    let (_, code) = world.invite(1).await;
    // Both ask while the invite is live, so both are kept; only one use is left to give.
    let first = world.ask(&code, 1, "Sam").expect("a request");
    let second = world.ask(&code, 2, "Kim").expect("a request");
    let approvals: Vec<_> = [first, second]
        .into_iter()
        .map(|request| {
            let link = world.link.clone();
            tokio::spawn(async move { link.approve(&Value::from(request), &Value::Null).await })
        })
        .collect();
    let mut answers = Vec::new();
    for approval in approvals {
        answers.push(approval.await.expect("a task"));
    }
    assert_eq!(answers.iter().filter(|answer| answer.is_ok()).count(), 1);
    let refused = answers.iter().find_map(|answer| answer.as_ref().err()).expect("one refused");
    assert_eq!(refused.shown(), "That invite has already been used up.");
    assert_eq!(world.counts(), (1, 1, 1.0));
    assert_whole(world.dir.path(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn joins_of_one_key_at_the_same_moment_make_one_request() {
    let world = Arc::new(World::new(true));
    let (_, code) = world.invite(5).await;
    let threads: Vec<_> = (0..8)
        .map(|_| {
            let (world, code) = (world.clone(), code.clone());
            std::thread::spawn(move || world.ask(&code, 7, "Sam").expect("a request"))
        })
        .collect();
    let ids: Vec<String> = threads.into_iter().map(|thread| thread.join().expect("a thread")).collect();
    assert!(ids.iter().all(|id| id == &ids[0]), "{ids:?}");
    assert_eq!(world.link.team_value().list("requests").len(), 1);
}

/// Whether no half file stays. The host saves in the background too, one write after another, so there can be one for a moment.
fn no_half_stays(world: &World) -> bool {
    let half = world.link_dir().join("link.json.tmp");
    (0..200).any(|_| {
        let gone = !half.exists();
        if !gone {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        gone
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_that_fails_at_any_step_leaves_the_file_as_it_was_and_says_so() {
    for step in STEPS {
        let failing = Arc::new(Failing::default());
        let world = World::open_with(tempfile::tempdir().expect("a folder"), false, failing.clone());
        let (_, code) = world.invite(5).await;
        let request = world.ask(&code, 1, "Sam").expect("a request");
        let before = file_of(&world);
        let configured = world.edge.configured();
        let told = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let hear = told.clone();
        world.link.on_event(Arc::new(move |event| hear.lock().push(format!("{event:?}"))));

        *failing.step.lock() = Some(step);
        let answer = world.link.approve(&Value::from(request.clone()), &Value::Null).await;
        let error = answer.expect_err(step);
        assert!(error.is_system(), "{step}: {error:?}");
        assert!(!error.message().contains(world.dir.path().to_str().unwrap_or("?")), "{step}: the error shows where the file is");
        let denied = world.link.deny(&Value::from(request.clone()));
        assert!(denied.is_err(), "{step}: a refusal to deny was answered with success");

        // The file is what it was, the memory is what the file is, and nobody was told that it worked.
        assert_eq!(file_of(&world), before, "{step}");
        assert!(no_half_stays(&world), "{step}: a half file is left");
        assert_eq!(world.counts(), (0, 0, 0.0), "{step}");
        assert_eq!(world.edge.configured(), configured, "{step}: the edge was told of a device that was not kept");
        assert!(told.lock().iter().all(|event| !event.contains("Status") || !event.contains("Paired")), "{step}");
        assert_whole(world.dir.path(), 0);
        let team = world.link.team_value();
        assert_eq!(team.list("requests")[0].text("status"), Some("pending"), "{step}");
        assert!(!team.list("audit").iter().any(|line| line.text("action") == Some("Approved join request")), "{step}: the log says it was approved");

        // Once the disk works again the same request is let in, once.
        *failing.step.lock() = None;
        world.link.approve(&Value::from(request), &Value::Null).await.expect("approved");
        assert_eq!(world.counts(), (1, 1, 1.0), "{step}");
        assert_whole(world.dir.path(), 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_join_request_that_cannot_be_written_is_refused_and_not_kept() {
    for step in STEPS {
        let failing = Arc::new(Failing::default());
        let world = World::open_with(tempfile::tempdir().expect("a folder"), false, failing.clone());
        let (_, code) = world.invite(5).await;
        *failing.step.lock() = Some(step);
        let refusal = world.ask(&code, 1, "Sam").expect_err(step);
        assert_eq!((refusal.status, refusal.code), (500, "join_failed"), "{step}");
        assert!(world.link.team_value().list("requests").is_empty(), "{step}");
        assert_whole(world.dir.path(), 0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removing_a_device_ends_its_sessions_even_when_the_write_fails() {
    for step in STEPS {
        let failing = Arc::new(Failing::default());
        let world = World::open_with(tempfile::tempdir().expect("a folder"), false, failing.clone());
        let device = world.add_device("Phone", 4, None, "Colt");
        let before = file_of(&world);
        *failing.step.lock() = Some(step);
        let answer = world.local("link.devices.remove", vec![Value::from(device.clone())]).await;
        assert!(answer.is_err(), "{step}: the answer was a success");
        assert!(world.edge.ended.lock().contains(&device), "{step}: its sessions went on");
        assert_eq!(file_of(&world), before, "{step}");
        // The next try, when the disk works, removes it.
        *failing.step.lock() = None;
        world.local("link.devices.remove", vec![Value::from(device.clone())]).await.expect("removed");
        assert!(world.link.store.device(&device).is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removing_a_member_whose_write_fails_ends_every_session_of_theirs() {
    let failing = Arc::new(Failing::default());
    let world = World::open_with(tempfile::tempdir().expect("a folder"), false, failing.clone());
    world.add_member("m_sam0000001", "Sam", "g_everyone");
    let phones = [world.add_device("Phone", 1, Some("m_sam0000001"), "Sam"), world.add_device("Tablet", 2, Some("m_sam0000001"), "Sam")];
    *failing.step.lock() = Some("rename");
    let answer = world.local("link.team.removeMember", vec![Value::from("m_sam0000001")]).await;
    assert!(answer.is_err());
    for phone in &phones {
        assert!(world.edge.ended.lock().contains(phone), "the sessions of {phone} went on");
    }
    assert_eq!(json!(world.link.team_value().list("members").len()), json!(1), "the member stays while the file can't say they left");
}

/// The alerts about spaces start with the Link and keep a mark in the team a moment later: a change made in between stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_the_background_writes_never_undoes_a_change_made_at_the_same_time() {
    for _ in 0..20 {
        let world = World::new(false);
        let (_, code) = world.invite(5).await;
        let mut team = world.link.team_value();
        team.put("name", "Studio");
        world.link.set_team(team).expect("a team");
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let team = world.link.team_value();
        assert_eq!(team.list("invites").len(), 1, "the invite was undone");
        assert_eq!(team.text("name"), Some("Studio"), "the new name was undone");
        assert!(world.ask(&code, 1, "Sam").is_ok());
    }
}
