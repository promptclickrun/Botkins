// Shared by the generators: a seeded random source, so the vectors are the same every time, and a way to say what a function answered.
export function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const chance = (p) => next() < p;
  const between = (low, high) => low + Math.floor(next() * (high - low + 1));
  return { next, pick, chance, between };
}

/** What a function answers as JSON, or the sentence it threw. Undefined fields vanish, as they do on the wire. */
export function answer(run) {
  try {
    const value = run();
    return { out: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { err: String(error?.message ?? error) };
  }
}

export const NOW = 1_795_200_000_000;
export const MIN = 60_000;
