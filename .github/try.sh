set -eo pipefail
cargo metadata --format-version 1 > /dev/null
echo LOCKDIFF-BEGIN; git diff Cargo.lock; echo LOCKDIFF-END
cargo fmt --all --check
cargo clippy -p bk-trust --all-targets -- -D warnings
cargo test -p bk-trust 2>&1 | grep -E "test result|FAILED|panicked|^error|left:|right:"
