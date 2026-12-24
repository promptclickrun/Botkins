// The pure parts: the schemas and rules of contract.mjs, policy.mjs and follow-up.mjs.
import { fixtures, mod, record, save, variants } from "../lib.mjs";

export default async function () {
  const C = await mod("improvement/contract.mjs");
  const P = await mod("improvement/policy.mjs");
  const F = await mod("improvement/follow-up.mjs");
  const X = await fixtures();
  const { owner, member, local, scope, setup, setupReceipt, policy, track, matter, part, history, change, delivery, resolution, order, correction, nextDelivery } = X;
  const out = [];
  const run = (f, args, call) => record(out, f, args, call);
  const clone = (v) => JSON.parse(JSON.stringify(v));

  // ── the schemas, and the words they refuse in ──
  const second = { ...matter, matterId: "b", eventKey: "refund-b", sourceId: "s2", title: "Refund B", job: { jobId: "j2", nextCheckAt: 500 }, projection: { projectionId: "p2", visibility: "private" } };
  const ended = { ...matter, state: "handled", checkPending: false, job: { jobId: "j1", nextCheckAt: null } };
  const answered = { ...order, resolution: { ...resolution, deliveryId: "d1" }, resolutionJournal: [{ botId: "b1", response: resolution }] };
  const inference = { ...change, kind: "inference", evidenceIds: ["e1", "e2"] };
  const recovery = { ...change, kind: "recovery", target: "strategy", strategy: { operation: "read", verified: true, ref: "r1" } };
  delete recovery.metrics;
  const schemas = {
    id: [C.id, ["a", "", " ", "a b", "a\tb", "a\u00a0b", "a\u2028b", "x".repeat(200), "x".repeat(201), "é".repeat(200), "😀".repeat(100), "😀".repeat(101), "a\u007fb", "a\u0000b", 5, null, [], {}]],
    compact: [C.compact, ["ok", "", " ", "  ", "\u00a0", "a\nb", "a\tb", "x".repeat(320), "x".repeat(321), "😀".repeat(160), "😀".repeat(161), "a\u007fb", " a ", 5, null, {}]],
    time: [C.time, [1, 0, -1, 1.5, 1e15, 2 ** 53, 2 ** 53 - 1, "3", null, true]],
    revision: [C.revision, [0, 1, -1, 1.5, 2 ** 53 - 1, 2 ** 53, -(2 ** 53), "0", null]],
    policyRecord: [C.policyRecord, [...variants(policy), { ...policy, consent: "legacy", hostOn: false }, { ...policy, consent: "legacy", hostOn: true }, { ...policy, consent: "no" }, { ...policy, consent: "new", hostOn: false }, { ...policy, optedOut: ["a", "a"] }, { ...policy, optedOut: ["a", "b"] }, {}]],
    followingRow: [C.followingRow, [...variants(part.following[0]), { ...part.following[0], goalId: undefined }]],
    linkPart: [C.linkPart, [...variants(part), { ...part, following: [...part.following, ...part.following] }, { ...part, following: [part.following[0], { ...part.following[0], matterId: "z" }] }, { ...part, following: [part.following[0], { ...part.following[0], projectionId: "z" }] }, { ...part, following: [] }, { ...part, policy: { ...policy, consent: "no" } }, { ...part, following: [{ ...part.following[0], evidenceKey: "e1" }] }]],
    learningReceipt: [C.learningReceipt, [...variants(change), ...variants(inference).slice(0, 12), ...variants(recovery), { ...change, afterRevision: 4 }, { ...inference, evidenceIds: ["e1"] }, { ...change, target: "permissions" }, { ...change, kind: "other" }, { ...change, kind: "recovery" }, { ...change, metrics: { before: 1, after: 2 } }, { ...change, evidenceIds: [] }, { ...change, evidenceIds: ["a", "a"] }, { ...change, status: "undone" }]],
    query: [C.query, [...variants(history), ...variants({ version: 1, hostId: "h1", type: "matter", matterId: "a" }), { type: "other" }, { ...history, type: "matter" }, null, [], "x", {}]],
    resolutionRecord: [C.resolutionRecord, [...variants(resolution), ...["intentional", "handled", "corrected", "dismissed", "remind", "other"].map(outcome => ({ ...resolution, outcome }))]],
    matterEvent: [C.matterEvent, [...variants({ at: 5, kind: "tracked", botId: "b1", nextCheckAt: 9, goalId: "g1" }), ...["tracked", "committed", "reopened", "snoozed", "handled", "stopped", "linked", "unlinked", "reassigned", "x"].map(kind => ({ at: 5, kind }))]],
    readResult: [C.readResult, [{ version: 1, status: "forbidden" }, { version: 1, status: "nope" }, { version: 1, hostId: "h1", type: "history", entries: [change] }, { version: 1, hostId: "h2", type: "history", entries: [change] }, { version: 1, hostId: "h1", type: "history", entries: [] }, ...variants({ version: 1, hostId: "h1", type: "matter", matterId: "a", revision: 1, sourceId: "s1", sourceRevision: "v1", history: [resolution], events: [{ at: 5, kind: "tracked" }] }).slice(0, 40), { version: 1, hostId: "h1", type: "matter", matterId: "z", revision: 1, sourceId: "s1", sourceRevision: "v1", history: [resolution] }, {}, null]],
    command: [C.command, [setup, track, ...variants(setup), ...variants(track).slice(0, 60), { ...setup, answer: "legacy" }, { ...setup, answer: "new" }, { ...setup, answer: "skipped" }, { ...setup, answer: "no" },
      ...[["consent", { answer: "yes" }], ["consent", { answer: "skipped" }], ["updates", { showUpdates: true }], ["updates", { showUpdates: 1 }], ["agent", { botId: "b1", optedOut: true }], ["agent", { botId: "b1", optedOut: true, hostOn: true }], ["undo", { changeId: "c1" }], ["undo", { changeId: "c1", value: "x" }],
        ["snooze", { matterId: "a", nextCheckAt: 5 }], ["snooze", { matterId: "a" }], ["handle", { matterId: "a" }], ["stop", { matterId: "a" }], ["reassign", { matterId: "a", botId: "b2" }], ["linkGoal", { matterId: "a", goalId: "g1" }], ["linkGoal", { matterId: "a", goalId: null }], ["linkGoal", { matterId: "a" }], ["linkGoal", { matterId: "a", goalId: "" }], ["other", {}]]
        .flatMap(([type, fields]) => variants({ version: 1, hostId: "h1", type, expectedRevision: 1, idempotencyKey: `edit-${type}`, ...fields }).slice(0, 14)),
      { ...track, expectedRevision: 1 }, { ...track, visibility: "shared" }, { ...track, nextCheckAt: null }, { ...track, person: "owner" }, null, [], "x", 5, {}, { type: "track" }]],
    mutationResult: [C.mutationResult, [setupReceipt, { version: 1, status: "conflict", reason: "revision", currentRevision: 1 }, { version: 1, status: "conflict", reason: "other", currentRevision: 1 }, { version: 1, status: "unsynced" }, ...variants(setupReceipt), { ...setupReceipt, revision: 0 }, {}]],
    journalEntry: [C.journalEntry, [{ version: 1, hostId: "h1", person: "owner", fingerprint: "a".repeat(64), receipt: setupReceipt }, ...variants({ version: 1, hostId: "h1", person: "owner", fingerprint: "a".repeat(64), receipt: setupReceipt }), { version: 1, hostId: "h2", person: "owner", fingerprint: "a".repeat(64), receipt: setupReceipt }, { version: 1, hostId: "h1", person: "owner", fingerprint: "A".repeat(64), receipt: setupReceipt }, { version: 1, hostId: "h1", person: "owner", fingerprint: "a".repeat(63), receipt: setupReceipt }]],
    privateMatter: [F.privateMatter, [...variants(matter), ended, { ...ended, checkPending: true }, { ...ended, job: { jobId: "j1", nextCheckAt: 5 } }, { ...matter, state: "stopped" }, { ...matter, job: { jobId: "j1", nextCheckAt: null } }, { ...matter, projection: { ...matter.projection, visibility: "shared" } }, { ...matter, person: "m1" }, { ...matter, projection: undefined }, answered, { ...matter, resolution: { ...resolution, matterId: "z" } }, { ...matter, resolutionJournal: [] }, { ...matter, resolution }, { ...matter, resolution, resolutionJournal: [{ botId: "b1", response: resolution }] }, { ...matter, resolution, resolutionJournal: [{ botId: "b1", response: resolution }, { botId: "b1", response: resolution }] }, { ...matter, lastDeliveryOrigin: { deliveryId: "d1", botId: "b2" } }, { ...matter, lastDeliveryOrigin: { deliveryId: "d1" } }]],
    operationalMatter: [F.operationalMatter, [...variants(order), answered, { ...answered, resolution: null }, { ...order, resolution: { ...resolution, matterId: "q" } }, matter]],
    delivered: [F.delivered, [...variants(delivery), { ...delivery, reminderId: "rem" }, { ...delivery, reminderId: "" }, { ...delivery, status: "sent" }]],
    compactRecord: [F.compactRecord, [{ ...delivery, resolution: null, priorResolution: null }, { ...delivery, resolution, priorResolution: null }, { ...delivery, resolution: { ...resolution, at: 100 }, priorResolution: null }, { ...delivery, resolution: null, priorResolution: { ...resolution, deliveryId: "d0", at: 100 } }, { ...delivery, resolution: null, priorResolution: { ...resolution, at: 100 } }, { ...delivery, resolution: null, priorResolution: { ...resolution, deliveryId: "d0", at: 300 } }, { ...delivery }]],
    watches: [F.watches, [[matter, second], [matter, { ...second, job: matter.job }], [matter, { ...second, projection: matter.projection }], [matter, { ...second, eventKey: matter.eventKey }], [matter, { ...second, matterId: matter.matterId }], [matter, { ...matter, hostId: "h2" }], [], [matter, 5], "x"]],
  };
  for (const [name, [schema, inputs]] of Object.entries(schemas)) {
    for (const input of inputs) {
      run("parse:" + name, [input === undefined ? null : input], () => schema.parse(input));
    }
  }

  // ── who may act ──
  const contexts = [owner, member, local, { ...owner, device: "desktop" }, { ...owner, device: "gadget" }, { ...owner, device: "browser" }, { ...owner, synced: false }, { ...owner, synced: "yes" }, { ...owner, synced: 1 }, { ...owner, hostId: "h2" }, { ...owner, privateContext: false }, { ...owner, privateContext: 1 },
    { ...owner, capabilities: [] }, { ...owner, capabilities: ["continuous-improvement-v2"] }, { ...owner, capabilities: "continuous-improvement-v1" }, { ...owner, capabilities: undefined }, { ...owner, ownerBotIds: undefined }, { ...owner, ownerBotIds: ["b1"] }, { ...owner, ownerBotIds: [] }, { ...owner, ownerBotIds: [1, "b1"] },
    { ...owner, principal: undefined }, { ...owner, principal: {} }, { ...owner, principal: { kind: "owner", extra: 1 } }, { ...owner, firstBotId: undefined }, { ...owner, firstBotId: "b2" }, { ...owner, firstBotId: "" }, { ...owner, authorizedGoalIds: ["g1"] }];
  const inputs = [setup, track, history, { version: 1, hostId: "h1", type: "matter", matterId: "a" }, { ...setup, version: 2 }, { ...setup, version: "1" }, { ...setup, version: 1.0 }, { ...setup, botId: "b3" }, { ...setup, botId: "b2" }, { ...setup, hostId: "h2" }, { ...setup, principal: owner.principal }, { ...history, botId: "b3" },
    { version: 1 }, { version: 1, hostId: "h1" }, [], null, 0, "", "x", {}, { ...track, botId: "b2" }, { ...track, botId: "b a" }, { version: 1, hostId: "h1", type: "consent", expectedRevision: 0, idempotencyKey: "k", answer: "yes" }];
  for (const ctx of contexts) {
    for (const input of inputs) {
      run("access", [ctx, input], () => C.access(ctx, input));
    }
  }
  for (const ctx of contexts) {
    for (const [host, bot] of [["h1", "b1"], ["h1", "b2"], ["h1", "b3"], ["h2", "b1"], ["h1", "b a"], ["h1", ""], ["h1", "x".repeat(201)]]) {
      run("authorized", [ctx, host, bot], () => C.authorized(ctx, host, bot));
      run("authorized", [ctx, host, null], () => C.authorized(ctx, host));
      run("authorizedWork", [ctx, host, bot], () => C.authorizedWork(ctx, host, bot));
    }
  }
  const reply = { version: 1, hostId: "h1", type: "history", entries: [change] };
  const detail = { version: 1, hostId: "h1", type: "matter", matterId: "a" };
  const response = { ...detail, revision: 1, sourceId: "s1", sourceRevision: "v1", history: [] };
  for (const ctx of [owner, member, { ...owner, privateContext: false }, { ...owner, hostId: "h2" }, { ...owner, device: "desktop" }]) {
    for (const [request, answer] of [[history, reply], [history, { ...reply, entries: [{ ...change, botId: "b2" }] }], [history, { ...reply, hostId: "h2", entries: [] }], [history, response], [detail, response], [detail, { ...response, matterId: "b" }], [detail, reply], [history, { version: 1, status: "forbidden" }], [history, null], [setup, reply], [detail, { ...response, history: [{ ...resolution, matterId: "z" }] }], [detail, { ...response, history: [resolution] }]]) {
      run("matchesRead", [ctx, request, answer], () => C.matchesRead(ctx, request, answer));
    }
  }
  for (const [method, patch] of [["setPreferences", { otherSetting: true }], ["setPreferences", { selfImprovement: true }], ["setPreferences", { selfImprovement: null }], ["setBotLearning", { maxChanges: 1 }], ["setBotLearning", { on: false }], ["setBotLearning", { report: null }], ["setBotLearning", {}], ["other", { on: true }], ["setPreferences", {}]]) {
    run("legacyEdit", [method, patch], () => C.legacyEdit(method, patch));
  }

  // ── commands against a revision ──
  const prior = C.applied({ hostId: "h1", idempotencyKey: setup.idempotencyKey, fingerprint: C.preflight(owner, setup, 0).fingerprint, revision: 1 }, "policy");
  const reversed = Object.fromEntries(Object.entries(setup).reverse());
  for (const ctx of [owner, member, { ...owner, device: "desktop" }, local, { ...owner, synced: false }]) {
    for (const input of [setup, reversed, track, history, { ...setup, expectedRevision: 5 }, { ...setup, answer: "no" }, { ...setup, idempotencyKey: "other" }, { ...setup, version: 2 }, null]) {
      for (const current of [0, 1, 5, 2 ** 53 - 1, -1, 1.5, "1", null]) {
        for (const saved of [undefined, prior, { ...prior, hostId: "h2" }, { ...prior, fingerprint: "b".repeat(64) }, { ...prior, receipt: { ...prior.receipt, idempotencyKey: "z" } }, {}, null]) {
          run("preflight", [ctx, input, current, saved === undefined ? null : saved, saved === undefined], () => C.preflight(ctx, input, current, saved));
        }
      }
    }
  }
  const plan = C.preflight(owner, track, 0);
  for (const [p, target] of [[plan, "a"], [plan, ""], [plan, "x".repeat(201)], [{ ...plan, revision: 0 }, "a"], [{ ...plan, fingerprint: "zz" }, "a"], [{ ...plan, hostId: "" }, "a"]]) {
    run("applied", [p, target], () => C.applied(p, target));
  }

  // ── policy.mjs ──
  const fresh = P.initialPolicy("h1", { kind: "new" });
  for (const origin of [{ kind: "new" }, { kind: "new", x: 1 }, { kind: "upgrade", settings: {}, bots: [] }, { kind: "upgrade", settings: { selfImprovement: false }, bots: [{ id: "b1", learning: { on: false } }, { id: "b2", learning: { report: true } }, { id: "b3", createdBy: "m1", learning: { on: false } }, { id: "a", createdBy: "owner", learning: { on: false } }] },
    { kind: "upgrade", settings: { selfImprovement: true }, bots: [{ id: "b1", learning: { on: false } }] }, { kind: "upgrade", settings: { selfImprovement: undefined, extra: 1 }, bots: [{ id: "b1", extra: 3 }] }, { kind: "upgrade", settings: { selfImprovement: "no" }, bots: [] }, { kind: "upgrade", bots: [] }, { kind: "upgrade", settings: {} },
    { kind: "other" }, {}, null, 5, { kind: "upgrade", settings: {}, bots: [{ id: "" }] }, { kind: "upgrade", settings: {}, bots: [{ id: "b b" }] }]) {
    for (const host of ["h1", "", "a b"]) run("initialPolicy", [host, origin], () => P.initialPolicy(host, origin));
  }
  const policies = [fresh, policy, { ...policy, consent: "no", hostOn: false }, { ...policy, optedOut: ["b1"] }, { ...policy, showUpdates: true }, { ...policy, consent: "legacy", hostOn: true }, { ...policy, consent: "skipped", hostOn: false }, { ...policy, hostId: "h2" }, { ...policy, consent: "no" }, {}, null, { ...policy, extra: 1 }];
  const scopes = [scope, { ...scope, botId: "b2" }, { ...scope, botId: "future" }, { ...scope, person: "m1" }, { ...scope, hostId: "h2" }, { ...scope, botId: "b a" }, { ...scope, botId: "" }, { ...scope, botId: 5 }];
  for (const p of policies) {
    // A missing policy makes the JavaScript throw a TypeError whose words are the engine's, not the rules'.
    for (const ctx of p === null ? [] : [owner, member, { ...owner, firstBotId: undefined }]) {
      for (const [flow, bot] of [["first-agent", "b1"], ["pair", "b1"], ["first-agent", "b2"], ["first-agent", ""]]) run("setupDue", [p, ctx, flow, bot], () => P.setupDue(p, ctx, flow, bot));
    }
    for (const s of scopes) {
      run("legacyProjection", [p, s], () => P.legacyProjection(p, s));
      run("effective", [p, s], () => P.effective(p, s));
      for (const ctx of [local, owner, member, { ...local, ownerBotIds: ["b2"] }, { ...local, hostId: "h2" }]) {
        run("reviewTicket", [ctx, p, s], () => P.reviewTicket(ctx, p, s));
        const ticket = P.reviewTicket(local, p, s);
        for (const t of [ticket, { ...ticket, policyRevision: 99 }, null]) run("canCommit", [ctx, p, s, t], () => P.canCommit(ctx, p, s, t));
      }
    }
    for (const kind of p === null ? [] : ["report", "idea", "repair", "share-suggestion", "decision", "reminder", "failed-work", "other"]) run("visibility", [p, kind], () => P.visibility(p, kind));
  }
  const edit = (type, fields, expectedRevision = 1, extra = {}) => ({ version: 1, hostId: "h1", type, expectedRevision, idempotencyKey: `edit-${type}`, ...fields, ...extra });
  const ops = [{ ...setup, answer: "skipped" }, { ...setup, answer: "yes" }, { ...setup, answer: "no" }, { ...setup, botId: "b2" }, { ...setup, expectedRevision: 1 }, edit("consent", { answer: "no" }), edit("consent", { answer: "yes" }, 0), edit("consent", { answer: "yes" }, 5), edit("updates", { showUpdates: true }), edit("updates", { showUpdates: false }),
    edit("agent", { botId: "b1", optedOut: true }), edit("agent", { botId: "b2", optedOut: true }), edit("agent", { botId: "b1", optedOut: false }), edit("agent", { botId: "b3", optedOut: true }), edit("undo", { changeId: "c1" }), track, edit("snooze", { matterId: "a", nextCheckAt: 5 }), { version: 1 }, null, edit("consent", { answer: "maybe" })];
  for (const p of [fresh, policy, { ...policy, optedOut: ["b1"] }, { ...policy, consent: "no", hostOn: false, revision: 3 }, { ...fresh, revision: 0 }, { ...policy, hostId: "h2" }, {}, { ...policy, optedOut: ["b2", "b1"] }]) {
    for (const ctx of [owner, member, { ...owner, firstBotId: undefined }, { ...owner, device: "desktop" }, local]) {
      for (const op of ops) run("policyAfter", [p, op, ctx], () => P.policyAfter(p, op, ctx));
    }
  }
  const undoOp = (extra = {}) => ({ version: 1, hostId: "h1", type: "undo", idempotencyKey: "u1", expectedRevision: 3, changeId: "c1", ...extra });
  for (const entry of [change, { ...change, status: "undone" }, { ...change, botId: "b3" }, { ...change, changeId: "c2" }, { ...change, afterRevision: 4, beforeRevision: 3 }, inference, recovery, null, {}]) {
    for (const ctx of [owner, member, { ...owner, hostId: "h2" }]) {
      for (const [op, current] of [[undoOp(), 3], [undoOp(), 4], [undoOp({ expectedRevision: 4 }), 3], [undoOp({ changeId: "c2" }), 3], [setup, 3], [null, 3], [undoOp({ botId: "b1" }), 3]]) run("canUndo", [ctx, entry, op, current], () => P.canUndo(ctx, entry, op, current));
      for (const s of scopes.slice(0, 5)) run("recoveryFor", [ctx, s, entry], () => P.recoveryFor(ctx, s, entry));
    }
  }

  // ── follow-up.mjs ──
  for (const m of [matter, second, ended, { ...matter, resolution }, {}, { ...matter, evidenceKey: "é" }]) {
    run("matterKey", [m], () => F.matterKey(m));
  }
  for (const d of [delivery, { ...delivery, reminderId: "rem" }, { ...delivery, botId: "b2", fact: "x" }, { ...delivery, sourceRevision: "v2" }, nextDelivery, { ...delivery, reminderId: null }, {}]) {
    run("deliveryKey", [d], () => F.deliveryKey(d));
  }
  const titles = ["Refund A", "", "Got it, I'll check the refund within two days.", "okay: remind me to call the bank so I'll check back tomorrow", "Sure!   Pay the invoice. Then email the receipt", "Noted. A", "A short one that is just long enough.", "Check the card statement and I’ll follow up until it posts to the account", "X".repeat(61), "X".repeat(59), ("word ".repeat(20)).trim(), "word ".repeat(20), "abcdefghijklmnopqrstuvwxyz".repeat(5), "😀".repeat(40), "a😀".repeat(35), "ab ".repeat(30) + "😀😀😀", "Wait; it matters? Yes! Right.", "GOT IT, check it", "got it,check", "got it,\u00a0 check the thing please now", "k\u212Aay: abc", "Okay, Okay, Okay, a long long long sentence that goes past the limit of sixty chars", "   padded title   ", "sure. ", "Got it. ", "within", " within two days", "Fix it within 2 days", "Fix the roof and I'll call so I'll do it", "Fix the roof and I\u2019ll call you later", "Fix it SO I'LL do", "12345678901234567890123456789012345678901234567890 123456789 1234567", "a ".repeat(40), "é".repeat(61), "title\nwith\nlines and a longer tail that should be cut near sixty characters ok"];
  for (const title of titles) run("followUpSubject", [title], () => F.followUpSubject(title));

  const sameHost = [matter, second];
  const dueRows = [[], [matter], sameHost, [matter, { ...second, job: { jobId: "j2", nextCheckAt: 400 } }], [ended], [matter, ended].map((m, i) => i ? { ...m, matterId: "e", eventKey: "e", job: { jobId: "je", nextCheckAt: null }, projection: undefined } : m), [matter, { ...matter }], [{ ...matter, extra: 1 }]];
  for (const rows of dueRows) for (const now of [0, 399, 400, 499, 500, 501, 10 ** 12]) run("due", [rows, now], () => F.due(rows, now));
  const ctxs = [owner, member, { ...owner, hostId: "other" }, { ...owner, ownerBotIds: ["b1"] }, { ...owner, ownerBotIds: ["b2"] }, { ...owner, device: "gadget" }, { ...owner, synced: false }, local, { ...owner, capabilities: [] }];
  const rowSets = [[matter], sameHost, [matter, second, ended], [{ ...matter, hostId: "h2" }, matter], [{ ...matter, projection: undefined }], [{ ...matter, title: "Got it, I'll check the refund within two days." }], [{ ...second, botId: "b2" }, matter], [], [matter, { ...second, job: matter.job }]];
  for (const ctx of ctxs) for (const rows of rowSets) run("followingRows", [rows, ctx], () => F.followingRows(rows, ctx));

  const cmd = (type, fields = {}, expectedRevision = 1) => ({ version: 1, hostId: "h1", type, expectedRevision, idempotencyKey: `k-${type}`, matterId: "a", ...fields });
  const resolved = { ...matter, resolution, lastDeliveryId: "d1", resolutionJournal: [{ botId: "b1", response: resolution }] };
  const sent = { ...matter, lastDeliveryId: "d1", lastDeliveryOrigin: { deliveryId: "d1", botId: "b1" } };
  for (const [m, op] of [[matter, cmd("snooze", { nextCheckAt: 900 })], [matter, cmd("handle")], [matter, cmd("stop")], [matter, cmd("reassign", { botId: "b2" })], [matter, cmd("reassign", { botId: "b3" })], [matter, cmd("linkGoal", { goalId: "g2" })], [matter, cmd("linkGoal", { goalId: null })], [second, cmd("linkGoal", { matterId: "b", goalId: "g1" })], [second, cmd("linkGoal", { matterId: "b", goalId: null })],
    [matter, cmd("snooze", { nextCheckAt: 900 }, 2)], [matter, cmd("snooze", { nextCheckAt: 900 }, 0)], [ended, cmd("snooze", { nextCheckAt: 900 })], [ended, cmd("handle")], [matter, cmd("snooze", { nextCheckAt: 900, matterId: "z" })], [resolved, cmd("reassign", { botId: "b2" })], [{ ...resolved, resolutionJournal: undefined }, cmd("reassign", { botId: "b2" })], [sent, cmd("reassign", { botId: "b2" })],
    [{ ...sent, lastDeliveryOrigin: { deliveryId: "d1", botId: "b2" } }, cmd("reassign", { botId: "b1" })], [matter, { ...setup }], [matter, null], [null, cmd("handle")], [matter, cmd("snooze", { nextCheckAt: -1 })], [matter, cmd("undo", { changeId: "c1" })], [{ ...matter, projection: undefined }, cmd("linkGoal", { goalId: "g1" })], [{ ...matter, projection: undefined }, cmd("linkGoal", { goalId: null })]]) {
    for (const ctx of [owner, member, { ...owner, authorizedGoalIds: ["g1"] }, { ...owner, authorizedGoalIds: ["g1", "g2"] }, { ...owner, ownerBotIds: ["b2"] }, { ...owner, hostId: "h2" }, { ...owner, ownerBotIds: ["b1", "b2", "b3"] }]) {
      run("editMatter", [m, op, ctx], () => F.editMatter(m, op, ctx));
    }
  }
  const verified = (extra = {}) => ({ kind: "verified", sourceRevision: "v2", nextCheckAt: 900, ...extra });
  for (const [snap, result, current] of [[matter, verified(), matter], [matter, { kind: "partial", nextCheckAt: 900 }, matter], [matter, { kind: "resolved", sourceRevision: "v3", nextCheckAt: null }, matter], [matter, { kind: "resolved", sourceRevision: "v3", nextCheckAt: 5 }, matter], [matter, { kind: "verified", nextCheckAt: 9 }, matter], [matter, verified({ extra: 1 }), matter], [matter, { kind: "other" }, matter], [matter, null, matter],
    [matter, verified(), { ...matter, revision: 2 }], [matter, verified(), ended], [ended, verified(), ended], [matter, verified(), second], [matter, verified(), { ...matter, hostId: "h2" }], [matter, verified(), { ...matter, job: { jobId: "jx", nextCheckAt: 500 } }], [matter, verified({ nextCheckAt: 0 }), matter], [matter, verified({ sourceRevision: "" }), matter], [{ ...matter, extra: 1 }, verified(), matter], [matter, verified(), null], [matter, verified(), { ...matter, state: "snoozed", job: { jobId: "j1", nextCheckAt: 900 } }]]) {
    run("afterCheck", [snap, result, current], () => F.afterCheck(snap, result, current));
  }
  const sentM = { ...order, lastDeliveryId: "d1", lastDeliveryOrigin: { deliveryId: "d1", botId: "b1" } };
  const watched = { ...matter, lastDeliveryId: "d1", lastDeliveryOrigin: { deliveryId: "d1", botId: "b1" } };
  const later = { ...resolution, resolutionId: "r2", at: 400, outcome: "corrected" };
  const writers = [undefined, { ...local, expectedRevision: 1 }, { ...local, expectedRevision: 2 }, { ...local, ownerBotIds: ["b2"], expectedRevision: 1 }, { ...local, hostId: "h2", expectedRevision: 1 }, { ...owner, expectedRevision: 1 }, { ...member, expectedRevision: 1 }];
  const answeredM = { ...sentM, revision: 2, resolution, resolutionJournal: [{ botId: "b1", response: resolution }] };
  const answeredW = { ...watched, revision: 2, resolution, resolutionJournal: [{ botId: "b1", response: resolution }] };
  for (const [m, d, r] of [[sentM, delivery, resolution], [watched, delivery, resolution], [{ ...order, lastDeliveryId: "d1" }, delivery, resolution], [answeredM, delivery, resolution], [answeredM, delivery, { ...resolution, summary: "Different" }], [answeredM, delivery, later], [answeredM, delivery, { ...later, at: 250 }], [answeredW, delivery, later], [answeredW, delivery, resolution],
    [sentM, delivery, { ...resolution, at: 100 }], [sentM, delivery, { ...resolution, deliveryId: "d2" }], [sentM, delivery, { ...resolution, matterId: "z" }], [sentM, delivery, { ...resolution, sourceRevision: "v9" }], [sentM, delivery, { ...resolution, outcome: "nope" }], [sentM, { ...delivery, hostId: "h2" }, resolution], [sentM, { ...delivery, botId: "b2" }, resolution],
    [{ ...sentM, lastDeliveryId: "d2" }, delivery, resolution], [{ ...sentM, lastDeliveryOrigin: { deliveryId: "d1", botId: "b2" } }, delivery, resolution], [order, delivery, resolution], [sentM, nextDelivery, { ...resolution, deliveryId: "d2", sourceRevision: "v2", resolutionId: "r9", at: 360 }], [sentM, delivery, null], [sentM, null, resolution], [{ ...sentM, extra: 1 }, delivery, resolution]]) {
    for (const w of writers) run("resolveDelivery", [m, d, r, w ?? null], () => F.resolveDelivery(m, d, r, w));
  }
  const matters = [matter, second, order, { ...order, matterId: "c", revision: 2, lastDeliveryId: "d3" }, { ...matter, matterId: "a", revision: 5, resolution, resolutionJournal: [{ botId: "b1", response: resolution }], lastDeliveryId: "d1" }, { ...order, matterId: "a", revision: 3, lastDeliveryId: "d1", resolution: { ...resolution, outcome: "dismissed", resolutionId: "r3" }, resolutionJournal: [{ botId: "b1", response: { ...resolution, outcome: "dismissed", resolutionId: "r3" } }] }];
  const rows = [delivery, nextDelivery, { ...delivery, deliveryId: "d0", at: 100, sourceRevision: "v0" }, { ...delivery, botId: "b2", deliveryId: "d9" }, { ...delivery, hostId: "h2", deliveryId: "d8" }, { ...delivery, matterId: "b", deliveryId: "d4", at: 250 }, delivery, { junk: 1 }, { ...delivery, deliveryId: "d3", matterId: "c", at: 250 }];
  const priorResolution = { ...resolution, deliveryId: "d0", sourceRevision: "v0", at: 150, resolutionId: "r0" };
  const withPrior = [{ ...matter, resolution: priorResolution, resolutionJournal: [{ botId: "b1", response: priorResolution }], lastDeliveryId: "d0" }, second];
  for (const mm of [matters, withPrior, [], [{ junk: 1 }]]) {
    for (const ctx of [local, owner, member, { ...local, ownerBotIds: ["b2"] }, { ...local, hostId: "h2" }]) {
      for (const [bot, limit, matterId] of [["b1", 10, undefined], ["b1", 1, "a"], ["b1", 0, "a"], ["b1", 3, "zzz"], ["b2", 5, undefined], ["b3", 5, undefined], ["b1", -1, undefined], ["b1", 1.5, undefined], ["b1", "3", undefined], ["b1", 2, "b"]]) {
        run("recommendationContext", [ctx, bot, rows, mm, limit, matterId ?? null], () => F.recommendationContext(ctx, bot, rows, mm, limit, matterId));
      }
    }
  }
  // Half of what each function could give: the first of each kind of answer is kept first, so every refusal is still there.
  const caps = { access: 50, preflight: 36, "parse:command": 40, "parse:privateMatter": 28, "parse:learningReceipt": 14, "parse:followingRow": 12, "parse:delivered": 10, "parse:operationalMatter": 10, "parse:resolutionRecord": 10, "parse:mutationResult": 6, "parse:readResult": 6, recommendationContext: 8, editMatter: 34, resolveDelivery: 28, policyAfter: 30, canCommit: 12, reviewTicket: 12, canUndo: 16, recoveryFor: 16, authorized: 24, authorizedWork: 16, followingRows: 14, setupDue: 14, legacyProjection: 12, effective: 12, matchesRead: 20, visibility: 8, due: 14, afterCheck: 18, initialPolicy: 22, followUpSubject: 40, "parse:policyRecord": 12, "parse:query": 10, "parse:journalEntry": 10, "parse:matterEvent": 10, "parse:linkPart": 10 };
  save("pure", out, Object.fromEntries(Object.entries(caps).map(([name, n]) => [name, Math.ceil(n / 2)])));
}
