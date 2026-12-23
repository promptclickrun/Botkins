// Turning AI sharing off ends an open live voice call (src/voice.ts, useLiveConsent): the microphone and the
// connection to the provider close at once. And a result that comes during the call is said when nobody speaks
// ("voice-call-v1"). Real call code in Chromium, with a stand-in microphone and provider.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

test("live voice in the window: Don't allow ends it, and an update waits for silence", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium not installed");
  const { outputFiles } = await build({
    stdin: { resolveDir: `${import.meta.dirname}/../src`, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { startLive, useLive, useLiveConsent } from "./voice";
      function App({ choice }) {
        useLiveConsent(choice);
        const call = useLive();
        return <output>{call ? call.status : "none"}</output>;
      }
      const root = createRoot(document.querySelector("main"));
      window.choose = (choice) => root.render(<App choice={choice} />);
      window.start = () => startLive("chat", "elevenlabs");
    ` },
    bundle: true, write: false, format: "iife", jsx: "automatic", loader: { ".wav": "dataurl" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
  });
  const browser = await chromium.launch({ executablePath, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
  t.after(() => browser.close());

  // Served for real: the browser loads the microphone's worklet itself.
  const worklet = readFileSync(`${import.meta.dirname}/../public/pcm-capture.js`, "utf8");
  const server = createServer((request, response) => {
    const script = request.url === "/pcm-capture.js";
    response.setHeader("content-type", script ? "text/javascript" : "text/html").end(script ? worklet : "<main></main>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}/`;

  const open = async () => {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const sockets = { open: 0, closed: 0, audio: 0 };
    const provider = { told: [] };
    await page.routeWebSocket("wss://voice.test/", (socket) => {
      sockets.open++;
      provider.send = (message) => socket.send(JSON.stringify(message));
      socket.onMessage((message) => { if (String(message).includes("user_message")) provider.told.push({ at: Date.now(), text: JSON.parse(message).text }); if (String(message).includes("user_audio_chunk")) sockets.audio++; });
      socket.onClose(() => sockets.closed++);
    });
    await page.goto(origin);
    await page.evaluate(() => {
      window.tracks = [];
      window.ended = [];
      window.written = [];
      const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (what) => {
        const stream = await ask(what);
        window.tracks.push(...stream.getTracks());
        return stream;
      };
      const session = { id: "live-1", kind: "elevenlabs-ws", url: "wss://voice.test/", input: { sampleRate: 16000 }, output: { sampleRate: 16000 }, init: {} };
      const calls = {
        beginLiveVoice: async () => ({ handle: "h" }),
        startLiveVoice: () => new Promise((resolve) => { window.answer = () => resolve(session); }),
        onLiveVoice: (listener) => { window.host = listener; return () => {}; },
        liveVoiceTranscript: async (...args) => void window.written.push(args),
        endLiveVoice: async (id) => void window.ended.push(id),
      };
      window.botkins = new Proxy(calls, { get: (own, name) => own[name] ?? (String(name).startsWith("on") ? () => () => {} : async () => undefined) });
    });
    await page.addScriptTag({ content: outputFiles[0].text });
    const status = (text) => page.locator("output", { hasText: new RegExp("^" + text + "$") }).waitFor();
    await page.evaluate(() => window.choose("allow"));
    await status("none");
    await page.evaluate(() => window.start());
    await page.waitForFunction(() => window.answer && window.tracks.length === 1);
    return { page, status, sockets, provider, mic: () => page.evaluate(() => window.tracks.map((track) => track.readyState)) };
  };

  await t.test("a call that is on", async () => {
    const { page, status, sockets, mic } = await open();
    await page.evaluate(() => window.answer());
    await status("live");
    const deadline = Date.now() + 10_000;
    while (!sockets.audio && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(sockets.audio > 0, "the microphone is being sent");
    await page.evaluate(() => window.choose("allow"));
    await status("live");
    assert.deepEqual(await mic(), ["live"]);
    await page.evaluate(() => window.choose("deny"));
    await status("none");
    assert.deepEqual(await mic(), ["ended"]);
    await page.waitForFunction(() => window.ended.includes("live-1"));
    const sent = sockets.audio;
    await page.waitForTimeout(300);
    assert.deepEqual(sockets, { open: 1, closed: 1, audio: sent }, "closed, and nothing more is sent");
    await page.close();
  });

  await t.test("the bot's result waits for the voice, is said once, and is written down as the reading of that reply", async () => {
    const { page, status, provider } = await open();
    await page.evaluate(() => window.answer());
    await status("live");
    await page.waitForFunction(() => window.host);
    // Two seconds of the voice's own sound, and the result comes in the middle of it.
    const sound = Buffer.alloc(16_000 * 2 * 2);
    for (let i = 0; i < sound.length / 2; i++) sound.writeInt16LE(Math.round(12_000 * Math.sin(i / 6)), i * 2);
    const began = Date.now();
    provider.send({ type: "audio", audio_event: { audio_base_64: sound.toString("base64"), event_id: 1 } });
    await page.waitForTimeout(400);
    await page.evaluate(() => window.host({ sessionId: "live-1", type: "say", text: "[Botkins update] Pip has finished.", runId: "run-7" }));
    const deadline = Date.now() + 20_000;
    while (!provider.told.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(provider.told[0]?.text, "[Botkins update] Pip has finished.");
    assert.ok(provider.told[0].at - began >= 2000, "not over the voice: after " + (provider.told[0].at - began) + " ms");
    provider.send({ type: "user_transcript", user_transcription_event: { event_id: 2, user_transcript: "[Botkins update] Pip has finished." } });
    provider.send({ type: "agent_response", agent_response_event: { agent_response: "It is done." } });
    await page.waitForFunction(() => window.written.length);
    const written = await page.evaluate(() => window.written);
    assert.ok(written.every(([, text]) => !text.includes("Botkins update")), "never as the person's words");
    assert.equal(written.find(([, text]) => text.includes("It is done."))[3].runId, "run-7");
    assert.equal(provider.told.length, 1);
    await page.close();
  });

  await t.test("a call that is still starting", async () => {
    const { page, status, sockets, mic } = await open();
    await page.evaluate(() => window.choose("deny"));
    await status("none");
    assert.deepEqual(await mic(), ["ended"]);
    await page.evaluate(() => window.answer());
    // The provider's answer came too late: the session is given back and nothing connects.
    await page.waitForFunction(() => window.ended.includes("live-1"));
    assert.deepEqual(sockets, { open: 0, closed: 0, audio: 0 });
    await page.close();
  });
});
