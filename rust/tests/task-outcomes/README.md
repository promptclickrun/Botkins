# Task outcome experiments

First [review the defaults and the limits of each trial](results/review.md). Run [independent regression checks](transfer.md) for ordinary conversations and four existing computer tasks. Keep them separate from the synthetic development cases below. Count each source conversation or task once per condition, even if it has many turns, variants or random seeds. Never use a replay of a known answer to claim better model judgment.

The frozen control is Botkins `f636d20e6e71f71e8483bf9698bf32f462a4047f`. The development suite uses synthetic sources, disposable accounts and a loopback model script. It needs no live credentials. Run these commands from `rust/` with Node 24 and the repository toolchain. Install the locked mobile dependencies in both trees for phone tests.

```sh
node --test tests/task-outcomes/*.test.mjs
cargo build --locked -p bk-host -p bk-cli -p bk-compute --bins
node tests/task-outcomes/check-host.mjs
export OUTCOMES_CONTROL=/absolute/path/to/frozen/rust/target/debug/botkins-host
node tests/task-outcomes/repo-replay.mjs > repo.jsonl
node tests/task-outcomes/phone-replay.mjs /path/to/frozen/mobile --full > phone-control.jsonl
node tests/task-outcomes/phone-replay.mjs ../mobile --full > phone-candidate.jsonl
```

The Linux host job runs `check-host.mjs` against the current build. It checks both terminal formats, including an unmarked answer followed by progress and an addendum, repository spans, an empty and a partial agenda, a formatter failure, a lost device reply and a proposed change to the wrong target. It also exercises Stop, corrections and duplicate calls in both modes with a simulated phone and a temporary MCP outbox. This regression check requires no second installation or other harness.

Build the frozen version separately. Use `OUTCOMES_BOTKINS` to pin another candidate executable. The same commands accept a release build. Keep executable profiles identical within a comparison. The repository pilot alternates order, starts clean hosts and pairs a client over Link. It checks actual files, revision, evidence returned to the provider and the answer retrieved over Link. The named-line exercise allows sequential offsets or a supported multi-range call. It measures tool use separately from the blind wide-file test. Pass `--full` for all development cases.

The phone runner uses the indicated source tree's actual calendar and HomeKit tool adapters. It replaces OS dependencies with simulated sources. It measures connector processing, excluding inference, network, hardware and screen rendering. It tests resolved tool arguments. It cannot assess natural-language planning. Late and failed actions may correctly remain unverified. A repeated HomeKit delivery is injected directly at the adapter boundary. A duplicate in this probe does not by itself establish that the transport delivers twice.

### Cross an upgrade with the original pairing

```sh
export OUTCOMES_CONTROL_MOBILE=/absolute/path/to/frozen/mobile
export OUTCOMES_BOTKINS=/absolute/path/to/current/rust/target/release/botkins-host
export OUTCOMES_CONTROL=/absolute/path/to/frozen/rust/target/release/botkins-host
node tests/task-outcomes/pairing.mjs > pairing.jsonl
```

The runner creates a temporary workspace on the control host. It pairs two Link clients, sends the six delivery fixtures and reuses the same workspace and pairing keys across the host upgrade. One client keeps its old library. The other uses the new library. A third client pairs after the upgrade. All three compare the watched chat with a separate page request. Then they reconnect and check again after a host restart. The replay uses iOS and Android protocol profiles and each checkout's actual desktop and mobile timeline code. It cannot measure a physical screen, focus or alerts.

Expect 84 observations from 12 submissions. Read `build` as the host that originally saved the answer. Earlier answers may already be missing parts or separators. The upgrade must preserve the recorded history exactly. It cannot reconstruct the original boundaries. All 54 observations of **new** answers must preserve text, segment identity and order, show no progress as a reply, and keep the host's private fields off Link. A replay cannot incur another generation. `--quick` selects the first two cases for troubleshooting.

The separate `multipart` group uses the same six responses. Run one case from `rust/` with `node tests/task-outcomes/multipart.mjs --width 420 --arm botkins --task proposal`. The renderer checks all stored parts and their text with work collapsed, with at least one part in view. On long replies, it moves to the middle of the scrollable area before the server page is replayed. A change of more than one CSS pixel fails. The copied text is measured at the shared copy function, without claiming access to the OS clipboard.

The same group runs `node tests/task-outcomes/answer-pages.mjs`. It reconnects a real Link client after 60, 61 and 125 final segments, with progress between parts in the latter two cases. `visible` counts initial replies in the collapsed phone timeline. Expect zero, one and two preceding pages respectively, all parts in order and one generation per answer. Reading an older page uses no new provider calls. The desktop check also withholds the proposal on reload and checks that the renderer recovers it through the page bridge.

