//! The rules that keep root's work safe: nothing root runs is writable by somebody else, and the
//! helper that runs as root takes nothing from the user but the fixed request file.
//!
//! There is no service on Windows, as in JavaScript.

#![cfg(unix)]

mod common;

use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use bk_base::json;
use bk_service::{
    helper::{self, Page, Places, Update},
    install::{self, BoxFuture, INSTALL_FOLDER, Shape, Switch},
    release::Fetch,
    rights::{Host, Identity, as_owner_of},
    tools::{Output, Runner},
};
use common::flow::*;

fn me() -> u32 {
    // SAFETY: `getuid` takes no arguments and cannot fail.
    unsafe { libc::getuid() }
}

fn mode(path: &Path, mode: u32) {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).expect("a mode");
}

/// A process that is root, as far as these checks can tell, and records the rights it takes on.
#[derive(Default)]
struct FakeRoot {
    events: Mutex<Vec<String>>,
}

impl Identity for FakeRoot {
    fn is_root(&self) -> bool {
        true
    }
    fn assume(&self, uid: u32, gid: u32) -> std::io::Result<()> {
        self.events.lock().expect("lock").push(format!("assume {uid}:{gid}"));
        Ok(())
    }
    fn restore(&self) -> std::io::Result<()> {
        self.events.lock().expect("lock").push("restore".into());
        Ok(())
    }
}

struct Shared(Arc<FakeRoot>);

impl Identity for Shared {
    fn is_root(&self) -> bool {
        true
    }
    fn assume(&self, uid: u32, gid: u32) -> std::io::Result<()> {
        self.0.assume(uid, gid)
    }
    fn restore(&self) -> std::io::Result<()> {
        self.0.restore()
    }
}

fn root_host(fake: &Arc<FakeRoot>) -> Host {
    Host { identity: Box::new(Shared(fake.clone())), root_uid: me() }
}

#[test]
fn a_folder_somebody_else_can_write_to_is_not_root_owned() {
    let dir = tempfile::tempdir().expect("a folder");
    let base = std::fs::canonicalize(dir.path()).expect("a path");
    let inner = base.join("a/b");
    std::fs::create_dir_all(&inner).expect("folders");
    for folder in [&base, &base.join("a"), &inner] {
        mode(folder, 0o755);
    }
    // Everyone from the folder up to the top is the trusted user's, and nobody else can write: nothing found.
    assert_eq!(install::not_root_owned_as(&inner, &base, me()), None);
    // One of them writable by its group: that one is named, with its mode.
    mode(&base.join("a"), 0o775);
    let found = install::not_root_owned_as(&inner, &base, me()).expect("found");
    assert_eq!((found.path.as_str(), found.uid, found.mode), (base.join("a").to_str().expect("text"), i64::from(me()), 0o775));
    mode(&base.join("a"), 0o757);
    assert!(install::not_root_owned_as(&inner, &base, me()).is_some(), "writable by others");
    mode(&base.join("a"), 0o755);
    // Not the trusted user's.
    let found = install::not_root_owned_as(&inner, &base, me() + 1).expect("found");
    assert_eq!(found.path, inner.to_string_lossy());
    // A link in place of a folder is not a folder.
    std::os::unix::fs::symlink(&inner, base.join("link")).expect("a link");
    assert!(install::not_root_owned_as(&base.join("link"), &base, me()).is_some());
    // A folder that can't be looked at is said so.
    let found = install::not_root_owned_as(&base.join("none"), &base, me()).expect("found");
    assert_eq!((found.uid, found.mode), (-1, 0));
    // The real check, for root, finds this folder (it is not root's).
    if me() != 0 {
        assert!(install::not_root_owned(&inner, &base).is_some());
    }
}

