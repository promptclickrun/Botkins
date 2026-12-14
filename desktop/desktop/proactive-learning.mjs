// A proactive skill is a reusable way to turn particular sources into a suggestion.
// Recipes contain only known operations and source types. Feedback can change which
// ones the bot tries, without writing to its profile, installed skills or permissions.
import { createHash } from "node:crypto";
import { SOURCE_RECORD_TYPES } from "./source-record-types.mjs";
import { verifySuggestions } from "./proactive-verifier.mjs";
import { parseModelJson } from "./model-json.mjs";

export const METHODS = {
  prepare: "Work back from a commitment to something the person can prepare ahead of time.",
  connect: "Connect two facts the person encountered separately and explain the implication.",
  discover: "Find an opportunity to pursue a stated interest or goal, including one they haven't asked about.",
  unblock: "Identify a dependency and suggest the smallest next step that would unblock it.",
  alert: "Identify a material change or deadline and what the person can do about it.",
};
// The model may compose a short procedure out of these checks. Only the step IDs
// survive a run, so fetched text can never become instructions in a learned skill.
export const SKILL_STEPS = {
  window: "Find a usable window before a commitment.",
  prerequisite: "Identify a prerequisite and verify that it is still outstanding.",
  recurrence: "Check whether a pattern recurs on separate occasions.",
  fit: "Test an opportunity against the person's stated constraints.",
  alternatives: "Compare feasible options against the person's priorities.",
  change: "Find what has changed since the person last considered this.",
};
const SOURCES = { goal: "open goals", memory: "saved memory", chat: "past conversations", signal: "Botkins activity", live: "a connected source" };
const METHOD_LABELS = { prepare: "Preparation", connect: "Connections", discover: "Discovery", unblock: "Unblocking work", alert: "Alerts" };
export const VERIFICATION_STATUSES = Object.freeze(["verified", "secondary_lead", "gentle_check", "secondary_only", "unverified", "failed"]);
export const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const normalized = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const probability = (p) => Math.min(.98, Math.max(.02, p));
const MIN_RATINGS = 6;
const PROMOTION_MARGIN = 0.005;
const WINDOW = 80; // Delivered suggestions. Quiet checks do not evict feedback.

function loss(examples, weights) {
  return examples.reduce((sum, row) => {
    const prediction = row.features.reduce((p, name) => p + (weights[name] ?? 0) * .05, .5);
    return sum + (probability(prediction) - Number(row.vote === "up")) ** 2;
  }, 0) / examples.length;
}

/** Coordinate hill climbing on mean squared prediction error. Take the single best
 * improving neighbour each step. Validate the finished policy once on the newest third.
 * Replay from the prior when votes change so replacing or removing a vote undoes its effect. */
export function fitPolicy(history, incumbent = {}) {
  const rated = history.filter((row) => row.vote === "up" || row.vote === "down");
  if (rated.length < MIN_RATINGS) return { weights: {}, evaluation: null };
  const split = Math.floor(rated.length * 2 / 3);
  const training = rated.slice(0, split);
  const validation = rated.slice(split);
  const features = new Set(training.flatMap((row) => row.features));
  const axes = [...features].filter((name) => training.filter((row) => row.features.includes(name)).length >= 2);
  const objective = (weights) => loss(training, weights) + .002 * Object.values(weights).reduce((sum, n) => sum + n * n, 0);
  let weights = {};
  let best = objective(weights);
  for (;;) {
    let next = weights;
    for (const name of axes) {
      for (const delta of [-1, 1]) {
        const n = (weights[name] ?? 0) + delta;
        if (Math.abs(n) > 4) continue;
        const candidate = { ...weights, [name]: n };
        const value = objective(candidate);
        if (value < best - 1e-6) {
          best = value;
          next = candidate;
        }
      }
    }
    if (next === weights) break;
    weights = next;
  }
  const baseline = loss(validation, {});
  const challenger = loss(validation, weights);
  const previous = loss(validation, incumbent);
  const keepPrevious = previous + PROMOTION_MARGIN < baseline;
  const promoted = challenger + PROMOTION_MARGIN < (keepPrevious ? previous : baseline);
  return {
    weights: promoted ? weights : keepPrevious ? incumbent : {},
    evaluation: { trained: training.length, tested: validation.length, baseline, previous, challenger, promoted },
  };
}

const recipeKey = (method, sources, steps) => [method, sources.join("+"), steps.join(">")].join(":");
const recipeLabel = (method, sources, steps) =>
  METHOD_LABELS[method] + " from " + sources.map((s) => SOURCES[s]).join(" and ") + (steps.length ? " · " + steps.join(" → ") : "");

