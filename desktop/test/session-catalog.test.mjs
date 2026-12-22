// A session opens on what the providers last said and refreshes it behind the turn
// (Providers.opened). Each fake's answer can be held, so "didn't wait" is a fact, not a timing.
import test from "node:test";
import assert from "node:assert/strict";
import { Harness } from "../desktop/harness/index.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { tempDir, tick } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

class Held extends ModelProvider {
  constructor(id, models = [id + "-1"]) {
    super();
    Object.assign(this, { id, name: id, list: models, connected: true, fails: null, gate: null, asked: { status: 0, models: 0 } });
  }
  hold() {
    let open;
    this.gate = new Promise((resolve) => (open = resolve));
    this.release = () => ((this.gate = null), open());
  }
  async answer(part, value) {
    this.asked[part]++;
    await this.gate;
    if (this.fails === part) throw new Error(this.id + " is down");
    return value();
  }
  status() {
    return this.answer("status", () => ({ installed: true, connected: this.connected }));
  }
  models() {
    return this.answer("models", () => this.list.map((id) => ({ id, name: id, efforts: [], available: true, fastModes: { fast: id + "-tier" } })));
  }
}
const setup = async () => {
  const own = new Held("codex");
  const other = new Held("claude");
  const providers = new Providers([own, other]);
  providers.configure({ enabled: () => true });
  await providers.models();
  return { own, other, providers, opening: { provider: "codex", model: "codex-1" } };
};
const age = (providers) => {
  for (const cache of [providers.statusCache, providers.modelCache]) for (const entry of cache.values()) entry.time = 0;
};
const settle = (providers) => Promise.all([providers.statusCache, providers.modelCache].flatMap((cache) => [...cache.values()].map((entry) => entry.loading)));
const ids = (catalog) => catalog.map((model) => model.id);
/** Whether `promise` settles while the held providers stay held. */
const settles = (promise) => Promise.race([promise.then(() => true), tick(50).then(() => false)]);
const quiet = (t) => {
  const original = console.error;
  console.error = () => {};
  t.after(() => (console.error = original));
};

test("a session opens on aged answers at once, and one refresh behind it serves the next", async () => {
  const { own, other, providers, opening } = await setup();
  age(providers);
  own.hold();
  other.hold();
  other.list = ["claude-2"];
  assert.deepEqual(ids(await providers.models({ opening })), ["codex-1", "claude-1"]);
  assert.deepEqual(ids(await providers.models({ opening })), ["codex-1", "claude-1"], "still loading: still the last answer");
  assert.deepEqual([own.asked, other.asked], [{ status: 2, models: 2 }, { status: 2, models: 2 }], "sessions share one refresh");

  const picker = providers.models();
  assert.equal(await settles(picker), false, "a picker still waits for the current list");
  own.release();
  other.release();
  assert.deepEqual(ids(await picker), ["codex-1", "claude-2"]);
  assert.deepEqual(ids(await providers.models({ opening })), ["codex-1", "claude-2"], "the next session has the refreshed list");
  assert.equal([...providers.modelCache.values()].some((entry) => entry.last), false, "a settled answer keeps no older one");
});

test("a first answer, an invalidated one and an explicit refresh are waited for", async () => {
  const { other, providers, opening } = await setup();
  const waits = async (why, start = () => {}) => {
    other.hold();
    start();
    const catalog = providers.models({ opening });
    assert.equal(await settles(catalog), false, why);
    other.release();
    assert.ok(ids(await catalog).includes("claude-1"), why);
  };
  await waits("a sign-in, sign-out or switch", () => providers.invalidate("claude"));
  await waits("everything forgotten", () => providers.invalidate());
  await waits("a status refresh", () => void providers.statuses({ refresh: true }));
  await waits("a model refresh", () => void providers.models({ refresh: true }));
  // A refresh that began before the invalidation can't bring its old answer back.
  age(providers);
  other.hold();
  await providers.models({ opening });
  const stale = other.release;
  providers.invalidate("claude");
  other.connected = false;
  other.hold();
  const catalog = providers.models({ opening });
  stale();
  assert.equal(await settles(catalog), false);
  other.release();
  assert.deepEqual(ids(await catalog), ["codex-1"]);

  const cold = new Held("codex");
  const first = new Providers([cold]);
  cold.hold();
  const listed = first.models({ opening });
  assert.equal(await settles(listed), false, "nothing was ever answered");
  cold.release();
  assert.deepEqual(ids(await listed), ["codex-1"]);
});

