//! Botkins without a window: installed as a service (systemd for the system or the user, launchd on
//! a Mac), kept alive, updated, and signed in from a terminal.
//!
//! Follows `desktop/desktop/terminal/{units,manager,updates,update-install,host-watchdog,reach,
//! signin,serve,desktop-policy,desktop-provision,managed-desktop}.mjs` and
//! `desktop/desktop/linux-service/botkins-update-helper.mjs`. The unit files keep their names, users,
//! folders, hardening, environment and restart rules; only the command line of the program changes.

//!
//! There is no service on Windows, as in JavaScript: the modules that install, run and update one
//! are for macOS and Linux only.

#[cfg(unix)]
pub mod archive;
#[cfg(unix)]
pub mod desktop;
#[cfg(unix)]
pub mod fsx;
#[cfg(unix)]
pub mod helper;
#[cfg(unix)]
pub mod install;
#[cfg(unix)]
pub mod manager;
pub mod reach;
#[cfg(unix)]
pub mod release;
#[cfg(unix)]
pub mod rights;
#[cfg(unix)]
pub mod serve;
pub mod shown;
pub mod signin;
pub mod tools;
pub mod units;
#[cfg(unix)]
pub mod updates;
#[cfg(unix)]
pub mod watchdog;

/// A future that is waited for somewhere else.
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
