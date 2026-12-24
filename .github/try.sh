set -e
cargo fmt --all --check
cargo clippy -p bk-acp --all-targets --locked -- -D warnings
cargo test -p bk-acp --locked --no-fail-fast
