// Run from desktop with a local Rust host, ffmpeg with flite and Chromium.
// Uses the real voice picker and shell pipe. No Link, login, chat send or provider.
import { chromium } from "playwright";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { localAsr } from "../desktop/shell/tiny-asr.mjs";
import { hostBinary } from "../desktop/shell/host-process.mjs";

const temp = mkdtempSync(join(tmpdir(), "neu-picker-"));
const wav = join(temp, "mic.wav");
const sender = new EventEmitter();
const asr = localAsr(hostBinary(), process.env.ASR_PACK_DIR || temp);
import { neuService } from "../desktop/shell/neu.mjs";
import { mkdirSync, writeFileSync, cpSync } from "node:fs";
const src = process.env.NEUTTS_SRC;
const model = process.env.NEUTTS_MODEL;
// Opt-in network integration only. The public release is fetched by the native
// adapter into disposable app data. Keep synthetic ASR input on a separate pipe.
const fromRelease = process.env.NEUTTS_SHARED_TEST === "1";
const packs = fromRelease && localAsr(hostBinary(), join(temp, "TinyASR"));
const bin = process.env.NEUTTS_BIN;
const digest = process.env.NEUTTS_DIGEST;
const base = join(temp, "base");
if (model || bin || digest) assert.ok(model && bin && digest, "Set all three licensed-model test variables");
if (fromRelease) assert.ok(model, "Set the real runtime and model variables first");
let selected = base;
const neu = neuService({ bin: bin || temp, root: fromRelease ? join(temp, "NeuTTS") : temp,
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [selected] }) },
  safeStorage: {
  isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: bytes => bytes.toString(),
} });
let browser;
try {
  if (model) {
    mkdirSync(base);
    for (const file of ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf", "SHA256SUMS", "japanese"]) {
      cpSync(join(model, file), join(base, file), { recursive: true });
    }
  } else {
    execFileSync("c++", ["-std=c++20", "-I" + join(src, "runtime/include"), "native/neutts/voice.cpp", "native/neutts/fixture.cpp", "-o", join(temp, "botkins-neutts")]);
    mkdirSync(join(temp, "model"));
    mkdirSync(join(temp, "voices"));
    writeFileSync(join(temp, "model/verified.json"), "");
    cpSync(join(src, "neutts/voices/voices.json"), join(temp, "voices/voices.json"));
  }
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "flite=text='the quick brown fox jumps over the lazy dog':voice=slt", "-af", "adelay=700:all=1,apad=pad_dur=1", "-ar", "48000", wav]);
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { NeuVoice } from "./src/NeuVoice";
      import { createRoot } from "react-dom/client";
      createRoot(document.body).render(<NeuVoice botId="test" />);
    ` },
    define: { "import.meta.env.DEV": "false" },
    plugins: [{ name: "no-avatar", setup(api) {
      api.onResolve({ filter: /\/Avatar$/ }, () => ({ path: "avatar", namespace: "fixture" }));
      api.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: "export function BotAvatar(){return null}" }));
    } }],
    jsx: "automatic", bundle: true, write: false, outdir: temp, loader: { ".wav": "empty", ".css": "empty" },
  });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: [
    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--use-file-for-fake-audio-capture=" + wav,
  ] });
  const page = await browser.newPage();
  page.on("pageerror", error => console.error(error.message));
  await page.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<body></body>" }));
  await page.goto("https://composer.test");
  let cancelled, attempts = 0;
  await page.exposeFunction("tinyAsr", request => {
    if (packs && (request.op.startsWith("neu") || request.op === "abort")) return packs(sender, request);
    if (!model) {
      if (request.op === "neuInfo") return { bytes: request.japanese ? 4000000 : 2000000 };
      if (request.op === "neuDownload") {
        assert.equal(request.japanese, true);
        assert.equal(request.encoder, false);
        if (++attempts === 1) return new Promise(resolve => { cancelled = () => resolve({ error: true }); });
        return { error: true };
      }
      if (request.op === "neuProgress") return { received: 2000000 };
      if (request.op === "abort" && cancelled) { cancelled(); cancelled = null; return {}; }
    }
    return asr(sender, request);
  });
  await page.exposeFunction("requestNeu", async request => {
    if (request.pcm) request.pcm = Uint8Array.from(request.pcm);
    const result = await neu(sender, request);
    return result instanceof Uint8Array ? Array.from(result) : result;
  });
  async function mount() {
    await page.evaluate(() => {
      window.botkins = {};
      window.neu = async request => {
        if (request.pcm) request.pcm = Array.from(request.pcm);
        const result = await window.requestNeu(request);
        return Array.isArray(result) ? Uint8Array.from(result) : result;
      };
    });
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.locator("summary").click();
  }
  await mount();
  page.setDefaultTimeout(model ? 95000 : 12000);
  const click = name => page.getByRole("button", { name, exact: true }).click();
  async function install(folder) {
    selected = folder;
    await page.getByLabel(/Trusted SHA-256/).fill(digest);
    await click("Import model");
    await page.getByRole("combobox", { name: "Language", exact: true }).waitFor();
  }
  if (model) await install(base);
  else {
    await page.getByLabel("Download options").selectOption("base-ja");
    await click("Download 4 MB");
    await page.getByText("Downloading 50%").waitFor();
    await click("Cancel and start over");
    await click("Download 4 MB");
    await page.getByText(/Download failed/).waitFor();
    assert.equal(attempts, 2);
  }
  assert.equal(await page.getByRole("checkbox").count(), 0);
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
  await page.getByLabel("Built-in voices").selectOption("preset:haruka");
  await click("Preview synthetic voice");
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("en");
  assert.equal(await page.getByRole("status").textContent(), "");
  if (fromRelease) {
    await page.getByLabel("Download options").selectOption("base-ja-encoder");
    await click("Download 236 MB");
    await page.getByText("Model verified and installed.").waitFor({ timeout: 650000 });
    await page.getByRole("checkbox").waitFor();
  } else if (model) {
    await install(model);
    await page.getByRole("checkbox").waitFor();
  } else writeFileSync(join(temp, "model/neutts-voice-encoder-q8_0.gguf"), "");
  await page.reload();
  await mount();
  assert.equal(await page.locator("input[type=file]").count(), 0);
  await page.getByRole("checkbox").check();
  await page.getByLabel("Import voice recording").setInputFiles(wav);
  await page.waitForFunction(() => /quick brown fox/i.test(document.querySelector("textarea")?.value));
  await page.locator("textarea").fill("The quick brown fox jumps over the lazy dog.");
  await page.getByLabel("Voice name").fill("Synthetic");
  assert.equal(await page.getByText("Save and select").isDisabled(), true);
  await click("Preview new synthetic voice");
  await click("Save and select");
  await click("Preview synthetic voice");
  page.on("dialog", dialog => dialog.accept());
  await click("Delete");
  await page.getByText("Delete", { exact: true }).waitFor({ state: "detached" });
  await click("Use configured provider");
  console.log("Preset without encoder, consent, synthetic WAV import, local ASR, preview, save, playback and deletion passed");
} finally {
  sender.emit("destroyed");
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}
