// The scenarios both boards run (see scenario-js.mjs for the steps). `{name}` in a text is the id of the step that was `as: "name"`.
export const scenarios = [];
const add = (name, scenario) => scenarios.push({ name, ...scenario });

add("plain task through the lanes", {
  replies: [{ match: "Fragile", fail: "Rate limited" }, { match: "Reply", text: "Result of the work." }],
  steps: [
    { op: "call", name: "saveTask", args: [{ title: "Reply to Sam", botId: "pip", status: "ready" }], as: "t1" },
    { op: "call", name: "saveTask", args: [{ title: "Fragile", botId: "scout", status: "ready" }], as: "t2" },
    { op: "run" },
    { op: "call", name: "moveTask", args: ["{t2}", "ready"] },
    { op: "call", name: "moveTask", args: ["{t1}", "done"] },
  ],
});

// ── helpers ──────────────────────────────────────────────────────────────────────────────────
const save = (as, fields, note) => ({ op: "call", name: "saveTask", args: [fields], as, ...(note && { note }) });
const call = (name, ...args) => ({ op: "call", name, args });
const decide = (task, decision, actor, note) => ({ op: "decide", task, decision, ...(actor && { actor }), ...(note && { note }) });
const person = (id = "owner") => ({ kind: "person", id });
const bot = (id) => ({ kind: "bot", id });
const REPO = { setup: { repo: true, sha: "abc123" } };
const SOFTWARE = "builtin:software";
const AUTO = "builtin:software-autonomous";
const stageReplies = [
  { match: "Stage 1 of 5: Spec", text: "- [ ] The greeting says hi" },
  { match: "Stage 2 of 5: Build", text: "Built it. See https://github.com/o/r/pull/7 for details." },
  { match: "Stage 4 of 5: Verify", text: "Ran the tests.\nVerdict: pass" },
];

add("software pipeline: spec, approval, build in a worktree, review with send-back, verify, ship by bring-in", {
  jobs: REPO,
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", SOFTWARE),
    save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [bot("scout"), person()], status: "ready", projectId: "{p1}" }),
    { op: "run", note: "Spec" },
    call("taskStageGate", "{t1}", "approve", "Looks right."),
    { op: "run", note: "Build in a worktree thread" },
    decide("t1", "approve", bot("scout")),
    decide("t1", "send_back", person(), "Say hello instead."),
    { op: "run", note: "Build again with the note" },
    decide("t1", "approve", bot("scout")),
    decide("t1", "approve", person()),
    { op: "run", note: "Verify" },
    call("taskStageGate", "{t1}", "approve"),
    { op: "run" },
  ],
});

// ── autonomous pipeline: every way Ship can end ──────────────────────────────────────────────
const GH = { target: { repo: "o/r", url: "https://github.com/o/r" }, poll: 10 };
/** An autonomous task driven up to the moment Ship starts: Spec, Build, Review (a person), Verify. */
const upToShip = (fields = {}, project = {}) => [
  { op: "project", fields: { name: "App", folder: "/repo", ...project }, as: "p1" },
  call("setProjectPipeline", "{p1}", AUTO),
  save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}", ...fields }),
  { op: "run", note: "Spec then Build" },
  decide("t1", "approve", person()),
  { op: "run", note: "Verify" },
];
const shipScenario = (name, set, tail, { fields, project, before = [] } = {}) =>
  add(name, { jobs: { ...REPO, ...GH, ...set }, replies: stageReplies, steps: [...before, ...upToShip(fields, project), ...tail] });

