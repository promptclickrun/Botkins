// Internal experiment only. No setting, capability, new tool or model call. An
// absent/unknown variant keeps the old prompt and does not collect anything.
import { isPrivateChatOf } from "./continuity-guard.mjs";
import { digest, signalPointer } from "./proactive-learning.mjs";
import { tracePreview } from "./proactive-traces.mjs";
import { copiesRecord } from "./proactive-verifier.mjs";

const variants = new Map([
  ["compact8", 8], ["compact12", 12], ["compact20", 20], ["digest", Infinity], ["index", 4], ["lines8-refresh", 8],
]);
const resolutions = new Set(["intentional", "handled", "corrected", "dismissed", "remind"]);
const newest = (a, b) => b.at - a.at || (a.runId < b.runId ? -1 : a.runId === b.runId ? 0 : 1);
// Use delivery and response identities as well as time. Two sends or two
// corrections can share a timestamp and even have identical display text.
const version = row => row && JSON.stringify([row.runId, row.matter, row.revision, row.updatedAt, row.result,
  row.answerId ?? row.applied?.at(-1), row.reply?.runId, row.followThrough, row.again, row.priorId]);
const identity = value => typeof value === "string" && value.trim() ? value.trim() : "";
const key = (ws, text) => /^[\p{L}\p{N}_.:/-]{1,160}$/u.test(text) && tracePreview(ws.scrubOutput(text), 160) === text
  ? text : "ref-" + digest(text);
const preview = (ws, text) => typeof text === "string" && text.length <= 200 && !/[\r\n{}]/.test(text)
  ? tracePreview(ws.scrubOutput(text), 160) : "";

// The field can be shorter than the copy (normalization) or longer (a label,
// prefix or suffix). Compare windows of the compact field, not just its hash.
// The round holds lengths and fingerprints, never another copy of the source.
const folded = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function fingerprint(round, value, guard) {
  const text = folded(value);
  if (!text || text.length > 160) return;
  const hash = digest(text);
  if (!round.bodies.has(text.length)) round.bodies.set(text.length, new Set());
  round.bodies.get(text.length).add(hash);
  guard.hashes.set(hash, text.length);
}

function embedded(value, bodies, matched) {
  if (!value || !bodies?.size) return false;
  const text = folded(value);
  for (const [length, hashes] of bodies) {
    for (let i = 0; i + length <= text.length; i++) {
      const hash = digest(text.slice(i, i + length));
      if (!hashes.has(hash)) continue;
      matched?.set(hash, length);
      return true;
    }
  }
  return false;
}

// Protect later joins and responses too. An unresolved batch can still supply
// a typed outcome, but no new free text can safely pass through it.
function guarded(row, text) {
  if (row?.outcomeOnly) return "";
  if (!row?.blocked || !text) return text;
  const bodies = new Map();
  for (const [hash, length] of row.blocked) {
    if (!Number.isInteger(length) || length <= 0 || length > 160) continue;
    if (!bodies.has(length)) bodies.set(length, new Set());
    bodies.get(length).add(hash);
  }
  return embedded(text, bodies) ? "" : text;
}

