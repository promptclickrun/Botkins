# The Botkins host in Rust

The host is the part of Botkins that runs on your computer: it keeps your chats and files, runs your bots, and answers the desktop window, your phone and the `botkins` command. This is that host written in Rust. The desktop window and the phone app are the same as before and don't know the difference. It opens the data of the JavaScript host in `desktop/desktop/`, and that host can open what this one leaves.

Bots use the native Rust Botkins harness by default. Your plans and keys give it its models, including ChatGPT, Claude, GitHub Copilot, OpenCode, OpenRouter, Foundry and services that speak the OpenAI API.

## Run it

You need [rustup](https://rustup.rs) and Node.js 24. `rust-toolchain.toml` names the version of Rust, and rustup fetches it with the first build.

The desktop app, on a data folder of its own beside the installed app's:

```sh
cd desktop
npm ci
npm start
```

The first build takes some minutes. If macOS asks whether `botkins-host` may accept incoming connections, choose Allow, or phones can't reach it. Then open Settings › Phone and scan the code with the phone app. A new build can make macOS ask again.

Without a window, for a server or a terminal:

```sh
cd rust
cargo build --release -p bk-host -p bk-compute -p bk-cli --bins
target/release/botkins serve
target/release/botkins pair
```

`botkins help` lists the commands. They are the ones that [the terminal guide](../desktop/docs/terminal.md) describes.

### Native turns

Start the host with the usual `target/release/botkins serve`. The Botkins harness runs its agent loop in Rust. It needs no OpenCode binary, download or environment switch. A separately selected external agent still uses its own runtime. Model accounts, including OpenCode accounts, are independent of the agent loop.

To roll back, follow [the previous release instructions](../desktop/docs/terminal.md#return-to-the-previous-release-after-the-native-harness-upgrade). Save a full offline backup before upgrading.

The harness sends streaming Responses, Chat Completions or Messages requests through the gateway. A turn advertises the tools allowed by the current profile and routes completed calls through Botkins approvals, hooks, and process supervision. Shell commands run with the user’s privileges. The built-in file tools use Linux `openat2` or directory capabilities on other platforms. MCP servers are connected for the current turn.

The workspace owns conversation history. Before sending a continuation the harness checks current access and rebuilds context from the authorized transcript. A completed prompt or filtered local result can be restored when its fingerprint still matches. Unverified prompts from legacy sessions are marked as omitted. Remote results, one-time grants, changed tool outputs and material no longer authorized for this audience cannot be restored automatically. Keep your normal approval settings.

Automatic compaction follows the configured context threshold and keeps recent exchanges together. Manual and idle-resume compaction use the same access checks. A failed summary leaves the existing transcript alone. Timing events record `historyRequested`, `historyReceived` and `contextReady` relative to the workspace turn.

Run `cargo test -p bk-engine --lib harness::tests` and `cargo test -p bk-next --features gateway --lib --test native` for the workspace checks and local protocol tests. The legacy engine fixture remains available to dedicated compatibility tests.

## How it is built

Each part is a process of its own. When one ends, it is started again and the others go on. A phone stays paired, and a turn that was cut off is resumed.

| Process | Job |
| --- | --- |
| Supervisor | Starts the others and starts one again that ended |
| Workspace | Chats, bots, tasks, routines, files and settings. Holds the keys. The only one that writes the database |
| Harness | Runs Botkins turns in Rust and routes model requests through the gateway |
| Link | Every network socket: phones on your network, the relay, direct connections. It has no key, and can't read what it carries |

They talk over one private socket (`bk-ipc`), each after a hello with a secret that is new at every start. Messages on it keep their order: what a reply shows always comes before the reply ends.

The desktop app is a shell around the host (`desktop/desktop/shell/`): windows, menus, notifications and the system's key store. It starts `botkins-host` and connects to the same socket.

Two more programs belong to it. `bk-exec` runs a bot's shell commands, so that a command and everything it started end together. `botkins` is the command line, which finds a running host by its control socket.

### Where things are

| Crates | What is in them |
| --- | --- |
| `bk-host` | The program: its processes, put together from the features |
| `bk-core`, `bk-state` | What every feature stands on: the state, who calls, what changed, and the database |
| `bk-engine`, `bk-next`, `bk-gateway`, `bk-claude`, `bk-plans` | Turns: how one begins and ends, the harness, and the plans and keys behind it |
| `bk-gate`, `bk-edge`, `bk-linkhost`, `bk-linksync`, `bk-relay`, `bk-peer` | Phones: pairing, sealed sessions, what each is sent, the relay and direct connections |
| `bk-window` | What the desktop window is shown |
| `bk-control`, `bk-cli`, `bk-service` | The command line and the service |
| `bk-integration` | Where features meet that don't know each other |
| The others | One feature each. The first lines of each `src/lib.rs` say which |

`cargo doc --no-deps --open` shows them all.

### Rules that keep it whole

- The state is held for a moment and never across an `await`. Asking for it twice in one thread ends the process, so a test finds it.
- A call that changes something is answered when the change is on disk.
- Nothing wakes up without a reason. A timer runs only while something is due, and a computer that slept is looked at again.
- Every queue has a limit. What is slow is told less often. It never makes a queue grow.
- A secret is never in an argument, an environment that a tool sees, or a log.

## Tests

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

Run `node --test tests/task-outcomes/*.test.mjs` with Node 24 to check the independent
outcome fixtures and scoring rules. [Task outcomes](tests/task-outcomes/README.md)
describes the paired host, phone, CLI and other harness replays, what each measures
and which release checks still require a device, a live model or independent review.

GitHub CI runs native workspace tests in two crate-balanced shards on each supported OS. Every crate belongs to exactly one shard (except `bk-cli` on Windows, which has no terminal host), and the release gate requires all six results. The planner uses measured per-crate time from a full CI run; new crates are automatically included. Native integration, recovery, real phone/desktop Link tests and reviewed compatibility fixtures remain in the normal run. Docker assembly runs for packaging/dependency changes, nightly, and as a release check, rather than building another host for every Rust source change.

The live comparison against the frozen JavaScript host is a historical diagnostic, not the production oracle. Run the Rust host workflow manually with `legacy_reference: true` for its comparison scenarios and the old browser, checkout and control comparisons; or run those three integration targets with `-- --ignored`. Native tests against reviewed recorded fixtures and cross-version migration/rollback tests remain enabled.

The following parity checks also exercise the legacy JavaScript host, which needs its engine fixture.

```sh
cargo build -p bk-host -p bk-compute -p bk-cli --bins
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs target/engine)"

# The same steps on this host and on the JavaScript one, as a paired phone makes them, and where the answers differ
node tests/parity/run.mjs --bin-ready --serial --area base

# The same beside an outside agent that the owner let in, on both hosts
BOTKINS_TEST_AGENT=1 node tests/parity/run.mjs --bin-ready --serial --area turns

# The real programs beside an outside agent, and what stays hidden after a start and a crash
node tests/parity/outside-agent.mjs --bin-ready
node tests/parity/after-start.mjs --bin-ready

# A one-time routine whose host is killed at nineteen moments while it runs, about five minutes
node tests/parity/once-killed.mjs --bin-ready

# The same data folder opened by one host and then by the other
node tests/parity/takeover.mjs

# A folder of the JavaScript host whose bots ran on another harness (Pi has to be on this computer)
node tests/parity/harness-move.mjs --bin-ready

# The desktop app's side, the phone app's own client, and phones that are away
node --test --test-concurrency=1 tests/shell/shell.test.mjs tests/link/phone-app.test.mjs tests/link/away.test.mjs

# The desktop app itself on this host (after `npm run build` in desktop/): a chat, an approval, a notification,
# Quick Chat, a crash and a restart. Its windows are drawn unseen
node --test --test-concurrency=1 tests/shell/app.test.mjs tests/shell/computer.test.mjs

# The command line at both hosts
node --test tests/terminal/terminal.test.mjs
```

The areas are the files in `tests/parity/scenarios/`. A scripted model on this computer says what the bots say, so no account is used. `tests/integration_astra/bench/` measures memory, processor time and the start of both hosts.

The same comparisons run a Windows build under [Wine](https://www.winehq.org) on a Mac. `BOTKINS_TEST_WINE` names Wine's loader, `BOTKINS_TEST_HOST` the `botkins-host.exe`, and `BOTKINS_TEST_WINE_ENGINE` the Windows engine, for turns. With `BOTKINS_TEST_WIN_NODE` set to a Windows `node.exe`, the JavaScript host runs under Wine too, so both sides are on the same system. Give the Wine prefix its null graphics driver first (`HKCU\Software\Wine\Drivers`, `Graphics`=`null`), so that nothing appears on the screen. Rust's own tests are Windows programs after `cargo xwin test --no-run`.

For a Windows package, unzip it and point `BOTKINS_TEST_HOST` at its `resources/host/botkins-host.exe`: `node tests/parity/wine-package.mjs` then pairs a phone, has a message answered by the scripted model, stops the host and starts it again.

## Packages

Each desktop package is made from a folder with the page, the shell and what the host reads (`desktop/scripts/stage-app.mjs`). The host's programs go in beside it (`desktop/scripts/build-host.mjs`). The JavaScript host is in none of them. `npm run package:terminal` in `desktop/` makes the terminal release, with no Node.js in it. For another system than your own you need that system's tools: `cargo-zigbuild` and Zig for Linux, `cargo-xwin` for Windows.

To try the packaged Mac app on the Mac you build it on, leave notarizing out:

```sh
cd desktop
BOTKINS_NOTARIZE=off npm run package   # with your Developer ID certificate
BOTKINS_SIGN=off npm run package       # with none
```

Neither copy replaces itself with a release. An unsigned one opens the installed app's data like a signed one does, but macOS first asks for your password, because the key to your saved credentials belongs to the installed app. Give a copy a data folder of its own with `BOTKINS_DATA_DIR` to leave the installed app's data alone.

`BOTKINS_APP=<Botkins.app> node --test tests/shell/app.test.mjs` runs the test of the desktop app on a packaged one.

In a checkout, `BOTKINS_HOST=js` starts the desktop app on the JavaScript host.
