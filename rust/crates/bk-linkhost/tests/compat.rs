//! `link.json` written by the JavaScript host opens here and the other way round, with and without wrapped keys: each side saves the
//! other's file again to the same text. The key store is a fake that wraps a text in a way only it can open.

mod common;

use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use bk_base::{Json, Value};
use bk_credentials::keystore::KeyStore;
use bk_linkhost::{LinkStore, store::NewDevice};
use common::{FakeKeys, World};

fn golden(name: &str) -> String {
    std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(name)).expect("the golden file")
}

fn keys(wrapped: bool) -> Option<Arc<dyn KeyStore>> {
    wrapped.then(|| Arc::new(FakeKeys) as Arc<dyn KeyStore>)
}

/// Node, if this computer has it: the tests of the other direction are skipped without it.
fn node() -> Option<String> {
    let found = std::env::var("NODE").ok().into_iter().chain(["/opt/homebrew/opt/node@24/bin/node".to_owned(), "node".to_owned()]);
    found.into_iter().find(|node| Command::new(node).arg("--version").output().is_ok_and(|out| out.status.success()))
}

/// The first line where two texts differ, to show in a failure; empty when they are the same.
fn difference(left: &str, right: &str) -> String {
    if left == right {
        return String::new();
    }
    match left.lines().zip(right.lines()).enumerate().find(|(_, (ours, theirs))| ours != theirs) {
        Some((line, (ours, theirs))) => format!("line {}: {ours:?} here, {theirs:?} there", line + 1),
        None => format!("{} lines here, {} there", left.lines().count(), right.lines().count()),
    }
}

/// What the JavaScript host saves of the file in this folder (it saves the folder's file again, so work on a copy).
fn javascript_saves(node: &str, folder: &Path, wrapped: bool) -> Value {
    let out = Command::new(node)
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/resave-store.mjs"))
        .arg(folder)
        .args(wrapped.then_some("wrapped"))
        .output()
        .expect("node ran");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).expect("JSON")
}

/// What this host saves of the file in this folder.
fn rust_saves(folder: &Path, wrapped: bool) -> String {
    let store = LinkStore::open(folder, keys(wrapped));
    assert!(store.read(|data| data.locked.is_none()), "the store did not open");
    store.change(|_| ()).expect("a save");
    std::fs::read_to_string(folder.join("link.json")).expect("the file")
}

fn copy_of(text: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().expect("a folder");
    std::fs::write(dir.path().join("link.json"), text).expect("the file");
    dir
}

#[test]
fn the_file_the_javascript_host_wrote_opens_here_and_is_saved_as_it_saves_it() {
    for (name, wrapped) in [("link-plain.json", false), ("link-wrapped.json", true)] {
        let original = golden(name);
        let ours = rust_saves(copy_of(&original).path(), wrapped);
        let body: Value = serde_json::from_str(&ours).expect("JSON");
        assert_eq!(body.list("devices").len(), 2, "{name}");
        assert_eq!(
            body.text("privateKey").is_some_and(|key| key.starts_with("fake-keychain:")),
            wrapped,
            "{name}: the private key is wrapped only with a key store"
        );
        // Both hosts add to a fresh team what an older one left out, the same way: the second save is the first.
        assert_eq!(rust_saves(copy_of(&ours).path(), wrapped), ours, "{name}: a second save changes the file");
        let Some(node) = node() else { continue };
        let theirs = copy_of(&original);
        let said = javascript_saves(&node, theirs.path(), wrapped);
        assert!(said.yes("opened"), "{name}");
        assert_eq!(difference(&ours, said.text("saved").unwrap_or_default()), "", "{name} is not saved as the JavaScript host saves it");
    }
}

#[test]
fn the_file_this_host_wrote_opens_in_the_javascript_host_and_is_saved_as_this_saves_it() {
    let Some(node) = node() else { return };
    for wrapped in [false, true] {
        let world = World::new(wrapped);
        let member = "m_sam0000001";
        world.add_member(member, "Sam", "g_everyone");
        world.add_device("Phone", 9, None, "Colt");
        world.add_device_on("Sam's phone", "android", 8, Some(member), "");
        world.link.set_name(&Value::from("Studio")).expect("a name");
        world.link.store.relay_key();
        let written = std::fs::read_to_string(world.link_dir().join("link.json")).expect("the file");
        let folder = copy_of(&written);
        let said = javascript_saves(&node, folder.path(), wrapped);
        assert!(said.yes("opened"), "the JavaScript host could not open it (wrapped: {wrapped}): {said}");
        assert_eq!((said.whole("devices"), said.whole("members")), (Some(2), Some(1)));
        let ours = rust_saves(copy_of(&written).path(), wrapped);
        assert_eq!(difference(&ours, said.text("saved").unwrap_or_default()), "", "wrapped: {wrapped}");
    }
}

#[test]
fn a_wrapped_file_does_not_open_without_its_keychain_and_is_left_alone() {
    let dir = tempfile::tempdir().expect("a folder");
    let original = golden("link-wrapped.json");
    std::fs::write(dir.path().join("link.json"), &original).expect("the file");
    let store = LinkStore::open(dir.path(), None);
    assert!(store.read(|data| data.locked.is_some()));
    assert!(store.change(|data| data.name = "Other".into()).is_ok());
    assert_eq!(std::fs::read_to_string(dir.path().join("link.json")).expect("the file"), original, "a store that is locked never overwrites the file");
}

#[test]
fn a_device_added_to_the_plain_file_keeps_its_keys_out_of_the_wrapped_one() {
    let dir = tempfile::tempdir().expect("a folder");
    let store = LinkStore::open(dir.path(), keys(true));
    store
        .add_device(NewDevice { name: "Phone".into(), platform: "ios".into(), public_key: bk_link::crypto::b64u(&[3; 32]), ..NewDevice::default() })
        .expect("a device");
    let text = std::fs::read_to_string(dir.path().join("link.json")).expect("the file");
    let body: Value = serde_json::from_str(&text).expect("JSON");
    assert!(body.text("privateKey").is_some_and(|key| key.starts_with("fake-keychain:")), "the private key is wrapped");
}
