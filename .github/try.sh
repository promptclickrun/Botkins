# The steps of rust.yml, on the system this runs on. try.sh starts in rust/.
set -o pipefail
status=0
run() {
  echo "== $*"
  "$@" > "$RUNNER_TEMP/step.log" 2>&1 || { status=1; echo "FAILED: $*"; grep -E "^(error|warning)|^test .*FAILED|panicked at|left:|right:|targets? failed|^Diff in" -A6 "$RUNNER_TEMP/step.log" | head -150; }
  grep -E "test result: FAILED" "$RUNNER_TEMP/step.log" || true
}
without=""
asked=""
case "$RUNNER_OS" in
  Windows) without="--exclude bk-cli"; asked="bk-browser bk-cards bk-channels bk-control bk-images bk-memory bk-memory-import bk-methods bk-projects bk-routines bk-secure bk-simulators bk-spaces bk-talk bk-tasks bk-upkeep bk-voice" ;;
  Linux) run cargo fmt --all --check; run node ../.github/scripts/rust-coverage.mjs ;;
esac
[ "$RUNNER_OS" = Windows ] || run cargo clippy --workspace --all-targets --locked -- -D warnings
(if [ -n "$asked" ]; then for crate in $asked; do ls crates/$crate/tests/generate*.mjs; done; else ls crates/*/tests/generate*.mjs; fi) | xargs -P 4 -n 1 sh -c '(cd "$(dirname "$0")/.." && node "tests/$(basename "$0")") > "$0.log" 2>&1 || echo "not recorded: $0"; rm -f "$0.log"'
run cargo build --workspace --locked $without
run cargo test --workspace --locked --no-fail-fast $without
echo "test results that passed: $(grep -c 'test result: ok' "$RUNNER_TEMP/step.log")"
grep -E "certificate|every_client|trusted" "$RUNNER_TEMP/step.log" | grep -E "^test " | head -30
exit $status
