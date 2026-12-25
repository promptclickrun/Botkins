// The alpha channel of a small PNG, for telling which of a face's layers is under a tap. It reads
// what the phone's image library writes: 8 or 16 bits a channel, not interlaced. No React Native
// imports, so a test can run it.
import { unzlibSync } from "fflate";

export type Mask = { size: number; alpha: Uint8Array };

/** PNG color types that carry whole samples, and how many each pixel has. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export function pngAlpha(bytes: Uint8Array): Mask {
  const u32 = (at: number) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  let width = 0, height = 0, depth = 0, type = 0, interlaced = 0, length = 0;
  const data: Uint8Array[] = [];
  for (let at = 8; at + 8 <= bytes.length; at += 12 + length) {
    length = u32(at);
    const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (name === "IHDR") [width, height, depth, type, interlaced] = [u32(at + 8), u32(at + 12), bytes[at + 16], bytes[at + 17], bytes[at + 20]];
    if (name === "IDAT") data.push(bytes.subarray(at + 8, at + 8 + length));
    if (name === "IEND") break;
  }
  const channels = CHANNELS[type];
  if (!channels || (depth !== 8 && depth !== 16) || interlaced || width !== height || !width) throw Error("Unsupported PNG.");
  const packed = new Uint8Array(data.reduce((total, part) => total + part.length, 0));
  data.reduce((at, part) => (packed.set(part, at), at + part.length), 0);
  const raw = unzlibSync(packed);
  const pixel = (channels * depth) / 8;
  const stride = width * pixel;
  const rows = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const left = x >= pixel ? rows[at - pixel] : 0;
      const up = y ? rows[at - stride] : 0;
      const corner = x >= pixel && y ? rows[at - stride - pixel] : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      rows[at] = raw[y * (stride + 1) + 1 + x] + guess;
    }
  }
  const alpha = new Uint8Array(width * height).fill(255);
  // Alpha is each pixel's last channel; of a 16-bit one, the high byte is enough.
  if (type === 4 || type === 6) for (let i = 0; i < alpha.length; i++) alpha[i] = rows[(i + 1) * pixel - depth / 8];
  return { size: width, alpha };
}

/** `partAt`'s reader over the masks of the shell, accent and faceplate layers. */
export const maskAlpha = (masks: readonly (Mask | null)[]) => (part: number, x: number, y: number) => {
  const mask = masks[part];
  if (!mask) return 0;
  const cell = (value: number) => Math.min(mask.size - 1, Math.floor((value * mask.size) / 256));
  return mask.alpha[cell(y) * mask.size + cell(x)];
};
