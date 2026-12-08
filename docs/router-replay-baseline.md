# Botkins Router replay baseline

This is the score of the router policy on `main` before Router v2.1 (the `LEVELS` table and `choosePattern` in
`desktop/desktop/router.mjs`). Every later policy change is scored against it with the same harness and the same
runs.

## Reproduce

```sh
cd desktop
DB=~/.local/share/botkins/data/workspace.db
node test/router-replay.mjs --db $DB --policy legacy --until 2026-12-08T03:24Z    # this baseline
node test/router-replay.mjs --db $DB --policy shipped --until 2026-12-08T03:24Z   # router-policy/*.json
node test/router-replay.mjs --db $DB --policy <folder of lite/balanced/ultra.json> --until 2026-12-08T03:24Z
```

`--until` pins the run set, so later runs in a live workspace don't move the numbers. `--json` prints the same report
as JSON, with every run's rule and whether each input was recorded or derived. `legacy` is the pre-v2.1
`choosePattern` frozen in the harness. The first commit of this PR scored main's own `choosePattern` with the same
numbers below.

The harness opens `workspace.db` read-only. It calls no model and no network. Two runs on the same database give
the same output.

## Runs

- Loaded 142 routed runs (every `runs.data` with a `router` trace) from one live workspace.
- Scored 132. Skipped 10: 9 with no decision scores (the decision call timed out or was malformed), 1 with no saved
  usage. Skipped runs are reported, never counted as Single.
- Date range: 2026-12-07 00:17 UTC to 2026-12-08 03:23 UTC. 51 chats. Levels: 50 Balanced, 82 Ultra, 0 Lite.

## Baseline (legacy policy, main 9e93ff94)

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

## Router v2.1 tables (`router-policy/*.json`, version 2.1.0)

Same 132 runs, same method:

| Level | Runs | Single | Cascade | Critique | Workflow | Est. cost | Median cost | Est. wall | Median wall | Cache breaks | Cold legs | Recorded workflow | Agrees with recorded |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| balanced | 50 | 96% | 4% | 0% | 4% | $18.63 | $0.108 | 124.9 min | 26.7 s | 1 | 3.3 | 12% | 88% |
| ultra | 82 | 86.6% | 0% | 13.4% | 13.4% | $80.09 | $0.517 | 352.8 min | 86.7 s | 1 | 40 | 52.4% | 57.3% |
| **all** | 132 | 90.2% | 1.5% | 8.3% | 9.8% | $98.72 | $0.253 | 477.7 min | 42.1 s | 2 | 43.3 | 37.1% | 68.9% |

- Workflow share 45.5% to 9.8% (target: 15% or less).
- Estimated cost $200.28 to $98.72 (down 51%). Estimated wall time 773 to 478 minutes. Cold worker legs 215 to 43.
- Cache breaks are unchanged (2): the tables don't change when the sticky parent moves.

How the thresholds were picked (all on these runs):

| Ultra Critique bar (hardness) | Ultra workflow | Overall workflow | Est. cost |
|---|---|---|---|
| 0.48 (the old `critiqueAt`) | 15.9% | 11.4% | $121.79 |
| 0.60 | 15.9% | 11.4% | $121.79 |
| **0.70 (shipped)** | 13.4% | 9.8% | $98.72 |
| 0.80 | 12.2% | 9.1% | $98.70 |

0.70 is the lowest bar that keeps Ultra itself under 15%. 0.80 saves almost nothing more and drops one more
long verifiable turn. Balanced keeps Critique (1 critic) for multi-file work only (complexity and hardness 0.85 or
more), so Ultra remains the level most willing to spend. Moving Ultra's Cascade rule ahead of Critique changed
nothing on these runs.

## Tie-breaking

The regex `MODEL_BENCHMARKS` table no longer breaks ties inside a tier: price decides, then pool order. Replay
scores cost and time, not answer quality, so it can't show that the table helps. With no measured benefit, the
spec's default (drop it from tie-breaking) applies.
`modelAffinity` stays only in the scope-jump check in `Router.prepare`.

## v2.2: one root (estimate)

`node test/router-replay.mjs --db <workspace.db> --policy shipped --engine one-root --until 2026-12-08T03:24Z`.
Same 132 runs and the shipped v2.1 policy. Only the engine changes: the root does the turn, then tool-less legs run.
Assumptions (upper bounds, in `ONE_ROOT`):
- each critic or judge leg reads 12k tokens, writes up to its cap and takes 30 s;
- every Critique has file changes and a finding, so it always revises once, at 0.5x the root turn;
- Cascade repairs at the saved escalation rate.

| Workflow turns (13) | Pre-turn workers (v2.1) | One root (v2.2) |
|---|---|---|
| Median wall vs the same turn's Single | 3.50x | **1.79x** (target <= 2.5x) |
| Median wall | 381 s | 187 s |
| Median cost | $1.558 | $0.490 |
| Total cost | $32.46 | $17.43 |

Saved pre-v2.1 workflow turns (49): median cost $2.10, of which the parent's own turn was $0.43. A v2.2 workflow turn
has no second parent turn that redoes the work. The revise is at most one turn in the warm session.

The live check is `node test/router-live-tasks.mjs --level ultra --label before|after`: 3 fixed, verifiable tasks, each with a Single baseline. It spends real tokens and runs by hand.