#[tokio::test]
async fn as_root_nothing_is_installed_into_a_folder_that_somebody_else_can_write_to() {
    let dir = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(dir.path()).expect("a path");
    let installed = install_old(&root, "1.0.0", &Key { home: tempfile::tempdir().expect("a folder"), fingerprint: String::new(), public: Vec::new() });
    let archive = root.join("a.tar.gz");
    std::fs::write(&archive, tarball(&release_files("1.1.0"))).expect("an archive");
    mode(&root, 0o755);
    mode(&installed.install_root, 0o775);
    let fake = Arc::new(FakeRoot::default());
    let host = root_host(&fake);
    let error = install::switch_to(&Switch {
        archive: &archive,
        install_root: &installed.install_root,
        version: "1.1.0",
        platform: "linux",
        arch: "x64",
        manager: None,
        health: Duration::ZERO,
        poll: Duration::from_millis(1),
        check_owner: true,
        host: &host,
        refresh: &NoRefresh,
        shape: &Shape::default(),
        back: false,
        after: None,
    })
    .await
    .expect_err("refused");
    assert_eq!(error.code(), Some(INSTALL_FOLDER));
    assert!(error.message().contains(&installed.install_root.to_string_lossy().into_owned()) && error.message().contains("sudo chown root"), "{error}");
    assert_eq!(current_version(&installed.install_root), folder("1.0.0"));
    assert!(!installed.install_root.join(folder("1.1.0")).exists());
}

#[test]
fn the_record_of_an_update_is_written_only_into_a_folder_root_alone_controls() {
    let dir = tempfile::tempdir().expect("a folder");
    let base = std::fs::canonicalize(dir.path()).expect("a path");
    let inst = base.join("inst");
    std::fs::create_dir_all(&inst).expect("a folder");
    mode(&base, 0o755);
    mode(&inst, 0o755);
    let record = json!({"at": "2025-03-04T05:06:07.000Z", "from": "1.0.0", "to": "1.1.0", "ok": true});
    let fake = Arc::new(FakeRoot::default());
    // Root, and the folder is as it should be.
    assert!(install::write_last_update(&root_host(&fake), &inst, &record, &base));
    assert_eq!(install::read_last_update(&inst), Some(record.clone()));
    // Root, and somebody else can write to the folder: nothing is written.
    std::fs::remove_file(inst.join("last-update.json")).expect("removed");
    mode(&inst, 0o777);
    assert!(!install::write_last_update(&root_host(&fake), &inst, &record, &base));
    assert!(!inst.join("last-update.json").exists());
    mode(&inst, 0o755);
    // A link left under the temporary name, and under the record's own name, is replaced and never written through.
    std::fs::write(base.join("precious"), "keep").expect("a file");
    std::os::unix::fs::symlink(base.join("precious"), inst.join("last-update.json.tmp")).expect("a link");
    assert!(install::write_last_update(&root_host(&fake), &inst, &record, &base));
    assert_eq!(std::fs::read_to_string(base.join("precious")).expect("text"), "keep");
    std::fs::remove_file(inst.join("last-update.json")).expect("removed");
    std::os::unix::fs::symlink(base.join("precious"), inst.join("last-update.json")).expect("a link");
    assert!(install::read_last_update(&inst).is_none(), "a link is not read");
    assert!(install::write_last_update(&root_host(&fake), &inst, &record, &base));
    assert_eq!(std::fs::read_to_string(base.join("precious")).expect("text"), "keep");
    assert_eq!(install::read_last_update(&inst), Some(record));
    // What isn't a record is never written.
    assert!(!install::write_last_update(&plain_host(), &inst, &json!({"ok": true}), &base));
}

