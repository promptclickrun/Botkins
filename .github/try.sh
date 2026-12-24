set -o pipefail
status=0
run() {
  echo "== $*"
  "$@" > "$RUNNER_TEMP/step.log" 2>&1 || { status=1; echo "FAILED: $*"; grep -E "^(error|warning)|^test .*FAILED|panicked at|left:|right:|targets? failed|^Diff in" -A6 "$RUNNER_TEMP/step.log" | head -150; }
  grep -E "test result: FAILED" "$RUNNER_TEMP/step.log" || true
}
crates="bk-trust bk-mcp bk-next bk-plugins"
run cargo fmt --all --check
run cargo clippy --workspace --all-targets --locked -- -D warnings
for crate in $crates; do for file in crates/$crate/tests/generate*.mjs; do [ -f "$file" ] && { (cd crates/$crate && node "tests/$(basename "$file")") > /dev/null 2>&1 || echo "not recorded: $file"; }; done; done
run cargo test --locked --no-fail-fast -p bk-trust -p bk-mcp -p bk-next -p bk-plugins
echo "passed result lines: $(grep -c 'test result: ok' "$RUNNER_TEMP/step.log")"
grep -E "^test .*certificate" "$RUNNER_TEMP/step.log"
exit $status
