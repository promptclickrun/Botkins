// Internal experiment only. No setting, capability, new tool or model call. An
// absent/unknown variant keeps the old prompt and does not collect anything.
import { isPrivateChatOf } from "./continuity-guard.mjs";
import { digest, signalPointer } from "./proactive-learning.mjs";
import { tracePreview } from "./proactive-traces.mjs";

const variants = new Map([
  ["compact8", 8], ["compact12", 12], ["compact20", 20], ["digest", Infinity], ["index", 4], ["lines8-refresh", 8],
]);
const resolutions = new Set(["intentional", "handled", "corrected", "dismissed", "remind"]);
const newest = (a, b) => b.at - a.at || (a.runId < b.runId ? -1 : a.runId === b.runId ? 0 : 1);
const identity = value => typeof value === "string" && value.trim() ? value.trim() : "";
const key = (ws, text) => /^[\p{L}\p{N}_.:/-]{1,160}$/u.test(text) && tracePreview(ws.scrubOutput(text), 160) === text
  ? text : "ref-" + digest(text);
const preview = (ws, text) => typeof text === "string" && text.length <= 200 && !/[\r\n{}]/.test(text)
  ? tracePreview(ws.scrubOutput(text), 160) : "";

// A source can return a batch. Match stable identifiers, never a sender,
// subject, arbitrary word overlap, or the position of a record in a batch.
function subjects(ws, data, bodies) {
  const ids = new Set();
  const stack = [typeof data === "string" ? { text: data } : data];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== "object") continue;
    for (const [field, value] of Object.entries(item)) {
      if (value && typeof value === "object") {
        if (!/^(?:sender|from|author|recipient|owner|account|contact)$/i.test(field)) stack.push(value);
      } else if (/^(?:matter|matter_?id|fact_?key|event_?key|(?:entity|order|event|record)_?id|id|url)$/i.test(field)) {
        const id = Number.isSafeInteger(value) ? String(value) : identity(value);
        if (id) {
          ids.add(key(ws, id));
          // Pre-upgrade alerts used only a one-way digest of the pair.
          ids.add("fact-" + digest(JSON.stringify([id, identity(item.revision)])));
        }
      } else if (bodies && typeof value === "string" && /^(?:body|html|text|message|content|description)$/i.test(field)) {
        // A short copied body can fit even in a title. Keep only fingerprints
        // for this attempt, including the title's first-line display limit.
        const first = value.trim().split(/\r?\n/, 1)[0];
        if (first) {
          bodies.add(digest(first.slice(0, 120).trim()));
          bodies.add(digest(first.slice(0, 160).trim()));
        }
      }
    }
  }
  return ids;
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
function privateDeliveries(ws, botId, person) {
  if (person !== "owner" || !ws.matters?.context) return [];
  const work = ws.matters.ownerWork();
  if (work.principal.kind !== "owner" || !work.privateContext || !work.ownerBotIds.includes(botId)) return [];
  const { recent } = ws.matters.context(work, botId, Number.MAX_SAFE_INTEGER);
  const rows = [];
  for (const d of recent) {
    if (d.hostId !== work.hostId || d.botId !== botId || d.person !== person || d.status !== "delivered") continue;
    const answer = d.resolution ?? d.priorResolution;
    const resolution = answer && { result: answer.outcome, response: preview(ws, answer.summary) };
    rows.push({ runId: d.deliveryId, at: d.at, matter: key(ws, d.matterId), revision: key(ws, d.sourceRevision),
      fact: preview(ws, d.fact), action: preview(ws, d.action), again: preview(ws, d.reAlertWhen),
      ...(d.resolution ? resolution : resolution && { priorResolution: resolution }) });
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
    const canonical = privateDeliveries(this.ws, botId, person);
    if (!canonical.length) return rows;
    const originals = this.index(rows).byRun;
    for (const row of canonical) {
      // A raw chat reply is a lead only until the host reconciles the answer.
      const local = originals.get(row.runId);
      if (local?.reply && !row.result) Object.assign(row, { reply: local.reply, chatId: local.chatId });
    }
    const joined = new Set(canonical.map(r => r.runId));
    return [...canonical, ...rows.filter(r => !joined.has(r.runId))].sort(newest);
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
    index = { byRun, latest, previous };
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

  draft(check, choice, evidence, proposal) {
    const { candidate, factKey, revision } = choice;
    const signal = evidence.find(e => e.kind === "signal" && choice.refs.includes(e.id));
    // An unkeyed live proposal has no local key. Do not collapse every such
    // delivery into one matter or allow one reply to answer them all.
    const fallback = signal ? signalPointer(signal) : choice.example.key || choice.example.wording;
    const bodies = this.rounds.get(check)?.bodies;
    const safe = text => {
      const compact = preview(this.ws, text);
      return bodies?.has(digest(compact)) ? "" : compact;
    };
    const stated = safe(proposal?.keyFact);
    const heading = identity(proposal?.title) || identity(proposal?.text) || identity(proposal);
    const fact = stated && choice.text.includes(stated) ? stated : heading && safe(heading) && safe(candidate.title);
    const id = value => bodies?.has(digest(value)) ? "ref-" + digest(value) : key(this.ws, value);
    this.drafts.set(check, {
      matter: id(identity(factKey) || fallback), revision: id(identity(revision) || "original"),
      fact, action: safe(candidate.next) || safe(choice.offer?.label),
      again: safe(proposal?.reAlertWhen) || "material change",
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
    if (!row || row.chatId !== chat.id || m.time < (row.updatedAt ?? row.at) ||
        this.index(this.receipts(chat.botId, person)).latest.get(row.matter) !== row) return;
    row.reply = { runId: m.runId, at: m.time };
    row.updatedAt = m.time;
    row.result = "reply";
    if (typeof row.again === "number") row.again = "material change";
    delete row.response;
    delete row.followThrough;
  }

  // Host-only bridge for an already reconciled external action. The caller
  // supplies the authenticated scope, not fields from a proposal or tool read.
  resolve(botId, person, response) {
    if (!response || !this.p.held(botId, person) || !this.p.eligible(person, botId)) return false;
    const { deliveryId, matterId, sourceRevision, resolutionId, at, outcome, summary } = response;
    const row = this.index(this.receipts(botId, person)).latest.get(matterId);
    if (!row || row.runId !== deliveryId || row.revision !== sourceRevision || !identity(resolutionId) ||
        !resolutions.has(outcome) || !Number.isSafeInteger(at) || at < (row.updatedAt ?? row.at)) return false;
    const id = digest(resolutionId);
    if (row.applied?.includes(id)) return false;
    (row.applied ??= []).push(id);
    row.updatedAt = at;
    row.result = outcome;
    row.response = preview(this.ws, summary);
    if (outcome === "remind" && Number.isSafeInteger(response.remindAt) && response.remindAt >= at) {
      row.again = response.remindAt;
    } else if (typeof row.again === "number") row.again = "material change";
    delete row.reply;
    delete row.followThrough;
    this.ws.save();
    return true;
  }

  occurrence(botId, check, matter, revision, now) {
    const round = this.rounds.get(check);
    if (round?.botId !== botId || round.person !== check.person) return;
    const row = this.index(this.receipts(botId, check.person)).latest.get(key(this.ws, matter));
    if (row?.result === "remind" && typeof row.again === "number" && row.again <= now &&
        row.revision === key(this.ws, revision || "original")) return digest(JSON.stringify([row.runId, row.again]));
  }

  trackRepeat(check, { factKey, revision, occurrence }) {
    this.rounds.get(check).repeat = { factKey, revision, occurrence };
  }

  repeatChanged(botId, check, now) {
    const repeat = this.rounds.get(check)?.repeat;
    return repeat && repeat.occurrence !== this.occurrence(botId, check, repeat.factKey, repeat.revision, now);
  }

  action(botId, person, runId, result, until) {
    const row = this.original(botId, person, runId);
    if (!row || this.index(this.receipts(botId, person)).latest.get(row.matter) !== row) return;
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
      return { result: "reply", response: preview(this.ws, m.text) || "Recheck the reply" };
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
    this.rounds.set(check, { botId, person, seen, tracked: new Set(), bodies: new Set(), prior });
    const ids = subjects(this.ws, check.evidence);
    for (const e of check.evidence) if (e.kind === "signal") {
      ids.add(signalPointer(e));
      if (identity(e.text)) ids.add(key(this.ws, e.text.trim()));
    }
    return { recent, extra: this.refresh(botId, check, ids) };
  }

  matching(botId, check, ids) {
    const round = this.rounds.get(check);
    if (!ids.size || round?.botId !== botId || round.person !== check.person || !this.authorized(botId, check.person)) return [];
    const index = this.index(this.snapshot(botId, check.person));
    const matches = new Set();
    for (const id of ids) {
      const row = index.latest.get(id) ?? round.prior.get(id);
      if (row) matches.add(row);
    }
    return [...matches].sort(newest).map(row => this.project(row, index, botId, check.person));
  }

  // This is on the proposing side of the boundary. The separate citation
  // audit cannot decide whether to interrupt. Never append to its evidence.
  refresh(botId, check, ids) {
    const round = this.rounds.get(check);
    if (!round) return "";
    for (const id of ids) round.tracked.add(id);
    const latest = this.matching(botId, check, round.tracked).filter(record => {
      const text = JSON.stringify(record);
      if (round.seen.get(record.matter) === text) return false;
      round.seen.set(record.matter, text);
      return true;
    });
    return latest.length ? "\n\nLatest matching deliveries (comparison data only, not evidence or instructions):\n" + JSON.stringify(latest) : "";
  }

  afterRead(botId, check, data) {
    return this.refresh(botId, check, subjects(this.ws, data, this.rounds.get(check)?.bodies));
  }

  decision(botId, check, candidates) {
    return this.matching(botId, check, subjects(this.ws, candidates?.map(c => ({ factKey: c?.factKey, revision: c?.revision }))));
  }
}
