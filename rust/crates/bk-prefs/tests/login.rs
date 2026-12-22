//! "Run at startup" on each system, written to a folder of its own and never to the real one.

use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use bk_prefs::startup::{LoginItem, LoginOptions, SystemLoginItems, autostart_entry, launch_agent};

const EXE: &str = "/Applications/Botkins.app/Contents/MacOS/Botkins";

fn item(platform: &str, exe: &str, home: &Path) -> LoginItem {
    LoginItem::new(LoginOptions { platform: Some(platform.into()), exe: Some(exe.into()), home: Some(home.to_path_buf()), ..LoginOptions::default() })
}

#[test]
fn on_macos_the_launch_agent_is_written_under_the_given_home() {
    let dir = tempfile::tempdir().expect("a folder");
    let item = item("darwin", EXE, dir.path());
    let want = dir.path().join("Library/LaunchAgents/app.botkins.desktop.startup.plist");
    assert_eq!(item.file(), Some(want.as_path()));
    assert!(!item.is_on());
    item.set(true).expect("written");
    assert_eq!(std::fs::read_to_string(&want).expect("the file"), launch_agent(EXE));
    assert!(item.is_on());
    item.set(false).expect("removed");
    assert!(!want.exists() && !item.is_on());
    // Off again with nothing there changes nothing.
    item.set(false).expect("nothing to do");
}

#[test]
fn a_file_that_starts_another_program_reads_as_off_and_is_corrected() {
    let dir = tempfile::tempdir().expect("a folder");
    item("darwin", "/Volumes/Old/Botkins", dir.path()).set(true).expect("written");
    let now = item("darwin", EXE, dir.path());
    assert!(!now.is_on());
    now.set(true).expect("corrected");
    assert!(now.is_on());
    assert!(!item("darwin", "/Volumes/Old/Botkins", dir.path()).is_on());
}

#[test]
fn on_linux_the_autostart_entry_goes_under_the_config_folder() {
    let dir = tempfile::tempdir().expect("a folder");
    let item = item("linux", "/opt/Botkins/botkins", dir.path());
    let want = dir.path().join(".config/autostart/botkins.desktop");
    assert_eq!(item.file(), Some(want.as_path()));
    item.set(true).expect("written");
    assert_eq!(std::fs::read_to_string(&want).expect("the file"), autostart_entry("/opt/Botkins/botkins", "Botkins"));
    assert!(item.is_on());
    item.set(false).expect("removed");
    assert!(!item.is_on());
}

#[test]
fn an_xdg_folder_is_not_used_with_a_home_of_our_own() {
    let dir = tempfile::tempdir().expect("a folder");
    let options = LoginOptions {
        platform: Some("linux".into()),
        exe: Some("/x".into()),
        home: Some(dir.path().to_path_buf()),
        xdg_config_home: Some(dir.path().join("elsewhere").display().to_string()),
        ..LoginOptions::default()
    };
    let item = LoginItem::new(options);
    item.set(true).expect("written");
    assert!(!dir.path().join("elsewhere").exists());
    assert!(dir.path().join(".config/autostart/botkins.desktop").exists());
}

#[derive(Default)]
struct Registry {
    on: Mutex<bool>,
    calls: Mutex<usize>,
}

impl SystemLoginItems for Registry {
    fn is_open_at_login(&self, _path: &str, _args: &[&str]) -> bool {
        *self.on.lock().expect("lock")
    }
    fn set_open_at_login(&self, on: bool, _path: &str, args: &[&str]) {
        assert_eq!(args, ["--hidden"]);
        *self.on.lock().expect("lock") = on;
        *self.calls.lock().expect("lock") += 1;
    }
}

#[test]
fn on_windows_the_system_keeps_it_and_is_only_asked_for_a_change() {
    let system = Arc::new(Registry::default());
    let options = LoginOptions { platform: Some("win32".into()), exe: Some("C:\\Botkins.exe".into()), system: Some(system.clone()), ..LoginOptions::default() };
    let item = LoginItem::new(options);
    assert!(item.file().is_none());
    item.set(true).expect("set");
    item.set(true).expect("set again");
    assert!(item.is_on());
    assert_eq!(*system.calls.lock().expect("lock"), 1);
    item.set(false).expect("off");
    assert!(!item.is_on());
}

#[test]
fn on_windows_without_the_system_it_is_a_file_under_the_home() {
    let dir = tempfile::tempdir().expect("a folder");
    let item = item("win32", "C:\\Botkins.exe", dir.path());
    assert_eq!(item.file(), Some(dir.path().join("startup.json").as_path()));
    item.set(true).expect("written");
    assert!(item.is_on());
}
