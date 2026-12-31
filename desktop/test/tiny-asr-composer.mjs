// Run from desktop with a local Rust host, ffmpeg with flite and Chromium.
// Uses the real composer hook and shell pipe. No Link, login, chat send or provider.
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

const temp = mkdtempSync(join(tmpdir(), "tiny-composer-"));
const wav = join(temp, "mic.wav");
const sender = new EventEmitter();
const asr = localAsr(hostBinary(), process.env.ASR_PACK_DIR || temp);
let browser;
try {
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "flite=text='the quick brown fox jumps over the lazy dog':voice=slt", "-af", "adelay=700:all=1,apad=pad_dur=60", "-ar", "48000", wav]);
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import { useComposerVoice } from "./src/ComposerVoice";
      import { useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      function Chat() {
        const [draft, change] = useState("");
        const input = useRef(null);
        const { strip, mic } = useComposerVoice({ draft, change, chatId: "test", input });
        return <>{strip}{mic}<textarea ref={input} readOnly value={draft} /></>;
      }
      createRoot(document.body).render(<Chat />);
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
  await page.exposeFunction("tinyAsr", request => asr(sender, request));
  await page.evaluate(() => { window.botkins = {}; localStorage.setItem("botkins.voice.tiny", "en"); });
  await page.addScriptTag({ content: outputFiles[0].text });
  const mic = page.getByRole("button", { name: "Dictate", exact: true });
  await mic.click();
  await page.getByText(/quick brown/i).waitFor({ timeout: 25000 });
  assert.equal(await page.locator("textarea").inputValue(), "");
  await page.getByText(/lazy dog/i).waitFor();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForFunction(() => /the quick brown fox jumps over the lazy dog/i.test(document.querySelector("textarea").value));
  const final = await page.locator("textarea").inputValue();
  assert.match(final, /^the quick brown fox jumps over the lazy dog[.!]?$/i);
  await mic.click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.locator("textarea").inputValue(), final);
  console.log("Partial preview, editable draft insertion and restart/cancel passed", final);
} finally {
  sender.emit("destroyed");
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}
