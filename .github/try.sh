set -euo pipefail
cargo fmt -p bk-care -p bk-host -- --check
cargo clippy -p bk-care --all-targets --locked -- -D warnings
cargo test --locked -p bk-care --lib --test preview --test updates --test moved --test care 2>&1 | tail -120
# Without the look at the next start the new test must be red.
cp crates/bk-care/src/updates.rs /tmp/kept.rs
sed -i 's/^        this\.as_it_was();$//' crates/bk-care/src/updates.rs
if cargo test --locked -p bk-care --test preview > /tmp/red.txt 2>&1; then echo "NOT RED"; exit 1; fi
grep -E '^test .*(going_back|went_back|automatic)|panicked' /tmp/red.txt
grep -q 'a_going_back_that_fails_before_or_after_the_restart_leaves_automatic_updates_on ... FAILED' /tmp/red.txt
cp /tmp/kept.rs crates/bk-care/src/updates.rs
