//! Exercise the Link's authenticated device entry point with a temporary store and fake network.

mod common;

use bk_base::{Json, json};
use common::World;

const ENROLLMENT: &str = "link.device.enrollment";
const GRANT: &str = "link.team.setDeviceEnrollment";

fn route() -> Vec<bk_base::Value> {
    vec![json!("route"), json!("a".repeat(64))]
}

#[tokio::test]
async fn enrollment_and_disconnect_are_local_to_the_paired_desktop() {
    let world = World::new(false);
    let mac = world.add_device_on("Mac", "darwin", 1, None, "");
    let other = world.add_device_on("Other", "linux", 2, None, "");
    let phone = world.add_device("Phone", 3, None, "");
    let inactive = json!({"allowed": true, "member": false, "enrolled": false});
    let active = json!({"allowed": true, "member": false, "enrolled": true});
    assert!(world.local(ENROLLMENT, vec![json!("enroll")]).await.is_err());
    assert!(world.from(&phone, ENROLLMENT, vec![json!("enroll")]).await.is_err());
    for args in [vec![], vec![json!("unknown")], vec![json!("enroll"), json!(other)], vec![json!({"op": "enroll", "id": other})]] {
        assert!(world.from(&mac, ENROLLMENT, args).await.is_err());
    }
    assert_eq!(world.from(&mac, ENROLLMENT, vec![json!("status")]).await.unwrap(), inactive);
    assert!(world.from(&mac, ENROLLMENT, route()).await.is_err());
    assert_eq!(world.from(&mac, ENROLLMENT, vec![json!("enroll")]).await.unwrap(), active);
    assert!(world.from(&mac, ENROLLMENT, vec![json!("route"), json!("not a pin")]).await.is_err());
    assert_eq!(world.from(&mac, ENROLLMENT, route()).await.unwrap(), json!({"route":"profile"}));
    let reopened = World::open(world.dir, false);
    assert_eq!(reopened.from(&mac, ENROLLMENT, vec![json!("status")]).await.unwrap(), active);
    assert_eq!(reopened.from(&other, ENROLLMENT, vec![json!("status")]).await.unwrap(), inactive);
    assert_eq!(reopened.from(&mac, ENROLLMENT, vec![json!("disconnect")]).await.unwrap(), inactive);
    assert!(reopened.link.store.device(&mac).is_some());
}

#[tokio::test]
async fn enrollment_is_an_owner_grant_for_one_member_and_revocation_clears_all_their_registrations() {
    let world = World::new(false);
    world.add_member("m_sam", "Sam", "g_everyone");
    world.add_member("m_lee", "Lee", "g_everyone");
    let owner = world.add_device_on("Home", "darwin", 1, None, "");
    let mac = world.add_device_on("Work", "darwin", 2, Some("m_sam"), "");
    let other = world.add_device_on("Other", "darwin", 3, Some("m_sam"), "");
    let lee = world.add_device_on("Desk", "darwin", 4, Some("m_lee"), "");
    let denied = json!({"allowed": false, "member": true, "enrolled": false});
    let inactive = json!({"allowed": true, "member": true, "enrolled": false});
    let active = json!({"allowed": true, "member": true, "enrolled": true});
    let grant = |on: bool| world.from(&owner, GRANT, vec![json!("m_sam"), json!(on)]);
    assert_eq!(world.from(&mac, ENROLLMENT, vec![json!("status")]).await.unwrap(), denied);
    assert!(world.from(&mac, ENROLLMENT, vec![json!("enroll")]).await.is_err());
    assert!(world.from(&mac, GRANT, vec![json!("m_sam"), json!(true)]).await.is_err());
    grant(true).await.unwrap();
    assert!(world.from(&lee, ENROLLMENT, vec![json!("enroll")]).await.is_err());
    assert_eq!(world.from(&mac, ENROLLMENT, vec![json!("enroll")]).await.unwrap(), active);
    assert_eq!(world.from(&mac, ENROLLMENT, route()).await.unwrap_err().message(), "Only the owner can do that.");
    assert_eq!(world.from(&other, ENROLLMENT, vec![json!("status")]).await.unwrap(), inactive);
    assert_eq!(world.from(&other, ENROLLMENT, vec![json!("enroll")]).await.unwrap(), active);
    for method in ["link.devices.list", "link.devices.remove", "link.devices.pairStart", "nodeHostSetup", GRANT] {
        let error = world.from(&mac, method, vec![json!(owner), json!(true)]).await.expect_err(method);
        assert_eq!(error.message(), "Only the owner can do that.", "{method}");
    }
    assert!(world.link.store.sources(&mac).as_object().unwrap().is_empty());
    assert!(!world.link.store.device(&owner).unwrap().has("desktopEnrollment"));
    grant(false).await.unwrap();
    assert_eq!(world.from(&mac, ENROLLMENT, vec![json!("status")]).await.unwrap(), denied);
    assert!(world.from(&mac, ENROLLMENT, vec![json!("enroll")]).await.is_err());
    grant(true).await.unwrap();
    for device in [&mac, &other] {
        assert_eq!(world.from(device, ENROLLMENT, vec![json!("status")]).await.unwrap(), inactive);
    }
    world.link.remove_device(&mac).unwrap();
    assert!(world.from(&mac, ENROLLMENT, vec![json!("enroll")]).await.is_err());
}