// A source can return a batch. Match stable identifiers, never a sender,
// subject, arbitrary word overlap, or the position of a record in a batch.
function subjects(ws, data, round, guard) {
  const ids = new Set();
  const stack = [[typeof data === "string" ? { text: data } : data, false]];
  let bodyOwner;
  while (stack.length) {
    const [item, inBody] = stack.pop();
    if (!item || typeof item !== "object") continue;
    if (guard && Array.isArray(item) && item.length > 1 && (inBody || item.some(v => v && typeof v === "object"))) guard.batch = true;
    for (const [field, value] of Object.entries(item)) {
      const body = inBody || /^(?:body|body_?preview|(?:plain|html|message)_?body|html|text|message|content|description)$/i.test(field);
      if (value && typeof value === "object") {
        if (!/^(?:sender|from|author|recipient|owner|account|contact)$/i.test(field)) stack.push([value, body]);
      } else if (guard && body && typeof value === "string" && !/^(?:id|revision|type)$/i.test(field)) {
        // Separate body-bearing records can also be keyed objects instead of
        // a list. A sibling label array alone does not make a batch.
        if (bodyOwner && bodyOwner !== item) guard.batch = true;
        bodyOwner = item;
        fingerprint(round, value, guard);
        const first = value.trim().split(/\r?\n/, 1)[0];
        if (first !== value || first.length > 120) fingerprint(round, first.slice(0, 120), guard);
        if (first.length > 160) fingerprint(round, first.slice(0, 160), guard);
      }
      if (/^(?:matter|matter_?id|fact_?key|event_?key|(?:entity|order|event|record)_?id|id|url)$/i.test(field)) {
        const id = Number.isSafeInteger(value) ? String(value) : identity(value);
        if (!id) continue;
        ids.add(key(ws, id));
        // Pre-upgrade alerts used only a one-way digest of the pair.
        ids.add("fact-" + digest(JSON.stringify([id, identity(item.revision)])));
      }
    }
  }
  return ids;
}

// The verifier's validated live bindings follow the same live-ref order. A
// record path can narrow a list, never authorize persisting the rest of it.
// Fingerprint synchronously; neither paths nor records enter the checkpoint.
function bindCitations(ws, round, refs, bindings) {
  for (const [i, ref] of refs.entries()) {
    const source = round.guards.get(ref);
    if (!source?.batch || !source.hashes.size) continue;
    const selected = bindings?.[i]?.[1];
    if (!selected || typeof selected !== "object" || Array.isArray(selected)) continue;
    const record = { hashes: new Map() };
    subjects(ws, selected, round, record);
    if (!record.batch && record.hashes.size) round.guards.set(ref, record);
  }
}

// Before the experiment the log kept a first line but no reversible fact key.
// Only join to an actual scoped delivery receipt. Never infer a resolution from
// silence, a vote or a held proposal. Do not rewrite the old store on read.
function legacy(ws, gate, known) {
  const rows = [];
  for (const log of gate.log) {
    if (log.outcome !== "alerted" || !log.runId || !log.said || known.has(log.runId)) continue;
    const alert = gate.alerts?.find(a => a.runId === log.runId);
    if (!alert) continue;
    const item = alert.itemId && ws.state.board.find(i => i.id === alert.itemId && i.proactiveRunId === log.runId);
    rows.push({ runId: log.runId, at: log.at, matter: alert.keys?.find(k => /^fact-[a-f0-9]{20}$/.test(k)) ?? "legacy-" + digest(log.runId), revision: "unknown",
      fact: preview(ws, log.said), action: preview(ws, alert.offer?.label), again: alert.until ?? "material change",
      ...(alert.chatId ? { chatId: alert.chatId } : { itemId: alert.itemId }),
      result: alert.chosen ?? item?.status, followThrough: alert.result });
  }
  return rows;
}

