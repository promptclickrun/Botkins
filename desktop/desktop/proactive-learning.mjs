// A proactive skill is a reusable way to turn particular sources into a suggestion.
// Recipes contain only known operations and source types. Feedback can change which
// ones the bot tries, without writing to its profile, installed skills or permissions.
import { createHash } from "node:crypto";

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
export const VERIFICATION_STATUSES = Object.freeze(["verified", "gentle_check", "secondary_only", "unverified", "failed"]);
export const VERIFICATION_REASON_CODES = Object.freeze([
  "secondary_only",
  "unverified",
  "failed",
  "pending_unrechecked",
  "missing_primary_evidence",
  "mismatched_primary_evidence",
  "not_gentle_question",
]);
const SECONDARY_SOURCE_TOKENS = new Set([
  "mail", "email", "emails", "gmail", "outlook", "imap", "inbox", "mailbox",
  "imessage", "sms", "mms", "message", "messages", "messaging", "text", "texts",
  "whatsapp", "telegram", "slack", "discord", "teams", "chat", "chats",
  "notification", "notifications", "notify", "digest", "feed", "mention", "mentions",
  "newsletter", "newsletters",
]);
// Generic web, news, social, or page-fetch tools are never authoritative systems of record,
// even when paired with domain words like "web_search_orders" or "news_flights".
const NON_PRIMARY_WEB_TOKENS = new Set([
  "web", "browser", "browse", "scrape", "crawler", "crawl", "news",
  "reddit", "twitter", "social", "bing", "duckduckgo", "tavily", "exa",
  "perplexity", "serp", "http", "curl", "wikipedia", "wiki",
]);
// Positively recognized authoritative system-of-record domains (calendars, accounts, orders,
// shipments, billing, bookings, issue/project trackers, device/home state, weather, contacts).
// Unrecognized tools default closed to "unknown" (usable as leads, never as primary proof).
const PRIMARY_AUTHORITATIVE_TOKENS = new Set([
  "calendar", "calendars", "googlecalendar", "gcal", "ical", "caldav",
  "event", "events", "appointment", "appointments", "schedule", "schedules",
  "account", "accounts", "order", "orders", "shipment", "shipments",
  "tracking", "package", "packages", "carrier", "parcel", "parcels",
  "invoice", "invoices", "billing", "payment", "payments", "transaction", "transactions",
  "receipt", "receipts", "subscription", "subscriptions", "bank", "banking", "balance", "balances",
  "stripe", "shopify", "square", "quickbooks", "xero", "plaid", "paypal", "venmo",
  "flight", "flights", "booking", "bookings", "reservation", "reservations", "itinerary",
  "github", "gitlab", "bitbucket", "linear", "jira", "asana", "trello", "clickup", "monday",
  "issue", "issues", "ticket", "tickets", "pull", "pulls", "commit", "commits", "release", "releases",
  "workflow", "workflows", "deployment", "deployments", "incident", "incidents",
  "pagerduty", "datadog", "sentry", "hubspot", "salesforce", "zendesk",
  "task", "tasks", "todo", "todos", "todoist", "reminder", "reminders",
  "homeassistant", "thermostat", "sensor", "sensors", "lock", "locks",
  "weather", "forecast", "health", "contacts", "contact",
]);
const GENTLE_QUESTION_START_RE = /^(?:is|are|was|were|has|have|had|did|do|does|can|could|would|should|might|may|will|still|want|wondering|quick check|any update)\b/i;
export const GENTLE_CHECK_WHY = "This has not been confirmed against the primary source yet.";
export const GENTLE_CHECK_NEXT = "Reply if you want me to check the primary source, or ignore this if it is already handled.";

const COMPOSIO_META_DISCOVERY_TOOLS = new Set(["composio_search_tools", "composio_manage_connections"]);
const COMPOSIO_META_EXEC_TOOLS = new Set(["composio_multi_execute_tool"]);

function extractMetaToolSlugs(args) {
  if (!args || typeof args !== "object") return [];
  const slugs = [];
  const push = (val) => {
    if (typeof val === "string" && val.trim()) slugs.push(val.trim());
  };
  for (const key of ["tools", "actions", "calls"]) {
    if (Array.isArray(args[key])) {
      for (const item of args[key]) {
        const slug = item && typeof item === "object"
          ? (item.tool_slug ?? item.toolSlug ?? item.slug ?? item.tool ?? item.name)
          : "";
        slugs.push(typeof slug === "string" ? slug.trim() : "");
      }
    }
  }
  push(args.tool_slug ?? args.toolSlug ?? args.slug ?? args.toolkit);
  return slugs;
}

