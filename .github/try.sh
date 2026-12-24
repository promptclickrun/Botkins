set -uo pipefail
BAD=0
cargo fmt -p bk-plans -- --check || BAD=1
cargo clippy --locked -p bk-plans --all-targets -- -D warnings || BAD=1
cargo test --locked -p bk-plans 2>&1 | grep -E '^test |panicked|^test result|^error' | grep -vE ' ok$' || true
cargo test --locked -p bk-plans --test calls -- a_status_that an_answer_from || BAD=1
R=crates/bk-plans/src/registry.rs; cp $R /tmp/registry.rs
echo "== red one"; sed -i '0,/let entry = entry.answered();/s//let entry = self.status.peek(provider.id()).unwrap_or(entry);/' $R
cargo test --locked -p bk-plans --test calls -- a_status_that 2>&1 | grep -E '^test |panicked|left|right|moved'; cp /tmp/registry.rs $R
echo "== red two"; sed -i 's/\.filter(same)/.filter(|slot| slot.loading.is_some())/' $R
cargo test --locked -p bk-plans --test calls -- an_answer_from 2>&1 | grep -E '^test |panicked|left|right'; cp /tmp/registry.rs $R; touch $R
cargo build -q --locked -p bk-host -p bk-compute -p bk-cli --bins || exit 1
echo "BOTKINS_TEST_ENGINE=$(node tests/engine.mjs "$RUNNER_TEMP/engine")" > /tmp/engine.env; . /tmp/engine.env; export BOTKINS_TEST_ENGINE BOTKINS_BIN_READY=1
node --test --test-concurrency=1 tests/parity/copilot-runtime.mjs || BAD=1
# The two that kill it, over and over: alone, then four beside each other.
over() { for i in $(seq 1 $1); do node --test --test-name-pattern='is killed' tests/parity/copilot-runtime.mjs > /tmp/k$2-$i 2>&1 || { echo "RED $2-$i"; cat /tmp/k$2-$i; }; done; }
over 10 alone
for n in 1 2 3 4; do over 12 $n & done; wait
echo "GREEN $(grep -l '^ℹ fail 0' /tmp/k*-* | wc -l) of $(ls /tmp/k*-* | wc -l), tests passed in one: $(grep '^ℹ pass' /tmp/kalone-1)"
[ "$(grep -L '^ℹ fail 0' /tmp/k*-* | wc -l)" = 0 ] || BAD=1
exit $BAD
