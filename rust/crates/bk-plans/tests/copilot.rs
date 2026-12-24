//! Which Copilot runtime is started and what Settings says of it, against stand-in programs laid out as GitHub's
//! packages are (GitHub's own runtime is never started). Follows the choices of `providers/copilot/index.mjs`.
#![cfg(unix)]
mod common;

use std::{os::unix::fs::PermissionsExt, path::Path};

use bk_plans::{copilot_cli::Shipped, provider::Provider};
use common::world::{World, write_program};
use serde_json::{Value, json};

/// A runtime of this version: it answers `--version`, then speaks the framed protocol. It notes how it was started.
/// (In bash: the plain shell of a Debian can't read a number of characters.)
fn standin(version: &str, more: &str) -> String {
    format!(
        r#"#!/bin/bash
if [ "$1" = "--version" ]; then echo "GitHub Copilot CLI {version}."; exit 0; fi
echo "$@" > "$0.args"
echo start >> "$0.starts"
echo "${{COPILOT_SDK_AUTH_TOKEN:-none}}" > "$0.token"
reply() {{ local out="$1"; printf 'Content-Length: %s\r\n\r\n%s' "${{#out}}" "$out"; }}
result() {{ reply "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$1}}"; }}
failure() {{ reply "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{{\"code\":$1,\"message\":\"$2\"}}}}"; }}
read_request() {{
  len=0
  while IFS= read -r header; do
    header=${{header%$'\r'}}
    case "$header" in Content-Length:*) len=${{header#Content-Length: }};; "") break;; esac
  done || return 1
  IFS= read -r -n "$len" body || return 1
  id=${{body#*\"id\":}}; id=${{id%%[!0-9]*}}
}}
while read_request; do
  case "$body" in
{more}    *'"method":"connect"'*) result '{{"protocolVersion":4}}';;
    *'"method":"llmInference.setProvider"'*) result '{{}}';;
    *'"method":"status.get"'*) result '{{"version":"{version}","protocolVersion":4}}';;
    *'"method":"auth.getStatus"'*) result '{{"isAuthenticated":false}}';;
    *'"method":"models.list"'*) result '{{"models":[{{"id":"auto","name":"Auto"}},{{"id":"gpt-6","name":"GPT-6"}},{{"id":"claude-sonnet-4.5","name":"Claude Sonnet 4.5"}},{{"id":"claude-sonnet-5","name":"Claude Sonnet 5"}},{{"id":"claude-sonnet-9","name":"Off","policy":{{"state":"disabled"}}}}]}}';;
    *) failure -32601 "Unhandled method";;
  esac
done"#
    )
}

