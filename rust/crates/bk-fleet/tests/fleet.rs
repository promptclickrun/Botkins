//! The four tests of `desktop/test/fleet.test.mjs`, on `fleet.rs`.

use std::collections::HashMap;

use bk_base::json::{Json, Value, json};
use bk_fleet::{FleetInput, askable, each_host, fleet_hosts, fleet_summary, update_targets};

fn update(status: &str, can_install: bool) -> Value {
    json!({"status": status, "current": "0.17.31", "latest": "0.17.32", "canInstall": can_install})
}

fn ids(hosts: &[Value]) -> Vec<&str> {
    hosts.iter().filter_map(|host| host["id"].as_str()).collect()
}

#[test]
fn the_fleet_lists_this_computer_first_then_each_paired_host_as_the_pool_knows_it() {
    let hosts = fleet_hosts(&FleetInput {
        local_name: "Mac Studio".into(),
        local_version: Some("0.17.32".into()),
        local_bots: Some(json!(6)),
        hosts: vec![
            json!({"id": "vps", "name": "VPS", "state": "online", "route": "relay", "version": "0.17.31", "included": true}),
            json!({"id": "air", "name": "Air"}),
            json!({"id": "team", "name": "Team box", "member": true, "team": "Coan", "state": "online"}),
        ],
        bots: HashMap::from([("vps".to_owned(), json!(5))]),
        ..FleetInput::default()
    });
    let rows: Vec<(&str, &Value, &Value)> = hosts.iter().map(|host| (host["id"].as_str().unwrap(), &host["state"], &host["version"])).collect();
    assert_eq!(
        rows,
        [
            ("local", &json!("online"), &json!("0.17.32")),
            ("vps", &json!("online"), &json!("0.17.31")),
            ("air", &json!("idle"), &Value::Null),
            ("team", &json!("online"), &Value::Null)
        ]
    );
    assert_eq!(hosts[0]["bots"], json!(6));
    assert_eq!(hosts[1]["bots"], json!(5));
    assert_eq!(hosts[3]["member"], json!(true));
}

#[test]
fn update_all_skips_offline_hosts_team_hosts_hosts_that_cant_install_and_current_ones_and_installs_here_last() {
    let hosts = fleet_hosts(&FleetInput {
        hosts: vec![
            json!({"id": "vps", "name": "VPS", "state": "online"}),
            json!({"id": "air", "name": "Air", "state": "offline"}),
            json!({"id": "team", "name": "Team", "member": true, "state": "online"}),
            json!({"id": "mini", "name": "Mini", "state": "online"}),
            json!({"id": "brew", "name": "Brew", "state": "online"}),
        ],
        ..FleetInput::default()
    });
    let updates = json!({
        "local": update("available", true), "vps": update("available", true), "air": update("available", true),
        "team": update("available", true), "mini": update("current", true), "brew": update("available", false),
    });
    let updates = updates.as_object().expect("an object");
    assert_eq!(ids(&update_targets(&hosts, updates)), ["vps", "local"]);
    assert_eq!(fleet_summary(&hosts, updates), json!({"total": 6, "online": 5, "ready": 5, "installable": 2}));
    assert!(askable(&hosts[0]));
}

#[tokio::test]
async fn one_computer_failing_to_answer_doesnt_stop_the_others() {
    let out = each_host(&[json!({"id": "a"}), json!({"id": "b"})], |host| {
        let id = host["id"].as_str().unwrap_or_default().to_owned();
        async move { if id == "b" { Err("b is not connected right now.".to_owned()) } else { Ok(update("current", true)) } }
    })
    .await;
    assert_eq!(out["a"]["update"]["status"], json!("current"));
    assert_eq!(out["b"]["error"], json!("b is not connected right now."));
}

#[test]
fn can_pair_marks_local_when_unlocked_and_remote_hosts_only_when_owned_online_and_capable() {
    let hosts = fleet_hosts(&FleetInput {
        local_name: "Studio".into(),
        local_can_pair: true,
        hosts: vec![
            json!({"id": "vps", "name": "VPS", "state": "online", "capabilities": ["device-pairing-v1"]}),
            json!({"id": "old", "name": "Old Mac", "state": "online", "capabilities": ["devices-v1"]}),
            json!({"id": "off", "name": "Asleep", "state": "offline", "capabilities": ["device-pairing-v1"]}),
            json!({"id": "team", "name": "Team", "member": true, "state": "online", "capabilities": ["device-pairing-v1"]}),
        ],
        ..FleetInput::default()
    });
    let can: Vec<(&str, &Value)> = hosts.iter().map(|host| (host["id"].as_str().unwrap(), &host["canPair"])).collect();
    assert_eq!(can, [("local", &json!(true)), ("vps", &json!(true)), ("old", &json!(false)), ("off", &json!(false)), ("team", &json!(false))]);
    let locked = fleet_hosts(&FleetInput { local_name: "Studio".into(), local_can_pair: false, ..FleetInput::default() });
    assert_eq!(locked[0]["canPair"], json!(false));
    assert_eq!(locked[0].text("id"), Some("local"));
}
