// Voice (settings, keys, speech services, live voice, local models) and the screen a phone sees.
//
// Nothing here plays a sound, opens a microphone or touches a screen: the speech services are a
// server of the scenario's own on this computer, and both hosts run with no window, where there is
// no screen to take. Keys are made-up words. A provider whose address can't be set (ElevenLabs,
// Gemini) is never asked for anything.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { wavFromPcm } from "../../../../desktop/desktop/link/voice.mjs";
import { memberPhone, own, ownerPhone, scene } from "../team-lib.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
/** Audio as either host answers it (base64, or bytes that went over a pipe as an object). */
const audioOf = (value) => {
  const bytes = typeof value === "string" ? Buffer.from(value, "base64") : Buffer.from(Object.values(value?.data ?? value ?? {}));
  return { bytes: bytes.length, sha: digest(bytes) };
};

const pcm = (seconds, level) => {
  const out = Buffer.alloc(Math.floor(seconds * 16000) * 2);
  for (let i = 0; i < out.length / 2; i++) out.writeInt16LE(Math.round(level * Math.sin(i / 5)), i * 2);
  return out;
};
const SPEECH = wavFromPcm(pcm(0.5, 8000), 16000).toString("base64");
const SILENCE = wavFromPcm(pcm(0.5, 0), 16000).toString("base64");
const TAP = wavFromPcm(pcm(0.1, 8000), 16000).toString("base64");
const MP3 = Buffer.concat([Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"), Buffer.alloc(64, 1)]);
const WAV = wavFromPcm(pcm(0.05, 100), 16000);
const OFFER = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=made up offer\r\nt=0 0\r\n";

/**
 * A speech service on this computer. What it was asked is kept; `mood` says how it answers:
 * "" as it should, or one of the ways below it can fail.
 */
async function speechServer() {
  const asked = [];
  const sockets = new Set();
  const said = { mood: "" };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const type = req.headers["content-type"] ?? "";
    const headers = {};
    for (const name of ["authorization", "api-key", "ocp-apim-subscription-key", "xi-api-key", "x-microsoft-outputformat", "accept"])
      if (req.headers[name] && !(name === "accept" && req.headers[name] === "*/*")) headers[name] = req.headers[name];
    if (/botkins/i.test(req.headers["user-agent"] ?? "")) headers["user-agent"] = req.headers["user-agent"];
    const entry = { method: req.method, url: req.url, headers, type: type.replace(/;\s*boundary=.*$/, "") };
    if (type.startsWith("multipart/")) {
      entry.form = [];
      for (const [name, value] of (await new Response(body, { headers: { "content-type": type } }).formData()).entries())
        entry.form.push(typeof value === "string" ? [name, parsed(value)] : [name, { file: value.name, type: value.type, bytes: value.size, sha: digest(Buffer.from(await value.arrayBuffer())) }]);
    } else if (body.length) entry.body = type.includes("json") ? parsed(body.toString()) : body.toString();
    asked.push(entry);

    const mood = said.mood;
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const audio = (bytes) => res.writeHead(200, { "content-type": "audio/mpeg" }).end(bytes);
    const path = req.url.split("?")[0];
    if (mood === "401") return json(401, { error: { message: "Incorrect API key provided: sk-made-up-0123456789012345678901234567890123456789abc.\nTry ek_madeupsecretmadeupsecret or AAAAAAAAAABBBBBBBBBBCCCCCCCCCCDDDDDDDDDDEEEEEEEEEE." } });
    if (mood === "429") return json(429, { error: { message: "Rate limit reached for requests" } });
    if (mood === "500") return res.writeHead(500, { "content-type": "text/html" }).end("<html><body>oops</body></html>");
    if (mood === "bare") return json(400, {});
    if (mood === "detail") return json(422, { detail: { message: "That voice does not exist." } });
    if (mood === "message") return json(400, { message: "Bad things.   " + "word ".repeat(100) });
    if (mood === "nonjson") return res.writeHead(200, { "content-type": "text/plain" }).end("not json");
    if (mood === "gone") return req.socket.destroy();
    if (mood === "deployment") return json(404, { error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } });
    if (mood === "operation") return json(400, { error: { code: "OperationNotSupported", message: "The realtime operation does not work with the specified model, x." } });
    if (mood === "apimissing") return json(404, { error: { message: "API Not Found" } });

    if (path.endsWith("/audio/transcriptions")) return json(200, mood === "notext" ? { words: [] } : { text: "  Hello there.  " });
    if (path.endsWith("/speechtotext/transcriptions:transcribe"))
      return json(200, mood === "notext" ? { phrases: [] } : mood === "phrases" ? { phrases: [{ text: "One." }, { nope: 1 }, { text: "Two." }] } : { combinedPhrases: [{ text: "Azure heard this." }] });
    if (path.endsWith("/audio/speech") || path.endsWith("/cognitiveservices/v1")) {
      if (mood === "empty") return audio(Buffer.alloc(0));
      if (mood === "ogg") return audio(Buffer.from("OggS made up sound"));
      const wants = parsed(body.toString())?.response_format;
      return audio(wants === "wav" || /riff/i.test(req.headers["x-microsoft-outputformat"] ?? "") ? WAV : MP3);
    }
    if (path.endsWith("/audio/voices")) return mood === "novoices" ? json(404, {}) : json(200, { voices: ["v-one", { id: "v-two", name: "Voice  Two" }, { voice_id: "v-three" }, { name: "v-four" }, 7] });
    if (path.endsWith("/models")) return json(200, mood === "nolist" ? { nothing: true } : { data: [{ id: "m-one" }, { id: "m-two" }, { nope: 1 }] });
    if (path.endsWith("/cognitiveservices/voices/list"))
      return json(200, [{ ShortName: "en-US-AriaNeural", DisplayName: "Aria", Gender: "Female", Locale: "en-US" }, { ShortName: "en-US-Grant:MAI-Voice-1", DisplayName: "Grant", Locale: "en-US" }, { ShortName: "de-DE-Klaus:MAI-Voice-1", LocalName: "Klaus" }, { nope: true }]);
    if (path.endsWith("/realtime/calls")) {
      if (mood === "badsdp") return res.writeHead(200, { "content-type": "application/sdp" }).end("nope");
      return res.writeHead(201, { "content-type": "application/sdp", ...(mood !== "noloc" && { location: "/v1/realtime/calls/rtc_abc123?x=1" }) }).end("v=0\r\no=- 2 2 IN IP4 0.0.0.0\r\ns=made up answer\r\n");
    }
    if (path.endsWith("/realtime/client_secrets")) return json(200, mood === "nosecret" ? { value: 4 } : { value: "ek_made_up", expires_at: 1900000000 });
    json(404, { error: { message: "No route " + path } });
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    asked,
    said,
    url: "http://127.0.0.1:" + server.address().port,
    close: () => (sockets.forEach((socket) => socket.destroy()), new Promise((done) => server.close(done))),
  };
}

/** A scenario with a speech service of its own. */
const served = (run) =>
  scene(async (h) => {
    const server = await speechServer();
    h.server = server;
    /** Keeps what the service was asked since the last time. */
    h.kept = (label) => h.keep("asked " + label, server.asked.splice(0));
    h.mood = (mood) => (server.said.mood = mood);
    try {
      await run(h);
    } finally {
      await server.close();
    }
  });

/** The saved voice settings, as they are on disk. */
const onDisk = (h, label) => {
  const file = join(h.host.root, "data/link/voice.json");
  try {
    h.keep(label, { mode: (statSync(file).mode & 0o777).toString(8), content: parsed(readFileSync(file, "utf8")) });
  } catch (error) {
    h.keep(label, error.code);
  }
};

