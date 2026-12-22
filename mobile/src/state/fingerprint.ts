import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** How this phone saves that something was put aside or cleared: no titles, names or ids. */
export const fingerprint = (ref: string) => bytesToHex(sha256(utf8ToBytes(ref)).subarray(0, 16));
