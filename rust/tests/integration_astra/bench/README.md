# JS vs. release Rust host benchmark on macOS

## Desktop window

From the checkout root, use Node 24 and a built desktop folder containing the renderer, both shell entry points and their dependencies. Supply the same pinned Next executable used for the Link runs. The report folder must be new. The optional `--check` exercises both hosts with a small fixture and a short idle rehearsal. It produces no comparison.

```sh
export ELECTRON_OVERRIDE_DIST_PATH="$ELECTRON_DIST"
node rust/tests/integration_astra/bench/window-pair.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" "$OUT/check" --check --pairs 1
node rust/tests/integration_astra/bench/window-pair.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" "$OUT/measured" \
  --desktop-revision "$DESKTOP_REVISION" --rust-revision "$RUST_REVISION"
```

By default the second command runs three pairs of real Electron apps, one app at a time. JS goes first in pairs 1 and 3, Rust in pair 2. Allow more than an hour. Set `--pairs N` for a different repeat count. A single measured pair writes only `diagnostic.md` and `diagnostic.json`. A rehearsal leaves the individual trials and no performance report.

Use the 40-character Git base revisions of the builds, particularly for staged copies. If omitted, each revision defaults to the runner checkout's HEAD. Each trial records the source of each revision and SHA-256 digests of the Rust host and any adjacent bk-exec, the staged JS host and renderer (package.json, desktop, dist, shared), Electron bundle, pinned Next binary and test inputs. The fixture digest includes the desktop dependency lockfile. The runner checks the builds before and after every trial. Keep inputs and the runner checkout unchanged until the last trial ends.

Each app gets a disposable home, file keys, a refusing proxy except for loopback, a local scripted model and the same 60 chats of 5,000 messages plus 20,000 completed runs. The opacity-zero smoke windows stay open and render. First screen includes Electron launch, the same simulated sign-in and welcome bypass on each host, reload and the first visible chat header. Process inspection starts after that boundary.

The turn measurement starts after selecting the fixture model, just before send. It ends after the streamed answer appears and exactly one completed run is durable. The runner checks that any summary of the earlier history reached the continuation. It allows ten seconds for saves and then measures ten idle minutes with no app queries. Session fixtures never use real provider accounts.

`plan.json` records the order and command. Each numbered trial has a log and a JSON file containing raw per-process snapshots, process start identities, load samples, builds and command. The runner rereads all trial files and verifies their hashes before writing `results.md` and `comparison.json`. Missing or changed trials, changed builds, unequal workloads or a five-second sample of one-minute load at or above 10 prevent a comparison.

Differences are Rust minus JS within each pair, regardless of order. The report gives the median, minimum and maximum of those differences. It measures CPU time, disk bytes read and written, package-idle wakeups and interrupt wakeups separately for the turn and the ten idle minutes. Each appears for the full application tree and for Next with its children. The tree already includes Next.

Physical footprint uses decimal MB. The report shows memory during the stream, after the saved reply and at the end of idle. The highest sampled footprint is the largest simultaneous sum across the six snapshots from first screen to idle end. A process contributes to interval counters from zero only if it started during that interval. A vanished process or missing counter leaves the affected total and spread unknown. Processes that start and stop between samples can be missed.

For a separate memory check, run these one at a time. They open the seeded chat, scroll to the first message, switch to the adjacent chat, and measure after 0, 10 and 30 seconds with no forced garbage collection. Use `--profile` instead of `--switch` to stop at chat open and request per-process VM reports.

```sh
node rust/tests/integration_astra/window.mjs js "$NEXT_ENGINE" "$BUILT_DESKTOP" full --switch
node rust/tests/integration_astra/window.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" full --switch
node rust/tests/integration_astra/window.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" full --ten-switches
```

The ten-switch run uses eleven distinct chats. It reads through row zero in each of the first ten, then checks the tail in the eleventh. Every intermediate sample must have the same renderer and workspace process IDs and start times. See [window history measurements](window-history.md) for the switch and store results.

The first text interval starts in the renderer immediately before sending. It ends when that renderer receives the first nonempty stream fragment for the chat. This includes any initial history summary and excludes the final paint.

## Link client

Use Node 24, the checkout's existing desktop dependencies and an installed macOS SDK. The runner compiles only its two small Mac helpers into a temporary directory, never Botkins or its engine. Run from the repository root:

```sh
NODE=/opt/homebrew/opt/node@24/bin/node
BENCH=rust/tests/integration_astra/bench
"$NODE" --test "$BENCH"/*.test.mjs
"$NODE" "$BENCH/run.mjs" --js-smoke
```

The smoke pairs the shared parity Link client, creates a disposable bot, reads a chat page and discovers the fixture model from the real JS host. It checks loopback binding and whether the native sampler can read the JS process. It does not send a model turn or report comparative timings.

Run the full real workload on JS alone, without a Rust artifact or comparison deltas:

```sh
"$NODE" "$BENCH/run.mjs" --js-only \
  --next-engine /absolute/path/to/the/pinned/opencode
```

For comparison, build the host and its command runner together with `cargo build --release -p bk-host -p bk-compute --bins` from `rust/`. Supply the resulting `botkins-host` executable.

```sh
"$NODE" "$BENCH/run.mjs" --compare \
  --rust-bin /absolute/path/to/target/release/botkins-host \
  --rust-revision ACTUAL_COMMIT_SHA_USED_TO_BUILD_BOTKINS_HOST \
  --next-engine /absolute/path/to/the/pinned/opencode
```

