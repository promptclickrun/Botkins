set -e; cd crates/bk-memory
node tests/same.mjs /tmp/same & cargo test --release --locked -p bk-memory --test cost --no-run; wait
sha256sum /tmp/same/texts.jsonl
BOTKINS_SAME_DIR=/tmp/same cargo test --release --locked -p bk-memory --test cost -- --ignored --nocapture the_guard | grep '^Rust'
sha256sum /tmp/same/*.jsonl
node tests/same.mjs /tmp/same compare javascript rust
