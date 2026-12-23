// "Don't allow" for AI sharing while a live voice call is open: the audio goes straight from this window to the
// provider, so it is the window that has to close the microphone. The computer says "ended" with the reason; here a
// real page holds the call, with the browser's test microphone and a stand-in provider that counts what it hears.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { AI_OFF_HERE } from "../desktop/link/ai-sharing.mjs";

const source = (path) => fileURLToPath(new URL("../" + path, import.meta.url));

test("a call that the computer ends closes the microphone and the connection, and says why", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: { loader: "ts", resolveDir: source("src"), contents: `import { startLive } from "./voice"; import { useLive } from "./voice"; import { createRoot } from "react-dom/client"; import { createElement } from "react";
      const Watch = () => { window.live = useLive(); return null; };
      createRoot(document.getElementById("app")!).render(createElement(Watch));
      window.startLive = startLive;` },
    bundle: true, write: false, outdir: "out", loader: { ".wav": "dataurl" }, define: { "import.meta.env.DEV": "false" },
  });
  const script = outputFiles.find((file) => file.path.endsWith(".js")).text;
  const server = createServer((request, response) => {
    if (request.url === "/pcm-capture.js") response.setHeader("content-type", "text/javascript").end(readFileSync(source("public/pcm-capture.js")));
    else if (request.url === "/page.js") response.setHeader("content-type", "text/javascript").end(script);
    else response.setHeader("content-type", "text/html").end("<!doctype html><main id=app></main>");
  });
  const provider = { heard: 0, last: 0, closed: 0 };
  new WebSocketServer({ server }).on("connection", (socket) => {
    socket.on("message", (data) => {
      if (!("user_audio_chunk" in JSON.parse(String(data)))) return;
      provider.heard++;
      provider.last = Date.now();
    });
    socket.on("close", () => (provider.closed = Date.now()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--allow-loopback-in-peer-connection", "--disable-features=WebRtcHideLocalIpsWithMdns"] });
  t.after(() => browser.close());
  const origin = "127.0.0.1:" + server.address().port;

  for (const kind of ["elevenlabs", "openai"]) {
    await t.test(kind === "openai" ? "over WebRTC" : "over a socket", async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto("http://" + origin + "/");
      await page.evaluate((origin) => {
        const listeners = new Set();
        window.tell = (event) => listeners.forEach((listener) => listener(event));
        window.told = [];
        const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async (wanted) => (window.mic = await real(wanted));
        window.botkins = {
          beginLiveVoice: async () => ({ handle: "handle" }),
          onLiveVoice: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
          liveVoiceTranscript: async () => {},
          endLiveVoice: async (id) => void window.told.push(id),
          startLiveVoice: async (_chat, { prepare, sdp } = {}) => {
            if (prepare) return;
            if (!sdp) return { id: "call", provider: "elevenlabs", kind: "elevenlabs-ws", url: "ws://" + origin + "/live", init: { type: "init" }, input: { sampleRate: 16000 }, output: { sampleRate: 16000 } };
            // The provider's end of the call: it answers the offer and takes the sound.
            const peer = (window.peer = new RTCPeerConnection());
            await peer.setRemoteDescription({ type: "offer", sdp });
            await peer.setLocalDescription(await peer.createAnswer());
            await new Promise((resolve) => (setTimeout(resolve, 1000), peer.addEventListener("icegatheringstatechange", () => peer.iceGatheringState === "complete" && resolve())));
            return { id: "call", provider: "openai", kind: "webrtc", sdp: peer.localDescription.sdp };
          },
        };
        window.received = async () => !window.peer ? 0 : [...(await window.peer.getStats()).values()].filter((entry) => entry.type === "inbound-rtp").reduce((sum, entry) => sum + entry.bytesReceived, 0);
      }, origin);
      await page.addScriptTag({ url: "/page.js" });
      const heard = () => (kind === "openai" ? page.evaluate(() => window.received()) : provider.heard);
      const until = async (what, holds) => {
        for (let i = 0; i < 100; i++) {
          if (await holds()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.fail(what + ": " + JSON.stringify(await page.evaluate(() => window.live)));
      };

      await page.evaluate((provider) => window.startLive("chat", provider), kind);
      await until("the provider hears the microphone", async () => (await heard()) > 5);
      assert.equal(await page.evaluate(() => window.live.status), "live");
      // Something about another call, and an end without a reason for the provider's own, leave this one alone.
      await page.evaluate((reason) => window.tell({ sessionId: "another", type: "ended", reason }), AI_OFF_HERE);
      assert.equal(await page.evaluate(() => window.live.status), "live");

      const said = Date.now();
      await page.evaluate((reason) => window.tell({ sessionId: "call", type: "ended", reason }), AI_OFF_HERE);
      assert.deepEqual(await page.evaluate(() => [window.live.status, window.live.error, window.mic.getTracks().map((track) => track.readyState)]), ["error", AI_OFF_HERE, ["ended"]]);
      if (kind === "elevenlabs") await until("the socket closes", () => provider.closed >= said);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const after = await heard();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(await heard(), after, "nothing more is heard");
      assert.ok(Date.now() - said < 5000);
      if (kind === "elevenlabs") assert.ok(provider.last - said < 2000);
      assert.deepEqual(await page.evaluate(() => window.told), ["call"], "the computer is told that the call is over here");
      await page.close();
    });
  }
});