shipScenario("ship: pull request, checks pending then passed, merged", { checks: [{ state: "pending", pendingNames: ["ci"] }, { state: "pending" }, { state: "passed" }] }, [{ op: "run", note: "Ship" }, { op: "run" }]);
shipScenario("ship: bypass rules from the project", { checks: { state: "passed" } }, [{ op: "run", note: "Ship" }], { project: { shipBypassRules: true } });
shipScenario("ship: bypass rules from the task override the project", { checks: { state: "passed" } }, [{ op: "run", note: "Ship" }], { project: { shipBypassRules: true }, fields: { shipBypassRules: false } });
shipScenario("ship: bypass rules on the task alone", { checks: { state: "passed" } }, [{ op: "run", note: "Ship" }], { fields: { shipBypassRules: true } });
shipScenario("ship: merge refused blocks the task", { checks: { state: "passed" }, merge: { ok: false, reason: "Branch protection needs an approval." } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: merge refused without a reason", { checks: { state: "passed" }, merge: { ok: false } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: merge already merged on GitHub", { checks: { state: "passed" }, merge: { ok: true, alreadyMerged: true, mergeCommit: "m9", url: "https://github.com/o/r/pull/9" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: failed checks send the task back to Build", { checks: { state: "failed", summary: "lint: 2 errors" } }, [{ op: "run", note: "Ship fails, Build again" }]);
shipScenario("ship: failed checks without a summary", { checks: { state: "failed" } }, [{ op: "run", note: "Ship fails, Build again" }]);
// The wait is long beside any pause of a busy computer: it is looked at once before it is over, and once after.
shipScenario("ship: checks still pending past the wait block the task", { checks: { state: "pending", pendingNames: ["ci", "lint"] }, maxWait: 1500, poll: 2000 }, [{ op: "run", note: "Ship waits" }]);
shipScenario("ship: pending checks named from the check list", { checks: { state: "pending", checks: [{ name: "build" }, { name: "test" }] }, maxWait: 1500, poll: 2000 }, [{ op: "run" }]);
shipScenario("ship: unreadable checks block the task", { checks: { state: "error", message: "gh is not signed in" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: unreadable checks without a message", { checks: { state: "error" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: unreadable checks but already merged", { checks: { state: "error" }, merged: [{ merged: false }, { merged: true, url: "https://github.com/o/r/pull/7", mergeCommit: "m2" }] }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: branch already merged skips the pull request", { merged: { merged: true, url: "https://github.com/o/r/pull/7", mergeCommit: "m3" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: branch already merged without details", { merged: { merged: true } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: empty pull request passes", { pr: { empty: true } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: opening the pull request fails", { pr: { throw: "gh pr create failed" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: merge call throws", { checks: { state: "passed" }, merge: { throw: "network is down" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: no GitHub remote brings the branch in locally", { target: null, bringIn: { ok: true, commit: "c7" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: local bring-in without a commit", { target: null, bringIn: { ok: true } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: local bring-in clashes", { target: null, bringIn: { ok: false, conflicts: ["a.txt", "b.txt"] } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: local bring-in throws", { target: null, bringIn: { throw: "git is locked" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: pull request target lookup throws, falls back to local", { target: { throw: "no gh" }, bringIn: { ok: true, commit: "c8" } }, [{ op: "run", note: "Ship" }]);
shipScenario("ship: a blocked ship can be started again", { target: null, bringIn: [{ ok: false, conflicts: ["a.txt"] }, { ok: true, commit: "c9" }] }, [
  { op: "run", note: "Ship clashes" },
  call("startTask", "{t1}"),
  { op: "run", note: "Ship again" },
]);
shipScenario("ship: restart in the middle of waiting for checks", { checks: [{ state: "pending" }, { state: "pending" }, { state: "pending" }, { state: "passed" }], maxWait: 60000, poll: 10 }, [
  { op: "tick" },
  { op: "settle" },
  { op: "restart" },
  { op: "run", note: "after restart" },
]);
shipScenario("ship: restart after the task is done", { target: null, bringIn: { ok: true, commit: "c1" } }, [
  { op: "run", note: "Ship" },
  { op: "restart" },
  { op: "run", note: "after restart" },
]);
shipScenario("ship: restart while the ship is blocked on a clash", { target: null, bringIn: [{ ok: false, conflicts: ["a.txt"] }, { ok: true, commit: "c2" }] }, [
  { op: "run", note: "Ship clashes" },
  { op: "restart" },
  { op: "run", note: "after restart" },
]);

// ── the pipeline with people at its gates ────────────────────────────────────────────────────
/** A Software task taken to the Ship gate, with a person as the only reviewer. */
const toShipGate = (fields = {}, project = {}, set = {}) => [
  { op: "jobs", set: { ...GH, ...set } },
  { op: "project", fields: { name: "App", folder: "/repo", ...project }, as: "p1" },
  call("setProjectPipeline", "{p1}", SOFTWARE),
  save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}", ...fields }),
  { op: "run", note: "Spec" },
  decide("t1", "approve", person()),
  { op: "run", note: "Build" },
  decide("t1", "approve", person()),
  { op: "run", note: "Verify" },
];
const gated = (name, tail, opts = {}) => add(name, { jobs: { ...REPO, ...GH, ...(opts.set ?? {}) }, replies: opts.replies ?? stageReplies, steps: [...toShipGate(opts.fields, opts.project), ...tail] });

gated("gate: ship approved by a person, pull request merges", [
  { op: "jobs", set: { checks: { state: "passed" } } },
  decide("t1", "approve", person()),
  { op: "run" },
]);
gated("gate: ship approved with checks still pending hands off to the watcher", [
  { op: "jobs", set: { checks: [{ state: "pending" }, { state: "pending" }, { state: "passed" }], poll: 10 } },
  decide("t1", "ship", person(), "Go."),
  { op: "run" },
]);
gated("gate: ship with a word for the merge and bypass rules", [
  { op: "jobs", set: { checks: { state: "passed" } } },
  call("setProjectShipBypassRules", "{p1}", true),
  decide("t1", "ship", person(), "Ship it."),
  { op: "run" },
]);
gated("gate: ship refused bypass value", [call("setProjectShipBypassRules", "{p1}", "yes"), call("setProjectShipBypassRules", "{p1}", false)]);
gated("gate: ship fails checks after approval and goes back to Build", [
  { op: "jobs", set: { checks: { state: "failed", summary: "tests red" } } },
  decide("t1", "approve", person()),
  { op: "run" },
]);
gated("gate: ship approval, merge refused", [
  { op: "jobs", set: { checks: { state: "passed" }, merge: { ok: false, reason: "Required approvals missing." } } },
  decide("t1", "approve", person()),
  { op: "run" },
]);
gated("gate: ship approval but the branch was merged meanwhile", [
  { op: "jobs", set: { merged: { merged: true, url: "https://github.com/o/r/pull/7", mergeCommit: "m5" } } },
  decide("t1", "approve", person()),
  { op: "run" },
]);
gated("gate: ship by local bring-in with a note", [{ op: "jobs", set: { target: null, bringIn: { ok: true, commit: "cc" } } }, decide("t1", "approve", person(), "Welcome."), { op: "run" }]);
gated("gate: ship by local bring-in clashes", [{ op: "jobs", set: { target: null, bringIn: { ok: false, conflicts: ["x"] } } }, decide("t1", "approve", person()), { op: "run" }]);
gated("gate: ship passes when the app brings the branch in", [{ op: "jobs", set: { target: null } }, { op: "broughtIn", task: "t1", mergedSha: "sha1" }, { op: "run" }]);
gated("gate: ship sent back to Build", [decide("t1", "send_back", person(), "Add tests."), { op: "run" }]);
gated("gate: ship sent back without a note", [decide("t1", "send_back", person()), { op: "run" }]);
gated("gate: a bot may not decide the gate it is not on", [decide("t1", "approve", bot("scout")), decide("t1", "approve", bot("pip"))]);
gated("gate: decisions that are refused", [
  decide("t1", "maybe", person()),
  decide("t1", "approve", { kind: "person", id: "stranger" }),
  decide("t1", "approve", { kind: "external", id: "ext-1" }),
  decide("t1", "ship", { kind: "external", id: "ext-1" }),
  decide("t1", "approve", { kind: "nobody", id: "x" }),
]);
gated("gate: deciding when there is no gate", [decide("t1", "approve", person()), { op: "run" }, decide("t1", "approve", person())]);
gated("gate: the task is stopped idle when moved while ship is waiting", [call("moveTask", "{t1}", "ready"), { op: "run" }]);
gated("gate: lane moves on a pipeline task", [call("moveTask", "{t1}", "working"), call("moveTask", "{t1}", "blocked"), call("moveTask", "{t1}", "later"), call("moveTask", "{t1}", "ready"), call("moveTask", "{t1}", "done")]);
gated("gate: moving the task between stages", [
  call("moveTaskStage", "{t1}", "build", "Redo it"),
  { op: "run" },
  call("moveTaskStage", "{t1}", "nowhere"),
  call("moveTaskStage", "{t1}", "spec"),
  call("moveTaskStage", "{t1}", "done", "Skipped the rest."),
]);
gated("gate: moving to a stage while its chat works is refused", [
  { op: "replies", rules: [{ match: "Stage 2 of 5: Build", hold: true }] },
  call("moveTaskStage", "{t1}", "build"),
  { op: "run", note: "Build holds" },
  call("moveTaskStage", "{t1}", "spec"),
  { op: "stop", task: "t1" },
  call("moveTaskStage", "{t1}", "spec"),
]);
gated("gate: the pipeline of a task changed and removed", [
  call("setTaskPipeline", "{t1}", AUTO),
  call("setTaskPipeline", "{t1}", "nope"),
  call("setTaskPipeline", "{t1}", null),
  call("moveTaskStage", "{t1}", "build"),
]);
gated("gate: deleting the task in the middle of a stage", [call("deleteTask", "{t1}"), { op: "run" }]);

add("gate: setup commands must be allowed before a worktree", {
  jobs: { ...REPO, setup: { repo: true, hash: "h1", approved: false } },
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", SOFTWARE),
    save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}" }),
    { op: "run", note: "Spec" },
    decide("t1", "approve", person()),
    { op: "run", note: "Build waits for the setup gate" },
    decide("t1", "approve", person()),
    { op: "jobs", set: { setup: { repo: true, hash: "h1", approved: true } } },
    decide("t1", "approve", person(), "Allowed."),
    { op: "run", note: "Build" },
  ],
});
add("gate: setup sent back blocks the task", {
  jobs: { ...REPO, setup: { repo: true, hash: "h1", approved: false } },
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", SOFTWARE),
    save("t1", { title: "Say hi", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}" }),
    { op: "run" },
    decide("t1", "approve", person()),
    { op: "run" },
    decide("t1", "send_back", person(), "Not these commands."),
    call("startTask", "{t1}"),
    { op: "run" },
    decide("t1", "send_back", person()),
  ],
});
add("gate: the thread cannot be started", {
  jobs: { ...REPO, start: { throw: "No room for a worktree." } },
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", AUTO),
    save("t1", { title: "Say hi", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}" }),
    { op: "run" },
  ],
});
add("gate: the thread starts but its setup failed", {
  jobs: { ...REPO, start: { setupError: "npm ci failed" } },
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", AUTO),
    save("t1", { title: "Say hi", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}" }),
    { op: "run" },
  ],
});
add("gate: a project that is not a repository", {
  jobs: { setup: { repo: false } },
  replies: stageReplies,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", AUTO),
    save("t1", { title: "Say hi", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}" }),
    { op: "run" },
    { op: "run" },
  ],
});

// ── verdicts, custom pipelines and their rules ───────────────────────────────────────────────
const callAs = (as, name, ...args) => ({ op: "call", name, args, as });
const stage = (id, extra = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), mappedStatus: "working", entryAction: { kind: "none" }, exitGate: { kind: "auto" }, ...extra });
const doing = (actor = "assignee", where = "chat", prompt = "Do the " + actor + " part.") => ({ kind: "run", actor, where, prompt });
const checkPipeline = callAs("pl", "saveTaskPipeline", { name: "Check", stages: [stage("build", { entryAction: doing() }), stage("verify", { mappedStatus: "review", entryAction: doing("verifier"), exitGate: { kind: "checks_pass", sendBackTo: "build" } })] });
const checkTask = save("t1", { title: "Check me", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", pipelineId: "{pl}" });
// A failing verdict answers once, so the task is not sent back for ever.
const verdictScenario = (name, reply, tail = [], once = /fail/i.test(reply)) =>
  add(name, { replies: [{ match: "Do the assignee part", text: "Built." }, { match: "Do the verifier part", text: reply, ...(once && { once: true }) }, ...(once ? [{ match: "Do the verifier part", text: "Verdict: pass" }] : [])], steps: [checkPipeline, checkTask, { op: "run" }, ...tail] });

verdictScenario("verdict: pass finishes the task", "All good.\nVerdict: pass");
verdictScenario("verdict: fail sends the task back with the reply", "Two tests fail.\nVerdict: fail", [{ op: "run", note: "Build again" }]);
verdictScenario("verdict: no verdict opens a gate for a person", "I looked at it.", [decide("t1", "approve", person(), "Fine by me."), { op: "run" }]);
verdictScenario("verdict: no verdict, sent back by a person", "Unsure.", [decide("t1", "send_back", person(), "Try harder."), { op: "run" }]);
verdictScenario("verdict: passed in other words", "Verdict: PASSED", []);
verdictScenario("verdict: failed in other words", "  verdict : Failed ", [{ op: "run" }]);
add("verdict: a stage that fails its turn blocks the task", {
  replies: [{ match: "Do the assignee part", fail: "Model is down" }],
  steps: [checkPipeline, checkTask, { op: "run" }, call("startTask", "{t1}"), { op: "replies", rules: [{ match: "assignee", text: "Done now." }, { match: "verifier", text: "Verdict: pass" }] }, { op: "run" }],
});
add("verdict: restart while a stage is working blocks the task", {
  replies: [{ match: "Do the assignee part", hold: true }],
  steps: [checkPipeline, checkTask, { op: "run" }, { op: "restart" }, { op: "run" }],
});
add("verdict: stopping a stage's chat", {
  replies: [{ match: "Do the assignee part", hold: true }],
  steps: [checkPipeline, checkTask, { op: "run" }, { op: "stop", task: "t1" }, { op: "run" }, call("moveTask", "{t1}", "ready"), { op: "run" }],
});

// ── pipelines: saving, validating, deleting, binding ─────────────────────────────────────────
add("pipelines: saving with every refusal", {
  steps: [
    call("saveTaskPipeline", null),
    call("saveTaskPipeline", { name: "" , stages: [stage("a")] }),
    call("saveTaskPipeline", { name: "Empty", stages: [] }),
    call("saveTaskPipeline", { name: "NoName", stages: [{ id: "a" }] }),
    call("saveTaskPipeline", { name: "BadLane", stages: [stage("a", { mappedStatus: "nowhere" })] }),
    call("saveTaskPipeline", { name: "BadEntry", stages: [stage("a", { entryAction: { kind: "dance" } })] }),
    call("saveTaskPipeline", { name: "BadGate", stages: [stage("a", { exitGate: { kind: "wish" } })] }),
    call("saveTaskPipeline", { name: "Forward", stages: [stage("a", { exitGate: { kind: "auto", sendBackTo: "b" } }), stage("b")] }),
    call("saveTaskPipeline", { name: "TooMany", stages: Array.from({ length: 13 }, (_, i) => stage("s" + i)) }),
    call("saveTaskPipeline", { name: "Dupes", stages: [stage("a"), stage("a"), stage("a")] }),
    callAs("good", "saveTaskPipeline", { name: "Good", description: "  A fine one ", stages: [stage("a", { entryAction: doing("orchestrator", "chat", "  Plan it  ") }), stage("b", { entryAction: { kind: "ship", mode: "pr", prompt: "Open it" }, exitGate: { kind: "merged", sendBackTo: "a" } })] }),
    call("saveTaskPipeline", { id: "{good}", name: "Good v2", stages: [stage("a")] }),
    call("saveTaskPipeline", { id: "builtin:software", name: "Mine", stages: [stage("a")] }),
    call("saveTaskPipeline", { id: "ghost", name: "Mine", stages: [stage("a")] }),
    call("taskPipelines"),
    call("taskPipelines", "missing-project"),
  ],
});
add("pipelines: deleting while tasks are bound", {
  steps: [
    { op: "project", fields: { name: "App" }, as: "p1" },
    callAs("pl", "saveTaskPipeline", { name: "Mine", stages: [stage("a", { mappedStatus: "ready" }), stage("b", { mappedStatus: "review" })] }),
    call("setProjectPipeline", "{p1}", "{pl}"),
    save("t1", { title: "Bound", projectId: "{p1}", status: "later" }),
    save("t2", { title: "Explicit", pipelineId: "{pl}", status: "later" }),
    call("deleteTaskPipeline", "{pl}"),
    call("deleteTaskPipeline", "builtin:software"),
    call("deleteTaskPipeline", "ghost"),
    call("setProjectPipeline", "{p1}", null),
    call("deleteTaskPipeline", "{pl}"),
    call("setProjectPipeline", "ghost-project", AUTO),
    call("setProjectPipeline", "{p1}", "ghost"),
    call("taskPipelines", "{p1}"),
  ],
});
add("pipelines: a project's pipeline reaches new tasks and Epics pass theirs down", {
  steps: [
    { op: "project", fields: { name: "App" }, as: "p1" },
    callAs("pl", "saveTaskPipeline", { name: "Plan", stages: [stage("plan", { mappedStatus: "later" }), stage("go", { mappedStatus: "ready" }), stage("check", { mappedStatus: "review" })] }),
    save("e1", { title: "Epic", kind: "epic", pipelineId: "{pl}" }),
    save("t1", { title: "Child", parentId: "{e1}", status: "later" }),
    save("t2", { title: "Stand-alone", projectId: "{p1}", status: "later" }),
    call("setProjectPipeline", "{p1}", AUTO),
    save("t3", { title: "After binding", projectId: "{p1}", status: "later" }),
    save("t4", { title: "Opt out", projectId: "{p1}", pipelineId: null, status: "later" }),
    call("setTaskPipeline", "{t2}", "{pl}"),
    call("moveTaskStage", "{t2}", "check", "Straight to checking."),
    call("moveTask", "{t2}", "later"),
    call("setTaskPipeline", "{t1}", null),
  ],
});
add("pipelines: lane moves of a pipeline task follow its stages", {
  steps: [
    callAs("pl", "saveTaskPipeline", { name: "Lanes", stages: [stage("idea", { mappedStatus: "later" }), stage("ready", { mappedStatus: "ready" }), stage("check", { mappedStatus: "review", exitGate: { kind: "person_approval" } }), stage("end", { mappedStatus: "done" })] }),
    save("t1", { title: "Walk", pipelineId: "{pl}", status: "later" }),
    call("moveTask", "{t1}", "ready"),
    call("moveTask", "{t1}", "review"),
    call("moveTask", "{t1}", "done"),
    call("moveTask", "{t1}", "later"),
    call("moveTaskStage", "{t1}", "check"),
    decide("t1", "approve", person()),
    call("moveTaskStage", "{t1}", "idea", "again"),
    decide("t1", "approve", person()),
  ],
});
add("pipelines: a stage that only has a gate and one that ships a pull request", {
  jobs: { ...REPO, ...GH, checks: { state: "passed" } },
  replies: [{ match: "Open the pull request", text: "Opened https://github.com/o/r/pull/3" }, { match: "Do the assignee part", text: "Built." }],
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    callAs("pl", "saveTaskPipeline", { name: "PR", stages: [stage("build", { entryAction: doing("assignee", "worktree") }), stage("gate", { mappedStatus: "review", exitGate: { kind: "reviewers_any" } }), stage("pr", { entryAction: { kind: "ship", mode: "pr", prompt: "Open the pull request" }, exitGate: { kind: "merged", sendBackTo: "build" } })] }),
    save("t1", { title: "PR flow", projectId: "{p1}", pipelineId: "{pl}", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person(), bot("scout")], status: "ready" }),
    { op: "run", note: "Build" },
    decide("t1", "approve", person()),
    { op: "run", note: "PR stage" },
    decide("t1", "approve", person()),
    { op: "run" },
  ],
});
add("pipelines: autonomous ship in pull request mode", {
  jobs: { ...REPO, ...GH, checks: { state: "passed" } },
  replies: [{ match: "Do the assignee part", text: "Built." }],
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    callAs("pl", "saveTaskPipeline", { name: "Auto PR", stages: [stage("build", { entryAction: doing("assignee", "worktree") }), stage("pr", { entryAction: { kind: "ship", mode: "pr" }, exitGate: { kind: "auto", sendBackTo: "build" } })] }),
    save("t1", { title: "PR flow", projectId: "{p1}", pipelineId: "{pl}", assignee: bot("pip"), orchestrator: bot("pip"), status: "ready" }),
    { op: "run" },
    { op: "run" },
  ],
});
add("pipelines: a pull request stage whose branch is already merged", {
  jobs: { ...REPO, ...GH, merged: { merged: true, url: "https://github.com/o/r/pull/3", mergeCommit: "mm" } },
  replies: [{ match: "Do the assignee part", text: "Built." }],
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    callAs("pl", "saveTaskPipeline", { name: "PR", stages: [stage("build", { entryAction: doing("assignee", "worktree") }), stage("pr", { entryAction: { kind: "ship", mode: "pr" }, exitGate: { kind: "merged" } })] }),
    save("t1", { title: "PR flow", projectId: "{p1}", pipelineId: "{pl}", assignee: bot("pip"), orchestrator: bot("pip"), status: "ready" }),
    { op: "run" },
    { op: "run" },
  ],
});
add("pipelines: ship stages without a worktree thread", {
  replies: [{ match: "Do the assignee part", text: "Built." }],
  steps: [
    callAs("pl", "saveTaskPipeline", { name: "Thread-less", stages: [stage("build", { entryAction: doing() }), stage("ship", { mappedStatus: "review", entryAction: { kind: "ship", mode: "bring_in" }, exitGate: { kind: "merged" } })] }),
    save("t1", { title: "No thread", pipelineId: "{pl}", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready" }),
    { op: "run" },
    decide("t1", "approve", person()),
    callAs("pl2", "saveTaskPipeline", { name: "Auto", stages: [stage("build", { entryAction: doing() }), stage("ship", { entryAction: { kind: "ship", mode: "bring_in" } })] }),
    save("t2", { title: "Auto no thread", pipelineId: "{pl2}", assignee: bot("pip"), orchestrator: bot("pip"), status: "ready" }),
    { op: "run" },
    callAs("pl3", "saveTaskPipeline", { name: "PR-mode", stages: [stage("build", { entryAction: doing() }), stage("pr", { entryAction: { kind: "ship", mode: "pr" } })] }),
    save("t3", { title: "PR no thread", pipelineId: "{pl3}", assignee: bot("pip"), orchestrator: bot("pip"), status: "ready" }),
    { op: "run" },
    { op: "run" },
  ],
});

// ── the board without pipelines ──────────────────────────────────────────────────────────────
const replyAll = [{ match: "Fragile", fail: "Rate limited" }, { match: "Hold", hold: true }, { match: "Reply", text: "Result of the work." }];
add("board: saving tasks with their refusals", {
  steps: [
    call("saveTask", null),
    call("saveTask", {}),
    call("saveTask", { title: "   " }),
    call("saveTask", { title: "x".repeat(300) }),
    call("saveTask", { title: "Bad lane", status: "sideways" }),
    call("saveTask", { title: "Bad priority", priority: "urgentest" }),
    call("saveTask", { title: "Ready without a bot", status: "ready" }),
    call("saveTask", { title: "Unknown bot", botId: "ghost" }),
    call("saveTask", { title: "Unknown project", projectId: "ghost" }),
    call("saveTask", { title: "Unknown parent", parentId: "ghost" }),
    call("saveTask", { title: "Unknown dependency", dependsOn: ["ghost"] }),
    call("saveTask", { title: "Bad dependency", dependsOn: "ghost" }),
    save("t1", { title: "Fine", body: "  Some words  ", priority: "high", botId: "pip", status: "later", labels: ["a", "b"] }),
    call("saveTask", { id: "{t1}", title: "Fine, renamed", status: "ready" }),
    call("saveTask", { id: "ghost", title: "Gone" }),
    save("t2", { title: "Waits", botId: "scout", status: "later", dependsOn: ["{t1}"] }),
    call("saveTask", { id: "{t1}", dependsOn: ["{t2}"] }),
    call("saveTask", { id: "{t1}", dependsOn: ["{t1}"] }),
    save("e1", { title: "An epic", kind: "epic", botId: "pip" }),
    save("t3", { title: "Child", parentId: "{e1}", botId: "scout", status: "later" }),
    call("saveTask", { id: "{e1}", parentId: "{t3}" }),
    call("saveTask", { id: "{t3}", parentId: "{t3}" }),
    call("saveTask", { id: "{e1}", status: "ready" }),
  ],
});
add("board: lanes, dependencies and the dispatcher", {
  replies: replyAll,
  steps: [
    save("t1", { title: "Reply first", botId: "pip", status: "ready" }),
    save("t2", { title: "Reply second", botId: "pip", status: "ready", dependsOn: ["{t1}"] }),
    save("t3", { title: "Reply third", botId: "scout", status: "later" }),
    { op: "tick" },
    { op: "run", note: "everything that can start starts" },
    call("moveTask", "{t1}", "done"),
    { op: "run" },
    call("moveTask", "{t3}", "ready"),
    { op: "run" },
    call("moveTask", "{t3}", "archived"),
    call("moveTask", "{t3}", "ready"),
    call("moveTask", "{t3}", "nowhere"),
    call("moveTask", "ghost", "ready"),
    call("moveTask", "{t2}", "later", { note: "Later, please." }),
    call("moveTask", "{t2}", "blocked", { note: "Blocked by hand." }),
    call("moveTask", "{t2}", "ready"),
    call("startTask", "{t2}"),
    call("startTask", "ghost"),
  ],
});
add("board: limits on tasks at once", {
  replies: [{ match: "Hold", hold: true }, { match: "Reply", text: "Done." }],
  steps: [
    { op: "settings", values: { tasksMax: 2, tasksPerBot: 1 } },
    save("t1", { title: "Hold one", botId: "pip", status: "ready" }),
    save("t2", { title: "Hold two", botId: "pip", status: "ready" }),
    save("t3", { title: "Hold three", botId: "scout", status: "ready" }),
    save("t4", { title: "Hold four", botId: "patch", status: "ready" }),
    { op: "run", note: "two at once, one per bot" },
    { op: "release", task: "t1", text: "Done." },
    { op: "run" },
    { op: "settings", values: { tasksMax: 0, tasksPerBot: 0 } },
    { op: "run", note: "no limits" },
    { op: "settings", values: { tasksMax: null } },
    { op: "run" },
  ],
});
add("board: a held task, stopping it and its grace window", {
  replies: [{ match: "Hold", hold: true }],
  steps: [
    save("t1", { title: "Hold on", botId: "pip", status: "ready" }),
    { op: "run" },
    call("moveTask", "{t1}", "ready"),
    { op: "stop", task: "t1" },
    { op: "run" },
    call("moveTask", "{t1}", "ready"),
    { op: "run" },
    { op: "set", task: "t1", fields: { stoppedAt: 1 } },
    { op: "run", note: "window long over" },
  ],
});
add("board: a task that fails, then is retried", {
  replies: [{ match: "Fragile", fail: "Rate limited", once: true }, { match: "Fragile", text: "Third time lucky." }],
  steps: [save("t1", { title: "Fragile one", botId: "pip", status: "ready" }), { op: "run" }, call("startTask", "{t1}"), { op: "run" }, call("moveTask", "{t1}", "done")],
});
add("board: reviews by bots and a person", {
  replies: [{ match: "Reply", text: "Here is the result." }, { match: "ready for your review", text: "Looks right to me." }],
  steps: [
    save("t1", { title: "Reply please", botId: "pip", status: "ready", reviewers: [bot("scout"), person()] }),
    { op: "run" },
    call("reviewTask", "{t1}", "approved", "Fine."),
    call("reviewTask", "{t1}", "approved", "Fine.", "owner"),
    call("reviewTask", "{t1}", "changes_requested", "No."),
    call("reviewTask", "{t1}", "sideways"),
    call("reviewTask", "ghost", "approve"),
    call("reviewTask", "{t1}", "approved", "", "someone-else"),
    { op: "run" },
    call("taskNotes", "{t1}"),
  ],
});
add("board: a rejected review sends the task back to its bot", {
  replies: [{ match: "Reply", text: "Here is the result." }],
  steps: [save("t1", { title: "Reply please", botId: "pip", status: "ready", reviewers: [person()] }), { op: "run" }, call("reviewTask", "{t1}", "changes_requested", "Not good enough."), { op: "run" }, call("reviewTask", "{t1}", "approved")],
});
add("board: a task with no reviewers goes straight to done", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [save("t1", { title: "Reply please", botId: "pip", status: "ready", review: "auto" }), { op: "run" }],
});
add("board: epics and their children", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("e1", { title: "Epic one", kind: "epic", botId: "pip", orchestrator: bot("pip") }),
    save("t1", { title: "Reply child", parentId: "{e1}", botId: "scout", status: "ready" }),
    save("t2", { title: "Reply sibling", parentId: "{e1}", botId: "scout", status: "later", dependsOn: ["{t1}"] }),
    { op: "run" },
    call("moveTask", "{e1}", "done"),
    call("startTask", "{e1}"),
    call("moveTask", "{t2}", "ready"),
    { op: "run" },
    call("deleteTask", "{e1}"),
    call("deleteTask", "{t1}"),
  ],
});
add("board: deleting tasks", {
  replies: [{ match: "Hold", hold: true }, { match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply a", botId: "pip", status: "ready" }),
    save("t2", { title: "Hold b", botId: "pip", status: "ready" }),
    save("t3", { title: "Waits", botId: "pip", status: "later", dependsOn: ["{t1}"] }),
    { op: "run" },
    call("deleteTask", "{t2}"),
    { op: "stop", task: "t2" },
    call("deleteTask", "{t2}"),
    call("deleteTask", "{t1}"),
    call("deleteTask", "ghost"),
  ],
});
add("board: chats and bots going away", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply a", botId: "pip", status: "ready", reviewers: [bot("scout"), person()] }),
    save("t2", { title: "Reply b", botId: "scout", status: "ready" }),
    save("t3", { title: "Later c", botId: "patch", status: "later", orchestrator: bot("patch") }),
    { op: "run" },
    { op: "deleteChat", task: "t1" },
    { op: "run" },
    call("moveTask", "{t1}", "done"),
    { op: "deleteBot", bot: "scout" },
    { op: "deleteBot", bot: "patch" },
    { op: "run" },
  ],
});
add("board: restarting with tasks in every state", {
  replies: [{ match: "Hold", hold: true }, { match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Hold a", botId: "pip", status: "ready" }),
    save("t2", { title: "Reply b", botId: "scout", status: "ready", reviewers: [person()] }),
    save("t3", { title: "Later c", botId: "patch", status: "later" }),
    { op: "run" },
    { op: "restart" },
    { op: "run" },
  ],
});

// ── the bot's tools ──────────────────────────────────────────────────────────────────────────
const chatFor = (as, botId = "pip") => ({ op: "chat", bot: botId, title: "Planning " + as, as });
const turnOf = (as, chat, botId = "pip", extra = {}) => ({ op: "turn", as, chat, bot: botId, ...extra });
const tool = (turn, name, args = {}, note) => ({ op: "tool", turn, name, args, ...(note && { note }) });
const starts = (botId = "pip") => [chatFor("c1", botId), turnOf("A", "c1", botId)];

add("tools: which tools a bot has", { steps: [...starts(), { op: "tool", turn: "A", names: true }] });
add("tools: task_create, what it makes and what it refuses", {
  steps: [
    ...starts(),
    tool("A", "task_create", { title: "Plain" }),
    tool("A", "task_create", { title: "Ready for scout", bot: "scout", status: "ready" }),
    tool("A", "task_create", { title: "Detailed", details: "  With words ", priority: "high", assignee: "self", reviewers: ["owner", "scout"], review_rule: "any", target_date: "2030-01-31" }),
    tool("A", "task_create", { title: "Epic", kind: "epic" }),
    tool("A", "task_create", { title: "Epic with a model", kind: "epic", model: "x" }),
    tool("A", "task_create", { title: "" }),
    tool("A", "task_create", { title: "Bad bot", bot: "nobody" }),
    tool("A", "task_create", { title: "Bad assignee", assignee: { kind: "robot", id: "x" } }),
    tool("A", "task_create", { title: "Bad assignee person", assignee: { kind: "person", id: "stranger" } }),
    tool("A", "task_create", { title: "Bad priority", priority: "asap" }),
    tool("A", "task_create", { title: "Bad project", project: "ghost" }),
    tool("A", "task_create", { title: "Bad waits", depends_on: "x" }),
    tool("A", "task_create", { title: "Unknown waits", depends_on: ["ghost"] }),
    tool("A", "task_create", { title: "Bad parent", parent: "ghost" }),
    tool("A", "task_create", { title: "Bad date", target_date: "next week" }),
    tool("A", "task_create", { title: "Bad rule", review_rule: "most" }),
    tool("A", "task_create", { title: "Bad pipeline", pipeline: "nope" }),
    tool("A", "task_create", { title: "Model", model: "ghost/model" }),
    tool("A", "task_create", { title: "Work type", work_type: "research" }),
    tool("A", "task_list"),
  ],
});
add("tools: at most ten tasks in a reply", {
  steps: [...starts(), ...Array.from({ length: 11 }, (_, i) => tool("A", "task_create", { title: "Task " + (i + 1) })), tool("A", "task_list")],
});
add("tools: a task made by a task waits in Later, and its parent's project and orchestrator reach its children", {
  steps: [
    { op: "project", fields: { name: "App" }, as: "p1" },
    save("e1", { title: "Epic", kind: "epic", botId: "pip", orchestrator: bot("scout"), projectId: "{p1}" }),
    save("t1", { title: "Running", botId: "pip", status: "later" }),
    ...starts(),
    chatFor("c3"),
    turnOf("B", "c3", "pip", { run: { taskId: "{t1}" } }),
    tool("B", "task_create", { title: "From a task", bot: "scout", status: "ready" }),
    tool("A", "task_create", { title: "Child", parent: "{e1}", bot: "scout" }),
    tool("A", "task_create", { title: "In project by name", project: "App", bot: "pip" }),
    tool("A", "task_create", { title: "Checked pipeline", pipeline: "Software", project: "{p1}" }),
    tool("A", "task_create", { title: "Clear project", project: "" }),
  ],
});
add("tools: a turn that is over and a bot from outside", {
  steps: [
    ...starts(),
    { op: "endTurn", turn: "A" },
    tool("A", "task_create", { title: "Too late" }),
    tool("A", "task_list"),
    chatFor("c2", "scout"),
    turnOf("S", "c2", "scout"),
    { op: "endTurn", turn: "S", stop: true },
    tool("S", "task_list"),
    chatFor("c3", "scout"),
    turnOf("X", "c3", "scout", { run: { inbox: { agentId: "ext-1" } } }),
    tool("X", "task_create", { title: "From outside" }),
    tool("X", "task_list"),
    tool("X", "task_update", { id: "ghost" }),
    tool("X", "task_interject", { id: "ghost", text: "hi" }),
  ],
});
add("tools: task_list shows what a bot may manage", {
  steps: [
    save("t1", { title: "Pip's", botId: "pip", status: "later" }),
    save("t2", { title: "Scout's", botId: "scout", status: "later" }),
    save("t3", { title: "Pip reviews", botId: "scout", status: "later", reviewers: [bot("pip")] }),
    save("e1", { title: "Epic", kind: "epic", botId: "pip" }),
    save("t4", { title: "Epic child", botId: "scout", status: "later", parentId: "{e1}" }),
    { op: "project", fields: { name: "App" }, as: "p1" },
    save("t5", { title: "In the project", botId: "pip", status: "later", projectId: "{p1}" }),
    ...starts(),
    tool("A", "task_list"),
    tool("A", "task_list", { kind: "epic" }),
    tool("A", "task_list", { kind: "task", project: "App" }),
    tool("A", "task_list", { parent: "{e1}" }),
    tool("A", "task_list", { project: "ghost" }),
    chatFor("c2", "scout"),
    turnOf("S", "c2", "scout"),
    tool("S", "task_list"),
  ],
});
add("tools: task_update on tasks of one's own and of others", {
  steps: [
    save("t1", { title: "Pip's", botId: "pip", status: "later" }),
    save("t2", { title: "Scout's", botId: "scout", status: "later" }),
    save("t3", { title: "Pip made it", botId: "scout", status: "later", createdBy: "pip" }),
    save("t4", { title: "To reassign", botId: "pip", status: "later" }),
    save("t5", { title: "To clear", botId: "pip", status: "later" }),
    ...starts(),
    tool("A", "task_update", { id: "{t1}", title: "Renamed", details: "More words", priority: "urgent" }),
    tool("A", "task_update", { id: "{t1}", status: "ready" }),
    tool("A", "task_update", { id: "{t2}", title: "Not yours" }),
    tool("A", "task_update", { id: "{t1}", priority: "asap" }),
    tool("A", "task_update", { id: "{t1}", title: "" }),
    tool("A", "task_update", { id: "{t1}", title: "x".repeat(400) }),
    tool("A", "task_update", { id: "ghost", title: "x" }),
    tool("A", "task_update", { id: "{t1}", reviewers: ["owner"], review_rule: "any", target_date: "2031-02-03" }),
    tool("A", "task_update", { id: "{t1}", depends_on: ["{t3}"] }),
    tool("A", "task_update", { id: "{t1}", depends_on: ["{t1}"] }),
    tool("A", "task_update", { id: "{t1}", parent: "ghost" }),
    tool("A", "task_update", { id: "{t1}", status: "done", note: "Done by hand." }),
    tool("A", "task_update", { id: "{t1}", status: "ready", note: "Reopen" }),
    tool("A", "task_update", { id: "{t1}", status: "archived" }),
    tool("A", "task_update", { id: "{t1}", status: "review" }),
    tool("A", "task_update", { id: "{t1}" }),
    tool("A", "task_update", {}),
    tool("A", "task_update", { id: "{t4}", assignee: "scout" }),
    tool("A", "task_update", { id: "{t5}", assignee: "" }),
    tool("A", "task_update", { id: "{t5}", bot: "patch" }),
  ],
});
add("tools: the task a bot is working on keeps its words and its status", {
  replies: [{ match: "Hold", hold: true }],
  steps: [
    save("t1", { title: "Hold work", botId: "pip", status: "ready" }),
    { op: "run" },
    { op: "chat", bot: "pip", title: "Same", as: "c9" },
    turnOf("B", "c9", "pip", { run: { taskId: "{t1}" } }),
    tool("B", "task_update", { id: "{t1}", status: "done" }),
    tool("B", "task_update", { id: "{t1}", status: "ready" }),
    tool("B", "task_update", { id: "{t1}", title: "New title", details: "New details" }),
    tool("B", "task_update", { id: "{t1}", priority: "high" }),
    tool("B", "task_update", { id: "{t1}", depends_on: [], parent: "" }),
    tool("B", "task_update", { id: "{t1}", status: "review" }),
    { op: "release", task: "t1", text: "All done." },
    { op: "run" },
  ],
});
add("tools: sending work back and accepting from Review", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply please", botId: "scout", status: "ready", orchestrator: bot("pip"), reviewers: [bot("pip")] }),
    { op: "run" },
    ...starts("pip"),
    chatFor("c2", "patch"),
    turnOf("P", "c2", "patch"),
    tool("P", "task_update", { id: "{t1}", status: "done" }),
    tool("A", "task_update", { id: "{t1}", status: "ready", note: "Add more." }),
    { op: "run" },
    tool("A", "task_update", { id: "{t1}", status: "done", note: "Good." }),
    tool("A", "task_update", { id: "{t1}", status: "later" }),
  ],
});

