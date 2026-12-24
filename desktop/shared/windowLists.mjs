// Shared by the shell and the renderer. One index per order, shared by subsequent
// immutable arrays. A bad base returns null before changing any previous state.
const indices = new WeakMap();

export function positions(rows) {
  let known = indices.get(rows);
  if (!known) {
    known = new Map(rows.map((row, index) => [row.id, index]));
    indices.set(rows, known);
  }
  return known;
}

export function sameOrder(previous, rows) {
  if (indices.has(previous)) indices.set(rows, indices.get(previous));
  return rows;
}

function edit(previous, item) {
  const { edits, ...row } = item;
  if (!previous?.loaded?.open || !row.loaded?.open || row.activeFork !== previous.activeFork) return null;
  const { from, total } = row.loaded;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(total) || from < 0 || total < from || total - from > 1024) return null;
  const messages = Array.from({ length: total - from }, (_, i) => previous.messages[from + i - previous.loaded.from]);
  for (const { at, message } of edits) {
    if (!Number.isSafeInteger(at) || at < from || at >= total || !message) return null;
    messages[at - from] = message;
  }
  if (messages.some(message => !message)) return null;
  return { ...row, messages };
}

export function applyList(previous, list) {
  if (!Array.isArray(previous) && !Array.isArray(list.order)) return null;
  const rows = previous ?? [];
  const index = positions(rows);
  const changes = new Map();
  for (const item of list.items ?? []) {
    const at = index.get(item.id);
    if (at === undefined && !list.order) return null;
    const row = item.edits ? edit(rows[at], item) : item;
    if (!row) return null;
    changes.set(row.id, row);
  }
  if (list.order) {
    const ordered = list.order.map(id => changes.get(id) ?? rows[index.get(id)]);
    if (ordered.some(item => !item)) return null;
    positions(ordered);
    return ordered;
  }
  const next = sameOrder(rows, rows.slice());
  for (const [id, row] of changes) next[index.get(id)] = row;
  return next;
}