#[test]
fn the_helper_takes_the_fixed_request_file_and_nothing_else_from_the_user() {
    let dir = tempfile::tempdir().expect("a folder");
    let base = std::fs::canonicalize(dir.path()).expect("a path");
    let data = base.join("data");
    std::fs::create_dir_all(data.join("run")).expect("folders");
    std::fs::write(base.join("precious"), "keep").expect("a file");
    let fake = Arc::new(FakeRoot::default());
    // The user's folder is the user's: the helper takes up the request with the rights of its owner.
    std::fs::write(data.join("run").join(install::REQUEST), "").expect("a request");
    assert!(install::take_request(&root_host(&fake), &data, install::REQUEST));
    assert!(!data.join("run").join(install::REQUEST).exists());
    assert_eq!(fake.events.lock().expect("lock").as_slice(), [format!("assume {}:{}", me(), unsafe { libc::getgid() }), "restore".to_owned()]);
    // A link under the name is removed itself, and what it led to stays.
    std::os::unix::fs::symlink(base.join("precious"), data.join("run").join(install::REQUEST)).expect("a link");
    assert!(install::take_request(&root_host(&fake), &data, install::REQUEST));
    assert!(std::fs::symlink_metadata(data.join("run").join(install::REQUEST)).is_err());
    assert_eq!(std::fs::read_to_string(base.join("precious")).expect("text"), "keep");
    // A folder under the name goes with what is in it, and a link inside it is not followed.
    std::fs::create_dir_all(data.join("run").join(install::REQUEST)).expect("a folder");
    std::os::unix::fs::symlink(base.join("precious"), data.join("run").join(install::REQUEST).join("inner")).expect("a link");
    assert!(install::take_request(&root_host(&fake), &data, install::REQUEST));
    assert_eq!(std::fs::read_to_string(base.join("precious")).expect("text"), "keep");
    // The rights always come back, also when the work fails.
    fake.events.lock().expect("lock").clear();
    let failed: bk_base::Result<()> = as_owner_of(fake.as_ref(), &data, || Err(bk_base::Error::new("no")));
    assert!(failed.is_err());
    assert_eq!(fake.events.lock().expect("lock").last().map(String::as_str), Some("restore"));
    // And a data folder that is a link is refused, not entered.
    std::os::unix::fs::symlink(&data, base.join("data-link")).expect("a link");
    assert!(as_owner_of(fake.as_ref(), &base.join("data-link"), || Ok(())).is_err());
    assert!(!install::take_request(&root_host(&fake), &base.join("data-link"), install::REQUEST));
}

#[test]
fn the_helpers_configuration_must_be_root_s_and_nobody_else_s_to_write() {
    let dir = tempfile::tempdir().expect("a folder");
    let base = std::fs::canonicalize(dir.path()).expect("a path");
    let etc = base.join("etc");
    std::fs::create_dir_all(&etc).expect("a folder");
    for folder in [&base, &etc] {
        mode(folder, 0o755);
    }
    let (config, keyring) = (etc.join("update.json"), etc.join("release.gpg"));
    std::fs::write(&config, r#"{"installRoot":"/opt/botkins-desktop","currentLink":"/opt/botkins-desktop/current","service":"botkins.service"}"#)
        .expect("config");
    std::fs::write(&keyring, "key").expect("key");
    let places = |root_uid: u32| Places { config: &config, keyring: &keyring, root_uid, repo: helper::REPO, download_dir: &base, top: &base };
    let read = helper::read_config(&places(me())).expect("read");
    assert_eq!((read.service.as_str(), read.current_link.to_str()), ("botkins.service", Some("/opt/botkins-desktop/current")));
    // Not root's file.
    assert_eq!(helper::read_config(&places(me() + 1)).expect_err("refused").message(), "The updater needs a root-owned install directory and parents.");
    // Writable by the group.
    mode(&config, 0o664);
    assert_eq!(helper::read_config(&places(me())).expect_err("refused").message(), "Unsafe Botkins updater configuration.");
    mode(&config, 0o644);
    // A link in place of the file.
    std::fs::rename(&keyring, base.join("real.gpg")).expect("moved");
    std::os::unix::fs::symlink(base.join("real.gpg"), &keyring).expect("a link");
    assert_eq!(helper::read_config(&places(me())).expect_err("refused").message(), "Unsafe Botkins updater configuration.");
    // A folder above that others can write to.
    std::fs::remove_file(&keyring).expect("removed");
    std::fs::rename(base.join("real.gpg"), &keyring).expect("moved");
    mode(&base, 0o777);
    assert_eq!(helper::read_config(&places(me())).expect_err("refused").message(), "The updater needs a root-owned install directory and parents.");
    mode(&base, 0o755);
}

// ── The helper's own update ───────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Calls(Mutex<Vec<String>>, Mutex<Option<usize>>, Mutex<usize>);

impl Runner for Calls {
    fn run<'a>(&'a self, file: &'a str, args: &'a [String], _input: Option<&'a str>) -> BoxFuture<'a, Output> {
        Box::pin(async move {
            self.0.lock().expect("lock").push(format!("{file} {}", args.join(" ")));
            if args.first().map(String::as_str) == Some("is-active") {
                let mut looks = self.2.lock().expect("lock");
                *looks += 1;
                if self.1.lock().expect("lock").is_some_and(|after| *looks > after) {
                    return Output { code: 3, ..Output::default() };
                }
            }
            if args.first().map(String::as_str) == Some("show") {
                return Output::ok("0123456789abcdef0123456789abcdef\n");
            }
            Output::ok("")
        })
    }
}

fn desktop_files(version: &str) -> Vec<(String, Vec<u8>, u32)> {
    let top = format!("botkins-desktop-{version}");
    vec![(format!("{top}/chrome-sandbox"), b"sandbox".to_vec(), 0o755), (format!("{top}/botkins-desktop"), b"app".to_vec(), 0o755)]
}

fn desktop_rig() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().expect("a folder");
    let root = std::fs::canonicalize(dir.path()).expect("a path").join("opt");
    std::fs::create_dir_all(root.join("botkins-desktop-1.0.0")).expect("a folder");
    std::fs::write(root.join("botkins-desktop-1.0.0/botkins-desktop"), "old").expect("a file");
    std::os::unix::fs::symlink("botkins-desktop-1.0.0", root.join("current")).expect("current");
    let archive = root.parent().expect("a parent").join("a.tar.gz");
    (dir, root, archive)
}

