set -e
cargo fmt --all --check
cargo clippy --locked -p bk-computer -p bk-secure --all-targets -- -D warnings
cargo test --locked --no-fail-fast -p bk-computer -p bk-secure