/** Identical recipes merge across runs. Two independent votes with a two-vote lead
 * promote or retire one. A changed vote or an aging example can bring it back to trial. */
export function skillCatalog(history) {
  const recipes = new Map();
  for (const { method, sources, steps = [], vote } of history) {
    const key = recipeKey(method, sources, steps);
    if (!recipes.has(key)) recipes.set(key, { key, method, sources, steps, label: recipeLabel(method, sources, steps), up: 0, down: 0 });
    if (vote) recipes.get(key)[vote]++;
  }
  return [...recipes.values()].map((r) => ({ ...r, status: r.up - r.down >= 2 ? "preferred" : r.down - r.up >= 2 ? "retired" : "trial" }));
}

const shortText = (value, limit) => typeof value === "string" && value.trim().length <= limit ? value.trim() : "";

/** A malformed answer is a failed check. Its inputs may be tried again on the next tick. */
export function proposalsFrom(reply) {
  if (reply == null || (typeof reply === "string" && ["", "[SILENT]"].includes(reply.trim()))) return { candidates: [] };
  if (typeof reply === "string" && reply.length <= 16000) {
    const { candidates, revisit } = parseModelJson(reply) ?? {};
    if (Array.isArray(candidates) && candidates.length <= 4) return { candidates, revisit };
  }
  throw new Error("The model didn't return a list of proactive suggestions. The next check can try again.");
}

/** A one-shot review retains pointers, never the deferred idea or the source text.
 * It must name personal evidence still available at delivery, and a specific future instant. */
export function reviewFrom(revisit, evidence, now) {
  if (typeof revisit?.at !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(revisit.at)) return null;
  const at = Date.parse(revisit.at);
  if (!Number.isFinite(at) || at < now + 3600_000 || at > now + 30 * 86400_000) return null;
  const refs = revisit.refs;
  if (!Array.isArray(refs) || !refs.length || refs.length > 4) return null;
  const personal = new Set(evidence.filter((e) => ["chat", "memory", "goal"].includes(e.kind)).map((e) => e.id));
  if (refs.some((id) => !personal.has(id))) return null;
  const ids = [...new Set(refs)].sort();
  return { at, refs: ids, key: "review:" + digest(ids.join("\n")) };
}

/**
 * The one thing a candidate offers to do for the person: a short label for a button, and the request the
 * bot is sent when the person takes it. Anything else is no offer; the suggestion itself still stands.
 */
export function offerFrom(offer) {
  const label = shortText(offer?.label, 60);
  const prompt = shortText(offer?.prompt, 1200);
  return label && prompt && !label.includes("\n") ? { label, prompt } : null;
}

/**
 * Normalizes optional primary-source verification metadata attached to a proactive candidate.
 * Returns null when a proposal omits verification metadata (preserving existing non-factual candidates).
 */
export function normalizeVerification(proposal) {
  if (!proposal || typeof proposal !== "object") return null;
  const raw = proposal.verification;
  const hasTopLevel =
    proposal.verified !== undefined ||
    proposal.primarySourceVerified !== undefined ||
    proposal.pending !== undefined ||
    proposal.rechecked !== undefined ||
    proposal.sourceKind !== undefined ||
    proposal.primaryEvidenceId !== undefined;
  if (raw == null && !hasTopLevel) return null;
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  let status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  if (!VERIFICATION_STATUSES.includes(status)) {
    const sourceKind = String(obj.sourceKind ?? proposal.sourceKind ?? "").trim().toLowerCase();
    if (sourceKind === "secondary" || sourceKind === "notification" || sourceKind === "secondary_only") {
      status = "secondary_only";
    } else if (obj.verified === false || proposal.verified === false || obj.primarySourceVerified === false || proposal.primarySourceVerified === false) {
      status = "unverified";
    } else if (obj.verified === true || proposal.verified === true || obj.primarySourceVerified === true || proposal.primarySourceVerified === true) {
      status = "verified";
    } else if (typeof raw === "boolean") {
      status = raw ? "verified" : "unverified";
    } else if (obj.pending === true || proposal.pending === true) {
      status = obj.rechecked === true || proposal.rechecked === true ? "verified" : "unverified";
    } else {
      status = "unverified";
    }
  }
  const pending = obj.pending === true || proposal.pending === true;
  const rechecked = obj.rechecked === true || proposal.rechecked === true;
  const rawEvidenceId = obj.evidenceId ?? obj.primaryEvidenceId ?? obj.primary_evidence_id ?? obj.primaryRef ?? proposal.primaryEvidenceId;
  const evidenceId = typeof rawEvidenceId === "string" ? rawEvidenceId.trim() : "";
  return {
    status,
    ...(evidenceId && { evidenceId }),
    ...(pending && { pending: true }),
    ...(rechecked && { rechecked: true }),
  };
}