### Check what actually changed

For both sets of checks, use the same two executable paths and mobile trees as the upgrade replay. The scripts create disposable workspaces and credentials. Neither has an external destination.

```sh
node tests/task-outcomes/instruction-link.mjs
node tests/task-outcomes/consent-link.mjs
```

The first test sends the ordinary Link command for a correction or Stop while a tool-only generation is still waiting to return its proposal. Another case changes direction after the simulated iPhone has already applied the setting. Compare the accepted user row, the instruction in the next provider request, dispatches, native writes, observed lamp state and final reply independently. A room name alone cannot demonstrate that the lamp stayed on. Both candidate arms must pass all six cases in default and Code Mode. The `original` arm keeps its failures.

The second test uses the real approval card and a local stdio MCP service that writes names only into a temporary journal. Each distinct note must get one decision, with the intended recipient and message visible. Submit an approval after correcting or stopping the request, and try sending the same note again under a new provider call ID. Also end the service immediately after it records a note. Check the journal even if the provider saw an error. A second prompt for an uncertain send fails the test even if the second dispatch was blocked. This checks the approval data and the Link interaction. Count rendering and physical taps separately.

## Other harnesses

Install the CLIs independently. Set `OUTCOMES_PI`, `OUTCOMES_OPPI`, `OUTCOMES_CODEX`, `OUTCOMES_HERMES` and `OUTCOMES_OPENCLAW` to their executables when unavailable on PATH. The runner gives each program an empty home, isolated working directory and loopback provider URL. The synthetic script can request a fixture read or a fixed local file display command. No external writes are part of the experiment.

```sh
node tests/task-outcomes/compare.mjs --repeats 3 > results.jsonl
node tests/task-outcomes/compare.mjs --harness control --harness botkins --task wide
```

The file digest and byte count for each task and seed are pinned in `comparison-sources.json`. Each program must actually supply the hidden records. The script quotes the returned labels. An independent check compares them against the generated fixture and exact format. A missing record fails. The runner checks exact text and clean exit separately and the reporter recomputes each verdict against the observed record count and declared tool budget. A wrong first path is intentional in recovery. Wide is deliberately limited to one default read. These measure identical requests and harness behavior under fixed decisions. They cannot rank model intelligence, UX or production economics. Request bytes include protocol and tool schemas. They do not estimate tokens. CLI elapsed runs from spawn through exit. Host elapsed runs from submission to Link retrieval, including detection delay. Setup is reported separately and includes host launch, onboarding and pairing. Compare both cold total and tool round trip, and inspect adapter errors before reading timing.

## Reproducing the comparison

Use two release builds for timing. Keep the matching `botkins` and `bk-exec` next to each `botkins-host`. From the repository root, first set `CONTROL` to an independent checkout of the pinned revision and install dependencies with `npm ci` in both mobile trees and both desktop trees. The host tests use a synthetic provider. Do not pass an API key or use a signed-in home as the test directory.

```sh
export CONTROL=/absolute/path/to/frozen
(cd "$CONTROL/rust" && cargo build --locked --release -p bk-host -p bk-cli -p bk-compute --bins)
cd rust
cargo build --locked --release -p bk-host -p bk-cli -p bk-compute --bins
export OUTCOMES_CONTROL="$CONTROL/rust/target/release/botkins-host"
export OUTCOMES_CONTROL_MOBILE="$CONTROL/mobile"
export OUTCOMES_BOTKINS="$PWD/target/release/botkins-host"
export CHROMIUM_PATH=/usr/bin/chromium
out=$(mktemp -d)
node tests/task-outcomes/suite.mjs --output "$out"
node tests/task-outcomes/report.mjs "$out" > "$out/summary.json"
```

Use `--group` one or more times on `suite.mjs` to split the run. Use a separate directory for a rerun. Files open exclusively and a failed probe retains its raw records for inspection. Summarizing requires every probe, matching executable fingerprints, intact row checksums and the declared counts. Run the probes sequentially on an otherwise idle machine. Record the exact CLI versions, runtime, CPU allowance and build switches alongside results. No CLI is installed by this runner.

A comparison also records the Node runtime, CPU parallelism, operating system, architecture and hashes of the fixtures, clients and programs used. The launcher hash alone cannot identify all packages behind it. Keep versions and extension revisions with the results. Native probes compile or accept one pinned test executable via `OUTCOMES_NATIVE_TEST`. Every group checks the program and fixture digests again before writing a manifest. The reporter rejects changed sources, mixed environments, mismatched executables and incomplete samples. Run it from the checkout that produced the files.

