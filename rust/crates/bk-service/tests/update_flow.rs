//! An update from the beginning to the end, in a folder of its own: a made-up release signed with a
//! made-up key, served by a listener on this computer. Nothing is installed anywhere else, and no
//! service manager is asked for anything.
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use std::{path::Path, sync::Arc, time::Duration};

use bk_care::preview::{Files, Newest};
use bk_service::{
    archive, fsx,
    install::{self, Applied, Apply, DIED, NOT_PUT_BACK, Shape, Step, Switch, is_put_back},
    release::{Gpgv, Http},
    tools::System,
};
use common::{flow::*, inode, kept_links, takes_names};

struct Rig {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    key: Key,
    server: Server,
    old: Installed,
}

fn rig() -> Option<Rig> {
    if !have_gpg() {
        eprintln!("gpg is not here: this test is skipped");
        return None;
    }
    let dir = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(dir.path()).expect("a path");
    let key = Key::new("releases");
    let old = install_old(&root, "1.0.0", &key);
    Some(Rig { _dir: dir, root, key, server: Server::start(), old })
}

async fn apply(
    rig: &Rig,
    version: &str,
    manager: Option<&Recorder>,
    after: Option<&(dyn Fn(Step) -> bool + Send + Sync)>,
    fingerprint: &str,
) -> bk_base::Result<Applied> {
    let reports = std::sync::Mutex::new(Vec::new());
    let host = plain_host();
    let latest = Newer(version.to_owned(), assets(version));
    let fetch = Http::new("test");
    let verifier = Gpgv { fingerprint: fingerprint.to_owned(), runner: Box::new(System) };
    let scratch = rig.root.join("scratch");
    std::fs::create_dir_all(&scratch).expect("a folder");
    let say = |_: &str| {};
    let report = |record: &bk_base::Value| reports.lock().expect("lock").push(record.clone());
    let result = install::apply_update(&Apply {
        entry: &rig.old.entry,
        manager: manager.map(|manager| manager as &dyn install::Managed),
        say: &say,
        report: &report,
        image: None,
        platform: "linux",
        arch: "x64",
        latest: &latest,
        fetch: &fetch,
        verifier: &verifier,
        base: &rig.server.base,
        health: Duration::from_millis(60),
        poll: Duration::from_millis(10),
        check_owner: false,
        host: &host,
        refresh: &NoRefresh,
        shape: &Shape::default(),
        scratch: &scratch,
        key_file: "release.asc",
        preview: None,
        back: false,
        stay: &|_| panic!("nothing here goes back"),
        after,
    })
    .await;
    // Whatever was said, the record of how it ended is one that can be read back.
    for record in reports.lock().expect("lock").iter() {
        assert!(install::clean_last_update(record).is_some(), "a record that can be read: {record}");
    }
    // After a crash nothing cleans up: that is what the crash tests look at.
    if after.is_none() {
        assert!(std::fs::read_dir(&scratch).expect("scratch").next().is_none(), "the download folder is gone");
        assert!(
            !std::fs::read_dir(&rig.old.install_root).expect("root").any(|entry| entry.expect("entry").file_name().to_string_lossy().starts_with(".update-")),
            "no half-unpacked folder is left"
        );
    }
    result
}

#[tokio::test]
async fn a_release_signed_by_the_release_key_is_installed() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    let replaced = inode(&rig.old.install_root.join("current"));
    let done = apply(&rig, "1.1.0", Some(&manager), None, &rig.key.fingerprint).await.expect("installed");
    assert_eq!(done, Applied::Installed { current: "1.1.0".into(), previous: "1.0.0".into(), note: None });
    // The replaced link outlives the update's own folder: its second name is in the version it led to.
    assert_eq!(kept_links(&rig.old.install_root.join(folder("1.0.0"))), [replaced]);
    assert_eq!(current_version(&rig.old.install_root), folder("1.1.0"));
    // The version before it stays, so it can be put back.
    assert!(rig.old.install_root.join(folder("1.0.0")).join("bin/botkins").is_file());
    assert_eq!(manager.calls.lock().expect("lock").as_slice(), ["restart"]);
}

#[tokio::test]
async fn a_release_that_is_not_newer_is_left_alone() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.0.0", tarball(&release_files("1.0.0")));
    let done = apply(&rig, "1.0.0", None, None, &rig.key.fingerprint).await.expect("current");
    assert_eq!(done, Applied::Current { current: "1.0.0".into() });
}

