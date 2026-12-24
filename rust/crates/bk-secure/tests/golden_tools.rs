//! The six tools a bot is given: names, words and schemas as the JavaScript lists them (`tests/golden/tools.json`).
//! `use_credential` says when it asks in words of its own since issue 1457.

mod common;

use std::sync::Arc;

use bk_base::{Json, json};
use bk_secure::inputs::SecureInputs;
use bk_secure::tools::{Hub, SecureTools};
use common::{cases, golden, norm};

/// The JavaScript's words for `use_credential`, with what issue 1457 changed in them and nothing else.
fn since_issue_1457(theirs: &str) -> String {
    let changed = [
        ("strictly ask-only with no standing grants", "no standing grants"),
        (
            "Runs immediately under an owner standing grant (except `native_fill`, which always asks); otherwise raises an owner approval card first.",
            "Runs without an approval card when the owner's Approvals are set to Everything, or under an owner standing grant (never for `native_fill`); otherwise raises an owner approval card first. A standing grant covers a site for HTTPS requests, and a program or script with any arguments for `env_exec`.",
        ),
    ];
    let mut words = theirs.to_owned();
    for (before, now) in changed {
        assert_eq!(words.matches(before).count(), 1, "the JavaScript no longer says: {before}");
        words = words.replace(before, now);
    }
    words
}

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
        let theirs = case.at("description").as_str().expect("a description");
        let want = if tool.name == "use_credential" { since_issue_1457(theirs) } else { theirs.to_owned() };
        assert_eq!(tool.description, want, "{}", tool.name);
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
