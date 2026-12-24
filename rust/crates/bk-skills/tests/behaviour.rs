//! What the keeper does that the golden scenarios cannot show: how it is put in a host, the shape `state.skills` is put in, the call it answers,
//! what it does without the folder of bundled skills, and the parts of it that other crates reach it by.

#![cfg(unix)]

use std::{fs, path::Path, sync::Arc};

use bk_base::{Json, Value, json};
use bk_core::{Args, Call, Caller, Feature, Headless, Opening, Registry, Workspace};
use bk_plugins::feature::services::Integrations;
use bk_skills::{COMMAND_SKILL, Options, SkillKeeper, default_bundled_places};
use bk_state::Bot;
use tokio_util::sync::CancellationToken;

struct Opened {
    ws: Arc<Workspace>,
    keeper: Arc<SkillKeeper>,
    methods: Vec<&'static str>,
    dir: tempfile::TempDir,
}

fn open(bundled: Vec<std::path::PathBuf>, with_servers: bool) -> Opened {
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path().canonicalize().expect("its path").join("data");
    fs::create_dir_all(&data).expect("data");
    let ws =
        Workspace::open(Opening { dir: data, version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
            .expect("a workspace");
    {
        let mut state = ws.write();
        for id in ["pip", "scout"] {
            state.bots_mut().push(Bot { id: id.into(), name: id.into(), ..Bot::default() });
        }
    }
    let mut registry = Registry::default();
    let mcp = with_servers.then(|| bk_mcp::feature::install(&ws, &mut registry).integrations.clone());
    let keeper = bk_skills::install(&ws, &mut registry, Options { bundled, mcp, ..Options::default() });
    let methods = registry.methods();
    ws.set_registry(registry);
    keeper.migrate(&mut ws.write());
    Opened { ws, keeper, methods, dir }
}

async fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> bk_base::Result<Value> {
    ws.call(Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
}

fn bundled() -> Vec<std::path::PathBuf> {
    vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/skills")]
}

#[test]
fn the_keeper_is_where_the_other_crates_look_for_it() {
    let opened = open(bundled(), false);
    assert!(opened.ws.get::<dyn Integrations>().is_some(), "the plugins' feature asks for Integrations");
    assert!(opened.ws.get::<dyn bk_learning::links::Skills>().is_some(), "learning asks for Skills");
    assert!(opened.ws.get::<SkillKeeper>().is_some(), "the host asks for the keeper itself");
    assert!(opened.methods.contains(&"setBotIntegrations"));
    assert_eq!(opened.keeper.skills_folder(), opened.ws.dir().join("skills"));
}

#[test]
fn the_state_of_skills_is_put_in_the_shape_the_constructor_gives_it() {
    let opened = open(bundled(), false);
    let good = "a".repeat(64);
    {
        let mut state = opened.ws.write();
        *state.key_mut("skills") = json!({
            "standalone": ["one"], "catalog": {"x": "one"}, "listings": [1], "folders": "no", "plugins": [{"id": "p", "path": "/p"}], "disabled": ["d"], "other": 1,
            "scripts": {"ok": good, "Bad Name": good, "short": "abc", "num": 5}
        });
        opened.keeper.migrate(&mut state);
    }
    let state = opened.ws.read();
    assert_eq!(
        bk_base::js::stringify(state.key("skills")),
        bk_base::js::stringify(&json!({
            "standalone": ["one"], "catalog": {"x": "one"}, "folders": [], "plugins": [{"id": "p", "path": "/p"}], "disabled": ["d"], "scripts": {"ok": good}
        }))
    );
}

#[tokio::test]
async fn set_bot_integrations_is_answered_through_the_registry() {
    let opened = open(bundled(), true);
    let answer =
        call(&opened.ws, "setBotIntegrations", vec![json!("pip"), json!({"skillsOff": ["a", "a", "b"], "mcpOff": ["gone"]})]).await.expect("an answer");
    assert_eq!(answer, Value::Null);
    let row = serde_json::to_value(opened.ws.read().bot("pip")).expect("a bot");
    assert_eq!(row.at("skillsOff"), &json!(["a", "b"]));
    assert_eq!(row.at("mcpOff"), &json!([]), "a server that is not there is dropped");
    let refused = call(&opened.ws, "setBotIntegrations", vec![json!("ghost"), json!({})]).await.expect_err("an unknown bot");
    assert_eq!(refused.message(), "Unknown bot");
    let refused = call(&opened.ws, "setBotIntegrations", vec![json!("pip"), json!({"skillsOff": [5]})]).await.expect_err("a list of what is not text");
    assert_eq!(refused.message(), "Check the list of tools or skills for this bot.");
    // Without the tool servers there is nothing to switch off a server in, and the patch is refused rather than half made.
    let alone = open(bundled(), false);
    assert!(call(&alone.ws, "setBotIntegrations", vec![json!("pip"), json!({"mcpOff": ["x"]})]).await.is_err());
    assert_eq!(call(&alone.ws, "setBotIntegrations", vec![json!("pip"), Value::Null]).await.expect("an empty patch"), Value::Null);
}

#[test]
fn without_the_bundled_folder_there_are_no_built_in_skills() {
    let opened = open(vec![opened_nowhere()], false);
    assert!(opened.keeper.bundled_folder().is_none());
    assert!(opened.keeper.skills().is_empty());
    let bot = opened.ws.read().bot("pip").cloned().expect("a bot");
    // (A turn is answered from what was seen of the disk; the keeper has not looked yet.)
    opened.keeper.rescan();
    let answer = Integrations::skills_for(&*opened.keeper, &opened.ws.read(), &bot, false);
    assert_eq!(answer.list("directories"), &[] as &[Value]);
}

fn opened_nowhere() -> std::path::PathBuf {
    std::path::PathBuf::from("/nonexistent/botkins/skills")
}

#[test]
fn the_first_bundled_place_that_is_there_is_used() {
    let opened = open(vec![opened_nowhere(), Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../desktop/desktop/skills"), opened_nowhere()], false);
    let folder = opened.keeper.bundled_folder().expect("the bundled skills");
    assert!(folder.ends_with("desktop/desktop/skills"), "{folder}");
    assert!(opened.keeper.skills().iter().any(|skill| skill.text("name") == Some(COMMAND_SKILL) && skill.text("origin") == Some("built-in")));
}

#[test]
fn the_skills_that_ship_with_the_app_are_found() {
    // Where an installed app keeps them is `bk_core::assets`' to know. A build in a checkout has the checkout's.
    let places = default_bundled_places();
    assert!(places.iter().any(|place| place.join("how-to-botkins/SKILL.md").is_file()), "{places:?}");
}

#[test]
fn a_marketplace_folder_is_copied_without_its_links_and_removed_with_the_bot() {
    let opened = open(bundled(), false);
    let (pip, scout) = {
        let state = opened.ws.read();
        (state.bot("pip").cloned().expect("pip"), state.bot("scout").cloned().expect("scout"))
    };
    assert!(!opened.keeper.has_catalog_skills(&pip));
    opened
        .keeper
        .install_bot_catalog_skill(
            "pip",
            &[("SKILL.md".to_owned(), b"---\nname: market\ndescription: d\n---\n\nbody\n".to_vec()), ("bin/run.sh".to_owned(), b"#!/bin/sh\n".to_vec())],
            &["bin/run.sh".to_owned()].into_iter().collect(),
            &json!({"catalog": "acme", "name": "market", "version": "1", "commit": "c", "files": ["SKILL.md", "bin/run.sh"]}),
        )
        .expect("an install");
    assert!(opened.keeper.has_catalog_skills(&pip));
    let from = opened.keeper.bot_catalog_directory("pip").expect("a folder");
    std::os::unix::fs::symlink(opened.dir.path(), from.join("market/link")).expect("a link");
    opened.keeper.copy_catalog_skills(&pip, &scout).expect("a copy");
    let to = opened.keeper.bot_catalog_directory("scout").expect("a folder");
    assert!(to.join("market/SKILL.md").is_file());
    assert!(to.join("market/bin/run.sh").is_file());
    assert!(!to.join("market/link").exists() && fs::symlink_metadata(to.join("market/link")).is_err(), "a link is never copied");
    opened.keeper.remove_bot_catalog_skills(&pip).expect("a removal");
    assert!(!opened.keeper.has_catalog_skills(&pip));
    // The marketplace's rollback of a failed install names a skill that the bot has (its folder going first changes nothing about that).
    opened.keeper.remove_bot_catalog_skill("pip", "market").expect("a rollback");
    assert_eq!(opened.keeper.remove_bot_catalog_skill("pip", "market").expect_err("gone").message(), "This bot has no marketplace skill named market.");
}

#[test]
fn what_learning_asks_about_a_bots_skills_is_answered() {
    use bk_learning::links::Skills;
    let opened = open(bundled(), false);
    let skills = opened.ws.get::<dyn Skills>().expect("the skills of learning");
    assert_eq!(skills.refusal(&opened.ws.read(), "pip", "Bad Name").as_deref(), Some("Name the skill with lowercase letters, numbers and dashes (up to 64)."));
    assert_eq!(skills.refusal(&opened.ws.read(), "pip", COMMAND_SKILL).as_deref(), Some("use-botkins is a command on this computer, not a skill to change."));
    assert_eq!(skills.refusal(&opened.ws.read(), "pip", "fine"), None);
    let saved = skills
        .save(&opened.ws, "pip", json!({"name": "fine", "description": "d", "instructions": "i", "at": "2026-12-01T00:00:00.000Z", "updatedAt": 1}))
        .expect("a save");
    assert_eq!(saved, None);
    let folder = skills.directory(&opened.ws, "pip").expect("a folder");
    assert!(folder.join("fine/SKILL.md").is_file());
    assert!(skills.effective(&opened.ws.read(), "pip").iter().any(|skill| skill.text("name") == Some("fine") && skill.text("source") == Some("learned")));
    assert!(skills.remove(&opened.ws, "pip", "fine").expect("a removal").is_some());
    assert!(!folder.join("fine").exists());
}

#[test]
fn a_bot_that_is_made_gets_the_switches_of_the_defaults_in_the_bot_it_was_given() {
    let opened = open(bundled(), false);
    opened.keeper.save_skill(&json!({"name": "mine", "description": "d", "instructions": "i", "bots": ["pip"]})).expect("a save");
    let mut made = vec![Bot { id: "new".into(), name: "New".into(), ..Bot::default() }];
    opened.keeper.initialize_bots(&mut made).expect("initialize");
    assert_eq!(made[0].extra.get("skillsOff"), Some(&json!(["mine"])));
}
