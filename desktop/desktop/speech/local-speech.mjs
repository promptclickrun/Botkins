// The `local` helper that link/voice.mjs asks for (VOICE.md, "What the desktop app provides"):
// models(), synthesize() and transcribe(). Reading voices run the pinned ptts binary
// (ptts-bundle.mjs) and speech to text runs the pinned sherpa-onnx program (sherpa-bundle.mjs) on an
// installed model folder, one process per request, started on demand and gone when it answers:
// nothing stays running while idle. Neither reaches the internet here (a local folder and files from it).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Failure } from "../link/tools.mjs";
import { SPEECH_CATALOG } from "./catalog.mjs";
import { hashFile, SpeechModels } from "./installer.mjs";
import { resolveBundledPtts } from "./ptts-bundle.mjs";
import { resolveBundledSherpa } from "./sherpa-bundle.mjs";

const SAMPLES = fileURLToPath(new URL("./samples/", import.meta.url));
const MAX_SECONDS = 120;
// Parakeet reads a minute of speech in a few seconds on four threads; more threads gain little.
const STT_THREADS = Math.max(1, Math.min(4, availableParallelism() - 1));

/** Phonon's `duration_delta` for a speed: 0 at 1x, -0.3 at 2x (faster), 0.3 at 0.5x. */
export function durationDelta(speed = 1) {
  const s = Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : 1;
  return Math.round(-0.3 * Math.log2(s) * 1000) / 1000 || 0;
}

export function runPtts(binary, args, { timeoutMs = MAX_SECONDS * 1000, run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    run(binary, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: { ...process.env, HF_HUB_OFFLINE: "1", RUST_LOG: "warn" } }, (error, _stdout, stderr) => {
      if (error) reject(Object.assign(new Error("ptts failed"), { detail: String(stderr || error.message).slice(-400) }));
      else resolve();
    });
  });
}

/** The text from sherpa-onnx-offline's output: one JSON object per file, on stdout. */
export function sherpaText(stdout) {
  for (const line of String(stdout).split("\n")) {
    const start = line.indexOf("{");
    if (start < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(start));
      if (typeof parsed.text === "string") return parsed.text.trim();
    } catch {
      // Not the result line.
    }
  }
  throw Object.assign(new Error("sherpa-onnx gave no text"), { detail: String(stdout).slice(-400) });
}

export function runSherpa(binary, args, { timeoutMs = MAX_SECONDS * 1000, run = execFile } = {}) {
  return new Promise((resolve, reject) => {
    run(binary, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error("sherpa-onnx failed"), { detail: String(stderr || error.message).slice(-400) }));
      else resolve(String(stdout));
    });
  });
}

export class LocalSpeech {
  constructor({ dataDir, fetcher, changed = () => {}, binary = resolveBundledPtts(), sherpa = resolveBundledSherpa(), run, log = () => {} }) {
    this.binary = binary;
    this.sherpa = sherpa;
    this.run = run;
    this.log = log;
    this.store = new SpeechModels({ dir: join(dataDir, "speech-models"), fetcher, changed, engines: () => ({ ...(this.binary && { phonon: true }), ...(this.sherpa && { parakeet: true }) }) });
    void this.store.load().catch(() => log("speech: the installed models could not be read"));
  }

  /** For voice.mjs: installed and installable models, cheap and synchronous. */
  models() {
    return this.store.list().map((model) => ({ ...model }));
  }

  async synthesize(text, { model: id, voice, speed } = {}) {
    const model = this.store.model(id);
    if (model.hostEngine !== "phonon" || !this.binary) throw new Failure(model.name + " can't run on this computer yet.");
    if (!this.store.isInstalled(model.id)) throw new Failure("Install " + model.name + " in Settings › Voice › Local models first.");
    const known = model.voices.some((item) => item.id === voice);
    const work = await mkdtemp(join(tmpdir(), "botkins-tts-"));
    try {
      const out = join(work, "speech.wav");
      const args = ["--model", this.store.folder(model), "--quant", "q8", "--lang", "en", "-o", out];
      if (known && voice !== model.defaultVoice) args.push("--voice", voice);
      const delta = durationDelta(speed);
      if (delta) args.push("--condition", "duration_delta=" + delta);
      args.push("--", String(text));
      try {
        await runPtts(this.binary, args, { ...(this.run && { run: this.run }) });
      } catch (error) {
        this.log("speech: ptts failed: " + (error.detail ?? error.message));
        throw new Failure("The local speech model couldn't read that.");
      }
      return { audio: await readFile(out) };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * wav: 16 kHz mono 16-bit PCM (voice.mjs converts any other WAV first). Parakeet finds the language
   * itself, so `language` is not passed on. Returns { text }.
   */
  async transcribe(wav, { model: id } = {}) {
    const model = this.store.model(id);
    if (model.kind !== "stt") throw new Failure(model.name + " doesn't do speech to text.");
    if (model.hostEngine !== "parakeet" || !this.sherpa) throw new Failure(model.name + " can't run on this computer yet.");
    if (!this.store.isInstalled(model.id)) throw new Failure("Install " + model.name + " in Settings › Voice › Local models first.");
    const folder = this.store.folder(model);
    const path = (name) => join(folder, model.files.find((file) => file.path.startsWith(name + ".")).path);
    const work = await mkdtemp(join(tmpdir(), "botkins-stt-"));
    try {
      const input = join(work, "speech.wav");
      await writeFile(input, wav);
      const args = [
        "--tokens=" + join(folder, "tokens.txt"),
        "--encoder=" + path("encoder"),
        "--decoder=" + path("decoder"),
        "--joiner=" + path("joiner"),
        "--model-type=nemo_transducer",
        "--num-threads=" + STT_THREADS,
        input,
      ];
      try {
        return { text: sherpaText(await runSherpa(this.sherpa, args, { ...(this.run && { run: this.run }) })) };
      } catch (error) {
        this.log("speech: sherpa-onnx failed: " + (error.detail ?? error.message));
        throw new Failure("The local speech model couldn't read that.");
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /**
   * A sample to hear before choosing. Not installed: the verified WAV shipped with the app, so
   * nothing is downloaded. Installed: live synthesis with the chosen voice. Changes no setting.
   */
  async preview(id, { voice, text } = {}) {
    const model = this.store.model(id);
    if (this.store.isInstalled(model.id) && this.binary && model.hostEngine === "phonon") {
      const made = await this.synthesize(text || model.preview?.text || "Hello from Botkins.", { model: model.id, voice });
      return { audio: made.audio, format: "wav", source: "live" };
    }
    if (!model.preview) throw new Failure("There's no sample of " + model.name + " yet.");
    const path = join(SAMPLES, model.preview.file);
    const digest = (await hashFile(path)).digest("hex");
    if (digest !== model.preview.sha256) throw new Failure("Botkins couldn't verify the sample of " + model.name + ".");
    return { audio: await readFile(path), format: "wav", source: "sample" };
  }
}

export { SPEECH_CATALOG };