The runner checks the release path before and after symlink resolution, native executable format, the `botkins-host --version` identity and loopback guard, and the exact installed Next version pinned by JS. Both lanes stage the same executable in their managed engine directories. Reports record artifact SHA-256s, the checkout revision and dirty inputs, and benchmark source hashes. The Rust revision and build profile are operator-supplied provenance; `--version` does not attest either. Use a clean build from that revision. `--help` lists the workload options.

The runner starts `botkins-host --root <disposable-root> run --key-source file --tied --link-port 0` and uses plain `status`, `methods`, `call` and `stop` on that root. It holds the supervisor's stdin open for the run. The supervisor shuts down if the test exits. For a build outside the checkout, the runner points `BOTKINS_RESOURCES` at the checkout's desktop folder. It never uses `--incomplete`. `status` must identify the disposable workspace and report a connected harness. The sampled supervisor must have distinct workspace, Link and harness children with the expected role commands. The assembled workspace must expose `phoneLink`, `setPhoneLink` and `startPhonePairing` via `call`. The runner enables phone access if needed, verifies that the listener belongs to the Link child and binds only to `127.0.0.1`, and opens a pairing code. The phone must pair as owner. `methods` must report a valid registry and an empty `missing` feature list.

Rust must register every JavaScript handler, including desktop-only calls, except six operations that extend only the retired Pi harness. These are `piPackages.browse`, `piPackages.install`, `piPackages.list`, `piPackages.preview`, `piPackages.remove` and `piPackages.setEnabled`. The Rust host uses Next. Any other missing name fails the check. The inventory measures registration only. It comes from the two hosts already running the comparison.

The assembled host supervises the workspace, harness and Link processes. The runner accepts their disposable-root flag `--trial` and an explicit `--link-port N`. It rejects `--incomplete` anywhere in a role command. A successful strict start establishes that the required features are installed. The method inventory and the observed workload are independent checks.

Each lane gets fresh data, HOME, temporary directories and pairing. A process sandbox limits writes to the run folder and network access to loopback and private run sockets. A benchmark-only bind guard narrows wildcard Link listeners; the actual listener is checked before pairing. Only selected artifacts and existing source/dependencies are used. No host stderr, pairing records, credentials, request bodies, or replies are included in output. The fixture accepts only the expected synthetic model and streamed prompts. No provider sign-in, downloads, app, or model service is needed.

For a comparison, the one-minute system load must stay below 30. Add `--verify` to `--compare` for a rehearsal under load. It checks the same binaries, process roles, method inventories and scripted requests and omits the performance results.

The raw data for each phase includes the load at every sample. `cpuMs` adds user and system time for the group. `cpuPercent` divides it by the measured time between the first and last sample. A full core reads as 100%. Missing counters or an observed process exit make the CPU result unavailable.

The first chat gets a plain request without a tool. The `first-turn` phase records the time from sending it to seeing the first partial text on the phone. Immediately after recording that time, the sampler measures memory across the process tree, even if the reply is shorter than the sampling interval. Look for `metrics.tree.footprintBytes.firstText` and the raw sample marked `firstText`. The next phase measures 60 seconds of paired idle time by default. The second chat gets the scripted read, using identical file contents for both hosts in each pair. Remaining phases cover the other chats, warm replies, concurrent waves and a fixed-cadence soak. Both host orders run by default.

Each normal turn must reach the fixture once. The scripted native read turn must show the expected permission, make two requests and return one matching tool receipt. Both lanes must stream visible partial text, finish with the expected reply, and prove concurrent overlap and the same ordered conversation history and advertised tool inventories. The exact native Next executable (matched by device and inode) must appear in both measured trees and under the harness process for Rust. The comparison is written only after every pair passes; no debug, echo, fixture-only or incomplete result qualifies. Raw samples and turn latencies are retained; p95 is nearest rank.

For both hosts, `hostReadyMs` ends when the Link listener and pairing URL are ready. `linkReadyMs` adds the time from starting pairing to the first parts on the paired phone. The runner records intervening listener and process checks separately as `startupProbeMs`. Method inventory runs outside both timings. The client checks every 15 ms for first visible partial text and then for the completed run with its final reply. The fixture waits 120 ms before each of three deltas on both hosts. Keep the workload, machine power, thermal conditions and background load fixed when repeating runs.

Each window includes raw sampled PIDs, process birth identities and resource values, plus summaries for the whole descendant tree, the host without the engine subtree, and the engine subtree. The fixture, Link client, sampler and Rust control clients are outside the measured tree. The sampler converts cumulative Mach user/system CPU ticks to nanoseconds using `mach_timebase_info` before computing deltas. It also reports disk read/write bytes and package-idle and interrupt wakeups, not watts or total hardware energy.

Summed RSS can count shared pages more than once. Physical footprint (`ri_phys_footprint`) is the sum of macOS's per-process memory charges, not RSS or a count of unique pages. The report keeps the sampled peak and the steady median (excluding window endpoints). CPU per completed turn uses user plus system CPU deltas. Comparison reports include per-phase **Rust minus JS** deltas for elapsed time, both p95 latencies, physical footprint median and peak, and CPU per turn. A metric without valid values on both sides is `unavailable`. A vanished process's final counters, an incomplete snapshot, or absent metric support is also `unavailable`; a process entirely between samples may be missed. These are headless direct-Link measurements, not relay, app UI, native phone, or battery evidence.
