cargo build -q --locked -p bk-host -p bk-compute -p bk-cli --bins || exit 1
echo "BOTKINS_TEST_ENGINE=$(node tests/engine.mjs "$RUNNER_TEMP/engine")" > /tmp/engine.env; . /tmp/engine.env; export BOTKINS_TEST_ENGINE
sed -i "s|  assert.notEqual(run.status, \"Completed\");|  console.log('SAID ' + JSON.stringify(run));\n&|" tests/parity/copilot-runtime.mjs
BOTKINS_BIN_READY=1 node --test --test-concurrency=1 tests/parity/copilot-runtime.mjs
