# Runs the one test many times on a machine that is busy, and counts what fails.
cargo test --locked -p bk-engine --test calls --no-run 2>/dev/null
T=$(ls -t target/debug/build/bk-engine/*/out/calls-* target/debug/deps/calls-* 2>/dev/null | grep -v '\.d$' | head -1); echo "$T"
cd crates/bk-engine; T=../../$T
for i in $(seq 12); do (while :; do :; done) & done 2>/dev/null
end=$((SECONDS+75)); n=0; bad=0
while [ $SECONDS -lt $end ]; do n=$((n+1)); $T --exact what_a_turn_does_is_shown_while_it_works >/tmp/o 2>&1 || { bad=$((bad+1)); grep -A3 panicked /tmp/o | head -4; }; done
echo "many: $bad of $n failed"; kill $(jobs -p) 2>/dev/null; true
