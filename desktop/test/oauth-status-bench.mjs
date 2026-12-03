// What one visible window flush costs while a bot streams, through the real Workspace.snapshot and
// window push, with 0 or several signed-in OAuth MCP servers. Fixtures only: nothing is fetched.
// Not part of `npm test`:  node test/oauth-status-bench.mjs [servers...] [--samples N]
import { createWindowPush } from "../desktop/window-push.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--samples");
const samples = at >= 0 ? Number(args[at + 1]) : 400;
const counts = args.filter((a, i) => /^\d+$/.test(a) && i !== at + 1).map(Number);

async function measure(servers) {
  const cleanups = [];
  const dir = tempDir({ after: (fn) => cleanups.push(fn) });
  let session;
  const fake = fakeClient(undefined, { send: (id, options, s) => ((session = s), new Promise(() => {})) });
  const ws = new Workspace(dir, fake.client, () => {}, { oauthPort: 0, openExternal: async () => {} });
  for (let i = 0; i < servers; i++) {
    const id = ws.integrations.saveServer({ name: "oauth-" + i, type: "http", url: "https://mcp" + i + ".example/mcp", oauth: { clientId: "client-" + i } });
    ws.integrations.oauth.write(ws.integrations.server(id), { issuer: "https://as" + i + ".example", accessToken: "a".repeat(800), refreshToken: "r".repeat(400), expiresAt: 4e12, scope: "tools.read tools.write" });
  }
  ws.send(ws.createChat("pip"), "Stream something").catch(() => {});
  for (let i = 0; !session && i < 500; i++) await tick(2);
  const delta = (n) => session.emit({ type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "word " + n + " " } });
  delta(0);
  let hot = 0;
  const push = createWindowPush({ snapshot: () => ws.snapshot(), send: () => {}, sendHot: () => void hot++, later: () => 0 });
  push.flush();
  if (!Object.keys(ws.snapshot().streams).length) throw new Error("no stream is showing");
  const times = [];
  for (let n = 1; n <= samples + 50; n++) {
    delta(n);
    const start = performance.now();
    push.flush();
    if (n > 50) times.push(performance.now() - start);
  }
  if (!hot) throw new Error("no hot message was sent: the streaming path was not measured");
  for (const fn of cleanups) fn();
  times.sort((a, b) => a - b);
  return { median: times[Math.floor(times.length / 2)], p95: times[Math.floor(times.length * 0.95)] };
}

for (const servers of counts.length ? counts : [0, 5, 20]) {
  const { median, p95 } = await measure(servers);
  console.log(JSON.stringify({ servers, samples, median: +median.toFixed(4), p95: +p95.toFixed(4) }));
}
process.exit(0);
