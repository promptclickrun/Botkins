// Local speech models (desktop/desktop/speech/): the pinned catalog, the installer's streamed hash
// check, cancel and resume, removal, owner-only install over the link, WAV normalization for local
// speech to text, Parakeet through sherpa-onnx, and (when this machine has the pinned runtimes) a
// real reading with Phonon and a real transcription with Parakeet.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPEECH_CATALOG, verifyCatalog } from "../desktop/speech/catalog.mjs";
import { SpeechModels } from "../desktop/speech/installer.mjs";
import { durationDelta, LocalSpeech, sherpaText } from "../desktop/speech/local-speech.mjs";
import { PTTS_ASSETS, pttsAsset } from "../desktop/speech/ptts-bundle.mjs";
import { SHERPA_ASSETS, sherpaAsset } from "../desktop/speech/sherpa-bundle.mjs";
import { authorize } from "../desktop/link/index.mjs";
import { decodeWav, encodeWav, isSttWav, normalizeWav, pcm16ToMono } from "../desktop/link/wav.mjs";
import { Voice } from "../desktop/link/voice.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const temp = () => mkdtempSync(join(tmpdir(), "botkins-speech-"));

/** A tiny catalog of two files, and a fetch that serves them (honoring Range unless told not to). */
function fixture({ ranges = true, corrupt = false, stallAfter = 0 } = {}) {
  const a = Buffer.alloc(300_000, 7);
  const b = Buffer.from("tokenizer");
  const files = { "https://huggingface.co/x/resolve/0000000000000000000000000000000000000000/a.bin": a, "https://huggingface.co/x/resolve/0000000000000000000000000000000000000000/b.json": b };
  const catalog = [{
    id: "test-model", kind: "tts", name: "Test", version: "1", hostEngine: "phonon", license: "MIT", licenseUrl: "https://x", languages: ["en"], voices: [{ id: "default", name: "Default" }], defaultVoice: "default", minPhoneRamMB: 1,
    files: Object.entries(files).map(([url, bytes], i) => ({ path: i ? "sub/b.json" : "a.bin", url, size: bytes.length, sha256: sha(bytes) })),
    preview: null,
  }];
  const asked = [];
  const fetcher = async (url, init = {}) => {
    const range = init.headers?.Range;
    asked.push({ url, range });
    let bytes = files[url];
    if (corrupt && url.endsWith("a.bin")) bytes = Buffer.concat([bytes.subarray(0, -1), Buffer.from([0])]);
    let status = 200;
    if (range && ranges) {
      bytes = bytes.subarray(Number(/bytes=(\d+)-/.exec(range)[1]));
      status = 206;
    }
    // Sent in small chunks, so a cancel can land in the middle of a file.
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 16_384) chunks.push(bytes.subarray(i, i + 16_384));
    // With `stallAfter`, the first download of a.bin stops sending after that many chunks until it is aborted.
    const stall = stallAfter && !range && url.endsWith("a.bin") ? stallAfter : 0;
    let sent = 0;
    const body = new ReadableStream({
      async pull(controller) {
        if (init.signal?.aborted) return controller.error(init.signal.reason);
        if (stall && sent >= stall) {
          await new Promise((resolve) => init.signal.addEventListener("abort", resolve, { once: true }));
          return controller.error(init.signal.reason);
        }
        sent++;
        await new Promise((resolve) => setImmediate(resolve));
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    });
    return new Response(body, { status });
  };
  return { catalog, fetcher, asked, a, b };
}

const until = async (check, ms = 2000) => {
  for (let i = 0; i < ms / 5 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "timed out");
};

/** Waits until a download has put `bytes` of a file on disk. The count of bytes received runs ahead of it. */
const written = (path, bytes) => until(() => existsSync(path) && statSync(path).size === bytes);

