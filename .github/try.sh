bad=0
cargo clippy --locked --no-deps -p bk-linkhost -p bk-gate --all-targets -- -D warnings || bad=1
cargo test --locked -p bk-linkhost -p bk-gate --no-fail-fast || bad=1
cargo test --locked -p bk-host --test roles || bad=1
for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do cargo test -q --locked -p bk-host --test roles > one.txt 2>&1 || { bad=1; echo "roles, turn $n failed"; grep -A3 'panicked at' one.txt; }; done
cat > ../r.patch <<'PATCH'
diff --git a/rust/crates/bk-gate/src/gate.rs b/rust/crates/bk-gate/src/gate.rs
index 986f2200a..414b0a4be 100644
--- a/rust/crates/bk-gate/src/gate.rs
+++ b/rust/crates/bk-gate/src/gate.rs
@@ -727,6 +727,9 @@ impl Gate {
         loop {
             let mut again = false;
             if self.edge.is_here() {
+                // In this order: what listens now was either saved as on before, or is still being turned on.
+                let listens = self.edge.listens().is_some();
+                let opening = self.link.is_opening();
                 match self.wanted() {
                     Some(wanted) => {
                         // Moved by a free port that was found before.
@@ -739,7 +742,7 @@ impl Gate {
                             again = true;
                         }
                     }
-                    None if self.edge.listens().is_some() => {
+                    None if listens && !opening => {
                         self.edge.quiet().await;
                         self.end_everybody();
                         self.link.status_changed();
diff --git a/rust/crates/bk-linkhost/src/devices.rs b/rust/crates/bk-linkhost/src/devices.rs
index b66b5b437..233271ee4 100644
--- a/rust/crates/bk-linkhost/src/devices.rs
+++ b/rust/crates/bk-linkhost/src/devices.rs
@@ -14,7 +14,7 @@ use bk_relay::{feature::Seams, relay::wire::clean_relay_url};
 use bk_team::relay_key::room_of;
 
 use crate::{
-    host::{LinkEvent, LinkHost},
+    host::{LinkEvent, LinkHost, Opening},
     store::SCREEN_MODES,
 };
 
@@ -525,6 +525,7 @@ impl LinkHost {
             refuse!("This computer's phone link can't be opened here.");
         }
         if on {
+            let _opening = Opening::begin(self);
             self.edge().open().await?;
             self.store.change(|data| data.enabled = true)?;
         } else {
diff --git a/rust/crates/bk-linkhost/src/host.rs b/rust/crates/bk-linkhost/src/host.rs
index 02e0e55c3..d64b02a17 100644
--- a/rust/crates/bk-linkhost/src/host.rs
+++ b/rust/crates/bk-linkhost/src/host.rs
@@ -2,7 +2,7 @@
 
 use std::sync::{
     Arc, OnceLock, Weak,
-    atomic::{AtomicBool, AtomicU64, Ordering},
+    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
 };
 
 use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, now_ms};
@@ -130,11 +130,31 @@ pub struct LinkHost {
     team_rev: AtomicU64,
     /// Whatever is saved, this host does not use the relay.
     away: AtomicBool,
+    /// How many are turning phone access on right now.
+    opening: AtomicUsize,
     pub(crate) team_memory: TeamMemory,
     pub(crate) profile_memory: ProfileMemory,
     pub(crate) space_memory: SpaceMemory,
 }
 
+/// Phone access while it is being turned on. It listens before it is saved as on, and whoever keeps the listener as
+/// the settings say would turn it off again in between. When this is over, however it ended, that is looked at anew.
+pub(crate) struct Opening<'a>(&'a LinkHost);
+
+impl<'a> Opening<'a> {
+    pub(crate) fn begin(host: &'a LinkHost) -> Self {
+        host.opening.fetch_add(1, Ordering::SeqCst);
+        Self(host)
+    }
+}
+
+impl Drop for Opening<'_> {
+    fn drop(&mut self) {
+        self.0.opening.fetch_sub(1, Ordering::SeqCst);
+        self.0.edge().configure();
+    }
+}
+
 impl LinkHost {
     pub fn new(ws: &Arc<Workspace>, store: LinkStore) -> Arc<Self> {
         let me = Arc::new(Self {
@@ -147,6 +167,7 @@ impl LinkHost {
             hearing: Mutex::default(),
             team_rev: AtomicU64::new(0),
             away: AtomicBool::new(true),
+            opening: AtomicUsize::new(0),
             team_memory: TeamMemory::default(),
             profile_memory: ProfileMemory::default(),
             space_memory: SpaceMemory::default(),
@@ -160,6 +181,11 @@ impl LinkHost {
         self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))
     }
 
+    /// Whether phone access is being turned on: it may listen already, with nothing saved yet.
+    pub fn is_opening(&self) -> bool {
+        self.opening.load(Ordering::SeqCst) > 0
+    }
+
     /// Keeps this host off the relay, whatever is saved: a trial run is not to meet anybody there.
     pub fn stay_off_the_relay(&self) {
         self.away.store(false, Ordering::Relaxed);
PATCH
(cd .. && git apply -R r.patch) || exit 9
echo "=== without the change"
cargo test --locked -p bk-gate --test edge phone_access_that > old.txt 2>&1; grep -E '^test |panicked|quiet|turned off' -A2 old.txt | head -24
[ $(grep -c '^test phone_access_that.*FAILED' old.txt) = 2 ] || { echo "not both fail without the change"; bad=1; }
exit $bad
