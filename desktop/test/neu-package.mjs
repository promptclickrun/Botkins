// Run with a matching prebuilt public runtime. No licensed model directory.
import { stageVoice } from "../scripts/stage-voice.mjs";
import { mkdtempSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const folder = mkdtempSync(join(tmpdir(), "voice-package-"));
try {
  stageVoice(folder, process.platform, process.arch);
  const files = readdirSync(folder, { recursive: true });
  assert.equal(files.filter(file => file.endsWith(".mtv")).length, 32);
  for (const file of ["LICENSE-Silero", "LICENSE-TinyASR", "neutts/LICENSE", "neutts/voices/VOICES.md",
    "neutts/licenses/openjtalk_dic.txt", "neutts/THIRD_PARTY_NOTICES.md"]) assert.ok(existsSync(join(folder, file)), file);
  assert.ok(!files.some(file => /\.(gguf|wav|o|a|dic|onnx)$/i.test(file)));
  console.log("Reporting disabled, 32 presets and notices staged without model weights");
} finally {
  rmSync(folder, { recursive: true, force: true });
}