#[tokio::test]
async fn an_update_runs_only_what_the_release_key_signed() {
    let Some(rig) = rig() else { return };
    let other = Key::new("someone-else");
    let good = tarball(&release_files("1.1.0"));
    let old_folder = folder("1.0.0");
    let unchanged = |why: &str, result: bk_base::Result<Applied>| {
        let error = result.expect_err(why);
        assert_eq!(current_version(&rig.old.install_root), old_folder, "{why}: {error}");
        assert!(!rig.old.install_root.join(folder("1.1.0")).exists(), "{why}: nothing was put in place");
        error.message().to_owned()
    };
    // No signature at all: the file with it holds nothing that is one.
    publish(&rig.server, &rig.key, "1.1.0", good.clone());
    rig.server.put("1.1.0", "SHA256SUMS.asc", Serve::Whole(b"not a signature".to_vec()));
    unchanged("unsigned", apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await);
    // Signed, but by another key: the key that came with the installed copy doesn't know it.
    publish(&rig.server, &other, "1.1.0", good.clone());
    unchanged("wrong key", apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await);
    // Signed by the key that came with the copy, which isn't the key this updater trusts.
    publish(&rig.server, &rig.key, "1.1.0", good.clone());
    let said = unchanged("wrong fingerprint", apply(&rig, "1.1.0", None, None, &other.fingerprint).await);
    assert_eq!(said, "Unknown Botkins release signing key.");
    // The sums are signed, and the archive isn't the one they name.
    publish(&rig.server, &rig.key, "1.1.0", good.clone());
    let mut tampered = good.clone();
    let at = tampered.len() / 2;
    tampered[at] ^= 0xff;
    rig.server.put("1.1.0", &format!("{}.tar.gz", folder("1.1.0")), Serve::Whole(tampered));
    let said = unchanged("tampered", apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await);
    assert_eq!(said, "The archive does not match its signed checksum.");
    // The sums were changed after they were signed.
    publish(&rig.server, &rig.key, "1.1.0", good.clone());
    rig.server.put("1.1.0", "SHA256SUMS", Serve::Whole(format!("{}  {}.tar.gz\n", "0".repeat(64), folder("1.1.0")).into_bytes()));
    unchanged("sums changed", apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await);
    // And the good one still goes in afterwards: nothing above left a mark.
    publish(&rig.server, &rig.key, "1.1.0", good);
    apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect("installed");
    assert_eq!(current_version(&rig.old.install_root), folder("1.1.0"));
}

#[tokio::test]
async fn a_download_that_is_cut_off_or_missing_changes_nothing() {
    let Some(rig) = rig() else { return };
    let good = tarball(&release_files("1.1.0"));
    publish(&rig.server, &rig.key, "1.1.0", good.clone());
    let name = format!("{}.tar.gz", folder("1.1.0"));
    rig.server.put("1.1.0", &name, Serve::Cut(good));
    let error = apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect_err("cut off");
    assert!(error.message().starts_with(&format!("The release file {name} couldn't be downloaded")), "{error}");
    rig.server.put("1.1.0", &name, Serve::Missing);
    let error = apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect_err("missing");
    assert_eq!(error.message(), format!("The release file {name} couldn't be downloaded (HTTP 404)."));
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
}

#[tokio::test]
async fn a_release_without_a_signed_build_for_this_system_is_not_tried() {
    let Some(rig) = rig() else { return };
    let latest = Newer("1.1.0".into(), vec!["SHA256SUMS".into()]);
    let host = plain_host();
    let fetch = Http::new("test");
    let verifier = Gpgv { fingerprint: rig.key.fingerprint.clone(), runner: Box::new(System) };
    let error = install::apply_update(&Apply {
        entry: &rig.old.entry,
        manager: None,
        say: &|_| {},
        report: &|_| {},
        image: None,
        platform: "linux",
        arch: "x64",
        latest: &latest,
        fetch: &fetch,
        verifier: &verifier,
        base: &rig.server.base,
        health: Duration::ZERO,
        poll: Duration::from_millis(1),
        check_owner: false,
        host: &host,
        refresh: &NoRefresh,
        shape: &Shape::default(),
        scratch: &rig.root,
        key_file: "release.asc",
        preview: None,
        back: false,
        stay: &|_| panic!("nothing here goes back"),
        after: None,
    })
    .await
    .expect_err("no build");
    assert_eq!(error.code(), Some(install::NO_BUILD));
}

