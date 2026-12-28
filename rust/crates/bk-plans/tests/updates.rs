//! Checking and updating the program behind a provider. Ported from desktop/test/model-refresh-and-cli-updates.test.mjs
//! ("outdated fake CLI shows update, caches 12h, stays quiet offline, …"): the copy is a scripted npm package in a made-up prefix.
#![cfg(unix)]
mod common;

use std::os::unix::fs::symlink;

use common::world::{World, codex_script, write_program};
use serde_json::{Value, json};

const LATEST: &str = "https://registry.npmjs.org/-/package/@openai%2Fcodex/dist-tags";

#[tokio::test]
async fn a_general_update_check_leaves_opencode_alone_until_enabled() {
    let world = World::new(&["opencode", "openai-api"]);
    let marker = world.home.join("opencode-probed");
    world.program("opencode", &format!("echo probed >> '{}'\nexit 1", marker.display()));
    world.plans.updates().check_all(true).await;
    assert!(!marker.exists());
    world.plans.set_provider_enabled(&json!("opencode"), &json!(true)).await.expect("enable OpenCode");
    world.plans.updates().check_all(true).await;
    assert!(marker.is_file());
}

/// A computer whose `codex` is an npm package in its own prefix, at the version in a file; its `npm` writes the new one.
fn computer(installed: &str, new_version: &str) -> (World, std::path::PathBuf) {
    let prefix = std::fs::canonicalize(tempfile::tempdir().expect("a folder").keep()).expect("its real path");
    let package = prefix.join("lib/node_modules/@openai/codex");
    std::fs::create_dir_all(package.join("bin")).expect("a folder");
    std::fs::create_dir_all(prefix.join("bin")).expect("a folder");
    let version_file = prefix.join("installed-version.txt");
    std::fs::write(&version_file, installed).expect("a version");
    std::fs::write(package.join("package.json"), json!({"name": "@openai/codex", "version": installed}).to_string()).expect("a package");
    let script = codex_script(&[
        ("initialize", r#"{"userAgent":"botkins/0.1.2"}"#),
        ("account/read", r#"{"account":{"type":"chatgpt","email":"me@example.com","planType":"plus"},"requiresOpenaiAuth":true}"#),
    ])
    .replace(r#"echo "codex-cli 0.200.1""#, &format!(r#"read v < "{}"; echo "codex-cli $v""#, version_file.display()))
    // Codex tells its own version in the user agent of the app server.
    .replace("while IFS= read -r line; do", &format!("while IFS= read -r line; do read ver < \"{}\";", version_file.display()))
    .replace(r#"'{"userAgent":"botkins/0.1.2"}'"#, r#"'{"userAgent":"botkins/'"$ver"' (Mac OS)"}'"#);
    write_program(&package.join("bin"), "codex.js", &script);
    symlink(package.join("bin/codex.js"), prefix.join("bin/codex")).expect("a link");
    let (path, file) = (prefix.join("bin").display().to_string(), version_file.display().to_string());
    let world = World::with(&["codex"], move |config| {
        let bin = config.machine.env.get("PATH").cloned().unwrap_or_default();
        config.machine.env.insert("PATH".into(), format!("{path}:{bin}"));
    });
    // The npm of this computer: it installs the newer version into the prefix by writing it where the copy reads it.
    world.program("npm", &format!("if [ \"$1\" = install ]; then echo \"$@\" > \"{file}.args\"; echo {new_version} > \"{file}\"; fi; exit 0"));
    (world, prefix)
}

#[tokio::test(flavor = "multi_thread")]
async fn an_outdated_copy_shows_the_update_and_stays_quiet_offline() {
    let (world, prefix) = computer("0.171.0", "0.172.0");
    // Offline: the installed version is known, the newest is not, and there is nothing to update.
    let offline = world.plans.updates().check_one("codex", true).await.expect("a check").expect("a snapshot");
    assert_eq!(offline["installedVersion"], "0.171.0");
    assert!(offline.get("latestVersion").is_none_or(Value::is_null));
    assert_eq!(offline["updateAvailable"], false);
    assert_eq!(offline["binaryPath"], prefix.join("bin/codex").display().to_string());
    // Online: the newer version is found.
    world.latest.routes.lock().insert(LATEST.into(), r#"{"latest":"0.172.0"}"#.into());
    let online = world.plans.updates().check_one("codex", true).await.expect("a check").expect("a snapshot");
    assert_eq!(online["latestVersion"], "0.172.0");
    assert_eq!(online["updateAvailable"], true);
    assert_eq!(online["canUpdate"], true);
    assert_eq!(online["binarySource"], "npm");
    // The settings page is told which provider has an update.
    let summary = world.plans.updates_summary(None);
    assert_eq!(summary.len(), 1);
    assert_eq!(summary[0]["id"], "codex");
    assert_eq!(summary[0]["installedVersion"], "0.171.0");
    assert_eq!(summary[0]["latestVersion"], "0.172.0");
    assert_eq!(summary[0]["state"], "idle");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_runs_npm_in_the_copys_own_prefix_and_reads_the_new_version() {
    let (world, prefix) = computer("0.171.0", "0.172.0");
    world.latest.routes.lock().insert(LATEST.into(), r#"{"latest":"0.172.0"}"#.into());
    let started = world.call("updateProviderCli", vec![json!("codex")]).await.expect("an update");
    assert_eq!(started["state"], "updating");
    assert_eq!(started["message"], "Updating ChatGPT...");
    // The update runs on its own; the snapshot says when it is done.
    let mut done = Value::Null;
    for _ in 0..100 {
        done = world.plans.updates().snapshot("codex").unwrap_or(Value::Null);
        if done["state"] != "updating" && done["installedVersion"] == "0.172.0" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(done["installedVersion"], "0.172.0");
    let args = std::fs::read_to_string(prefix.join("installed-version.txt.args")).expect("npm was asked");
    assert_eq!(args.trim(), format!("install -g --prefix {} @openai/codex@latest", prefix.display()));
    assert_eq!(done["updateAvailable"], false);
}
