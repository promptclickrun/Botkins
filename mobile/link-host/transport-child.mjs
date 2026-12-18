// A private IPC channel is the only path back into the workspace.
import { EventEmitter } from "node:events";
import { listenHttp } from "./http.mjs";
import { runSocket } from "./relay-socket.mjs";
import { runPeer } from "./peer-worker.mjs";

const channels = new Map();
process.once("disconnect", () => process.exit(0));
process.on("message", ({ id, kind, options, message, close }) => {
  if (kind) {
    const channel = new EventEmitter();
    channels.set(id, channel);
    channel.postMessage = message => {
      if (process.connected && channels.has(id)) process.send({ id, message });
    };
    channel.serve = requests(channel);
    if (kind === "http") listenHttp(channel, options);
    if (kind === "relay") runSocket(channel, options);
    if (kind === "peer") runPeer(channel, options);
  } else if (close) {
    const channel = channels.get(id);
    channels.delete(id);
    channel?.emit("close");
  } else {
    channels.get(id)?.emit("message", message);
  }
});

function requests(channel) {
  let sequence = 0;
  const active = new Map();
  channel.on("message", ({ request, part, result }) => {
    const call = active.get(request);
    if (!call) return;
    if (part) call.send(part);
    else call.resolve(result);
  });
  channel.once("close", () => {
    for (const call of active.values()) call.resolve({ status: 503 });
  });
  return async ({ push, gone, ...input }) => {
    const request = ++sequence;
    const reply = Promise.withResolvers();
    let timer;
    function credit() {
      if (push.closed.aborted) return;
      if (push.ready()) channel.postMessage({ request, credit: true, pressure: push.pressure?.() ?? 0 });
      else timer = setTimeout(credit, 20);
    }
    active.set(request, {
      resolve: reply.resolve,
      send(part) { push.send(part); credit(); },
    });
    const cancel = () => reply.resolve(null);
    push?.closed.addEventListener("abort", cancel, { once: true });
    try {
      const ready = push?.ready();
      channel.postMessage({ request, input: { ...input, follow: !!push, ready }, pressure: push?.pressure?.() ?? 0 });
      if (push && !ready) credit();
      const result = gone ? await Promise.race([reply.promise, gone]) : await reply.promise;
      if (result) return result;
      channel.postMessage({ request, cancel: true });
      return { status: 503, body: Buffer.alloc(0) };
    } finally {
      push?.closed.removeEventListener("abort", cancel);
      clearTimeout(timer);
      active.delete(request);
    }
  };
}
