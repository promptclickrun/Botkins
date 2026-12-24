set -uo pipefail
# The whole-host test on main's code: red.
git fetch -q --depth 1 origin ee041b536846f6b09a87b156012ab30574d4252e || exit 1
for f in registry plans; do git show FETCH_HEAD:rust/crates/bk-plans/src/$f.rs > crates/bk-plans/src/$f.rs || exit 1; done
git status --short
cargo build -q --locked -p bk-host -p bk-compute -p bk-cli --bins || exit 1
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs "$RUNNER_TEMP/engine")" BOTKINS_BIN_READY=1
for i in 1 2 3; do node --test --test-name-pattern='stay while the runtime' tests/parity/copilot-runtime.mjs 2>&1 | grep -E 'AssertionError|ℹ (pass|fail)|the plan|models are gone|connected|error:' | head -12; done
exit 0
