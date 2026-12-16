// OpenAI Realtime's GA WebSocket protocol. One socket per live task. The receiver
// never waits for the display, an approval or response.done to accept new input.
import WebSocket from "ws";
import { recordComputerUsage } from "./computer-inference.mjs";
import { validateSelection } from "./preferences.mjs";
import { computerProtocol } from "./computer-models.mjs";
export { computerProtocol };
import { openGeminiComputer, geminiComputerText } from "./computer-gemini.mjs";

export const supportsComputerDuplex = (ws, choice) => !!computerProtocol(ws, choice);

const unavailable = () => new Error("The selected real-time model is unavailable. Check its connection in Model providers.");
const interrupted = () => new Error("The real-time connection ended. Check the screen before continuing.");

function connection(ws, choice) {
  const provider = ws.providers.byId.get(choice.provider);
  if (!provider || !ws.providers.isEnabled(provider) || ws.holds?.heldFor(choice)) throw unavailable();
  const endpoint = provider.connection?.();
  if (!endpoint?.baseUrl) throw unavailable();
  const url = new URL(endpoint.baseUrl);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  )
    throw unavailable();
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/+$/, "") + "/realtime";
  url.searchParams.set("model", choice.model);
  return { url, headers: endpoint.headers };
}

export async function checkRealtimeModel(ws, choice, signal) {
  signal.throwIfAborted();
  const protocol = computerProtocol(ws, choice);
  if (!protocol || choice.reasoningEffort || ws.holds?.heldFor(choice)) throw unavailable();
  const catalog = await ws.models({ computerUse: true });
  signal.throwIfAborted();
  const selected = validateSelection(
    catalog.filter(
      (m) => m.id === choice.model && m.provider === choice.provider && m.vision && m.tools && m.computerDuplex,
    ),
    choice,
  );
  if (protocol === "realtime-events") connection(ws, selected);
  if (protocol === "gemini-live" && !ws.computerConnections?.voice?.hasKey("gemini")) throw unavailable();
  if (protocol === "chatgpt-rtc" && !ws.computerConnections?.chatgpt?.computer) throw unavailable();
  return selected;
}

const commandTool = {
  type: "function",
  name: "computer_command",
  description:
    "Issue one command grounded on the latest numbered frame. Await its result and check the new frame before acting again.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["frame", "action", "reason"],
    properties: {
      frame: { type: "integer", minimum: 1 },
      reason: { type: "string", maxLength: 600 },
      action: {
        type: "string",
        enum: ["click", "doubleClick", "rightClick", "move", "scroll", "text", "key", "pause", "done"],
      },
      x: { type: "number" },
      y: { type: "number" },
      dx: { type: "integer" },
      dy: { type: "integer" },
      text: { type: "string" },
      key: { type: "string" },
      modifiers: { type: "array", items: { type: "string" } },
    },
  },
};