async fn update(
    root: &Path,
    archive: &Path,
    version: &str,
    calls: &Calls,
    after: Option<&(dyn Fn(helper::Step) -> bool + Send + Sync)>,
) -> bk_base::Result<()> {
    let current = root.join("current");
    helper::perform_update(&Update {
        archive,
        install_root: root,
        current_link: &current,
        service: "botkins.service",
        version,
        arch: "x64",
        runner: calls,
        systemctl: "systemctl",
        verify_ownership: false,
        root_uid: me(),
        health_window: Duration::from_millis(20),
        pause: &|_| Box::pin(async {}),
        after,
    })
    .await
}

#[tokio::test]
async fn the_desktop_helper_switches_with_one_rename_and_restarts_the_service() {
    let (_dir, root, archive) = desktop_rig();
    std::fs::write(&archive, tarball(&desktop_files("1.1.0"))).expect("an archive");
    let calls = Calls::default();
    let replaced = common::inode(&root.join("current"));
    update(&root, &archive, "1.1.0", &calls, None).await.expect("updated");
    // The replaced link outlives the update's own folder: its second name is in the version it led to.
    assert_eq!(common::kept_links(&root.join("botkins-desktop-1.0.0")), [replaced]);
    assert_eq!(std::fs::canonicalize(root.join("current")).expect("current"), root.join("botkins-desktop-1.1.0"));
    assert_eq!(calls.0.lock().expect("lock").first().map(String::as_str), Some("systemctl restart botkins.service"));
    assert_eq!(common::listing(&root).iter().filter(|name| name.starts_with(".update-")).count(), 0);
    // The sandbox is not given the set-user-id bit without being made root's: that is for the real run.
    assert_eq!(std::fs::metadata(root.join("botkins-desktop-1.1.0/chrome-sandbox")).expect("a file").permissions().mode() & 0o7777, 0o755);
}

#[tokio::test]
async fn the_desktop_helper_puts_the_old_version_back_when_the_new_one_does_not_stay_up() {
    let (_dir, root, archive) = desktop_rig();
    std::fs::write(&archive, tarball(&desktop_files("1.1.0"))).expect("an archive");
    let calls = Calls::default();
    *calls.1.lock().expect("lock") = Some(1);
    let replaced = common::inode(&root.join("current"));
    let error = update(&root, &archive, "1.1.0", &calls, None).await.expect_err("put back");
    let kept = common::kept_links(&root.join("botkins-desktop-1.0.0"));
    assert!(kept.len() == 2 && kept.contains(&replaced), "{kept:?}");
    assert!(error.message().starts_with("Command failed: systemctl is-active"), "{error}");
    assert_eq!(std::fs::canonicalize(root.join("current")).expect("current"), root.join("botkins-desktop-1.0.0"));
    assert!(!root.join("botkins-desktop-1.1.0").exists());
    let log = calls.0.lock().expect("lock").clone();
    assert!(log.contains(&"systemctl reset-failed botkins.service".to_owned()), "{log:?}");
    assert_eq!(log.iter().filter(|call| call.starts_with("systemctl restart")).count(), 2);
}

