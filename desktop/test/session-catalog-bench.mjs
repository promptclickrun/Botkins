// How long a chat turn waits before its MCP servers are ready (`run.timing.mcp`, turn-timing.mjs)
// when what the providers last said has aged, through the real Workspace, Harness and Providers.
// The turn runs on a quick provider; an unrelated one takes `delay` ms per answer. Fixtures only:
// no program starts and nothing is fetched. Not part of `npm test`:
//   node test/session-catalog-bench.mjs [delays...] [--samples N] [--root <another checkout's desktop folder>]
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tempDir, tick } from "./fake-copilot.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : fallback);
const samples = Number(option("--samples", 5));
const root = resolve(option("--root", join(import.meta.dirname, "..")));
const delays = args.length ? args.map(Number) : [600, 2500, 3400];
const load = (path) => import(pathToFileURL(join(root, path)).href);
const { ModelProvider, ProviderSession, Providers } = await load("desktop/providers/index.mjs");
const { Workspace } = await load("test/starter.mjs");

class Timed extends ModelProvider {
  constructor(id, delay) {
    super();
    Object.assign(this, { id, name: id, delay });
  }
  async status() {
    await tick(this.delay);
    return { installed: true, connected: true };
  }
  async models() {
    await tick(20);
    return [{ id: this.id + "-1", name: this.id, efforts: [], available: true }];
  }
}
class Runner extends ModelProvider {
  id = "botkins";
  name = "Botkins";
  harness = true;
  async status() {
    return { installed: true, connected: true };
  }
  async openSession(spec) {
    return new (class extends ProviderSession {
      id = spec.sessionId;
      async send() {
        return { text: "Done." };
      }
      async currentModel() {
        return { model: spec.model.model };
      }
    })();
  }
}
const middle = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];

for (const delay of delays) {
  const cleanups = [];
  const providers = new Providers([new Timed("codex", 20), new Timed("claude", delay), new Runner()]);
  const ws = new Workspace(tempDir({ after: (fn) => cleanups.push(fn) }), providers, () => {});
  ws.setPreferences({ harness: "botkins" });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, { provider: "codex", model: "codex-1" });
  const caches = [providers.statusCache, providers.modelCache];
  const settle = () => Promise.all(caches.flatMap((cache) => [...cache.values()].map((entry) => entry.loading)));
  /** One turn's wait, after `prepare` has set what the providers' answers are worth. */
  const turn = async (prepare) => {
    await settle();
    prepare();
    await ws.send(chat, "Hello");
    return ws.state.runs.find((run) => run.chatId === chat).timing.mcp; // The newest run is first.
  };
  const cases = {
    fresh: () => {},
    aged: () => caches.forEach((cache) => [...cache.values()].forEach((entry) => (entry.time = 0))),
    invalidated: () => providers.invalidate(),
  };
  await turn(() => {});
  const result = {};
  for (const [name, prepare] of Object.entries(cases)) {
    const times = [];
    for (let i = 0; i < samples; i++) times.push(await turn(prepare));
    result[name] = middle(times);
  }
  console.log(JSON.stringify({ unrelatedProviderMs: delay, samples, mcpMs: result }));
  await settle();
  await ws.harness.stop();
  for (const fn of cleanups) fn();
}
process.exit(0);
