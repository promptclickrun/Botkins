// The real JavaScript link host with the demo backend, for the end-to-end test of the Rust client.
// Usage: node host.mjs <folder>. It listens on a free 127.0.0.1 port and talks over stdin and stdout, one JSON
// object per line: it says `{"ready":true,"port":N,"bot":"<id>"}` once it listens, then answers each command
// `{"id":N,"cmd":"..."}` with `{"id":N,"ok":true,"result":...}` or `{"id":N,"ok":false,"error":"..."}`.
//   pairing                 a new pairing code
//   call {method, args}     a call on the backend, as the owner (it changes the computer's state)
//   close                   stops listening and forgets the sessions (the computer goes away)
//   open                    listens again on the same port (the computer comes back)
//   rename {name}           names this computer
//   fill {chats}            gives it that many more chats, each with a long title
//   devices                 how many devices are paired
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { LinkHost } from "../../../../desktop/desktop/link/server.mjs";
import { MockBackend } from "../../../../mobile/link-host/mock-backend.mjs";

const free = await new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
const backend = new MockBackend({ speed: 0.05 });
const link = new LinkHost({ relay: false, dir: process.argv[2], backend, port: free, extraHosts: ["127.0.0.1"] });
await link.setEnabled(true);
const say = (value) => process.stdout.write(JSON.stringify(value) + "\n");
say({ ready: true, port: link.port, bot: backend.state.bots[0].id });

const commands = {
  pairing: async () => ({ code: link.startPairing().code }),
  call: async ({ method, args = [] }) => (await backend.call(method, args, { principal: { kind: "owner" } })) ?? null,
  close: async () => void (await link.close()),
  open: async () => void (await link.setEnabled(true)),
  rename: async ({ name }) => link.renameHost(name),
  fill: async ({ chats }) => {
    const [bot] = backend.state.bots;
    for (let at = 0; at < chats; at++) backend.state.chats.push({ id: "filled-" + at, botId: bot.id, title: `Filled ${at} ` + "word ".repeat(80), messages: [], time: Date.now() - at, createdAt: Date.now() - at });
  },
  devices: async () => ({ count: link.store.data.devices?.length ?? Object.keys(link.store.data.devices ?? {}).length }),
};
const lines = createInterface({ input: process.stdin });
let queue = Promise.resolve();
lines.on("line", (line) => {
  queue = queue.then(async () => {
    let command;
    try {
      command = JSON.parse(line);
      say({ id: command.id, ok: true, result: (await commands[command.cmd](command)) ?? null });
    } catch (error) {
      say({ id: command?.id, ok: false, error: String(error?.message ?? error) });
    }
  });
});
lines.on("close", async () => {
  await link.stop();
  process.exit(0);
});