/// A signed archive is still not trusted with where it writes.
#[tokio::test]
async fn an_archive_never_writes_outside_its_folder() {
    let top = folder("1.1.0");
    let dir = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(dir.path()).expect("a path");
    let plain = |name: &str| (name.to_owned(), tar::EntryType::Regular, None::<&str>, b"x".as_slice());
    let ok = |name: &str| (format!("{top}/{name}"), tar::EntryType::Regular, None::<&str>, b"x".as_slice());
    /// One entry of a tar: its name, kind, link target and bytes.
    type Entry<'a> = (String, tar::EntryType, Option<&'a str>, &'a [u8]);
    let tricks: Vec<(&str, Vec<Entry>)> = vec![
        ("parent", vec![ok("bin/botkins"), ("../evil".into(), tar::EntryType::Regular, None, b"x")]),
        ("inside parent", vec![(format!("{top}/../evil"), tar::EntryType::Regular, None, b"x")]),
        ("deep parent", vec![(format!("{top}/a/../../../evil"), tar::EntryType::Regular, None, b"x")]),
        ("absolute", vec![("/tmp/evil".into(), tar::EntryType::Regular, None, b"x")]),
        ("another folder", vec![("other/evil".into(), tar::EntryType::Regular, None, b"x")]),
        ("like the folder", vec![(format!("{top}-x/evil"), tar::EntryType::Regular, None, b"x")]),
        ("the folder as a file", vec![(top.clone(), tar::EntryType::Regular, None, b"x")]),
        ("link out", vec![(format!("{top}/l"), tar::EntryType::Symlink, Some("../.."), b"")]),
        ("link out deep", vec![(format!("{top}/a/l"), tar::EntryType::Symlink, Some("../../.."), b"")]),
        ("link absolute", vec![(format!("{top}/l"), tar::EntryType::Symlink, Some("/etc"), b"")]),
        (
            "link then write",
            vec![(format!("{top}/l"), tar::EntryType::Symlink, Some("../outside"), b""), (format!("{top}/l/evil"), tar::EntryType::Regular, None, b"x")],
        ),
        ("hard link out", vec![(format!("{top}/h"), tar::EntryType::Link, Some("../../etc/passwd"), b"")]),
        ("hard link absolute", vec![(format!("{top}/h"), tar::EntryType::Link, Some("/etc/passwd"), b"")]),
        ("device", vec![(format!("{top}/dev"), tar::EntryType::Char, None, b"")]),
        ("block device", vec![(format!("{top}/dev"), tar::EntryType::Block, None, b"")]),
        ("fifo", vec![(format!("{top}/pipe"), tar::EntryType::Fifo, None, b"")]),
    ];
    let _ = plain;
    for (name, entries) in tricks {
        let refs: Vec<(&str, tar::EntryType, Option<&str>, &[u8])> =
            entries.iter().map(|(name, kind, link, bytes)| (name.as_str(), *kind, *link, *bytes)).collect();
        let file = root.join(format!("{}.tar.gz", name.replace(' ', "-")));
        std::fs::write(&file, raw_tarball(&refs)).expect("an archive");
        let into = root.join(format!("into-{}", name.replace(' ', "-")));
        std::fs::create_dir_all(&into).expect("a folder");
        assert!(archive::check(&file, &top).is_err(), "{name}: the check refuses it");
        // Even without the check, unpacking writes nothing outside the folder it is given.
        let _ = archive::extract(&file, &into, &top);
        for outside in ["evil", "outside", "../evil"] {
            assert!(!into.join(outside).exists() && !into.parent().expect("a parent").join("evil").exists(), "{name}: nothing was written to {outside}");
        }
        assert!(!Path::new("/tmp/evil").exists(), "{name}: nothing in /tmp");
        // Whatever was made, it is inside the folder the release has.
        for entry in std::fs::read_dir(&into).expect("a folder") {
            assert_eq!(entry.expect("entry").file_name().to_string_lossy(), top, "{name}: only the release's folder is there");
        }
    }
    // What a release may hold is accepted: files, folders, a link inside, a hard link inside.
    let fine = raw_tarball(&[
        (&format!("{top}/"), tar::EntryType::Directory, None, b""),
        (&format!("{top}/bin/botkins"), tar::EntryType::Regular, None, b"x"),
        (&format!("{top}/a/b/"), tar::EntryType::Directory, None, b""),
        (&format!("{top}/a/b/up"), tar::EntryType::Symlink, Some("../../bin/botkins"), b""),
        (&format!("{top}/a/b/top"), tar::EntryType::Symlink, Some("../.."), b""),
        (&format!("{top}/hard"), tar::EntryType::Link, Some(&format!("{top}/bin/botkins")), b""),
    ]);
    let file = root.join("fine.tar.gz");
    std::fs::write(&file, fine).expect("an archive");
    archive::check(&file, &top).expect("accepted");
    let into = root.join("fine");
    std::fs::create_dir_all(&into).expect("a folder");
    archive::extract(&file, &into, &top).expect("unpacked");
    assert!(into.join(&top).join("hard").is_file());
}

#[tokio::test]
async fn a_signed_archive_with_path_tricks_is_refused_before_anything_changes() {
    let Some(rig) = rig() else { return };
    let top = folder("1.1.0");
    let name = format!("{top}.tar.gz");
    let evil = raw_tarball(&[
        (&format!("{top}/bin/botkins"), tar::EntryType::Regular, None, b"x"),
        (&format!("{top}/package.json"), tar::EntryType::Regular, None, b"{}"),
        ("../escaped", tar::EntryType::Regular, None, b"x"),
    ]);
    publish(&rig.server, &rig.key, "1.1.0", evil);
    let error = apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect_err("refused");
    assert_eq!(error.message(), archive::OUTSIDE, "{name}");
    assert!(!rig.root.join("escaped").exists() && !rig.old.install_root.join("escaped").exists());
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
}

/// A crash at any step leaves a version that starts: `current` is whole, and is the old one or the new one.
#[tokio::test]
async fn a_crash_after_any_step_leaves_a_version_that_starts() {
    for step in [Step::Unpacked, Step::Placed, Step::Switched, Step::Refreshed, Step::Restarted, Step::Watched, Step::Pruned] {
        let Some(rig) = rig() else { return };
        publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
        let manager = Recorder::default();
        let die = move |now: Step| now != step;
        let replaced = inode(&rig.old.install_root.join("current"));
        let error = apply(&rig, "1.1.0", Some(&manager), Some(&die), &rig.key.fingerprint).await;
        // (apply's own checks for leftovers don't hold after a crash: nothing cleans up. Read what's there.)
        let _ = error;
        let version = current_version(&rig.old.install_root);
        let switched = matches!(step, Step::Switched | Step::Refreshed | Step::Restarted | Step::Watched | Step::Pruned);
        assert_eq!(version, folder(if switched { "1.1.0" } else { "1.0.0" }), "after {step:?}");
        // A new start finds the old folder whole, whichever it is.
        assert!(rig.old.install_root.join(folder("1.0.0")).join("bin/botkins").is_file(), "the old version is whole after {step:?}");
        // The link that was replaced is still there, outside the update's own folder.
        if switched {
            assert_eq!(kept_links(&rig.old.install_root.join(folder("1.0.0"))), [replaced], "after {step:?}");
        }
    }
}

