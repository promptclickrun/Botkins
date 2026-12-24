set -e
cargo fmt --all --check
cargo clippy --locked -p bk-codex --all-targets -- -D warnings
cargo test --locked --no-fail-fast -p bk-codex
cargo test --locked --no-fail-fast -p bk-codex --test codex
cargo test --locked --no-fail-fast -p bk-codex --test codex
