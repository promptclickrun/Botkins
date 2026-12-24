//! The list of children and what opening one shows, held to what `child-work.mjs` says of the same
//! state (tests/golden/child_work.json, made by tests/generate.mjs).

mod common;

use bk_base::{Json, Value};
use bk_teamwork::{Hub, port::Ports};

use common::{golden, load, norm, workspace};

#[test]
fn rows_and_details_are_the_ones_of_the_javascript_host() {
    let cases = golden("child_work.json");
    assert!(cases.as_array().is_some_and(|cases| cases.len() >= 6));
    for case in cases.as_array().unwrap_or(&Vec::new()) {
        let dir = tempfile::tempdir().expect("a folder");
        let ws = workspace(dir.path());
        load(&ws, case.at("input"));
        let hub = Hub::new(Ports::default());
        let now = case.whole("now").expect("a time");
        let name = case.text("name").unwrap_or_default();
        let state = ws.read();
        let list = norm(&Value::Array(hub.child_work_list(&ws, &state, now)));
        assert_eq!(list, norm(case.at("list")), "the rows of: {name}");
        for opened in case.list("details") {
            let detail = hub.child_work_detail(&ws, &state, opened.text("chatId").unwrap_or_default(), opened.text("id").unwrap_or_default());
            assert_eq!(norm(&detail), norm(opened.at("detail")), "opening {} of: {name}", opened.text("id").unwrap_or_default());
        }
    }
}