#[tokio::test]
async fn a_new_version_that_does_not_stay_up_is_taken_back() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    *manager.dies_after.lock().expect("lock") = Some(2);
    let replaced = inode(&rig.old.install_root.join("current"));
    let error = apply(&rig, "1.1.0", Some(&manager), None, &rig.key.fingerprint).await.expect_err("put back");
    assert!(is_put_back(&error), "{error}");
    // Both links that were replaced stay, in the version that stays.
    let kept = kept_links(&rig.old.install_root.join(folder("1.0.0")));
    assert!(kept.len() == 2 && kept.contains(&replaced), "{kept:?}");
    assert!(error.message().ends_with("Botkins 1.0.0 was put back."), "{error}");
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
    assert!(!rig.old.install_root.join(folder("1.1.0")).exists(), "the new folder is taken away");
    // The service was told to start the new one, and then the old one.
    assert_eq!(manager.calls.lock().expect("lock").as_slice(), ["restart", "restart"]);
}

/// Without a second name for the link in use there is no switch that is safe to make, so none is made.
#[tokio::test]
async fn an_update_that_cannot_keep_the_link_in_use_changes_nothing() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    let prior = rig.old.install_root.join(folder("1.0.0"));
    let replaced = inode(&rig.old.install_root.join("current"));
    takes_names(&prior, false);
    let result = apply(&rig, "1.1.0", Some(&manager), None, &rig.key.fingerprint).await;
    takes_names(&prior, true);
    let error = result.expect_err("refused");
    assert!(error.message().starts_with("The version in use can't be kept while it is switched ("), "{error}");
    assert!(!is_put_back(&error), "{error}");
    assert_eq!(inode(&rig.old.install_root.join("current")), replaced, "current is the link it was");
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
    assert!(!rig.old.install_root.join(folder("1.1.0")).exists(), "the new folder is taken away");
    assert!(manager.calls.lock().expect("lock").is_empty(), "the service was left alone");
}

/// A switch back that fails leaves the new version in use, so it is not taken away.
#[tokio::test]
async fn a_switch_back_that_fails_keeps_the_version_in_use() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    *manager.dies_after.lock().expect("lock") = Some(2);
    let prior = rig.old.install_root.join(folder("1.0.0"));
    // Once the switch is made, the version before takes no new name.
    let lock = |step: Step| {
        if step == Step::Switched {
            takes_names(&prior, false);
        }
        true
    };
    let result = apply(&rig, "1.1.0", Some(&manager), Some(&lock), &rig.key.fingerprint).await;
    takes_names(&prior, true);
    let error = result.expect_err("it doesn't stay up");
    assert_eq!(error.code(), Some(NOT_PUT_BACK), "{error}");
    assert!(error.message().contains("Botkins 1.0.0 could not be put back, so Botkins 1.1.0 is still in use."), "{error}");
    assert_eq!(current_version(&rig.old.install_root), folder("1.1.0"), "the version in use is whole");
    assert_eq!(manager.calls.lock().expect("lock").as_slice(), ["restart"]);
}

/// Switching to a version is one rename: whoever looks at `current` while it is done sees the old
/// version or the new one, never neither.
/// Where a link leads. For the moment in which another link takes its name, macOS may say that a link isn't one (EINVAL,
/// seen on macOS 15): it is asked again, and it has to be a link each time.
fn leads_to(link: &std::path::Path) -> std::path::PathBuf {
    loop {
        match std::fs::read_link(link) {
            Ok(target) => return target,
            Err(error) if cfg!(target_os = "macos") && error.raw_os_error() == Some(22) => {
                assert!(std::fs::symlink_metadata(link).expect("current is always there").file_type().is_symlink(), "current is always a link");
            }
            Err(error) => panic!("current is always a link: {error}"),
        }
    }
}

/// Whether there is a file behind the link. macOS answers here as for [`leads_to`]: it is asked again.
fn is_behind(path: &std::path::Path) -> std::io::Result<bool> {
    loop {
        match std::fs::metadata(path) {
            Err(error) if cfg!(target_os = "macos") && error.raw_os_error() == Some(libc::EINVAL) => {}
            found => return found.map(|info| info.is_file()),
        }
    }
}

