// Phone-side cost of opening one link message, on the real engine: @noble + the JS UTF-8 loop,
// @noble + TextDecoder (when the engine has one), and modules/botkins-cipher. Same row shape as
// notes/battery-2026-12-05/hermes-chatlist-bench.js. Not part of the app: to run it, import
// runLinkCipherBench() from index.js in a local Release build and read the text it returns.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import type { Cipher } from "../src/link/crypto";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function jsUtf8Loop(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const a = bytes[i++];
    let point = a;
    if (a >= 0xf0) point = ((a & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (a >= 0xe0) point = ((a & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
    else if (a >= 0xc0) point = ((a & 31) << 6) | (bytes[i++] & 63);
    out += String.fromCodePoint(point);
  }
  return out;
}

function payload(rows: number): string {
  const list = [];
  for (let i = 0; i < rows; i++) {
    list.push({
      id: "c" + i + "-4f2a-9b1c-77aa01bb22cc", botId: "b" + (i % 16) + "-1111-2222-3333", title: "Chat number " + i + " about a thing that matters",
      time: 1765000000000 + i, projectId: "8ea1606b-21b7-4368-93ed-9c017868e844", mode: "act", model: { provider: "copilot", id: "claude-fable-5-2" },
      context: { current: 48211 + i, limit: 200000, system: 9000, tools: 14000, conversation: 25211, messages: 41, updatedAt: 1765000000000 + i },
      count: 40 + (i % 50),
      last: { role: "assistant", text: "Done. I changed the three files, ran the tests and they pass; the only thing left is the release note which I can write next if you want it.", time: 1765000000000 + i, botId: "b" + (i % 16) },
    });
  }
  return JSON.stringify({ epoch: "e", v: { chats: 2 }, parts: { chats: list } });
}

function median(work: () => unknown, runs = 15): number {
  for (let i = 0; i < 3; i++) work();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = now();
    work();
    times.push(now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)];
}

export function runLinkCipherBench(native: Cipher | null): string {
  const lines: string[] = [];
  const hasDecoder = typeof TextDecoder !== "undefined";
  lines.push("engine=" + (typeof HermesInternal !== "undefined" ? "hermes" : "other") + " TextDecoder=" + hasDecoder + " native=" + (native ? "yes" : "no"));
  const key = new Uint8Array(32).fill(7);
  const nonce = new Uint8Array(12).fill(1);
  const aadText = "push:s:1:more";
  const aad = new TextEncoder().encode(aadText);
  for (const rows of [100, 672]) {
    const json = payload(rows);
    const plain = new TextEncoder().encode(json);
    const sealed = chacha20poly1305(key, nonce, aad).encrypt(plain);
    const opened = chacha20poly1305(key, nonce, aad).decrypt(sealed);
    const fmt = (ms: number) => ms.toFixed(1) + "ms";
    const parts = [
      "bytes=" + plain.length,
      "nobleDecrypt=" + fmt(median(() => chacha20poly1305(key, nonce, aad).decrypt(sealed))),
      "jsUtf8Loop=" + fmt(median(() => jsUtf8Loop(opened))),
      "textDecoder=" + (hasDecoder ? fmt(median(() => new TextDecoder().decode(opened))) : "n/a"),
      "parse=" + fmt(median(() => JSON.parse(json))),
      "nobleSeal=" + fmt(median(() => chacha20poly1305(key, nonce, aad).encrypt(plain))),
    ];
    if (native) {
      if (native.openText(key, nonce, sealed, aadText) !== json) throw new Error("native openText differs");
      parts.push("nativeOpen=" + fmt(median(() => native.open(key, nonce, sealed, aadText))));
      parts.push("nativeOpenText=" + fmt(median(() => native.openText(key, nonce, sealed, aadText))));
      parts.push("nativeSeal=" + fmt(median(() => native.seal(key, nonce, plain, aadText))));
    }
    lines.push(parts.join(" "));
  }
  return lines.join("\n");
}

declare const HermesInternal: unknown;
