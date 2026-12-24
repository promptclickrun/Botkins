//! Announces this computer on the local network, so that a phone finds it without an address being
//! typed. How that is done, and when it is tried again, is `bk-fleet`'s.
//!
//! The system's helper (`dns-sd`) ends with this process however that ends: a helper that lived on
//! would keep a port in every phone's list that nobody answers.

use std::sync::Arc;

use bk_fleet::nearby::{Announce, Launcher, Nearby, NearbyOptions, Process, ProcessEvents, ShellLauncher};
use bk_proto::edge;

/// Starts the helper beside a shell that waits for the end of a pipe this process holds.
struct Watched;

impl Launcher for Watched {
    fn launch(&self, file: &str, args: &[String], events: ProcessEvents) -> Result<Arc<dyn Process>, String> {
        const WATCH: &str = r#"exec 3<&0; (read -r _ <&3; kill $$ 2>/dev/null) & exec "$@" 3<&-"#;
        let watched = ["-c", WATCH, "sh", file].into_iter().map(str::to_owned).chain(args.iter().cloned());
        ShellLauncher.launch("/bin/sh", &watched.collect::<Vec<_>>(), events)
    }
}

/// The announcer of this process. `changed` is told how the announcement stands, in a word.
pub fn announcer(changed: impl Fn(&'static str) + Send + Sync + 'static) -> Arc<Nearby> {
    Arc::new_cyclic(|me: &std::sync::Weak<Nearby>| {
        let me = me.clone();
        let changed = Arc::new(move || {
            if let Some(nearby) = me.upgrade() {
                changed(nearby.state().word());
            }
        });
        Nearby::new(NearbyOptions { launcher: Arc::new(Watched), changed, ..NearbyOptions::default() })
    })
}

/// What is announced while the computer listens on this port.
pub fn of(announce: Option<&edge::Announce>, port: u16) -> Announce {
    announce.map_or_else(Announce::off, |what| Announce::new(&what.name, port, &what.server_id))
}
