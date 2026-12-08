# Botkins Router replay baseline

This is the score of the router policy on `main` before Router v2.1 (the `LEVELS` table and `choosePattern` in
`desktop/desktop/router.mjs`). Every later policy change is scored against it with the same harness and the same
runs.

## Reproduce

```sh
cd desktop
node test/router-replay.mjs --db ~/.local/share/botkins/data/workspace.db --policy builtin
node test/router-replay.mjs --db ~/.local/share/botkins/data/workspace.db --policy builtin --json
```

The harness opens `workspace.db` read-only. It calls no model and no network. Two runs on the same database give
the same output.

## Runs

- Loaded 142 routed runs (every `runs.data` with a `router` trace) from one live workspace.
- Scored 132. Skipped 10: 9 with no decision scores (the decision call timed out or was malformed), 1 with no saved
  usage. Skipped runs are reported, never counted as Single.
- Date range: 2026-12-07 00:17 UTC to 2026-12-08 03:23 UTC. 51 chats. Levels: 50 Balanced, 82 Ultra, 0 Lite.

## Baseline (built-in policy)

| Level | Runs | Single | Cascade | Critique | Workflow | Est. cost | Median cost | Est. wall | Median wall | Cache breaks | Cold legs | Recorded workflow | Agrees with recorded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| balanced | 50 | 76% | 12% | 12% | 24% | $29.42 | $0.134 | 173.7 min | 27.4 s | 1 | 33 | 12% | 88% |
| ultra | 82 | 41.5% | 0% | 58.5% | 58.5% | $170.87 | $1.558 | 599.5 min | 358.3 s | 1 | 182 | 52.4% | 81.7% |
| **all** | 132 | 54.5% | 4.5% | 40.9% | 45.5% | $200.28 | $0.778 | 773.2 min | 196.4 s | 2 | 215 | 37.1% | 84.1% |

"Recorded workflow" is what really ran. The replayed share is higher because the live router held some workflow
turns to Single for reasons replay doesn't model (plugins, Plan mode, slash commands, too few reviewers). Compare
policies on the replayed columns, not against the recorded ones.

## Method

- **Pattern.** Each run's saved decision scores (`router.scores`) go through the policy. Chats replay in time order
  with a simulated sticky parent tier: it is picked at a recorded boundary (new chat, compaction, level change) and
  promoted when the work needs a higher tier two turns running, on a scope jump (`scopeShift >= 0.65`), or at once
  on Ultra for hard frontier work. This mirrors `Router.prepare`.
- **Cost.** List price of the saved `usage.requests` (the saved `cost`, else `pricing/index.mjs`). A run replayed on
  its recorded pattern keeps its cost. A workflow replayed as Single keeps only its parent requests (rows without
  `agent`). A run replayed as a workflow it didn't run gets its parent plus the median saved legs of that workflow
  at that level: Cascade is a draft plus an escalation at the saved escalation rate, Critique is a draft, one review
  per critic and a revise.
- **Wall time.** Run end minus start. A workflow replayed as Single loses the span its worker steps ran
  (`run.route`). An added workflow adds the median leg wall times, with reviews counted once because they run in
  parallel.
- **Cache breaks.** The sticky parent moving to another tier inside a chat (a new session on another model).
  **Cold legs** count worker sessions, each of which starts without a warm cache.

## Rebuilt inputs

Saved runs don't record `verifiable` or `long`. Replay rebuilds both from the saved scores with one fixed rule, the
same one a live turn uses when the decision model doesn't answer `verifiable` (`ruleInputs` in `router.mjs`):

- `verifiable` = `tools >= 0.5` and `max(code, debugging) >= 0.5`
- `long` = `tools >= 0.5` and `complexity >= 0.5`

Each input is marked `recorded` or `derived` in the JSON report. On this baseline every input is derived (19
verifiable, 31 long, 16 both).
