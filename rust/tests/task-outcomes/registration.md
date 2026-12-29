# Register a held-out comparison

The development replays test changes and estimate sample sizes. A different person should assemble the release comparison and hold its key. Keep the sealed plan outside the results directory. Agree on one candidate, one primary endpoint and any exclusions before inspecting examples. The local scripts never enroll a workspace.

## Prepare the plan

Use the input format in [freeze.test.mjs](freeze.test.mjs). Its demonstration uses synthetic costs, pseudonyms and reviews. It tests the gate and supplies no release evidence.

1. Run the development pilot. Use at least 30 independent eligible scenarios per family. Save the complete `results[family].pilot` from `score.mjs` in `plan.pilot[family]`. A missing estimate means the pilot needs more evidence. The estimate includes the additional blocker count and a separate minimum per difficulty, mode and cache cell.
2. Reserve new templates, sources and failure patterns. For each scenario save an opaque ID, family, difficulty, mode, cache, history, deadline, eligibility, critical flag and repeat count. Register repeats under one ID. Use `digest` from `workloads.mjs` with a consistent JSON key order. Record `template`, `source` and any `failure` as separate digests of the prompt template, original fixture and fault. Include the complete frozen prompt, history, permissions, schema, time and zone, input revision, artifacts, allowed effects, fault, oracle and scoring versions in `snapshot`. Do not include raw task data in this plan. The checks detect exact reuse. A person needs to check semantic overlap, including near duplicates.
3. Set `builds.control` and `builds.candidate` to different SHA-256 digests of the full runnable builds. Keep the requested model, reasoning effort and service tier. In `settings`, use opaque fingerprints for provider, account, Router configuration, priming sequence and plugin policy. Keep the account mapping and credentials separate.
4. From `rust/`, run the following once. Give the resulting digest and frozen file to the independent coordinator. Archive the selected builds and this checkout with it.

```sh
node tests/task-outcomes/freeze.mjs plan.json registration.json
```

The command creates a new private file and refuses to overwrite it. It checks the frozen development pool, sample size and coverage. It randomizes the first arm within each cell and alternates on repeats. Creating the file alone cannot establish when a person saw a result. The coordinator must retain the original digest before execution and reject a replaced or reused registration.

Within a release family, use one independent prompt template per scenario and the same repeat count for each. Remove variable names, dates, file paths and seeds from the template before hashing it. Keep alternate inputs for the same question as separate regression or stress tests. They are useful for finding failures but cannot fill a release quota. Exact digest checks cannot detect paraphrases or a biased task mix.

## Exclude material already seen

The registration checks exact fingerprints from the development pool, the file and log comparisons, the first-action prompts, the delivery request and the [public replays](transfer.md). The criteria digest includes those lists. Changing the excluded material invalidates a prior registration. Check for overlap before approving any new comparison. A rewrite, a subset, a changed serialization or a new template around an old input can escape an exact match.

For a text source use `digest(text)` with the original whitespace. For individual questions use `digest(question.trim())`. For a two-turn question use the digest of the ordered array of trimmed turns. Keep private cases out of this repository. To verify the public fingerprints, use the unchanged local copies from the transfer guide. From `rust/tests/task-outcomes` run the following.

```sh
node public-inputs.mjs "$out/questions.jsonl" "$out/reference.jsonl" "$data" > "$out/exposed.sha256"
cmp public.sha256 "$out/exposed.sha256"
```

## Run and verify

Keep the same manifest order. For scenario index `i` and zero-based repeat `j`, run `registration.order[i][j]` first and the other build second. Record each observed `position` (1 or 2), `build`, `protocol` (digest of the actual settings) and `workspace` pseudonym. Generate the latter from a fresh random identifier. Use separate workspaces across arms and for every cold run. Include actual priming fees, beneficiaries, cache counts, gateway attempts and originating-client evidence. Record all failures.

For each family, pass `registration.id` as `registration` to [blind review](README.md#blind-review-of-held-out-work). Include the full list of scenario IDs and critical flags. Keep all repeats of a case with its example. Give the reviewers only the redacted packet and blank ballots. The review key binds the covered pool and the registration to the packet. It stays with the coordinator.

Add the unchanged `manifest` and `settings` to the scoring input. Set `experiment[family].pilotSize` to the registered `minimum` and attach the completed review and required independent checks. Record the protocol, product, physical-device and safety evidence only after checking it. Retain the signed-off evidence privately. Run from the registered checkout.

Record `user.waitMs` for human waiting time, including a measured zero. Missing effort measurements block expansion. Keep necessary approvals and decisions separate from avoidable interactions. Check each previously clean result for added interactions as well as the totals across the family.

```sh
node tests/task-outcomes/score.mjs input.json registration.json > score.json
```

Missing registration keeps the incumbent. A changed case, different scorer, wrong run order, reused cold workspace or mismatched review invalidates the comparison. The scorer cannot authenticate a reviewer or certify the truth of recorded observations. A passing offline decision still requires separate safety monitoring and controlled deployment.