/// Whatever is asked of the link itself, a program starts through it at any moment of a switch: a service that is
/// started just then runs one version or the other. On Linux's ext4 a lookup can read a link that is being freed as
/// empty, so each switch here is an update's: `next` is made in a folder of its own, which goes right after the switch.
#[test]
fn a_program_starts_through_current_while_it_is_switched() {
    use std::os::unix::fs::symlink;
    let root = tempfile::tempdir().expect("a folder");
    let current = root.path().join("current");
    for version in ["one", "two"] {
        let program = root.path().join(version).join("bin/botkins");
        std::fs::create_dir_all(program.parent().expect("a parent")).expect("a folder");
        // Written by a process of its own. While this one had it open for writing, a program that another test starts would
        // have it open too for a moment, and Linux starts no file that is ("Text file busy").
        let written = std::process::Command::new("/bin/sh")
            .args(["-c", "printf '%s' \"$1\" > \"$0\" && chmod 755 \"$0\""])
            .arg(&program)
            .arg(format!("#!/bin/sh\necho {version}\n"))
            .status();
        assert!(written.expect("a program").success());
    }
    symlink("one", &current).expect("a link");
    let going = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let switching = std::thread::spawn({
        let (going, root, current) = (going.clone(), root.path().to_path_buf(), current.clone());
        move || {
            let mut switches = 0;
            while going.load(std::sync::atomic::Ordering::SeqCst) {
                let (from, to) = if switches % 2 == 0 { ("one", "two") } else { ("two", "one") };
                let staging = root.join(".update");
                std::fs::create_dir(&staging).expect("a folder");
                symlink(to, staging.join("next")).expect("a link");
                fsx::replace_link(&staging.join("next"), &current, &root.join(from)).expect("one rename");
                fsx::remove_all(&staging).expect("the update's folder goes");
                switches += 1;
            }
            switches
        }
    });
    let mut said = std::collections::BTreeSet::new();
    // macOS 15 can answer "invalid argument" for a path through a link in the very moment another link takes its name. Nothing
    // was started then, and the next try starts: launchd tries again too. (An update restarts its service after the rename.)
    let start = || {
        // Here one switch follows the other without a pause, so the next try can meet the next one: a few are allowed.
        let mut tries = 0;
        loop {
            tries += 1;
            let started = std::process::Command::new(current.join("bin/botkins")).output();
            // The system hears it when it starts the script, or the shell does when it opens it: that is status 126.
            let missed = match &started {
                Err(error) => error.raw_os_error() == Some(libc::EINVAL),
                Ok(out) => out.status.code() == Some(126) && String::from_utf8_lossy(&out.stderr).trim_end().ends_with(": Invalid argument"),
            };
            if !(cfg!(target_os = "macos") && missed && tries < 20) {
                return started;
            }
        }
    };
    for _ in 0..150 {
        let out = start().expect("it starts");
        assert!(out.status.success(), "{out:?}");
        said.insert(String::from_utf8_lossy(&out.stdout).trim().to_owned());
    }
    // A start is a few lookups and takes long, so the moment is rare. The lookup alone meets it often.
    for _ in 0..500_000 {
        assert!(is_behind(&current.join("bin/botkins")).expect("the program is always there"));
    }
    going.store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(switching.join().expect("the switches") > 150);
    assert!(said.is_subset(&["one", "two"].map(str::to_owned).into_iter().collect()), "{said:?}");
}

#[tokio::test]
async fn switching_is_one_rename_that_nobody_sees_halfway() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    *manager.restart_takes.lock().expect("lock") = Duration::from_millis(300);
    let watching = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let seen = {
        let (watching, current) = (watching.clone(), rig.old.install_root.join("current"));
        std::thread::spawn(move || {
            let mut names = std::collections::BTreeSet::new();
            while watching.load(std::sync::atomic::Ordering::SeqCst) {
                let target = leads_to(&current);
                let there = is_behind(&current.join("bin/botkins"));
                assert!(matches!(there, Ok(true)), "current always leads to a program: {there:?}");
                names.insert(target.file_name().expect("a name").to_string_lossy().into_owned());
            }
            names
        })
    };
    apply(&rig, "1.1.0", Some(&manager), None, &rig.key.fingerprint).await.expect("installed");
    watching.store(false, std::sync::atomic::Ordering::SeqCst);
    let names = seen.join().expect("the watcher");
    assert!(names.is_subset(&[folder("1.0.0"), folder("1.1.0")].into_iter().collect()), "{names:?}");
}

/// The update can be undone: `previous` is the way back, and the old folder is whole after it.
#[tokio::test]
async fn an_install_can_be_undone_by_pointing_back() {
    let Some(rig) = rig() else { return };
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect("installed");
    let link = rig.old.install_root.join("current");
    let back = rig.old.install_root.join("back");
    std::os::unix::fs::symlink(folder("1.0.0"), &back).expect("a link");
    std::fs::rename(&back, &link).expect("one rename");
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
}

#[tokio::test]
async fn old_versions_beyond_the_one_before_go_after_the_watch() {
    let Some(rig) = rig() else { return };
    for old in ["0.8.0", "0.9.0"] {
        for (path, bytes, mode) in release_files(old) {
            let file = rig.old.install_root.join(&path);
            std::fs::create_dir_all(file.parent().expect("a parent")).expect("a folder");
            std::fs::write(&file, bytes).expect("a file");
            let _ = mode;
        }
    }
    std::fs::write(rig.old.install_root.join("last-update.json"), "{}").expect("a file");
    publish(&rig.server, &rig.key, "1.1.0", tarball(&release_files("1.1.0")));
    let manager = Recorder::default();
    apply(&rig, "1.1.0", Some(&manager), None, &rig.key.fingerprint).await.expect("installed");
    let mut names = common::listing(&rig.old.install_root);
    names.sort();
    assert_eq!(names, [format!("{}/", folder("1.0.0")), format!("{}/", folder("1.1.0")), "current@".to_owned(), "last-update.json".to_owned()]);
}

#[tokio::test]
async fn a_release_that_is_not_what_it_says_is_not_installed() {
    let Some(rig) = rig() else { return };
    // The tarball holds a version of its own that isn't the one it was published as.
    let files = release_files("1.2.0").into_iter().map(|(path, bytes, mode)| (path.replace("1.2.0", "1.1.0"), bytes, mode)).collect::<Vec<_>>();
    publish(&rig.server, &rig.key, "1.1.0", tarball(&files));
    let error = apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect_err("refused");
    assert_eq!(error.message(), "The release's own version isn't 1.1.0.");
    // A release with no program in it.
    let files: Vec<_> = release_files("1.1.0").into_iter().filter(|(path, _, _)| !path.ends_with("bin/botkins")).collect();
    publish(&rig.server, &rig.key, "1.1.0", tarball(&files));
    let error = apply(&rig, "1.1.0", None, None, &rig.key.fingerprint).await.expect_err("refused");
    assert_eq!(error.message(), "The release is missing bin/botkins.");
    assert_eq!(current_version(&rig.old.install_root), folder("1.0.0"));
}

