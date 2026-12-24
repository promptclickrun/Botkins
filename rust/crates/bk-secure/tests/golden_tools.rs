//! The six tools a bot is given: names, words and schemas as the JavaScript lists them (`tests/golden/tools.json`).
//! `use_credential` says when it asks in words of its own since issue 1457.

mod common;

use std::sync::Arc;

use bk_base::{Json, json};
use bk_secure::inputs::SecureInputs;
use bk_secure::tools::{Hub, SecureTools};
use common::{cases, golden, norm};

#[test]
fn the_catalog_has_the_same_tools_in_the_same_words() {
    let file = golden("tools");
    let want = cases(&file, "tools");
    let hub = Arc::new(Hub::new(Arc::new(SecureInputs::new())));
    let got = SecureTools::new(hub).catalog();
    assert_eq!(got.len(), want.len(), "{:?}", got.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>());
    for (tool, case) in got.iter().zip(want) {
        assert_eq!(json!(tool.name), *case.at("name"));
        assert_eq!(json!(tool.family), *case.at("family"), "{}", tool.name);
        assert_eq!(json!(tool.description), *case.at("description"), "{}", tool.name);
        assert_eq!(norm(&tool.parameters).to_string(), norm(case.at("parameters")).to_string(), "{}", tool.name);
        assert_eq!(json!(tool.read_only), *case.at("readOnly"), "{}", tool.name);
    }
}

#[test]
fn the_limits_and_lists_are_the_javascripts() {
    let file = golden("tools");
    let constants = cases(&file, "constants")[0].clone();
    assert_eq!(json!(bk_secure::otp::OTP_TTL_MS), *constants.at("otpTtlMs"));
    assert_eq!(json!(bk_secure::otp::OTP_DEFAULT_WINDOW_MS), *constants.at("otpDefaultWindowMs"));
    let sorted = |list: &[&str]| {
        let mut list: Vec<&str> = list.to_vec();
        list.sort_unstable();
        json!(list)
    };
    assert_eq!(sorted(bk_secure::trusted::BLOCKED_SHELLS), *constants.at("blockedShells"));
    assert_eq!(sorted(&bk_secure::plan::BLOCKED_ENV_VARS), *constants.at("blockedEnvVars"));
    assert_eq!(json!(bk_secure::plan::SECURE_FIELD_KINDS), *constants.at("fieldKinds"));
    assert_eq!(json!(bk_secure::plan::SECURE_PRESETS), *constants.at("presets"));
    assert_eq!(json!(bk_secure::plan::CREDENTIAL_FIELD_SOURCES), *constants.at("fieldSources"));
}
