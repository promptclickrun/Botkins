//! The comparisons with the JavaScript command line: the same command lines and keys against the same scripted service, and
//! what a terminal is given when every text in the answers tries to take it. They take minutes and need Node 22 or later
//! (`BOTKINS_NODE`, or `node` on the path), python3 and `desktop/`, so they run only when asked for:
//!
//! ```text
//! cargo test -p bk-cli --test javascript -- --ignored
//! ```

use std::process::Command;

fn script(name: &str, options: &[&str]) {
    let node = std::env::var_os("BOTKINS_NODE").unwrap_or_else(|| "node".into());
    let status = Command::new(node)
        .arg(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join(name))
        .args(["--bin", env!("CARGO_BIN_EXE_botkins")])
        .args(options)
        .status()
        .expect("Node starts");
    assert!(status.success(), "{name} {options:?} found differences");
}

#[test]
#[ignore = "takes minutes; needs Node and python3"]
fn every_command_does_what_the_javascript_one_does() {
    script("parity.mjs", &[]);
}

#[test]
#[ignore = "takes minutes; needs Node and python3"]
fn no_command_lets_a_text_take_the_terminal() {
    script("parity.mjs", &["--hostile"]);
}

#[test]
#[ignore = "takes minutes; needs Node and python3"]
fn the_dashboard_shows_what_the_javascript_one_shows() {
    script("tui-parity.mjs", &[]);
}

#[test]
#[ignore = "takes minutes; needs Node and macOS"]
fn the_service_and_workspace_commands_do_what_the_javascript_ones_do() {
    script("system-parity.mjs", &[]);
}
