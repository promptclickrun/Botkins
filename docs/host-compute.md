# Botkins host compute orchestration

## Scope and evidence

Three independent Node test suites on an eight-core host can start 21 file workers, plus their runners and nested tools. Lowering process priority alone does not coordinate those launches. A quiet process can hold a suite open without using significant CPU, so the ledger tracks execution separately from chat activity.

The inventory covers executions that pass through this Botkins host. A chat's active work, the coordinator's leases and the OS process population answer different questions. Outside workloads affect demand even when no Botkins row identifies them. Separate host data directories remain independent privacy domains. There is no global daemon, installed service change or account requirement.

## Contract

* Chat admission, model traffic, helpers and routing keep their existing behavior. The person's replies setting and task limits are unchanged. `AgentWork` publishes a short-lived signal from its existing busy-loop detector. `spawnAgent` still lowers child priority. Neither counts agents to infer compute demand.
* A private SQLite WAL under the host data folder serializes grants across processes. Each queued command gets a random execution ID. Admission reserves workers before spawn, with one transaction checking current demand, cancellation, other owners and active grants. A queued waiter backs off from 40 to 500 ms. An owner other than the most recent grantee goes first, interactive work wins ties and FIFO takes precedence after 30 seconds. Progress assumes capacity eventually returns. Running tools are never resized or evicted to make room.
* Capacity starts with the lower of available parallelism and every visible ancestor CPU quota, rounded down with a one-worker floor. Reserve one CPU where possible. Runnable demand, Linux CPU PSI some avg10, load where runnable data is unavailable, and gateway lag reduce new grants. Leave roughly half the initial budget for other owners. An explicit smaller Node test count wins. Saturation never makes the last worker impossible to obtain.
* A known test, build or install participates. Unknown commands do not wait for compute. Shell recognition is advisory and never changes the approved text. On POSIX, a private Node adapter receives actual argv after shell expansion and applies the native test concurrency option. The runner's children inherit a single nested worker. Build hints include Cargo, CMake, Go, make, npm, Rayon and uv. These are cooperative. An explicit build flag, jobserver, absolute executable, another shell's PATH, a custom wrapper or a runner ignoring its environment can escape a hint. Concurrent branches inside one shell share one reservation and can still oversubscribe.
* The built-in Next engine uses an executable shell adapter on its actual server environment. Both its persistent pipe and fallback launch paths take a shell program. Session variables carry hashed attribution and a random one-turn correlation token. A one-shot digest matches the engine event to the command. The adapter removes those variables before executing the original shell. A late or missing event may leave the tool unknown. No approvals, hooks or device permissions are granted by the coordinator.
* POSIX legacy Bash, worktree setup, routines, script commands and the supported provider install/update paths use the supervisor. Spawned Copilot, ACP, Claude, Codex, external OpenCode and Pi get private PATH adapters for common runner executables. An SDK with its own environment, an in-process runtime or a provider that bypasses PATH cannot be comprehensively inventoried. Shared servers may give only host or bot attribution. Cancellation of those tools also depends on the provider ending the adapter.
* Windows Next keeps its native shell. A permission reply waits for admission only after the existing checks and consent. Heavy work reserves a whole-host grant because native argv cannot be adjusted. The tool receipt cannot certify cleanup. Directly supervised Windows processes use a child handle and CIM accounting. This is a weaker fallback than a Windows Job Object. Windows legacy shells, external providers and CLI updater paths without a hook remain provider-managed.

## Process lifetime and privacy

The normal path is queued → running → draining → finished. A quiet process can move to waiting and back. Explicit background jobs move to detached. Stopping a chat marks its run cancelled even if an adapter is just starting. A provider error cancels the corresponding Next session token. The chat may advance before a command drains. Aborting a queued request removes it without spawning. The quiet-step watchdog skips a tool with a live execution. Explicit deadlines still stop commands.

The POSIX guard confirms that it leads a new group before launching the command. It signals only its own live group, or its own newly created Linux scope. A lost IPC parent ends ordinary commands. Intentional background jobs remain charged while the guard observes the group. Accounting uses PID and birth evidence, including boot ID and start ticks on Linux. macOS uses the start time reported by ps, at second resolution. No recovered PID, name, negative PID from disk or process-tree guess authorizes a kill.

At startup, when reading resources and periodically under queued demand, recovery compares supervisor identities and surviving members. Observed survivors stay charged. Records with lost proof become **cleanup uncertain**. There is no always-on reaper or scan while idle. Short-lived processes may fall between samples. A process that creates a new session and escapes before a sample may also evade group accounting on a host without delegation. After a crash the coordinator cannot safely signal an unverified survivor. The quiet fixture verifies exit of its known child and the background fixture verifies a deliberate survivor's completion. Those tests do not prove universal containment.