#[tokio::test]
async fn the_desktop_helper_refuses_what_it_should_not_install() {
    let (_dir, root, archive) = desktop_rig();
    let calls = Calls::default();
    std::fs::write(&archive, tarball(&desktop_files("1.1.0"))).expect("an archive");
    // Not newer, and a version that isn't one.
    assert_eq!(update(&root, &archive, "1.0.0", &calls, None).await.expect_err("no").message(), "The release must be newer than the installed version.");
    assert_eq!(update(&root, &archive, "1.0.0-beta", &calls, None).await.expect_err("no").message(), "Unsupported release version or architecture.");
    // Paths outside the folder.
    let evil =
        raw_tarball(&[("botkins-desktop-1.1.0/chrome-sandbox", tar::EntryType::Regular, None, b"x"), ("../escaped", tar::EntryType::Regular, None, b"x")]);
    std::fs::write(&archive, evil).expect("an archive");
    assert_eq!(update(&root, &archive, "1.1.0", &calls, None).await.expect_err("no").message(), "Unexpected paths in the signed release.");
    assert!(!root.parent().expect("a parent").join("escaped").exists());
    // No sandbox.
    std::fs::write(&archive, tarball(&desktop_files("1.1.0")[1..])).expect("an archive");
    assert_eq!(update(&root, &archive, "1.1.0", &calls, None).await.expect_err("no").message(), "Missing packaged Linux executable or sandbox.");
    assert!(calls.0.lock().expect("lock").is_empty(), "nothing was restarted for any of them");
    // A configuration that isn't a whole path, or a service name that isn't one.
    let current = root.join("current");
    let bad = Update {
        archive: &archive,
        install_root: &root,
        current_link: &root.join("other"),
        service: "botkins.service",
        version: "1.1.0",
        arch: "x64",
        runner: &calls,
        systemctl: "systemctl",
        verify_ownership: false,
        root_uid: me(),
        health_window: Duration::ZERO,
        pause: &|_| Box::pin(async {}),
        after: None,
    };
    assert_eq!(helper::perform_update(&bad).await.expect_err("no").message(), "Invalid Botkins systemd install configuration.");
    let bad = Update { current_link: &current, service: "../x.service", ..bad };
    assert_eq!(helper::perform_update(&bad).await.expect_err("no").message(), "Invalid Botkins systemd install configuration.");
}

#[tokio::test]
async fn the_desktop_helper_leaves_a_version_that_starts_after_a_crash_at_any_step() {
    for step in [helper::Step::Unpacked, helper::Step::Placed, helper::Step::Switched, helper::Step::Restarted, helper::Step::Healthy] {
        let (_dir, root, archive) = desktop_rig();
        std::fs::write(&archive, tarball(&desktop_files("1.1.0"))).expect("an archive");
        let calls = Calls::default();
        let die = move |now: helper::Step| now != step;
        let replaced = common::inode(&root.join("current"));
        let _ = update(&root, &archive, "1.1.0", &calls, Some(&die)).await;
        let target = std::fs::canonicalize(root.join("current")).expect("current resolves");
        assert!(target.join("botkins-desktop").is_file(), "{step:?}: the program is there");
        let want = if matches!(step, helper::Step::Unpacked | helper::Step::Placed) { "botkins-desktop-1.0.0" } else { "botkins-desktop-1.1.0" };
        assert_eq!(target.file_name().expect("a name").to_string_lossy(), want, "{step:?}");
        // The link that was replaced is still there, outside the update's own folder.
        if want == "botkins-desktop-1.1.0" {
            assert_eq!(common::kept_links(&root.join("botkins-desktop-1.0.0")), [replaced], "{step:?}");
        }
    }
}

