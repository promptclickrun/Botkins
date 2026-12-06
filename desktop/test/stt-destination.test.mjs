// A recording goes only to the speech-to-text destination it was bound to when it started ("stt-destination-v1",
// link/voice.mjs `sttDestination` and `transcribe({ expect })`). Run on the real Voice with synthetic audio, a local
// recognizer stand-in and a fetch that records each upload and reaches no network; then through a real Link.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { Voice, STT_MOVED } from "../desktop/link/voice.mjs";
import { LinkHost } from "../desktop/link/index.mjs";
import { REMOTE_HOSTS } from "../desktop/remotehosts.mjs";
import * as lib from "../desktop/remote/link-client.mjs";
import { tempDir } from "./fake-copilot.mjs";

/** Synthetic speech: a 16 kHz mono WAV of a loud tone, so the "is there speech" check passes. */
function toneWav(seconds = 0.5) {
  const rate = 16000;
  const samples = Math.round(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 20000), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
/** A Voice whose network and local recognizer record what they were given, and do nothing else. */
function voiceOf(t) {
  const uploads = [];
  const heardLocally = [];
  const fetch = async (url) => {
    uploads.push(String(url));
    return new Response(JSON.stringify({ text: "sent away" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const local = {
    models: () => [{ id: "parakeet", name: "Parakeet", kind: "stt", installed: true }],
    transcribe: async (wav) => (heardLocally.push(wav.length), { text: "heard here" }),
  };
  const voice = new Voice({ dir: tempDir(t), fetch, adapter: () => ({ local }) });
  return { voice, uploads, heardLocally };
}

test("a recording bound to local recognition is never uploaded after the provider changes, on this computer", async (t) => {
  const { voice, uploads, heardLocally } = voiceOf(t);
  voice.set({ stt: { provider: "local" } });
  const bound = voice.sttDestination();
  assert.deepEqual(bound, { provider: "local", target: "local" });
  // While the person speaks, speech to text is moved to OpenAI (on this computer, or from another of the owner's devices).
  voice.setKey("openai", "sk-test-key-not-real");
  voice.set({ stt: { provider: "openai" } });
  await assert.rejects(voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { message: STT_MOVED });
  assert.deepEqual(uploads, [], "nothing left this computer");
  assert.deepEqual(heardLocally, []);
  // Back to local: the recording bound to local is read locally, and nothing is uploaded.
  voice.set({ stt: { provider: "local" } });
  assert.deepEqual(await voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { text: "heard here" });
  assert.deepEqual(uploads, []);
});

test("the same provider at another address is another destination: a custom service's base URL changing refuses the send", async (t) => {
  const { voice, uploads } = voiceOf(t);
  voice.set({ stt: { provider: "custom" }, providers: { custom: { baseUrl: "https://speech.example.net/v1" } } });
  const bound = voice.sttDestination();
  assert.equal(bound.provider, "custom");
  // The binding is an opaque fingerprint of the route: nothing of the address is in it.
  assert.match(bound.target, /^sha256:[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(bound).includes("example"));
  voice.set({ providers: { custom: { baseUrl: "https://elsewhere.example.org/v1" } } });
  await assert.rejects(voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { message: STT_MOVED });
  assert.deepEqual(uploads, []);
  // Unchanged, it goes there and only there.
  voice.set({ providers: { custom: { baseUrl: "https://speech.example.net/v1" } } });
  assert.deepEqual(await voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { text: "sent away" });
  assert.deepEqual(uploads.map((u) => new URL(u).origin), ["https://speech.example.net"]);
  // A malformed or missing expectation is refused, never taken as "any".
  for (const expect of [null, {}, { provider: "custom" }, "custom"]) await assert.rejects(voice.transcribe({ audio: toneWav(), format: "wav", expect }), { message: STT_MOVED });
  assert.equal(uploads.length, 1);
});

test("through a real Link: the computer refuses a recording bound to another destination before any upload, whatever a client cached", async (t) => {
  const listeners = new Set();
  const uploads = [];
  const fetch = async (url, init) => {
    if (!/^https?:\/\/127\.0\.0\.1/.test(String(url))) {
      uploads.push(String(url));
      return new Response(JSON.stringify({ text: "sent away" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return globalThis.fetch(url, init);
  };
  const link = new LinkHost({
    dir: join(tempDir(t), "link"),
    port: 0,
    fetch,
    backend: { info: () => ({ app: "botkins", version: "9.9.9", platform: process.platform }), capabilities: [REMOTE_HOSTS], snapshot: () => ({ bots: [], chats: [] }), call: async () => null, subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)) },
  });
  t.after(() => link.stop());
  await link.start();
  await link.setEnabled(true);
  link.voice.set({ stt: { provider: "custom" }, providers: { custom: { baseUrl: "https://speech.example.net/v1" } } });
  const phone = new lib.LinkClient(await lib.pair(globalThis.fetch, { hosts: ["127.0.0.1:" + link.status().port], code: link.startPairing().code }, { name: "Laptop", platform: "darwin" }), { fetch: globalThis.fetch, onParts() {}, onState() {} });
  t.after(() => phone.stop());
  const bound = await phone.call("link.voice.sttDestination");
  assert.equal(bound.provider, "custom");
  assert.ok(!JSON.stringify(bound).includes("speech.example.net"), "the client is told no part of the address");
  const audio = toneWav().toString("base64");
  // Another owner device moves it on the computer; this client's view is not asked.
  link.voice.set({ providers: { custom: { baseUrl: "https://elsewhere.example.org/v1" } } });
  await assert.rejects(phone.call("link.voice.transcribe", { audio, format: "wav", expect: bound }), /changed in Settings › Voice/);
  assert.deepEqual(uploads, []);
  link.voice.set({ providers: { custom: { baseUrl: "https://speech.example.net/v1" } } });
  assert.deepEqual(await phone.call("link.voice.transcribe", { audio, format: "wav", expect: bound }), { text: "sent away" });
  assert.deepEqual(uploads.map((u) => new URL(u).origin), ["https://speech.example.net"]);
});

test("'This computer' with a local model writes locally: its destination is local, and a change to a service is refused before upload", async (t) => {
  const { voice, uploads, heardLocally } = voiceOf(t);
  voice.set({ stt: { provider: "device" } });
  // A window on a computer with no system dictation falls back to an installed local model (fallbackLocal).
  const bound = voice.sttDestination({ fallbackLocal: true });
  assert.deepEqual(bound, { provider: "local", target: "local" });
  assert.deepEqual(voice.sttDestination(), { provider: "device", target: "device" }, "without the fallback it is the system's own");
  voice.setKey("openai", "sk-test-key-not-real");
  voice.set({ stt: { provider: "openai" } });
  await assert.rejects(voice.transcribe({ audio: toneWav(), format: "wav", fallbackLocal: true, expect: bound }), { message: STT_MOVED });
  assert.deepEqual(uploads, []);
  voice.set({ stt: { provider: "device" } });
  assert.deepEqual(await voice.transcribe({ audio: toneWav(), format: "wav", fallbackLocal: true, expect: bound }), { text: "heard here" });
  assert.equal(heardLocally.length, 1);
  assert.deepEqual(uploads, []);
});

test("the same origin with another route is another destination: a gateway path changing refuses the send, the same route goes", async (t) => {
  const { voice, uploads } = voiceOf(t);
  // Two tenants behind one gateway: the same origin, different routes.
  voice.set({ stt: { provider: "custom" }, providers: { custom: { baseUrl: "https://gateway.example.net/tenant-a/v1" } } });
  const bound = voice.sttDestination();
  voice.set({ providers: { custom: { baseUrl: "https://gateway.example.net/tenant-b/v1" } } });
  assert.notEqual(voice.sttDestination().target, bound.target, "another route is another destination");
  await assert.rejects(voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { message: STT_MOVED });
  assert.deepEqual(uploads, [], "no fetch at all");
  // The same route again: it goes, to exactly that route.
  voice.set({ providers: { custom: { baseUrl: "https://gateway.example.net/tenant-a/v1" } } });
  assert.equal(voice.sttDestination().target, bound.target);
  assert.deepEqual(await voice.transcribe({ audio: toneWav(), format: "wav", expect: bound }), { text: "sent away" });
  assert.deepEqual(uploads, ["https://gateway.example.net/tenant-a/v1/audio/transcriptions"]);
  // OpenAI's own base URL works the same way (a proxy path changing on the same host).
  const other = voiceOf(t);
  other.voice.setKey("openai", "sk-test-key-not-real");
  other.voice.set({ stt: { provider: "openai" }, providers: { openai: { baseUrl: "https://proxy.example.org/team-1/v1" } } });
  const openaiBound = other.voice.sttDestination();
  other.voice.set({ providers: { openai: { baseUrl: "https://proxy.example.org/team-2/v1" } } });
  await assert.rejects(other.voice.transcribe({ audio: toneWav(), format: "wav", expect: openaiBound }), { message: STT_MOVED });
  assert.deepEqual(other.uploads, []);
});
