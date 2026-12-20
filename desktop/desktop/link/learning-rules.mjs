// The learning policy's write rules ("learning-policy-v1"), with no Node, React or native imports, so the host
// (desktop/desktop/learning-policy.mjs) and the phone's dev mock (link-host/mock-backend.mjs) decide every write
// the same way. desktop/desktop/link/learning-rules.mjs is a byte-for-byte copy (npm run link:sync).
//
// A write names the revision it was made against (`expectedRevision`, required). The host keeps, per field, the
// revision that last changed it (`fields`: consent, showUpdates, agent:<id>). A write applies when every field it
// touches is unchanged since that revision, so an edit made offline still lands when nothing it touches moved,
// and never overrides a newer choice made on another device. A client never rebases a write onto a newer
// revision: that would turn an old tap into a new decision. Applying a change records the field's new revision,
// so a retry of an applied change can never apply again, retained request id or not.
//
// A record written before per-field history (`fields` absent) carries `floor`: the revision it had then. A field
// with no recorded change reads as changed at `floor`, so a write made before the upgrade conflicts rather than
// reversing a choice whose history is unknown. New records start at floor 0.

export const POLICY_VERSION = 1;
export const CONSENT_STATES = Object.freeze(["unset", "skipped", "yes", "no", "legacy"]);
/** "skipped" is the reference contract's spelling of "skip"; both are accepted. */
export const SETUP_ANSWERS = Object.freeze(["yes", "no", "skip", "skipped"]);
export const REQUESTS_MAX = 200;
const REQUEST_ID = /^[^\s\x00-\x1f\x7f]{1,200}$/u;
export const BOT_ID = /^[\w-]{1,80}$/;
export const intOk = (n) => Number.isInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;

/** The effective host switch of a record: consent "yes", or "legacy" that was on. */
export const hostAllows = (record) => record?.consent?.state === "yes" || (record?.consent?.state === "legacy" && record.consent.legacyOn === true);
/** Only the owner's own agents learn; an agent a member made is never the owner's data. */
export const ownerBot = (bot) => !!bot && (bot.createdBy ?? "owner") === "owner";

/** JSON with keys sorted at every depth, so equal intents compare equal and different nested intents never do. */
export function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
  return JSON.stringify(value);
}

/** Validates a write, or throws in plain words. */
export function validateChange(change) {
  if (!change || typeof change !== "object" || Array.isArray(change)) throw new Error("Give what to change.");
  for (const key of Object.keys(change)) {
    if (!["requestId", "expectedRevision", "setup", "botId", "learn", "showUpdates", "agent"].includes(key)) throw new Error("Unknown learning setting: " + key);
  }
  if (typeof change.requestId !== "string" || !REQUEST_ID.test(change.requestId)) throw new Error("Give a request id (1 to 200 characters, no spaces).");
  if (!intOk(change.expectedRevision)) throw new Error("Give expectedRevision: the revision this change was made against.");
  if (change.setup !== undefined && !SETUP_ANSWERS.includes(change.setup)) throw new Error("Answer yes, no or skip.");
  if (change.botId !== undefined && (change.setup === undefined || typeof change.botId !== "string" || !BOT_ID.test(change.botId))) throw new Error("botId names the first agent of a setup answer.");
  for (const key of ["learn", "showUpdates"]) if (change[key] !== undefined && typeof change[key] !== "boolean") throw new Error("Choose on or off.");
  if (change.agent !== undefined) {
    const a = change.agent;
    if (!a || typeof a !== "object" || typeof a.botId !== "string" || !BOT_ID.test(a.botId) || typeof a.on !== "boolean" || Object.keys(a).some((k) => k !== "botId" && k !== "on")) {
      throw new Error("agent is { botId, on }.");
    }
  }
  const named = ["setup", "learn", "showUpdates", "agent"].filter((k) => change[k] !== undefined);
  if (!named.length) throw new Error("Give what to change: setup, learn, showUpdates or agent.");
  if (change.setup !== undefined && named.length > 1) throw new Error("A setup answer is sent on its own.");
  return change;
}

/** When a field last changed: its recorded revision, else the record's floor (unknown history), else 0. */
export const lastChange = (record, field) => record.fields?.[field] ?? record.floor ?? 0;

