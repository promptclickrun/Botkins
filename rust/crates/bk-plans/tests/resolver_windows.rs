//! Finding a program that npm installed on Windows, where the tests of Unix in `resolver.rs` don't run: a `.cmd` in
//! `%APPDATA%\npm`, which a host that started before the install doesn't have on its `Path`.
#![cfg(windows)]

mod common;

use std::collections::BTreeMap;

use bk_plans::{
    cli::{Login, Machine},
    resolver::{CliOptions, ProviderCli},
};
use common::world::{claude_script, write_program};

#[tokio::test(flavor = "multi_thread")]
async fn a_claude_code_that_npm_installed_is_found_without_being_on_the_path() {
    let dir = tempfile::tempdir().expect("a folder");
    let home = dir.path().join("home");
    let app_data = home.join("AppData").join("Roaming");
    let (npm, elsewhere) = (app_data.join("npm"), dir.path().join("bin"));
    for folder in [&npm, &elsewhere] {
        std::fs::create_dir_all(folder).expect("a folder");
    }
    let shim = write_program(&npm, "claude", &claude_script("{}", "{}", "{}"));
    let mut options = CliOptions::new("claude", Some(&dir.path().join("data")));
    options.machine = Machine {
        // As Windows spells it.
        env: BTreeMap::from([("Path".to_owned(), elsewhere.display().to_string()), ("APPDATA".to_owned(), app_data.display().to_string())]),
        home: home.display().to_string(),
        platform: bk_core::platform().to_owned(),
        system_dirs: Some(Vec::new()),
        login: Some(Login::default()),
    };
    let found = ProviderCli::new(options).locate().await.expect("a scan").expect("found");
    assert_eq!(std::fs::canonicalize(found).expect("a file"), std::fs::canonicalize(shim).expect("a file"));
}
