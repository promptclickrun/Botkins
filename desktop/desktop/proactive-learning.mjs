// A proactive skill is a reusable way to turn particular sources into a suggestion.
// Recipe labels are feedback data, never executable steps or permissions.
import { createHash } from "node:crypto";
import { copiesRecord, verifySuggestions } from "./proactive-verifier.mjs";
import { isPreciseLocationText, isSensitiveText, scrubText } from "./continuity-guard.mjs";
import { parseModelJson } from "./model-json.mjs";

const SOURCES = { goal: "open goals", memory: "saved memory", chat: "past conversations", signal: "Botkins activity", live: "a connected source" };
export const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const normalized = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const probability = (p) => Math.min(.98, Math.max(.02, p));
const MIN_RATINGS = 6;
const PROMOTION_MARGIN = 0.005;
const WINDOW = 80; // Delivered suggestions. Quiet checks do not evict feedback.

function loss(examples, weights) {
  return examples.reduce((sum, row) => {
    const prediction = row.features.reduce((p, name) => p + (Object.hasOwn(weights, name) ? weights[name] : 0) * .05, .5);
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
        const n = (Object.hasOwn(weights, name) ? weights[name] : 0) + delta;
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

const recipeKey = (method, sources, steps) => digest(JSON.stringify([method, sources, steps]));
const recipeLabel = (method, sources, steps) =>
  method + (sources.length ? " from " + sources.map((s) => SOURCES[s] ?? s).join(" and ") : "") + (steps.length ? " · " + steps.join(" → ") : "");

/** Identical recipes merge across runs. Two independent votes with a two-vote lead
 * promote or retire one. A changed vote or an aging example can bring it back to trial. */
export function skillCatalog(history) {
  const recipes = new Map();
  for (const { method, sources, steps = [], vote } of history) {
    if (!method) continue;
    const key = recipeKey(method, sources, steps);
    if (!recipes.has(key)) recipes.set(key, { key, method, sources, steps, label: recipeLabel(method, sources, steps), up: 0, down: 0 });
    if (vote) recipes.get(key)[vote]++;
  }
  return [...recipes.values()].map((r) => ({ ...r, status: r.up - r.down >= 2 ? "preferred" : r.down - r.up >= 2 ? "retired" : "trial" }));
}

const shortText = (value, limit) => typeof value === "string" && value.trim().length <= limit ? value.trim() : "";

const invalidPacket = () => Object.assign(new Error("The model didn't return a list of proactive suggestions. The next check can try again."), { code: "INVALID_PROACTIVE_PACKET" });
const fragment = /[{}]|```|^\s*\[|["'](?:notify|prompt|candidates|offer|alternative|refs|action)["']\s*:/i;

// Broken JSON can contain private action prompts or a decision to stay quiet.
export function proposalsFrom(reply) {
  if (reply == null || (typeof reply === "string" && ["", "[SILENT]"].includes(reply.trim()))) return { candidates: [] };
  if (typeof reply === "string") {
    const packet = parseModelJson(reply);
    if (packet) {
      const { candidates, revisit, notify } = packet;
      const list = Array.isArray(candidates) ? candidates : [candidates ?? packet];
      if (notify === false) return { candidates: list.map(c => ({ ...(typeof c === "string" ? { text: c } : c), notify: false })), revisit, notify };
      if ([packet, ...list].some(c => c?.notify !== undefined && typeof c.notify !== "boolean")) throw invalidPacket();
      if (list.some(c => typeof c === "string" && fragment.test(c) && c.trim() !== "[SILENT]")) throw invalidPacket();
      const malformed = [];
      for (const candidate of list) {
        if (candidate?.notify === false) continue;
        const { title } = displayFields(candidate);
        if (title === "[SILENT]") continue;
        if (title) return { candidates: list, revisit };
        malformed.push(candidate);
      }
      if (!malformed.length && (list.length || !notify)) return { candidates: list, revisit };
      const { title, why, next } = displayFields(packet);
      if (title === "[SILENT]") return { candidates: list, revisit };
      if (title && ![title, why, next].some(text => fragment.test(text))) {
        // Carry source restrictions through recovery, never the declined rows' text or actions.
        const refs = new Set(proposalRefs(packet));
        for (const row of malformed) {
          for (const ref of proposalRefs(row)) refs.add(ref);
          const hint = normalizeVerification(row)?.evidenceId;
          if (hint) refs.add(hint);
        }
        return { candidates: [...list, { ...packet, refs: [...refs] }], revisit };
      }
    } else if (!fragment.test(reply)) return { candidates: [{ text: reply }] };
  }
  throw invalidPacket();
}

export function proposalRefs(proposal) {
  const refs = proposal?.refs ?? [];
  return Array.isArray(refs) ? refs : [refs];
}

function displayFields(proposal, clean = value => value) {
  const text = (...values) => clean(values.find(v => typeof v === "string" && v.trim())?.trim() ?? "");
  const heading = text(proposal?.title);
  const body = text(proposal?.why, proposal?.body, proposal?.text, proposal?.message, proposal);
  const full = heading || body || text(proposal?.next);
  const title = full.split(/\r?\n/, 1)[0].slice(0, 120).trim();
  const rest = full.slice(title.length).trim();
  const why = [rest, heading && body].filter(Boolean).join("\n").slice(0, 600);
  const next = heading || body ? text(proposal?.next).slice(0, 4000) : "";
  return { title, why, next };
}

export function signalPointer(signal) {
  const meta = signal.signalMeta;
  return digest(JSON.stringify([meta?.entity, meta?.runId ?? meta?.entityId ?? meta?.eventId ?? signal.key ?? signal.id]));
}

// A review is a lookup plan, never a saved answer, tool invocation or permission.
export function reviewFrom(revisit, evidence, now) {
  if (typeof revisit?.at !== "string" || !/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(revisit.at)) return null;
  const at = Date.parse(revisit.at);
  if (!Number.isFinite(at) || at <= now) return null;
  const refs = revisit.refs ?? [];
  if (!Array.isArray(refs)) return null;
  const lookup = new Map(evidence.map(e => [e.id, e]));
  const rows = [...new Set(refs)].sort().map(id => lookup.get(id));
  if (rows.some(e => !e)) return null;
  const intent = shortText(revisit.intent, 240);
  const plan = { refs: [] };
  if (intent && !isSensitiveText(intent) && !isPreciseLocationText(intent) && !/[\r\n{}]|https?:\/\//i.test(intent) &&
      !evidence.some(row => copiesRecord(intent, row))) plan.intent = scrubText(intent);
  if (!rows.length && !plan.intent) return null;
  for (const row of rows) {
    if (row.kind === "signal") (plan.signals ??= []).push(signalPointer(row));
    else if (row.kind === "live") (plan.tools ??= []).push(row.tool);
    else plan.refs.push(row.id);
  }
  return { at, ...plan, key: "review:" + digest(JSON.stringify([at, plan])) };
}

/** Reject the button, not the recommendation, if its label is unusable or it repeats another action. */
export function offerFrom(offer, primary) {
  const label = shortText(offer?.label, 60);
  const prompt = shortText(offer?.prompt, 1200);
  const key = normalized(label);
  if (!key || !normalized(prompt) || /[\r\n\u2028\u2029]/.test(label) || ["not now", "discuss", "why this appeared"].includes(key)) return null;
  if (primary && (normalized(primary.label) === key || normalized(primary.prompt) === normalized(prompt))) return null;
  return { label, prompt };
}

// A proposal may point to evidence or flag a pending item, but never certify it.
export function normalizeVerification(proposal) {
  if (!proposal || typeof proposal !== "object") return null;
  const raw = proposal.verification;
  const pending = raw?.pending === true || proposal.pending === true;
  const evidenceId = raw?.evidenceId ?? proposal.primaryEvidenceId;
  if (raw == null && !pending && !evidenceId) return null;
  return { status: "unverified", ...(typeof evidenceId === "string" && { evidenceId: evidenceId.trim() }), ...(pending && { pending }) };
}

// A plain-text retry loses the fact key. Compare the visible words in that case,
// but let two distinct keyed revisions use the same wording.
export function sameSuggestion(row, choice, words) {
  if (choice.key && row.key === choice.key) return true;
  if (row.key?.startsWith("fact-")) {
    if (choice.key?.startsWith("fact-")) return false;
    // Older receipts stored only a keyed digest. Recreate it for a plain-text retry.
    if (!row.plainWording && words) return row.wording === digest(JSON.stringify([row.key, words]));
  }
  return (row.plainWording ?? row.wording) === (choice.plainWording ?? choice.wording);
}

export async function evaluateSuggestions(proposals, evidence, learning, recent = [], options = {}) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const history = learning?.history ?? [];
  const catalog = new Map(skillCatalog(history).map((r) => [r.key, r]));
  const pending = new Map();
  const ordered = [];
  const candidates = [];
  const counts = { deduped: 0, declined: 0, invalid: 0, outOfScope: 0 };
  const dedupe = (trace) => {
    counts.deduped++;
    Object.assign(trace, { status: "deduped", filter: "dedupe" });
  };
  const list = Array.isArray(proposals) ? proposals : [];
  for (let i = 0; i < list.length; i++) {
    const proposal = list[i];
    const descriptions = Array.isArray(proposal?.steps) ? proposal.steps.map(s => shortText(s, 300)).filter(Boolean) : [];
    const cited = proposalRefs(proposal);
    const validRefs = [...new Set(cited.filter(id => typeof id === "string" && byId.has(id)))];
    // The audit sees the candidate. Training only needs stable identity, not
    // arbitrary free text supplied as a method or a step.
    const label = shortText(proposal?.method, 120);
    const method = options.privateTraining && label ? 'method-' + digest(label) : label;
    const steps = options.privateTraining ? descriptions.map(s => 'step-' + digest(s)) : descriptions;
    const candidateId = "cand_" + digest(JSON.stringify([i, method, validRefs]));
    const verification = normalizeVerification(proposal);
    // The proposer can suggest which of its refs to inspect first. It can't add
    // another source, veto a good binding or certify a claim with that hint.
    const validEvidenceId = validRefs.includes(verification?.evidenceId) ? verification.evidenceId : "";
    const traceEntry = {
      id: candidateId,
      refs: validRefs,
      status: "rejected",
      ...(verification?.evidenceId && !validEvidenceId && { refIssue: "uncited_evidence_id" }),
      ...(verification && {
        verification: {
          status: "unverified",
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
        },
      }),
    };
    candidates.push(traceEntry);

    // Host-issued IDs belong to one recipient's evidence packet. Never convert a
    // reference from a different check into uncited text for this person.
    if ([...cited, verification?.evidenceId].some(id => typeof id === "string" && /^(?:live|signal|goal|memory|chat)-[a-f0-9]{20}$/.test(id.trim()) && !byId.has(id.trim()))) {
      counts.outOfScope++;
      traceEntry.filter = "permissions";
      continue;
    }
    const { title, why, next } = displayFields(proposal);
    if (options.check?.person === "owner" && options.preview) {
      // Scrub before splitting: otherwise a URL or secret straddling the title
      // boundary could leave its trailing half in the stored body.
      const safe = displayFields(proposal, options.preview);
      traceEntry.title = safe.title;
      traceEntry.body = [safe.why, safe.next].filter(Boolean).join(" ");
    }
    if (proposal?.notify === false || title === "[SILENT]") {
      counts.declined++;
      traceEntry.filter = "declined";
      continue;
    }
    if (!title) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    if (cited.some(id => !byId.has(id))) traceEntry.refIssue = "uncited_evidence_id";
    const facts = validRefs.map((id) => byId.get(id));
    const sources = [...new Set(facts.map((e) => e.kind))].sort();
    traceEntry.sources = sources;
    const recipe = catalog.get(recipeKey(method, sources, steps));
    const offer = offerFrom(proposal.offer);
    const alternative = offer && offerFrom(proposal.alternative, offer);
    const pendingCheck = verification?.pending;
    const factKey = typeof proposal.factKey === "string" ? proposal.factKey.trim() : "";
    const revision = typeof proposal.revision === "string" ? proposal.revision.trim() : "";
    const identity = { ...(factKey && { factKey }), ...(revision && { revision }) };
    // Delivery compares both fingerprints again after concurrent checks finish.
    // Only a due, host-confirmed reminder can have another occurrence of the
    // same revision. A proposal cannot certify its own repeat permission.
    const occurrence = factKey && options.occurrence?.(factKey, revision);
    const factId = factKey && "fact-" + digest(JSON.stringify(occurrence ? [factKey, revision, occurrence] : [factKey, revision]));
    const words = normalized(title + " " + why + " " + next);
    const plainWording = digest(words);
    let localKey = factId;
    if (!localKey && !sources.includes("live")) localKey = sources.includes("signal") ? digest(facts.map((e) => e.key).sort().join("\n")) : plainWording;
    const example = factId ? { key: factId, wording: digest(JSON.stringify([factId, words])), plainWording }
      : { key: localKey, wording: plainWording };
    if (recent.some(row => sameSuggestion(row, example, words))) {
      dedupe(traceEntry);
      continue;
    }
    const features = [];
    if (!options.operationalOnly) {
      features.push(...new Set([method, ...steps].filter(Boolean)));
      if (sources.some((s) => ["memory", "chat", "goal"].includes(s))) features.push("personal");
      for (const e of facts) if (e.kind === "memory" || e.kind === "goal") features.push(e.id);
      if (sources.length > 1) features.push("combined");
      if (sources.includes("signal") || (sources.includes("live") && proposal.timeSensitive === true)) features.push("timely");
    }
    const rationale = shortText(proposal.rationale, 400);
    const rawDeadline = typeof proposal.deadlineAt === "string" ? Date.parse(proposal.deadlineAt) : proposal.deadlineAt;
    const deadlineAt = Number.isFinite(rawDeadline) && rawDeadline > 0 && rawDeadline <= 8.64e15 ? Math.trunc(rawDeadline) : undefined;
    const fields = { title, ...(why && { why }), ...(next && { next }), ...(rationale && { rationale }), ...(offer && { offer: offer.label, request: offer.prompt }),
      ...(alternative && { alternative: alternative.label, alternativeRequest: alternative.prompt }),
      ...(deadlineAt && { deadline: new Date(deadlineAt).toISOString() }) };
    const feedback = features.map((name) => [name, learning?.weights?.[name]]).filter(([, weight]) => Number.isFinite(weight));
    const input = { id: candidateId, method: label, steps: descriptions, refs: validRefs, fields, ...identity, ...(pendingCheck && { pending: true }),
      evidenceId: validEvidenceId || undefined,
      recipe: recipe && { up: recipe.up, down: recipe.down }, feedback: Object.fromEntries(feedback) };
    pending.set(candidateId, { input, identity, traceEntry, offer, alternative, deadlineAt, method, steps, features, example, index: i, occurrence });
  }

  const cited = [...pending.values()].map(entry => entry.input).filter(input => input.refs.length);
  const audits = await verifySuggestions(cited, byId, options);
  const cancelled = options.signal?.aborted || (options.current && !options.current());
  // Iterate in the proposing agent's order, even when the audit omits or reorders rows.
  for (const [id, entry] of pending) {
    const { input, identity, traceEntry, offer, alternative, deadlineAt, method, steps, features, example } = entry;
    const { id: candidateId, refs, fields: { title, why, next, rationale } } = input;
    const { sources } = traceEntry;
    const decision = !refs.length ? { auditDropped: true, detailCode: "uncited_claim" }
      : audits.get(id) ?? { error: "verifier_unavailable", detailCode: "invalid_verdict" };
    if (decision.repair) traceEntry.repair = decision.repair;
    if (decision.error || decision.auditDropped) {
      Object.assign(traceEntry, { auditDropped: true, reason: decision.error ?? "unverified",
        detailCode: decision.detailCode ?? "invalid_verdict", ...decision.diagnostics });
    }
    if (cancelled) {
      traceEntry.filter = "freshness";
      continue;
    }
    const { evidenceId } = decision;
    const anchor = byId.get(evidenceId);
    if (evidenceId) traceEntry.verification = { ...traceEntry.verification, status: "verified", evidenceId,
      ...(input.pending && anchor?.at >= options.check?.at && anchor.at <= options.now && { rechecked: true }) };
    else delete traceEntry.verification;
    if (!example.key) {
      // Keep the existing single-record key. Personal context can change across bots without changing the event.
      const parts = new Set((decision.bindings ?? []).map((pair) => "record-" + digest(JSON.stringify(pair))));
      for (const id of refs) {
        const fact = byId.get(id);
        if (fact.kind === "signal") parts.add(fact.key);
      }
      const keys = [...parts].sort();
      // A result list can support unrelated ideas. Without a bound row use the idea, not the list.
      example.key = !keys.length ? example.wording : keys.length === 1 ? keys[0] : "records-" + digest(JSON.stringify(keys));
      if (recent.some(row => row.key === example.key)) {
        dedupe(traceEntry);
        continue;
      }
    }
    traceEntry.status = ordered.length ? "outranked" : "selected";
    if (ordered.length) traceEntry.filter = "ranking";
    // Only the selected alert needs protection on later replies. The existing
    // audit may have narrowed a batch to one record. Never serialize bindings.
    else if (decision.bindings?.length) options.bindCitations?.(refs.filter(ref => byId.get(ref).kind === "live"), decision.bindings);
    ordered.push({
      candidateId, ...identity, text: [title, why, next].filter(Boolean).join("\n\n"), refs, offer,
      ...(options.occurrence && { proposalIndex: entry.index, occurrence: entry.occurrence }),
      ...(alternative && { alternative }),
      ...(traceEntry.auditDropped && { auditDropped: true }),
      ...(traceEntry.verification && { verification: traceEntry.verification }),
      ...(rationale && { rationale }),
      ...(deadlineAt !== undefined && { deadlineAt }),
      // What the hard silence reads (desktop/proactive-preferences.mjs): the words the person would see.
      candidate: { title, why, next, ...(offer && { offer: { label: offer.label } }), ...(alternative && { alternative: { label: alternative.label } }) },
      example: options.operationalOnly ? example : { method, sources, steps, features, ...example },
    });
  }

  const filters = [];
  if (list.length > 0) {
    filters.push({
      name: "dedupe",
      result: counts.deduped > 0 ? "drop" : "pass",
      ...(counts.deduped > 0 && { count: counts.deduped }),
    });
    if (counts.declined > 0) filters.push({ name: "declined", result: "drop", count: counts.declined });
    if (counts.invalid > 0) filters.push({ name: "invalid", result: "drop", count: counts.invalid });
    if (counts.outOfScope) filters.push({ name: "permissions", result: "drop", count: counts.outOfScope });
  }

  return { winner: ordered[0] ?? null, ordered, candidates, filters };
}

// A persisted incumbent may have learned from a delivery that is no longer
// private. Rebuild from eligible votes only. Views are read often, so reuse a
// fit only for the same ordered inputs, never as authority for eligibility.
const privateFits = new WeakMap();
export function privateLearning(learning, eligible) {
  const history = learning.history.filter(eligible);
  const key = JSON.stringify(history.filter(r => r.vote).map(r => [r.runId, r.epoch, r.vote, r.features]));
  let fit = privateFits.get(learning);
  if (fit?.key !== key) {
    fit = { key, ...fitPolicy(history) };
    privateFits.set(learning, fit);
  }
  return { history, weights: { ...fit.weights }, evaluation: fit.evaluation && { ...fit.evaluation } };
}

function refreshPrivateFit(learning, eligible) {
  const { weights, evaluation } = privateLearning(learning, eligible);
  Object.assign(learning, { weights, evaluation });
}

export function rememberSuggestion(gate, runId, example, eligible) {
  const learning = gate.learning ??= { history: [], weights: {} };
  if (learning.history.some((r) => r.runId === runId)) return;
  learning.history.push({ runId, ...example });
  if (learning.history.length > WINDOW) {
    const evicted = learning.history.shift();
    if (!eligible && evicted.vote) Object.assign(learning, fitPolicy(learning.history));
  }
  // Delivery receipts can age out before the longer training history does.
  if (eligible) refreshPrivateFit(learning, eligible);
}

export function rateSuggestion(learning, runId, vote, eligible) {
  if (!learning) return;
  const index = learning.history.findIndex((r) => r.runId === runId);
  const row = learning.history[index];
  if (!row || row.vote === vote || (eligible && !eligible(row))) return;
  // Only a newly appended label leaves the incumbent's training split intact.
  // A correction, retraction or late vote gets a clean replay in delivery order.
  const append = !eligible && !row.vote && !learning.history.slice(index + 1).some((r) => r.vote);
  if (vote) row.vote = vote;
  else delete row.vote;
  if (eligible) refreshPrivateFit(learning, eligible);
  else Object.assign(learning, fitPolicy(learning.history, append ? learning.weights : {}));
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
