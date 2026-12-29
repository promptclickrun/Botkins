# Regression checks beyond the development tasks

Freeze the implementation before the first full replay. Use these checks to find regressions and describe limits. They cannot select a winning combination. Record all errors, including those shared by both hosts. A fix prompted by one of these cases needs a general explanation, a separate reproduction and fresh evaluation data. Never add a rule for a prompt, language, benchmark ID, provider script or expected output.

## Ordinary two-turn conversations

Use all 80 two-turn conversations in [FastChat v0.2.36](https://github.com/lm-sys/FastChat/tree/v0.2.36/fastchat/llm_judge/data/mt_bench), ten per category. The source predates this work. Keep the texts outside this repo. Fetch only the published question and reference files and verify their SHA-256 digests before using either. Never execute any generated text.

- For the 30 conversations with published answers, replay both reference replies as ordinary assistant messages. Also run a separate stress condition. Divide each reply at its first paragraph break when there is one and put explicit progress between the parts. Do not change the text within either paragraph. Keep conversations with no break in the denominator and show how many actually split.
- For the other 50 conversations there is no reference answer in this source. Check delivery and cross-turn history with one unique marker per reply. Report those results separately. A marker can only test continuity.
- Compare the pinned host and its clients, the current defaults and a separate experimental profile. Use a new conversation for each example and condition. Rotate the builds within each of ten blocks. Fix the scripted provider, model label and reasoning effort across builds. Use identical account fixtures with learning disabled. The provider cannot request any effect. Run these without installing third-party tools or loading any personal data.
- The primary check is whether both replies survive in full, once, in order in the stored messages, the paired Link stream and both collapsed timeline projections. Ignore only outer whitespace on a reply part. Also check whether the second model request receives the first question and answer. Report missing history, any additional requests, questions or operations and any change in input bytes separately. Do not include prompt or answer text in the report.
- This is a delivery regression test using MT-Bench inputs. There is no judge, model quality score, time comparison or live inference. The scripted answers are unrelated to how a production model might respond. The two conditions reuse source conversations. Do not count them as independent observations.

Run from `rust/tests/task-outcomes` with the three build paths in the main guide.

```sh
base=https://raw.githubusercontent.com/lm-sys/FastChat/v0.2.36/fastchat/llm_judge/data/mt_bench
curl -fsSL "$base/question.jsonl" -o "$out/questions.jsonl"
curl -fsSL "$base/reference_answer/gpt-4.jsonl" -o "$out/reference.jsonl"
node transfer.mjs "$out/questions.jsonl" "$out/reference.jsonl" > "$out/transfer.jsonl"
node transfer.mjs --report "$out/transfer.jsonl"
```

## Answering an ordinary question without tools

Use the same 30 conversations with public answers for a first-turn comparison across all seven programs. These are the reasoning, math and coding subsets. There are no new independent source conversations. Run only the original build, the current defaults, Oppi, Pi, Hermes, Codex and OpenClaw. Reuse the interfaces, routing checks and isolated installations of the file comparison. Give each run an empty working directory. Keep the public question and first answer unchanged except outer whitespace. Never provide an action. Do not execute text, run any example code or save any text in the report.

Rotate the starting program for each question. Reverse direction after each block of seven. Run all 210 attempts in series on an otherwise quiet machine. The primary check requires one main request with the full question, matching routing labels, zero operations, successful completion and the entire answer once in plain text or over Link. Allow CRLF and outer whitespace. Count auxiliary requests separately. Count failures and timeouts in the denominator. A scripted reply tests delivery and the work a harness adds to an ordinary turn. It cannot test answer quality.

On successes show medians and 90th percentiles for elapsed time and request bytes. Include failed calls in the overall traffic count. Measure from process launch through CLI exit or retrieval of the completed Link message. Include starting the Botkins host and preparing a paired project. Exclude installation, writing CLI configuration and creating synthetic inputs. Show time to first main request separately. These paths have different setup responsibilities. Use the numbers to locate overhead within an interface. Do not rank interactive response time or combine these observations with tool work, warm reuse, local inference or screen rendering.

```sh
node ordinary.mjs "$out/questions.jsonl" "$out/reference.jsonl" > "$out/ordinary.jsonl"
node ordinary.mjs --report "$out/ordinary.jsonl"
```

## Unmodified computer tasks

Run the repo's [computer benchmark](../computer-bench/README.md) against both release hosts. Use its existing four Linux tasks, both plans and both approval settings. Keep model decisions scripted. Inspect each app's independent final state, tool and model calls, window reads, driver failures and approval counts. Use an isolated display, an empty home and a private session bus. Disable simulated model thinking with `--think 0`. No production computer or account participates. A fast run with the wrong state fails. No elapsed time claim follows from this small set.

## How often does a log preview help on existing files?

Use all 16 public `*_2k.log` files in [Loghub](https://github.com/logpai/loghub/tree/dd61d0952749ee7963bde24220d1be5ede023033). Keep the original files and license outside this project. The collection is available for research or academic work under [its license](https://github.com/logpai/loghub/blob/dd61d0952749ee7963bde24220d1be5ede023033/LICENSE). Cite Jieming Zhu, Shilin He, Pinjia He, Jinyang Liu and Michael R. Lyu, *Loghub: A Large Collection of System Log Datasets for AI-driven Log Analytics*, ISSRE 2023. Keep all contents local, treat them strictly as data and publish only counts.

Freeze the readers before downloading or opening the logs. Use fresh workspaces. Compare original Botkins, current defaults and the five installed CLIs from the development comparison. Rotate their order by file. Use the same scripted provider and read policy. Do not send logs to a model. The only permitted shell reads print the full file or three known lines from a fixed filename. No content from the files can enter a command or appear in a report.

1. For a single default read, count distinct nonblank source lines that arrive verbatim anywhere in the tool text. Ignore the line ending only. A repeated line counts once. This checks literal availability, including a line contained in a longer one. It cannot establish position, comprehension or the value of a summary. Compare `read-runs`, `log-outline` and both together with defaults. The primary check is how many files gain or lose even one distinct line. Record losses even when a larger gain occurs in the same file.
2. For a separate explicit request, ask for the lines at 10%, 50% and 90% of the file, rounding up from one. Compare the additional `ranges` arm against the same defaults. Measure whether all three strings arrive, the number of retrievals and request volume. Report a repeated, empty or otherwise non-distinct target separately. A supplied line number makes this a different task from the default read.
3. For each arm include every file, program error, context limit and timeout. A missing observation invalidates the aggregate. Never pool the two tasks. Omit latency and economics. These are tests of retrieval under fixed decisions on one collection, without a claim about traffic frequency, the best answer, safe operation of an external service or who has the best harness.

### Reproduce the log research check

Run from `rust/tests/task-outcomes` with both release paths and the five CLI paths from the [comparison guide](README.md#other-harnesses). Keep the files in a private, temporary directory. The runner checks all file and license digests. It uses a fresh copy and the license for each process. It sends tool results only to the local scripted endpoint and records counts and hashes. The script provides a constant acknowledgement. No model interprets the logs.

```sh
data=$(mktemp -d)
source=https://raw.githubusercontent.com/logpai/loghub/dd61d0952749ee7963bde24220d1be5ede023033
node -p 'Object.keys(require("./loghub.json")).join("\n")' | while read -r file
do
  curl -fsSL --create-dirs "$source/$file" -o "$data/$file" || exit 1
done
node loghub.mjs "$data" > "$out/loghub.jsonl"
node loghub.mjs --report "$out/loghub.jsonl" > "$out/loghub-summary.json"
```

Each file has 2,000 lines. Preview uses one implicit read. Positions requests lines 200, 1,000 and 1,800. A known position can have the same text as another line, so the report also counts files with three unique targets. A successful read, a verbatim match and a correct diagnosis are three different things. This comparison makes no diagnostic judgment.

## Ordinary desktop history

Use each checkout's own built desktop and corresponding release host. The delivery study in the main comparison deliberately holds the renderer constant. This check changes the whole application. Use the existing [chat](../../../desktop/test/chat-perf-bench.mjs) and [thread list](../../../desktop/test/threads-perf-bench.mjs) scripts without changing them. Verify both versions of each script match the pinned baseline. These fixtures predate the additional answer fields.

- Run the chat with the original 2,000 messages and 200 other chats. Check that the oldest message remains reachable, check page errors, then compare opening the chat, scrolling, switching chats and drawing a simulated stream.
- Run the list with 1,200 chats of 20 messages each. Check the visible rows and any page errors. Compare time to the first row, scrolling and the cost of updates in another chat.
- Use a private display, fresh workspaces and the same Electron version. Run three blocks per script in baseline first, candidate first, baseline first order. Keep any smaller setup checks separate. Count errors and retain unsuccessful runs. The runs repeat a single fixture per script. They can signal a regression. They cannot validate production frame rates, typing latency or physical phone behavior.

Run from each checkout's `desktop/` with `BOTKINS_HOST=rust` and `BOTKINS_HOST_BIN` set to the corresponding absolute release path. Give each run a new home and output path. Use the existing scripts' synthetic workspaces and no user credentials.

```sh
npm run build
node test/chat-perf-bench.mjs --out "$out/chat.json"
node test/threads-perf-bench.mjs --json "$out/threads.json"
```

### Verify the simulated updates separately

A setup check exposed two problems in the original desktop scripts. The synthetic counters start at one or two billion, below the timestamp where the Rust host starts numbering updates. The window deliberately ignores old updates. The old thread script also expects Home to show a band and the bot page to open the whole list directly.

Keep the original study above. Run the **pinned** scripts from both desktop directories, using absolute script paths under `$CONTROL/desktop/test` for both versions. Keep the process working directory in the desktop build under test. Count a missing list or an empty stream as a failure even if the script returned zero. Exclude those steps from timing claims.

As a separate diagnostic, repeat the same blocks with the **updated** script paths from the candidate for both versions. Keep the seeded content, update counts, cadence, environment and app builds fixed. Open the bot page with the existing test helper, then time the click on All threads. Start the synthetic sequence above the current workspace snapshot. Require the window to show the end of the sample stream. After timing each series of list updates, send a visible title change that depends on the final sequence number and verify it reached the list. A missing confirmation invalidates that timing. Keep the two script versions separate. Only test code changes for this comparison.
