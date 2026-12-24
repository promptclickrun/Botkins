//! The programs that the engine's shell and a provider's tools start through (`compute/shell.mjs`,
//! `node.mjs`, `provider.mjs`). One executable has all of them as subcommands: `guard`, `shell`,
//! `node` and `provider`. The scripts of [`crate::launch`] run it.

use crate::launch::Helper;

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix::scripted;

/// Runs the subcommand `args` names and answers the exit code.
pub fn main(helper: Helper, args: Vec<String>) -> i32 {
    let Some((name, rest)) = args.split_first() else {
        eprintln!("Usage: bk-exec guard | shell <dir> <shell> [args…] | node <bin> [args…] | provider <dir> <bin> <name> [args…]");
        return 2;
    };
    if name == "guard" {
        return crate::guard::main(rest);
    }
    scripted(helper, name, rest)
}

/// Windows has none of the scripts of [`crate::launch`]: a command there starts with the shell it names.
#[cfg(not(unix))]
fn scripted(_helper: Helper, _name: &str, _args: &[String]) -> i32 {
    eprintln!("Unknown subcommand.");
    2
}
