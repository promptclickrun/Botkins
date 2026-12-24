//! The folder browser for a window that can't show the system's folder chooser (desktop/test/folders.test.mjs).
//!
//! The paths and links of the cases are those of macOS and Linux.

#![cfg(unix)]

use std::{
    fs,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
};

use bk_base::{Json, Value, json};
use bk_projects::browse::{FOLDERS, Folders};

struct Rig {
    base: PathBuf,
    home: PathBuf,
    volumes: PathBuf,
    outside: PathBuf,
    folders: Folders,
}

/// A made-up home folder, a made-up place for plugged-in disks, and a browser over them.
fn rig(platform: &'static str) -> (Rig, tempfile::TempDir) {
    let dir = tempfile::Builder::new().prefix("folders-").tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let (home, volumes, outside) = (base.join("home"), base.join("volumes"), base.join("elsewhere"));
    for sub in [
        "home/Documents/Reports/2026",
        "home/Documents/.drafts",
        "home/Projects/garden",
        "home/Library/Application Support",
        "home/.ssh",
        "home/apps/Tool.app/Contents",
        "volumes/Backup/Photos",
        "volumes/.hidden-disk",
        "elsewhere/secrets",
    ] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    fs::write(home.join("notes.txt"), "a file").unwrap();
    fs::write(home.join("Documents/plan.md"), "a file").unwrap();
    symlink(home.join("Projects/garden"), home.join("garden-link")).unwrap();
    symlink(&outside, home.join("way-out")).unwrap();
    symlink(home.join("notes.txt"), home.join("notes-link")).unwrap();
    symlink("/", volumes.join("System Disk")).unwrap();
    let folders = Folders::new(home.clone(), platform, Some(vec![volumes.clone()]));
    (Rig { base, home, volumes, outside, folders }, dir)
}

fn names(listing: &Value) -> Vec<String> {
    listing.list("folders").iter().map(|folder| folder.text("name").unwrap().to_owned()).collect()
}

fn path(of: &Path) -> Value {
    json!(of.to_string_lossy())
}

#[tokio::test]
async fn the_home_folder_lists_its_folders_and_only_those_a_person_would_pick_from() {
    let (Rig { folders, home, volumes, .. }, _dir) = rig("darwin");
    assert_eq!(FOLDERS, "folders-v1");
    let top = folders.list(None).await.unwrap();
    assert_eq!(top.text("path"), home.to_str());
    assert!(top.at("parent").is_null(), "nothing is above the home folder");
    assert_eq!(names(&top), ["apps", "Documents", "garden-link", "Projects"], "no file, no hidden folder, no Library, no link that leads out or to a file");
    let link = top.list("folders").iter().find(|folder| folder.text("name") == Some("garden-link")).unwrap();
    assert_eq!(link.text("path"), home.join("Projects/garden").to_str(), "a link is listed as the folder it leads to");
    assert_eq!(top.at("roots"), &json!([{ "name": "Home", "path": home }, { "name": "Backup", "path": volumes.join("Backup") }]));
    for same in [Value::Null, json!(""), path(&home)] {
        assert_eq!(names(&folders.list(Some(&same)).await.unwrap()), names(&top));
    }
}

#[tokio::test]
async fn going_down_and_up_and_a_plugged_in_disk_as_a_place_of_its_own() {
    let (Rig { folders, home, volumes, .. }, _dir) = rig("darwin");
    let documents = folders.list(Some(&path(&home.join("Documents")))).await.unwrap();
    assert_eq!((documents.text("parent"), names(&documents)), (home.to_str(), vec!["Reports".to_owned()]));
    let reports = folders.list(Some(&path(&home.join("Documents/Reports")))).await.unwrap();
    assert_eq!((reports.text("parent"), names(&reports)), (home.join("Documents").to_str(), vec!["2026".to_owned()]));
    assert!(names(&folders.list(Some(&path(&home.join("Documents/Reports/2026")))).await.unwrap()).is_empty());
    let disk = folders.list(Some(&path(&volumes.join("Backup")))).await.unwrap();
    assert!(disk.at("parent").is_null(), "a disk's own top has nothing above it");
    assert_eq!(names(&disk), ["Photos"]);
    assert_eq!(folders.roots().await.iter().map(|root| root.name.clone()).collect::<Vec<_>>(), ["Home", "Backup"]);
    assert_eq!(names(&folders.list(Some(&path(&home.join("apps")))).await.unwrap()), ["Tool.app"]);
}

#[tokio::test]
async fn a_path_that_the_browser_could_not_have_shown_is_refused_in_words() {
    let (Rig { folders, home, outside, base, volumes, .. }, _dir) = rig("darwin");
    let only = "Only folders in your home folder or on a plugged-in disk";
    let cases: Vec<(Value, &str)> = vec![
        (path(&outside), only),
        (path(&outside.join("secrets")), only),
        (path(&base), only),
        (json!("/"), only),
        (path(&volumes), only),
        (path(&home.join("way-out")), only),
        (path(&home.join("way-out/secrets")), only),
        (path(&home.join("Documents/../../elsewhere")), only),
        (path(&home.join(".ssh")), "Hidden folders can't be chosen"),
        (path(&home.join("Documents/.drafts")), "Hidden folders can't be chosen"),
        (path(&home.join("Library")), "Hidden folders can't be chosen"),
        (path(&home.join("Library/Application Support")), "Hidden folders can't be chosen"),
        (path(&home.join("notes.txt")), "doesn't exist on the computer"),
        (path(&home.join("nowhere")), "doesn't exist on the computer"),
    ];
    for (given, why) in &cases {
        let error = folders.list(Some(given)).await.unwrap_err().to_string();
        assert!(error.contains(why), "{given}: {error}");
        let error = folders.allowed(given).await.unwrap_err().to_string();
        assert!(error.contains(why), "{given}: {error}");
    }
    for bad in [json!("Documents"), json!("~/Documents"), json!(""), json!("\0"), json!(5), Value::Null, json!({})] {
        let error = folders.allowed(&bad).await.unwrap_err().to_string();
        assert!(error.contains("Choose a folder") || error.contains("doesn't exist"), "{bad}: {error}");
    }
    let (found, root) = folders.allowed(&path(&home.join("garden-link"))).await.unwrap();
    assert_eq!((found, root.name.as_str(), root.path), (home.join("Projects/garden"), "Home", home.clone()));
    assert_eq!(folders.allowed(&path(&volumes.join("Backup/Photos"))).await.unwrap().1.name, "Backup");
}

#[tokio::test]
async fn another_system_has_a_library_folder_and_linux_disks_one_folder_down() {
    let (Rig { folders, home, base, .. }, _dir) = rig("linux");
    assert!(names(&folders.list(None).await.unwrap()).contains(&"Library".to_owned()));
    fs::create_dir_all(base.join("media/someone/USB stick/Music")).unwrap();
    let linux = Folders::new(home.clone(), "linux", Some(vec![base.join("media")]));
    assert_eq!(linux.roots().await.iter().map(|root| root.name.clone()).collect::<Vec<_>>(), ["Home", "USB stick"]);
    assert_eq!(names(&linux.list(Some(&path(&base.join("media/someone/USB stick")))).await.unwrap()), ["Music"]);
    let windows = Folders::new(home, "win32", Some(vec![])).list(None).await.unwrap();
    let mut keys: Vec<_> = windows.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["folders", "parent", "path"]);
}
