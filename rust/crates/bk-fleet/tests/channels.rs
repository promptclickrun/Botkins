//! A channel's calls with several computers go and come back as unified-hosts.mjs has them
//! (`bk-projects/tests/channels.mjs` writes the vectors).

use bk_base::{Json, Value};
use bk_fleet::{RouteOptions, rescope_result, route_unified_call};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/channel-hosts.json")).expect("golden vectors")
}

#[test]
fn what_a_computer_answers_comes_back_with_its_ids() {
    for case in golden().list("rescope") {
        let name = case.text("name").expect("a name");
        assert_eq!(&rescope_result(name, "srv-a", case.at("value")), case.at("out"), "{case}");
    }
}

#[test]
fn a_call_goes_to_the_channels_own_computer() {
    for case in golden().list("routes") {
        let name = case.text("name").expect("a name");
        let route = route_unified_call(name, case.list("args"), &RouteOptions::default()).map(|route| route.to_json());
        assert_eq!(route.as_ref().ok(), Some(case.at("out")), "{case} {route:?}");
    }
}