// ── live updates to a task ───────────────────────────────────────────────────────────────────
const interject = (task, text, kind, person) => ({ op: "call", name: "interjectTask", args: [task, text, kind ? { kind } : {}, ...(person ? [person] : [])] });
const HOLD = [{ match: "Hold", hold: true }, { match: "Reply", text: "Result." }];
const heldTask = (extra = {}) => save("t1", { title: "Hold the line", botId: "pip", status: "ready", orchestrator: bot("scout"), reviewers: [person()], ...extra });

add("interject: a running task takes the update into its turn", {
  replies: HOLD,
  steps: [heldTask(), { op: "run" }, interject("{t1}", "Switch to the v2 schema.", "correction"), interject("{t1}", "Also mind the tests."), { op: "release", task: "t1", text: "Switched." }, { op: "run" }],
});
add("interject: a failed steer is told at the next turn, a later one is steered", {
  replies: HOLD,
  steps: [
    heldTask(),
    { op: "run" },
    { op: "steering", fail: true },
    interject("{t1}", "This one cannot be steered."),
    { op: "steering", fail: false },
    interject("{t1}", "This one can."),
    { op: "release", task: "t1", text: "Done." },
    { op: "run" },
  ],
});
add("interject: a turn that is still starting is not told it waits for the next turn", {
  replies: HOLD,
  steps: [heldTask({ status: "later" }), { op: "together", calls: [{ name: "startTask", args: ["{t1}"] }, { name: "interjectTask", args: ["{t1}", "Early word.", {}] }] }, { op: "release", task: "t1", text: "Done." }],
});
add("interject: an idle task keeps the update for its next turn", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply later", botId: "pip", status: "later", orchestrator: bot("scout"), reviewers: [person()] }),
    interject("{t1}", "Remember the edge case."),
    interject("{t1}", "And the other one.", "correction"),
    call("moveTask", "{t1}", "ready"),
    { op: "run" },
    interject("{t1}", "After the result."),
    call("moveTask", "{t1}", "done"),
    interject("{t1}", "After done."),
  ],
});
add("interject: who may and what is refused", {
  steps: [
    save("t1", { title: "Reply later", botId: "pip", status: "later", orchestrator: bot("scout"), reviewers: [person()] }),
    interject("{t1}", ""),
    interject("{t1}", "   "),
    interject("{t1}", "x".repeat(4001)),
    interject("{t1}", "x".repeat(4000)),
    interject("{t1}", "Fine.", "shout"),
    interject("ghost", "Fine."),
    interject("{t1}", "From a stranger.", undefined, "stranger"),
    interject("{t1}", "From the owner by name.", undefined, "owner"),
    ...starts("scout"),
    tool("A", "task_interject", { id: "{t1}", text: "From the orchestrator." }),
    chatFor("c2", "patch"),
    turnOf("P", "c2", "patch"),
    tool("P", "task_interject", { id: "{t1}", text: "From a bot that has no part in it." }),
    tool("A", "task_interject", { id: "{t1}", text: "A correction.", kind: "correction" }),
    tool("A", "task_interject", { id: "{t1}", text: "", kind: "update" }),
    tool("A", "task_interject", { id: "ghost", text: "x" }),
    call("taskNotes", "{t1}"),
  ],
});
add("interject: an Epic's orchestrator may speak to its tasks, a task in a pipeline waiting at a gate keeps it", {
  replies: stageReplies,
  jobs: REPO,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", SOFTWARE),
    save("e1", { title: "Epic", kind: "epic", orchestrator: bot("scout") }),
    save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [person()], status: "ready", projectId: "{p1}", parentId: "{e1}" }),
    { op: "run", note: "Spec" },
    interject("{t1}", "Mind the tone.", "correction"),
    ...starts("scout"),
    tool("A", "task_interject", { id: "{t1}", text: "From the Epic's orchestrator." }),
    decide("t1", "approve", person()),
    { op: "run", note: "Build sees the updates" },
  ],
});
add("interject: updates survive a restart and are told to the next turn", {
  replies: [{ match: "Hold", hold: true }, { match: "Reply", text: "Result." }],
  steps: [
    heldTask(),
    { op: "run" },
    interject("{t1}", "Steered while it ran."),
    { op: "steering", fail: true },
    interject("{t1}", "Not taken."),
    { op: "restart" },
    interject("{t1}", "After the restart."),
    call("moveTask", "{t1}", "ready"),
    { op: "replies", rules: [{ match: "Hold", text: "Result." }] },
    { op: "run" },
  ],
});
add("interject: many updates keep their order and a cap", {
  steps: [save("t1", { title: "Reply later", botId: "pip", status: "later" }), ...Array.from({ length: 12 }, (_, i) => interject("{t1}", "Update number " + (i + 1) + ".")), call("taskNotes", "{t1}")],
});
add("interject: updates while the task waits for the second person or is stopped", {
  replies: HOLD,
  steps: [heldTask(), { op: "run" }, { op: "stop", task: "t1" }, interject("{t1}", "While it is stopped."), call("moveTask", "{t1}", "ready"), { op: "replies", rules: [{ match: "Hold", text: "Result." }] }, { op: "run" }],
});

