// Run from desktop with a local Rust host, ffmpeg with flite and Chromium.
// Uses the real composer hook and shell pipe. No Link, login, chat send or provider.
import { chromium } from "playwright";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { localAsr } from "../desktop/shell/tiny-asr.mjs";
import { hostBinary } from "../desktop/shell/host-process.mjs";

const temp = mkdtempSync(join(tmpdir(), "tiny-composer-"));
const wav = join(temp, "mic.wav");
const sender = new EventEmitter();
const acquire = process.env.TINY_ASR_DOWNLOAD_TEST === "1";
const asr = localAsr(hostBinary(), acquire ? temp : process.env.ASR_PACK_DIR || temp);
const server = createServer((req, res) => {
  if (req.url === "/pcm-capture.js") {
    res.setHeader("Content-Type", "application/javascript");
    return res.end(readFileSync("public/pcm-capture.js"));
  }
  res.setHeader("Content-Type", "text/html");
  res.end("<body></body>");
});
let browser;
try {
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "flite=text='the quick brown fox jumps over the lazy dog':voice=slt", "-af", "adelay=700:all=1,apad=pad_dur=60", "-ar", "48000", wav]);
  const { outputFiles } = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      ${acquire ? 'import { TinySettings } from "./src/TinySettings";' : ""}
      import { useTinyTalk } from "./src/TinyTalk";
      import { useComposerVoice } from "./src/ComposerVoice";
      import { useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      function Chat() {
        const [draft, change] = useState("");
        const input = useRef(null);
        const { strip, mic } = useComposerVoice({ draft, change, chatId: "test", input });
        const [feed, set] = useState({ target: "test", allowed: true, chat: "test", bot: "test-bot", lines: [], busy: false, waiting: false, stream: "", updates: true });
        window.update = set;
        const talk = useTinyTalk(feed);
        return <>{talk.strip}{strip}{mic}<textarea ref={input} readOnly value={draft} /></>;
      }
      createRoot(document.body).render(<>{${acquire ? "!localStorage.getItem('setupDone') && <TinySettings />" : "null"}}<Chat /></>);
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
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await page.goto("http://127.0.0.1:" + server.address().port);
  const finalized = [];
  await page.exposeFunction("tinyAsr", async request => {
    const result = await asr(sender, request);
    if (request.op === "finish") finalized.push(result.text);
    return result;
  });
  await page.evaluate(acquire => { window.botkins = {}; if (!acquire) localStorage.setItem("botkins.voice.tiny", "en"); }, acquire);
  await page.addScriptTag({ content: outputFiles[0].text });
  if (acquire) {
    const file = join(temp, "en-es-it-pt.tzf.gz");
    for (const step of ["fresh", "repair"]) {
      assert.equal(existsSync(file), false);
      await page.locator("summary").filter({ hasText: "TinyASR" }).click();
      await page.getByRole("button", { name: "Download", exact: true }).click();
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText("Ready for offline dictation.").waitFor({ timeout: 310000 });
      assert.ok(existsSync(file));
      assert.equal(await page.evaluate(() => localStorage.getItem("botkins.voice.tiny")), "en");
      console.log("TinyASR", step, "passed");
      if (step === "fresh") {
        rmSync(file);
        await page.reload();
        await page.evaluate(() => { window.botkins = {}; });
        await page.addScriptTag({ content: outputFiles[0].text });
      }
    }
  }
  if (acquire) {
    await page.evaluate(() => localStorage.setItem("setupDone", "yes"));
    await page.reload();
    await page.evaluate(() => { window.botkins = {}; });
    await page.addScriptTag({ content: outputFiles[0].text });
  }
  const mic = page.getByRole("button", { name: "Dictate", exact: true });
  await mic.click();
  await page.getByText(/quick/i).waitFor({ timeout: 25000 });
  assert.equal(await page.locator("textarea").inputValue(), "");
  await page.getByText(/dog/i).waitFor();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForFunction(() => /dog/i.test(document.querySelector("textarea").value));
  const final = await page.locator("textarea").inputValue();
  assert.match(final, /quick.*fox.*dog/i);
  assert.deepEqual(finalized, [final]);
  await mic.click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(await page.locator("textarea").inputValue(), final);
  console.log("Partial preview, editable draft insertion and restart/cancel passed", final);
  for (const updates of [false, true]) {
    await page.reload();
    await page.evaluate(updates => {
      localStorage.setItem("botkins.voice.updates", updates ? "yes" : "");
      window.sent = [];
      window.spoken = [];
      window.botkins = {
        async send(id, words, options) {
          window.sent.push([id, words]);
          const user = { role: "user", runId: "current", text: words, ...options };
          window.update(f => ({ ...f, busy: true, run: "current", stream: "Checking.", lines: [user] }));
          setTimeout(() => window.update(f => ({ ...f, busy: false, stream: "", lines: [user,
            { role: "assistant", runId: "previous", text: "Replay." },
            { role: "tool", runId: "current", text: "Private." },
            { role: "assistant", runId: "current", interim: true, text: "Checking." },
            { role: "assistant", runId: "current", text: "All done." },
          ] })), 150);
        },
        async voiceSettings() { return { ready: true, tts: { provider: "device" } }; },
        async speak(text, { botId }) {
          window.spoken.push([text, botId]);
          return { parts: [] };
        },
      };
    }, updates);
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.getByRole("button", { name: "Start Talk" }).click();
    await page.getByText(/quick/i).waitFor();
    await page.waitForFunction(() => window.spoken.some(([line]) => line === "All done."));
    await page.getByText("Listening…", { exact: true }).waitFor();
    await page.getByRole("button", { name: "End Talk" }).click();
    const [sent, spoken] = await page.evaluate(() => [window.sent, window.spoken]);
    assert.equal(finalized.length, updates ? 3 : 2);
    assert.match(finalized.at(-1), /quick.*fox.*dog/i);
    assert.deepEqual(sent, [["test", finalized.at(-1)]]);
    assert.deepEqual(spoken, [...(updates ? [["Checking.", "test-bot"]] : []), ["All done.", "test-bot"]]);
    console.log("VAD, one final submission, isolated speech and restart passed", { updates, sent });
  }
} finally {
  server.close();
  sender.emit("destroyed");
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}
