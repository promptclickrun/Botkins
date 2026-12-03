// Settings › Voice › Local models on the phone: the shared wording (desktop/src/shared/localModels.ts),
// and the WAV the phone sends for a local model (Android records PCM; link-host/wav.mjs wraps it).
import assert from "node:assert/strict";
import test from "node:test";
import { modelAction, modelPercent, modelSize, modelState } from "../src/features/voice/localModels";
import { decodeWav, encodeWav, isSttWav, pcm16ToMono } from "../link-host/wav.mjs";

test("a model's state, size and main action read the same as on the desktop", () => {
  const base = { installed: false, supported: true, sizeMB: 66 };
  assert.equal(modelSize(base), "66 MB");
  assert.equal(modelState(base), "Not installed");
  assert.equal(modelAction(base), "install");
  const downloading = { ...base, job: { state: "downloading", received: 33_000_000, total: 66_000_000 } };
  assert.equal(modelPercent(downloading), 50);
  assert.equal(modelState(downloading), "Downloading 50%");
  assert.equal(modelAction(downloading), "cancel");
  const failed = { ...base, job: { state: "failed", received: 0, total: 1, error: "The download was damaged. Try again." } };
  assert.equal(modelState(failed), "Didn't install");
  assert.equal(modelAction(failed), "retry");
  assert.equal(modelAction({ ...base, installed: true }), "remove");
  assert.equal(modelState({ ...base, supported: false }), "Not on this computer yet");
  assert.equal(modelAction({ ...base, supported: false }), "none");
});

test("a phone's 16-bit stream becomes a 16 kHz mono WAV the computer reads as is", () => {
  const stereo = new Int16Array(3200);
  for (let i = 0; i < 1600; i++) {
    stereo[i * 2] = 16384;
    stereo[i * 2 + 1] = 0;
  }
  const mono = pcm16ToMono(new Uint8Array(stereo.buffer), 2);
  assert.equal(mono.length, 1600);
  assert.equal(mono[0], 0.25);
  const wav = encodeWav(mono, 16000);
  assert.equal(isSttWav(wav), true);
  assert.equal(decodeWav(wav).samples.length, 1600);
});
