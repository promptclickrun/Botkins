set -o pipefail
status=0
cargo fmt --all --check || status=1
(cd crates/bk-service && node tests/generate.mjs > /dev/null 2>&1) || echo "not recorded"
cargo clippy --locked -p bk-service --all-targets -- -D warnings 2>&1 | tail -5 || status=1
cargo test --locked --no-fail-fast -p bk-service 2>&1 | grep -E "^test |test result|panicked|left:|right:|^error" -A2 | grep -E "FAIL|panicked|left|right|^error|test result|an_update|launch_job" | head -60 || status=1
exit $status