On Linux a writable, exclusive delegated v2 service subtree or a prepared Botkins gateway leaf can use sibling gateway and execution groups with CPU weights 100 and 25. Only the current process moves into its gateway. A new guard moves itself into a fresh execution leaf before spawning. CPU statistics, memory and population are read where available. The normal fallback uses process groups. The computer reports unavailable delegation, including the possibility of a read-only mount from ProtectControlGroups. No unit is edited, privileges requested or service protection disabled. Relative weights apply under contention and do not cap throughput.

The ledger contains opaque host, project, bot, chat, run, tool and working-directory references where known, process identities, counters, state and timing. No argv, prompt, command text, test output, raw path or environment is stored. The owner view resolves bot names locally. Recent terminal rows are bounded to 64, owner reads to 128, observed descendant identities to 128 per row, transient correlations to 256 and cancellation markers to 128. The private file markers retain only a digest, time and CPU count. The ledger tracks up to 32 active files and 12 recent transitions per job. Without scope counters, aggregate CPU is a sampled estimate with completed test-worker CPU as a lower bound. A quiet interval of 30 seconds without CPU, file, descendant count or observed output changes yields a diagnostic, never an idle kill. Inherited PTY output stays with its owner and is not parsed.

Desktop and phone expose **Settings → About → Computer resources**. The owner explicitly loads or refreshes one computer. The terminal equivalent is `botkins resources --json`. Link requires `host-resources-v1` and rejects teammates, gadgets and browser extensions. Nothing is added to general chat sync. Sampling runs only for live commands, normally once a second or every three seconds on Windows. Hidden settings, idle chats and extra paired phones add no polling.

## Verification identity

Only concurrent, explicitly requested Node syntax checks over captured stdin can share an in-flight promise in the same coordinator process. The key includes the actual bytes, input mode, argument vector, logical and real cwd, fixed environment, runtime executable, runtime versions, architecture and platform. These checks load no project dependencies or preloads. Each waiter can cancel. The last waiter aborts the child and completion forgets the record. The replay exercises this API before timing. There is no automatic sharing of arbitrary shell or test requests. Matching filenames, matching branches and even identical commands do not prove an identical filesystem, lockfile, dependencies, environment, toolchain or side effects.

## Reproduction

Use the repository's Node 24 and isolated dependencies. Run from the repository root.

```sh
cd desktop
export npm_config_offline=true
node --test --test-concurrency=1 test/compute.test.mjs
node test/compute-replay.mjs
# Optional POSIX integration with the verified pinned executable
node test/compute-engine.mjs /absolute/path/to/opencode
```

For sustained measurement use **only a disposable, idle Linux machine with eight effective CPUs** and readable CPU PSI. The following exercise intentionally oversubscribes the baseline. Never run it on a production host. It does not change the service or delegation. The optional live cgroup check requires a separately prepared delegated test service.

```sh
cd desktop
node --test --test-concurrency=1 test/compute.test.mjs &&
  node test/compute-replay.mjs --linux-validation
```

The Linux workload runs three suites of 28 files at 2.4 CPU seconds per file per phase, first with seven workers per suite and then with admission. Record the JSON, CPU quota and affinity, host and cgroup pressure availability and run-to-run variance. Compare the scheduled phase's CPU some total-delta percentage against 20% and the ratio of scheduled to unloaded interactive p95 against 1.20. A missing metric is unknown. These are measurement targets, never hard-coded admission thresholds. The probe measures 10 ms timer overrun plus the next immediate turn, not a remote chat round trip. Per-suite makespans include queue delay. CPU seconds cover worker receipts and the replay controller separately, excluding runner and guard overhead from the worker total.

## Design comparison

The conceptual reference was OpenClaw at b85fe8cb. Its embedded runner's lane-controller and execution-capacity separate turn handling and execution availability. Botkins applies this separation only to expensive launches and keeps existing agent concurrency. The Linux cgroup startup and execution modules inform the delegated gateway and execution weights. The process supervisor and bash exec descendants modules inform ownership, drain and background lifetime. Botkins uses its own transactional ledger, a live process-group leader, explicit uncertainty on recovery and no fixed agent lane counts. No upstream code was copied.

## Results on 2026-12-18

