# Continuous improvement: switches, rollout and rollback

Three parts ship together and are all off by default:

| Part | Host switch | Link capability | Code |
| --- | --- | --- | --- |
| Owner learning policy (one setup question, quiet history, Undo) | `BOTKINS_ENABLE_LEARNING_POLICY=1` | `learning-policy-v1` (`learningPolicy`, `setLearningPolicy`) | `desktop/desktop/learning-policy.mjs`, `learning-rules.mjs`, `hill-climber.mjs` |
| Goals > Following up (private matters, independent checks) | `BOTKINS_ENABLE_FOLLOWING=1` | `continuous-improvement-v1` (`improvementRead`, `improvementMutate`) | `desktop/desktop/improvement/` |
| Rolling recommendation context for Proactive | Test harness only: `recommendationContext` | none | `desktop/desktop/proactive-recommendations.mjs` |

While Following up is on, the host runs each private follow-up on the existing chat schedule tick
(`desktop/desktop/improvement/follow-up-runner.mjs`). A check reads the owner's private chat the follow-up came from
and asks the assigned bot's model what changed since it last told the person and their answer. A check that fails or
can't read its source stays pending and retries; it is never treated as resolved. An alert is posted in that private
chat, with its delivery ID as the run ID, in the same save as its receipt and the next check. When the person replies
directly to that alert, the bot gets a `follow_up_answer` tool for that turn only, and the answer is recorded against
that exact alert for the next check to compare against. "Remind me" is recorded only with the exact time the person
gave (`remindAt`). The runner then sends that one reminder, and a later answer, snooze, stop or handled replaces it.
The source is re-read and its private audience re-checked after every await and just before the commit. A post is
saved with its receipt or not at all. Neither needs learning or unsolicited suggestions.

With no switch set, a host behaves like the earlier release. It advertises neither capability. Proactive keeps the eight-line
baseline (`lines8`), and learning follows the earlier per-bot `selfImprovement` switches. Phones and desktops show the new
Settings and Goals sections only when the selected computer advertises the capability.

The CLI commands for learning (`botkins learning status`, `botkins learning on`, `botkins learning updates off`,
`botkins learning agent <bot> off`, `botkins bots learning <bot> --history` and `--undo-change`) are in
[desktop/docs/terminal.md](../desktop/docs/terminal.md).

## Choosing the recommendation context

Do not set `recommendationContext` from a preset length. Select a variant only from the paired benchmark:

```sh
cd desktop
node test/recommendation-bench/run.mjs --host          # table and review notes
node test/recommendation-bench/run.mjs --host --json   # the same as JSON
```

The run replays the versioned synthetic set (`test/recommendation-bench/`) through the real proposer, verified read,
audit and receipt path. A variant can be selected only when all of these hold:

- Every critical changed-fact and requested-reminder fixture passes.
- It has fewer duplicate alerts than `lines8`, and held-out recall and scope isolation do not regress.
- Provider counters are measured and matched (input, output, cache reads and writes) for both arms. Estimates never rank.

Among passing variants, pick the lowest counter-priced cost, then p95 latency, then the simpler layout. If none pass, keep
`lines8`. The committed evidence is `desktop/test/recommendation-bench/host-results.txt`. It has no measured counters,
so the default stays `lines8`.

## Staged rollout

Each step needs a separate approval. Nothing in this repository turns a step on.

1. Internal hosts: set the two environment switches on hosts we own. Proactive stays on `lines8`.
2. A small opt-in group of owners, then a larger one. Keep a control group on the earlier behavior.
3. Recommendation context only after a benchmark run with measured counters passes the gate above.

Move to the next step only when the comparison below shows no regression.

## Aggregate comparison after each step

Compare the group against the control by provider and workload, from aggregate counts only. Never log prompts, source text
or a person's matters.

- Repeat interruptions per resolved matter
- Missed actionable changes (critical fixture misses, reported misses)
- Repeat corrections per comparable turn
- Verified recoveries reused, and learned changes undone or reverted
- Inference usage: model calls, input and output tokens, cache reads and writes, cost per 1,000 rounds
- p50 and p95 latency, warm and cold

Revert a step if any of the first three gets worse or usage rises without a matching gain.

## Rollback

Rollback switches behavior off and keeps people's data. It never deletes or rewrites:

- the learning record (consent, opt-outs, receipts and history),
- proactive preferences,
- private matters, their checks, lifecycle and delivery history.

To roll back:

1. Unset `BOTKINS_ENABLE_LEARNING_POLICY` and `BOTKINS_ENABLE_FOLLOWING`, and restart the host. Devices stop seeing the
   capabilities. Learning falls back to the per-bot switches.
2. No Proactive change is needed on a running host. It uses `lines8` and has no setting or environment variable for
   recommendation context. In a test harness that constructs `Workspace` directly, omit `recommendationContext` or pass
   `recommendationContextRollback: true` to override the test variant and restore `lines8`.

Turning the switches back on restores the same consent, opt-outs, rows, checks and history.
`desktop/test/improvement-integration.test.mjs` checks this round trip on one host, and
`desktop/test/proactive-recommendations.test.mjs` checks the context override.
