//! The `botkins` program.

fn main() {
    // A reader that goes away (`botkins … | head`) ends this program quietly, as it does any other.
    // SAFETY: restores the default action of SIGPIPE, which Rust's start-up turned off.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
    let argv: Vec<String> = std::env::args_os().skip(1).map(|word| word.to_string_lossy().into_owned()).collect();
    let code = bk_cli::run(&argv, bk_cli::Io::real());
    std::process::exit(code);
}