test("the shipped catalog pins every file by https URL, size and sha256, and lists the five models", () => {
  assert.equal(verifyCatalog(), true);
  assert.deepEqual(SPEECH_CATALOG.map((model) => model.id), ["phonon-31m-en", "kokoro-82m-fast", "kokoro-82m-balanced", "kitten-tts-2-nano-en", "parakeet-tdt-0.6b-v3"]);
  assert.equal(SPEECH_CATALOG.find((model) => model.id === "parakeet-tdt-0.6b-v3").minPhoneRamMB, 6144);
  // Only Phonon runs on this computer in this phase.
  assert.deepEqual(SPEECH_CATALOG.filter((model) => model.hostEngine).map((model) => model.id), ["phonon-31m-en", "parakeet-tdt-0.6b-v3"]);
  // The shipped preview sample is the one pinned.
  const phonon = SPEECH_CATALOG[0];
  const sample = readFileSync(new URL("../desktop/speech/samples/" + phonon.preview.file, import.meta.url));
  assert.equal(sample.length, phonon.preview.size);
  assert.equal(sha(sample), phonon.preview.sha256);
});

test("the catalog check refuses an unpinned or unsafe entry", () => {
  const good = structuredClone(SPEECH_CATALOG[0]);
  const broken = (change) => { const model = structuredClone(good); change(model); return [model]; };
  assert.throws(() => verifyCatalog(broken((m) => (m.files[0].url = "http://huggingface.co/a/resolve/" + "0".repeat(40) + "/x"))), /https/);
  assert.throws(() => verifyCatalog(broken((m) => (m.files[0].url = "https://huggingface.co/gradium/phonon-31m-en/resolve/main/config.json"))), /pinned to a commit/);
  assert.throws(() => verifyCatalog(broken((m) => (m.files[0].url = "https://evil.example/config.json"))), /pinned host/);
  assert.throws(() => verifyCatalog(broken((m) => (m.files[0].sha256 = "abc"))), /sha256/);
  assert.throws(() => verifyCatalog(broken((m) => (m.files[0].path = "../escape"))), /path/);
  assert.throws(() => verifyCatalog([good, good]), /repeated/);
});

