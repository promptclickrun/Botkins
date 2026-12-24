//! Which program may be given a secret, and where a person's own home is (`tests/golden/trusted.json`).
#![cfg(unix)]

mod common;

use bk_base::{Json, Value, json};
use bk_secure::home::{command_home, person_home, person_of_chat};
use bk_secure::trusted::{Options, resolve_trusted_executable};
use common::{cases, check, golden, words};
use std::os::unix::fs::{PermissionsExt, symlink};

fn put(at: &std::path::Path, name: &str, body: &str, mode: u32) {
    std::fs::write(at.join(name), body).expect("a file");
    std::fs::set_permissions(at.join(name), std::fs::Permissions::from_mode(mode)).expect("a mode");
}

/// The tree `tests/generate.mjs` made: `<tree>/bin` with the same programs.
fn tree() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let held = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(held.path()).expect("a path");
    let dir = root.join("bin");
    std::fs::create_dir(&dir).expect("a folder");
    for (name, body, mode) in [
        ("tool", "#!/bin/sh\necho tool\n", 0o755),
        ("tool2", "#!/bin/sh\necho tool2\n", 0o755),
        ("zsh", "#!/bin/sh\n", 0o755),
        ("python3", "#!/bin/sh\n", 0o755),
        ("node", "#!/bin/sh\n", 0o755),
        ("env", "#!/bin/sh\n", 0o755),
        ("Tool.sh", "#!/bin/sh\n", 0o755),
        ("plain", "x\n", 0o644),
        ("writable", "#!/bin/sh\n", 0o777),
        ("empty", "", 0o755),
    ] {
        put(&dir, name, body, mode);
    }
    std::fs::create_dir(dir.join("folder")).expect("a folder");
    symlink(dir.join("tool"), dir.join("toollink")).expect("a link");
    symlink(dir.join("zsh"), dir.join("shlink")).expect("a link");
    symlink(dir.join("missing"), dir.join("dangling")).expect("a link");
    (held, root, dir)
}

fn unfill(text: &str, root: &std::path::Path, dir: &std::path::Path) -> String {
    text.replace(&*dir.to_string_lossy(), "@dir").replace(&*root.to_string_lossy(), "@tree")
}

#[test]
fn a_program_is_resolved_verified_and_hashed_as_the_javascript_does() {
    let file = golden("trusted");
    let list = cases(&file, "resolves");
    assert!(list.len() > 100);
    let (_held, root, dir) = tree();
    for case in list {
        let command = case.at("command").as_str().unwrap_or("").replace("@dir", &dir.to_string_lossy());
        let dirs: Option<Vec<String>> = case
            .at("trustedDirs")
            .as_array()
            .filter(|dirs| !dirs.is_empty())
            .map(|dirs| dirs.iter().filter_map(|d| d.as_str()).map(|d| d.replace("@dir", &dir.to_string_lossy())).collect());
        let mut options = Options::host();
        options.trusted_dirs = dirs.as_deref();
        let got = words(resolve_trusted_executable(&command, &options))
            .map(|found| json!({"requested": found.requested, "resolvedPath": found.resolved_path, "exeSha256": found.exe_sha256}))
            .map(|value| serde_json::from_str::<Value>(&unfill(&value.to_string(), &root, &dir)).expect("json"))
            .map_err(|error| unfill(&error, &root, &dir));
        check(case, got);
    }
}

#[test]
fn a_member_gets_a_home_of_their_own_and_the_owner_keeps_the_computers() {
    let file = golden("trusted");
    let (_held, root, dir) = tree();
    let data = root.join("data");
    std::fs::create_dir(&data).expect("a folder");
    let home_value = |found: bk_base::Result<Option<bk_secure::home::Home>>| {
        words(found).map(|home| {
            home.map_or(Value::Null, |home| {
                let env: bk_base::Map = home.env.iter().map(|(key, value)| ((*key).to_owned(), json!(value))).collect();
                json!({"dir": home.dir.to_string_lossy(), "env": env})
            })
        })
    };
    let back = |got: Result<Value, String>| got.map(|value| serde_json::from_str::<Value>(&unfill(&value.to_string(), &root, &dir)).expect("json"));
    for case in cases(&file, "homes") {
        // JavaScript gives nothing for a person that is not text; so does an empty name.
        let person = case.at("person").as_str().unwrap_or("");
        check(case, back(home_value(person_home(&data, person))));
    }
    for case in cases(&file, "commandHomes") {
        check(case, back(home_value(command_home(&data, case.at("person").as_str().unwrap_or("")))));
    }
    for case in cases(&file, "chats") {
        let chat: bk_state::Chat = serde_json::from_value(case.at("chat").clone()).unwrap_or_default();
        let chat = if case.at("chat").is_object() { chat } else { bk_state::Chat::default() };
        assert_eq!(person_of_chat(&chat), case.at("person").as_str().unwrap_or(""), "case {case}");
    }
}