/** A window call whose answer holds audio: the sound is compared by its size and digest. */
async function ownAudio(h, method, ...args) {
  let said;
  try {
    const value = (await h.host.call(method, args)) ?? null;
    if (value?.parts) said = { ok: { ...value, parts: value.parts.map((part) => ({ ...part, audio: audioOf(part.audio) })) } };
    else if (value?.audio) said = { ok: { ...value, audio: audioOf(value.audio) } };
    else said = { ok: value };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
  return said.ok;
}
/** Bytes for a window call: the JavaScript host takes bytes, the Rust host takes what its window sends for them. */
const sent = (h, base64) => (h.host.kind === "js" ? { $bytes: base64 } : base64);

/** A phone's presence key, as it keeps one behind Face ID. */
const presence = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    key: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    sign: (text) => sign("sha256", Buffer.from(text), privateKey).toString("base64url"),
  };
};
const grantMessage = (serverId, deviceId, level, ticket) => JSON.stringify(["botkins-screen-grant-v1", serverId, deviceId, level, ticket]);
/** A ticket is random on each host: what is compared is that there is one. */
async function begin(h, phone, level) {
  let said;
  try {
    said = { ok: await phone.raw("link.screen.grant.begin", level) };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep(phone.name + " begin " + String(level), said.ok ? { ok: { ticket: /^[A-Za-z0-9_-]{43}$/.test(said.ok.ticket), expiresAt: said.ok.expiresAt, keys: Object.keys(said.ok).sort() } } : said);
  return said.ok?.ticket;
}

/** The voice part once it has stopped changing: it is sent a moment after what changed it. */
async function voicePart(h) {
  for (let last = "", still = 0; still < 3; await h.sleep(150)) {
    const now = JSON.stringify(h.parts.voice);
    still = now && now === last ? still + 1 : 0;
    last = now;
  }
  h.keep("part voice", h.parts.voice);
}

/** A bot and its chat, as both hosts make them. */
async function robin(h) {
  const bot = await h.raw("addBot", { name: "Robin", role: "Helps", instructions: "You help." });
  const id = bot?.botId ?? bot?.id ?? bot;
  await h.until(() => h.parts.bots.some((b) => b.id === id) && h.parts.chats?.some((c) => c.botId === id), "Robin");
  return { bot: h.parts.bots.find((b) => b.id === id), chat: h.parts.chats.find((c) => c.botId === id) };
}

/** A chat's messages, with the ids of live sessions that each host made up named alike. */
const spoken = (messages) => JSON.parse(JSON.stringify(messages).replace(/live-[A-Za-z0-9_-]{12}:/g, "live-…:"));

const screenPart = (h) => h.keep("part host", { host: h.parts.host, capabilities: h.parts.meta.capabilities.filter((c) => /screen|voice|live|stt|speech/.test(c)).sort() });

/** Lets the held turn of the call scene answer. Each host is run by itself, so one is held at a time. */
let finish;

export default [
  {
    name: "voice settings and keys",
    host: { env: { BOTKINS_KEY_SOURCE: "none" } },
    run: scene(async (h) => {
      await voicePart(h);
      await own(h, "voiceSettings");
      onDisk(h, "nothing saved yet");
      const set = (patch) => h.try("link.voice.set", ...(patch === undefined ? [] : [patch]));
      for (const patch of [undefined, null, "x", 4, [], {}]) await set(patch);
      onDisk(h, "after an empty change");
      await set({ stt: { provider: "openai" } });
      await voicePart(h);
      for (const stt of [null, "openai", { provider: "nobody" }, { provider: "gemini" }, { provider: null }, { model: "x".repeat(201) }, { model: 4 }, { model: "bad\nname" }, { language: "x".repeat(21) }, { language: "de!" }, { model: "whisper-1", language: "de-DE" }, { model: "", language: null }, { model: "  gpt-transcribe  " }])
        await set({ stt });
      for (const tts of [null, { provider: "gemini", voice: "Kore", model: "gemini-tts" }, { provider: "openai" }, { voice: "coral", speed: 1.555, auto: true }, { speed: 3 }, { speed: 0.4 }, { speed: "fast" }, { speed: null }, { auto: "yes" }, { auto: null }, { voice: null }, { voice: "x".repeat(201) }])
        await set({ tts });
      for (const live of [null, { provider: "nobody" }, { provider: "custom" }, { provider: "openai", model: "gpt-realtime-2.1", voice: "marin" }, { provider: "azure", model: "has spaces" }, { provider: "azure", model: "x".repeat(65) }, { provider: "codex" }, { provider: "elevenlabs" }, { provider: null, voice: "left over" }, {}])
        await set({ live });
      for (const working of [null, "off", { level: "loud" }, { level: "off" }, { level: null }, { level: "subtle" }, {}]) await set({ working });
      for (const providers of [null, "x", { nobody: 4 }, { openai: 4 }, { azure: "x" }, { openai: null }, { openai: { baseUrl: "ftp://example.test" } }, { openai: { baseUrl: "http://example.test/v1" } }, { openai: { baseUrl: "not an address" } }, { openai: { baseUrl: "https://user:pass@example.test/v1" } }, { openai: { baseUrl: "https://example.test/v1?key=1" } }, { openai: { baseUrl: "https://example.test/v1#frag" } }, { openai: { baseUrl: 4 } }, { openai: { baseUrl: "x".repeat(600) } }, { openai: { baseUrl: "https://example.test/v1///" } }, { openai: { baseUrl: "" } }, { openai: {} }, { openai: { baseUrl: "http://127.0.0.1:9/v1" } }, { openai: { baseUrl: "http://[::1]:9/v1" } }, { openai: { baseUrl: "http://localhost:9/v1" } }, { openai: { baseUrl: null } }])
        await set({ providers });
      for (const azure of [{ kind: "nope" }, { kind: null }, { endpoint: "http://example.test" }, { endpoint: "https://example.test/" }, { region: "West Europe" }, { region: "westeurope" }, { sttDeployment: "bad name" }, { sttDeployment: "stt-1", ttsDeployment: "tts_1.0", apiVersion: "2025-04-01-preview" }, { apiVersion: "x" }, { kind: "speech" }, { endpoint: "", region: "" }, { sttDeployment: null, ttsDeployment: null, apiVersion: null }, { kind: "openai" }])
        await set({ providers: { azure } });
      for (const elevenlabs of [{ agentId: "bad id" }, { agentId: "agent_123" }, {}, { agentId: null }]) await set({ providers: { elevenlabs } });
      for (const custom of [{ baseUrl: "http://speech.example.test/v1" }, { baseUrl: "nope" }, { baseUrl: null }]) await set({ providers: { custom } });
      // A bad section stops the whole change.
      await set({ stt: { provider: "custom" }, tts: { speed: 9 } });
      await set({ tts: { provider: "openai" }, providers: { openai: { baseUrl: "ftp://x" } } });
      await voicePart(h);
      onDisk(h, "after the settings");

      const key = (...args) => h.try("link.voice.key", ...args);
      await key();
      await key("openai");
      await key("nobody", "sk-made-up-1");
      await key("local", "sk-made-up-1");
      await key("openai", "");
      await key("openai", 4);
      await key("openai", "abc");
      await key("openai", "has space in it");
      await key("openai", "x".repeat(4001));
      await key("openai", "  sk-made-up-openai  ");
      await voicePart(h);
      await key("azure", "made-up-azure");
      await key("custom", "made-up-custom");
      await key("elevenlabs", "made-up-eleven");
      onDisk(h, "with keys");
      await key("elevenlabs", null);
      await key("elevenlabs", null);
      // A changed address drops the key it was given for.
      await set({ providers: { openai: { baseUrl: "http://127.0.0.1:9/v1" } } });
      await set({ providers: { azure: { endpoint: "http://127.0.0.1:9" } } });
      await set({ providers: { custom: { baseUrl: "http://127.0.0.1:9/v1" } } });
      await voicePart(h);
      await key("openai", "sk-made-up-openai");
      await set({ providers: { openai: { baseUrl: "http://127.0.0.1:9/v1/" } } });
      await voicePart(h);
      await key("openai", null);
      await voicePart(h);

      for (const args of [[], ["openai"], ["openai", 4], ["openai", ""], ["openai", "   "], ["openai", "abc"], ["nobody", "made-up"], ["openai", "x".repeat(4001)], ["openai", null], ["openai", " sk-made-up-window "], ["gemini", null]])
        await own(h, "setVoiceKey", ...args);
      for (const args of [[], [null], ["x"], [{}], [{ tts: { auto: false } }], [{ stt: { provider: "device" }, live: { provider: "openai" } }]]) await own(h, "setVoice", ...args);
      await own(h, "voiceSettings");
      await voicePart(h);
      onDisk(h, "at the end");
      h.keep("a key in the parts", /made-up/.test(JSON.stringify(h.parts)));
    }),
  },
  {
    name: "the models and voices of each provider",
    run: served(async (h) => {
      const options = (...args) => h.try("link.voice.options", ...args);
      for (const args of [[], ["x"], ["stt"], ["stt", "nobody"], ["tts", "elevenlabs-no"], ["live", "custom"], ["stt", "gemini"], [4, "openai"]]) await options(...args);
      for (const kind of ["stt", "tts", "live"]) await options(kind, "device");
      for (const [kind, provider] of [["stt", "openai"], ["tts", "openai"], ["live", "openai"], ["tts", "gemini"], ["live", "gemini"], ["live", "codex"], ["stt", "local"], ["tts", "local"], ["stt", "azure"], ["tts", "azure"], ["live", "azure"], ["stt", "elevenlabs"], ["tts", "elevenlabs"], ["live", "elevenlabs"], ["stt", "custom"], ["tts", "custom"]])
        await options(kind, provider);
      await options("live", "azure", "MAI-Realtime-1");
      await options("live", "azure", "");
      await options("live", "azure", "has space");
      await options("live", "azure", 4);
      await options("stt", "openai", 4);

      const set = (patch) => h.try("link.voice.set", patch);
      await set({ providers: { custom: { baseUrl: h.server.url + "/v1" } } });
      await options("stt", "custom");
      await options("tts", "custom");
      h.kept("a custom server without a key");
      await h.try("link.voice.key", "custom", "made-up-custom");
      for (const mood of ["novoices", "nolist", "401", "500", "nonjson", "bare", "gone"]) {
        h.mood(mood);
        // Asked anew each time: a new key makes the kept answer stale.
        await h.try("link.voice.key", "custom", null);
        await h.try("link.voice.key", "custom", "made-up-" + mood);
        await set({ providers: { custom: { baseUrl: h.server.url + "/" + mood + "/v1" } } });
        await h.try("link.voice.key", "custom", "made-up-" + mood);
        await options("tts", "custom");
        h.kept("custom, " + mood);
      }
      h.mood("");
      await set({ providers: { custom: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "custom", "made-up-custom");
      await options("tts", "custom");
      await options("tts", "custom");
      h.kept("custom, asked once");

      await set({ providers: { azure: { kind: "openai", sttDeployment: "my-stt", ttsDeployment: "my-tts" } } });
      await options("stt", "azure");
      await options("tts", "azure");
      await set({ providers: { azure: { kind: "speech", endpoint: h.server.url } } });
      await options("stt", "azure");
      await options("tts", "azure");
      await h.try("link.voice.key", "azure", "made-up-azure");
      await options("tts", "azure");
      await options("tts", "azure", "MAI-Voice-1");
      await options("tts", "azure", "MAI-Voice-2");
      await options("tts", "azure", "other-model");
      await set({ tts: { provider: "azure", model: "MAI-Voice-1" } });
      await options("tts", "azure");
      h.kept("azure speech");

      await own(h, "voiceOptions", "tts", "openai");
      await own(h, "voiceOptions", "tts", "azure", "MAI-Voice-1");
      await own(h, "voiceOptions", "nope", "openai");
      await own(h, "voiceOptions");
    }),
  },
  {
    name: "speech to text through a server on this computer",
    run: served(async (h) => {
      const set = (patch) => h.try("link.voice.set", patch);
      const destination = async (label) => {
        let said;
        try {
          said = await h.raw("link.voice.sttDestination");
        } catch (error) {
          said = { error: error.message };
        }
        // The fingerprint of an address is keyed with a secret of each host.
        h.keep("destination " + label, { ...said, ...(said.target && { target: said.target.replace(/^sha256:[A-Za-z0-9_-]{43}$/, "sha256:…") }) });
        return said;
      };
      const hear = (input) => h.try("link.voice.transcribe", ...(input === undefined ? [] : [input]));
      await destination("with this computer's dictation");
      await hear();
      await hear({ audio: "" });
      await hear({ audio: SPEECH, format: "wav" });
      await set({ stt: { provider: "openai" } });
      await destination("openai");
      await hear({ audio: SPEECH, format: "wav" });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await set({ providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      const first = await destination("this server");
      await destination("asked again");
      h.keep("the same twice", (await h.raw("link.voice.sttDestination")).target === first.target);
      await hear({ audio: SPEECH, format: "wav" });
      await hear({ audio: SPEECH, format: "ogg" });
      await hear({ audio: SPEECH });
      await hear({ audio: SPEECH, format: "m4a", language: "de-DE" });
      await hear({ audio: SPEECH, format: "mp3", language: "bad!" });
      await hear({ audio: SPEECH, format: "webm", language: 4 });
      await hear({ audio: SILENCE, format: "wav" });
      await hear({ audio: TAP, format: "wav" });
      await hear({ audio: Buffer.from("not a wav at all").toString("base64"), format: "wav" });
      await hear({ audio: "!!!", format: "wav" });
      await hear({ audio: Buffer.alloc(6 * 1024 * 1024).toString("base64"), format: "mp3" });
      await hear({ audio: SPEECH, format: "wav", expect: first });
      await hear({ audio: SPEECH, format: "wav", expect: { provider: "openai", target: "sha256:else" } });
      await hear({ audio: SPEECH, format: "wav", expect: null });
      await hear({ audio: SPEECH, format: "wav", expect: "x" });
      h.kept("openai");
      await set({ stt: { model: "whisper-1", language: "fr" } });
      await hear({ audio: SPEECH, format: "wav" });
      await hear({ audio: SPEECH, format: "wav", language: "en-GB" });
      await set({ stt: { model: null } });
      await hear({ audio: SPEECH, format: "wav" });
      h.kept("openai with a model and a language");
      for (const mood of ["401", "429", "500", "bare", "detail", "message", "nonjson", "notext", "gone"]) {
        h.mood(mood);
        await hear({ audio: SPEECH, format: "wav" });
      }
      h.mood("");
      h.kept("openai, failing");

      await set({ stt: { provider: "custom", model: null, language: null } });
      await hear({ audio: SPEECH, format: "wav" });
      await destination("custom without an address");
      await set({ providers: { custom: { baseUrl: h.server.url + "/v1" } } });
      await destination("custom");
      await hear({ audio: SPEECH, format: "wav", language: "de-DE" });
      await h.try("link.voice.key", "custom", "made-up-custom");
      await set({ stt: { model: "my-whisper" } });
      await hear({ audio: SPEECH, format: "mp3" });
      h.mood("401");
      await hear({ audio: SPEECH, format: "wav" });
      h.mood("");
      h.kept("custom");

      await set({ stt: { provider: "azure", model: null } });
      await hear({ audio: SPEECH, format: "wav" });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await hear({ audio: SPEECH, format: "wav" });
      await destination("azure with nothing");
      await set({ providers: { azure: { kind: "openai", endpoint: h.server.url } } });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await hear({ audio: SPEECH, format: "wav" });
      await set({ providers: { azure: { sttDeployment: "my-stt" } } });
      await destination("azure openai");
      await hear({ audio: SPEECH, format: "wav", language: "de-DE" });
      await set({ stt: { model: "other-stt" } });
      await hear({ audio: SPEECH, format: "m4a" });
      await set({ providers: { azure: { apiVersion: "2024-02-01" } } });
      await hear({ audio: SPEECH, format: "wav" });
      h.mood("401");
      await hear({ audio: SPEECH, format: "wav" });
      h.mood("");
      h.kept("azure openai");
      await set({ providers: { azure: { kind: "speech" } } });
      await set({ stt: { model: null } });
      await destination("azure speech");
      await hear({ audio: SPEECH, format: "wav" });
      await hear({ audio: SPEECH, format: "wav", language: "de-DE" });
      h.mood("phrases");
      await hear({ audio: SPEECH, format: "wav" });
      h.mood("notext");
      await hear({ audio: SPEECH, format: "wav" });
      h.mood("");
      await set({ stt: { model: "MAI-Transcribe-2" } });
      await hear({ audio: SPEECH, format: "wav" });
      await hear({ audio: SPEECH, format: "wav", language: "de-DE" });
      h.kept("azure speech");

      // Without a key nothing is asked of it.
      await set({ stt: { provider: "elevenlabs", model: null } });
      await destination("elevenlabs");
      await hear({ audio: SPEECH, format: "wav" });
      await set({ stt: { provider: "local" } });
      await destination("local");
      await hear({ audio: SPEECH, format: "wav" });
      await hear({ audio: SPEECH, format: "mp3" });
    }),
  },
  {
    name: "reading aloud through a server on this computer",
    run: served(async (h) => {
      const set = (patch) => h.try("link.voice.set", patch);
      const speak = (input) => h.try("link.voice.speak", ...(input === undefined ? [] : [input]));
      await speak();
      await speak({ text: "Hello." });
      await set({ tts: { provider: "openai" } });
      await speak({ text: "Hello." });
      await set({ providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await speak({ text: "Hello." });
      await speak({ text: "" });
      await speak({ text: "   " });
      await speak({ text: 4 });
      await speak({ text: "x".repeat(4001) });
      await speak({ text: "Hello.", speed: 1.5, voice: "coral" });
      await speak({ text: "Hello.", speed: 9 });
      await speak({ text: "Hello.", speed: "2" });
      await speak({ text: "Hello.", voice: 4 });
      await speak({ text: "Hello.", voice: "x".repeat(201) });
      await speak({ text: "Hello.", botId: "b_nope" });
      h.kept("openai");
      await set({ tts: { model: "tts-1", voice: "nova", speed: 0.75 } });
      await speak({ text: "Hello." });
      h.kept("openai with a model, a voice and a speed");
      for (const mood of ["401", "429", "500", "bare", "detail", "message", "empty", "ogg", "gone"]) {
        h.mood(mood);
        await speak({ text: "Hello." });
      }
      h.mood("");
      h.kept("openai, failing");

      await set({ tts: { provider: "custom", model: null, voice: null, speed: 1 } });
      await speak({ text: "Hello." });
      await set({ providers: { custom: { baseUrl: h.server.url + "/v1" } } });
      await speak({ text: "Hello." });
      await h.try("link.voice.key", "custom", "made-up-custom");
      await speak({ text: "Hello.", voice: "v-two" });
      for (const mood of ["ogg", "empty", "401"]) {
        h.mood(mood);
        await speak({ text: "Hello." });
      }
      h.mood("");
      h.kept("custom");

      await set({ tts: { provider: "azure", model: null, voice: null } });
      await speak({ text: "Hello." });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await speak({ text: "Hello." });
      await set({ providers: { azure: { kind: "openai", endpoint: h.server.url } } });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await speak({ text: "Hello." });
      await set({ providers: { azure: { ttsDeployment: "my-tts" } } });
      await speak({ text: "Hello." });
      await speak({ text: "Hello.", voice: "coral", speed: 1.25 });
      await set({ tts: { model: "other-tts" } });
      await speak({ text: "Hello." });
      h.mood("ogg");
      await speak({ text: "Hello." });
      h.mood("");
      h.kept("azure openai");
      await set({ providers: { azure: { kind: "speech" } } });
      await set({ tts: { model: null } });
      await speak({ text: "Hello <b> & \"you\"." });
      await speak({ text: "Hallo.", voice: "de-DE-KatjaNeural", speed: 1.25 });
      await speak({ text: "Hello.", speed: 0.5 });
      await set({ tts: { model: "MAI-Voice-1" } });
      await speak({ text: "Hello." });
      await speak({ text: "Hello.", voice: "en-US-Grant" });
      await speak({ text: "Hello.", voice: "en-US-Grant:MAI-Voice-1" });
      await set({ tts: { model: "MAI-Voice-2", voice: null }, stt: { language: "de-DE" } });
      await speak({ text: "Hello." });
      for (const mood of ["401", "empty", "bare"]) {
        h.mood(mood);
        await speak({ text: "Hello." });
      }
      h.mood("");
      h.kept("azure speech");

      // A bot's own voice wins over the shared one.
      const bot = (await robin(h)).bot.id;
      await h.try("updateBot", bot, { voice: { tts: { provider: "openai", voice: "shimmer", speed: 1.5 } } });
      await h.part("bots", (bots) => bots.find((b) => b.id === bot)?.voice, (bots) => bots.map((b) => b.voice ?? null));
      await speak({ text: "Hello.", botId: bot });
      await speak({ text: "Hello.", botId: bot, voice: "alloy", speed: 1 });
      await h.try("updateBot", bot, { voice: { tts: { speed: 9 } } });
      await h.try("updateBot", bot, { voice: { nope: 1 } });
      await h.try("updateBot", bot, { voice: "loud" });
      await h.try("updateBot", bot, { voice: { working: "off", tts: { provider: "device" }, live: { provider: "openai", voice: "coral" } } });
      await speak({ text: "Hello.", botId: bot });
      h.kept("a bot's own voice");
      await h.try("updateBot", bot, { voice: null });
      await h.part("bots", (bots) => !bots.find((b) => b.id === bot)?.voice, (bots) => bots.map((b) => b.voice ?? null));

      await set({ tts: { provider: "local" } });
      await speak({ text: "Hello." });
      await set({ tts: { provider: "gemini", model: null } });
      await speak({ text: "Hello." });
      await set({ tts: { provider: "elevenlabs" } });
      await speak({ text: "Hello." });
    }),
  },
  {
    name: "live voice from a phone",
    model: () => "Noted: the colour is green.",
    run: served(async (h) => {
      const { bot, chat } = await robin(h);
      await h.turn(chat.id, "Remember that my favourite colour is green.");
      const set = (patch) => h.try("link.voice.set", patch);
      /** A session's id is the provider's, or made up here. */
      const live = async (input, ...rest) => {
        let said;
        try {
          said = { ok: await h.raw("link.voice.live", ...(input === undefined ? [] : [input, ...rest])) };
        } catch (error) {
          said = { error: error?.message ?? String(error) };
        }
        const id = said.ok?.id;
        h.keep("link.voice.live", said.ok ? { ok: { ...said.ok, id: /^live-[A-Za-z0-9_-]{12}$/.test(id) ? "live-…" : id } } : said);
        return id;
      };
      const base = { chatId: chat.id, botId: bot.id };
      await live();
      await live({});
      await live({ chatId: "c_nope", botId: bot.id });
      await live({ chatId: chat.id, botId: "b_nope" });
      await live(base);
      await live({ ...base, provider: "nobody" });
      await live({ ...base, provider: "custom" });
      await live({ ...base, provider: "openai" });
      await set({ providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await set({ live: { provider: "openai" } });
      const webrtc = await live({ ...base, sdp: OFFER });
      await live({ ...base, sdp: "nope" });
      await live({ ...base, sdp: 4 });
      await live({ ...base, sdp: "v=0" + "x".repeat(100001) });
      await live({ ...base, sdp: OFFER, context: { location: { latitude: 52.5, longitude: 13.4, place: "Berlin" } } });
      await live({ ...base, sdp: OFFER, context: { location: { latitude: "x" } } });
      await live({ ...base, sdp: OFFER, context: { location: { latitude: 99, longitude: 0 } } });
      await live({ ...base, sdp: OFFER, context: "x" });
      h.kept("openai over WebRTC");
      await set({ live: { model: "gpt-realtime-2.1-mini", voice: "coral" } });
      const socket = await live(base);
      h.kept("openai over a socket");
      for (const mood of ["noloc", "badsdp", "401", "429", "500", "bare", "gone"]) {
        h.mood(mood);
        await live({ ...base, sdp: OFFER });
      }
      for (const mood of ["nosecret", "401", "nonjson"]) {
        h.mood(mood);
        await live(base);
      }
      h.mood("");
      h.kept("openai, failing");

      await set({ live: { provider: "azure", model: null, voice: null } });
      await live({ ...base, sdp: OFFER });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await live({ ...base, sdp: OFFER });
      await set({ providers: { azure: { endpoint: h.server.url } } });
      await h.try("link.voice.key", "azure", "made-up-azure");
      await live({ ...base, sdp: OFFER });
      await live(base);
      await set({ live: { model: "MAI-Realtime-1" } });
      await live({ ...base, sdp: OFFER });
      await set({ providers: { azure: { kind: "speech" } } });
      await live({ ...base, sdp: OFFER });
      h.kept("azure");
      for (const mood of ["deployment", "operation", "apimissing", "401", "429", "bare"]) {
        h.mood(mood);
        await live({ ...base, sdp: OFFER });
      }
      h.mood("");
      h.kept("azure, failing");

      // Without a key nothing is asked of them.
      for (const provider of ["gemini", "elevenlabs", "codex"]) await live({ ...base, provider });

      const record = (...args) => h.try("recordVoiceLine", ...args);
      await set({ live: { provider: "openai", model: null, voice: null } });
      const session = await live({ ...base, sdp: OFFER });
      await record();
      await record(chat.id, "v-1", "What is my favourite colour?", false);
      await record(chat.id, "v-1", "What is my favourite colour?", true);
      await record(chat.id, "v-2", "It is green.", true);
      await record("c_nope", "v-3", "Lost.", true);
      await record(chat.id, "", "No id.", true);
      await record(chat.id, "v-4", 4, true);
      await record(chat.id, "v-5", "Not final?", "yes");
      await record(chat.id, "v-6", "x".repeat(32001), true);
      await record(chat.id, session + ":1", "The bot says.", false, { sessionId: session, role: "assistant" });
      await record(chat.id, session + ":1", "The bot says it is green.", true, { sessionId: session, role: "assistant", afterVoiceId: session + ":0" });
      await record(chat.id, session + ":2", "A user.", true, { sessionId: session, role: "user" });
      await record(chat.id, "else:3", "Not of this session.", true, { sessionId: session, role: "assistant" });
      await record(chat.id, session + ":4", "After another.", true, { sessionId: session, role: "assistant", afterVoiceId: "else:1" });
      await record(chat.id, "nope:1", "No session.", true, { sessionId: "nope", role: "assistant" });
      await record(chat.id, "v-8", "Empty options.", true, {});
      await record(chat.id, "v-9", "A role of the wrong kind.", true, { role: 4 });
      // The voice reads a turn's written reply: the line is that turn's, and only a text names it.
      const { runId } = (await h.raw("link.messages", chat.id, 1e6, 50)).messages.find((message) => message.runId);
      await record(chat.id, session + ":5", "It is read out.", true, { sessionId: session, role: "assistant", runId });
      await record(chat.id, session + ":6", "Of no such turn.", true, { sessionId: session, role: "assistant", runId: "r_nope" });
      await record(chat.id, session + ":7", "Not a name.", true, { sessionId: session, role: "assistant", runId: 4 });
      h.keep("the chat", spoken((await h.raw("link.messages", chat.id, 1e6, 50)).messages));
      // Last, since only one host keeps it: no options at all, sent as null.
      try {
        await h.raw("recordVoiceLine", chat.id, "v-7", "Null options.", true, null);
        h.keep("null options", "ok");
      } catch (error) {
        h.keep("null options", error.message);
      }
      // A newer session ends the one before it.
      await record(chat.id, socket + ":1", "From an ended session.", true, { sessionId: socket, role: "assistant" });

      await h.try("link.voice.endLive");
      await h.try("link.voice.endLive", 4);
      await h.try("link.voice.endLive", "nope");
      await h.try("link.voice.endLive", session);
      await h.try("link.voice.endLive", session);
      await record(chat.id, session + ":9", "After the end.", true, { sessionId: session, role: "assistant" });
      h.keep("webrtc id", webrtc);
    }),
    ignore: { "null options$": "JavaScript reads a field of the null and fails with a TypeError; Rust takes it as no options" },
  },
  {
    name: "a live voice from a phone beside the bot's work",
    // The turn about the seedlings stays open until the scene lets it end.
    model: async (last) => {
      if (/seedlings/.test(last)) await new Promise((done) => (finish = done));
      return "There are 42.";
    },
    run: served(async (h) => {
      const { bot, chat } = await robin(h);
      await h.try("link.voice.set", { providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await h.try("link.voice.set", { live: { provider: "openai" } });
      finish = undefined;
      await h.raw("send", chat.id, "Count the seedlings");
      await h.until(() => finish && h.parts.live?.steerable?.[chat.id] !== undefined, "the turn under way", 60000);
      const live = async (more) => {
        let said;
        try {
          said = { ok: await h.raw("link.voice.live", { chatId: chat.id, botId: bot.id, ...more }) };
        } catch (error) {
          said = { error: error?.message ?? String(error) };
        }
        h.keep("link.voice.live", said.ok ? { ok: { ...said.ok, id: "live-…" } } : said);
      };
      for (const more of [{}, { call: true }, { call: true, sdp: OFFER }, { call: "yes" }, { call: true, delivery: "steer" }, { delivery: "queue" }, { delivery: "interrupt" }]) await live(more);
      h.kept("told of the work under way");
      for (const delivery of ["later", "", null, 1]) await live({ call: true, delivery });
      h.kept("an unknown way of sending");
      finish();
      await h.idle(chat.id);
      // Nothing is under way any more, so nothing is said of it.
      await live({ call: true });
      h.kept("told when the bot is idle");
      h.keep("the chat", spoken((await h.raw("link.messages", chat.id, 1e6, 50)).messages));
    }),
  },
  {
    name: "hearing a voice before choosing it",
    run: served(async (h) => {
      const hear = (input) => h.try("link.voice.previewLive", ...(input === undefined ? [] : [input]));
      await hear();
      await hear({});
      await hear({ stop: true });
      await hear({ stop: true, id: "nope" });
      await hear({ id: "nope", say: "Hello" });
      await hear({ say: "Hello" });
      await hear({ say: 4 });
      for (const provider of ["azure", "nobody", "openai", "gemini", "elevenlabs", "codex"]) await hear({ provider });
      await h.try("link.voice.set", { providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await hear({ provider: "openai" });
      await hear({ provider: "openai" });
      h.kept("asked once for two hearings");
      await hear({ provider: "openai", voice: "coral", text: "  A short sample.  " });
      await hear({ provider: "openai", voice: 4 });
      await hear({ provider: "openai", text: "x".repeat(301) });
      await hear({ provider: "openai", text: 4 });
      await hear({ provider: "openai", text: "   " });
      await hear({ provider: "codex", sdp: OFFER });
      await hear({ provider: "openai", voice: "x".repeat(201) });
      await h.try("link.voice.set", { live: { provider: "openai", voice: "sage" } });
      await hear({});
      const bot = (await robin(h)).bot.id;
      await h.try("updateBot", bot, { voice: { live: { provider: "openai", voice: "verse" } } });
      await hear({ botId: bot });
      await hear({ botId: bot, voice: "ash" });
      await hear({ botId: "b_nope" });
      h.mood("401");
      await hear({ provider: "openai", voice: "ballad" });
      h.mood("");
      h.kept("others");
    }),
  },
  {
    name: "voice in the computer's own window",
    model: (text) => (/long/.test(text) ? { text: "Here is a long story. ".repeat(3) } : "It is **green**."),
    run: served(async (h) => {
      const { bot, chat } = await robin(h);
      await own(h, "voiceSettings");
      await own(h, "startDictation");
      const masked = async (method, ...args) => {
        let said;
        try {
          said = { ok: (await h.host.call(method, args)) ?? null };
        } catch (error) {
          said = { error: error?.message ?? String(error) };
        }
        const ok = said.ok && { ...said.ok };
        if (ok?.handle) ok.handle = ok.handle.replace(/^local:[0-9a-f-]{36}$/, "local:…");
        if (ok?.destination?.target) ok.destination = { ...ok.destination, target: ok.destination.target.replace(/^sha256:[A-Za-z0-9_-]{43}$/, "sha256:…") };
        if (ok?.id) ok.id = ok.id.replace(/^live-[A-Za-z0-9_-]{12}$/, "live-…");
        h.keep("window " + method, ok !== undefined && ok !== null ? { ok } : said);
        return said.ok;
      };
      await masked("beginDictation");
      await masked("endDictation");
      await masked("endDictation", "local:nope");
      await masked("beginLiveVoice");

      const hear = (bytes, ...rest) => own(h, "transcribe", bytes, ...rest);
      await own(h, "transcribe");
      await hear(4, "wav");
      await hear(sent(h, ""), "wav");
      await hear(sent(h, SPEECH), "wav");
      await own(h, "setVoice", { stt: { provider: "openai" }, providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await own(h, "setVoiceKey", "openai", "sk-made-up-openai");
      await hear(sent(h, SPEECH), "wav");
      await hear(sent(h, SPEECH), "ogg");
      await hear(sent(h, SPEECH));
      await hear(sent(h, SPEECH), "mp3", "de-DE");
      await hear(sent(h, SPEECH), "wav", "");
      await hear(sent(h, SPEECH), "wav", 4);
      await hear(sent(h, SILENCE), "wav");
      await hear(sent(h, SPEECH), "wav", undefined, {});
      await hear(sent(h, SPEECH), "wav", "de", { expect: { provider: "openai", target: "sha256:else" } });
      const begun = await h.host.call("beginDictation", []);
      await hear(sent(h, SPEECH), "wav", "", { expect: begun.destination });
      h.kept("transcribe");

      const speak = (...args) => ownAudio(h, "speak", ...args);
      await speak();
      await speak("");
      await speak("```\ncode\n```");
      await speak("Hello.");
      await own(h, "setVoice", { tts: { provider: "openai" } });
      await speak("Hello **world**, see [this](https://example.test) and `code`.\n\n# A title\n- one\n- two\n\n```js\nx\n```\nhttps://example.test/long 👍");
      await speak("Hello.", { voice: "coral", speed: 1.5 });
      await speak("Hello.", { speed: 9 });
      await speak("Sentence one is here. ".repeat(250));
      await speak("x".repeat(40001));
      await speak("Hello.", { botId: bot.id });
      await h.try("updateBot", bot.id, { voice: { tts: { provider: "device" } } });
      await speak("Hello.", { botId: bot.id });
      await h.try("updateBot", bot.id, { voice: null });
      h.kept("speak");

      const preview = (...args) => ownAudio(h, "previewLiveVoice", ...args);
      await preview();
      await preview({ prepare: true });
      await preview({ stop: true });
      await preview({ provider: "openai" });
      await preview({ provider: "codex", sdp: OFFER });
      await preview({ provider: "azure" });
      await preview({ id: "nope", say: "x" });
      h.kept("previewLiveVoice");

      // The window's live voice.
      await own(h, "startLiveVoice", "c_nope");
      await own(h, "startLiveVoice", chat.id);
      await own(h, "startLiveVoice", chat.id, { prepare: true });
      await own(h, "setVoice", { live: { provider: "openai" } });
      const started = await masked("startLiveVoice", chat.id, { sdp: OFFER });
      const socket = await masked("startLiveVoice", chat.id);
      h.kept("startLiveVoice");
      const id = socket?.id ?? "";
      const line = (...args) => own(h, "liveVoiceTranscript", ...args);
      await line(started?.id, "From the session that was replaced.", true);
      await line(id, "What is my", false, { role: "user", item: "a" });
      await line(id, " favourite colour?", false, { role: "user", item: "a" });
      await line(id, "What is my favourite colour?", true, { role: "user", item: "a" });
      await line(id, "Let me ", false, { role: "assistant", item: "b", started: true });
      await line(id, "check.", false, { role: "assistant", item: "b" });
      await line(id, "", true, { role: "assistant", item: "b" });
      await line(id, "Replaced.", false, { role: "assistant", item: "c", replace: true });
      await line(id, "Replaced twice.", false, { role: "assistant", item: "c", replace: true });
      await line(id, "No item.", true);
      await line(id, "Odd role.", true, { role: "system" });
      await line(id, 4, true);
      await line(id, "Not said.", "yes");
      await line("nope", "Lost.", true);
      await line();
      const tool = (...args) => own(h, "liveVoiceTool", ...args);
      await tool();
      await tool("nope", "ask_bot", { message: "Hello" });
      await tool(id, "other", {});
      await tool(id, "ask_bot");
      await tool(id, "ask_bot", { request: "   " });
      await tool(id, "ask_bot", { message: "What is my favourite colour?" });
      await tool(id, "ask_bot", { request: "Tell me a long story." });
      await h.idle(chat.id);
      await own(h, "endLiveVoice", id);
      await own(h, "endLiveVoice", id);
      await own(h, "endLiveVoice");
      await tool(id, "ask_bot", { message: "Still there?" });
      await line(id, "After the end.", true);
      h.keep("the chat", spoken((await h.raw("link.messages", chat.id, 1e6, 50)).messages));
    }),
  },
  {
    name: "local speech models where none can run",
    run: scene(async (h) => {
      await own(h, "localVoiceModels");
      await h.try("link.voice.models.list");
      for (const [method, window] of [["plan"], ["status"], ["install", "installLocalVoiceModel"], ["cancel", "cancelLocalVoiceModel"], ["remove", "removeLocalVoiceModel"]]) {
        for (const args of [[], [""], [4], ["nope"], ["phonon-31m-en"], ["phonon-85m-en"], ["parakeet-tdt-0.6b-v3"], ["whisper-small"]]) {
          await h.try("link.voice.models." + method, ...args);
          if (window) await own(h, window, ...args);
        }
      }
      for (const args of [[], ["nope"], ["phonon-31m-en"], ["phonon-31m-en", "x"], ["phonon-31m-en", { voice: "nobody" }], ["phonon-31m-en", { voice: 4 }], ["phonon-85m-en"], ["parakeet-tdt-0.6b-v3"]]) {
        const said = await (async () => {
          try {
            const made = await h.raw("link.voice.models.preview", ...args);
            return { ok: { ...made, audio: audioOf(made.audio) } };
          } catch (error) {
            return { error: error.message };
          }
        })();
        h.keep("link.voice.models.preview", said);
        await ownAudio(h, "previewLocalVoiceModel", ...args);
      }
      await h.part("voice");
    }),
  },
  {
    name: "the screen of a computer with no window",
    run: scene(async (h) => {
      screenPart(h);
      const calls = async (label) => {
        const phone = (method, ...args) => h.try(method, ...args);
        h.keep("at", label);
        await phone("link.screen.info");
        await phone("link.screen.info", { pointer: true });
        await phone("link.screen.frame");
        await phone("link.screen.frame", { after: 1, maxWidth: 800, quality: 50, display: "1" });
        await phone("link.screen.input");
        await phone("link.screen.input", "1", []);
        await phone("link.screen.input", "1", [{ type: "move", x: 0.5, y: 0.5 }]);
        await phone("link.screen.input", "1", [{ type: "nope" }]);
        await phone("link.screen.input", "1", "x");
        await phone("link.screen.input", null, Array.from({ length: 65 }, () => ({ type: "move", x: 0, y: 0 })));
        await phone("link.screen.input", null, [{ type: "text", text: "x".repeat(2001) }]);
        await phone("link.screen.stop");
        await phone("link.screen.video.open", "v1", { mimeTypes: ["video/mp4"] });
        await phone("link.screen.video.open");
        await phone("link.screen.video.read", "v1", 0);
        await phone("link.screen.video.close", "v1");
        await phone("link.screen.video.close", 4);
        for (const op of ["show", "frame", "take", "back", "input", "stop", "nope"]) await phone("link.screen.tab", op, {});
        await phone("link.screen.tab");
      };
      await calls("off");
      await own(h, "phoneLink");
      await own(h, "requestScreenPermission");
      await own(h, "requestScreenPermission", "accessibility");
      for (const mode of ["view", "control"]) {
        await own(h, "setPhoneScreen", mode);
        await h.part("host", (host) => host.screen === mode);
        await calls(mode);
        await own(h, "phoneLink");
      }
      await own(h, "setPhoneScreen", "bogus");
      await own(h, "setPhoneScreen");
      await own(h, "setPhoneScreen", "off");
      await h.part("host", (host) => host.screen === "off");
      screenPart(h);
    }),
    ignore: {
      "window phoneLink\\.ok\\.(port|urls|url|addresses|hostname|lan|tailscale|relay)": "where each host listens and how it can be reached",
    },
  },
  {
    name: "turning the screen on from a phone",
    run: scene(async (h) => {
      const key = presence();
      h.known["<presence key>"] = key.key;
      const mine = await ownerPhone(h, "Keyed", { name: "Keyed", platform: "ios", presenceKey: key.key });
      const bare = await ownerPhone(h, "Keyless", { name: "Keyless", platform: "ios" });
      const desk = await ownerPhone(h, "Desk", { name: "Desk", platform: "macos", kind: "computer", presenceKey: key.key });
      const bad = await ownerPhone(h, "Bad key", { name: "Bad key", platform: "ios", presenceKey: "A".repeat(120) });
      const serverId = h.parts.meta.serverId;
      const confirm = (phone, ...args) => phone.try("link.screen.grant.confirm", ...args);
      /** Who set it and when: a time and an id that the harness names. */
      const level = () => h.keep("level", h.parts.host);
      await h.sleep(300);
      h.keep("phones", h.parts.phones && Object.values(h.parts.phones).map((p) => ({ name: p.name, kind: p.kind, presence: p.presence ?? null })).sort((a, b) => a.name.localeCompare(b.name)));

      for (const phone of [mine, bare, desk, bad]) {
        await begin(h, phone, "view");
        await confirm(phone);
        await phone.try("link.screen.revoke");
      }
      for (const wrong of [undefined, null, "off", "watch", 4]) await begin(h, mine, wrong);
      await confirm(mine);
      await confirm(mine, "nope", "nope");
      let ticket = await begin(h, mine, "view");
      await confirm(mine, "x".repeat(43), "x");
      await confirm(mine, ticket, key.sign(grantMessage(serverId, mine.pairing.deviceId, "view", ticket)));
      ticket = await begin(h, mine, "view");
      await confirm(mine, ticket, "nonsense");
      ticket = await begin(h, mine, "view");
      await confirm(mine, ticket, key.sign(grantMessage(serverId, mine.pairing.deviceId, "control", ticket)));
      ticket = await begin(h, mine, "view");
      await confirm(mine, ticket, 4);
      ticket = await begin(h, mine, "view");
      await confirm(mine, ticket, presence().sign(grantMessage(serverId, mine.pairing.deviceId, "view", ticket)));
      level();
      ticket = await begin(h, mine, "view");
      const signature = key.sign(grantMessage(serverId, mine.pairing.deviceId, "view", ticket));
      await confirm(mine, ticket, signature);
      await mine.until(() => mine.parts.host?.screen === "view", "the screen on");
      await h.until(() => h.parts.host.screen === "view");
      level();
      await confirm(mine, ticket, signature);
      await own(h, "phoneLink");
      await mine.try("link.screen.info");
      // A ticket ends when the level is changed by anyone.
      ticket = await begin(h, mine, "control");
      await own(h, "setPhoneScreen", "view");
      await confirm(mine, ticket, key.sign(grantMessage(serverId, mine.pairing.deviceId, "control", ticket)));
      ticket = await begin(h, mine, "control");
      await own(h, "setPhoneScreen", "control");
      await confirm(mine, ticket, key.sign(grantMessage(serverId, mine.pairing.deviceId, "control", ticket)));
      ticket = await begin(h, mine, "control");
      await confirm(mine, ticket, key.sign(grantMessage(serverId, mine.pairing.deviceId, "control", ticket)));
      await own(h, "phoneLink");
      await mine.try("link.screen.revoke");
      await h.until(() => h.parts.host.screen === "off");
      level();
      await mine.try("link.screen.revoke");
      await own(h, "phoneLink");
      await h.try("link.screen.grant.begin", "view");
      await h.try("link.screen.grant.confirm", "x", "y");
      await h.try("link.screen.revoke");
    }),
    ignore: {
      "window phoneLink\\.ok\\.(port|urls|url|addresses|hostname|lan|tailscale|relay)": "where each host listens and how it can be reached",
    },
  },
  {
    name: "help with the phone's own screen",
    model: () => "Tap **Settings** at the bottom right.",
    ignore: { "\\.durationMs$": "How long the model took is measured" },
    run: scene(async (h) => {
      const { bot, chat } = await robin(h);
      const assist = (input) => h.try("link.screenAssist", ...(input === undefined ? [] : [input]));
      const base = { id: "one", chatId: chat.id, botId: bot.id };
      await assist({ ...base, action: "route" });
      await assist({ ...base, action: "cancel" });
      await h.try("link.device.sources", {}, { v: 2, ceiling: {}, overrides: [] });
      await assist();
      await assist(null);
      await assist({});
      await assist({ action: "route" });
      await assist({ ...base, id: "no spaces" });
      await assist({ ...base, id: "x".repeat(97) });
      await assist({ ...base, action: "nope" });
      await assist(base);
      await assist({ ...base, chatId: "c_nope", action: "route" });
      await assist({ ...base, botId: "b_nope", action: "route" });
      const routed = await assist({ ...base, action: "route" });
      const route = routed?.route;
      const jpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAg=";
      await assist({ ...base, action: "ask" });
      await assist({ ...base, action: "ask", route, jpeg, question: "Where are the settings?", context: "" });
      await assist({ ...base, id: "two", action: "ask", route, jpeg, question: "And then?", context: "Tapped Settings.", held: true });
      await assist({ ...base, action: "ask", route: "else", jpeg, question: "x", context: "" });
      await assist({ ...base, action: "ask", route, jpeg: "nope", question: "x", context: "" });
      await assist({ ...base, action: "ask", route, jpeg, question: "  ", context: "" });
      await assist({ ...base, action: "ask", route, jpeg, question: "x".repeat(3001), context: "" });
      await assist({ ...base, action: "ask", route, jpeg, question: "x", context: "y".repeat(3601) });
      await assist({ ...base, action: "ask", route, jpeg, question: "x" });
      await assist({ ...base, action: "cancel" });
      h.keep("asked of the model", h.model.asked.map((a) => a.body.messages));
      // What each answer cost goes in a run of its own.
      const mine = (runs) => (runs ?? []).filter((run) => run.title === "Computer use");
      await h.part("runs", (runs) => mine(runs).length === 2, mine);
      // Turned off for this bot on the phone.
      await h.try("link.device.sources", {}, { v: 2, ceiling: {}, overrides: [{ person: "owner", agent: bot.id, source: "screen", choice: "off" }] });
      await assist({ ...base, action: "route" });
      await assist({ ...base, action: "cancel" });
    }),
  },
  {
    name: "what a team member may do with voice and the screen",
    run: served(async (h) => {
      const { bot, chat } = await robin(h);
      await h.try("link.voice.set", { providers: { openai: { baseUrl: h.server.url + "/v1" } } });
      await h.try("link.voice.key", "openai", "sk-made-up-openai");
      await h.try("link.voice.set", { stt: { provider: "openai" }, tts: { provider: "openai" }, live: { provider: "openai" } });
      // Two roles with the one bot: one whose members may use voice in chats, and one whose may not.
      const perms = { agents: ["view", "chat", "create"], chats: ["view", "create", "invite", "export", "upload"], today: ["view", "use"], skills: ["read", "use"], mcp: ["view", "use"], plugins: ["view", "use"], routines: ["view", "use", "create"], workflows: ["view"], projects: ["view", "contribute", "files"], tasks: ["view", "create"], wiki: ["view"], settings: [] };
      const role = async (id, group, name, chats) => {
        await h.call("link.team.saveRole", { id, name, perms: { ...perms, chats }, bots: [bot.id], projects: [], pages: [], workflows: [] });
        await h.call("link.team.saveGroup", { id: group, name, roleId: id });
      };
      await role("r_7A8B9C0D1E", "g_narrow", "Narrow", [...perms.chats, "voice"]);
      await role("r_1F2E3D4C5B", "g_quiet", "Quiet", perms.chats);
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      const quiet = await memberPhone(h, invite, "Quiet", { group: "g_quiet" });
      await quiet.part("voice");
      await quiet.try("createChat", bot.id);
      const hushed = await quiet.until(() => quiet.parts.chats?.[0]?.id, "a chat of their own");
      await quiet.try("link.voice.speak", { text: "Hello." });
      await quiet.try("link.voice.transcribe", { audio: SPEECH, format: "wav" });
      await quiet.try("link.voice.live", { chatId: hushed, botId: bot.id });
      await quiet.try("recordVoiceLine", hushed, "v-0", "Without the right.", true);
      const few = await memberPhone(h, invite, "Few", { group: "g_narrow" });
      await few.part("voice");
      await few.try("createChat", bot.id);
      const room = await few.until(() => few.parts.chats?.[0]?.id, "a chat of their own");
      const asks = [
        ["link.voice.set", { stt: { provider: "device" } }],
        ["link.voice.key", "openai", "sk-made-up-member"],
        ["link.voice.options", "tts", "openai"],
        ["link.voice.sttDestination"],
        ["link.voice.transcribe", { audio: SPEECH, format: "wav" }],
        ["link.voice.speak", { text: "Hello." }],
        ["link.voice.previewLive", { provider: "openai" }],
        ["link.voice.models.list"],
        ["link.voice.models.plan", "phonon-31m-en"],
        ["link.voice.models.status", "phonon-31m-en"],
        ["link.voice.models.preview", "nope"],
        ["link.voice.models.install", "phonon-31m-en"],
        ["link.voice.models.cancel", "phonon-31m-en"],
        ["link.voice.models.remove", "phonon-31m-en"],
        ["link.screen.info"],
        ["link.screen.frame"],
        ["link.screen.input", "1", []],
        ["link.screen.stop"],
        ["link.screen.tab", "show", {}],
        ["link.screen.video.open", "v1", {}],
        ["link.screen.video.read", "v1", 0],
        ["link.screen.video.close", "v1"],
        ["link.screen.grant.begin", "view"],
        ["link.screen.grant.confirm", "x", "y"],
        ["link.screen.revoke"],
        ["link.screenAssist", { id: "one", action: "cancel" }],
      ];
      for (const [method, ...args] of asks) {
        const said = await (async () => {
          try {
            return { ok: (await few.raw(method, ...args)) ?? null };
          } catch (error) {
            return { error: error.message };
          }
        })();
        if (said.ok?.target) said.ok = { ...said.ok, target: said.ok.target.replace(/^sha256:[A-Za-z0-9_-]{43}$/, "sha256:…") };
        h.keep("Few " + method, said);
      }
      const live = async (input) => {
        let said;
        try {
          said = { ok: await few.raw("link.voice.live", input) };
        } catch (error) {
          said = { error: error.message };
        }
        const id = said.ok?.id;
        h.keep("Few link.voice.live", said.ok ? { ok: { ...said.ok, id: /^live-/.test(id) ? "live-…" : id } } : said);
        return id;
      };
      // Another's chat, then their own.
      await live({ chatId: chat.id, botId: bot.id });
      const theirs = await live({ chatId: room, botId: bot.id });
      await few.try("recordVoiceLine", room, "v-1", "Said by a member.", true);
      await few.try("recordVoiceLine", chat.id, "v-2", "Into another's chat.", true);
      await few.try("recordVoiceLine", room, theirs + ":1", "The bot, to a member.", true, { sessionId: theirs, role: "assistant" });
      await h.try("recordVoiceLine", room, theirs + ":2", "The owner, into a member's call.", true, { sessionId: theirs, role: "assistant" });
      const mine = (await h.raw("link.voice.live", { chatId: chat.id, botId: bot.id, sdp: OFFER })).id;
      await few.try("link.voice.endLive", mine);
      await h.try("recordVoiceLine", chat.id, mine + ":1", "Still the owner's.", true, { sessionId: mine, role: "assistant" });
      await few.try("link.voice.endLive", theirs);
      await few.try("recordVoiceLine", room, theirs + ":3", "After the end.", true, { sessionId: theirs, role: "assistant" });
      h.keep("the member's chat", spoken((await few.raw("link.messages", room, 1e6, 50)).messages));
      h.keep("the owner's chat", spoken((await h.raw("link.messages", chat.id, 1e6, 50)).messages));
      h.kept("by the member and the owner");
    }),
  },
];
