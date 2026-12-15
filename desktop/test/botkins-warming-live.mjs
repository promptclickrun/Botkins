// Run with BOTKINS_ENGINE_BINARY=/path/to/opencode node test/botkins-warming-live.mjs.
// Real pinned Botkins harness, isolated workspace, loopback model and no paid tokens.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { withRuntime } from "./fixtures/parity-runtime.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/default/install.mjs";
import { writeEngineConfig } from "../desktop/providers/botkins/default/config.mjs";
import { WARMING_PROMPT } from "../desktop/harness/botkins-sessions.mjs";

const binary = process.env.BOTKINS_ENGINE_BINARY ?? process.env.BOTKINS_NEXT_BINARY;
class AcceleratedEngine extends BotkinsEngine {
  writeConfig(options) {
    const wrote = super.writeConfig(options);
    if (wrote && this.cacheWarming) {
      const config = JSON.parse(this.writtenConfig);
      assert.deepEqual(config.warming, { interval: "5 minutes", duration: "1 hour", prompt: WARMING_PROMPT });
      // Change only the test server's clock ratio, never the scheduler or gateway.
      Object.assign(config.warming, { interval: "1 second", duration: "12 seconds" });
      writeEngineConfig(this.dirs, config);
    }
    return wrote;
  }
}

try {
  await withRuntime("botkins", async fixture => {
    const { ws, chat, turn, requests } = fixture;
    const pings = [];
    const usage = { prompt_tokens: 4097, prompt_tokens_details: { cached_tokens: 4096 }, completion_tokens: 1, total_tokens: 4098 };
    fixture.background = request => {
      if (request.messages.at(-1).content !== WARMING_PROMPT) return;
      pings.push(request);
      return { text: "OK", usage };
    };
    const send = text => turn(text, () => ({ text: "Hello.", usage }));
    assert.equal(ws.state.settings.cacheWarming, false);
    await send("Use the defaults");
    await sleep(1500);
    assert.equal(requests.length, 1);
    ws.setPreferences({ cacheWarming: true });
    const { requests: [original] } = await send("Use warming right away");
    const saved = chat.messages.map(m => m.text);
    const initial = chat.context.cache.expiresAt;
    assert.ok(initial > Date.now());
    await sleep(13000);
    assert.equal(pings.length, 11);
    const warmed = ws.chatCache(chat.id);
    assert.equal(warmed.requests, 13, "two regular calls and eleven successful cache hits");
    assert.ok(warmed.current.expiresAt > initial);
    assert.equal(chat.context.cache.expiresAt, warmed.current.expiresAt);
    for (const ping of pings) {
      assert.deepEqual(ping.tools, original.tools);
      assert.deepEqual(ping.messages.slice(0, original.messages.length), original.messages);
      assert.deepEqual(ping.messages, pings[0].messages);
    }
    assert.deepEqual(chat.messages.map(m => m.text), saved);
    const { requests: [followUp] } = await turn("Restart the hour", () => {
      const shown = ws.snapshot().chats.find(c => c.id === chat.id).context.cache;
      assert.ok(shown.expiresAt > warmed.current.expiresAt, "accepted follow-up updates the menu before the reply");
      assert.equal(ws.chatCache(chat.id).requests, 13, "no invented cache hits");
      return { text: "Hello.", usage };
    });
    assert.ok(chat.context.cache.expiresAt > warmed.current.expiresAt);
    assert.ok(!JSON.stringify(followUp.messages).includes(WARMING_PROMPT));
    await sleep(1500);
    assert.equal(pings.length, 12);
    ws.setPreferences({ cacheWarming: false });
    await sleep(2300);
    await send("Leave warming off");
    await sleep(1500);
    assert.equal(pings.length, 12);
    assert.equal(requests.length, 16);
    assert.equal(ws.chatCache(chat.id).requests, requests.length);
  }, { mainEngine: ({ dataDir, bridge, env }) => new AcceleratedEngine({
    dataDir, bridge, baseEnv: env,
    install: new EngineInstall({ dir: dataDir + "/default/bin", ...(binary && { onPath: async () => binary }) }),
  }) });
  console.log("PASS: default off, 11 transient keep-alives, clean history, restart and opt-out");
  process.exit(0);
} catch (error) {
  console.error(error);
  process.exit(1);
}
