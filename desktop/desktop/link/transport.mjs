// One child per enabled Link, shared by direct HTTP, relay seats and WebRTC.
// It owns sockets. The workspace owns keys, authorization, and application calls.
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";

export class LinkTransport {
  channels = new Map();
  sequence = 0;

  constructor(execPath = process.execPath) {
    this.execPath = execPath;
  }

  get pid() { return this.child?.pid; }

  start() {
    // Do not forward provider tokens, launch flags or the workspace's environment.
    const env = {};
    for (const key of ["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TEMP", "TMP", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    const child = fork(new URL("./transport-child.mjs", import.meta.url), [], {
      execPath: this.execPath, execArgv: [], env, windowsHide: true,
      serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    this.child = child;
    const lost = () => {
      if (child === this.child) this.detach();
    };
    child.on("error", () => { child.kill(); lost(); });
    child.once("exit", lost);
    child.on("message", ({ id, message }) => {
      if (child === this.child) this.channels.get(id)?.emit("message", message);
    });
    return child;
  }

  detach() {
    this.child = null;
    const channels = [...this.channels.values()];
    this.channels.clear();
    for (const channel of channels) channel.emit("exit");
  }

  close() {
    const child = this.child;
    if (!child) return;
    this.detach();
    const stopped = new Promise(resolve => child.once("close", resolve));
    child.kill();
    return stopped;
  }

  open(kind, options) {
    const child = this.child ?? this.start();
    const id = ++this.sequence;
    const channel = new EventEmitter();
    this.channels.set(id, channel);
    channel.pid = child.pid;
    channel.postMessage = message => {
      if (child.connected && this.channels.has(id)) child.send({ id, message });
    };
    channel.terminate = () => {
      if (!this.channels.delete(id)) return;
      channel.emit("exit");
      if (!this.channels.size) return this.close();
      if (child.connected) child.send({ id, close: true });
    };
    child.send({ id, kind, options });
    return channel;
  }
}

// Transport-to-workspace requests. Only one outstanding part per follow. A slow
// phone skips intermediate updates instead of building a second queue in IPC.
export function dispatch(channel, serve) {
  const active = new Map();
  channel.once("exit", () => {
    for (const call of active.values()) call.cancel();
    active.clear();
  });
  channel.on("message", async ({ request, input, cancel, credit, pressure }) => {
    if (!request) return;
    if (cancel) return active.get(request)?.cancel();
    if (credit) {
      const call = active.get(request);
      if (call) { call.ready = true; call.pressure = pressure; }
      return;
    }
    const gone = Promise.withResolvers();
    const controller = new AbortController();
    const call = {
      ready: input.ready, pressure,
      cancel() { controller.abort(); gone.resolve(); active.delete(request); },
    };
    active.set(request, call);
    const push = input.follow ? {
      closed: controller.signal,
      ready: () => call.ready && !controller.signal.aborted,
      pressure: () => call.pressure,
      send(part) {
        if (!call.ready || controller.signal.aborted) return;
        call.ready = false;
        channel.postMessage({ request, part });
      },
    } : undefined;
    try {
      const result = await serve({ ...input, push, gone: gone.promise });
      if (active.has(request)) channel.postMessage({ request, result });
    } catch {
      channel.postMessage({ request, result: { status: 500, body: Buffer.from('{"error":"failed"}'), json: true } });
    } finally {
      active.delete(request);
    }
  });
}