// A single rating should matter before there are enough examples to train
// the policy. Use the latest close match, never a method-wide penalty or veto.
function recentAdjustment(title, outcomes) {
  const topic = new Set(normalized(title).split(" "));
  for (const { said, vote, chosen } of outcomes ?? []) {
    if (!said || (!vote && chosen !== "take")) continue;
    const prior = new Set(normalized(said).split(" "));
    const common = [...prior].filter((word) => topic.has(word)).length;
    if (common >= 2 && 2 * common > Math.max(prior.size, topic.size)) return vote === "down" ? -5 : 5;
  }
  return 0;
}

export async function evaluateSuggestions(proposals, evidence, learning, recent = [], options = {}) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const history = learning?.history ?? [];
  const catalog = new Map(skillCatalog(history).map((r) => [r.key, r]));
  const pending = [];
  const verifiedDomains = new Set();
  let budgetReached = false;
  let winner = null;
  let winnerIndex = -1;
  const candidates = [];
  const counts = { verificationHeld: 0, deduped: 0, weak: 0, invalid: 0 };
  const unverifiedDomains = new Set();
  let firstHold;

  const hold = (trace, reason, detailCode, diagnostics) => {
    counts.verificationHeld++;
    const cause = { reason, ...(detailCode && { detailCode }), ...diagnostics };
    if (!firstHold || (reason === "verifier_unavailable" && !budgetReached)) firstHold = cause;
    Object.assign(trace, { status: "held", filter: "verification", ...cause });
  };
  const dedupe = (trace) => {
    counts.deduped++;
    Object.assign(trace, { status: "deduped", filter: "dedupe" });
  };
  const list = Array.isArray(proposals) && proposals.length <= 4 ? proposals : [];
  for (let i = 0; i < list.length; i++) {
    const proposal = list[i];
    const refsRaw = Array.isArray(proposal?.refs) ? proposal.refs.filter((id) => typeof id === "string") : [];
    const validRefs = [...new Set(refsRaw.filter((id) => byId.has(id)))].slice(0, 4);
    const validMethod = typeof proposal?.method === "string" && Object.hasOwn(METHODS, proposal.method) ? proposal.method : "";
    const candidateId = "cand_" + digest(String(i) + "\n" + validMethod + "\n" + validRefs.join(","));
    const verification = normalizeVerification(proposal);
    // The proposer can suggest which of its refs to inspect first. It can't add
    // another source, veto a good binding or certify a claim with that hint.
    const validEvidenceId = validRefs.includes(verification?.evidenceId) ? verification.evidenceId : "";
    const traceEntry = {
      id: candidateId,
      ...(validMethod && { method: validMethod }),
      refs: validRefs,
      status: "rejected",
      ...(verification?.evidenceId && !validEvidenceId && { refIssue: "uncited_evidence_id" }),
      ...(verification && {
        verification: {
          // Only a matching independent verdict below may mark a trace verified.
          status: verification.status === "verified" ? "unverified" : verification.status,
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
          ...(verification.rechecked && { rechecked: true }),
        },
      }),
    };
    candidates.push(traceEntry);

    if (!validMethod) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const { method, refs, steps = [] } = proposal;
    if (!Array.isArray(steps) || steps.length > 3 || steps.some((s) => typeof s !== "string" || !Object.hasOwn(SKILL_STEPS, s)) || new Set(steps).size !== steps.length) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    if (!Array.isArray(refs) || !refs.length || refs.length > 4 || refs.some((id) => !byId.has(id))) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const facts = [...new Set(refs)].map((id) => byId.get(id));
    if (method === "connect" && facts.length < 2) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const sources = [...new Set(facts.map((e) => e.kind))].sort();
    traceEntry.sources = sources;
    const recipe = catalog.get(recipeKey(method, sources, steps));
    const isLead = verification?.status === "secondary_lead" || verification?.status === "gentle_check";
    const title = shortText(proposal.title, 120);
    const why = shortText(proposal.why, 600);
    const next = shortText(proposal.next, 300);
    const offer = isLead || sources.includes("live") ? null : offerFrom(proposal.offer);
    if (!title || !why || !next || title.includes("\n")) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const pendingCheck = verification?.pending && !verification.rechecked && !isLead;
    const fresh = facts.some((e) => e.kind === "live" && e.at >= options.check?.at && e.at <= options.now);
    if (pendingCheck && !fresh) {
      hold(traceEntry, "pending_unrechecked");
      continue;
    }
    if (verification?.status === "failed" || (!fresh && ["secondary_only", "unverified"].includes(verification?.status))) {
      hold(traceEntry, verification.status);
      continue;
    }
    // Don't pay to verify an explicitly factual preparation idea from notes.
    // Keep personal advice rankable and let alerts identify missing source domains.
    if (!sources.includes("live") && !sources.includes("signal") &&
        (isLead || (method === "prepare" && (verification?.status === "verified" || proposal.deadlineAt != null || proposal.timeSensitive === true)))) {
      hold(traceEntry, isLead ? "unverified_lead" : "missing_primary_evidence", "personal_only");
      continue;
    }
    // A live read may contain many records. Wait for the verifier to bind the one in the alert.
    const localKey = sources.includes("live") ? null : digest(facts.map((e) => e.key).sort().join("\n"));
    const wording = digest(normalized(title + " " + why + " " + next));
    if (recent.some((row) => (localKey && row.key === localKey) || row.wording === wording)) {
      dedupe(traceEntry);
      continue;
    }
    const features = [method, ...steps];
    if (sources.some((s) => ["memory", "chat", "goal"].includes(s))) features.push("personal");
    for (const e of facts) if (e.kind === "memory" || e.kind === "goal") features.push(e.id);
    if (sources.length > 1) features.push("combined");
    if (sources.includes("signal") || (sources.includes("live") && proposal.timeSensitive === true)) features.push("timely");
    const rationale = isLead ? "" : shortText(proposal.rationale, 400);
    const rawDeadline = typeof proposal.deadlineAt === "string" ? Date.parse(proposal.deadlineAt) : proposal.deadlineAt;
    const deadlineAt = !isLead && Number.isFinite(rawDeadline) && rawDeadline > 0 && rawDeadline <= 8.64e15 ? Math.trunc(rawDeadline) : undefined;
    const fields = { title, why, next, ...(rationale && { rationale }), ...(offer && { offer: offer.label, request: offer.prompt }),
      ...(deadlineAt && { deadline: new Date(deadlineAt).toISOString() }) };
    const feedback = features.map((name) => [name, learning?.weights?.[name]]).filter(([, weight]) => weight);
    const input = { id: candidateId, method, refs: validRefs, fields, lead: isLead, ...(pendingCheck && { pending: true }),
      evidenceId: validEvidenceId && (!sources.includes("live") || byId.get(validEvidenceId).kind === "live") ? validEvidenceId : undefined,
      recipe: recipe?.status, feedback: Object.fromEntries(feedback) };
    pending.push({ i, input, traceEntry, offer, deadlineAt, steps, features, localKey, wording });
  }

  const decisions = await verifySuggestions(pending.map((entry) => entry.input), byId, options);
  for (const decision of decisions.values()) {
    if (!decision.lead && byId.get(decision.evidenceId)?.kind === "live") verifiedDomains.add(decision.domain);
  }
  for (const { i, input, traceEntry, offer, deadlineAt, steps, features, localKey, wording } of pending) {
    const { id: candidateId, method, refs, fields: { title, why, next, rationale } } = input;
    const { sources } = traceEntry;
    const decision = decisions.get(candidateId);
    if (decision?.repair) traceEntry.repair = decision.repair;
    if (!decision || decision.error) {
      hold(traceEntry, decision?.error ?? "verifier_unavailable", decision?.detailCode, decision?.diagnostics);
      if (decision?.budgetReached) budgetReached = true;
      if (decision?.missingDomain) unverifiedDomains.add(decision.missingDomain);
      continue;
    }
    if (decision.declined) {
      counts.weak++;
      traceEntry.filter = "weak_priority";
      traceEntry.score = decision.priority;
      continue;
    }
    const { lead, evidenceId, domain } = decision;
    const anchor = byId.get(evidenceId);
    if (input.pending && !(anchor?.kind === "live" && anchor.at >= options.check.at && anchor.at <= options.now)) {
      hold(traceEntry, "pending_unrechecked");
      continue;
    }
    if (lead && (verifiedDomains.has(domain) || options.availablePrimaryDomains?.has(domain))) {
      hold(traceEntry, "missing_primary_evidence", "primary_available");
      continue;
    }
    if (lead) unverifiedDomains.add(domain);
    if (evidenceId) traceEntry.verification = { ...traceEntry.verification, status: lead ? "secondary_lead" : "verified", evidenceId,
      ...(input.pending && { rechecked: true }) };
    else delete traceEntry.verification;
    let key = localKey;
    if (!key) {
      // Keep the existing single-record key. Personal context can change across bots without changing the event.
      const parts = new Set(decision.bindings.map((pair) => "record-" + digest(JSON.stringify(pair))));
      for (const id of refs) {
        const fact = byId.get(id);
        if (fact.kind === "signal") parts.add(fact.key);
      }
      const keys = [...parts].sort();
      key = keys.length === 1 ? keys[0] : "records-" + digest(JSON.stringify(keys));
    }
    if (!localKey && recent.some((row) => row.key === key)) {
      dedupe(traceEntry);
      continue;
    }
    const score = Math.max(0, Math.min(100, decision.priority + recentAdjustment(title, options.context?.outcomes)));
    const priority = score / 100;
    traceEntry.score = score;
    if (!decision.notify) {
      counts.weak++;
      traceEntry.filter = "weak_priority";
      continue;
    }
    if (winner && priority <= winner.priority) {
      traceEntry.status = "outranked";
      traceEntry.filter = "ranking";
      continue;
    }
    if (winnerIndex >= 0) {
      candidates[winnerIndex].status = "outranked";
      candidates[winnerIndex].filter = "ranking";
    }
    winnerIndex = i;
    traceEntry.status = "selected";
    const headline = lead ? `Unconfirmed lead: ${title}` : title;
    const detail = lead ? `${why} Not verified against a primary source.` : why;
    winner = {
      candidateId,
      priority, text: [headline, detail, next].join("\n\n"), refs, offer,
      ...(traceEntry.verification && { verification: traceEntry.verification }),
      ...(rationale && { rationale }),
      ...(deadlineAt !== undefined && { deadlineAt }),
      // What the hard silence reads (desktop/proactive-preferences.mjs): the words the person would see.
      candidate: { title: headline, why: detail, next, ...(offer && { offer: { label: offer.label } }) },
      example: { method, sources, steps, features, key, wording, score },
    };
  }

  const filters = [];
  if (list.length > 0) {
    filters.push({
      name: "verification",
      result: counts.verificationHeld > 0 ? "hold" : "pass",
      ...(counts.verificationHeld > 0 && { count: counts.verificationHeld, ...firstHold }),
    });
    filters.push({
      name: "dedupe",
      result: counts.deduped > 0 ? "drop" : "pass",
      ...(counts.deduped > 0 && { count: counts.deduped }),
    });
    if (counts.weak > 0) filters.push({ name: "weak_priority", result: "drop", count: counts.weak });
    if (counts.invalid > 0) filters.push({ name: "invalid", result: "drop", count: counts.invalid });
  }

  const held = !winner && counts.verificationHeld > 0
    ? { count: counts.verificationHeld, ...firstHold, ...(budgetReached && { budgetReached }) }
    : null;

  return {
    winner,
    candidates,
    filters,
    held,
    verifiedDomains,
    unverifiedDomains: SOURCE_RECORD_TYPES.filter((d) => unverifiedDomains.has(d) && !verifiedDomains.has(d)),
  };
}

