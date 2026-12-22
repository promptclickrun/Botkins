//! The lists of calls and the capabilities told to a device, against what the JavaScript lists and tells.

mod common;

use bk_base::Value;
use bk_methods::capabilities::{PANEL_SQLITE_CALLS, SPACE_CALLS, Switches, capabilities, link_capabilities, remote_capabilities};
use bk_methods::methods::*;

fn names(value: &Value) -> Vec<&str> {
    value.as_array().expect("a list").iter().filter_map(Value::as_str).collect()
}

const FLAGS: Switches = Switches { following: true, learning_policy: true };

#[test]
fn every_list_of_calls_is_the_javascripts() {
    let golden = common::read("lists.json");
    let ours: &[(&str, &[&str])] = &[
        ("PLUGIN_METHODS", PLUGIN_METHODS),
        ("PI_PACKAGE_METHODS", PI_PACKAGE_METHODS),
        ("MCP_CATALOG_METHODS", MCP_CATALOG_METHODS),
        ("APP_ACCOUNT_METHODS", APP_ACCOUNT_METHODS),
        ("MEMBER_ACCOUNT_CALLS", MEMBER_ACCOUNT_CALLS),
        ("WORKSPACE_CALLS", WORKSPACE_CALLS),
        ("MARKET_V2_METHODS", MARKET_V2_METHODS),
        ("HOOK_METHODS", HOOK_METHODS),
        ("HOOK_MARKET_METHODS", HOOK_MARKET_METHODS),
        ("PERSONALITY_METHODS", PERSONALITY_METHODS),
        ("RECIPE_MARKET_METHODS", RECIPE_MARKET_METHODS),
        ("RECIPE_DRAFT_METHODS", RECIPE_DRAFT_METHODS),
        ("AGENT_METHODS", AGENT_METHODS),
        ("COMPOSIO_METHODS", COMPOSIO_METHODS),
        ("MCP_APP_METHODS", MCP_APP_METHODS),
        ("COORDINATOR_METHODS", COORDINATOR_METHODS),
        ("DECISION_METHODS", DECISION_METHODS),
        ("ROUTER_METHODS", ROUTER_METHODS),
        ("PIPELINE_METHODS", PIPELINE_METHODS),
        ("NOTEBOOK_METHODS", NOTEBOOK_METHODS),
        ("CHANNEL_WORK_METHODS", CHANNEL_WORK_METHODS),
        ("JOB_METHODS", JOB_METHODS),
        ("CLAUDE_ARTIFACT_METHODS", CLAUDE_ARTIFACT_METHODS),
        ("IMAGE_METHODS", IMAGE_METHODS),
        ("AVATAR_METHODS", AVATAR_METHODS),
        ("UPKEEP_METHODS", UPKEEP_METHODS),
        ("GOAL_METHODS", GOAL_METHODS),
        ("CONTINUITY_MEMORY_METHODS", CONTINUITY_MEMORY_METHODS),
        ("MEMORY_IMPORT_METHODS", MEMORY_IMPORT_METHODS),
        ("PEOPLE_GRAPH_METHODS", PEOPLE_GRAPH_METHODS),
        ("SIMULATOR_METHODS", SIMULATOR_METHODS),
        ("SPACE_METHODS", SPACE_METHODS),
        ("WORKFLOW_METHODS", WORKFLOW_METHODS),
        ("CHANNEL_METHODS", CHANNEL_METHODS),
        ("WALLET_PROFILE_METHODS", WALLET_PROFILE_METHODS),
        ("SHOP_WALLET_METHODS", SHOP_WALLET_METHODS),
        ("PAYMENT_METHODS", PAYMENT_METHODS),
        ("NODE_METHODS", NODE_METHODS),
        ("PERMISSIONS_METHODS", PERMISSIONS_METHODS),
        ("EXTERNAL_AGENT_METHODS", EXTERNAL_AGENT_METHODS),
        ("OWNER_REMOTE_METHODS", OWNER_REMOTE_METHODS),
        ("PANEL_STARTS", PANEL_STARTS),
    ];
    let lists = golden["lists"].as_object().expect("lists");
    for (name, ours) in ours {
        assert_eq!(names(&lists[*name]), *ours, "{name}");
    }
    let held: Vec<&str> = ours.iter().map(|(name, _)| *name).collect();
    let left: Vec<&String> = lists.keys().filter(|name| !held.contains(&name.as_str())).collect();
    assert!(left.is_empty(), "lists with no Rust twin: {left:?}");
}

