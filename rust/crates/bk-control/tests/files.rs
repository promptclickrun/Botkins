//! The three files the control side keeps: the agent identity, the config and the log. Each is
//! private to the person, written whole or not at all, and says in words what is wrong with it.

use std::sync::Arc;
use std::time::Duration;

use bk_base::json;
use bk_control::config::{load_config, save_config, with_setting};
use bk_control::identity::{AGENT_IDENTITY_FILE, AgentIdentity};
use bk_control::logs::{Log, Sinks};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// The mode of a file or folder. Windows has none: there what the folder gives it keeps it the person's own.
fn mode(path: &std::path::Path, meant: u32) -> u32 {
    #[cfg(unix)]
    {
        let _ = meant;
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(path).unwrap().permissions()) & 0o777
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        meant
    }
}

fn identity_in(folder: &std::path::Path) -> (AgentIdentity, Arc<Mutex<Vec<String>>>) {
    let said = Arc::new(Mutex::new(Vec::new()));
    let folder = folder.to_owned();
    let log = said.clone();
    (AgentIdentity::new(move || Some(folder.clone()), move |line| log.lock().push(line.to_owned())), said)
}

#[test]
fn the_agent_identity_is_written_privately_keeps_its_id_and_says_what_is_wrong() {
    let dir = tempfile::tempdir().unwrap();
    let (identity, said) = identity_in(dir.path());
    assert_eq!(identity.get().unwrap(), None);

    let first = identity.set(&json!({"name": "Scout", "role": "Research"})).unwrap();
    let id = first["agentId"].as_str().unwrap().to_owned();
    assert!(id.starts_with("agent_") && id.len() == "agent_".len() + 32, "{id}");
    let file = dir.path().join(AGENT_IDENTITY_FILE);
    assert_eq!(mode(&file, 0o600), 0o600);
    assert_eq!(identity.get().unwrap(), Some(first.clone()));

    // A rename keeps the role and the id; "" takes a field away.
    let renamed = identity.set(&json!({"name": "Scout 2"})).unwrap();
    assert_eq!(renamed, json!({"agentId": id, "name": "Scout 2", "role": "Research"}));
    let without = identity.set(&json!({"name": "Scout 2", "role": ""})).unwrap();
    assert_eq!(without, json!({"agentId": id, "name": "Scout 2"}));

    // A name is needed, and nothing besides the five fields.
    assert_eq!(identity.set(&json!({"role": "x"})).unwrap_err().code(), Some("BAD_ARGUMENT"));
    assert_eq!(identity.set(&json!({"name": "x", "agentId": "mine"})).unwrap_err().code(), Some("BAD_ARGUMENT"));

    // Clearing keeps the id: the same agent comes back.
    assert_eq!(identity.clear().unwrap(), None);
    assert_eq!(identity.get().unwrap(), None);
    assert_eq!(identity.set(&json!({"name": "Again"})).unwrap()["agentId"], json!(id));

    // A file that is not JSON is refused for a send, with the way out, and said once.
    std::fs::write(&file, "{not json").unwrap();
    for _ in 0..3 {
        let error = identity.get().unwrap_err();
        assert_eq!(error.code(), Some("IDENTITY_INVALID"));
        assert!(error.message().contains("--no-identity"), "{}", error.message());
    }
    assert_eq!(said.lock().len(), 1, "one line for one bad file: {:?}", said.lock());
}

#[test]
fn clearing_an_identity_that_has_no_id_worth_keeping_removes_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let (identity, _) = identity_in(dir.path());
    std::fs::write(dir.path().join(AGENT_IDENTITY_FILE), r#"{"name":"Old"}"#).unwrap();
    assert_eq!(identity.clear().unwrap(), None);
    assert!(!dir.path().join(AGENT_IDENTITY_FILE).exists());
}

