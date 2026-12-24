# Large workspace and chat switching

The fixture in `../window-seed.sql` creates 60 chats of 5,000 messages and 20,000 runs. The message JSON alone is 193,050,000 bytes. This check uses the same built Electron renderer on macOS, a fresh data folder and the pinned Next executable for each host. Each app runs alone. No model request, reload or forced garbage collection occurs during a switch.

## Memory when leaving the first chat

These are diagnostic runs with a busy machine and a debug Rust binary. They do not measure release performance. Each number is the kernel's physical footprint in decimal MB, measured within one process lifetime. A negative change means the footprint fell.

| Host and process | First row of A | B opened | After 10 s | After 30 s | Change from A |
|---|---:|---:|---:|---:|---:|
| JS renderer | 3,225.8 | 3,258.1 | 3,198.9 | 3,182.5 | −43.3 |
| JS main including workspace | 452.6 | 452.7 | 423.9 | 418.9 | −33.7 |
| Rust renderer before releasing saved pages | 478.0 | 470.3 | 446.0 | 343.1 | −134.9 |
| Rust workspace before releasing saved pages | 170.5 | 170.5 | 178.6 | 178.5 | +8.0 |
| Rust renderer with release of saved pages | 469.2 | 462.7 | 450.1 | 327.8 | −141.4 |
| Rust workspace with release of saved pages | 154.5 | 154.6 | 162.3 | 162.2 | +7.7 |

The Rust workspace footprint grew over the 30 seconds in both runs. Footprint covers allocations throughout the process. To check what the store retained, the assembled test deliberately retains the first page, keeps it visible for 11 seconds, hides the window and waits for the chat to return to its six-row tail. It then reads row zero without retaining that page again. The other 59 chats kept zero historical rows. During the second startup the host read zero historical message pages through the first screen.

Run from the checkout root using the same desktop and Electron paths as in the [benchmark guide](README.md). The two Rust binaries here correspond to the build before and after connecting the store's delayed cleanup.

```sh
node rust/tests/integration_astra/window.mjs js "$NEXT_ENGINE" "$BUILT_DESKTOP" full --switch
node rust/tests/integration_astra/window.mjs "$RUST_BEFORE_REST" "$NEXT_ENGINE" "$BUILT_DESKTOP" full --switch
node rust/tests/integration_astra/window.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" full --switch
cd rust
BOTKINS_LARGE_WINDOW=1 cargo test --locked --offline -p bk-host --test window_history -- --nocapture
```

## Ten consecutive switches

In one more debug run, the same renderer and workspace opened eleven distinct chats without reloading. For each of the first ten chats the fixture reached row zero, verified the text and opened the next chat at its latest message.

| Switch | Workspace MB | Renderer MB |
|---|---:|---:|
| 1 | 157.6 | 453.6 |
| 2 | 163.0 | 463.9 |
| 3 | 164.4 | 454.2 |
| 4 | 150.8 | 461.0 |
| 5 | 151.3 | 471.3 |
| 6 | 151.7 | 479.4 |
| 7 | 152.1 | 478.0 |
| 8 | 160.5 | 481.1 |
| 9 | 160.8 | 478.7 |
| 10 | 161.0 | 494.1 |
| 10 seconds later | 161.9 | 516.2 |
| 30 seconds later | 161.9 | 422.6 |

The workspace ended 4.3 MB above its first switch and 2.5 MB below its third. The samples show no consistent increase with the number of visited chats. Separate VM-region diagnostics on the test process showed small malloc private residency of 119.6, 98.5 and 110.3 MB near switches 1, 4 and 10. Large malloc private residency at those points was 22.8, 12.8 and 12.8 MB. These categories cannot be added to the physical footprint or used to identify individual Rust objects.

A second diagnostic run used the release binary on the busy machine. The fixture checked both process IDs and kernel start times at all 22 samples from the first read of row zero through the final wait. The workspace measured 147.3, 132.9, 147.2, 147.2, 147.3, 147.4, 147.4, 147.4, 147.4 and 130.5 MB after the ten switches. It stayed at 130.5 MB after 30 seconds. The renderer measured 485.7 MB at the last switch and 321.1 MB after 30 seconds. This checks retention only. The release timing comparison requires a quiet machine.

```sh
node rust/tests/integration_astra/window.mjs "$RUST_BIN" "$NEXT_ENGINE" "$BUILT_DESKTOP" full --ten-switches
# During the run, for the workspace PID printed by this fixture only
"$FIXTURE_ROOT/proc-sample" "$WORKSPACE_PID" --regions
```

## Window update cost

The focused debug test measures CPU on the thread building and delivering window updates to its test sink. Each case has four warm-ups and 32 measured updates. It excludes Electron rendering, the provider and background worker CPU.

| Fixture | Stream median / p95 (µs) | Stream max bytes | Append median / p95 (µs) | Append max bytes |
|---|---:|---:|---:|---:|
| 2 × 600 messages, 20 runs | 67.0 / 93.0 | 103 | 380.2 / 465.0 | 347 |
| 60 × 5,000 messages, 20,000 runs | 75.8 / 118.8 | 103 | 401.6 / 431.8 | 351 |

The large reset sent 2,920,898 bytes. The test asserts that the initial view has one message per chat, that an append contains one indexed edit and no run list, and that opening one chat leaves the rest cold.

```sh
cd rust
cargo test --locked --offline -p bk-window --test large -- --ignored --nocapture
```