export function rememberSuggestion(gate, runId, example) {
  const learning = gate.learning ??= { history: [], weights: {} };
  if (learning.history.some((r) => r.runId === runId)) return;
  learning.history.push({ runId, ...example });
  if (learning.history.length > WINDOW) {
    const evicted = learning.history.shift();
    if (evicted.vote) Object.assign(learning, fitPolicy(learning.history));
  }
}

export function rateSuggestion(learning, runId, vote) {
  if (!learning) return;
  const index = learning.history.findIndex((r) => r.runId === runId);
  const row = learning.history[index];
  if (!row || row.vote === vote) return;
  // Only a newly appended label leaves the incumbent's training split intact.
  // A correction, retraction or late vote gets a clean replay in delivery order.
  const append = !row.vote && !learning.history.slice(index + 1).some((r) => r.vote);
  if (vote) row.vote = vote;
  else delete row.vote;
  Object.assign(learning, fitPolicy(learning.history, append ? learning.weights : {}));
}

/** Only the summary goes to clients. Examples and evidence fingerprints stay on the host. */
export function learningView(learning) {
  const history = learning?.history ?? [];
  const catalog = skillCatalog(history);
  return {
    rated: history.filter((row) => row.vote).length,
    ...(learning?.evaluation && { evaluation: learning.evaluation }),
    preferred: catalog.filter((r) => r.status === "preferred").map((r) => r.label),
    retired: catalog.filter((r) => r.status === "retired").map((r) => r.label),
  };
}
