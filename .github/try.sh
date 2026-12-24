set -eo pipefail
cargo metadata --locked --format-version 1 > /dev/null
if [ "$RUNNER_OS" = Linux ]; then
  cargo fmt --all --check
  cargo clippy -p bk-care -p bk-service --all-targets -- -D warnings
  cargo test -p bk-care -p bk-service --no-fail-fast 2>&1 | grep -E "test result|FAILED|panicked|^error|certificate"
else
  cargo clippy -p bk-care --all-targets -- -D warnings
fi
