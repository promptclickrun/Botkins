import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { changeSettings, resolveLoadedHarnessSettings } from "../desktop/preferences.mjs";
import { migrateHarnessRow } from "../desktop/harness/engines.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { classifyProviderCache, TTL_1H_MS } from "../desktop/cache-windows.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/default/install.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { sessionPrompt } from "../desktop/providers/botkins/session-prompt.mjs";
import { promptHooks } from "../desktop/providers/botkins/capabilities/prompt.capability.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { withRuntime } from "./fixtures/parity-runtime.mjs";

test("saved names, notices and writes from older clients normalize without changing the pick", () => {
  for (const [old, id] of [["next", "botkins"], ["standard", "legacy"]]) {
    for (const picked of [true, false]) {
      const saved = { harness: "botkins", harnessPicked: true, harnessEngine: old, harnessEnginePicked: picked, harnessDefaultsVersion: 1,
        harnessMigrationNotice: { version: 1, fromEngine: "standard", toEngine: "next" } };
      const loaded = resolveLoadedHarnessSettings(saved);
      assert.equal(loaded.harnessEngine, id);
      assert.equal(loaded.harnessEnginePicked, picked);
      assert.deepEqual(loaded.harnessMigrationNotice, { version: 1, fromEngine: "legacy", toEngine: "botkins" });
      assert.deepEqual(resolveLoadedHarnessSettings(loaded), loaded);
      assert.equal(changeSettings(loaded, { harnessEngine: old }).harnessEngine, id);
      assert.equal(changeSettings(loaded, { harnessEngine: id }).harnessEngine, id);
    }
  }
  assert.equal(resolveLoadedHarnessSettings({}, { isNew: true }).harnessEngine, "botkins");
  assert.throws(() => changeSettings({}, { harnessEngine: "unknown" }), /Botkins/);
});

test("old remote clients still see the correct selection without changing host storage", () => {
  for (const [canonical, wire] of [["botkins", "next"], ["legacy", "standard"]]) {
    const settings = Object.freeze({ harness: "botkins", harnessEngine: canonical });
    const part = baseParts({ settings }, {}).settings;
    assert.deepEqual(part, { harness: "botkins", harnessEngine: wire });
    assert.equal(changeSettings(settings, { harnessEngine: part.harnessEngine }).harnessEngine, canonical);
  }
  assert.equal(Object.hasOwn(baseParts({}, {}).settings, "harnessEngine"), false);
});

test("both built-in harnesses keep their requested prompt cache lifetime", () => {
  for (const harness of ["next", "standard", "botkins", "legacy"]) {
    assert.equal(classifyProviderCache({ provider: "claude", harness, cacheRetention: "long" }).ttlRequestedMs, TTL_1H_MS);
  }
});

test("only harness metadata on historical rows is renamed, never model IDs or session keys", () => {
  const row = { harnessEngine: "standard", model: { model: "next", harness: "next" }, sessions: { botkins: { ref: "standard" } } };
  migrateHarnessRow(row);
  migrateHarnessRow(row);
  assert.deepEqual(row, { harnessEngine: "legacy", model: { model: "next", harness: "botkins" }, sessions: { botkins: { ref: "standard" } } });
  const pi = { harness: "pi", model: { harness: "pi" } };
  migrateHarnessRow(pi);
  assert.deepEqual(pi, { harness: "pi", model: { harness: "pi" } });
});

test("use existing installations and native sessions in place; fresh installs use the default folder", (t) => {
  const dataDir = tempDir(t);
  assert.equal(new BotkinsEngine({ dataDir }).dataRoot, join(dataDir, "default"));
  const original = join(dataDir, "next");
  mkdirSync(original);
  writeFileSync(join(original, "sessions.json"), JSON.stringify({ chat: { ref: "native" } }));
  const engine = new BotkinsEngine({ dataDir });
  assert.equal(engine.dirs.root, join(original, "engine"));
  assert.equal(engine.sessions.get("chat").ref, "native");
});

