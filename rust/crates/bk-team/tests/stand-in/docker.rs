//! `docker.exe` for the isolation tests on Windows, which runs only a real program there: it hands its arguments to
//! fake-docker.mjs, as the shell script does elsewhere. The lines of `station.txt` beside it are the file the
//! arguments go to, the mode and the script.

use std::{
    env, fs,
    process::{Command, exit},
};

fn main() {
    let station = env::current_exe().expect("its own path").with_file_name("station.txt");
    let text = fs::read_to_string(station).expect("the station");
    let [log, mode, script] = text.lines().collect::<Vec<_>>()[..] else { panic!("three lines") };
    let status = Command::new("node").arg(script).args(env::args_os().skip(1)).env("FAKE_ARGS", log).env("FAKE_MODE", mode).status().expect("node");
    exit(status.code().unwrap_or(1));
}