/// (The stand-ins say versions far ahead of the real ones: the computer that runs the tests may have GitHub's own.)
fn target() -> String {
    let os = if cfg!(target_os = "macos") { "darwin" } else { "linux" };
    format!("{os}-{}", if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" })
}

/// GitHub's packages as they ship: the SDK and this computer's runtime.
fn packages(folder: &Path, version: &str) -> Shipped {
    packages_answering(folder, version, "")
}

/// The same, with these answers before its usual ones.
fn packages_answering(folder: &Path, version: &str, more: &str) -> Shipped {
    let sdk = folder.join("copilot-sdk");
    std::fs::create_dir_all(sdk.join("dist")).expect("a folder");
    std::fs::write(sdk.join("package.json"), r#"{"name":"@microsoft/copilot-sdk","version":"2.0.11"}"#).expect("a manifest");
    std::fs::write(sdk.join("dist/cliVersion.js"), format!("export const COPILOT_CLI_VERSION = \"{version}\";\n")).expect("its version");
    let target = target();
    let programs = folder.join(format!("copilot-sdk-{target}/prebuilds/{target}"));
    std::fs::create_dir_all(&programs).expect("a folder");
    write_program(&programs, "copilot-runtime", &standin(version, more));
    Shipped::in_modules(folder).expect("a shipped runtime")
}

fn shipped_program(folder: &Path) -> std::path::PathBuf {
    let target = target();
    folder.join(format!("copilot-sdk-{target}/prebuilds/{target}/copilot-runtime"))
}

fn world(shipped: Shipped) -> World {
    World::with(&["copilot"], |config| config.copilot_shipped = Some(shipped))
}

async fn row(world: &World) -> Value {
    let list = world.call("providers", vec![json!(true)]).await.expect("providers");
    list.as_array().expect("a list").iter().find(|row| row["id"] == "copilot").expect("copilot").clone()
}

fn noted(program: &Path, what: &str) -> String {
    std::fs::read_to_string(format!("{}.{what}", program.display())).unwrap_or_default().trim().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_install_needs_no_copilot_command() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages(app.path(), "91.0.5"));
    let row = row(&world).await;
    assert_eq!(row["installed"], true, "{row}");
    assert_eq!((row["connected"].as_bool(), row["version"].as_str(), row["signIn"].as_str()), (Some(false), Some("91.0.5"), Some("browser")));
    assert_eq!(row["message"], "Sign in with a GitHub account that has Copilot access.");
    let update = &row["cliUpdate"];
    assert_eq!(
        (update["installedVersion"].as_str(), update["binarySource"].as_str(), update["canUpdate"].as_bool()),
        (Some("2.0.11"), Some("bundled"), Some(false)),
        "{update}"
    );
    assert!(update.get("runtime").is_none(), "the shipped runtime is what Settings calls bundled: {update}");
    // Nothing of the person's is changed, and there is no command for them to choose.
    let setup = world.call("providerCliSetup", vec![json!("copilot"), json!({"action": "scan"})]).await.expect("setup");
    assert_eq!(setup, Value::Null);
    let program = shipped_program(app.path());
    assert_eq!(noted(&program, "args"), "--headless --no-auto-update --stdio");
    assert_eq!(noted(&program, "token"), "none");
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_signed_in_is_not_asked_by_starting_another_runtime_each_time() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages(app.path(), "91.0.5"));
    let copilot = world.plans.copilot();
    let program = shipped_program(app.path());
    let starts = || noted(&program, "starts").lines().count();
    assert_eq!(copilot.status().await.expect("a status")["connected"], false);
    let once = starts();
    assert_eq!(copilot.status().await.expect("a status")["connected"], false);
    assert_eq!(starts(), once, "the plan screens ask every two minutes");
    // The chats' process lists the models too.
    assert!(copilot.models().await.is_err(), "no account to list them for");
    assert_eq!(starts(), once);
    copilot.forget_status();
    assert_eq!(copilot.status().await.expect("a status")["connected"], false);
    assert_eq!(starts(), once + 1, "a refresh asks again");
}

/// A program that hangs at its start, or fails slowly, is started once for all who wait for it.
#[tokio::test(flavor = "multi_thread")]
async fn those_who_wait_for_a_start_that_fails_start_none_of_their_own() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages_answering(app.path(), "91.0.5", "    *'\"method\":\"connect\"'*) sleep 1; exit 3;;\n"));
    let copilot = world.plans.copilot();
    let program = shipped_program(app.path());
    let starts = || noted(&program, "starts").lines().count();
    let (one, two, three) = tokio::join!(copilot.models(), copilot.models(), copilot.models());
    assert!(one.is_err() && two.is_err() && three.is_err());
    assert_eq!(starts(), 1, "one start answers them all");
    assert!(copilot.models().await.is_err());
    assert_eq!(starts(), 2, "and the next one tries again");
}

/// A runtime may say that nobody is signed in only because it has no network.
#[tokio::test(flavor = "multi_thread")]
async fn a_no_to_somebody_who_was_connected_is_asked_again_at_the_next_look() {
    let app = tempfile::tempdir().expect("a folder");
    let offline = app.path().join("offline");
    let answers = format!(
        "    *'\"method\":\"auth.getStatus\"'*) if [ -e '{}' ]; then result '{{\"isAuthenticated\":false}}'; else result '{{\"isAuthenticated\":true,\"login\":\"octocat\",\"authType\":\"user\"}}'; fi;;\n",
        offline.display()
    );
    let shipped = packages_answering(app.path(), "91.0.5", &answers);
    let before = world(shipped.clone());
    assert_eq!(before.plans.copilot().status().await.expect("a status")["connected"], true);
    std::fs::write(&offline, "").expect("no network");
    assert_eq!(before.plans.copilot().status().await.expect("a status")["connected"], false);
    // Restarted, still without it.
    let data = before.dir.path().join("data");
    let after = World::with(&["copilot"], |config| {
        config.copilot_shipped = Some(shipped);
        config.data_dir = data;
    });
    let copilot = after.plans.copilot();
    assert_eq!(copilot.status().await.expect("a status")["connected"], false);
    std::fs::remove_file(&offline).expect("the network is back");
    assert_eq!(copilot.status().await.expect("a status")["connected"], true, "asked again, not remembered for ten minutes");
}

