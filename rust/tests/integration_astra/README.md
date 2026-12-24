# Local host integration checks

Run these from the repository root on macOS with Node 24, a local macOS SDK, the desktop dependencies and a compatible local OpenCode engine. Set `NEXT_ENGINE` to the absolute path of its `opencode` executable. Use a copy outside any app bundle, personal provider directory or Botkins data folder. The drivers create temporary homes, use file keys, and restrict the test hosts to loopback. They never need a provider sign-in.

## Build and test

Use a private build directory on disk. Keep the host and its compute helper together. The shared machine's build gate can stay on PATH.

```sh
export CARGO_TARGET_DIR="$(mktemp -d /private/tmp/botkins-check.XXXXXX)"
export CARGO_BUILD_JOBS=2 CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
(cd rust && nice -n 10 cargo build --offline -p bk-host -p bk-compute --bins)
HOST="$CARGO_TARGET_DIR/debug/botkins-host"
TESTS=rust/tests/integration_astra
node --test --test-concurrency=1 "$TESTS"/bench/*.test.mjs "$TESTS/idle.test.mjs"
(cd rust && nice -n 10 cargo test --offline -p bk-integration --all-features --test next_cache --test opencode -- --test-threads=1)
(cd rust && nice -n 10 cargo test --offline -p bk-integration --all-features --lib card_actions:: -- --test-threads=1)
(cd rust && nice -n 10 cargo test --offline -p bk-host --test harness_role -- --test-threads=1)
```

The cache tests capture actual gateway requests on cold and warm starts. The socket tests rotate synthetic keys, check billing order and interrupt a live stream. The OpenCode tests use a local scripted server.

## Exercise the assembled host

```sh
node "$TESTS/host.mjs" "$HOST" "$NEXT_ENGINE"
node "$TESTS/paired.mjs" "$HOST" "$NEXT_ENGINE"
node "$TESTS/paired.mjs" "$HOST" "$NEXT_ENGINE" --area spaces-routines "workflows: made, run, approved, paused and moved"
node "$TESTS/paired.mjs" "$HOST" "$NEXT_ENGINE" --inventory
node "$TESTS/host.mjs" "$HOST" "$NEXT_ENGINE" --idle > "$CARGO_TARGET_DIR/idle.json"
```

* `host.mjs` starts the supervisor, workspace, harness and Link roles with strict feature checks. It sends real turns to a scripted endpoint. It approves a file read inside a disposable directory, stops a pending tool, checks progress in another chat, fills the waiting list and tests recovery by killing only its own identified roles. It reopens the same workspace to check persistence.
* `paired.mjs` drives the existing phone client against JavaScript and Rust in sequence. It compares the transcripts in [turns.mjs](../parity/scenarios/turns.mjs) by default. Pass `--area spaces-routines` to check [panels and workflows](../parity/scenarios/spaces-routines.mjs). To repeat one case, append its exact name as a single argument.
* `--inventory` exits unsuccessfully if the Rust registry lacks a handler advertised by the JavaScript host. It reports six retired Pi package operations separately because they apply only to the old harness. A matching name alone says nothing about its behavior.
* `--idle` warms the engine with a completed tool turn and samples the process tree for a minute without polling the host. Check the sample identities and missing snapshots before interpreting the counters. Interrupt wakeups alone cannot identify their source.

## Card actions

The paired checks cover accepting an edited plan, marking a goal letter read, starting a workflow from a card and resuming a waiting workflow. They compare the original run and the returned receipt, including a repeated approval. The project check keeps both source messages and the newest project attachment. A separate team member receives their own session file and no file from the other chat, even through a symlink. The marketplace check places a non-executable marker at the installed mail program's path before adding a synthetic account.

For release measurements use the [benchmark instructions](bench/README.md). Debug runs and idle diagnostics cannot establish a release performance difference.