/** A record's per-field revisions, read strictly: null when present and not { name: whole number }. */
export function normalizeFields(raw) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  for (const [name, rev] of Object.entries(raw)) if (!(name === "consent" || name === "showUpdates" || (name.startsWith("agent:") && BOT_ID.test(name.slice(6)))) || !intOk(rev)) return null;
  return { ...raw };
}

/**
 * Decides one write against a record ({ revision, consent, showUpdates, optedOut, fields, requests }) and the
 * computer's agents. Validates everything before deciding; throws for a bad write, an unknown or member's agent,
 * or a request id reused for a different change. Answers one of:
 *   { kind: "retry", revision }        the same request was applied (its id is still kept)
 *   { kind: "answered" }               setup was already answered on some device
 *   { kind: "conflict", fields }       a field it touches changed after expectedRevision
 *   { kind: "noop" }                   nothing would change
 *   { kind: "apply", next, changes }   `next` is the new record (requests and fields included); `changes` lists
 *                                      { kind: "setup"|"learn"|"showUpdates"|"agent", from?, to, botId? }
 */
export function decide(record, change, bots) {
  validateChange(change);
  const { requestId, expectedRevision, ...rest } = change;
  if (rest.setup === "skipped") rest.setup = "skip";
  const key = canonical(rest);
  const seen = record.requests.find((r) => r.id === requestId);
  if (seen) {
    if (seen.hash !== key) throw new Error("That request id was already used for a different change.");
    return { kind: "retry", revision: seen.revision };
  }
  for (const id of [rest.agent?.botId, rest.botId]) {
    if (id === undefined) continue;
    const bot = bots.find((b) => b.id === id);
    if (!bot) throw new Error("Unknown bot");
    if (!ownerBot(bot)) throw new Error("Learning applies only to the owner's agents.");
  }
  if (rest.setup !== undefined && record.consent.state !== "unset") return { kind: "answered" };

  const touched = [];
  if (rest.setup !== undefined || rest.learn !== undefined) touched.push("consent");
  if (rest.setup === "yes" && rest.botId) touched.push("agent:" + rest.botId);
  if (rest.showUpdates !== undefined) touched.push("showUpdates");
  if (rest.agent) touched.push("agent:" + rest.agent.botId);
  const moved = touched.filter((f) => lastChange(record, f) > expectedRevision);
  if (expectedRevision > record.revision || moved.length) return { kind: "conflict", fields: moved };

  const next = { ...record, consent: { ...record.consent }, optedOut: [...record.optedOut], fields: { ...record.fields }, requests: [...record.requests] };
  const changes = [];
  const revision = record.revision + 1;
  if (rest.setup !== undefined) {
    const state = rest.setup === "skip" ? "skipped" : rest.setup;
    next.consent = { state, source: "setup" };
    changes.push({ kind: "setup", from: record.consent.state, to: state, ...(rest.botId && { botId: rest.botId }), field: "consent" });
    // Yes applies to the first agent too: an earlier opt-out of that agent is cleared.
    if (state === "yes" && rest.botId && next.optedOut.includes(rest.botId)) {
      next.optedOut = next.optedOut.filter((id) => id !== rest.botId);
      changes.push({ kind: "agent", botId: rest.botId, to: true, field: "agent:" + rest.botId, silent: true });
    }
  }
  if (rest.learn !== undefined) {
    const state = rest.learn ? "yes" : "no";
    if (record.consent.state !== state) {
      next.consent = { state, source: "settings" };
      changes.push({ kind: "learn", from: record.consent.state, to: state, field: "consent" });
    }
  }
  if (rest.showUpdates !== undefined && rest.showUpdates !== record.showUpdates) {
    next.showUpdates = rest.showUpdates;
    changes.push({ kind: "showUpdates", to: rest.showUpdates, field: "showUpdates" });
  }
  if (rest.agent) {
    const { botId, on } = rest.agent;
    if (record.optedOut.includes(botId) === on) {
      next.optedOut = on ? next.optedOut.filter((id) => id !== botId) : [...next.optedOut, botId].sort();
      changes.push({ kind: "agent", botId, to: on, field: "agent:" + botId });
    }
  }
  if (!changes.length) return { kind: "noop" };
  next.revision = revision;
  for (const c of changes) next.fields[c.field] = revision;
  next.requests.push({ id: requestId, hash: key, revision });
  next.requests = next.requests.slice(-REQUESTS_MAX);
  return { kind: "apply", next, changes: changes.map(({ field, ...c }) => c) };
}