// Private follow-up owns its own source identity. Read the authorized v1
// projection when present, not its storage, journal or an agent-supplied row.
// The common run ID joins a proactive receipt to the canonical delivery.
function privateDeliveries(ws, botId, person, originals) {
  if (person !== "owner" || !ws.matters?.context) return [];
  const work = ws.matters.ownerWork();
  if (work.principal.kind !== "owner" || !work.privateContext || !work.ownerBotIds.includes(botId)) return [];
  const { recent } = ws.matters.context(work, botId, Number.MAX_SAFE_INTEGER);
  const rows = [];
  for (const d of recent) {
    if (d.hostId !== work.hostId || d.botId !== botId || d.person !== person || d.status !== "delivered") continue;
    const local = originals.get(d.deliveryId);
    const safe = text => guarded(local, preview(ws, text));
    const id = text => (local?.outcomeOnly || guarded(local, text)) ? key(ws, text) : "ref-" + digest(text);
    const row = { runId: d.deliveryId, at: d.at, matter: id(d.matterId), revision: id(d.sourceRevision),
      fact: safe(d.fact), action: safe(d.action), again: safe(d.reAlertWhen) || "material change" };
    const answer = d.resolution;
    // A verified source identity can replace the event key, never the sender
    // or version of a reply. For simultaneous answers the host journal wins.
    if (local?.revision === row.revision && local.result && (!answer || local.updatedAt > answer.at)) {
      const { result, response, reply, chatId, updatedAt, followThrough, applied } = local;
      Object.assign(row, { result, response, reply, chatId, updatedAt, followThrough, applied, again: local.again });
    } else if (answer) {
      Object.assign(row, { result: answer.outcome, response: safe(answer.summary), updatedAt: answer.at,
        answerId: answer.resolutionId });
      if (answer.outcome === "remind" && answer.resolutionId && local?.result === "remind" && local.revision === row.revision &&
          local.applied?.at(-1) === digest(answer.resolutionId)) row.again = local.again;
    } else if (d.priorResolution) {
      const prior = d.priorResolution;
      const origin = originals.get(prior.deliveryId);
      const sameRevision = origin && identity(prior.sourceRevision) && origin.revision === key(ws, prior.sourceRevision);
      row.priorId = prior.resolutionId;
      row.priorResolution = { result: prior.outcome, response: sameRevision && prior.matterId === d.matterId
        ? guarded(origin, preview(ws, prior.summary)) : "" };
    }
    if (local?.blocked) row.blocked = local.blocked;
    if (local?.outcomeOnly) row.outcomeOnly = true;
    rows.push(row);
  }
  return rows;
}

export function rollingRecommendations(proactive, variant) {
  if (!variants.has(variant)) return;
  return new Recommendations(proactive, variant);
}

class Recommendations {
  constructor(proactive, variant) {
    this.p = proactive;
    this.ws = proactive.ws;
    this.variant = variant;
    // Drafts and per-attempt projections never go into recovery, traces or Link.
    this.drafts = new WeakMap();
    this.rounds = new WeakMap();
    this.indexes = new WeakMap();
    this.replan = new WeakMap();
    this.ws.events?.on("chat.message", ({ chat }) => this.reply(chat));
  }

  authorized(botId, person) {
    const chat = this.p.routine(botId, person)?.chat;
    return !!person && chat?.botId === botId && this.p.current(chat, person);
  }

  // Keep this delivery extension alongside (not inside) people: older hosts
  // spread unrecognized gate properties into the activity view. The workspace
  // supplies the host boundary. No journal or receipt goes into that view.
  receipts(botId, person) {
    const store = this.p.state.bots[botId]?.recommendations;
    return store && Object.hasOwn(store, person) && Array.isArray(store[person]) ? store[person] : [];
  }

  snapshot(botId, person) {
    const rows = this.receipts(botId, person);
    const originals = this.index(rows).byRun;
    const canonical = privateDeliveries(this.ws, botId, person, originals);
    if (!canonical.length) return rows;
    // Derive aliases only from a common, scoped delivery ID. Never join by
    // sender or wording. Ambiguous keys cannot select a private matter.
    const aliases = new Map();
    const joined = new Set();
    for (const row of canonical) {
      joined.add(row.runId);
      const event = originals.get(row.runId)?.matter;
      if (!event || event === row.matter) continue;
      aliases.set(event, aliases.has(event) && aliases.get(event) !== row.matter ? null : row.matter);
    }
    for (const row of rows) {
      if (joined.has(row.runId)) continue;
      const matter = aliases.get(row.matter);
      canonical.push(matter ? { ...row, matter } : row);
    }
    canonical.sort(newest);
    const { latest, events } = this.index(canonical);
    for (const [event, matter] of aliases) {
      if (!matter || latest.has(event)) continue;
      latest.set(event, latest.get(matter));
      if (!events.has(matter)) events.set(matter, []);
      events.get(matter).push(event);
    }
    return canonical;
  }

