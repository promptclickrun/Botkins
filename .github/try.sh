set -uo pipefail
BAD=0
cargo fmt -p bk-plans -- --check || BAD=1
cargo clippy --locked -p bk-plans --all-targets -- -D warnings || BAD=1
cargo test --locked -p bk-plans > /tmp/all 2>&1; echo "bk-plans: $?"; grep -E '^test .*FAILED|panicked|^test result|^error' /tmp/all
cargo test --locked -p bk-plans --test calls || BAD=1
R=crates/bk-plans/src/registry.rs; L=crates/bk-plans/src/plans.rs; cp $R /tmp/registry.rs; cp $L /tmp/plans.rs
red() { echo "== red: $1"; cmp -s $R /tmp/registry.rs && cmp -s $L /tmp/plans.rs && { echo "NOTHING CHANGED"; BAD=1; }; cargo test --locked -p bk-plans --test calls > /tmp/red 2>&1; grep -E '^test .*FAILED|^error|panicked' /tmp/red || { echo "STILL GREEN"; BAD=1; }; cp /tmp/registry.rs $R; cp /tmp/plans.rs $L; }
sed -i 's/(slot.time, slot.loading) = (0, None);/(slot.time, slot.loading, slot.value) = (0, None, None);/' $R; red "asked again forgets what is known"
sed -i 's/&& (entry.is_loading()/\&\& (entry.loading.is_some()/' $R; red "a request that ended with no answer is waited for for ever"
sed -i 's/!away {/(status.truthy("enabled") \&\& status.truthy("connected")) {/' $L; red "something missing counts as signed out"
sed -i 's/Some(Ok(value)) => (self.value, self.error, self.loading) = (Some(value), None, None),/Some(Ok(_)) => (self.value, self.error, self.loading) = (None, None, None),/' $R; red "the answer that was waited for is lost"
exit $BAD