// The socket is created only from the selected provider's host-side connection.
// Never follow redirects, reconnect, log a provider event or replay an input.
async function connect(ws, choice, { signal, system, chatId, botId, live, onEvent, onError }) {
  signal.throwIfAborted();
  const protocol = computerProtocol(ws, choice);
  const subscription = protocol === "chatgpt-rtc";
  if (!subscription && protocol !== "realtime-events") throw unavailable();
  const { url, headers } = subscription ? {} : connection(ws, choice);
  const parent = ws.active.get(chatId)?.run;
  const rtc = subscription && (await import("./computer-rtc.mjs"));
  signal.throwIfAborted();
  const socket = subscription
    ? rtc.chatGPTEvents(ws.computerConnections.chatgpt, { signal, system })
    : new WebSocket(url, {
        headers,
        followRedirects: false,
        perMessageDeflate: false,
        maxPayload: 6_000_000,
        handshakeTimeout: 12000,
      });
  const ready = Promise.withResolvers();
  let closed = false,
    configured = false,
    time = Date.now();
  const timer = setTimeout(() => fail(), subscription ? 60000 : 15000);
  let probing = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    if (!configured)
      ready.reject(
        signal.aborted
          ? signal.reason
          : subscription
            ? new Error(
                "This ChatGPT session didn't confirm screen input and command support. Choose another computer-use model.",
              )
            : unavailable(),
      );
    socket.terminate();
  }
  function fail() {
    if (closed) return;
    close();
    if (configured && !signal.aborted) onError(interrupted());
  }
  function send(message) {
    signal.throwIfAborted();
    if (closed || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 6_000_000) throw interrupted();
    if (message.type === "response.create") time = Date.now();
    socket.send(JSON.stringify(message), (error) => {
      if (error) fail();
    });
  }
  function item(content) {
    send({ type: "conversation.item.create", item: { type: "message", role: "user", content } });
  }
  socket.on("error", fail).on("close", fail);
  socket.on("open", () => {
    try {
      send({
        type: "session.update",
        session: {
          type: "realtime",
          instructions: system,
          output_modalities: ["text"],
          audio: { input: { turn_detection: null } },
          ...(live && { tools: [commandTool], tool_choice: "required" }),
        },
      });
    } catch {
      fail();
    }
  });
  socket.on("message", (bytes, binary) => {
    if (closed || signal.aborted) return;
    try {
      if (binary) throw interrupted();
      const event = JSON.parse(bytes.toString());
      if (event.type === "error") throw interrupted();
      if (event.type === "session.updated" && !configured) {
        if (subscription) {
          if (probing) return;
          // The app server can publish the initial voice configuration before
          // acknowledging our update. Wait for the matching tools or timeout.
          if (
            !event.session?.output_modalities?.includes("text") ||
            (live && !event.session?.tools?.some((t) => t.name === commandTool.name))
          )
            return;
          // A voice SDP answer alone proves nothing about images. Probe with a
          // synthetic pixel before the display loop is allowed to capture.
          probing = true;
          socketProbe(send);
          return;
        }
        configured = true;
        clearTimeout(timer);
        ready.resolve({ send, item, close });
      } else if (
        probing &&
        !configured &&
        ["conversation.item.added", "conversation.item.created", "conversation.item.done"].includes(event.type) &&
        event.item?.id === "image_probe"
      ) {
        if (!event.item.content?.some((part) => part.type === "input_image")) throw interrupted();
        send({ type: "conversation.item.delete", item_id: "image_probe" });
        configured = true;
        clearTimeout(timer);
        ready.resolve({ send, item, close });
      } else if (configured) {
        if (event.type === "response.done" && event.response?.usage && parent) {
          recordComputerUsage(ws, parent, { choice, entry: {}, api: "realtime" }, event.response.usage, {
            botId,
            chatId,
            time,
          });
        }
        onEvent(event);
      }
    } catch {
      fail();
    }
  });
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) close();
  return ready.promise;
}

const text = (value) => ({ type: "input_text", text: value });
const image = (mime, data) => ({ type: "input_image", image_url: `data:${mime};base64,${data}` });
function socketProbe(send) {
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  send({
    type: "conversation.item.create",
    item: { id: "image_probe", type: "message", role: "user", content: [image("image/png", pixel)] },
  });
}

