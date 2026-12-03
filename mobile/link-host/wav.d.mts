export const STT_RATE: 16000;
export function decodeWav(input: Uint8Array | ArrayBuffer): { samples: Float32Array; rate: number };
export function resample(samples: Float32Array, from: number, to?: number): Float32Array;
export function encodeWav(samples: Float32Array | number[], rate?: number): Uint8Array;
export function pcm16ToMono(input: Uint8Array | ArrayBuffer, channels?: number): Float32Array;
export function normalizeWav(input: Uint8Array | ArrayBuffer): Uint8Array;
export function isSttWav(input: Uint8Array | ArrayBuffer): boolean;
