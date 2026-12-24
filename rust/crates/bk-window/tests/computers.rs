//! The other computers, on the network transport this host gives them.

#[path = "../../bk-fleet/tests/common/mod.rs"]
mod common;

use std::sync::Arc;

use bk_fleet::Device;
use bk_window::{FleetSetup, Signal};
use common::{Host, pair_with, state_of, until};
use serde_json::json;

/// A computer that is used says megabytes when it is first asked. The transport of the messages between bots stops
/// at one, so the computers have one of their own.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_computer_with_thousands_of_chats_is_reached() {
    let mut host = Host::start().await;
    host.ask(json!({"cmd": "fill", "chats": 5000})).await;
    let folder = tempfile::tempdir().expect("a folder");
    let hosts = bk_window::open(FleetSetup {
        file: folder.path().join("remote-hosts.json"),
        keys: None,
        persist_profile_keys: false,
        device: Device::default(),
        signal: Arc::new(Signal::default()),
        on_event: Arc::new(|_| {}),
        local_stt: Arc::new(|| false),
    })
    .expect("the other computers");
    let id = pair_with(&hosts, &mut host).await;
    assert!(hosts.set_unified(true));
    until("the computer is there", || state_of(&hosts, &id).as_deref() == Some("online")).await;
    host.finish().await;
}
