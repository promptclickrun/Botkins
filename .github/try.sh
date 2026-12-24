# On Windows only the two crates with new tests; on Linux the whole check.
if [ "$RUNNER_OS" = Windows ]; then
  node crates/bk-voice/tests/generate.mjs > /dev/null 2>&1 || echo "::warning::bk-voice answers stay as recorded"
  cargo test -p bk-voice -p bk-fleet --locked --no-fail-fast
  exit $?
fi
# Formatting, lints and tests of the crates this work changes, then both hosts side by side where
# the list of capabilities shows. Every step runs, so one run says everything that is wrong.
bad=0
crates="-p bk-voice -p bk-fleet -p bk-host -p bk-integration -p bk-window -p bk-engine"
cargo fmt --all --check || bad=1
cargo clippy $crates --all-targets --locked -- -D warnings || bad=1
# The recorded answers were given on one Mac; as the pull request's own job does, ask again here.
for file in crates/bk-voice/tests/generate*.mjs crates/bk-fleet/tests/generate*.mjs crates/bk-window/tests/generate*.mjs; do
  node "$file" > /dev/null 2>&1 || echo "::warning::$file failed, its answers stay as recorded"
done
cargo test $crates --locked --no-fail-fast || bad=1
cargo build --locked -p bk-host -p bk-compute -p bk-cli --bins || bad=1
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs "$RUNNER_TEMP/engine")"
for area in base team-devices seams-a; do
  node tests/parity/run.mjs --bin-ready --serial --area "$area" || { echo "##[error]parity area $area differs"; bad=1; }
done
exit $bad