#[tokio::test]
async fn the_desktop_helper_switches_only_when_it_can_keep_the_link_and_never_removes_the_version_in_use() {
    // Without a second name for the link in use, none of it starts.
    let (_dir, root, archive) = desktop_rig();
    std::fs::write(&archive, tarball(&desktop_files("1.1.0"))).expect("an archive");
    let calls = Calls::default();
    let prior = root.join("botkins-desktop-1.0.0");
    let replaced = common::inode(&root.join("current"));
    common::takes_names(&prior, false);
    let result = update(&root, &archive, "1.1.0", &calls, None).await;
    common::takes_names(&prior, true);
    let error = result.expect_err("refused");
    assert!(error.message().starts_with("The version in use can't be kept while it is switched ("), "{error}");
    assert_eq!(common::inode(&root.join("current")), replaced, "current is the link it was");
    assert!(!root.join("botkins-desktop-1.1.0").exists());
    assert!(calls.0.lock().expect("lock").is_empty(), "the service was left alone");

    // A switch back that fails leaves the new version, which is the one in use.
    *calls.1.lock().expect("lock") = Some(1);
    let lock = |step: helper::Step| {
        if step == helper::Step::Switched {
            common::takes_names(&prior, false);
        }
        true
    };
    let result = update(&root, &archive, "1.1.0", &calls, Some(&lock)).await;
    common::takes_names(&prior, true);
    result.expect_err("it doesn't stay up");
    let target = std::fs::canonicalize(root.join("current")).expect("current resolves");
    assert_eq!(target, root.join("botkins-desktop-1.1.0"));
    assert!(target.join("botkins-desktop").is_file(), "the program in use is there");
}

struct Redirect(String);

impl Page for Redirect {
    fn location<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Result<String, String>> {
        Box::pin(async move { Ok(self.0.clone()) })
    }
}

struct Nothing;

impl Fetch for Nothing {
    fn get<'a>(&'a self, _url: &'a str, _file: &'a Path) -> BoxFuture<'a, Result<u16, String>> {
        Box::pin(async { Ok(404) })
    }
}

#[tokio::test]
async fn the_helper_only_believes_the_projects_own_release_address() {
    let dir = tempfile::tempdir().expect("a folder");
    let base = std::fs::canonicalize(dir.path()).expect("a path");
    let etc = base.join("etc");
    std::fs::create_dir_all(&etc).expect("a folder");
    for folder in [&base, &etc] {
        mode(folder, 0o755);
    }
    std::fs::write(etc.join("update.json"), r#"{"installRoot":"/x","currentLink":"/x/current","service":"botkins.service"}"#).expect("config");
    std::fs::write(etc.join("release.gpg"), "key").expect("key");
    let places =
        Places { config: &etc.join("update.json"), keyring: &etc.join("release.gpg"), root_uid: me(), repo: helper::REPO, download_dir: &base, top: &base };
    let calls = Calls::default();
    for location in [
        "",
        "https://example.com/releases/tag/v1.2.3",
        &format!("{}/releases/tag/1.2.3", helper::REPO),
        &format!("{}/releases/tag/v1.2", helper::REPO),
        &format!("{}/releases/tag/v1.2.3-beta", helper::REPO),
        &format!("{}/releases/tag/v01.2.3", helper::REPO),
    ] {
        let error = helper::run_helper(&places, "x64", &Redirect(location.to_owned()), &Nothing, &calls, false, Duration::ZERO, &|_| Box::pin(async {}))
            .await
            .expect_err("refused");
        assert_eq!(error.message(), "Cannot read the latest public Botkins release. Try again later.", "{location}");
    }
    // The right address leads to the download, and a missing file is said by name.
    let error =
        helper::run_helper(&places, "x64", &Redirect(format!("{}/releases/tag/v1.2.3", helper::REPO)), &Nothing, &calls, false, Duration::ZERO, &|_| {
            Box::pin(async {})
        })
        .await
        .expect_err("missing");
    assert_eq!(error.message(), "Missing public release asset botkins-desktop-1.2.3.tar.gz");
    assert!(calls.0.lock().expect("lock").is_empty());
    assert_eq!(helper::version_of_location(&format!("{}/releases/tag/v10.20.30", helper::REPO)).as_deref(), Some("10.20.30"));
    assert_eq!(helper::directory_name("1.2.3", "arm64").expect("a name"), "botkins-desktop-1.2.3-arm64");
    assert!(helper::newer("1.10.0", "1.9.9") && !helper::newer("1.9.9", "1.10.0") && !helper::newer("1.2.3", "1.2.3") && helper::newer("2.0.0", "1.99.99"));
}
