//! Who may make a channel's calls, and what a member is shown of one, as link/team.mjs answers
//! (`bk-projects/tests/channels.mjs` writes the vectors).

use bk_base::{Json, Value, json};
use bk_team::{Extra, JsonLookups, authorize, filter_parts};

fn golden() -> Value {
    serde_json::from_str(include_str!("golden/channel-rights.json")).expect("golden vectors")
}

#[test]
fn a_channels_calls_are_allowed_and_refused_as_the_javascript_does() {
    let golden = golden();
    let lookups = JsonLookups::new(golden.at("lookups").clone());
    for row in golden.list("rows") {
        let have = authorize(row.at("principal"), golden.at("team"), row.text("method").expect("a method"), row.list("args"), &lookups);
        assert_eq!(Some(have), row.text("refusal"), "{row}");
    }
}

#[test]
fn a_member_is_shown_a_channel_without_paths_or_history() {
    let golden = golden();
    for entry in golden.list("shown") {
        let shown = filter_parts(golden.at("parts"), entry.at("principal"), golden.at("team"), &Extra::default());
        assert_eq!(shown.at("projects"), entry.at("projects"), "{}", json!(entry.at("principal")));
    }
}