#[tokio::test]
async fn switch_to_refuses_what_is_unsafe_to_switch() {
    let Some(rig) = rig() else { return };
    let host = plain_host();
    let archive = rig.root.join("a.tar.gz");
    std::fs::write(&archive, tarball(&release_files("1.1.0"))).expect("an archive");
    let run = |version: &'static str, archive: std::path::PathBuf| {
        let (host, root) = (&host, rig.old.install_root.clone());
        async move {
            install::switch_to(&Switch {
                archive: &archive,
                install_root: &root,
                version,
                platform: "linux",
                arch: "x64",
                manager: None,
                health: Duration::ZERO,
                poll: Duration::from_millis(1),
                check_owner: false,
                host,
                refresh: &NoRefresh,
                shape: &Shape::default(),
                back: false,
                after: None,
            })
            .await
        }
    };
    // Not newer.
    let error = run("1.0.0", archive.clone()).await.expect_err("not newer");
    assert_eq!(error.message(), "Botkins 1.0.0 is not newer than the installed 1.0.0.");
    // A version that is not a version names no folder.
    assert!(run("1.1", archive.clone()).await.is_err());
    // Something else has its name. A folder left there from before is replaced by what was just verified.
    let there = rig.old.install_root.join(folder("1.1.0"));
    std::fs::write(&there, "a file").expect("a file");
    let error = run("1.1.0", archive.clone()).await.expect_err("not a folder");
    assert!(error.message().contains("something else is there"), "{error}");
    std::fs::remove_file(&there).expect("removed");
    std::fs::create_dir_all(there.join("left")).expect("a folder");
    run("1.1.0", archive.clone()).await.expect("installed");
    assert_eq!((current_version(&rig.old.install_root), there.join("left").exists()), (folder("1.1.0"), false));
    let _ = DIED;
}

// ── preview builds ──────────────────────────────────────────────────────────────────────────────

/// GitHub with a stable release and a preview.
struct Both {
    stable: &'static str,
    preview: &'static str,
}

impl install::Latest for Both {
    fn latest(&self) -> install::BoxFuture<'_, bk_base::Result<install::Release>> {
        Box::pin(async { Ok(install::Release { version: self.stable.into(), assets: assets(self.stable) }) })
    }
    fn named(&self, version: String) -> install::BoxFuture<'_, bk_base::Result<install::Release>> {
        Box::pin(async move { Ok(install::Release { assets: assets(&version), version }) })
    }
    fn previews(&self, after: String, files: Files) -> install::BoxFuture<'_, bk_base::Result<Newest>> {
        assert_eq!(files(self.preview), [assets(self.preview)], "what a build for this system must hold");
        let found = install::is_newer(self.preview, &after).expect("versions");
        Box::pin(async move {
            Ok(if found { Newest::Found(install::Release { version: self.preview.into(), assets: assets(self.preview) }) } else { Newest::Nothing })
        })
    }
}

/// Publishes a release that brings the key which the one after it is checked with, as the real ones do.
fn with_key(rig: &Rig, version: &str) {
    let mut files = release_files(version);
    files.push((format!("{}/release.asc", folder(version)), rig.key.public.clone(), 0o644));
    publish(&rig.server, &rig.key, version, tarball(&files));
}

/// One update with the preview switch and the way back, and what it said and recorded.
async fn update(rig: &Rig, both: &Both, on: bool, back: bool, save: install::SaveData<'_>) -> (bk_base::Result<Applied>, Vec<String>) {
    let stay = |_| panic!("only a way back to the JavaScript host is told");
    update_or(rig, both, on, back, save, &|copy| panic!("{} is kept", copy.display()), &stay, None).await
}

#[allow(clippy::too_many_arguments)]
async fn update_or(
    rig: &Rig,
    both: &Both,
    on: bool,
    back: bool,
    save: install::SaveData<'_>,
    discard: install::DiscardData<'_>,
    stay: install::Stay<'_>,
    manager: Option<&Recorder>,
) -> (bk_base::Result<Applied>, Vec<String>) {
    let (said, host) = (std::sync::Mutex::new(Vec::new()), plain_host());
    let verifier = Gpgv { fingerprint: rig.key.fingerprint.clone(), runner: Box::new(System) };
    let scratch = rig.root.join("scratch");
    std::fs::create_dir_all(&scratch).expect("a folder");
    let result = install::apply_update(&Apply {
        entry: &rig.old.entry,
        manager: manager.map(|manager| manager as &dyn install::Managed),
        say: &|line: &str| said.lock().expect("lock").push(line.to_owned()),
        report: &|record: &bk_base::Value| {
            assert!(install::write_last_update(&host, &rig.old.install_root, record, &rig.root), "a record that can be kept: {record}");
        },
        image: None,
        platform: "linux",
        arch: "x64",
        latest: both,
        fetch: &Http::new("test"),
        verifier: &verifier,
        base: &rig.server.base,
        health: Duration::from_millis(20),
        poll: Duration::from_millis(10),
        check_owner: false,
        host: &host,
        refresh: &NoRefresh,
        shape: &Shape::default(),
        scratch: &scratch,
        key_file: "release.asc",
        preview: Some(install::Previews { on, save, discard }),
        back,
        stay,
        after: None,
    })
    .await;
    assert!(
        !std::fs::read_dir(&rig.old.install_root).expect("root").any(|entry| entry.expect("entry").file_name().to_string_lossy().starts_with(".update-")),
        "no half-unpacked folder is left"
    );
    let said = said.lock().expect("lock").clone();
    (result, said)
}

