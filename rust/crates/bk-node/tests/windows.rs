//! What the node host must do on Windows: programs are found and started the Windows way, and a path written with
//! backslashes and drive letters stays in the folder that was shared. The program that is run is this test itself, which
//! does what `BK_ACT` says.
#![cfg(windows)]

mod common;

use std::{fs, io::Write as _, time::Duration};

use bk_base::{Json, JsonMut, Value, json};
use bk_node::exec::MAX_OUTPUT_BYTES;
use common::{Rig, text};

/// Not a test: what a command of these tests does once it has started.
#[test]
fn the_program_that_a_command_runs() {
    let Ok(act) = std::env::var("BK_ACT") else { return };
    match act.as_str() {
        "say" => {
            println!("said:{}", std::env::var("BK_SAY").unwrap_or_default());
            println!("here:{}", std::env::current_dir().expect("a folder").display());
            eprintln!("complaint");
            std::io::stdout().flush().expect("written");
            std::process::exit(3);
        }
        "loud" => {
            std::io::stdout().write_all(&vec![b'x'; 2 * MAX_OUTPUT_BYTES]).expect("written");
            std::process::exit(0);
        }
        "sleep" => std::thread::sleep(Duration::from_secs(120)),
        other => panic!("{other}"),
    }
}

fn command(rig: &Rig, act: &str, more: Value) -> Value {
    let me = std::env::current_exe().expect("this program").to_string_lossy().into_owned();
    let mut params = json!({"argv": [me, "--exact", "the_program_that_a_command_runs", "--nocapture"], "cwd": rig.root, "env": {"BK_ACT": act}});
    for (key, value) in more.as_object().into_iter().flatten() {
        match (key.as_str(), value) {
            ("env", Value::Object(env)) => env.iter().for_each(|(name, value)| params["env"][name.as_str()] = value.clone()),
            _ => params.put(key, value.clone()),
        }
    }
    json!({"params": params})
}

fn ready() -> Rig {
    let rig = Rig::new();
    rig.ready();
    rig
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approved_program_runs_in_its_folder_and_its_output_comes_back() {
    let rig = ready();
    let done = rig.run("system.run", 1, command(&rig, "say", json!({"env": {"BK_SAY": "olá"}}))).await;
    let result = done.at("result");
    assert!(result.text("stdout").is_some_and(|said| said.contains("said:olá")), "{done}");
    assert!(result.text("stdout").is_some_and(|said| said.contains(&format!("here:{}", rig.root))), "{done}");
    assert!(result.text("stderr").is_some_and(|said| said.contains("complaint")), "{done}");
    assert_eq!(result.at("exitCode"), &json!(3), "{done}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn output_is_cut_at_the_limit_and_a_command_that_takes_too_long_is_ended() {
    let rig = ready();
    rig.host.set_exec_mode("full").expect("mode");
    let done = rig.run("system.run", 1, command(&rig, "loud", json!({}))).await;
    assert_eq!(done.at("result").text("stdout").map(str::len), Some(MAX_OUTPUT_BYTES), "{}", done.text("status").unwrap_or_default());
    assert_eq!(done.at("result").at("stdoutTruncated"), &json!(true));

    let begun = std::time::Instant::now();
    let done = rig.run("system.run", 2, command(&rig, "sleep", json!({"timeoutMs": 1500}))).await;
    assert!(begun.elapsed() < Duration::from_secs(60), "{done}");
    assert_eq!(done.at("result").at("timedOut"), &json!(true), "{done}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_is_found_by_its_name_alone_as_windows_finds_it() {
    let rig = ready();
    let found = rig.run("system.which", 1, json!({"params": {"names": ["cmd", "no-such-program"]}})).await;
    let found = found.at("result").at("found");
    assert!(found.text("cmd").is_some_and(|path| path.to_ascii_lowercase().ends_with(r"\system32\cmd.exe")), "{found}");
    assert!(found.at("no-such-program").is_null(), "{found}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_windows_path_never_leaves_its_scope() {
    let rig = ready();
    let secret = fs::read_to_string(rig.path("outside/secret.txt")).expect("secret");
    let outside = format!(r"{}\outside\secret.txt", rig.root);
    let slashed = rig.path("outside/secret.txt");
    // Above the folder by either separator, the whole path, another drive and another computer.
    for path in [
        r"..\outside\secret.txt",
        r"docs\..\..\outside\secret.txt",
        "docs/../../outside/secret.txt",
        &outside,
        &slashed,
        r"D:\secret.txt",
        r"\\server\share\secret.txt",
    ] {
        let refused = rig.ask("fs.read", 1, json!({"resourceId": "proj-1", "params": {"path": path}})).await;
        assert!(refused.is_err(), "{path}: {refused:?}");
    }
    // What is inside is read and written by either separator.
    let read = rig.run("fs.read", 2, json!({"resourceId": "proj-1", "params": {"path": r"docs\notes.txt"}})).await;
    assert!(text(&read).contains("notes"), "{read}");
    let written = rig.run("fs.write", 3, json!({"resourceId": "proj-1", "params": {"path": r"docs\new.txt", "content": "fresh"}})).await;
    assert_eq!(written.text("status"), Some("completed"), "{written}");
    assert_eq!(fs::read_to_string(rig.path(r"proj\docs\new.txt")).expect("written"), "fresh");
    assert_eq!(fs::read_to_string(rig.path("outside/secret.txt")).expect("secret"), secret);
}
