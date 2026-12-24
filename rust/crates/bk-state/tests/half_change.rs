//! A change of the state that a panic cuts off ends the process, and leaves nothing half on disk.
//!
//! The process that ends is a child of the test: the test runs itself again, with the folder named in
//! the environment, and the child is the one that panics.

use std::{path::Path, process::Command};

use bk_state::{Chat, Options, Store};

const FOLDER: &str = "BK_HALF_CHANGE_FOLDER";
const CHILD: &str = "the_process_that_is_cut_off";
/// How a process that aborted is told of: by the signal where there are signals, and on Windows by the code of a fail-fast.
fn aborted(status: std::process::ExitStatus) -> bool {
    #[cfg(unix)]
    return std::os::unix::process::ExitStatusExt::signal(&status) == Some(6);
    #[cfg(windows)]
    return status.code() == Some(0xC000_0409_u32 as i32);
}

fn title(store: &Store, id: &str) -> Option<String> {
    store.read().chat(id).and_then(|chat| chat.title.clone())
}

/// What the child does. Run alone it does nothing: only the test below gives it a folder.
#[test]
fn the_process_that_is_cut_off() {
    let Some(folder) = std::env::var_os(FOLDER) else { return };
    let store = Store::open(Path::new(&folder), Options::default()).unwrap();
    bk_state::end_on_a_half_change();
    let mut state = store.write();
    state.chat_mut("whole").unwrap().title = Some("half".into());
    state.add_chat(Chat { id: "half".into(), bot_id: "ada".into(), ..Chat::default() });
    // The panic goes through the guard: what is in memory is half of what was meant.
    panic!("cut off in the middle of a change");
}

#[tokio::test]
async fn a_cut_off_change_ends_the_process_and_nothing_of_it_is_saved() {
    let folder = tempfile::tempdir().unwrap();
    let store = Store::open(folder.path(), Options::default()).unwrap();
    store.write().add_chat(Chat { id: "whole".into(), bot_id: "ada".into(), title: Some("Whole".into()), ..Chat::default() });
    store.flush().await.unwrap();
    store.stop().await.unwrap();
    drop(store);

    let ended =
        Command::new(std::env::current_exe().unwrap()).args(["--exact", CHILD, "--nocapture", "--test-threads=1"]).env(FOLDER, folder.path()).output().unwrap();
    let said = String::from_utf8_lossy(&ended.stderr);
    assert!(aborted(ended.status), "the process was ended, not just a thread: {:?} {said}", ended.status);
    assert!(said.contains("A change of the state was cut off"), "{said}");

    let store = Store::open(folder.path(), Options::default()).unwrap();
    assert_eq!(title(&store, "whole").as_deref(), Some("Whole"), "the last whole change is what comes back");
    assert!(title(&store, "half").is_none() && store.read().chat("half").is_none(), "no row of the half change");
}

#[test]
fn without_the_rule_a_panic_stays_a_panic() {
    // The rule is for the process that has the state: a test that panics in a change only fails.
    let folder = tempfile::tempdir().unwrap();
    let store = Store::open(folder.path(), Options::default()).unwrap();
    let cut = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut state = store.write();
        state.add_chat(Chat { id: "a".into(), bot_id: "ada".into(), ..Chat::default() });
        panic!("cut off");
    }));
    assert!(cut.is_err());
    // And the state is free again.
    assert!(store.read().chat("a").is_some());
}