export async function openComputerDuplex(ws, choice, options) {
  if (computerProtocol(ws, choice) === "gemini-live") return openGeminiComputer(ws, choice, options, commandTool);
  const { signal, onCommand, onError } = options;
  let active,
    pending,
    frameId,
    started = false,
    closed = false;
  const pictures = [];
  const request = () => {
    if (closed || signal.aborted || !started || !frameId || active || pending) return;
    active = { frameId };
    socket.send({ type: "response.create" });
  };
  const result = (id, value) => {
    if (closed || signal.aborted || pending !== id) return;
    pending = null;
    socket.send({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: id, output: JSON.stringify(value) },
    });
    request();
  };
  function onEvent(event) {
    if (closed || signal.aborted) return;
    if (event.type === "response.created") {
      if (!active || active.id || !event.response?.id) throw interrupted();
      active.id = event.response.id;
      if (active.cancel) socket.send({ type: "response.cancel", response_id: active.id });
    } else if (
      event.type === "response.output_item.added" &&
      active?.id === event.response_id &&
      active &&
      event.item?.type === "function_call"
    ) {
      active.call = event.item;
    } else if (event.type === "response.function_call_arguments.done") {
      if (!active || active.cancel || active.id !== event.response_id) return;
      if (
        pending ||
        active.called ||
        (event.name ?? active.call?.name) !== "computer_command" ||
        !event.call_id ||
        (active.call && active.call.call_id !== event.call_id) ||
        typeof event.arguments !== "string" ||
        event.arguments.length > 4096
      )
        throw interrupted();
      const command = JSON.parse(event.arguments);
      // A provider may use a newer frame received during this response.
      // The shared consumer checks it against the current actual display.
      if (!Number.isSafeInteger(command.frame) || command.frame < active.frameId || command.frame > frameId)
        throw interrupted();
      active.called = true;
      pending = event.call_id;
      Promise.resolve(onCommand(pending, command)).catch(onError);
    } else if (event.type === "response.done" && event.response?.id === active?.id && active) {
      if (!active.cancel && (event.response.status !== "completed" || !active.called)) throw interrupted();
      active = null;
      request();
    }
  }
  const socket = await connect(ws, choice, { ...options, live: true, onEvent });
  return {
    frame({ id, jpeg, width, height }) {
      if (closed || signal.aborted) return;
      // Keep only current and previous observations in the model's context.
      const itemId = `frame_${id}`;
      socket.send({
        type: "conversation.item.create",
        item: {
          id: itemId,
          type: "message",
          role: "user",
          content: [text(JSON.stringify({ frame: id, width, height })), image("image/jpeg", jpeg.toString("base64"))],
        },
      });
      pictures.push(itemId);
      if (pictures.length > 2) socket.send({ type: "conversation.item.delete", item_id: pictures.shift() });
      frameId = id;
    },
    steer(goal) {
      if (closed || signal.aborted) return;
      if (active && !active.called && !active.cancel) {
        active.cancel = true;
        if (active.id) socket.send({ type: "response.cancel", response_id: active.id });
      }
      socket.item([text(JSON.stringify({ request: goal }))]);
      started = true;
      request();
    },
    result,
    close() {
      closed = true;
      socket.close();
    },
  };
}

// A real-time-only default must still work with standard native tools. Ask for
// the standard loop's JSON on that same model, without opening a live display.
export async function* realtimeComputerText(ws, choice, options) {
  // Standard tasks can start with a cold catalog after a restart.
  if (!computerProtocol(ws, choice)) await ws.models({ computerUse: true });
  await checkRealtimeModel(ws, choice, options.signal);
  if (computerProtocol(ws, choice) === "gemini-live") return yield* geminiComputerText(ws, choice, options);
  const { signal, prompt, images = [] } = options;
  const reply = Promise.withResolvers();
  let output = "";
  const socket = await connect(ws, choice, {
    ...options,
    live: false,
    onError: reply.reject,
    onEvent(event) {
      if (event.type === "response.output_text.delta") output += event.delta;
      if (output.length > 65536) throw interrupted();
      if (event.type === "response.done") {
        if (!output || event.response?.status !== "completed") throw interrupted();
        reply.resolve(output);
      }
    },
  });
  const abort = () => reply.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    socket.item([text(prompt), ...images.map((i) => image(i.mimeType, i.data))]);
    socket.send({ type: "response.create" });
    yield await reply.promise;
  } finally {
    signal.removeEventListener("abort", abort);
    socket.close();
  }
}
