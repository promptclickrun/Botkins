# Is the one difference the scenario's own race? The whole area once, then the one scenario many
# times as it is, and as often with a wait for both chats whose people are compared.
cargo build --locked -p bk-host -p bk-compute -p bk-cli --bins || exit 1
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs "$RUNNER_TEMP/engine")"
bad=0
node tests/parity/run.mjs --bin-ready --serial --area team-devices || { echo "##[error]the whole area differs"; bad=1; }
one="team: people in chats, link sharing, admin mode"
many() {
  differs=0
  for n in $(seq 25); do
    node tests/parity/run.mjs --bin-ready --serial --area team-devices --only "$one" > "$RUNNER_TEMP/one.txt" 2>&1 || { differs=$((differs + 1)); grep -A4 '^DIFF' "$RUNNER_TEMP/one.txt"; }
  done
  echo "RESULT $1: $differs of 25 differ"
}
many "as it is"
sed -i 's/invited?.length === 2);$/invited?.length === 2 \&\& chats.find((one) => one.id === chatBId)?.invited?.length === 1);/' tests/parity/scenarios/team-devices.mjs
grep -c 'one.id === chatBId)?.invited' tests/parity/scenarios/team-devices.mjs
many "waiting for both chats"
[ "$differs" = 0 ] || bad=1
exit $bad
