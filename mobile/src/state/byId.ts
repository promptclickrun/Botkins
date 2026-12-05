// Rows by id, built once per list array: every mounted selector asks about the same array, and a
// store commit that does not resend the list keeps its identity. A short list is searched instead,
// which is cheaper than building the index.
const INDEX_FROM = 64;
const indexes = new WeakMap<readonly { id: string }[], Map<string, { id: string }>>();

/** The first row with this id, as `list.find` gives it. */
export function byId<T extends { id: string }>(list: readonly T[] | undefined, id: string | undefined): T | undefined {
  if (!list || id === undefined) return undefined;
  if (list.length < INDEX_FROM) return list.find((row) => row.id === id);
  let index = indexes.get(list) as Map<string, T> | undefined;
  if (!index) {
    index = new Map();
    for (let i = 0; i < list.length; i++) if (!index.has(list[i].id)) index.set(list[i].id, list[i]);
    indexes.set(list, index);
  }
  return index.get(id);
}
