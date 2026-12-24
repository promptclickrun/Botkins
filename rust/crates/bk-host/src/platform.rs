//! What the host's processes ask of the system they run on: how a child and all it started are
//! asked to end and ended, how a process learns that who started it is gone, and what a person or
//! the system says to make it end. Each system has the same names.

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::*;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::*;
