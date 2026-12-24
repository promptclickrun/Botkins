//! A skill's folder is named by the same text wherever it comes from. On Windows a path can be written with either
//! separator, and a skill that is there was once taken for another folder that happened to be in the way.

use std::{collections::HashSet, fs, sync::Arc};

use bk_base::{Json, json};
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_skills::Options;
use tokio_util::sync::CancellationToken;

#[test]
fn a_skill_that_is_there_is_named_as_a_conflict_and_can_be_replaced() {
    let dir = tempfile::tempdir().expect("a folder");
    let data = dir.path().join("data");
    fs::create_dir_all(&data).expect("data");
    let ws =
        Workspace::open(Opening { dir: data, version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
            .expect("a workspace");
    let mut registry = Registry::default();
    let keeper = bk_skills::install(&ws, &mut registry, Options::default());
    ws.set_registry(registry);

    let chosen = dir.path().join("chosen/lone-skill");
    fs::create_dir_all(&chosen).expect("the folder to bring in");
    fs::write(chosen.join("SKILL.md"), "---\nname: lone-skill\ndescription: once\n---\n\nbody\n").expect("its skill");
    let folders = std::slice::from_ref(&chosen);
    let bring = |replace: &[String]| keeper.import_skill_folders(folders, replace, true, &HashSet::new(), None);

    assert_eq!(bring(&[]).expect("the first time"), json!({"added": ["lone-skill"], "conflicts": []}));
    assert_eq!(bring(&[]).expect("the second time"), json!({"added": [], "conflicts": ["lone-skill"]}));
    fs::write(chosen.join("SKILL.md"), "---\nname: lone-skill\ndescription: again\n---\n\nbody\n").expect("a new skill");
    assert_eq!(bring(&["lone-skill".to_owned()]).expect("replacing it"), json!({"added": ["lone-skill"], "conflicts": []}));
    let held = keeper.skills().into_iter().find(|skill| skill.text("name") == Some("lone-skill")).expect("the skill");
    assert_eq!(held.text("description"), Some("again"));
    let there = held.text("path").expect("its folder");
    assert!(!cfg!(windows) || !there.contains('/'), "one separator: {there}");
}
