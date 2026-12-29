// A Rust window starts at a millisecond timestamp. Leave enough room for
// the live host's own pushes while the test supplies a synthetic sequence.
export function benchStart(snapshot, previous = 0) {
  const start = Math.max(snapshot.seq ?? 0, previous, Date.now()) + 1_000_000_000;
  if (!Number.isSafeInteger(start)) throw new Error("No room for benchmark updates above this snapshot.");
  return start;
}
