// The writing row is replaced by the saved message. Keep its small data images
// briefly so the transition doesn't blank them or send them over the relay twice.
// The computer owns longer-term caching and permission checks.
export function previewCache<T>(fetch: (url: string) => Promise<T | null>) {
  type Entry = { expires: number; promise: Promise<T | null>; result?: T | null };
  const entries = new Map<string, Entry>();
  const key = (host: string, url: string) => host + "\n" + url;
  const recent = (id: string) => {
    const entry = entries.get(id);
    if (entry && entry.expires > Date.now()) return entry;
    entries.delete(id);
  };
  return {
    clear: () => entries.clear(),
    peek: (host: string, url: string) => recent(key(host, url))?.result,
    load(host: string, url: string) {
      const id = key(host, url);
      const hit = recent(id);
      if (hit) return hit.promise;
      const promise = fetch(url).catch(() => null);
      const entry: Entry = { expires: Date.now() + 30_000, promise };
      entries.set(id, entry);
      void promise.then(result => { entry.result = result; });
      if (entries.size > 16) entries.delete(entries.keys().next().value!);
      return promise;
    },
  };
}