#[tokio::test(flavor = "multi_thread")]
async fn models_have_auto_and_recommend_the_newest_sonnet() {
    let app = tempfile::tempdir().expect("a folder");
    let signed_in = "    *'\"method\":\"auth.getStatus\"'*) result '{\"isAuthenticated\":true,\"login\":\"octocat\",\"authType\":\"user\"}';;\n";
    let world = world(packages_answering(app.path(), "91.0.5", signed_in));
    assert_eq!(row(&world).await["connected"], true);
    let models = world.plans.models(true, None).await.expect("models");
    let ids: Vec<&str> = models.iter().filter(|model| model["provider"] == "copilot").filter_map(|model| model["id"].as_str()).collect();
    assert!(ids.contains(&"auto"), "the Free and Student plans have no other: {ids:?}");
    let recommended: Vec<&str> = models.iter().filter(|model| model["recommended"] == true).filter_map(|model| model["id"].as_str()).collect();
    assert_eq!(recommended, ["claude-sonnet-5"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_newer_copy_of_the_persons_own_is_used_and_an_older_one_is_not() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages(app.path(), "91.0.5"));
    world.program("copilot", &standin("91.0.4", ""));
    assert_eq!(row(&world).await["version"], "91.0.5", "an old copy never replaces the shipped one");

    let app = tempfile::tempdir().expect("a folder");
    let world = self::world(packages(app.path(), "91.0.5"));
    let own = world.program("copilot", &standin("91.0.9", ""));
    let row = row(&world).await;
    assert_eq!(row["version"], "91.0.9", "{row}");
    let runtime = &row["cliUpdate"]["runtime"];
    assert_eq!(
        (runtime["source"].as_str(), runtime["installedVersion"].as_str(), runtime["channel"].as_str()),
        (Some("system"), Some("91.0.9"), Some("stable")),
        "{row}"
    );
    assert!(!noted(&own, "args").is_empty());
    assert!(noted(&shipped_program(app.path()), "args").is_empty(), "the shipped one isn't started");
    let refused = world.call("updateProviderCli", vec![json!("copilot"), json!({"channel": "prerelease"})]).await.expect_err("no installs");
    assert!(refused.message().contains("can't install Copilot runtimes"), "{}", refused.message());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_that_does_not_start_as_it_said_gives_way_to_the_shipped_one() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages(app.path(), "91.0.5"));
    // It says 91.0.9 on the command line and 91.0.8 once it runs.
    world.program("copilot", &standin("91.0.9", "    *'\"method\":\"status.get\"'*) result '{\"version\":\"91.0.8\"}';;\n"));
    let row = row(&world).await;
    assert_eq!(row["version"], "91.0.5", "{row}");
    let runtime = &row["cliUpdate"]["runtime"];
    assert_eq!(runtime["source"], "bundled", "{row}");
    assert_eq!(runtime["fallbackReason"], "Botkins couldn't start or verify the selected Copilot runtime.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pasted_token_and_a_trial_change_how_it_signs_in() {
    let app = tempfile::tempdir().expect("a folder");
    let world = world(packages(app.path(), "91.0.5"));
    world.safe.kept.lock().insert("terminal-provider-copilot".into(), "gho_standin".into());
    row(&world).await;
    let program = shipped_program(app.path());
    assert_eq!(noted(&program, "args"), "--headless --no-auto-update --stdio --auth-token-env COPILOT_SDK_AUTH_TOKEN --no-auto-login");
    assert_eq!(noted(&program, "token"), "gho_standin");

    let app = tempfile::tempdir().expect("a folder");
    let shipped = packages(app.path(), "91.0.5");
    let world = World::with(&["copilot"], |config| {
        config.copilot_shipped = Some(shipped);
        config.trial = true;
    });
    row(&world).await;
    assert_eq!(noted(&shipped_program(app.path()), "args"), "--headless --no-auto-update --stdio --no-auto-login");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shipped_program_that_may_not_be_run_is_copied_into_botkins_own_folder() {
    let app = tempfile::tempdir().expect("a folder");
    let shipped = packages(app.path(), "91.0.5");
    std::fs::set_permissions(shipped_program(app.path()), std::fs::Permissions::from_mode(0o644)).expect("its permissions");
    let world = world(shipped);
    assert_eq!(row(&world).await["version"], "91.0.5");
    let target = target();
    let copy = world.dir.path().join(format!("data/copilot/runtime/2.0.11-{target}/prebuilds/{target}/copilot-runtime"));
    assert!(!noted(&copy, "args").is_empty(), "{}", copy.display());
    assert!(noted(&shipped_program(app.path()), "args").is_empty());
}