| Group | What it measures | Interpretation |
|---|---|---|
| `rivals` | One extraction task in seven conditions with fixed retrieval decisions and a separate targeted search | Only the initial seven contribute to the main comparison. Search uses the irregular source again. The three-switch trial and the single-switch probes have separate rows. |
| `logs` | The separate log preview and search follow-up | Keep the known inputs separate from the 27 new seeds in the same format. |
| `changes` | Six phone interventions and seven MCP permission cases in both modes | Compare the final reply, observed effects and user decisions separately. Both current phone paths and current connected-tool dispatch must pass. |
| `multipart` | Desktop send, streamed Responses items, two widths and the original and upgraded hosts | Require the exact ordered text, copy result and one submission. Inject a reconnect twice in the middle of reading, check focus and scroll, and reload from the new page. |
| `terminal` | The installed CLI and a private headless host, using one streamed Responses generation | Compare plain output with JSON for ordered, equal and commentary-only parts. Include a phase found only in the opening item or only in the final snapshot. Score the complete text and separators. Count background title requests separately. |
| `portable` | Nine calendar, device and release cases using the same shell and a local JSON service | The provider sees only tool replies. Check command order, target, durable state, duplicate writes, evidence and exact reply. A clarification, partial agenda or blocked release is reported separately. |
| `primary` | All 180 paired development scenarios plus real host discovery, agenda and device dispatch | Phone adapters and paired host workflows have different boundaries. Never pool the two latencies. |
| `warm` | Six independently primed processes per variant and family, each with a real paired phone timeline | Count priming separately and in totals. Only process, transport and identity stay warm. Each task starts a new chat. |
| `display` | The desktop composer, a sender and an observer, two widths and a fresh Link connection | Same desktop renderer for both hosts. A narrow Chromium viewport does not certify a phone. |
| `expansion` | Weather, mail and working forecast controls after reconnect | Includes a deliberate missing-catalog regression. Both controls must fail for the expected reason and the repair must work at both widths. |
| `native` | Release-mode in-process timing, read concurrency, MCP discovery and history projection | Includes priming and fresh processes where declared in each pilot. Tool timing is separate from verified delivery. |

The `native` group normally builds the release integration test with Cargo. To keep the same binary for every process while developing another build, use `cargo test --locked --release -p bk-next --test native --no-run` and copy the indicated executable before changing the source. Set `OUTCOMES_NATIVE_TEST` to the absolute path of that copy. The runner checks its SHA-256 before and after the group.

The routing label `gpt-6.2-astra` and effort `xhigh` are asserted on main comparison requests. The terminal delivery check uses the CLI’s local provider defaults with the same label and no explicit effort. They do not imply that Astra ran. Oppi uses the Hugging Face extension and its pinned Pi binary. Pi runs separately without that extension. Hermes uses its offline option to skip installing unrelated speech dependencies. Codex has read-only access on repository probes and workspace write access only for the disposable service. The service simulates its effects with a local file. Never connect it to a real registry or device. Use `--debug` only for disposable data. Keep any output from that mode out of the scorecard.

The discovery and agenda probes parse the versioned definition attached to the first provider request. A tool name elsewhere in the prompt or a later search result earns no credit. An agenda example has to include both the relative day and view. A legacy date range remains a useful hint with a different call shape. The scripted policy counts correct use, inappropriate hints, ignored hints and absence. It cannot estimate how often a live model will follow a hint.

### Paired warm runs

`warm.json` specifies the arm order, workloads and timing boundary. For each family, run six matched process blocks. Reverse the ordering of the variants in every second block. Each block begins with one fresh installation and priming request per variant. It then runs six measured phone tasks or five separately seeded checkouts. Each turn has a new chat and independent synthetic source. The loopback provider resets its decisions and holds no prompt cache. A reported zero cache hits refers only to this provider.

For the first completed Link update containing the reply, project the actual client timeline with work folded, using the source from the corresponding checkout. Record receipt and end of projection on the sending process clock. Verify the visible ordered text against the independently retrieved saved messages. Require one visible answer and no interim message for these simple tasks. The persisted read cannot start a delivery clock. This measures client logic and transport. Layout and physical display still require separate evidence.

