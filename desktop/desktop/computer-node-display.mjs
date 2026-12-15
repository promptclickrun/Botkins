// One approved, memory-only view per node. Only the opening request and writes
// are jobs. Polls read the same view without repeated pixels or audit entries.
import { createHash, randomUUID } from "node:crypto";
import { openComputerDisplay } from "./computer-display.mjs";
import { checkComputerPrivacy } from "./computer-tasks.mjs";
import { peerCapabilities, remoteJob, requireRemoteTurn } from "./remote-teamwork.mjs";
import { withWorkingTab } from "./browser/working-tab.mjs";

const digest = (frame) => createHash("sha256").update(`${frame.width}x${frame.height}:`).update(frame.jpeg).digest("hex");
function required(condition) {
  if (!condition) throw new Error("Live control ended on the selected computer. Check its screen before continuing.");
}
function liveCheck(host) {
  required(
    host.enabled &&
      !host.paused &&
      !host.ws.closing &&
      host.ws.state.settings.computerUse === true &&
      !host.ws.computerUse?.controlling,
  );
  checkComputerPrivacy(host.ws);
}

export async function beginNodeView(host, row, signal) {
  liveCheck(host);
  required(!host.computerView);
  const adapters = host.adapters();
  const source = adapters.screen;
  const controller = new AbortController();
  let device,
    timer,
    last,
    reading = false,
    writing = false,
    draining;
  const view = (host.computerView = {
    row,
    close,
    read,
    send,
    get display() {
      return device?.id;
    },
  });
  function close() {
    if (draining) return draining;
    clearTimeout(timer);
    controller.abort();
    draining = Promise.resolve(device?.close()).finally(() => {
      if (host.computerView === view) host.computerView = null;
    });
    return draining;
  }
  function check() {
    controller.signal.throwIfAborted();
    required(host.computerView === view && host.adapters().screen === source);
    liveCheck(host);
  }
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(close, 30000);
    timer.unref?.();
  }
  try {
    signal.throwIfAborted();
    device = await openComputerDisplay(
      { screenAdapter: source, platform: adapters.platform ?? process.platform },
      {
        signal: AbortSignal.any([signal, controller.signal]),
        display: row.params.display,
        inject: adapters.inject ?? (adapters.injector && (({ display, events }) => adapters.injector(display.id, events))),
        platform: adapters.platform,
        dirs: adapters.dirs,
        maxWidth: 1100,
        quality: 52,
      },
    );
    check();
    touch();
    return { display: device.id, width: device.width, height: device.height };
  } catch (error) {
    await close();
    throw error;
  }
  async function read(previous) {
    check();
    required(!reading && !!device);
    reading = true;
    try {
      const frame = await withWorkingTab(host.ws, "screen.capture", () => device.capture(controller.signal));
      check();
      touch();
      const hash = digest(frame);
      if (last?.hash === hash && previous === last.token) return { same: true, token: previous };
      // Leave room for both base64 encodings in Teamwork's 1 MiB envelope.
      if (frame.jpeg.length > 585000) throw new Error("This display is too large for live paired control.");
      last = { hash, token: randomUUID() };
      return { token: last.token, width: frame.width, height: frame.height, jpeg: frame.jpeg.toString("base64") };
    } finally {
      reading = false;
    }
  }
  async function send(job, commandSignal, guard) {
    const { frame, events } = job.params;
    const gate = AbortSignal.any([controller.signal, commandSignal]);
    const validate = () => {
      check();
      gate.throwIfAborted();
      guard();
      required(
        job.host === row.host &&
          job.sourceBotId === row.sourceBotId &&
          job.params.display === device.id &&
          frame === last?.token,
      );
    };
    validate();
    required(!writing && !!device);
    writing = true;
    try {
      // Re-observe on the destination after the node's own approval.
      const current = await device.capture(gate);
      validate();
      if (digest(current) !== last.hash) throw new Error("The display changed during approval. No input was sent.");
      await device.send(events, gate, validate);
      last = null;
      return { sent: true };
    } catch (error) {
      await close();
      throw error;
    } finally {
      writing = false;
    }
  }
}

export async function openNodeDisplay(ws, { bot, chat, run, task, signal, host, display, check }) {
  const peers = ws.teamworkPeers;
  const guard = (key, gate = signal) => {
    signal.throwIfAborted();
    gate.throwIfAborted();
    check(key);
    requireRemoteTurn(ws, bot, chat, run, task);
    required(ws.teamworkPeers === peers);
  };
  guard("node_screen_info");
  const peer = await peerCapabilities(peers, host);
  guard("node_screen_info");
  if (
    !peer.online ||
    !peer.pin ||
    peer.host.serverId !== host ||
    !peer.capabilities?.operations?.some((op) => op.id === "screen.live" && op.version === 1)
  ) {
    throw new Error("Update the selected node and enable Computer use there before using real-time control.");
  }
  const session = randomUUID();
  const job = async (id, operation, params, gate) => {
    const entry = {
      id,
      remote: { hostId: host, hostName: peer.host.name },
      botId: bot.id,
      chatId: chat.id,
      runId: run.id,
      started: Date.now(),
      status: "working",
    };
    const reply = await remoteJob(ws, bot, chat, run, task, entry, { operation, params }, peer.pin, {
      signal: gate,
      retryOffline: false,
    });
    guard(operation === "screen.input" ? "node_screen_input" : "node_screen_capture", gate);
    return reply;
  };
  let closed = false,
    latest;
  const close = async () => {
    if (closed) return;
    closed = true;
    latest = null;
    await peers.call(host, "job.cancel", { id: session }, peer.pin).catch(() => {});
  };
  try {
    const view = await job(session, "screen.live", { display }, signal);
    required(!!view?.display && (!display || display === view.display));
    return {
      id: view.display,
      width: view.width,
      height: view.height,
      close,
      async capture(gate) {
        guard("node_screen_capture", gate);
        required(!closed);
        const reply = await peers.call(
          host,
          "job.status",
          { id: session, liveFrame: true, previous: latest?.token },
          peer.pin,
        );
        guard("node_screen_capture", gate);
        required(!closed && typeof reply?.token === "string");
        if (reply.same) {
          required(latest?.token === reply.token);
          return latest;
        }
        required(
          typeof reply.jpeg === "string" &&
            reply.jpeg.length <= 780_000 &&
            Number.isSafeInteger(reply.width) &&
            Number.isSafeInteger(reply.height),
        );
        const jpeg = Buffer.from(reply.jpeg, "base64");
        required(jpeg.length > 3 && jpeg[0] === 255 && jpeg[1] === 216);
        return (latest = { jpeg, token: reply.token, width: reply.width, height: reply.height });
      },
      async send(events, gate, validate) {
        guard("node_screen_input", gate);
        validate();
        required(!closed && !!latest);
        const response = await job(
          randomUUID(),
          "screen.input",
          { session, display: view.display, frame: latest.token, events },
          gate,
        );
        required(response?.sent === true);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
