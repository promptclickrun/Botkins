// Reuse Voice's one-use Gemini Live session. No audio input, speaker, browser,
// or long-lived key on this channel. Only named function calls are executable.
import WebSocket from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { recordComputerUsage } from "./computer-inference.mjs";

const failed = () => new Error("Gemini Live stopped. Check the screen before continuing.");
const nativeTool = {
  name: "native_command",
  description: "Return one standard computer command as a JSON string in json.",
  parameters: { type: "object", properties: { json: { type: "string" } }, required: ["json"] },
};

async function open(ws, choice, { signal, system, chatId, botId, onCommand, onError }, tool) {
  const voice = ws.computerConnections?.voice;
  if (!voice?.hasKey("gemini")) throw new Error("Connect Gemini in Voice before using Gemini Live.");
  signal.throwIfAborted();
  const live = tool.name === "computer_command";
  const instructions = `${system}\nOnly call ${tool.name}. Never speak or describe the screen aloud. ${live ? "Each frame number labels the immediately preceding video image. Wait for the function response before the next action. If waitForNextFrame is true wait for a newer labeled image." : "Put your entire command object in the json field."}`;
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  let offer;
  try {
    offer = await Promise.race([
      voice.liveGemini({ model: choice.model, voice: "Aoede", instructions, tools: [tool], signal }),
      cancelled.promise,
    ]);
  } catch {
    signal.throwIfAborted();
    throw failed();
  } finally {
    signal.removeEventListener("abort", abort);
  }
  signal.throwIfAborted();
  if (
    offer.setup?.setup?.model !== `models/${choice.model}` ||
    !offer.setup.setup.tools?.some((group) => group.functionDeclarations?.some((fn) => fn.name === tool.name))
  )
    throw failed();
  const setup = structuredClone(offer.setup.setup);
  delete setup.inputAudioTranscription;
  delete setup.outputAudioTranscription;
  // Video can arrive during a function call without interrupting that call.
  setup.realtimeInputConfig = { activityHandling: "NO_INTERRUPTION" };
  const socket = new WebSocket(offer.url, {
    handshakeTimeout: 12000,
    followRedirects: false,
    perMessageDeflate: false,
    maxPayload: 2_000_000,
  });
  const ready = Promise.withResolvers();
  const parent = ws.active.get(chatId)?.run;
  const stopped = new AbortController();
  const gate = AbortSignal.any([signal, stopped.signal]);
  let configured = false,
    pending,
    time = Date.now(),
    lastFrame = 0,
    lastId = 0,
    closed = false,
    requested = false;
  const seen = new Set();
  const timer = setTimeout(fail, 15000);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    stopped.abort();
    signal.removeEventListener("abort", close);
    if (!configured) ready.reject(signal.aborted ? signal.reason : failed());
    socket.terminate();
  }
  function fail() {
    if (closed) return;
    close();
    if (configured && !signal.aborted) onError(failed());
  }
  function send(value) {
    gate.throwIfAborted();
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 3_000_000) throw failed();
    socket.send(JSON.stringify(value), (err) => {
      if (err) fail();
    });
  }
  function request(prompt, images = []) {
    const parts = [...images.map(({ data, mimeType }) => ({ inlineData: { data, mimeType } })), { text: prompt }];
    requested = true;
    send({ clientContent: { turns: [{ role: "user", parts }], turnComplete: true } });
  }
  const channel = {
    paced: true,
    async waitForFrame() {
      // Gemini Live accepts video at one frame per second. The shared producer
      // retains the newest pending observation instead of buffering a movie.
      const wait = lastFrame + 1000 - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal: gate });
    },
    frame({ id, jpeg, width, height }) {
      gate.throwIfAborted();
      if (!voice.hasKey("gemini")) throw failed();
      lastFrame = Date.now();
      lastId = id;
      send({ realtimeInput: { video: { mimeType: "image/jpeg", data: jpeg.toString("base64") } } });
      if (requested) send({ realtimeInput: { text: JSON.stringify({ frame: id, width, height }) } });
    },
    steer(goal) {
      requested = true;
      send({ realtimeInput: { text: JSON.stringify({ request: goal, frame: lastId }) } });
    },
    result(id, response) {
      if (closed || id !== pending) return;
      pending = null;
      const observed = { ...response, frame: lastId, waitForNextFrame: response.waitForNextFrame === true };
      send({ toolResponse: { functionResponses: [{ id, name: tool.name, response: observed }] } });
    },
    request,
    close,
  };
  socket.on("error", fail).on("close", fail);
  socket.on("open", () => {
    try {
      send({ setup });
    } catch {
      fail();
    }
  });
  socket.on("message", (bytes) => {
    if (closed || gate.aborted) return;
    try {
      const event = JSON.parse(bytes.toString());
      if (
        event.error ||
        event.goAway ||
        event.serverContent?.interrupted ||
        event.toolCallCancellation ||
        !voice.hasKey("gemini")
      )
        throw failed();
      if (!configured) {
        if (!event.setupComplete) throw failed();
        configured = true;
        clearTimeout(timer);
        ready.resolve(channel);
        return;
      }
      if (event.usageMetadata && parent) {
        const u = event.usageMetadata;
        recordComputerUsage(
          ws,
          parent,
          { choice, entry: {}, api: "gemini-live" },
          {
            input_tokens: u.promptTokenCount,
            output_tokens: u.responseTokenCount ?? u.candidatesTokenCount,
            cache_read_input_tokens: u.cachedContentTokenCount,
          },
          { chatId, botId, time },
        );
        time = Date.now();
      }
      if (!event.toolCall) {
        if (event.serverContent?.turnComplete && requested && !pending && !seen.size) throw failed();
        return;
      }
      const calls = event.toolCall.functionCalls;
      const c = calls?.[0];
      if (
        !requested ||
        pending ||
        !Array.isArray(calls) ||
        calls.length !== 1 ||
        !c?.id ||
        typeof c.id !== "string" ||
        c.id.length > 256 ||
        c.name !== tool.name ||
        !c.args ||
        JSON.stringify(c.args).length > (live ? 4096 : 65536)
      )
        throw failed();
      if (seen.has(c.id)) throw failed();
      seen.add(c.id);
      pending = c.id;
      Promise.resolve(onCommand(c.id, c.args)).catch(fail);
    } catch {
      fail();
    }
  });
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  return ready.promise;
}

export const openGeminiComputer = (ws, choice, options, tool) => open(ws, choice, options, tool);

export async function* geminiComputerText(ws, choice, options) {
  const response = Promise.withResolvers();
  const channel = await open(
    ws,
    choice,
    {
      ...options,
      onError: response.reject,
      onCommand: (_id, args) => (typeof args.json === "string" ? response.resolve(args.json) : response.reject(failed())),
    },
    nativeTool,
  );
  const abort = () => response.reject(options.signal.reason);
  options.signal.addEventListener("abort", abort, { once: true });
  try {
    channel.request(options.prompt, options.images);
    yield await response.promise;
  } finally {
    options.signal.removeEventListener("abort", abort);
    channel.close();
  }
}
