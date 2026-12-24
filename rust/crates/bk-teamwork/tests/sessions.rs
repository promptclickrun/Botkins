//! The names of the sessions a teammate keeps, which files of the JavaScript host already hold.

mod common;

use bk_base::Json;
use bk_state::{Chat, Doc};
use bk_teamwork::teamwork::{helper_session_id, scoped_session_id};

use common::golden;

#[test]
fn session_names_are_the_ones_files_already_hold() {
    let golden = golden("sessions.json");
    assert!(golden.list("helper").len() >= 4 && golden.list("scoped").len() >= 6);
    for case in golden.list("helper") {
        let chat = Chat::from_map(case.at("chat").as_object().cloned().unwrap_or_default());
        assert_eq!(helper_session_id(&chat, case.text("bot").unwrap_or_default()), case.text("id").unwrap_or_default());
    }
    for case in golden.list("scoped") {
        let name = scoped_session_id(case.text("kind").unwrap_or_default(), case.text("id").unwrap_or_default(), case.text("bot").unwrap_or_default());
        assert_eq!(name, case.text("name").unwrap_or_default());
    }
}
