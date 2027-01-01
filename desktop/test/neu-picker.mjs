// Run from desktop with a local Rust host, ffmpeg with flite and Chromium.
// Uses the real voice picker and shell pipe. No Link, login, chat send or provider.
import { chromium } from "playwright";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
// adapter into disposable app data. Start without either pack or a personal account.
const fromRelease = process.env.NEUTTS_SHARED_TEST === "1";
const packs = fromRelease && localAsr(hostBinary(), join(temp, "TinyASR"));
const bin = process.env.NEUTTS_BIN;
const real = model || fromRelease;
const digest = process.env.NEUTTS_DIGEST;
const base = join(temp, "base");
if (!fromRelease && (model || bin || digest)) assert.ok(model && bin && digest, "Set all three licensed-model test variables");
if (fromRelease) assert.ok(bin, "Set NEUTTS_BIN to the production helper directory");
let selected = base;
const neu = neuService({ bin: bin || temp, root: fromRelease ? join(temp, "NeuTTS") : temp,
  dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [selected] }) },
  safeStorage: {
  isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: bytes => bytes.toString(),
} });
let browser;
try {
  if (fromRelease) {
    assert.equal((await neu(sender, { op: "status" })).ready, false);
    assert.equal((await packs(sender, { op: "check", lang: "en", id: 1 })).installed, false);
    assert.ok(!(await packs(sender, { op: "install", lang: "en", id: 2 })).error, "TinyASR install failed");
    console.log("Installed TinyASR from an empty profile");
  } else if (model) {
    mkdirSync(base);
    for (const file of ["neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf", "SHA256SUMS", "japanese"]) {
      cpSync(join(model, file), join(base, file), { recursive: true });
    }
  } else {
    execFileSync("c++", ["-std=c++20", "-I" + join(src, "runtime/include"), "native/neutts/voice.cpp", "native/neutts/fixture.cpp", "-o", join(temp, "botkins-neutts")]);
    mkdirSync(join(temp, "model"));
    mkdirSync(join(temp, "voices"));
    for (const file of ["verified.json", "neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"])
      writeFileSync(join(temp, "model", file), "");
    cpSync(join(src, "neutts/voices/voices.json"), join(temp, "voices/voices.json"));
  }
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "flite=text='the quick brown fox jumps over the lazy dog':voice=slt", "-af", "adelay=700:all=1,apad=pad_dur=1", "-ar", "48000", wav]);
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { NeuModel } from "./src/NeuVoice";
      import { createRoot } from "react-dom/client";
      createRoot(document.body).render(<NeuModel bots={[{ id: "test", name: "First" }, { id: "other", name: "Second" }]} />);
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
    if (packs) return packs(sender, request);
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
  let chunks = 0;
  await page.exposeFunction("requestNeu", async request => {
    if (request.pcm) request.pcm = Uint8Array.from(request.pcm);
    const result = await neu(sender, request);
    if (request.op === "next" && result?.length) chunks++;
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
    await page.locator("summary").filter({ hasText: "NeuTTS" }).click();
    if (await page.evaluate(() => location.hash === "#other")) await page.getByRole("combobox", { name: "Bot", exact: true }).selectOption("other");
  }
  await mount();
  page.setDefaultTimeout(real ? 95000 : 12000);
  const click = name => page.getByRole("button", { name, exact: true }).click();
  async function install(folder) {
    selected = folder;
    const digestInput = page.getByLabel(/Trusted SHA-256/);
    if (!await digestInput.isVisible()) await page.getByText("Advanced model options").click();
    await digestInput.fill(digest);
    await click("Import model");
    await page.getByLabel("Built-in voices").waitFor();
  }
  async function download(option) {
    assert.equal(await page.getByLabel(/Trusted SHA-256/).isVisible(), false);
    if (option === "base-ja") await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
    if (option === "base-ja-encoder") await click("Create a synthetic voice");
    await page.getByRole("button", { name: /^Download [0-9]+ MB$/ }).click();
    await page.getByText(/Model verified and installed|Download failed/).waitFor({ timeout: 650000 });
    assert.equal(await page.getByRole("status").textContent(), "Model verified and installed.");
    console.log("Installed", option);
  }
  async function preview() {
    chunks = 0;
    await click("Preview synthetic voice");
    await page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(b => b.textContent === "Preview synthetic voice" && !b.disabled));
    assert.equal(await page.getByRole("status").textContent(), "");
    if (fromRelease) assert.ok(chunks > 1, "Expected streaming PCM");
  }
  if (fromRelease) {
    await page.getByRole("button", { name: /^Download [0-9]+ MB$/ }).click();
    await page.getByText(/^Downloading/).waitFor();
    await click("Cancel and start over");
    assert.equal((await neu(sender, { op: "status" })).ready, false);
    await download("base");
    assert.equal(existsSync(join(temp, "NeuTTS/model/japanese/sys.dic")), false);
    assert.equal(await page.getByRole("checkbox").count(), 0);
    await page.getByLabel("Built-in voices").selectOption("preset:arthur");
    await preview();
    assert.equal(await page.evaluate(() => localStorage.getItem("botkins.device.neutts.v1.test")), null);
    await click("Save");
    assert.equal(await page.evaluate(() => localStorage.getItem("botkins.device.neutts.v1.test")), "preset:arthur");
    await download("base-ja");
    assert.equal(existsSync(join(temp, "NeuTTS/model/neutts-voice-encoder-q8_0.gguf")), false);
  } else if (model) await install(base);
  else {
    await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
    await click("Download 4 MB");
    await page.getByText("Downloading 50%").waitFor();
    await click("Cancel and start over");
    await click("Download 4 MB");
    await page.getByText(/Download failed/).waitFor();
    assert.equal(attempts, 2);
    mkdirSync(join(temp, "model/japanese"));
    for (const name of ["char.bin","matrix.bin","sys.dic","unk.dic","left-id.def","right-id.def","pos-id.def","rewrite.def","COPYING"])
      writeFileSync(join(temp, "model/japanese", name), "");
    await page.reload(); await mount();
  }
  assert.equal(await page.getByRole("checkbox").count(), 0);
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("ja");
  await page.getByLabel("Built-in voices").selectOption("preset:haruka");
  await preview();
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption("en");
  assert.equal(await page.getByRole("status").textContent(), "");
  if (fromRelease) {
    await download("base-ja-encoder");
    await page.getByRole("checkbox").waitFor();
  } else if (model) {
    await install(model);
  } else writeFileSync(join(temp, "model/neutts-voice-encoder-q8_0.gguf"), "");
  await page.reload();
  if (fromRelease) await page.context().setOffline(true);
  await mount();
  assert.equal(await page.locator("input[type=file]").count(), 0);
  await click("Create a synthetic voice");
  await page.getByRole("checkbox").check();
  await page.evaluate(() => {
    window.micCalls = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      window.micCalls++;
      throw new Error("Microphone unavailable");
    };
  });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"), page.getByLabel("Import voice recording").click(),
  ]);
  await chooser.setFiles(wav);
  await page.waitForFunction(() => /quick brown fox/i.test(document.querySelector("textarea")?.value));
  assert.equal(await page.evaluate(() => window.micCalls), 0);
  console.log("File chooser and local transcription passed with microphone access disabled");
  await page.locator("textarea").fill("The quick brown fox jumps over the lazy dog.");
  await page.getByLabel("Voice name").fill("Synthetic");
  assert.equal(await page.getByText("Save and select").isDisabled(), true);
  await click("Preview new synthetic voice");
  await click("Save and select");
  await preview();
  if (fromRelease) {
    const id = await page.getByLabel("My voices").inputValue();
    assert.match(id, /^[a-f0-9-]{36}$/);
    await page.context().setOffline(false);
    await page.goto("https://composer.test/second#other");
    await page.context().setOffline(true);
    await mount();
    assert.equal(await page.getByLabel("My voices").inputValue(), "");
    await page.getByLabel("My voices").selectOption(id);
    await click("Save");
    await preview();
    console.log("Reopened saved voice and streamed it on a second bot");
  }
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