#[test]
fn the_limits_are_the_javascripts() {
    let golden = common::read("lists.json");
    let limit = |group: &str, key: &str| golden["limits"][group][key].as_u64().unwrap_or_else(|| panic!("{group}.{key}")) as usize;
    assert_eq!(plugin_limits::ID, limit("PLUGIN_LIMITS", "id"));
    assert_eq!(plugin_limits::SOURCE, limit("PLUGIN_LIMITS", "source"));
    assert_eq!(plugin_limits::QUERY, limit("PLUGIN_LIMITS", "query"));
    assert_eq!(plugin_limits::VALUES, limit("PLUGIN_LIMITS", "values"));
    assert_eq!(plugin_limits::VALUE, limit("PLUGIN_LIMITS", "value"));
    assert_eq!(plugin_limits::BOTS, limit("PLUGIN_LIMITS", "bots"));
    assert_eq!(provider_limits::ID, limit("PROVIDER_LIMITS", "id"));
    assert_eq!(provider_limits::SESSION, limit("PROVIDER_LIMITS", "session"));
    assert_eq!(provider_limits::SERVICE, limit("PROVIDER_LIMITS", "service"));
    assert_eq!(provider_limits::TEXT, limit("PROVIDER_LIMITS", "text"));
    assert_eq!(provider_limits::TOKEN, limit("PROVIDER_LIMITS", "token"));
    assert_eq!(provider_limits::ADDRESS, limit("PROVIDER_LIMITS", "address"));
    assert_eq!(space_sizes::NAME, limit("SPACE_SIZES", "name"));
    assert_eq!(space_sizes::PROMPT, limit("SPACE_SIZES", "prompt"));
    assert_eq!(space_sizes::NOTE, limit("SPACE_SIZES", "note"));
    assert_eq!(space_sizes::LABEL, limit("SPACE_SIZES", "label"));
    assert_eq!(space_sizes::STATE, limit("SPACE_SIZES", "state"));
    assert_eq!(space_sizes::STATE_KEYS, limit("SPACE_SIZES", "stateKeys"));
}

#[test]
fn the_capabilities_told_to_a_device_are_the_javascripts() {
    let golden = common::read("capabilities.json");
    assert_eq!(SPACE_CALLS, names(&golden["spaceCalls"]).as_slice());
    assert_eq!(PANEL_SQLITE_CALLS, names(&golden["panelSqliteCalls"]).as_slice());
    let sets = &golden["sets"];
    assert_eq!(capabilities(Switches::default()), names(&sets["all"]["all"]));
    assert_eq!(capabilities(FLAGS), names(&sets["flags"]["all"]));
    assert_eq!(remote_capabilities(Switches::default()), names(&sets["all"]["link"]));
    assert_eq!(remote_capabilities(FLAGS), names(&sets["flags"]["link"]));
    assert_eq!(link_capabilities(&|_| false, Switches::default()), names(&sets["none"]["link"]));
    assert_eq!(link_capabilities(&|_| false, FLAGS), names(&sets["noneFlags"]["link"]));
}

#[test]
fn a_capability_goes_when_a_call_it_needs_is_missing() {
    let golden = common::read("capabilities.json");
    let full = remote_capabilities(Switches::default());
    let lost = golden["oneOut"].as_object().expect("an object");
    for method in remote_methods() {
        let left = link_capabilities(&|call| call != *method, Switches::default());
        let gone: Vec<&str> = full.iter().copied().filter(|name| !left.contains(name)).collect();
        let wanted = lost.get(*method).map(names).unwrap_or_default();
        assert_eq!(gone, wanted, "without {method}");
    }
}
