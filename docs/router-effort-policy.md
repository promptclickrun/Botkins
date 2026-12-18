# Botkins Router: effort policy across delegated work

Botkins Router (`desktop/desktop/router.mjs`) gives a chat a level: Lite, Balanced or Ultra. This document describes
how that level works as an effort policy for the whole job. The job is the routed reply and everything the reply
starts: subagents, teammate asks, Task Board jobs and pipeline stages.

The reference framing is GitHub Copilot's Fusion (Single, Cascade and Critique). Since Router v2.1 a workflow
(Cascade or Critique) runs only for work that is both verifiable and long. Each level has its own rule table that
says which workflow it may use.

## Terms

- **Job**: the routed run that began the work, and every run, child and task started from it. Its id is the id of
  that first run (`routerPolicy.job`).
- **Policy**: `{ level, job, depth }`. It is on `run.routerPolicy`, `task.routerPolicy` and, while an inherited turn
  runs, `chat.routerPolicy`. The routed reply has depth 0. Work that it starts has depth 1, and multi-level task
  trees keep carrying the policy so every task and subtask gets routed per task.
- **Pattern**:
  - **Single**: one model answers.
  - **Cascade**: a cheaper model drafts, the decision model judges the draft, and a stronger model takes over when
    the draft is not good enough.
  - **Critique**: a model drafts, 1 to 3 different reviewers (the rule's `critics`) check the draft in parallel, and
    the drafter revises.
    Reviewers come from `reviewer`, `frontier` or `balanced` tiers only (never `fast` models).
- **Role**: the part that a model plays in a step: parent, draft, escalate, review, revise or child. Each role gets
  its own reasoning effort.

## How a step chooses its pattern

Two stages choose the plan, in `router.mjs`:

1. **Route** (`route`, `requiredTier`, `candidates`): the decision scores and the level's bars give the tier the work
   needs. The pool gives the models that can run it per tier: capable of what the turn uses (a picture needs
   vision), large enough for the context. Inside a tier the cheapest model wins, then the person's pool order.
2. **Orchestrate** (`orchestrate`): the level's ordered rule table. The first rule whose `when` matches gives
   `{ pattern, root, efforts, critics }`. Every table ends with a catch-all Single rule.
   - `root` (optional on a rule): the tier the parent runs on for that turn. A rule that names one moves the sticky
     parent there (trace `boundary: "rule-root"`, a cache break); without one the parent stays where it is.
   - `efforts` (optional on a rule): per-role `low` and/or `high` lists that replace the level's for that turn. The
     parent, every worker and a dispatched child take their effort from them (`effortFor(..., { efforts })`).
   - `critics`: how many reviewers a Critique asks for (1 to 3).

The tables are data: `desktop/desktop/router-policy/{lite,balanced,ultra}.json`, each with a `version`. They are
checked once at startup (`validatePolicy`) against the capability dims, patterns, tiers, roles and efforts. A file
that is missing, doesn't parse or fails a check leaves that level on the built-in table (`BUILTIN_POLICY`), and one
error names the file and the field. To try a policy without a rebuild, point `BOTKINS_ROUTER_POLICY_DIR` at a folder
of the three files. Every routed trace, fallbacks and depth-limited ones included, saves the `rule`
that fired and the `policyVersion`.

Rule inputs:

- `verifiable`: the turn will use tools and make changes that can be checked. The decision model answers it in the
  same call as the other scores. When it doesn't, it is rebuilt: `tools >= 0.5` and `max(code, debugging) >= 0.5`.
- `long`: expected multi-step work: `tools >= 0.5` and `complexity >= 0.5`.
- `trivial`: a clear fast command with no code, debugging or deep reasoning.
- `needsAboveRoot`, `rootBelow`, `minRequired` and `min` (dims and `hardness`) narrow a rule further.

The shipped tables:

| Level    | Root tier | Rules, in order                                                                                      |
| -------- | --------- | ---------------------------------------------------------------------------------------------------- |
| Lite     | fast      | Cascade for verifiable, long work past the root; else Single. Never Critique.                        |
| Balanced | balanced  | Critique (1 critic) for verifiable, long multi-file work (complexity and hardness ≥ 0.85); Cascade for verifiable, long work past the root; else Single. |
| Ultra    | balanced  | Critique (2 critics) for verifiable, long work with hardness ≥ 0.70; Cascade for verifiable, long work past a root below frontier; else Single. |

- `hardness` is the higher of two values: complexity, or code or debugging work that also needs reasoning.
- A turn without tools, and a short verifiable turn, run Single at every level.
- Every policy change is scored with the replay harness first (`desktop/test/router-replay.mjs`,
  `docs/router-replay-baseline.md`).
- Fresh routed tasks and pipeline stages pick the tier that task actually needs (`requiredTier`) directly at start,
  with matching reasoning effort, rather than pinning every task to the level's baseline parent tier.
- Reasoning effort: `effortFor(level, model, { role, hard })` returns the first effort in the level's list for that
  role that the model offers. If the model offers no effort levels, the step uses none, and the trace shows none.
- No provider or model is named anywhere in the policy. Tiers come from the person's own pool.

## Limits

- **No artificial job worker budget**: a session that spawns 6, 7, 8 or more tasks, subtasks or teammate asks can
  route every one of them with Single, Cascade or Critique as each task needs.
- **Recursion depth guard**: `MAX_DEPTH = 8` prevents runaway recursive loops. At depth 8, recursive Cascade/Critique
  fan-out stops (the step still picks the right model and effort and runs Single), and `childPolicy` clamps at depth
  8 so downstream tasks still stay routed instead of falling back to unrouted defaults.
- When the depth limit changes the plan, the trace records it: `limit: "depth"` and `wanted: <pattern>`. The line
  under the reply shows "held: recursion depth reached".
- Existing platform limits still apply (e.g. 16 subagents per reply, 8 in parallel, 8 teammate asks per reply,
  subagents cannot start subagents).

## Owner rules for delegated work

`settings.orchestrationRules` is an ordered list on this computer. It starts empty.
It applies to every bot, including bots outside Router chats. It does not change the
model or thinking level of a person's own turn. The Router still plans the work.
`desktop/desktop/orchestration.mjs` resolves each handoff against the live catalog.

For example, to give one provider's build tasks a default thinking level and limit
the alternatives, save a rule like this with your provider's actual IDs and levels:

```json
{
  "id": "build-on-lab",
  "provider": "lab-2",
  "family": "nova",
  "role": "pipeline",
  "workType": "build",
  "defaultEffort": "medium",
  "allowedEfforts": ["low", "medium"]
}
```

- Omit a selector to match all values. `provider` is an instance ID. Choose `model`
  for an exact catalog ID or `family` for a case-insensitive prefix ending at a
  separator. Both check the resolved ID of an alias. `botId` selects the bot doing
  the work. `workType` matches a pipeline stage ID or a tool's `work_type`.
- `role` is `subagent`, `teammate`, `task`, `pipeline`, `draft`, `review`, `revise`
  or `escalate`. Reviews include critics and judges. Repairs use `escalate`.
- More selectors win. At equal counts, exact models beat families, then longer
  family prefixes win. Later entries break ties. Each preference resolves separately:
  a narrow default does not remove a wider allowed list. `enabled: false` skips a rule.
- `preferredModel` names `provider/model`. Follow at most one redirect. Check the
  destination's capabilities and re-match its rules. Only the redirect's own effort
  preferences can fill in missing destination preferences. Do not carry over the
  previous model's reasoning level. Router workers keep their eligibility, distinct
  reviewer and pool constraints. A missing preferred model falls back with a reason.
- `defaultEffort` is the normal choice. `allowedEfforts` limits agent choices. A
  disallowed request uses the supported default or a safe lower level. If there is no
  safe supported level, fail rather than raise the effort. Omit the field entirely on
  models that manage their own thinking. Recheck the current rules on retries.

In a private chat, `orchestration_rules` lists the rules, searches capabilities with
`query`, and previews a concrete model. `orchestration_rule_set` proposes one rule
or removes one by ID. Saving requires the owner's review of the change, even in
Approve all. `confirm_override: true` asks for approval of the exact choice for a
single dispatch or a named task and its stages. It is not evidence of approval.
Neither write path is available to unattended turns. The host records the bot on
reviewed edits. The desktop and phone preview saved or unsaved rules through
`previewOrchestration` without starting a model session.

Look for `orchestration` on the run, its agents, teammate entries and Router worker
steps. It records the role, effective `provider/model`, effort, matching rule IDs,
source and any fallback. With no applicable rules, ordinary routing still applies.

## Precedence (who picks the model)

From highest to lowest:

| # | Source                                                                                                                                                | Applies to                       |
| - | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 1 | Owner choice for this target chat, owner-pinned task or host-confirmed exception | That dispatch or task |
| 2 | Matching owner preferences and allowed levels | Delegated work only |
| 3 | Agent-requested model and permitted effort, or an explicit pattern | One child or task |
| 4 | Dedicated specialist's configured model when asked without an explicit choice | Specialist teammate asks |
| 5 | Inherited Router policy | Routed jobs |
| 6 | Target bot's default model or Default subagents model | Non-routed runs |
| 7 | Workspace default model | Remaining work |

Notes:

- A requested model or effort that the catalog does not offer fails the call unless a rule supplies a safe,
  traced alternative. A human exception cannot add an unsupported capability.
- `pattern` without a routed parent fails ("pattern needs a Botkins Router chat").
- A dispatch choice is held for that dispatch only. For a teammate ask, the choice is on the ask's view. For a task,
  the choice is on `task.model`, and it is put on the task chat as `chat.dispatchModel` only while that run works.
  The bot's model, reasoning, persona, permissions and tools do not change. Tests check this.
- When the router is off, `task.routerPolicy` is not passed on. Owner delegation rules still apply.

## Where the policy goes

| Boundary                    | How it travels                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Routed reply                | `Router.prepare` sets `run.routerPolicy`, which begins the job                                                              |
| Subagent                    | `Subagents.runTool` calls `Router.planDispatch` and then, for Cascade or Critique, `Router.preWork`. The trace goes on `run.agents[].router`. |
| Teammate                    | `Teamwork.ask` calls `planDispatch` and `preWork`. The model goes on the ask's view. The trace goes on `run.teamwork[].router`. |
| Task Board job              | `task_create` stores `task.routerPolicy` (`childPolicy`). `Tasks.start` passes it to `send`.                                |
| Pipeline stage              | `Pipelines` passes `tasks.dispatchOptions(task)` in the stage turn                                                          |
| Queued turn                 | The queue item keeps `routerPolicy` and `dispatchModel`, and `drain` passes them to `send`                                  |
| Restart                     | Runs and tasks are saved whole, so the policy and the budget survive a restart                                              |
| Workflows and routines      | Not routed unless their own chat or bot chose the router. A task that they create from a routed turn inherits the policy like any other task. |
| Remote teammate             | Never inherits the policy, and refuses `model`, `reasoning_effort` and `pattern`. It runs on its own host's settings.       |

Only Botkins itself can set `routerPolicy` and `dispatchModel`. The Link removes them from a device's `send` and
`saveTask`, and a member's message never carries them.

## Side effects and drafting

- **Cascade** drafters and escalators can read, draft, and edit local workspace files under the chat's normal approval
  policy (matching Copilot Fusion), while external/outward/irreversible actions stay off-limits during drafting. If
  the judge rejects a draft, the escalated stronger model inspects the workspace (including any draft edits) and
  replaces or fixes whatever is wrong before the answering turn verifies and replies.
- **Critique** drafts, reviews, and revisions (and read-only subagent pre-work) stay strictly read-only
  (`Subagents.runWorker`, `enforceReadonly`, approval `"read"`, empty approval memory, write tools omitted).
- Stop, cancel and late results: workers are tied to the parent's task. A worker that runs past the child-work limit
  is stopped, and its late result is discarded.

## Sessions, context, and prompt guidance

- A teammate that runs on a model other than its own gets its own warm session for that model
  (`holder.routes[slug]`). That session is never resumed under another model, and the next ask on the same model
  reuses it. Deleting the teammate or the chat deletes these sessions too (`holderSessions`).
- Sticky parent sessions stay warm across routine turns and break on natural cache boundaries, missing capabilities,
  insufficient context windows, or a sustained complexity shift (2 consecutive turns needing a higher tier).
- Candidate models are filtered by turn capabilities (`turnNeeds`: tools, files, vision), active context window
  headroom, holds, availability, and the person's pool. The virtual Botkins Router catalog entry exposes the smallest
  context window among active pool models as a conservative display limit.
- Routed sessions receive a concise `## Botkins Router` guidance block encouraging a balanced builder + orchestrator
  posture: handle straightforward work directly, split larger or multi-part work into subagents, teammates, or tasks
  when it helps, and let the router pick per-step models/patterns by default unless an explicit choice is warranted.
- Bots with plugins and prompts up to 16KB run Cascade and Critique normally (no silent fallback to Single).

## Usage and cost

- Each child's tokens are recorded once, on the run that started it (`agentId`). A worker on another provider is
  billed by its own provider's billing kind (`usage.workers[kind]`), and it never changes the turn's billing label.
- `jobUsage(state, jobId)` (`desktop/desktop/usage.mjs`) adds up every run in the job once, and gives a trace per
  run: level, depth, pattern, models and efforts, and the children and teammates, with their limits and fallbacks.
  The same report is available as `usage_report` (`scope: "job"`) and `botkins usage job <id>`.
- The saving against a frontier baseline is an estimate. It counts the decision, judge, reviewer and revision calls,
  and it can be negative. If any part has no known price, the saving is null (shown as "-"), never $0.

## Assumptions

- The decision model's scores are good enough to rank hardness. Without a decision model, everything runs Single.
- The tables above are starting values tuned on replay. Tests cover the boundaries (`test/router-policy.test.mjs`,
  `test/router-policy-table.test.mjs`). Changing a table needs no code change, only a new `version` and a replay.

## Known gaps

- No new Usage screen: the job view is in the tool and the CLI. The line under each reply shows limits and negative
  estimates on desktop and phone. A job page in Usage would need a design, and Colt should pick one first.
- A phone cannot call `jobUsage` yet: it is a CLI and bot call. Adding it to the phone needs the preload and Link
  capability work that comes with a UI.