#[tokio::test]
async fn a_signed_preview_is_taken_only_with_the_switch_on_and_going_back_is_its_own_request() {
    let Some(rig) = rig() else { return };
    let (stable, preview) = ("1.0.0", "1.1.0-preview.2");
    for version in [stable, preview] {
        with_key(&rig, version);
    }
    let both = Both { stable, preview };
    let saved = std::sync::Mutex::new(Vec::new());
    let save = |from: &str, to: &str| {
        saved.lock().expect("lock").push((from.to_owned(), to.to_owned()));
        Ok(std::path::PathBuf::from("/copy"))
    };
    let in_use = || current_version(&rig.old.install_root);
    assert_eq!(update(&rig, &both, false, false, &save).await.0.expect("current"), Applied::Current { current: stable.into() });
    // No copy of the data, no preview.
    let full = |_: &str, _: &str| Err(bk_base::Error::new("The disk is full."));
    let error = update(&rig, &both, true, false, &full).await.0.expect_err("no copy");
    assert_eq!(error.message(), "Botkins couldn't save a copy of your data first, so the preview wasn't installed: The disk is full.");
    assert_eq!(in_use(), folder(stable));

    let (installed, said) = update(&rig, &both, true, false, &save).await;
    let copy = "A copy of your data from before the preview is in /copy.";
    assert_eq!(installed.expect("installed"), Applied::Installed { current: preview.into(), previous: stable.into(), note: Some(copy.into()) });
    assert!(said.iter().any(|line| line == copy), "{said:?}");
    assert_eq!((in_use(), saved.lock().expect("lock").clone()), (folder(preview), vec![(stable.to_owned(), preview.to_owned())]));
    let last = install::read_last_update(&rig.old.install_root).expect("a record");
    assert_eq!((last["to"].as_str(), last["ok"].as_bool()), (Some(preview), Some(true)), "the record of a preview is one the service shows");

    // Off again: an update leaves the preview where it is. Going back takes stable, over the copy of it that was kept.
    assert_eq!(update(&rig, &both, false, false, &save).await.0.expect("current"), Applied::Current { current: preview.into() });
    std::fs::write(rig.old.install_root.join(folder(stable)).join("left"), "from before").expect("a file");
    let back = update(&rig, &both, false, true, &save).await.0.expect("back");
    assert_eq!(back, Applied::Installed { current: stable.into(), previous: preview.into(), note: None });
    assert_eq!(in_use(), folder(stable));
    assert!(!rig.old.install_root.join(folder(stable)).join("left").exists(), "it is the release that was just verified, not what was left");
    // And the preview again, over its own kept folder.
    assert!(matches!(update(&rig, &both, true, false, &save).await.0.expect("again"), Applied::Installed { .. }));
    assert_eq!(in_use(), folder(preview));
}

#[tokio::test]
async fn the_kept_version_comes_back_whole_when_going_back_fails() {
    let Some(rig) = rig() else { return };
    let (stable, preview) = ("1.0.0", "1.1.0-preview.1");
    with_key(&rig, preview);
    let both = Both { stable, preview };
    let save = |_: &str, _: &str| Ok(std::path::PathBuf::from("/copy"));
    update(&rig, &both, true, false, &save).await.0.expect("the preview");
    let root = &rig.old.install_root;
    std::fs::write(root.join(folder(stable)).join("mark"), "kept").expect("a file");
    let archive = rig.root.join("stable.tar.gz");
    std::fs::write(&archive, tarball(&release_files(stable))).expect("an archive");
    let (host, shape) = (plain_host(), Shape::default());
    let dies = Recorder::default();
    *dies.dies_after.lock().expect("lock") = Some(0);
    let switch = |version: &'static str, back: bool, manager: Option<&'static Recorder>| Switch {
        archive: &archive,
        install_root: root,
        version,
        platform: "linux",
        arch: "x64",
        manager: manager.map(|manager| manager as &dyn install::Managed),
        health: Duration::from_millis(20),
        poll: Duration::from_millis(5),
        check_owner: false,
        host: &host,
        refresh: &NoRefresh,
        shape: &shape,
        back,
        after: None,
    };
    let dies: &'static Recorder = Box::leak(Box::new(dies));
    let error = install::switch_to(&switch(stable, true, Some(dies))).await.expect_err("it doesn't stay up");
    assert!(install::is_put_back(&error), "{error}");
    assert_eq!(current_version(root), folder(preview), "the preview runs again");
    assert_eq!(std::fs::read_to_string(root.join(folder(stable)).join("mark")).expect("the kept version is whole"), "kept");
    // An update never goes to an older version, and going back never to a preview or a newer one.
    assert_eq!(
        install::switch_to(&switch(stable, false, None)).await.expect_err("older").message(),
        "Botkins 1.0.0 is not newer than the installed 1.1.0-preview.1."
    );
    for version in ["1.1.0-preview.0", "1.1.0", "1.0.0-preview.1"] {
        assert!(install::switch_to(&switch(version, true, None)).await.is_err(), "{version}");
    }
    install::switch_to(&switch(stable, true, None)).await.expect("back");
    assert_eq!(current_version(root), folder(stable));
    let refused = install::switch_to(&switch(stable, true, None)).await.expect_err("no preview is installed");
    assert_eq!(refused.message(), "Going back needs a release that is older than the installed one.");
}