// ── hand-offs between bots, reviews by bots, callers who are not the owner ───────────────────
add("handoff: a bot gives a task to another bot and hears how it went", {
  replies: [{ match: "Reply", text: "Result of the work." }, { match: "ready for your review", text: "Accepted." }],
  steps: [
    ...starts("pip"),
    tool("A", "task_create", { title: "Reply for me", bot: "scout", status: "ready" }),
    { op: "run", note: "Scout works, Pip is told" },
    tool("A", "task_list"),
    tool("A", "task_update", { id: "{t1}", status: "done", note: "Thanks." }),
  ],
});
add("handoff: a task that fails tells its creator", {
  replies: [{ match: "Fragile", fail: "Rate limited" }],
  steps: [...starts("pip"), tool("A", "task_create", { title: "Fragile job", bot: "scout", status: "ready" }), { op: "run" }, { op: "run" }],
});
add("handoff: any one reviewer is enough, all reviewers are needed", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply any", botId: "pip", status: "ready", reviewers: [person(), bot("scout")], reviewRule: "any" }),
    save("t2", { title: "Reply all", botId: "pip", status: "ready", reviewers: [person(), bot("scout")], reviewRule: "all" }),
    { op: "run" },
    call("reviewTask", "{t1}", "approved", "Fine."),
    call("reviewTask", "{t2}", "approved", "Fine."),
    call("reviewTask", "{t2}", "approved", "Fine.", "stranger"),
    call("reviewTask", "{t2}", "changes_requested", "Not yet."),
  ],
});
add("callers: someone who is not the owner moves, reviews and decides", {
  replies: [{ match: "Reply", text: "Result." }],
  steps: [
    save("t1", { title: "Reply please", botId: "pip", status: "ready", reviewers: [person()] }),
    { op: "run" },
    call("moveTask", "{t1}", "done", {}, "stranger"),
    call("reviewTask", "{t1}", "approved", "", "stranger"),
    call("interjectTask", "{t1}", "Hello", {}, "stranger"),
    call("moveTaskStage", "{t1}", "x", "", "stranger"),
    call("taskStageGate", "{t1}", "approve", "", "stranger"),
    call("saveTask", { title: "Made by the owner", status: "later" }),
  ],
});
add("pipelines: deciding for a bot with a delegate and the gate kinds a person approves", {
  replies: stageReplies,
  jobs: REPO,
  steps: [
    { op: "project", fields: { name: "App", folder: "/repo" }, as: "p1" },
    call("setProjectPipeline", "{p1}", SOFTWARE),
    save("t1", { title: "Say hi", body: "Add a greeting.", assignee: bot("pip"), orchestrator: bot("pip"), reviewers: [bot("scout"), person()], status: "ready", projectId: "{p1}" }),
    { op: "run", note: "Spec" },
    { op: "decide", task: "t1", decision: "approve", actor: person(), delegate: "pip" },
    { op: "run", note: "Build" },
    { op: "decide", task: "t1", decision: "approve", actor: bot("scout"), delegate: "patch" },
    { op: "decide", task: "t1", decision: "approve", actor: bot("scout") },
    decide("t1", "approve", person(), "Looks fine."),
    { op: "run", note: "Verify" },
  ],
});