The focused tests first failed because the coordinator module was absent. Later failing cases exposed missing Next interception, early background teardown, unrecorded short-worker CPU, missing native fallback admission, missing Copilot PATH adaptation and unrecorded syntax executions. Each was exercised again after implementation.

On macOS with Node 24.20.0 the primary replay modeled three cores for admission. It did not change OS affinity. Each phase used three independent directories with four same-named but different files each, 30 ms of synthetic CPU per file and two requested workers per suite. Admission granted one worker to each suite. All receipts matched their own tree. Each pair below comes from the same invocation. Runs 1 and 2 are earlier development samples and run 3 includes the final supervised syntax preflight.

| Run and phase | Wall s | Worker CPU s | Controller CPU s | Runnable mean / peak | Interactive p95 ms | Probes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 unloaded | 0.802 | 0 | 0.034 | 5.57 / 8 | 1.167 | 74 |
| 1 independent | 0.228 | 0.885 | 0.016 | 8.50 / 9 | 2.622 | 21 |
| 1 scheduled | 1.550 | 0.870 | 0.085 | 4.67 / 7 | 1.478 | 142 |
| 2 unloaded | 0.801 | 0 | 0.028 | 3.33 / 5 | 1.235 | 73 |
| 2 independent | 0.217 | 0.867 | 0.012 | 9.50 / 10 | 1.190 | 20 |
| 2 scheduled | 1.564 | 0.882 | 0.096 | 4.50 / 6 | 1.234 | 144 |
| 3 unloaded | 0.800 | 0 | 0.030 | 4.71 / 8 | 1.158 | 76 |
| 3 independent | 0.214 | 0.871 | 0.014 | 9.50 / 12 | 2.427 | 20 |
| 3 scheduled | 1.557 | 0.898 | 0.080 | 5.42 / 7 | 1.153 | 144 |

Scheduled p95 relative to unloaded was 1.266, 0.999 and 0.996. The first missed the 1.20 target. Results are too short and variable to certify sustained latency. Final scheduled suite makespans were 0.450, 1.040 and 1.557 seconds, compared with 0.207, 0.208 and 0.213 seconds independently. The conservative grants, queue backoff and process supervision cost substantially more wall time on tiny jobs. Runnable samples on macOS are system-wide ps snapshots. Linux PSI is unavailable on this machine. No sustained Linux target was evaluated.

The pinned OpenCode 2.3.2 integration ran two simultaneous native shell requests using separate sessions and different checkouts, verified unique receipts and attribution, then cancelled a silent command and checked for an empty active ledger. It used an isolated server and directly supplied the session's tool correlation event. No provider account or model call was used. This proves the engine shell API integration, without identifying whether the persistent pipe or fallback handled a particular call.

For a separately prepared disposable Linux service with delegated CPU control, append `--delegated` to the sustained replay command. It requires successful weight setup and a populated execution scope at launch for every scheduled suite. The ordinary replay never requests service isolation. Neither mode creates or edits an installed service.

### Focused checks

From the repository root, with dependencies prepared in the isolated worktree, these commands exercise admission, supervision, provider integrations, ownership policy, CLI coverage and the shared phone presentation.

```sh
export npm_config_offline=true
cd desktop
node --test --test-concurrency=1 --test-timeout=20000 test/{compute,host-capacity,host-pressure,task-limits,botkins-engine,routine-scripts,script-commands,terminal-signin,model-refresh-and-cli-updates,jobs,providers-acp,providers-claude,providers-codex,providers-opencode,providers-pi,botkins-host,botkins-harness-core,botkins-harness-gate,botkins-harness-tools,botkins-harness-surface,copilot-controls,copilot-runtime-settings,owner-parity,terminal-coverage}.test.mjs
./node_modules/.bin/tsc --noEmit
npm run link:check
npm run check:gates
cd ../mobile
npm run typecheck
node --import tsx --test --test-concurrency=1 tests/{host-resources,unified,teams,team-grants}.test.ts
```

The final run passed all 516 selected desktop tests and 46 selected mobile tests with no skips. Desktop and mobile typechecks passed. The Link mirror matched all 124 files and UI gates passed with their existing baselines. Earlier in development a provider update fixture reached npm because its injected runner was bypassed. The registry returned 404 for the fixture package and no package was installed. The updated path respects the injected runner. Subsequent checks used npm offline mode.

Native Windows process behavior, Linux service delegation and PSI, an installed Electron build, rendered desktop and phone screens, live paired transport, and third-party providers' own shell choices still need native validation. The Windows admission test simulates the provider permission boundary. The Linux parser fixture uses synthetic process records.
