// Run with licensed files on an isolated machine. Does not save synthesized audio.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neuService } from "../desktop/shell/neu.mjs";
import { presets, sample } from "../src/shared/neuVoices.ts";

const { NEUTTS_BIN: bin, NEUTTS_MODEL: folder, NEUTTS_DIGEST: digest } = process.env;
assert.ok(bin && folder && digest, "Set NEUTTS_BIN, NEUTTS_MODEL and NEUTTS_DIGEST");
const root = await mkdtemp(join(tmpdir(), "neu-offline-"));
const sender = new EventEmitter();
const service = neuService({ bin, root, safeStorage: { isEncryptionAvailable: () => false },
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [folder] }) } });
let id = 0;
const run = (op, args = {}) => service(sender, { op, id: String(id), ...args });
async function render({ id: name, language }, interrupt = false) {
  id++;
  const start = performance.now();
  await run("speak", { voice: "preset:" + name, text: sample[language].repeat(interrupt ? 4 : 1) });
  let bytes = 0, chunks = 0, first, nonzero = false;
  for (;;) {
    const pcm = await run("next");
    if (!pcm) break;
    first ??= performance.now() - start;
    chunks++;
    bytes += pcm.length;
    nonzero ||= pcm.some(v => v !== 0);
    if (interrupt) {
      await run("stop");
      await assert.rejects(run("next"));
      console.log("Cancelled after first buffer", name);
      return;
    }
  }
  assert.ok(!interrupt && chunks > 1 && bytes > 12000 && !(bytes % 2) && nonzero, name);
  console.log({ name, language, chunks, firstMs: Math.round(first), elapsedMs: Math.round(performance.now() - start), audioMs: Math.round(bytes / 48) });
}
try {
  assert.ok((await run("status")).available);
  await run("import", { digest });
  await render(presets[0], true);
  for (const preset of presets) await render(preset);
  await render(presets[0]);
} finally {
  await run("stop");
  await rm(root, { recursive: true, force: true });
}
