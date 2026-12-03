// Makes the voice working sounds (desktop/src/shared/sounds/working-chime.wav and working-tick.wav).
// They are synthesized here, so they are Botkins' own: no recording or third-party audio is in them.
// Both are mastered well under a spoken reply (peaks near -14 dBFS, short), so even "Normal" sits
// under the voice. Run: node scripts/make-working-sounds.mjs (from desktop/).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RATE = 24000;
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "shared", "sounds");

/** A sum of sine partials, each { hz, gain, decay (s) }, with a short attack so it never clicks. */
function render(seconds, partials, peak) {
  const n = Math.round(seconds * RATE);
  const samples = new Float64Array(n);
  const attack = 0.006 * RATE;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    let v = 0;
    for (const { hz, gain, decay } of partials) v += gain * Math.sin(2 * Math.PI * hz * t) * Math.exp(-t / decay);
    const rampIn = Math.min(1, i / attack);
    const rampOut = Math.min(1, (n - i) / (0.02 * RATE));
    samples[i] = v * rampIn * rampOut;
  }
  const max = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  return samples.map((v) => (v / max) * peak);
}

function wav(samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const PEAK = 0.2; // about -14 dBFS
// A soft two-note bell: a fifth, the upper note a little later and quieter.
const chime = render(0.7, [
  { hz: 659.25, gain: 1, decay: 0.22 },
  { hz: 1318.5, gain: 0.18, decay: 0.08 },
], PEAK);
const upper = render(0.55, [
  { hz: 987.77, gain: 0.8, decay: 0.2 },
  { hz: 1975.5, gain: 0.12, decay: 0.06 },
], PEAK * 0.8);
const offset = Math.round(0.11 * RATE);
for (let i = 0; i < upper.length && i + offset < chime.length; i++) chime[i + offset] += upper[i];
const chimeMax = chime.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const chimeOut = chime.map((v) => (v / chimeMax) * PEAK);
// A short, round tick: one low-mid note that dies away fast.
const tick = render(0.12, [
  { hz: 880, gain: 1, decay: 0.03 },
  { hz: 1760, gain: 0.1, decay: 0.012 },
], PEAK * 0.7);

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "working-chime.wav"), wav(chimeOut));
writeFileSync(join(out, "working-tick.wav"), wav(tick));
console.log("wrote", join(out, "working-chime.wav"), "and working-tick.wav");
