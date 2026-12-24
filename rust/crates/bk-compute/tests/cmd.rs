//! A line for `cmd.exe` reaches it as it was written, through the guard: a job's setup commands go this way. (What
//! `supervise.rs` covers is Unix only.)
#![cfg(windows)]

use bk_compute::{Compute, Helper, Options, Supervise, supervised_run};

#[tokio::test(flavor = "multi_thread")]
async fn a_command_with_quotes_reaches_cmd_as_it_was_written() {
    let dir = tempfile::tempdir().expect("a folder");
    let options = Options { helper: Helper::new(env!("CARGO_BIN_EXE_bk-exec"), Vec::new()), ..Options::default() };
    let compute = Compute::open(dir.path(), options).expect("opens");
    let args = ["/d", "/s", "/c", r#"echo "a b""#].map(String::from);
    let ran = supervised_run(&compute, "cmd.exe", &args, Supervise::default()).await.expect("runs");
    assert_eq!((ran.outcome.code, ran.stdout.trim()), (Some(0), r#""a b""#), "{}", ran.stderr);
    compute.close();
}
