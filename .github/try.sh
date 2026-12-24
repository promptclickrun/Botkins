set -e
cargo fmt --all --check
cargo clippy --locked -p bk-memory --all-targets -- -D warnings
cargo test --locked --no-fail-fast -p bk-memory