test("the turn's own provider is waited for when its last answer can't run the turn; another's isn't", async (t) => {
  quiet(t);
  for (const [why, change, fix] of [
    ["signed out", (p) => (p.connected = false), (p) => (p.connected = true)],
    ["its status failed", (p) => (p.fails = "status"), (p) => (p.fails = null)],
    ["its models failed", (p) => (p.fails = "models"), (p) => (p.fails = null)],
    ["it didn't list the model", (p) => (p.list = ["old"]), (p) => (p.list = [p.id + "-1"])],
  ]) {
    const { own, other, providers, opening } = await setup();
    change(own);
    change(other);
    providers.invalidate();
    const before = ids(await providers.models().catch(() => [])); // As Harness.session reads it.
    fix(own);
    fix(other);

    age(providers);
    other.hold();
    const mine = await providers.models({ opening });
    assert.ok(ids(mine).includes("codex-1"), why + ": the turn has its model again");
    assert.deepEqual(ids(mine).filter((id) => id !== "codex-1" && id !== "old"), before.filter((id) => id.startsWith("claude")), why + ": the other provider is as it last was");
    other.release();
    await settle(providers);
  }
});

test("a switched-off provider's remembered models are not offered to a session", async () => {
  const { providers, opening } = await setup();
  age(providers);
  providers.configure({ enabled: (provider) => provider.id !== "claude" });
  assert.deepEqual(ids(await providers.models({ opening })), ["codex-1"]);
});

test("a fast request's speed is read without waiting for the refresh its session started", async (t) => {
  const { own, other, providers } = await setup();
  const harness = new Harness({ providers, choice: () => "provider", dir: tempDir(t), bridge: null });
  t.after(() => harness.stop());
  age(providers);
  own.hold();
  other.hold();
  const tier = harness.gateway.speedTier("codex", "codex-1", "fast");
  assert.equal(await settles(tier), true);
  assert.equal(await tier, "codex-1-tier");
  own.release();
  other.release();
  await settle(providers);
});

test("a chat turn reaches its reply while every provider's refresh is still out", async (t) => {
  const own = new Held("codex");
  const other = new Held("claude");
  const inferences = [];
  const runner = new (class extends ModelProvider {
    id = "botkins";
    name = "Botkins";
    harness = true;
    async status() {
      return { installed: true, connected: true };
    }
    async openSession(spec) {
      inferences.push(spec.inference.providers.map((each) => [each.name, each.config.models.map((model) => model.id)]));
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
  })();
  const providers = new Providers([own, other, runner]);
  const ws = new Workspace(tempDir(t), providers, () => {});
  t.after(() => ws.harness.stop());
  ws.setPreferences({ harness: "botkins" });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, { provider: "codex", model: "codex-1" });
  await ws.send(chat, "First");
  await settle(providers);

  age(providers);
  own.hold();
  other.hold();
  const asked = other.asked.status;
  const turn = ws.send(chat, "Second");
  const done = await Promise.race([turn.then(() => true), tick(5000).then(() => false)]);
  assert.equal(other.asked.status, asked + 1, "the refresh did start");
  own.release();
  other.release();
  await turn;
  assert.equal(done, true, "the turn didn't wait for it");
  assert.deepEqual(inferences.at(-1), inferences[0], "the session keeps the models it had");
});