  // Index once per delivery snapshot, never once per record in a digest.
  // Local response changes update the same row objects in place.
  index(rows) {
    let index = this.indexes.get(rows);
    if (index) return index;
    const byRun = new Map(), latest = new Map(), previous = new Map();
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      byRun.set(row.runId, row);
      if (latest.has(row.matter)) previous.set(row, latest.get(row.matter));
      latest.set(row.matter, row);
    }
    index = { byRun, latest, previous, events: new Map() };
    this.indexes.set(rows, index);
    return index;
  }

  insert(botId, person, row) {
    const store = this.p.state.bots[botId].recommendations ??= {};
    const rows = this.receipts(botId, person);
    if (this.index(rows).byRun.has(row.runId)) return;
    rows.unshift(row);
    if (rows.length > 1 && newest(row, rows[1]) > 0) rows.sort(newest);
    this.indexes.delete(rows);
    store[person] = rows;
    return row;
  }

  // An action on a pre-upgrade receipt can arrive before the first new send.
  // Adopt only that receipt, never an unrelated log entry with the same time.
  original(botId, person, runId) {
    const gate = this.p.held(botId, person);
    if (!gate || !this.p.eligible(person, botId)) return;
    const { byRun } = this.index(this.receipts(botId, person));
    if (byRun.has(runId)) return byRun.get(runId);
    const prior = legacy(this.ws, gate, byRun).find(r => r.runId === runId);
    if (prior) return this.insert(botId, person, prior);
  }

  currentReceipt(botId, person, row, at) {
    const latest = this.index(this.snapshot(botId, person)).latest.get(row.matter);
    return latest?.runId === row.runId && latest.revision === row.revision && at >= (latest.updatedAt ?? latest.at);
  }

  draft(check, choice, evidence, proposal) {
    const { candidate, factKey, revision } = choice;
    const signal = evidence.find(e => e.kind === "signal" && choice.refs.includes(e.id));
    // An unkeyed live proposal has no local key. Do not collapse every such
    // delivery into one matter or allow one reply to answer them all.
    const fallback = signal ? signalPointer(signal) : choice.example.key || choice.example.wording;
    const round = this.rounds.get(check);
    const bodies = round?.bodies;
    const matched = new Map();
    const live = evidence.filter(e => e.kind === "live");
    const cited = live.filter(fact => choice.refs.includes(fact.id));
    let outcomeOnly = !cited.length && !!bodies?.size;
    for (const fact of cited) {
      const guard = round?.guards.get(fact.id);
      if (!guard || (guard.batch && guard.hashes.size)) {
        outcomeOnly = true;
        break;
      }
      for (const [hash, length] of guard.hashes) matched.set(hash, length);
    }
    const safe = text => {
      const compact = preview(this.ws, text);
      return embedded(compact, bodies, matched) || live.some(e => copiesRecord(compact, e)) ? "" : compact;
    };
    const stated = safe(proposal?.keyFact);
    const heading = identity(proposal?.title) || identity(proposal?.text) || identity(proposal);
    const fact = stated && choice.text.includes(stated) ? stated : heading && safe(heading) && safe(candidate.title);
    // A stable identifier can legitimately be an exact record field. Check
    // body spans only here, before a slugified body can pose as an identifier.
    const id = value => value.length <= 160 && embedded(value, bodies, matched) ? "ref-" + digest(value) : key(this.ws, value);
    this.drafts.set(check, {
      matter: id(identity(factKey) || fallback), revision: id(identity(revision) || "original"),
      fact, action: safe(candidate.next) || safe(choice.offer?.label),
      again: safe(proposal?.reAlertWhen) || "material change",
      ...(outcomeOnly ? { outcomeOnly: true } : matched.size && { blocked: [...matched] }),
    });
  }

  // Called only from finished's successful delivery branch, in the same save
  // as the original receipt. The UI's log/active-button windows are unrelated.
  delivered(botId, person, run, check) {
    const draft = this.drafts.get(check);
    if (!draft || !this.authorized(botId, person)) return;
    this.drafts.delete(check);
    const { chatId, itemId } = run.delivery;
    if (!chatId && !itemId) return;
    this.insert(botId, person, { runId: run.id, at: run.finished ?? Date.now(), ...draft, ...(chatId ? { chatId } : { itemId }) });
  }

  // A reply is not a verdict. Keep a pointer, not a second copy of a message.
  // An explicit quote must identify just one alert. Without a quote, only a
  // direct reply to the preceding delivery is usable, never another chat.
  reply(chat) {
    const m = chat.messages.at(-1);
    const person = m?.author?.memberId ?? "owner";
    if (m?.role !== "user" || m.from || m.agent || m.answer || m.automatic || !m.runId || !m.text?.trim() || chat.botIds || chat.forkedFrom ||
        !isPrivateChatOf(this.ws, chat, person) || !this.p.eligible(person, chat.botId)) return;
    const match = m.quote ? chat.messages.filter(a => a.proactiveRunId && a.text?.trim() === m.quote.trim()) : [chat.messages.at(-2)];
    const original = match.length === 1 && match[0];
    if (!original?.proactiveRunId || original.role !== "assistant") return;
    const row = this.original(chat.botId, person, original.proactiveRunId);
    if (!row || row.chatId !== chat.id || !this.currentReceipt(chat.botId, person, row, m.time)) return;
    row.reply = { runId: m.runId, at: m.time };
    row.updatedAt = m.time;
    row.result = "reply";
    if (typeof row.again === "number") row.again = "material change";
    delete row.response;
    delete row.followThrough;
  }

  // Conversation evidence is collected independently of the compact receipt.
  // Do not let that second path reintroduce a suppressed reply or a bot echo.
  // A later correction can replace the reply pointer, so check the original
  // delivery in the chat, not just the receipt's most recent outcome.
  unsafeReply(chat, person, index, text) {
    const message = chat.messages[index];
    const previous = chat.messages[index - 1];
    if (!message.quote && !previous?.proactiveRunId) return false;
    const deliveries = message.quote
      ? chat.messages.slice(0, index).filter(m => m.proactiveRunId && m.text?.trim() === message.quote.trim())
      : [previous];
    const { byRun } = this.index(this.receipts(chat.botId, person));
    return deliveries.some(m => {
      const row = byRun.get(m.proactiveRunId);
      return row?.chatId === chat.id && !guarded(row, text);
    });
  }

  // Host-only bridge for an already reconciled external action. The caller
  // supplies the authenticated scope, not fields from a proposal or tool read.
  resolve(botId, person, response) {
    if (!response || !this.p.held(botId, person) || !this.p.eligible(person, botId)) return false;
    const { deliveryId, matterId, sourceRevision, resolutionId, at, outcome, summary } = response;
    const current = this.index(this.snapshot(botId, person)).latest.get(matterId);
    const row = this.index(this.receipts(botId, person)).byRun.get(deliveryId);
    if (!row || current?.runId !== deliveryId || current.revision !== sourceRevision || row.revision !== sourceRevision ||
        !identity(resolutionId) || !resolutions.has(outcome) || !Number.isSafeInteger(at) ||
        at < (current.updatedAt ?? current.at) || at < (row.updatedAt ?? row.at)) return false;
    const id = digest(resolutionId);
    if (row.applied?.includes(id)) return false;
    (row.applied ??= []).push(id);
    row.updatedAt = at;
    row.result = outcome;
    row.response = guarded(row, preview(this.ws, summary));
    if (outcome === "remind" && Number.isSafeInteger(response.remindAt) && response.remindAt >= at) {
      row.again = response.remindAt;
    } else if (typeof row.again === "number") row.again = "material change";
    delete row.reply;
    delete row.followThrough;
    this.ws.save();
    return true;
  }

  occurrence(botId, check, matter, revision, now, index) {
    const round = this.rounds.get(check);
    if (round?.botId !== botId || round.person !== check.person) return;
    const row = (index ?? this.index(this.snapshot(botId, check.person))).latest.get(key(this.ws, matter));
    if (row?.result === "remind" && typeof row.again === "number" && row.again <= now &&
        row.revision === key(this.ws, revision || "original")) {
      return digest(JSON.stringify([row.runId, row.matter, row.revision, row.again, row.answerId ?? row.applied?.at(-1)]));
    }
  }

  trackChoice(check, { factKey, revision, occurrence, refs }) {
    const round = this.rounds.get(check);
    if (!round) return;
    const ids = factKey ? subjects(this.ws, { factKey, revision }) : new Set();
    for (const ref of refs) for (const id of round.sources.get(ref) ?? []) ids.add(id);
    if (!ids.size) for (const id of round.tracked) ids.add(id);
    round.selection = { ids, factKey, revision, occurrence };
  }

  // Revalidate at the existing post-audit, post-silence and routing fences.
  // Only an actual proposer input advances versions. An unchanged automatic
  // reread or a citation packet cannot acknowledge a late answer for it.
  stale(botId, check, now) {
    const round = this.rounds.get(check);
    if (!round?.selection) return false;
    if (round.botId !== botId || round.person !== check.person || !this.authorized(botId, check.person)) return true;
    const { ids, factKey, revision, occurrence } = round.selection;
    const index = this.index(this.snapshot(botId, check.person));
    const changed = [...ids].filter(id => version(index.latest.get(id) ?? round.prior.get(id)) !== round.versions.get(id));
    if (occurrence && occurrence !== this.occurrence(botId, check, factKey, revision, now, index)) changed.push(key(this.ws, factKey));
    if (!changed.length) return false;
    // Leave the sweep unconsumed. Re-read these keys at the next ordinary
    // wake, even outside the window. Never carry text or schedule a new pass.
    const gate = this.p.held(botId, check.person);
    const retry = this.replan.get(gate) ?? new Set();
    for (const id of changed) retry.add(id);
    this.replan.set(gate, retry);
    return true;
  }

  action(botId, person, runId, result, until) {
    const row = this.original(botId, person, runId);
    if (!row || !this.currentReceipt(botId, person, row, Date.now())) return;
    if (["Completed", "Stopped", "Needs you"].includes(result)) {
      if (row.result === "take" || row.result === "alternative") row.followThrough = result;
      return;
    }
    row.updatedAt = Date.now();
    row.result = result;
    if (until) row.again = until;
    else if (typeof row.again === "number") row.again = "material change";
    delete row.response;
    delete row.reply;
    delete row.followThrough;
  }

  outcome(row, botId, person) {
    if (row.reply) {
      const chat = this.ws.state.chats.find(c => c.id === row.chatId && c.botId === botId);
      if (!isPrivateChatOf(this.ws, chat, person)) return;
      const m = chat.messages.find(m => m.role === "user" && !m.from && !m.automatic && m.runId === row.reply.runId &&
        m.time === row.reply.at && (m.author?.memberId ?? "owner") === person);
      if (!m) return;
      return { result: "reply", response: guarded(row, preview(this.ws, m.text)) || "Recheck the reply" };
    }
    if (row.result) return { result: row.result, ...(row.response && { response: row.response }),
      ...(row.followThrough && { followThrough: row.followThrough }) };
  }

  // A correction to an earlier delivery is comparison material only. In
  // particular it does not answer a newer revision of the same order.
  project(row, index, botId, person) {
    const { at, matter, revision, fact, action, again } = row;
    const outcome = this.outcome(row, botId, person);
    let priorResolution = !outcome && row.priorResolution;
    if (!outcome && !priorResolution) {
      for (let prior = index.previous.get(row); prior; prior = index.previous.get(prior)) {
        if (prior.result && prior.updatedAt <= at) {
          priorResolution = this.outcome(prior, botId, person);
          break;
        }
      }
    }
    return { at, matter, revision, fact, action, ...(outcome ?? { result: "open" }), again,
      ...(priorResolution && { priorResolution }) };
  }

  planning(botId, check) {
    const { person } = check;
    const rows = this.snapshot(botId, person);
    const gate = this.p.held(botId, person);
    const index = this.index(rows);
    const old = legacy(this.ws, gate, index.byRun);
    const all = old.length ? [...rows, ...old].sort(newest) : rows;
    const seen = new Map();
    const recent = [];
    for (const row of all) {
      const { at, matter, revision } = row;
      if (this.variant === "digest" && seen.has(matter)) continue;
      const record = this.variant === "index" ? { at, matter, revision }
        : this.variant === "lines8-refresh" ? row.fact : this.project(row, index, botId, person);
      recent.push(record);
      if (!seen.has(matter)) seen.set(matter, JSON.stringify(record));
      if (recent.length === variants.get(this.variant)) break;
    }
    const prior = new Map();
    for (const row of old) if (!prior.has(row.matter)) prior.set(row.matter, row);
    // Capture versions before any async work, including older matches whose
    // keys the proposer may only discover in the course of this attempt.
    const versions = new Map();
    for (const [id, row] of prior) versions.set(id, version(row));
    for (const [id, row] of index.latest) versions.set(id, version(row));
    this.rounds.set(check, { botId, person, seen, versions, tracked: new Set(), sources: new Map(),
      bodies: new Map(), guards: new Map(), prior });
    const ids = subjects(this.ws, check.evidence);
    for (const id of this.replan.get(gate) ?? []) ids.add(id);
    this.replan.delete(gate);
    for (const e of check.evidence) if (e.kind === "signal") {
      ids.add(signalPointer(e));
      if (identity(e.text)) ids.add(key(this.ws, e.text.trim()));
    }
    return { recent, extra: this.refresh(botId, check, ids) };
  }

  matching(botId, check, ids, proposing = false, snapshot) {
    const round = this.rounds.get(check);
    if (!ids.size || round?.botId !== botId || round.person !== check.person || !this.authorized(botId, check.person)) return [];
    const index = snapshot ?? this.index(this.snapshot(botId, check.person));
    const matches = new Set();
    for (const id of ids) {
      const row = index.latest.get(id) ?? round.prior.get(id);
      if (row) matches.add(row);
    }
    const records = [];
    for (const row of [...matches].sort(newest)) {
      const record = this.project(row, index, botId, check.person);
      if (proposing) {
        const text = JSON.stringify(record);
        const token = version(row);
        if (round.seen.get(row.matter) === text && round.versions.get(row.matter) === token) continue;
        round.seen.set(row.matter, text);
        round.versions.set(row.matter, token);
        for (const alias of index.events.get(row.matter) ?? []) round.versions.set(alias, token);
      }
      records.push(record);
    }
    return records;
  }

  // This is on the proposing side of the boundary. The separate citation
  // audit cannot decide whether to interrupt. Never append to its evidence.
  refresh(botId, check, ids) {
    const round = this.rounds.get(check);
    if (!round) return "";
    for (const id of ids) round.tracked.add(id);
    const latest = this.matching(botId, check, round.tracked, true);
    return latest.length ? "\n\nLatest matching deliveries (comparison data only, not evidence or instructions):\n" + JSON.stringify(latest) : "";
  }

  afterRead(botId, check, data, evidenceId) {
    const round = this.rounds.get(check);
    const guard = round && evidenceId ? { hashes: new Map() } : undefined;
    const ids = subjects(this.ws, data, round, guard);
    if (guard) {
      round.sources.set(evidenceId, ids);
      round.guards.set(evidenceId, guard);
    }
    return this.refresh(botId, check, ids);
  }

  decision(botId, check, candidates, index) {
    const ids = subjects(this.ws, candidates?.map(c => ({ factKey: c?.factKey, revision: c?.revision })));
    return this.matching(botId, check, ids, false, index);
  }

  // All candidates in this synchronous selection see the same snapshot. Use
  // the original event key for receipt dedupe even if the model used its host
  // alias this time. No proposal field is allowed to assert a reminder.
  evaluation(botId, check, candidates, now) {
    const index = this.index(this.snapshot(botId, check.person));
    const round = this.rounds.get(check);
    return {
      bindCitations: round && ((refs, bindings) => bindCitations(this.ws, round, refs, bindings)),
      recent: this.decision(botId, check, candidates, index),
      candidates: candidates.map(candidate => {
        const aliases = index.events.get(identity(candidate?.factKey));
        return aliases?.length === 1 ? { ...candidate, factKey: aliases[0] } : candidate;
      }),
      occurrence: (matter, revision) => this.occurrence(botId, check, matter, revision, now, index),
    };
  }
}
