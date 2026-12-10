import { isDeepStrictEqual } from "node:util";
import { lightPart } from "./parts.mjs";

// A baseline comes only from the JSON that this device is already allowed to receive,
// including the person's role and the requested light-step projection.
function rowsById(values) {
  if (!Array.isArray(values)) return null;
  const rows = new Map();
  for (const row of values) {
    if (!row || typeof row.id !== "string" || !row.id || rows.has(row.id)) return null;
    rows.set(row.id, row);
  }
  return rows;
}

function runStepBaseline(run) {
  if (run?.status !== "Working" || typeof run.id !== "string") return null;
  const { steps, ...metadata } = run;
  const rows = rowsById(steps);
  return rows && { id: run.id, metadata, rows };
}

/** Keep the existing order on regular appends and edits. Send explicit order only for insertions or moves. */
function rowsDelta(previous, next) {
  const set = [];
  const removed = [];
  const resultingOrder = [];
  for (const id of previous.keys()) {
    if (next.has(id)) resultingOrder.push(id);
    else removed.push(id);
  }
  for (const [id, row] of next) {
    if (!isDeepStrictEqual(previous.get(id), row)) set.push(row);
    if (!previous.has(id)) resultingOrder.push(id);
  }
  const order = [...next.keys()];
  const reordered = order.some((id, index) => resultingOrder[index] !== id);
  return {
    ...(set.length && { set }),
    ...(removed.length && { remove: removed }),
    ...(reordered && { order }),
  };
}

function runStepDelta(previous, next, base) {
  if (!previous || !next || previous.id !== next.id) return null;
  return {
    patch: "steps", base, run: next.id,
    ...(!isDeepStrictEqual(previous.metadata, next.metadata) && { metadata: next.metadata }),
    ...rowsDelta(previous.rows, next.rows),
  };
}

function runSummaryDelta(previous, next, base) {
  return previous && next && { patch: "summaries", base, ...rowsDelta(previous, next) };
}

/** A chat row without `context`: a client with "chat-summary-deltas-v1" gets it in `context:<id>` for the chats it watches. */
const leanRow = (row) => {
  if (!row || typeof row !== "object" || !("context" in row)) return row;
  const { context: _context, ...rest } = row;
  return rest;
};

/**
 * The `chats` part for a client with "chat-summary-deltas-v1": rows without `context`, and after the
 * first whole list only the rows that changed since the version the client acknowledged. `json` is
 * undefined when no row changed (only a context did): the part is then not sent, and the client
 * moves its base to the new version. Caches follow `runRowsFor`.
 */
export function chatRowsFor(part, previous, acknowledged) {
  if (!part.chatDelivery) {
    const rows = JSON.parse(part.json);
    const lean = Array.isArray(rows) ? rows.map(leanRow) : rows;
    const baseline = rowsById(lean);
    part.chatDelivery = { full: JSON.stringify(lean), snapshot: baseline && { version: part.v, baseline }, patches: new WeakMap() };
  }
  const { full, snapshot, patches } = part.chatDelivery;
  if (!snapshot || !previous || previous.version !== acknowledged) return { json: full, snapshot };
  let delivery = patches.get(previous);
  if (!delivery) {
    const delta = rowsDelta(previous.baseline, snapshot.baseline);
    const empty = !delta.set && !delta.remove && !delta.order;
    const patch = !empty && JSON.stringify({ patch: "chats", base: acknowledged, ...delta });
    delivery = { json: empty ? undefined : Buffer.byteLength(patch) < Buffer.byteLength(full) ? patch : full, snapshot };
    patches.set(previous, delivery);
  }
  return delivery;
}

/** All caches belong to one authorized, versioned part. Sessions remember only the snapshot sent
 * to them. Two phones with the same view and base share the decoded projection and the wire patch. */
export function runRowsFor(part, summaries, previous, acknowledged) {
  if (!part.rowDelivery) {
    let value;
    if (summaries) value = JSON.parse(part.json);
    else if (part.light !== undefined) value = JSON.parse(part.light);
    else {
      value = lightPart(JSON.parse(part.json));
      part.light = JSON.stringify(value);
    }
    const baseline = summaries ? rowsById(value) : runStepBaseline(value);
    part.rowDelivery = {
      full: summaries ? part.json : part.light,
      snapshot: baseline && { version: part.v, baseline },
      patches: new WeakMap(),
    };
  }
  const { full, snapshot, patches } = part.rowDelivery;
  if (!snapshot || !previous || previous.version !== acknowledged) return { json: full, snapshot };
  let delivery = patches.get(previous);
  if (!delivery) {
    const delta = summaries ? runSummaryDelta(previous.baseline, snapshot.baseline, acknowledged)
      : runStepDelta(previous.baseline, snapshot.baseline, acknowledged);
    const patch = delta && JSON.stringify(delta);
    const json = patch && Buffer.byteLength(patch) < Buffer.byteLength(full) ? patch : full;
    // Starting, ending, moving or losing access to a run is news in its own right.
    const progress = summaries && !delta.remove && !delta.order && delta.set?.length > 0 &&
      delta.set.every(row => row.status === "Working" && previous.baseline.get(row.id)?.status === "Working");
    delivery = { json, snapshot, progress };
    patches.set(previous, delivery);
  }
  return delivery;
}

