//! What the phone's tools make of Apple Home tools a Link offers: read-only discovery reaches normal
//! turns without another approval. The Link is a stand-in; its asks, switches and replies are the
//! host's (`bk-linkextras`, `bk-linkhost`).

mod common;

use std::sync::Arc;

use bk_base::{Value, json};
use bk_core::BoxFuture;
use bk_mac::device::{self, CallOptions, DeviceLink};
use common::world_with;

/// A stand-in `DeviceLink` that offers the read-only Home tools to the bridge and answers nothing.
struct Offers;

impl DeviceLink for Offers {
    fn tools(&self, _bot: Option<&str>, _person: &str) -> Vec<Value> {
        device::device_tools()
            .iter()
            .filter(|tool| tool.source == "homekit" && tool.level == "read")
            .map(|tool| json!({"name": tool.name, "description": tool.description, "readOnly": true, "source": tool.source, "parameters": tool.parameters}))
            .collect()
    }
    fn call(&self, _name: &str, _args: Value, _options: CallOptions) -> BoxFuture<bk_base::Result<Value>> {
        Box::pin(async { Err(bk_base::Error::new("Nothing answers here.")) })
    }
}

#[test]
fn read_only_home_discovery_is_offered_to_normal_turns_without_another_approval() {
    let offers: Arc<dyn DeviceLink> = Arc::new(Offers);
    let world = world_with("{}", "darwin", &[], r#"{"version":"0.21.1","sip":"enabled","basic_features":true}"#, move |options, _, _| {
        options.link = Arc::new(move || Some(offers.clone()));
    });
    let tools = world.tools();
    let reads: Vec<_> = tools.iter().filter(|tool| tool.name == "phone_home_list" || tool.name == "phone_home_status").collect();
    assert_eq!(reads.len(), 2);
    assert!(reads.iter().all(|tool| tool.read_only == Some(true) && tool.skip_permission));
    let list = reads.iter().find(|tool| tool.name == "phone_home_list").map(|tool| tool.description.to_lowercase()).unwrap_or_default();
    assert!(list.contains("discover") || list.contains("list"), "{list}");
}