#[tokio::test]
async fn the_copy_of_the_data_goes_when_its_preview_never_ran_and_stays_once_it_has() {
    let Some(rig) = rig() else { return };
    let (stable, preview) = ("1.0.0", "1.1.0-preview.1");
    let both = Both { stable, preview };
    let save = |_: &str, _: &str| Ok(std::path::PathBuf::from("/copy"));
    let gone = std::sync::Mutex::new(0);
    let discard = |copy: &Path| {
        assert_eq!(copy, Path::new("/copy"));
        *gone.lock().expect("lock") += 1;
        Ok(())
    };
    // A release that isn't what it says never runs.
    let mut wrong = release_files(preview);
    for (path, bytes, _) in &mut wrong {
        if path.ends_with("package.json") {
            *bytes = br#"{"version":"9.9.9"}"#.to_vec();
        }
    }
    publish(&rig.server, &rig.key, preview, tarball(&wrong));
    let error = update_or(&rig, &both, true, false, &save, &discard, &|_| {}, None).await.0.expect_err("another version");
    assert_eq!((error.message(), *gone.lock().expect("lock")), ("The release's own version isn't 1.1.0-preview.1.", 1));
    // One that ran and didn't stay up has had the data in its hands.
    with_key(&rig, preview);
    let dies = Recorder::default();
    *dies.dies_after.lock().expect("lock") = Some(0);
    let error = update_or(&rig, &both, true, false, &save, &discard, &|_| {}, Some(&dies)).await.0.expect_err("it doesn't stay up");
    assert!(is_put_back(&error), "{error}");
    assert_eq!(*gone.lock().expect("lock"), 1, "the copy stays");
}

#[tokio::test]
async fn whoever_goes_back_to_the_javascript_host_stays_there() {
    let Some(rig) = rig() else { return };
    let last = bk_care::preview::LAST_JAVASCRIPT;
    // On the latest release: the way back is by name.
    let both = Both { stable: "1.0.0", preview: "1.0.0" };
    with_key(&rig, last);
    let root = &rig.old.install_root;
    let told = std::sync::Mutex::new(Vec::new());
    let stay = |on: bool| told.lock().expect("lock").push(on);
    let save = |_: &str, _: &str| -> bk_base::Result<std::path::PathBuf> { panic!("no copy is made on the way back") };
    let discard = |_: &Path| -> bk_base::Result<()> { panic!("no copy is made on the way back") };
    // It doesn't stay up: the version in use comes back, and so does what the person had chosen.
    let dies = Recorder::default();
    *dies.dies_after.lock().expect("lock") = Some(0);
    let error = update_or(&rig, &both, false, true, &save, &discard, &stay, Some(&dies)).await.0.expect_err("it doesn't stay up");
    assert!(is_put_back(&error), "{error}");
    assert_eq!((current_version(root), told.lock().expect("lock").clone()), (folder("1.0.0"), vec![true, false]));
    // It does: it doesn't install what was left by itself, and doesn't find the newer version's folder, which its updater wouldn't unpack over.
    let runs = Recorder::default();
    let done = update_or(&rig, &both, false, true, &save, &discard, &stay, Some(&runs)).await.0.expect("back");
    assert_eq!(done, Applied::Installed { current: last.into(), previous: "1.0.0".into(), note: None });
    assert_eq!((current_version(root), told.lock().expect("lock").clone()), (folder(last), vec![true, false, true]));
    assert!(!root.join(folder("1.0.0")).exists());
    // From there it is that release's own updater that goes on.
    let error = update_or(&rig, &both, false, true, &save, &discard, &stay, None).await.0.expect_err("nothing older is offered");
    assert_eq!((error.code(), error.message()), (Some("NO_WAY_BACK"), "There is no earlier release to go back to from Botkins 0.18.2."));
}

#[tokio::test]
async fn going_back_without_a_service_says_which_folder_is_in_the_way() {
    let Some(rig) = rig() else { return };
    let last = bk_care::preview::LAST_JAVASCRIPT;
    with_key(&rig, last);
    let both = Both { stable: "1.0.0", preview: "1.0.0" };
    let save = |_: &str, _: &str| -> bk_base::Result<std::path::PathBuf> { panic!("no copy is made on the way back") };
    let discard = |_: &Path| -> bk_base::Result<()> { panic!("no copy is made on the way back") };
    let done = update_or(&rig, &both, false, true, &save, &discard, &|_| {}, None).await.0.expect("back");
    let left = rig.old.install_root.join(folder("1.0.0"));
    let note = format!(
        "Before you update from Botkins 0.18.2 again, delete {}: that version's updater doesn't replace a version that is already there.",
        left.display()
    );
    assert_eq!(done, Applied::Installed { current: last.into(), previous: "1.0.0".into(), note: Some(note) });
    assert!(left.join("bin/botkins").is_file(), "a copy that still runs from it keeps its files");
}