export const MAX_CHAT_PAGE_BASES = 12;
export const MAX_CHAT_PAGE_BASE_BYTES = 2 * 1024 * 1024;

function chatPageBaseline(page) {
  if (!page || typeof page !== "object" || typeof page.id !== "string" || !Array.isArray(page.messages) || !Array.isArray(page.runs)) return null;
  if (!Number.isInteger(page.from) || !Number.isInteger(page.total) || page.from < 0 || page.total < 0) return null;
  if (page.from + page.messages.length !== page.total) return null;
  const runs = rowsById(page.runs);
  if (!runs) return null;
  return {
    id: page.id,
    activeFork: page.activeFork,
    layout: page.layout,
    from: page.from,
    total: page.total,
    messages: page.messages,
    runs,
    todos: page.todos,
    pane: page.pane,
  };
}

function chatPageDelta(previous, next, base) {
  if (!previous || !next || previous.id !== next.id) return null;
  if (previous.activeFork !== next.activeFork || previous.layout !== next.layout) return null;
  if (next.from < previous.from || next.total < previous.total) return null;
  const prevEnd = previous.from + previous.messages.length;
  if (next.from > prevEnd) return null;
  const set = [];
  const append = [];
  for (let i = 0; i < next.messages.length; i++) {
    const at = next.from + i;
    const msg = next.messages[i];
    if (at < prevEnd) {
      if (!isDeepStrictEqual(previous.messages[at - previous.from], msg)) set.push({ at, message: msg });
    } else {
      append.push(msg);
    }
  }
  const runs = rowsDelta(previous.runs, next.runs);
  const runsChanged = !!(runs.set || runs.remove || runs.order);
  const todosChanged = !isDeepStrictEqual(previous.todos, next.todos);
  const paneChanged = !isDeepStrictEqual(previous.pane, next.pane);
  if (next.from === previous.from && next.total === previous.total && !set.length && !append.length && !runsChanged && !todosChanged && !paneChanged) {
    return { empty: true };
  }
  return {
    patch: "chat",
    base,
    from: next.from,
    total: next.total,
    ...(set.length && { set }),
    ...(append.length && { append }),
    ...(runsChanged && { runs }),
    ...(todosChanged && { todos: next.todos ?? null }),
    ...(paneChanged && { pane: next.pane ?? null }),
  };
}

/**
 * One chat's page for a client with "chat-page-deltas-v1": diffs messages, finished runs, todos and
 * pane against the version the client acknowledged. Returns `json: undefined` when nothing changed
 * (for example, when a chat was evicted from host parts and re-watched unchanged), so the client
 * moves its baseline to the new version with zero bytes sent.
 */
export function chatPageFor(part, previous, acknowledged, light) {
  const slot = light ? "chatPageDeliveryLight" : "chatPageDeliveryFull";
  if (!part[slot]) {
    let value;
    let full;
    if (light) {
      if (part.light !== undefined) {
        full = part.light;
        value = JSON.parse(full);
      } else {
        value = lightPart(JSON.parse(part.json));
        full = part.light = JSON.stringify(value);
      }
    } else {
      full = part.json;
      value = JSON.parse(full);
    }
    const baseline = chatPageBaseline(value);
    const bytes = Buffer.byteLength(full);
    part[slot] = { full, bytes, snapshot: baseline && { version: part.v, baseline, bytes }, patches: new WeakMap() };
  }
  const { full, bytes, snapshot, patches } = part[slot];
  if (!snapshot || !previous || previous.version !== acknowledged) return { json: full, snapshot };
  let delivery = patches.get(previous);
  if (!delivery) {
    const delta = chatPageDelta(previous.baseline, snapshot.baseline, acknowledged);
    if (delta?.empty) {
      delivery = { json: undefined, snapshot };
    } else {
      const patch = delta && JSON.stringify(delta);
      const json = patch && Buffer.byteLength(patch) < bytes ? patch : full;
      delivery = { json, snapshot };
    }
    patches.set(previous, delivery);
  }
  return delivery;
}

/** Keeps a bounded LRU of chat page baselines per session (by count and total serialized bytes). */
export function rememberChatPageBase(bases, name, snapshot, maxEntries = MAX_CHAT_PAGE_BASES, maxBytes = MAX_CHAT_PAGE_BASE_BYTES) {
  bases.delete(name);
  if (!snapshot || snapshot.bytes > maxBytes) return;
  bases.set(name, snapshot);
  let total = 0;
  for (const entry of bases.values()) total += entry.bytes;
  while (bases.size > maxEntries || total > maxBytes) {
    const oldest = bases.keys().next().value;
    if (oldest === undefined) break;
    total -= bases.get(oldest).bytes;
    bases.delete(oldest);
  }
}
