// WAV reading and writing for local speech to text, which takes 16 kHz mono 16-bit PCM only.
// Platform-neutral (Uint8Array, no Node imports): the host normalizes any WAV it is given, and the
// phone and the desktop window build their WAV from raw samples with the same writer.
// Mirrored byte-identically between desktop/desktop/link/ and mobile/link-host/.

export const STT_RATE = 16000;

const ascii = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/** Reads a PCM (format 1, 8/16/24/32-bit) or float (format 3, 32-bit) WAV into mono float samples. */
export function decodeWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12 || ascii(bytes, 0) !== "RIFF" || ascii(bytes, 8) !== "WAVE") throw new Error("Not a WAV file.");
  let fmt = null;
  let data = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = ascii(bytes, at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && size >= 16) {
      let format = view.getUint16(body, true);
      if (format === 0xfffe && size >= 40) format = view.getUint16(body + 24, true);
      fmt = { format, channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === "data") {
      data = [body, Math.min(size, bytes.length - body)];
    }
    at = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error("The WAV file has no audio.");
  const { format, channels, rate, bits } = fmt;
  const width = bits / 8;
  const known = (format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32);
  if (!known || channels < 1 || channels > 8 || rate < 4000 || rate > 384000) throw new Error("That WAV format isn't supported.");
  const frames = Math.floor(data[1] / (width * channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      const at = data[0] + (frame * channels + channel) * width;
      if (format === 3) sum += view.getFloat32(at, true);
      else if (bits === 8) sum += (bytes[at] - 128) / 128;
      else if (bits === 16) sum += view.getInt16(at, true) / 32768;
      else if (bits === 24) sum += ((bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) << 8 >> 8) / 8388608;
      else sum += view.getInt32(at, true) / 2147483648;
    }
    samples[frame] = sum / channels;
  }
  return { samples, rate };
}

/** Linear resampling: enough for speech going to a recognizer. */
export function resample(samples, from, to = STT_RATE) {
  if (from === to) return samples;
  const length = Math.max(0, Math.floor((samples.length * to) / from));
  const out = new Float32Array(length);
  const step = from / to;
  for (let i = 0; i < length; i++) {
    const pos = i * step;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, samples.length - 1);
    const t = pos - left;
    out[i] = samples[left] * (1 - t) + samples[right] * t;
  }
  return out;
}

/** Mono float samples to a 16-bit PCM WAV file. */
export function encodeWav(samples, rate = STT_RATE) {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const write = (at, text) => { for (let i = 0; i < 4; i++) out[at + i] = text.charCodeAt(i); };
  write(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, Number.isFinite(samples[i]) ? samples[i] : 0));
    view.setInt16(44 + i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
  }
  return out;
}

/** Interleaved 16-bit little-endian PCM (as a phone's audio stream gives it) to mono float samples. */
export function pcm16ToMono(input, channels = 1) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = Math.floor(bytes.length / (2 * channels));
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) sum += view.getInt16((frame * channels + channel) * 2, true) / 32768;
    out[frame] = sum / channels;
  }
  return out;
}

/** Any supported WAV to 16 kHz mono 16-bit PCM WAV. One that already is comes back unchanged. */
export function normalizeWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const { samples, rate } = decodeWav(bytes);
  return encodeWav(resample(samples, rate, STT_RATE), STT_RATE);
}

/** Whether a WAV is already 16 kHz mono 16-bit PCM. */
export function isSttWav(input) {
  try {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return ascii(bytes, 0) === "RIFF" && ascii(bytes, 12) === "fmt " && view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === STT_RATE && view.getUint16(34, true) === 16;
  } catch {
    return false;
  }
}