test("the pinned ptts archives cover the five desktop targets", () => {
  assert.deepEqual(Object.keys(PTTS_ASSETS).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
  assert.equal(pttsAsset("win32", "arm64"), null);
  assert.equal(pttsAsset("linux", "x64").binary, "ptts");
  assert.equal(pttsAsset("windows", "x86_64").binary, "ptts.exe");
});

test("an install streams, checks and moves the model into place, and removing it deletes it", async () => {
  const dir = temp();
  try {
    const { catalog, fetcher, a } = fixture();
    const store = new SpeechModels({ dir, fetcher, catalog, engines: () => ({ phonon: true }) });
    assert.equal(store.plan("test-model").sizeBytes, a.length + 9);
    const { jobId } = store.install("test-model");
    assert.ok(jobId);
    await until(() => store.isInstalled("test-model"));
    assert.deepEqual(readFileSync(join(dir, "test-model", "a.bin")), a);
    assert.ok(existsSync(join(dir, "test-model", "installed.json")));
    assert.equal(readdirSync(join(dir, ".partial")).length, 0, "nothing is left staged");
    // A fresh start finds it installed.
    const again = new SpeechModels({ dir, fetcher, catalog, engines: () => ({ phonon: true }) });
    await again.load();
    assert.equal(again.isInstalled("test-model"), true);
    await again.remove("test-model");
    assert.equal(existsSync(join(dir, "test-model")), false);
    assert.equal(again.list()[0].installed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file whose hash doesn't match is refused and nothing is installed", async () => {
  const dir = temp();
  try {
    const { catalog, fetcher } = fixture({ corrupt: true });
    const store = new SpeechModels({ dir, fetcher, catalog, engines: () => ({ phonon: true }) });
    store.install("test-model");
    await until(() => store.list()[0].job?.state === "failed");
    assert.equal(store.list()[0].job.error, "The download was damaged. Try again.");
    assert.equal(store.isInstalled("test-model"), false);
    assert.equal(existsSync(join(dir, "test-model")), false);
    assert.equal(existsSync(join(dir, ".partial", "test-model", "a.bin")), false, "the bad file is deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a canceled download keeps what it fetched and the next install resumes it with a Range request", async () => {
  const dir = temp();
  try {
    const { catalog, fetcher, asked, a } = fixture({ stallAfter: 5 });
    const store = new SpeechModels({ dir, fetcher, catalog, engines: () => ({ phonon: true }) });
    store.install("test-model");
    await written(join(dir, ".partial", "test-model", "a.bin"), 5 * 16_384);
    assert.deepEqual(await store.cancel("test-model"), { canceled: true });
    assert.equal(store.list()[0].job, undefined);
    assert.equal(store.isInstalled("test-model"), false);
    const kept = readFileSync(join(dir, ".partial", "test-model", "a.bin")).length;
    assert.ok(kept > 0 && kept < a.length, "part of the file is kept: " + kept);
    store.install("test-model");
    await until(() => store.isInstalled("test-model"));
    assert.equal(asked.at(-2).range, "bytes=" + kept + "-");
    assert.deepEqual(readFileSync(join(dir, "test-model", "a.bin")), a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server that ignores Range sends the whole file again, and it still installs", async () => {
  const dir = temp();
  try {
    const { catalog, fetcher, asked, a } = fixture({ ranges: false, stallAfter: 5 });
    const store = new SpeechModels({ dir, fetcher, catalog, engines: () => ({ phonon: true }) });
    store.install("test-model");
    await written(join(dir, ".partial", "test-model", "a.bin"), 5 * 16_384);
    await store.cancel("test-model");
    store.install("test-model");
    await until(() => store.isInstalled("test-model"));
    assert.equal(asked.at(-2).range, "bytes=" + 5 * 16_384 + "-", "a Range was asked for, and the server ignored it");
    assert.deepEqual(readFileSync(join(dir, "test-model", "a.bin")), a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a model this computer can't run yet is not installed", () => {
  const dir = temp();
  try {
    const store = new SpeechModels({ dir, fetcher: () => assert.fail("no download"), engines: () => ({}) });
    assert.throws(() => store.install("kokoro-82m-fast"), /can't run on this computer yet/);
    assert.throws(() => store.install("nope"), /doesn't know that speech model/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the owner installs, cancels or removes a model; a role that manages bots may list and preview", () => {
  const role = { id: "r", name: "r", perms: { agents: ["view", "chat", "manage"], today: [], skills: [], mcp: [], plugins: [], settings: [] }, bots: [] };
  const team = { roles: [role], groups: [{ id: "g", name: "g", roleId: "r" }], members: [{ id: "m", name: "M", groupId: "g" }] };
  const member = { kind: "member", memberId: "m", groupId: "g" };
  for (const method of ["link.voice.models.install", "link.voice.models.cancel", "link.voice.models.remove"]) {
    assert.equal(authorize(member, team, method, ["phonon-31m-en"]), "Only the owner can do that.", method);
    assert.equal(authorize({ kind: "owner" }, team, method, ["phonon-31m-en"]), "", method);
  }
  for (const method of ["link.voice.models.list", "link.voice.models.plan", "link.voice.models.preview", "link.voice.models.status"]) assert.equal(authorize(member, team, method, ["phonon-31m-en"]), "", method);
});

test("a preview before install plays the verified sample shipped with the app", async () => {
  const dir = temp();
  try {
    const speech = new LocalSpeech({ dataDir: dir, fetcher: () => assert.fail("no download"), binary: null });
    const made = await speech.preview("phonon-31m-en");
    assert.equal(made.source, "sample");
    assert.equal(sha(made.audio), SPEECH_CATALOG[0].preview.sha256);
    await assert.rejects(speech.preview("kokoro-82m-fast"), /no sample/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("speed maps to Phonon's duration_delta", () => {
  assert.equal(durationDelta(1), 0);
  assert.equal(durationDelta(2), -0.3);
  assert.equal(durationDelta(0.5), 0.3);
  assert.equal(durationDelta(9), -0.3);
});

test("any WAV becomes 16 kHz mono 16-bit PCM before local speech to text", () => {
  // 48 kHz stereo float, one second of a 440 Hz tone on the left only.
  const rate = 48000;
  const frames = rate;
  const stereo = Buffer.alloc(44 + frames * 8);
  const v = new DataView(stereo.buffer);
  stereo.write("RIFF", 0); v.setUint32(4, 36 + frames * 8, true); stereo.write("WAVE", 8); stereo.write("fmt ", 12);
  v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, 2, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 8, true); v.setUint16(32, 8, true); v.setUint16(34, 32, true);
  stereo.write("data", 36); v.setUint32(40, frames * 8, true);
  for (let i = 0; i < frames; i++) v.setFloat32(44 + i * 8, Math.sin((2 * Math.PI * 440 * i) / rate) * 0.8, true);
  assert.equal(isSttWav(stereo), false);
  const out = normalizeWav(stereo);
  assert.equal(isSttWav(out), true);
  const { samples, rate: outRate } = decodeWav(out);
  assert.equal(outRate, 16000);
  assert.ok(Math.abs(samples.length - 16000) <= 1);
  const peak = samples.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
  assert.ok(peak > 0.35 && peak < 0.45, "the two channels are averaged: " + peak);
  // Already right: the same samples come back.
  assert.deepEqual(decodeWav(normalizeWav(out)).samples.length, samples.length);
  // A phone's raw 16-bit stream wraps the same way.
  const pcm = new Int16Array([0, 16384, -16384, 32767]);
  const mono = pcm16ToMono(new Uint8Array(pcm.buffer));
  assert.equal(mono[1], 0.5);
  assert.equal(isSttWav(encodeWav(mono)), true);
  assert.throws(() => normalizeWav(Buffer.from("not a wav file at all")), /Not a WAV/);
});

test("voice.mjs hands a local recognizer a 16 kHz mono WAV, whatever WAV it was given", async () => {
  const dir = temp();
  try {
    let given = null;
    const local = { models: () => [{ id: "stt-x", name: "X", kind: "stt", installed: true }], transcribe: async (wav) => ((given = wav), { text: "ok" }), synthesize: async () => ({ audio: Buffer.alloc(0) }) };
    const voice = new Voice({ dir, adapter: () => ({ local }) });
    voice.set({ stt: { provider: "local" } });
    const tone = new Float32Array(44100).map((_, i) => Math.sin(i / 5) * 0.5);
    const wav44 = encodeWav(tone, 44100);
    assert.deepEqual(await voice.transcribe({ audio: Buffer.from(wav44), format: "wav" }), { text: "ok" });
    assert.equal(isSttWav(given), true);
    await assert.rejects(voice.transcribe({ audio: Buffer.from("x".repeat(100)), format: "m4a" }), /needs a wav/);
    voice.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dictation set to the computer's own falls back to an installed local speech model only when opted in, and refuses with none", async () => {
  const dir = temp();
  try {
    let models = [{ id: "stt-x", name: "X", kind: "stt", installed: true }];
    const local = { models: () => models, transcribe: async () => ({ text: "heard" }), synthesize: async () => ({ audio: Buffer.alloc(0) }) };
    const voice = new Voice({ dir, adapter: () => ({ local }) });
    voice.set({ stt: { provider: "device" } });
    const wav = Buffer.from(encodeWav(new Float32Array(16000).map((_, i) => Math.sin(i / 5) * 0.5), 16000));
    await assert.rejects(voice.transcribe({ audio: wav, format: "wav" }), /does its own speech/);
    assert.deepEqual(await voice.transcribe({ audio: wav, format: "wav", fallbackLocal: true }), { text: "heard" });
    models = [];
    await assert.rejects(voice.transcribe({ audio: wav, format: "wav", fallbackLocal: true }), /does its own speech/);
    voice.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pinned sherpa-onnx archives cover the five desktop targets without text to speech", () => {
  assert.deepEqual(Object.keys(SHERPA_ASSETS).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
  assert.equal(sherpaAsset("win32", "arm64"), null);
  assert.equal(sherpaAsset("windows", "x86_64").binary, "sherpa-onnx-offline.exe");
  for (const asset of Object.values(SHERPA_ASSETS)) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    assert.ok(/-no-tts$|linux-aarch64-shared-cpu$/.test(asset.folder), asset.folder);
    // Only the program and ONNX Runtime are copied: never sherpa's own libraries, which hold the TTS code.
    assert.ok(asset.files.every((file) => /sherpa-onnx-offline|onnxruntime/.test(file)), asset.folder);
  }
});

test("Parakeet transcribes through sherpa-onnx with the installed files, and reads its JSON answer", async () => {
  const dir = temp();
  try {
    let call = null;
    const run = (binary, args, _options, done) => {
      call = { binary, args, wav: readFileSync(args.at(-1)) };
      done(null, 'Started\n{"lang": "", "emotion": "", "text": " Hello there. ", "timestamps": [0.1]}\n', "");
    };
    const speech = new LocalSpeech({ dataDir: dir, fetcher: () => assert.fail("no download"), binary: null, sherpa: "/opt/sherpa-onnx-offline", run });
    const model = SPEECH_CATALOG.find((m) => m.id === "parakeet-tdt-0.6b-v3");
    assert.equal(speech.store.supported(model), true);
    await assert.rejects(speech.transcribe(Buffer.from("wav"), { model: model.id }), /Install Parakeet/);
    speech.store.installed.set(model.id, true);
    const wav = encodeWav(new Float32Array(1600));
    assert.deepEqual(await speech.transcribe(wav, { model: model.id, language: "fr" }), { text: "Hello there." });
    assert.equal(call.binary, "/opt/sherpa-onnx-offline");
    assert.deepEqual(new Uint8Array(call.wav), new Uint8Array(wav));
    const folder = speech.store.folder(model);
    for (const flag of ["--encoder=" + join(folder, "encoder.int4.onnx"), "--decoder=" + join(folder, "decoder.int8.onnx"), "--joiner=" + join(folder, "joiner.int8.onnx"), "--tokens=" + join(folder, "tokens.txt"), "--model-type=nemo_transducer"]) assert.ok(call.args.includes(flag), flag);
    await assert.rejects(speech.transcribe(wav, { model: "phonon-31m-en" }), /doesn't do speech to text/);
    const failing = new LocalSpeech({ dataDir: dir, fetcher: () => {}, binary: null, sherpa: "/x", run: (_b, _a, _o, done) => done(new Error("boom"), "", "bad model") });
    failing.store.installed.set(model.id, true);
    await assert.rejects(failing.transcribe(wav, { model: model.id }), /couldn't read that/);
    assert.throws(() => sherpaText("no json here"), /no text/);
    const without = new LocalSpeech({ dataDir: dir, fetcher: () => {}, binary: null, sherpa: null });
    assert.equal(without.store.supported(model), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sherpa = process.env.BOTKINS_SHERPA_BIN;
const parakeetDir = process.env.BOTKINS_PARAKEET_DIR;
test("with the pinned sherpa-onnx and an installed Parakeet, speech is transcribed on this computer", { skip: !(sherpa && parakeetDir) && "set BOTKINS_SHERPA_BIN and BOTKINS_PARAKEET_DIR to run" }, async () => {
  const dir = temp();
  try {
    const model = SPEECH_CATALOG.find((m) => m.id === "parakeet-tdt-0.6b-v3");
    const speech = new LocalSpeech({ dataDir: dir, binary: null, sherpa, fetcher: async (url) => new Response(readFileSync(join(parakeetDir, model.files.find((f) => f.url === url).path))) });
    await speech.store.load();
    speech.store.install(model.id);
    await until(() => speech.store.isInstalled(model.id), 600_000);
    const clip = readFileSync(process.env.BOTKINS_PARAKEET_CLIP ?? join(parakeetDir, "test.wav"));
    const { text } = await speech.transcribe(Buffer.from(normalizeWav(clip)), { model: model.id });
    assert.match(text.toLowerCase(), /\w+ \w+/);
    await speech.store.remove(model.id);
    assert.equal(speech.store.isInstalled(model.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ptts = process.env.BOTKINS_PTTS_BIN;
const phononDir = process.env.BOTKINS_PHONON_DIR;
test("with the pinned ptts and an installed Phonon, a reply is read aloud on this computer", { skip: !(ptts && phononDir) && "set BOTKINS_PTTS_BIN and BOTKINS_PHONON_DIR to run" }, async () => {
  const dir = temp();
  try {
    const speech = new LocalSpeech({ dataDir: dir, binary: ptts, fetcher: async (url) => new Response(readFileSync(join(phononDir, SPEECH_CATALOG[0].files.find((f) => f.url === url).path))) });
    await speech.store.load();
    speech.store.install("phonon-31m-en");
    await until(() => speech.store.isInstalled("phonon-31m-en"));
    const made = await speech.synthesize("Hello from Botkins.", { model: "phonon-31m-en", voice: "Zoey", speed: 1.2 });
    const { rate, samples } = decodeWav(made.audio);
    assert.equal(rate, 24000);
    assert.ok(samples.length > 12000);
    assert.equal((await speech.preview("phonon-31m-en", { voice: "Easton" })).source, "live");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