test("renaming the last engine is not a switch: keep the native session and fork it even before first send", async (t) => {
  const dataDir = tempDir(t);
  const file = join(dataDir, "engines.json");
  writeFileSync(file, JSON.stringify({ chat: { engine: "next" }, other: { engine: "standard" } }));
  const main = { forkSession: async () => "fork", openSession: async () => ({ id: "kept" }),
    releaseSession: async () => assert.fail("must not evict the conversation"),
    sessions: { delete: () => assert.fail("must not discard the session reference") } };
  const provider = new BotkinsHarnessProvider({ dataDir, mainEngine: main, engine: () => "botkins" });
  assert.equal(await provider.forkSession("chat", {}), "fork");
  const session = await provider.openSession({ sessionId: "chat", handlers: {} });
  assert.equal(session.id, "kept");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved, { chat: { engine: "botkins" }, other: { engine: "legacy" }, fork: { engine: "botkins" } });
});

test("both turn prompts name the actual harness, not the model transport", async () => {
  const model = { model: "claude-opus-5-5", source: "botkins-claude" };
  for (const spec of [{}, { unattended: true }, { unattended: true, sourcesOnly: true }, { temporary: true, helper: true }]) {
    const handlers = {};
    promptHooks({ on: (name, handler) => { handlers[name] = handler; } }, { spec, model });
    const legacy = (await handlers.before_agent_start()).systemPrompt;
    const current = sessionPrompt(spec, { model });
    assert.match(current, /^You are running on the Botkins harness\./);
    assert.doesNotMatch(current, /Pi-based/);
    assert.match(legacy, /^You are running on the Botkins legacy harness \(Pi-based\)\./);
    for (const text of [current, legacy]) {
      assert.match(text, /Model: claude-opus-5-5\. Transport: Claude SDK\./);
      assert.match(text, /The model transport is not the harness\./);
    }
  }
});

// Always exercise the bundled fallback. With the pinned binary supplied, run the
// same real Workspace turns through the default engine. No model account is used.
const binary = process.env.BOTKINS_ENGINE_BINARY;
for (const engine of binary ? ["legacy", "botkins"] : ["legacy"]) {
  test(`${engine}: chat, routine, task and child requests identify their own model at the endpoint`, async () => {
    const options = engine === "legacy" ? {} : {
      mainEngine: ({ dataDir, env, bridge }) => new BotkinsEngine({ dataDir, baseEnv: env, bridge,
        install: new EngineInstall({ dir: join(dataDir, "default", "bin"), onPath: async () => binary }) }),
    };
    await withRuntime("botkins", async ({ ws, bot, turn, altModel }) => {
      const check = ({ messages, model }) => {
        const content = messages.find(message => message.role === "system")?.content;
        const text = Array.isArray(content) ? content.map(block => block.text).join("\n") : content;
        assert.ok(text.startsWith(engine === "legacy" ? "You are running on the Botkins legacy harness (Pi-based)." : "You are running on the Botkins harness."));
        assert.ok(text.includes(`Model: ${model}. Transport: OpenAI endpoint.`));
        assert.match(text, /The model transport is not the harness\./);
        return { text: "Checked." };
      };
      for (const fields of [{ scheduleId: "daily" }, { taskId: "job" }]) {
        const { run } = await turn("Report the current state.", check, fields, ws.chat(ws.createChat(bot.id)));
        assert.equal(run.scheduleId ?? run.taskId, fields.scheduleId ?? fields.taskId);
      }
      let sent = false, child = false;
      await turn("Delegate the check.", request => {
        const done = check(request);
        if (request.model === "parity-cheap") child = true;
        if (sent) return done;
        sent = true;
        const name = request.tools.find(tool => tool.name.endsWith("subagent_run"))?.name;
        assert.ok(name);
        return { name, arguments: { async: false, task: "Inspect the fixture.", model: altModel, readonly: true } };
      });
      assert.ok(child, "the child reached the endpoint on its own model");
    }, options);
  });
}

test("a Claude model can use a different transport, and a missing route is not guessed from its name", () => {
  for (const [source, transport] of [["botkins-copilot-claude", "GitHub Copilot"], ["botkins-openrouter-responses", "OpenRouter"], ["botkins-chatgpt", "ChatGPT"], ["botkins-opencode", "OpenCode"]]) {
    const prompt = sessionPrompt({}, { model: { model: "claude-opus", source } });
    assert.ok(prompt.includes(`Transport: ${transport}`), source);
    assert.doesNotMatch(prompt, /Claude SDK/);
  }
  const prompt = sessionPrompt({}, { model: { model: "claude-opus", source: "unrecognized" } });
  assert.doesNotMatch(prompt, /Claude SDK|unrecognized/);
});
