set -x
cargo fmt --all --check; F=$?
cargo clippy -q -p bk-credentials -p bk-secure --all-targets -- -D warnings; C=$?
cargo test -q -p bk-credentials -p bk-secure; T=$?
cat > /tmp/r.patch <<'PATCH'
diff --git a/rust/crates/bk-credentials/src/grants.rs b/rust/crates/bk-credentials/src/grants.rs
index c7f3609a3..51b1368bc 100644
--- a/rust/crates/bk-credentials/src/grants.rs
+++ b/rust/crates/bk-credentials/src/grants.rs
@@ -543,15 +543,17 @@ impl CredentialGrants {
     }
 
     /// The saved deny of this bot and credential for running `file` with the value in `env_var`,
-    /// whatever the file held when it was saved.
-    pub fn denied_file(&mut self, bot_id: &str, credential_id: &str, file: &str, env_var: &str) -> Result<Option<Value>> {
+    /// whatever the file held when it was saved. The later choice counts: a deny is over once the same
+    /// file was allowed after it, or `allowed` was, the choice that allows this very use. Until 0.18.3 a
+    /// changed file was asked about again after a deny, so both can be there.
+    pub fn denied_file(&mut self, bot_id: &str, credential_id: &str, file: &str, env_var: &str, allowed: &Value) -> Result<Option<Value>> {
         self.prune_expired()?;
-        let denies = |grant: &&Value| {
-            grant.text("level") == Some("deny")
-                && is_command_of(grant, bot_id, credential_id)
-                && file_of(grant, env_var).is_some_and(|held| held == file || same_file(held, file))
-        };
-        Ok(self.grants.iter().find(denies).cloned())
+        let runs_it =
+            |grant: &&Value| is_command_of(grant, bot_id, credential_id) && file_of(grant, env_var).is_some_and(|held| held == file || same_file(held, file));
+        let allows = |grant: &&Value| matches!(grant.text("level"), Some("always" | "today"));
+        let saved = |grant: &Value| grant.at("updatedAt").as_f64().unwrap_or(0.0);
+        let last_allowed = self.grants.iter().filter(allows).filter(runs_it).chain([allowed]).map(saved).fold(0.0, f64::max);
+        Ok(self.grants.iter().filter(|grant| grant.text("level") == Some("deny") && saved(grant) >= last_allowed).find(runs_it).cloned())
     }
 
     /// Whether the file and variable of `input` (a choice about to be saved) have been allowed, and no
diff --git a/rust/crates/bk-secure/src/coverage.rs b/rust/crates/bk-secure/src/coverage.rs
index 81eec7fae..27c2b3645 100644
--- a/rust/crates/bk-secure/src/coverage.rs
+++ b/rust/crates/bk-secure/src/coverage.rs
@@ -8,7 +8,8 @@
 //! the page's origin.
 //!
 //! A newer choice that differs from an older one only in what the file holds replaces it. A deny
-//! holds whatever the file holds later, and stops any command that runs the file.
+//! holds whatever the file holds later, and stops any command that runs the file, until the file is
+//! allowed again.
 //!
 //! The choices of older versions (one origin and one operation, or one exact command) keep working:
 //! their keys are looked up first.
diff --git a/rust/crates/bk-secure/src/credential.rs b/rust/crates/bk-secure/src/credential.rs
index d76d8ac23..98da085dc 100644
--- a/rust/crates/bk-secure/src/credential.rs
+++ b/rust/crates/bk-secure/src/credential.rs
@@ -586,7 +586,7 @@ pub(crate) async fn use_credential(ctx: Ctx, args: Value) -> Result<Answer> {
             let asked = json!({"botId": f.bot_id, "credentialId": entry_id, "destination": pinned, "operation": grant_op, "isOwnerPrivateChat": owner_private});
             let mut decision = grants.check_with(&asked, &covered.also)?;
             for file in &covered.runs {
-                if let Some(grant) = grants.denied_file(&f.bot_id, &entry_id, file, &variable)? {
+                if let Some(grant) = grants.denied_file(&f.bot_id, &entry_id, file, &variable, decision.at("grant"))? {
                     decision = json!({"allowed": false, "level": "deny", "grant": grant});
                 }
             }
PATCH
(cd .. && git apply -R /tmp/r.patch) || exit 9
cargo test -q -p bk-secure --test credential_choices > /tmp/old.txt 2>&1; grep -E '^test .*FAILED|^    a_|panicked|test result' /tmp/old.txt | sed 's/^/OLD /'
echo "fmt $F clippy $C tests $T"
[ $((F + C + T)) = 0 ] && grep -q 'a_script_allowed_after_its_deny_in_0_18_3_stays_allowed' /tmp/old.txt
