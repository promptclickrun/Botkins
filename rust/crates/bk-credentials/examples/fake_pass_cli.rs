//! Stands in for `pass-cli` in the Proton Pass tests on Windows, where a script can't be run as a program. It runs
//! `tests/fake-pass-cli.js` with Node and ends as that ends. A test copies it to `pass-cli.exe` and writes `pass-cli.run`
//! beside it: the path of Node on the first line, of the script on the second.

fn main() -> std::io::Result<()> {
    let run = std::fs::read_to_string(std::env::current_exe()?.with_extension("run"))?;
    let (node, script) = run.split_once('\n').ok_or_else(|| std::io::Error::other("pass-cli.run names no script"))?;
    // A sign-in that is cancelled ends this program. Node has to end with it, or it would hold the output open.
    #[cfg(windows)]
    let job = {
        let job = bk_base::os::Job::new()?;
        job.add_own()?;
        job
    };
    let status = std::process::Command::new(node).arg(script).args(std::env::args_os().skip(1)).status()?;
    #[cfg(windows)]
    job.release()?;
    std::process::exit(status.code().unwrap_or(1))
}
