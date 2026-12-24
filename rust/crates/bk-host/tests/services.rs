//! What one part of the put-together host looks up of another by its kind. A lookup that finds
//! nothing is silent, so each is asked for here.

use std::{ffi::OsString, process::Command, sync::Arc};

use bk_base::{Json as _, Value, json};
use bk_core::{Call, Caller, Headless, Host, OWNER, Scripts, Vault};
use bk_host::assemble::{Assembly, Setting, assemble};
use bk_teamwork::peers::Peer;
use tokio_util::sync::CancellationToken;

/// The home of the test that runs alone as `name`, or none after running it alone.
fn alone(name: &str) -> Option<OsString> {
    let home = std::env::var_os("BOTKINS_SERVICES_TEST_HOME");
    if home.is_none() {
        // No account, installed CLI, key store or real home is visible to a feature.
        let dir = tempfile::tempdir().unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture"])
            .env_clear()
            .env("BOTKINS_SERVICES_TEST_HOME", dir.path())
            .env("HOME", dir.path())
            .env("TMPDIR", dir.path())
            .env("USERPROFILE", dir.path())
            .env("PATH", dir.path())
            .env("BOTKINS_SIGNED_OUT", "1")
            .env("BOTKINS_KEY_SOURCE", "file")
            .env("BOTKINS_PROVIDERS", "botkins")
            .env("HTTPS_PROXY", "http://127.0.0.1:9")
            .env("HTTP_PROXY", "http://127.0.0.1:9")
            .envs(std::env::vars_os().filter(|(key, _)| key == "SystemRoot"))
            .status()
            .unwrap();
        assert!(status.success());
    }
    home
}

/// A host put together on a folder of its own, for `host`.
fn put_together(folder: &std::path::Path, host: Arc<dyn Host>) -> Assembly {
    let setting = Setting {
        host,
        version: "0.0.0".into(),
        trial: true,
        keys: None,
        app: Default::default(),
        link: Default::default(),
        closing: CancellationToken::new(),
    };
    assemble(folder, setting).unwrap()
}

#[test]
fn the_command_line_finds_script_commands_and_the_key_store() {
    let Some(home) = alone("the_command_line_finds_script_commands_and_the_key_store") else { return };
    let folder = tempfile::tempdir_in(home).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _running = runtime.enter();
    let host = put_together(folder.path(), Arc::new(Headless::default()));
    assert!(host.ws.get::<dyn Scripts>().is_some(), "a script command sent from the command line would go to the bot unasked");
    assert!(host.ws.get::<dyn Vault>().is_some(), "an ACP store's key could not be kept");

    // What a bot is told at the start and with a request: each part is asked for by a name, and a name that nobody answers is
    // silently nothing.
    let mut asked: Vec<&str> = bk_engine::SAID.into_iter().chain(bk_engine::ADDED).collect();
    asked.sort_unstable();
    assert_eq!(host.ws.registry().said(), asked, "every part that is asked for is said by a feature, and none is said for nobody");
}

/// A terminal host that was given an X screen, as the one with its private Linux desktop is.
struct Screened;
impl Host for Screened {
    fn display(&self) -> Value {
        json!({"available": true, "kind": "x11"})
    }
}

#[test]
fn a_host_with_an_x_screen_has_the_built_in_browser_on() {
    let Some(home) = alone("a_host_with_an_x_screen_has_the_built_in_browser_on") else { return };
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _running = runtime.enter();
    let on = |host: Arc<dyn Host>| {
        let folder = tempfile::tempdir_in(&home).unwrap();
        let host = put_together(folder.path(), host);
        // A start brings the saved settings to what this version keeps.
        runtime.block_on(host.start());
        let on = host.ws.read().settings().yes("nativeBrowser");
        runtime.block_on(host.stop()).unwrap();
        on
    };
    assert!(on(Arc::new(Screened)), "the bots of a host with a private desktop have no browser");
    assert!(!on(Arc::new(Headless::default())), "a host with no screen leaves it to the person");
}

/// What another of the owner's computers asks this one for first. Bots use the apps of a Mac that is a node, so computer use
/// is on. (A command that runs here for another computer is in tests/hosts/node.test.mjs.)
#[test]
fn another_computer_learns_what_this_one_offers() {
    let Some(home) = alone("another_computer_learns_what_this_one_offers") else { return };
    let folder = tempfile::tempdir_in(home).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _running = runtime.enter();
    let host = put_together(folder.path(), Arc::new(Headless::default()));
    let own = |method: &str, args: Value| {
        let caller = Caller { person: OWNER.into(), device: None };
        let args = args.as_array().cloned().unwrap().into();
        host.ws.call(Call { ws: host.ws.clone(), method: method.into(), args, caller, cancel: CancellationToken::new() })
    };
    let peer = || Peer {
        profile_id: "profile-1".into(),
        server_id: "cloud".into(),
        server_key: "key-1".into(),
        name: "Cloud".into(),
        target_id: "here".into(),
        target_key: "key-2".into(),
        target_name: "Studio".into(),
    };
    runtime.block_on(async {
        host.start().await;
        own("setPreferences", json!([{"computerUse": true}])).await.unwrap();
        own("nodeSetup", json!([{"name": "Studio"}])).await.unwrap();
        own("nodeSetWholeComputer", json!([true])).await.unwrap();
        own("nodeSetExecMode", json!(["full"])).await.unwrap();
        let offered = host.node.receive(peer(), "capabilities", json!({})).await.expect("what it offers");
        let operations: Vec<&str> = offered.list("operations").iter().filter_map(|operation| operation.text("id")).collect();
        assert!(["system.run", "computer.act", "fs.read"].iter().all(|wanted| operations.contains(wanted)), "{operations:?}");
        host.stop().await.unwrap();
    });
}