/**
 * Classifies a host-observed live tool into "secondary" (email, texts, chat, notifications, digests),
 * "primary" (positively identified authoritative account, order, calendar, issue, or system-of-record read),
 * or "unknown" (default closed: readable as a lead, never primary proof).
 * Mixed Composio meta-tool batches stay "unknown" because one result carries a single evidence ID.
 */
export function classifyLiveSourceRole(toolName, args) {
  if (typeof toolName !== "string" || !toolName.trim()) return "unknown";
  const lower = toolName.trim().toLowerCase();
  const sep = lower.indexOf("__");
  const baseTool = sep >= 0 ? lower.slice(sep + 2) : lower;
  if (COMPOSIO_META_DISCOVERY_TOOLS.has(baseTool)) return "unknown";
  if (COMPOSIO_META_EXEC_TOOLS.has(baseTool)) {
    const slugs = extractMetaToolSlugs(args);
    if (slugs.length === 0) return "unknown";
    const roles = slugs.map((slug) => classifyLiveSourceRole(slug));
    if (roles.every((role) => role === "primary")) return "primary";
    if (roles.every((role) => role === "secondary")) return "secondary";
    return "unknown";
  }
  const cleaned = lower.replace(/^composio__/, "");
  const tokens = cleaned.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.length === 0) return "unknown";
  if (tokens.some((token) => SECONDARY_SOURCE_TOKENS.has(token))) return "secondary";
  if (tokens.some((token) => NON_PRIMARY_WEB_TOKENS.has(token))) return "unknown";
  if (tokens.some((token) => PRIMARY_AUTHORITATIVE_TOKENS.has(token))) return "primary";
  return "unknown";
}

function liveSourceRole(fact) {
  if (!fact || fact.kind !== "live") return "unknown";
  if (fact.sourceRole === "primary" || fact.sourceRole === "secondary" || fact.sourceRole === "unknown") {
    return fact.sourceRole;
  }
  if (typeof fact.tool === "string" && fact.tool.trim()) return classifyLiveSourceRole(fact.tool);
  return "unknown";
}

/**
 * True only when the candidate headline is a single neutral verification question
 * (starts with an interrogative/check stem, ends with "?", and does not smuggle
 * declarative sentences or assertion prefixes).
 */
export function isGentleQuestion({ title = "" } = {}) {
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  if (!cleanTitle || cleanTitle.includes("\n")) return false;
  if (!cleanTitle.endsWith("?")) return false;
  const body = cleanTitle.slice(0, -1).trim();
  if (!body || body.includes("?") || body.includes("!") || body.includes(";")) return false;
  if (/(?:\.\s+|:\s+|\s-\s|\s--\s|\u2014|\u2013)/.test(body)) return false;
  return GENTLE_QUESTION_START_RE.test(body);
}
export const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const normalized = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const probability = (p) => Math.min(.98, Math.max(.02, p));
const MIN_RATINGS = 6;
const PROMOTION_MARGIN = 0.005;
const WINDOW = 80; // Delivered suggestions. Quiet checks do not evict feedback.

// Predict a helpful vote. Starting with small, explicit priors lets the first run
// rank candidates too. All adjustable coefficients are small integer steps from that prior.
function score(features, weights) {
  let p = .50;
  if (features.includes("personal")) p += .10;
  if (features.includes("combined")) p += .09;
  if (features.includes("timely")) p += .12;
  for (const name of features) p += (weights[name] ?? 0) * .05;
  return probability(p);
}

