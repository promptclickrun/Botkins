set -e
cargo fmt --all --check
cargo clippy -p bk-codex --all-targets --locked -- -D warnings
cargo test -p bk-codex --locked --no-fail-fast
