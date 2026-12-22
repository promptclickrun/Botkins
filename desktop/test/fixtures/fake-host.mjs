// A stand-in for `botkins-host` that speaks the shell's contract (rust/crates/bk-proto/src/shell.rs),
// for tests of the shell. Started as `node fake-host.mjs --root <folder> run --shell [--trial|--live]`.
//
// It prints the one line `Started`, listens on a socket, answers `hello` (with the secret in the file
// `boot`) and `window.attach` (asking the shell to wrap a key first, as the real workspace does while
// it opens), answers `window.whole` with a `shell.state`, passes `window.call` to a few little
// answers, and answers `shell.quit`. A page call named `fake.*` is a test's way to make the host do
// something:
//
//   fake.state [patch]            sends `shell.state` (a request) and answers what the shell answered
//   fake.hot [message]            sends the event `shell.hot`
//   fake.event [method, params]   sends any event
//   fake.request [method, params] sends any request; answers { value, bytes: base64 }
//   fake.log                      the requests and events this host has had
//   fake.drop                     closes the connection and keeps listening (the workspace started again)
//   fake.crash                    ends the process
//
// Environment: FAKE_HOST_STUBBORN=1 ignores its input closing and the polite signal.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Answer, Peer, RpcError } from "../../desktop/shell/ipc.mjs";

const args = process.argv.slice(2);
const root = args[args.indexOf("--root") + 1];
const stubborn = process.env.FAKE_HOST_STUBBORN === "1";
const SECRET = "0123456789abcdef0123456789abcdef";
const run = join(root, "run");
mkdirSync(run, { recursive: true });
const boot = join(run, "boot");
writeFileSync(boot, SECRET + "\n", { mode: 0o600 });
// A socket's path is short: the folder of a test can be long.
const socket = join(mkdtempSync(join(tmpdir(), "bk-")), "hub.sock");
const record = (entry) => writeFileSync(join(root, "fake-host-notes.jsonl"), JSON.stringify(entry) + "\n", { flag: "a" });
record({ started: { args } });

const seen = [];
let peer = null;
let epoch = 0;
let saved = false;

const handlers = {
  async request(method, params, { bytes }) {
    seen.push({ method, params, bytes: bytes.length });
    switch (method) {
      case "hello":
        if (params?.role !== "shell") throw new RpcError("The workspace has no use for that.", "UNKNOWN_ROLE");
        if (params.boot !== SECRET) throw new RpcError("The boot secret is wrong.", "BOOT");
        return { epoch: "epoch-" + ++epoch, version: "0.0.0-fake", data_dir: join(root, "data"), protocol: Number(process.env.FAKE_HOST_PROTOCOL ?? 1) };
      case "window.attach": {
        // The workspace opens its data with the shell's key store while it attaches.
        const wrapped = await peer.request("shell.wrap", { text: "vault-key" });
        const opened = await peer.request("shell.unwrap", { data: wrapped.data });
        record({ attach: params, wrapped, opened });
        return { version: "0.0.0-fake", appearance: "light", background: { keepRunning: true }, quickChat: null, holdDictate: null, busy: false, selection: 0 };
      }
      case "window.whole": {
        await peer.request("shell.state", { seq: 1, base: 0, set: { chats: [{ id: "a", title: "A" }], settings: { appearance: "light" } }, gone: [], lists: {} });
        return { seq: 1 };
      }
      case "window.seen":
        return null;
      case "window.frame":
        return { html: "<p>frame " + params.id + "</p>", csp: "default-src 'none'" };
      case "window.file":
        return { name: "clip.mp4", mime: "video/mp4", size: 10, version: "v1" };
      case "window.filePart": {
        const part = Buffer.from("0123456789").subarray(params.offset, params.offset + params.length);
        return new Answer(null, part);
      }
      case "window.call":
        return call(params);
      case "shell.quit":
        saved = true;
        record({ quit: true });
        return true;
      default:
        throw new RpcError("Unknown method: " + method, "UNKNOWN_METHOD");
    }
  },
  event(method, params) {
    seen.push({ event: method, params });
  },
  closed() {
    record({ closed: true });
  },
};

async function call({ from, name, args: given }) {
  if (name === "fake.state") return peer.request("shell.state", given[0]);
  if (name === "fake.hot") return void peer.event("shell.hot", given[0]);
  if (name === "fake.event") return void peer.event(given[0], given[1] ?? null);
  if (name === "fake.request") {
    const answer = await peer.request(given[0], given[1] ?? null, { withBytes: true });
    return { value: answer.value, bytes: Buffer.from(answer.bytes).toString("base64") };
  }
  if (name === "fake.log") return seen;
  if (name === "fake.drop") {
    setImmediate(() => peer.close());
    return null;
  }
  if (name === "fake.crash") {
    setImmediate(() => process.exit(1));
    return null;
  }
  if (name === "slow") return new Promise(() => {});
  if (name === "speak") return { parts: [{ audio: Buffer.from([1, 2, 3]).toString("base64"), format: "wav" }] };
  if (name === "refuse") throw new RpcError("Not on this computer.", "REFUSED");
  return { from, name, args: given };
}

const server = net.createServer((stream) => {
  peer?.close();
  peer = new Peer(stream, handlers);
});
server.listen(socket, () => {
  process.stdout.write(JSON.stringify({ socket, boot, pid: process.pid, version: "0.0.0-fake" }) + "\n");
});

process.stdin.resume();
process.stdin.on("end", () => {
  record({ inputClosed: true, saved });
  if (!stubborn) process.exit(0);
});
if (process.platform !== "win32") process.on("SIGUSR1", () => record({ look: true }));
process.on("SIGTERM", () => {
  record({ signal: "SIGTERM" });
  if (!stubborn) process.exit(0);
});