#[tokio::test]
async fn enrollment_management_on_a_phone_only_lists_and_stops_its_own_desktops() {
    let world = World::new(false);
    world.add_member("m_sam", "Sam", "g_everyone");
    world.add_member("m_lee", "Lee", "g_everyone");
    let phone = world.add_device("Phone", 1, None, "");
    let home = world.add_device_on("Home", "darwin", 2, None, "");
    let sam = world.add_device("Phone", 3, Some("m_sam"), "");
    let mac = world.add_device_on("Work", "darwin", 4, Some("m_sam"), "");
    let lee = world.add_device("Phone", 5, Some("m_lee"), "");
    let server = world.link.store.read(|data| data.server_id.clone());
    let list = || vec![json!("list"), json!(server)];
    let revoke = |id: &str| vec![json!("revoke"), json!(server), json!(id)];
    world.from(&phone, GRANT, vec![json!("m_sam"), json!(true), json!(server)]).await.unwrap();
    for device in [&mac, &home] {
        world.from(device, ENROLLMENT, vec![json!("enroll")]).await.unwrap();
    }
    assert!(world.from(&mac, ENROLLMENT, list()).await.is_err());
    assert!(world.from(&sam, ENROLLMENT, vec![json!("revoke"), json!("other"), json!(mac)]).await.is_err());
    assert!(world.from(&sam, ENROLLMENT, revoke(&home)).await.is_err());
    assert!(world.from(&phone, ENROLLMENT, revoke(&mac)).await.is_err());
    assert!(world.from(&lee, ENROLLMENT, revoke(&mac)).await.is_err());
    assert!(world.from(&sam, ENROLLMENT, revoke(&sam)).await.is_err());
    assert_eq!(world.from(&lee, ENROLLMENT, list()).await.unwrap(), json!([]));
    assert!(world.edge.ended.lock().is_empty());
    world.edge.live.lock().insert(mac.clone(), json!(bk_base::now_ms()));
    for (caller, desktop) in [(&phone, &home), (&sam, &mac)] {
        let rows = world.from(caller, ENROLLMENT, list()).await.unwrap();
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["id"], json!(desktop));
        assert!(rows[0].yes("enrolled"));
        assert_eq!(rows[0].yes("connected"), desktop == &mac);
        assert!(
            rows[0]
                .as_object()
                .unwrap()
                .keys()
                .all(|key| matches!(key.as_str(), "id" | "name" | "platform" | "connected" | "lastSeenAt" | "enrolled" | "calendarBots"))
        );
    }
    let rows = world.from(&sam, ENROLLMENT, revoke(&mac)).await.unwrap();
    assert!(!rows[0].yes("enrolled"));
    assert!(!rows[0].has("calendarBots"));
    assert!(!world.from(&mac, ENROLLMENT, vec![json!("status")]).await.unwrap().yes("enrolled"));
    assert!(world.from(&home, ENROLLMENT, vec![json!("status")]).await.unwrap().yes("enrolled"));
    world.from(&sam, ENROLLMENT, revoke(&mac)).await.unwrap();
    assert_eq!(&*world.edge.ended.lock(), &[mac]);
}
