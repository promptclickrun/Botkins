set -eo pipefail
cargo fmt --all --check
cargo clippy --locked -p bk-service --all-targets -- -D warnings
cargo test --locked -p bk-service --no-fail-fast 2>&1 | grep -E "test result|FAILED|panicked|^error"