Pair `shadow` with `narrow` for agendas and `protected` with `guarded` for devices to isolate the final template decision. Pair `baseline` with `ranges` for repository reads. The pinned arm is `original`. Report the median ratio on cases solved by both variants, resampling entire matched blocks. Only six blocks and a small number of different phone prompts are involved. Treat the intervals and tails as exploratory. Check rows and coverage separately. In particular, a reply can contain the events from both calendars yet lack confirmation that both were checked.

### Process CPU and idle activity

On Linux, use the normal release host, Node 24, a C11 compiler on PATH as `cc` and the mobile dependencies. Run this on a quiet machine without `OUTCOMES_REFERENCE` or `KEEP`. The optional `--smoke` trial checks the environment. Its observations cannot enter a report.

```sh
node tests/task-outcomes/overhead.mjs --smoke
node tests/task-outcomes/overhead.mjs > "$out/host-cpu.jsonl"
node tests/task-outcomes/overhead.mjs --report "$out/host-cpu.jsonl" > "$out/host-cpu.json"
```

The schedule in `overhead.json` pairs two clean installations in each of ten blocks. It measures 100 matched tasks after ten warm-up pairs. The observer samples the workspace, harness and Link processes with Linux process CPU clocks before submission and after checking the saved and projected answer. This excludes the client, the synthetic model service and trace parsing. Measure elapsed time to the collapsed timeline separately. Every answer, request count and local trace must match the expected condition. The interval resamples whole blocks. `withinTarget` checks the observed median ratio against 1.02 and `upperWithinTarget` applies the same test to the upper confidence limit.

The idle check observes each paired installation over ten seconds with no new submissions. It reports processor use and model calls. An idle window cannot rule out infrequent timers. The separate native-loop timing trial has a narrower boundary.

### Optional cost sensitivity

Run this separately with the same builds. Use a disposable install for the reference tokenizer. No package is added to either app.

```sh
tokenizer=$(mktemp -d)
npm install --prefix "$tokenizer" --ignore-scripts --save-exact js-tiktoken@1.0.21
node tests/task-outcomes/suite.mjs --reference "$tokenizer" --output "$out/volume"
node tests/task-outcomes/reference-report.mjs "$out/volume" > "$out/volume-summary.json"
```

The reference run includes repository reads, portable workflows, calendar discovery, agendas and simulated Home settings. Use the same `--group` option to split it across `rivals`, `portable` and `primary`. The report requires every row from those six probes, a single day, one pair of host binaries and matching source hashes. Mixing a timing run into this folder is an error.

`reference.json` pins the rate card and the tokenizer. Count the instructions, definitions, conversation including returned evidence, and each scripted answer or function call using one compact JSON convention. Include all attempts, helper work, missed objectives and blocker handling. The synthetic 429 occurs at the gateway before generation, so only submitted volume increases. The model receives no usage or price information. This analysis does not affect its decisions.

The first scenario charges every accepted input at the standard fresh rate. The second discounts the longest exact prefix of a prior accepted request on the same objective, separating helper and main requests. Prefixes start at 1,024 tokens and round down to a multiple of 128. Unit cost divides all modeled charges by verified outcomes. A second column excludes separate blocker workloads. No success means no unit cost. Truthful partial replies and discovery-only probes earn no completions.

The `unitRatios` field shows exploratory paired intervals for the candidate's modeled spend per verified outcome divided by the control's. Resample whole source templates, including repeats and modes, within difficulty and family. The repository development pool uses its 60 fixed scenarios. Keep blocker charges in the numerator. An undefined denominator in a resample makes the interval unavailable. The cross-harness comparison follows the same seven-task schedule as the timing run. Targeted search appears separately. The small workflow, calendar and device pools are useful for diagnosing failures only.

The model's actual input framing, hidden reasoning, cache state, bill and quota remain unknown. The simulation measures how sensitive a result is to the amount and reuse of visible text. Never substitute its counts for usage records or use it to promote a change.

### Read the offline scorecard

After the timed suite and the separate cost run finish, build a local report. It checks both sets of manifests and refuses mismatched inputs. Use the same checkout, Node version and CPU allocation as the runs. No service or app settings are involved.

```sh
node tests/task-outcomes/scorecard.mjs "$out" "$out/volume" > "$out/scorecard.html"
node tests/task-outcomes/scorecard-qa.mjs "$out/scorecard.html"
```

Open the HTML locally. Start with the gained and lost outcomes. Select the cold total to compare only tasks every program solved on every input. Individual task medians include the successful runs for that program. The workflow tab separates eligible objectives from correct responses to blockers. Under Botkins, check answer integrity, reading effort, actual writes, permission prompts and warm timing separately. Use Cost to switch between modeled pricing assumptions. Each table can be exported as CSV. The report includes no unredacted prompts, replies or tool results.

