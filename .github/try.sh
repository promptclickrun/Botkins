set -eo pipefail
cargo fmt --all --check
cargo clippy --locked -p bk-secure -p bk-credentials --all-targets -- -D warnings
for crate in bk-secure bk-credentials; do
  for record in crates/$crate/tests/generate*.mjs; do
    [ -f "$record" ] && (cd crates/$crate && node "tests/$(basename "$record")" >/dev/null 2>&1) || echo "not recorded: $record"
  done
done
cargo test --locked -p bk-secure -p bk-credentials --no-fail-fast 2>&1 | grep -E "test result|FAILED|panicked|^error|left:|right:|^test an_older" | cut -c1-400
