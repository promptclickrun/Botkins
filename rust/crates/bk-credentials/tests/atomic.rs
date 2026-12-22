//! Atomic writes, as `desktop/test/atomic-write.test.mjs` tests them.

use std::{
    cell::RefCell,
    fs,
    io::{self, ErrorKind},
};

use bk_base::os::MetadataExt as _;
use bk_credentials::atomic::{write_atomic, write_atomic_with, write_if_changed};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).expect("reads").map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

/// A rename refused as a virus scanner makes one refuse it: `EPERM`, `EBUSY` and `EACCES` are retried. Windows says the same
/// with `ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION` and `ERROR_LOCK_VIOLATION`.
#[cfg(unix)]
const BUSY: [i32; 3] = [libc::EPERM, libc::EBUSY, libc::EACCES];
#[cfg(windows)]
const BUSY: [i32; 3] = [5, 32, 33];

fn busy(code: i32) -> io::Error {
    io::Error::from_raw_os_error(code)
}

#[test]
fn writes_the_file_and_leaves_no_temp_file() {
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("state.json");
    write_atomic(&file, b"one").expect("writes");
    write_atomic(&file, b"two").expect("writes");
    assert_eq!(fs::read_to_string(&file).expect("reads"), "two");
    assert_eq!(names(dir.path()), ["state.json"]);
    #[cfg(unix)]
    assert_eq!(fs::metadata(&file).expect("exists").permissions().mode() & 0o777, 0o600);
}

#[test]
fn retries_a_rename_refused_for_a_moment() {
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("state.json");
    let slept = RefCell::new(Vec::new());
    let calls = RefCell::new(0);
    let rename = |from: &std::path::Path, to: &std::path::Path| {
        *calls.borrow_mut() += 1;
        match *calls.borrow() {
            1 => Err(busy(BUSY[0])),
            2 => Err(busy(BUSY[1])),
            _ => fs::rename(from, to),
        }
    };
    write_atomic_with(&file, b"saved", &rename, &|ms| slept.borrow_mut().push(ms)).expect("writes");
    assert_eq!(fs::read_to_string(&file).expect("reads"), "saved");
    assert_eq!(*slept.borrow(), [5, 10]);
    assert_eq!(names(dir.path()), ["state.json"]);
}

#[test]
fn gives_up_after_the_last_retry_and_removes_its_temp_file() {
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("state.json");
    let slept = RefCell::new(Vec::new());
    let error = write_atomic_with(&file, b"lost", &|_, _| Err(busy(BUSY[2])), &|ms| slept.borrow_mut().push(ms)).expect_err("gives up");
    assert_eq!(error.raw_os_error(), Some(BUSY[2]));
    assert_eq!(*slept.borrow(), [5, 10, 20, 40, 80]);
    assert!(names(dir.path()).is_empty());
}

#[test]
fn does_not_retry_other_errors() {
    let dir = tempfile::tempdir().expect("a folder");
    let calls = RefCell::new(0);
    let error = write_atomic_with(
        &dir.path().join("x"),
        b"x",
        &|_, _| {
            *calls.borrow_mut() += 1;
            Err(io::Error::from(ErrorKind::NotFound))
        },
        &|_| {},
    )
    .expect_err("fails");
    assert_eq!(error.kind(), ErrorKind::NotFound);
    assert_eq!(*calls.borrow(), 1);
    assert!(names(dir.path()).is_empty());
}

#[test]
fn write_if_changed_skips_equal_content_and_keeps_the_same_file() {
    let dir = tempfile::tempdir().expect("a folder");
    let file = dir.path().join("settings.json");
    assert!(write_if_changed(&file, b"{\"a\":1}").expect("writes"));
    let before = bk_base::os::stat(&file).expect("exists").ino();
    assert!(!write_if_changed(&file, b"{\"a\":1}").expect("skips"));
    assert_eq!(bk_base::os::stat(&file).expect("exists").ino(), before);
    assert!(write_if_changed(&file, b"{\"a\":2}").expect("writes"));
    assert_eq!(fs::read_to_string(&file).expect("reads"), "{\"a\":2}");
    assert_eq!(names(dir.path()), ["settings.json"]);
}

#[cfg(unix)]
#[test]
fn write_if_changed_replaces_a_symbolic_link_instead_of_reading_through_it() {
    let dir = tempfile::tempdir().expect("a folder");
    let target = dir.path().join("elsewhere");
    fs::write(&target, "same").expect("writes");
    let file = dir.path().join("link");
    std::os::unix::fs::symlink(&target, &file).expect("links");
    assert!(write_if_changed(&file, b"same").expect("writes"));
    assert!(fs::symlink_metadata(&file).expect("exists").is_file());
    assert_eq!(fs::read_to_string(&target).expect("reads"), "same");
}