In Files, select File mix to see which gains still hold when each file shape is omitted in turn. This diagnostic uses the same measured inputs and excludes the follow-up search. Keep the original schedule as the primary comparison.

The optional QA command uses the desktop project’s Playwright dependency and a local Chromium installation. It checks narrow and wide layouts, keyboard controls, download contents and offline behavior. Supply a second argument to save screenshots in a separate directory.

To include the [public conversation replay](transfer.md), pass its JSONL path as the third argument to `scorecard.mjs`. The Botkins tab opens with Conversations. The page checks that the replay used the same hosts and script revision.

For the [separate log retrieval study](transfer.md#reproduce-the-log-research-check), supply its JSONL after the conversations. In Files, choose Published logs or Known lines. The page rejects a different program or reader. It shows verbatim line coverage and the counts of both gained and lost lines.

Pass the [ordinary questions](transfer.md#answering-an-ordinary-question-without-tools) replay as the fifth argument. In Workflows, select Ordinary questions to inspect the same first replies through the seven interfaces.

```sh
node tests/task-outcomes/scorecard.mjs "$out" "$out/volume" "$out/transfer.jsonl" "$out/loghub.jsonl" "$out/ordinary.jsonl" > "$out/scorecard.html"
```

### Project context and targeted file search

```sh
OUTCOMES_REFERENCE="$tokenizer" node tests/task-outcomes/repo-replay.mjs --project --full > "$out/project.jsonl"
node tests/task-outcomes/project.mjs "$out/project.jsonl" > "$out/project-summary.json"
node tests/task-outcomes/compare.mjs --task search --repeats 30 \
  --harness control --harness botkins --harness large --harness context > "$out/targeted.jsonl"
```

`project.json` fixes six variants on each of the 60 named-location tasks. Use the same current executable for all variants except the original baseline. Test the project tool list alone and in combination with multi-range reads. The lookup stress case asks for the full delegation schema before reading. It never launches a helper. The observer checks the direct definitions, the actual on-demand instruction and the returned definition against the direct one. Each position occurs ten times per variant. To check a single file during development, replace `--full` with `--id repository-ordinary-1`.

`breakEven` and `prefixBreakEven` estimate what fraction of matched tasks can incur the extra lookup before the savings from deferring schemas disappear. They use the two reference prices above. A missing verified result leaves the threshold unknown. Real delegation, retries and worse routing can change the balance. The development signal in `promising` cannot authorize rollout.

The targeted search pilot uses the same files, regular expression and single operation budget on all four arms. Compare the default build with `large-search` using ordinary grep arguments. `context` explicitly requests a count, source details and zero neighboring lines. Keep these results separate from a blind file preview. Every ordinary search still enforces the existing total byte and output limits. A report of partial results remains a coverage gap.

### Check the missed log records

`node tests/task-outcomes/suite.mjs --group logs --output ./local-results` repeats the seven original cases under the four conditions in `log-preview.json`. The additional two probes use the same 30 pairs of log contents from `log-sources.json`. They compare an implicit read with and without the optional preview, then test an explicit search across the same data. Keep these evaluations separate from the original comparison and the cost replay. The result splits the three familiar seeds from the other 27. All share a template. The extra seeds test variation inside the generator and cannot establish generalization to other tasks.

The preview detects a narrow kind of text log with one opaque hex field per repeated template. It abbreviates the common rows in the original prefix without dropping their IDs. It keeps uncommon rows and each template's first and last example, then labels every gap. The sample cannot prove absence or support a claim about an unseen ID. Use an explicit offset and limit to read exact lines. Unknown formats, high variation or insufficient space fall back to ordinary truncation. This is an engineering experiment. A known label still warrants a direct search.

### Optional local synthesis

For a separate model experiment, use the Qwen3 0.6B Q4_K_M GGUF with the SHA-256 in `synthesis.json` and llama.cpp b13799. Verify the file before launch. Bind only to loopback. Run these commands from `rust/`, with the same binaries and CLI paths as above and the server running in a separate terminal.

```sh
sha256sum "$GGUF"
llama-server -m "$GGUF" --alias qwen3-0.6b-Q4_K_M -np 1 -c 8192 \
  --host 127.0.0.1 --port 16439 --no-context-shift --no-webui -ngl 0 \
  -t 3 -tb 3 --cache-ram 0 --no-cache-prompt
```

```sh
node tests/task-outcomes/compare.mjs --local plain --local literal --repeats 6 > "$out/local.jsonl"
node tests/task-outcomes/synthesis-report.mjs "$out/local.jsonl" > "$out/local-summary.json"
```

Only the final answer uses the local model. All arms use the same instruction and the actual tool text each supplied. The second wording runs on the two current Botkins arms only. This checks extraction and formatting separately from tool selection. Context overflow is a failure. The shadow formatter evaluates a proposed answer without changing any delivered answer. Neither its proposed successes nor the local solver's token counts enter a production efficiency claim.

### Optional first-action replay

Use the same model file in a separate server. The script captures the first request to the loopback provider, has the provider end the turn with a fixed reply and closes the harness before asking the model for a proposal. No generated action goes to an application. Keep the desktop packages installed for the Acorn parser. Run a capture check first.

```sh
llama-server -m "$GGUF" --alias qwen3-0.6b-Q4_K_M -np 1 -c 32768 --jinja \
  --host 127.0.0.1 --port 16440 --no-context-shift --no-webui -ngl 0 \
  -t 3 -tb 3 --cache-ram 0 --no-cache-prompt
```

```sh
node tests/task-outcomes/first-replay.mjs --check --only read-1 --only agenda
node tests/task-outcomes/first-replay.mjs > "$out/first.jsonl"
node tests/task-outcomes/first-report.mjs "$out/first.jsonl" > "$out/first-summary.json"
```

Long CPU runs use an explicit 30 minute deadline per local request. After a transport interruption, pass `--resume "$out/first.jsonl"` with the same settings and write to a **new** file. This emits only missing proposals. Concatenate both files before reporting. Every recorded decision, including a miss or an overflow, counts once. The report rejects duplicate, incomplete and mixed-day results.

The input includes each harness's instructions and tool descriptions. The adapter folds leading developer instructions into the system message. Inline Responses tool namespaces with custom grammars stay in that message as serialized definitions. For a request with an inline `exec_command` and no top-level function list it also supplies a small shell schema. The report flags this conversion. Any template-dependent result needs independent confirmation on the native model.

`first-action.json` freezes six file requests and three unrelated controls for each of seven builds, plus three calendar requests and one control per Botkins mode and hint setting. Scope calendar answers to tomorrow in New York and run all phone cases on one local day. Count only a recognizable single action on the named file or calendar window. Parse Code Mode without evaluating it. A multi-step or unfamiliar expression can miss even if it would work. Keep exact no-tool responses separate. A suitable first action is a diagnostic, never a verified completion. Prompt and output counts apply only to this tokenizer.

The smaller synthesis experiment allows 300 seconds per local model request and 330 seconds for its process. The scripted comparison keeps its original 60-second limit.

## Isolating and reverting a trial

`BOTKINS_EXPERIMENTS` is a comma-separated process environment variable. It is read once. Leave it unset for the normal build. Each name below enables one experiment. To turn off a trial, remove that name and restart the test host and harness. Start a fresh process for the next arm. Do not edit a person's saved preferences, transcripts or credentials. Keep the host, client and provider builds, permissions, tasks and clock fixed between arms.

| Name | What to compare | What to check before interpreting any speedup |
|---|---|---|
| `trace` | Private per-objective timing under the existing diagnostics consent | No user text, credentials or payloads. Reconcile rejected and unpriced attempts. |
| `rich-search` | Definitions on leading authorized search results | Names, examples, source and argument constraints match the live catalog. |
| `tool-hint` | One confident read definition on the first request | No unsupported, negated or ambiguous disclosure. Check the first actual request and resulting tool call. |
| `operations` | Per-turn operations and classified read recovery across wrappers | Never reissue an uncertain write on restart or retry. Count children independently of wrapper status. |
| `project-tools` | Load delegation, saving a memory, reactions and emotes on demand in an ordinary native coding project | Keep questions, plans and file tools direct. Respect explicit settings, remembered tool choices and current grants. Measure the cost of retrieving a full definition. |
| `formatter` | Recover a completed read after Code Mode result formatting fails | No extra source call, stale authority or bypass of result filtering. |
| `agenda` | Capability-gated relative days and compact phone agenda pages | Source set, local dates, completeness, cursors and no unnecessary guest lookups. |
| `calendar-pages` | Authorized calendar event pagination through MCP | Keep the same connection and request shape. Check the next cursor, conflicting pages and the 64-page ceiling. A remaining cursor prevents completion. |
| `verified-home` | Resolve one phone target and check its resulting state | One authorized action at most. A lost reply requires reconciliation. |
| `target-guard` | Compare the proposed target with a supported instruction under `verified-home` | A different target must receive zero effects. |
| `ranges` | Bounded source spans for known references | File revision, exact lines and evidence outside the preview. |
| `grep-context` | Search matches with nearby lines | Preserve line attribution and truncation. A search trial uses a different policy from a blind read. |
| `large-search` | Use the remaining plain search budget for files above 256 KiB and up to 2 MiB | Preserve small matches first, check paths again at open, report incomplete scans. |
| `log-outline` | Sample unusually uniform logs with changing IDs | Keep counts, limits, explicit reads and every original field. Label every gap. |
| `read-runs` | Compact runs of repeated lines in large previews | Retain distinct records and their positions. Keep original file access. |
| `error-lines` | Failure context in long shell output | Keep early errors even with a long tail. A failure exit must stay a failure. |
| `short-limit` | One bounded transport retry on an eligible rate limit | Count the rejected attempt. Preserve cancellation and backup routing. Never repeat an effect. |
| `release-gates` | Revision and stage checks on pipeline actions | Require the checked revision and independent release evidence. A successful merge alone proves no publication. |
| `required-jobs` | Wait for required background commands by ID | Unrelated jobs do not block. Check stops and late results. |
| `shadow` | Record a proposed completion and continue the ordinary model loop | Use measured evidence only. A proposal is not a delivered result. |
| `templates` | Deliver a narrowly validated completion instead of requesting synthesis | Compare against `shadow` with identical source settings. Any open requirement must keep the ordinary route. |
| `parallel-reads` | Schedule independent, resolved reads together | Preserve order, permission checks, effect barriers and cancellation. |
| `capabilities` | Reuse scoped native MCP metadata | Recheck the principal, grants, version and invalidation notifications. |
| `literal-rules` | Fast path for exact and trailing-wildcard permission rules | Compare to the existing matcher, including newlines and fallback patterns. |
| `projection` | Project old filtered read results from saved history | Same audience and source. Keep the latest instructions and access to permitted details. |
| `card-catalog` | Supply the built-in catalog when an eligible local card omits it | Ordinary validation, interaction, reconnect and receipt must all work. |

An explicit Retry keeps the latest accepted changes in order. It cannot take over an unrelated turn or use an expired reference. Native phone and Mac changes and approved MCP changes reserve their effects by default, after selecting a device or resolving the command. A task-capable MCP connection reserves the change even when the server finishes immediately. A remote task handle confirms submission only. The task manager still checks the final result. A duplicate call ID, a new call ID and a correction do not authorize repeating the same effect. The host records an objective-scoped fingerprint before dispatch. It contains no result and cannot stand in for permission or fresh evidence. Cancellation or refusal before launch releases the reservation. An interrupted or uncertain launch requires reconciliation. On rollback, check outstanding writes before retrying on an older build.

The `operations` switch adds broader observation and classified read recovery. The `verified-home` switch enables structured Home readback. Removing either switch leaves the dispatch protections in place. A reservation compares effective arguments within one objective. It cannot recognize arbitrary equivalent side effects hidden inside shell programs or custom tools. Local fixtures exercise known adapters and do not prove the behavior of a physical device or a remote service.

Phase 0 delivery, instruction admission, and corrections to ordinary supported phone reads do not depend on an experiment. Remove a build containing a regression in one of those paths through the normal version rollback. Changing an experiment must never grant additional device, server or file access.

## Decision rule

`contract.json` freezes a cost-per-verified-success primary endpoint, joint thresholds and equal weights. `development.sha256` locks the 180 development snapshots. Reserve new sources and prompts for the held-out run. Never train on those results or count repeats as independent cases. The current suite cannot authorize deployment.

The 180 snapshots test source handling across a small set of requests. The calendar and device checks invoke phone adapters without asking a model to choose an action. The repository check supplies the line numbers in one request template. The development report counts matched sources as `sourcePairs` and gives the number of prompt templates exercised under `requests`. Its paired intervals treat snapshots as observations and cannot establish generalization to new prompts. Use the separately registered comparisons for that decision.

`node tests/task-outcomes/score.mjs input.json` scores independently checked objective records. See the offline runner test in `metrics.test.mjs` for a minimal example. For a release comparison, [register a separate held-out plan](registration.md) before running either arm and supply its file as a second argument to the scorer. Self-reported flags cannot replace the registration. Declare eligibility and expected repetitions before running. Pass the complete attempt ledger including rejected generations, tool fees and any warm cost allocated across actual beneficiaries. Pass both gateway and local counts. Omitted cost, client delivery, reviewer or safety checks block an efficiency decision. Billed spend, plan quota and equivalent spend remain separate. Do not export prompts, tool data, exception text or account identifiers to these records.

The scorecard reports successes over all eligible objectives, separately identified blockers, weighted cost and tokens, common-solved latency ratios, all-arm latency, deadlines and effort. Intervals use a paired bootstrap within difficulty strata, clustered by scenario. The exact one-sided upper bound on the risk of any loss supplies a conservative floor for the success difference. Size a fresh evaluation from at least 30 independent pilot pairs. Zero successes and unknown cost make economic claims unavailable. The script never enrolls a user, changes a default or publishes anything.

A clarification and a partial answer still need to reach the originating client. Record the visible, verified message in `client` even though neither status counts as completing the objective. An end time alone cannot confirm that a person could see what was missing or how to proceed. A timeout, cancellation, superseded request or failed run can end without a reply.

The pilot returns a power estimate for the paired primary endpoint, plus the number of independent pairs needed in each difficulty, mode and cache cell. The suggested family minimum retains the observed mix. Reserve `additionalBlockers` separately. Every blocker still contributes to cost, time and user effort. It never earns a success or counts as an eligible pair for power. Only scenarios solved by both arms on every repeat count toward the paired tail. Fewer than 30 distinct scenarios, an empty joint-success cell or an unknown cost prevents sizing. Check that the fresh sample actually reaches each minimum before interpreting the tail.

Review `gains` and `regressions` by scenario and repetition. When one arm adds verified deliveries, the reported incremental amount is the difference in total spend divided by the net extra deliveries. The time difference also includes unsuccessful attempts. Provide `client.endedMs` from the originating clock for failures and timeouts. Missing end times leave this difference unknown. The reference price report applies the same spending calculation separately under each hypothetical price scenario. When verified counts tie and speed and cost move in opposite directions, `tradeoff` reports dollars per second saved or seconds per dollar saved. It uses cost per verified outcome across all attempts and the median time of common successes. Review each difficulty, mode and cache cell in `strata`. These fields never override release checks.

### Blind review of held-out work

For each family, give a coordinator the complete frozen pool, including missing answers and every critical case. Keep it separate from the telemetry. Remove identifiers, version labels, timing, spend and private content from the examples before preparing the packet. Include the latest request, relevant reference material and any required presentation or interaction in `task`. Use only data approved for the two reviewers. Save one JSON object with `registration` set to the registered comparison ID, `family`, `pool: "held-out"`, `sanitized: true` and `pairs`. Include the complete family, even if some tasks have no usable answer. Each pair has a unique `scenario`, a boolean `critical`, and strings `task`, `control` and `candidate`. Use an empty string for an undelivered answer.

Run from `rust/`. The preparation step samples 50 distinct ordinary cases and includes all critical cases. Run it once, before inspection. Keep the input and `key.json` private. Give each reviewer only `packet.json` and a separate copy of `ballot.json`.

```sh
node tests/task-outcomes/review.mjs prepare sanitized.json review-dir
node tests/task-outcomes/review.mjs compare review-dir first.json second.json > differences.json
node tests/task-outcomes/review.mjs finish review-dir first.json second.json differences.json > verdict.json
```

1. Each person independently fills in a distinct pseudonym and selects `left`, `right` or `tie` for accuracy, completeness, relevance and usability. For critical errors, mark the affected answers with `left`, `right`, `both` or `neither`. Give a specific fact or behavior for every choice. Flag material omissions for the independent objective checker too.
2. Compare the two ballots. The comparison reads no key. While still blinded, settle each conflict and fill its `resolution.choice` and `resolution.reason`. Leave the original votes intact.
3. Use `verdict.review` in `experiment[family].review` for the corresponding frozen run. Keep the local redacted examples and reasons for losses. The scorer requires at least as many wins as losses in **each** dimension and no critical candidate errors. Ties remain separate.

The coordinator must verify the independence of the people, the redactions, the source pool and the assignment of critical cases. A script can check consistency and missing judgments. It cannot establish these facts from a pseudonym or a flag.

### Trial stages

`rollout.mjs` assigns a random workspace pseudonym to one arm for a fixed experiment, with nested 5%, 25% and 100% candidate shares. Its command-line entry point reviews a recorded window offline. See `rollout.test.mjs` for the required counts, timestamps, evidence and rollback checks. Keep a concurrent control at each limited stage and collect a full week and at least 200 eligible objectives per arm and promoted family. Compare the registered sample once. Monitor safety continuously. No process in this suite changes production traffic.