function loss(examples, weights) {
  return examples.reduce((sum, row) => sum + (score(row.features, weights) - Number(row.vote === "up")) ** 2, 0) / examples.length;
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
    try {
      const { candidates, revisit } = JSON.parse(reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1"));
      if (Array.isArray(candidates) && candidates.length <= 4) return { candidates, revisit };
    } catch {
      // Report the format error without copying rejected proposals into the run log.
    }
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

/**
 * Enforces the primary-source verification gate against host-observed evidence for this run.
 * Returns a controlled reason code from `VERIFICATION_REASON_CODES` when the candidate must be held, or "".
 *
 * Rules:
 * - Explicit failure statuses (`secondary_only`, `unverified`, `failed`) or un-rechecked `pending` always hold.
 * - `gentle_check` passes only when the candidate renders an actual non-asserting question.
 * - Directly observed local Botkins signals (`kind === "signal"`, no `live` evidence) and nonfactual
 *   suggestions (`prepare`, `connect`, `discover`, `unblock` without secondary-only live evidence or
 *   ungrounded `verified` claims) are preserved.
 * - Factual alerts (`method === "alert"` without a local signal, or any `alert` / `timeSensitive` /
 *   secondary-source candidate on `live` evidence) MUST bind `verification.evidenceId` to a host-observed
 *   primary `live` evidence ID in this candidate's `facts`, or render an actual `gentle_check` question.
 */
export function verificationFailure(verification, { method, facts = [], byId = null, title = "", why = "", timeSensitive = false } = {}) {
  const hasFactsContext = Array.isArray(facts) && facts.length > 0;
  const factIds = new Set(facts.map((e) => e.id));
  const liveFacts = facts.filter((e) => e.kind === "live");
  const primaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "primary");
  const secondaryLiveFacts = liveFacts.filter((e) => liveSourceRole(e) === "secondary");
  const hasSignal = facts.some((e) => e.kind === "signal");
  const hasLive = liveFacts.length > 0;

  if (verification) {
    if (verification.status === "secondary_only") return "secondary_only";
    if (verification.status === "unverified") return "unverified";
    if (verification.status === "failed") return "failed";
    if (verification.pending === true && verification.rechecked !== true && verification.status !== "gentle_check") {
      return "pending_unrechecked";
    }
    if (verification.status === "gentle_check") {
      if (hasFactsContext && !isGentleQuestion({ title, why })) return "not_gentle_question";
      return "";
    }
    if (verification.evidenceId && hasFactsContext) {
      const target = (byId ? byId.get(verification.evidenceId) : null) ?? facts.find((e) => e.id === verification.evidenceId);
      if (!target || !factIds.has(target.id)) return "mismatched_primary_evidence";
      if (target.kind === "live") {
        const role = liveSourceRole(target);
        if (role === "secondary") return "secondary_only";
        if (role !== "primary") return "mismatched_primary_evidence";
      } else if (hasLive) {
        return "mismatched_primary_evidence";
      } else if (method === "alert" && target.kind !== "signal") {
        return "mismatched_primary_evidence";
      }
    }
  }

  if (!hasFactsContext) return "";

  const needsLivePrimaryProof =
    hasLive &&
    (method === "alert" ||
      timeSensitive === true ||
      secondaryLiveFacts.length > 0 ||
      verification?.status === "verified");

  if (needsLivePrimaryProof) {
    const id = verification?.evidenceId;
    if (verification?.status !== "verified" || !id) {
      return secondaryLiveFacts.length > 0 && primaryLiveFacts.length === 0
        ? "secondary_only"
        : "missing_primary_evidence";
    }
    const target = (byId ? byId.get(id) : null) ?? facts.find((e) => e.id === id);
    if (!target || !factIds.has(target.id) || target.kind !== "live") return "mismatched_primary_evidence";
    const role = liveSourceRole(target);
    if (role === "secondary") return "secondary_only";
    if (role !== "primary") return "mismatched_primary_evidence";
    return "";
  }

  // Factual alerts grounded only in memory/chat/goal (neither a directly observed local Botkins signal
  // nor a verified primary live source) must ask gently instead of asserting a fact.
  if (method === "alert" && !hasSignal && !hasLive) {
    return "missing_primary_evidence";
  }

  return "";
}

/**
 * Evaluates all proposals with full per-candidate trace metadata (validated opaque IDs and controlled
 * codes only, never evidence text) and enforces the primary-source verification gate alongside dedupe
 * and recipe filtering.
 */
export function evaluateSuggestions(proposals, evidence, learning, recent = []) {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  const history = learning?.history ?? [];
  const catalog = new Map(skillCatalog(history).map((r) => [r.key, r]));
  let winner = null;
  let winnerIndex = -1;
  const candidates = [];
  const counts = { verificationHeld: 0, deduped: 0, retired: 0, weak: 0, invalid: 0 };
  let firstHoldReason = "";

  const list = Array.isArray(proposals) ? proposals : [];
  for (let i = 0; i < list.length; i++) {
    const proposal = list[i];
    const refsRaw = Array.isArray(proposal?.refs) ? proposal.refs.filter((id) => typeof id === "string") : [];
    const validRefs = [...new Set(refsRaw.filter((id) => byId.has(id)))].slice(0, 4);
    const validMethod = typeof proposal?.method === "string" && Object.hasOwn(METHODS, proposal.method) ? proposal.method : "";
    const candidateId = "cand_" + digest(String(i) + "\n" + validMethod + "\n" + validRefs.join(","));
    const verification = normalizeVerification(proposal);
    const validEvidenceId = verification?.evidenceId && byId.has(verification.evidenceId) ? verification.evidenceId : "";
    const traceEntry = {
      id: candidateId,
      ...(validMethod && { method: validMethod }),
      refs: validRefs,
      status: "rejected",
      ...(verification && {
        verification: {
          status: verification.status,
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
    if (recipe?.status === "retired") {
      counts.retired++;
      traceEntry.filter = "retired_recipe";
      continue;
    }
    const title = shortText(proposal.title, 120);
    const isGentle = verification?.status === "gentle_check";
    const why = isGentle ? GENTLE_CHECK_WHY : shortText(proposal.why, 600);
    const next = isGentle ? GENTLE_CHECK_NEXT : shortText(proposal.next, 300);
    if (!title || !why || !next || title.includes("\n")) {
      counts.invalid++;
      traceEntry.filter = "invalid";
      continue;
    }
    const verifyError = verificationFailure(verification, {
      method,
      facts,
      byId,
      title,
      why,
      timeSensitive: proposal.timeSensitive === true,
    });
    if (verifyError) {
      counts.verificationHeld++;
      if (!firstHoldReason) firstHoldReason = verifyError;
      traceEntry.status = "held";
      traceEntry.filter = "verification";
      traceEntry.reason = verifyError;
      continue;
    }
    const key = digest(facts.map((e) => e.key).sort().join("\n"));
    const wording = digest(normalized(title + " " + why + " " + next));
    if (recent.some((row) => row.key === key || row.wording === wording)) {
      counts.deduped++;
      traceEntry.status = "deduped";
      traceEntry.filter = "dedupe";
      continue;
    }
    const features = [method, ...steps];
    if (sources.some((s) => ["memory", "chat", "goal"].includes(s))) features.push("personal");
    for (const e of facts) if (e.kind === "memory" || e.kind === "goal") features.push(e.id);
    if (sources.length > 1) features.push("combined");
    if (sources.includes("signal") || (sources.includes("live") && proposal.timeSensitive === true)) features.push("timely");
    const priority = probability(score(features, learning?.weights ?? {}) + (recipe?.status === "preferred" ? .04 : 0));
    traceEntry.score = Math.round(priority * 100);
    // One current source can justify a timely alert. A general idea needs a personal anchor.
    if (priority < .55) {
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
    // Unverified gentle checks never carry model-written action offers.
    const offer = isGentle ? null : offerFrom(proposal.offer);
    winnerIndex = i;
    traceEntry.status = "selected";
    winner = {
      candidateId,
      priority, text: [title, why, next].join("\n\n"), refs, offer,
      ...(verification && {
        verification: {
          status: verification.status,
          ...(validEvidenceId && { evidenceId: validEvidenceId }),
          ...(verification.pending && { pending: true }),
          ...(verification.rechecked && { rechecked: true }),
        },
      }),
      // What the hard silence reads (desktop/proactive-preferences.mjs): the words the person would see.
      candidate: { title, why, next, ...(offer && { offer: { label: offer.label } }) },
      example: { method, sources, steps, features, key, wording, score: Math.round(priority * 100) },
    };
  }

  const filters = [];
  if (list.length > 0) {
    filters.push({
      name: "verification",
      result: counts.verificationHeld > 0 ? "hold" : "pass",
      ...(counts.verificationHeld > 0 && { count: counts.verificationHeld, reason: firstHoldReason }),
    });
    filters.push({
      name: "dedupe",
      result: counts.deduped > 0 ? "drop" : "pass",
      ...(counts.deduped > 0 && { count: counts.deduped }),
    });
    if (counts.retired > 0) filters.push({ name: "retired_recipe", result: "drop", count: counts.retired });
    if (counts.weak > 0) filters.push({ name: "weak_priority", result: "drop", count: counts.weak });
    if (counts.invalid > 0) filters.push({ name: "invalid", result: "drop", count: counts.invalid });
  }

  const held = !winner && counts.verificationHeld > 0
    ? { count: counts.verificationHeld, reason: firstHoldReason }
    : null;

  return { winner, candidates, filters, held };
}

/** Select at most one grounded suggestion. The model supplies the ideas, never the score,
 * votes or source types. Unknown evidence, weak candidates, unverified facts and repeats cannot reach delivery. */
export function selectSuggestion(proposals, evidence, learning, recent = []) {
  return evaluateSuggestions(proposals, evidence, learning, recent).winner;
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