#[test]
fn the_config_is_saved_whole_and_privately_and_a_bad_file_is_refused_with_its_problems() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("data").join("config.json");
    // No file: the defaults.
    let defaults = load_config(&file).unwrap();
    assert_eq!(defaults["link"]["port"], json!(47610));

    let changed = with_setting(&defaults, "link.port", json!(48000)).unwrap();
    save_config(&file, &changed).unwrap();
    assert_eq!(mode(&file, 0o600), 0o600);
    assert_eq!(mode(file.parent().unwrap(), 0o700), 0o700);
    assert!(std::fs::read_to_string(&file).unwrap().ends_with("}\n"));
    assert_eq!(load_config(&file).unwrap()["link"]["port"], json!(48000));

    // A port that is not one is refused before anything is written.
    assert!(with_setting(&defaults, "link.port", json!("soon")).is_err());

    std::fs::write(&file, "nope").unwrap();
    let unusable = load_config(&file).unwrap_err();
    assert!(unusable.message.starts_with("The config file ") && unusable.message.contains("is not JSON"), "{}", unusable.message);
    std::fs::write(&file, r#"{"link": {"port": 0}}"#).unwrap();
    let unusable = load_config(&file).unwrap_err();
    assert!(!unusable.problems.is_empty());
    assert!(unusable.message.contains("has a problem") || unusable.message.contains("problems"), "{}", unusable.message);
}

#[test]
fn the_log_keeps_lines_hides_credentials_and_hands_out_what_is_new() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("logs").join("botkins.log");
    let log = Log::new(Sinks { file: Some(file.clone()), out: None }, 3, "info");
    for number in 1..=5 {
        log.info(&format!("line {number}"));
    }
    log.info("signed in with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 today");
    log.debug("too quiet to be said");
    let read = log.read(0, None);
    assert_eq!(read.entries.len(), 3, "only the last 3 are kept");
    assert_eq!(read.next, 6);
    let text = read.entries.iter().map(|entry| entry["text"].as_str().unwrap().to_owned()).collect::<Vec<_>>().join("\n");
    assert!(text.contains("[hidden]") && !text.contains("sk-ant-api03"), "{text}");
    assert_eq!(log.read(5, None).entries.len(), 1);
    assert_eq!(log.read(0, Some(1)).entries.len(), 1);
    assert_eq!(log.read(0, Some(0)).entries.len(), 0);

    let on_disk = std::fs::read_to_string(&file).unwrap();
    assert!(on_disk.contains("line 1") && !on_disk.contains("sk-ant-api03") && !on_disk.contains("too quiet"), "{on_disk}");
    assert_eq!(mode(&file, 0o600), 0o600);

    log.set_level("debug");
    log.debug("now it is said");
    assert!(std::fs::read_to_string(&file).unwrap().contains("now it is said"));
}

#[test]
fn the_log_file_turns_over_when_it_is_large_and_waiting_for_news_ends_on_news_or_a_hang_up() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("botkins.log");
    std::fs::write(&file, vec![b'x'; 5 * 1024 * 1024 + 10]).unwrap();
    let log = Log::new(Sinks { file: Some(file.clone()), out: None }, 10, "info");
    log.info("the first line of a new file");
    assert!(dir.path().join("botkins.log.1").exists(), "the old file is kept as .1");
    assert!(std::fs::read_to_string(&file).unwrap().starts_with(|c: char| c.is_ascii_digit()), "the new file starts with a time");
    assert!(std::fs::metadata(&file).unwrap().len() < 200);

    let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
    runtime.block_on(async {
        let gone = CancellationToken::new();
        // Nothing new: the wait ends when its time has passed, with nothing.
        let quiet = log.wait(log.read(0, None).next, Duration::from_millis(50), &gone).await;
        assert!(quiet.entries.is_empty());
        // A caller that has gone is not waited for.
        gone.cancel();
        let started = std::time::Instant::now();
        let after = log.read(0, None).next;
        let _ = log.wait(after, Duration::from_secs(30), &gone).await;
        assert!(started.elapsed() < Duration::from_secs(5));
    });
}
