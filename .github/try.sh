set -uo pipefail
BAD=0
cargo build -q --locked -p bk-host -p bk-compute -p bk-cli --bins || exit 1
echo "BOTKINS_TEST_ENGINE=$(node tests/engine.mjs "$RUNNER_TEMP/engine")" > /tmp/engine.env; . /tmp/engine.env; export BOTKINS_TEST_ENGINE BOTKINS_BIN_READY=1
node --test --test-concurrency=1 tests/parity/copilot-runtime.mjs || BAD=1
over() { for i in $(seq 1 $1); do node --test --test-name-pattern='is killed|stay while the runtime' tests/parity/copilot-runtime.mjs > /tmp/k$2-$i 2>&1 || { echo "RED $2-$i"; cat /tmp/k$2-$i; }; done; }
over 4 alone
for n in 1 2 3 4; do over 6 $n & done; wait
echo "GREEN $(grep -l '^ℹ fail 0' /tmp/k*-* | wc -l) of $(ls /tmp/k*-* | wc -l), tests passed in one: $(grep '^ℹ pass' /tmp/kalone-1)"
[ "$(grep -L '^ℹ fail 0' /tmp/k*-* | wc -l)" = 0 ] || BAD=1
exit $BAD
