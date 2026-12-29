# What changed in the harness

Compare with [the original host](https://github.com/promptclickrun/Botkins/tree/f636d20e6e71f71e8483bf9698bf32f462a4047f). Start with the ordinary build. Keep `BOTKINS_EXPERIMENTS` unset and Code Mode in its original state. The engineering trials run only in the process that opted in. Neither the scorecard nor a scripted test chooses a model, changes a default or authorizes a rollout.

## Review the defaults first

| What someone should notice | Where to start reading | Independent check |
|---|---|---|
| A proposal and its final note both stay in the chat. Genuine progress stays under work. | [Transcript](../../../crates/bk-talk/src/transcript.rs), [answer parts](../../../../mobile/docs/link-contract.md#answer-parts), [task handoff](../../../crates/bk-tasks/src/dispatch.rs) | [Shared cases](../../../../contracts/answer-delivery.json), [terminal](../terminal.mjs), [upgrade](../pairing.mjs), [paging](../answer-pages.mjs), [render and copy](../multipart.mjs) |
| A correction or Stop can prevent a pending action, even with no text on screen. Retry preserves the corrected request. | [Admission](../../../crates/bk-core/src/instruction.rs), [steering](../../../crates/bk-engine/src/steer.rs), [native calls](../../../crates/bk-next/src/native/admission.rs) | [Delayed proposals and active changes](../instruction-link.mjs), [retry and review](../../../crates/bk-engine/tests/steered.rs) |
| A second attempt cannot silently repeat a recognized change just because the tool call ID changed. | [Reservations](../../../crates/bk-core/src/operations.rs), [phone](../../../crates/bk-mac/src/phone.rs), [Mac](../../../crates/bk-mac/src/mac_tools.rs), [MCP dispatch](../../../crates/bk-mcp/src/dispatch.rs) | [Approval cards and outbox](../consent-link.mjs), [persistence and refusal](../../../crates/bk-engine/tests/effects.rs) |
| A phone can report incomplete calendar coverage or a conflicting Home reply. An old peer can keep using its existing request format. | [Calendar](../../../../mobile/src/device/agenda.ts), [Home](../../../../mobile/src/device/home.ts), [Link](../../../../mobile/docs/link-contract.md) | [Phone adapters](../phone-replay.mjs), [host and simulated phone](../../../crates/bk-mac/tests/phonetools.rs) |

There are limits. Existing history can lack segment boundaries. No upgrade can infer those reliably. Stop cannot recall a change that already left the host. A saved reservation means the operation may have started. It never proves success or grants permission. Unknown shell commands and custom services can hide equivalent changes in different arguments. Check authoritative state before retrying an uncertain change.

## Keep the experiments separate

The [switch list](../README.md#isolating-and-reverting-a-trial) names the individual tests and the checks each must pass. Read results in these groups.

- **Measurements.** The [transport ledger](../../../crates/bk-proto/src/outcome.rs) counts attempts, including rejections. The [host timeline](../../../crates/bk-engine/src/outcomes.rs) groups work by turn and worker. The [client clock](../../../../desktop/src/shared/answerTiming.ts) needs the sending client and a complete reply. Do not add worker usage again, price an unknown attempt at zero or use a storage timestamp as a screen measurement.
- **Tool choice.** Compare authorized definitions and tool availability before measuring what the model chose. The optional [hint](../../../crates/bk-tools/src/guidance.rs) uses words for calendars, wiki and mail and recognizes explicit tool names. A scripted model obeying a hint establishes that the definition arrived. A free choice needs a separate test.
- **Recovery and scheduling.** Inspect [finished calls in Code Mode](../../../crates/bk-next/src/codemode/finished.rs), [parallel reads](../../../crates/bk-next/tests/native/parallel.rs), [MCP metadata](../../../crates/bk-next/src/native/mcp/cache.rs) and [history](../../../crates/bk-next/tests/native/projection.rs). Reject a saving that depends on stale approval, a lost sibling result, omitted evidence or a late effect.
- **Evidence and completion.** A fresh agenda, a named range of source lines and a verified device setting require different evidence. The [template experiment](../../../crates/bk-core/src/objective.rs) recognizes only two narrow English forms in [eligible private chats](../../../crates/bk-engine/src/harness/completion.rs). It can finish a fully checked empty day tomorrow or report a single verified lamp or light setting. Keep any saved synthesis calls local to these cases. The [release contract](../../../crates/bk-tasks/src/release.rs) accepts evidence from host code. Each publishing service still needs a trusted adapter and its own proof of publication.
- **Presentation.** Check the artifact and its controls after reconnect. A saved description cannot satisfy a request for an interactive card. [Expansion checks](../expansion.mjs) use local services.

## How to interpret a result

Review a lost or gained result before comparing speed. Keep a deliberate blocker separate from an incomplete answer. Compare the original host against current defaults before comparing any experimental arm. Report the cost of the unsuccessful attempts too.

Use [ordinary conversations and existing desktop tasks](../transfer.md) to detect regressions outside the development examples. Repeating a task across languages, presets, seeds or display sizes cannot turn it into an independent sample. Record a new failure as a regression test. Any fix needs an explanation that applies beyond that test and new evidence from different tasks.

A production claim also needs [fresh registered comparisons](../registration.md), representative model decisions, actual user effort, independent reviewers, pricing and display evidence. The [review tool](../review.mjs) and [rollout checks](../rollout.mjs) prepare or inspect records offline. They cannot supply those observations.
