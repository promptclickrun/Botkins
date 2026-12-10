// Hand-run benches (test/threads-perf-bench.mjs) count how often a component renders. Nothing is
// counted unless the bench has set `window.__botkinsBench` to an object, so this costs one property
// read in the app.
type Counts = Record<string, number>;

export function benchCount(name: string) {
  const counts = (globalThis as { __botkinsBench?: Counts }).__botkinsBench;
  if (counts) counts[name] = (counts[name] ?? 0) + 1;
}
