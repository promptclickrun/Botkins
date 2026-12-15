// A prompt-cache audit of the Botkins harness: the whole app (Workspace, the engine
// program, the gateway) against a stand-in model that records every request. No account needed.
// Run by hand:  node test/botkins-cache-audit-live.mjs [--json] [--legacy | --code-mode]
//   BOTKINS_ENGINE_BIN     a folder that keeps the installed engine between runs (about 100 MB)
//   BOTKINS_ENGINE_BINARY  an engine program to use instead of installing one
//
// A model's prompt cache holds the start of a request. So each request of a chat should begin with
// the whole of the request before it and only add to its end. This runs a chat through what a real
// one goes through (tool calls, follow-up turns, saved memory, the model meter's lines, enough tool
// output for stale results to be cleared, a restart, a second chat of the same bot) and measures,
// for every request the model received:
//   - how much of the request before it is repeated byte for byte at its start (the part a cache
//     can serve), and where the two first differ;
//   - how much of the request is tool definitions, instructions and conversation.
// One kind of request may repeat less: the one in which stale tool output is cleared, in one batch
// (harness/botkins-context.mjs). It is marked "cleared" and counted, never more than once here.
// Exits non-zero when any other request repeats less than the whole of the one before it.
import assert from "node:assert/strict";
import { withRuntime } from "./fixtures/parity-runtime.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/default/install.mjs";
import { botkinsContexts } from "../desktop/harness/botkins-context.mjs";
import { CLEARED_MARKER } from "../desktop/providers/botkins/micro-compaction.mjs";

const asJson = process.argv.includes("--json");
// --legacy runs the same chat on the Botkins legacy harness, to compare.
const legacy = process.argv.includes("--legacy") || process.argv.includes("--standard");
const codeMode = process.argv.includes("--code-mode");
assert.ok(!legacy || !codeMode, "Code Mode is available only on Botkins");
// Read before the fixture replaces the environment.
const BIN = process.env.BOTKINS_ENGINE_BIN ?? process.env.BOTKINS_NEXT_BIN;
const BINARY = process.env.BOTKINS_ENGINE_BINARY ?? process.env.BOTKINS_NEXT_BINARY;

/** A request without its cache marks: the engine moves them from request to request, and they are no part of what is cached. */
const plain = (value) => JSON.stringify(value, (key, each) => (key === "cache_control" || key === "copilot_cache_control" ? undefined : each));

/** What a prompt cache reads of a request, in its order: the tools, the system text, then the conversation. */
function cacheStream(body) {
  const items = body.messages ?? body.input ?? [];
  const system = items.filter((item) => item?.role === "system" || item?.role === "developer");
  if (body.instructions !== undefined) system.unshift(body.instructions);
  if (body.system !== undefined) system.unshift(body.system);
  const rest = items.filter((item) => !system.includes(item));
  return [plain(body.tools ?? []), plain(system), ...rest.map(plain)];
}

/** How many characters two requests share at their start, and where they first differ. */
function sharedStart(before, after) {
  let shared = 0;
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    if (before[i] === after[i]) {
      shared += before[i].length;
      continue;
    }
    let n = 0;
    while (n < before[i].length && n < after[i].length && before[i][n] === after[i][n]) n++;
    const where = i === 0 ? "the tool definitions" : i === 1 ? "the instructions" : "message " + (i - 1);
    return { shared: shared + n, where, was: before[i].slice(Math.max(0, n - 80), n + 160), now: after[i].slice(Math.max(0, n - 80), n + 160) };
  }
  return { shared, where: null };
}

const size = (stream) => stream.reduce((sum, part) => sum + part.length, 0);
const report = [];
/** Adds a turn's requests to the report, each compared with the request before it in `state`'s chat. */
function measure(step, requests, state) {
  for (const { body } of requests) {
    const stream = cacheStream(body);
    const cleared = stream.join("").split(CLEARED_MARKER).length - 1;
    const row = { step, chars: size(stream), tools: (body.tools ?? []).length, toolChars: stream[0].length, instructionChars: stream[1].length, conversationChars: size(stream.slice(2)), cleared };
    if (state.stream) {
      const before = size(state.stream);
      const { shared, where, was, now } = sharedStart(state.stream, stream);
      Object.assign(row, { repeats: shared, of: before, kept: before ? shared / before : 1 });
      if (where && shared < before) Object.assign(row, { differsIn: where, was, now });
      // More results cleared than in the request before: the one batch that rewrites the conversation.
      if (cleared > (state.cleared ?? 0)) row.sweep = true;
    }
    state.stream = stream;
    state.cleared = cleared;
    report.push(row);
  }
}

let failed = false;
try {
  await withRuntime(
    "botkins",
    async ({ ws, bot, chat, turn }) => {
      ws.state.settings.approval = "all";
      assert.equal(ws.state.settings.codeMode, false);
      if (codeMode) ws.setPreferences({ codeMode: true });
      // The model meter adds a line to each tool round's newest result: on, so its lines are in the audit.
      ws.state.settings.modelMeter = "on";
      const named = (tools, name) => {
        const tool = tools.find((each) => each.name === name || each.name.endsWith("_" + name));
        assert.ok(tool, name + " is offered");
        return tool.name;
      };
      // One tool call, then an answer: two requests a turn.
      const decide = (answer, call) => {
        let asked = false;
        return ({ tools }) => {
          assert.equal(tools.some(t => t.name === "execute"), codeMode);
          if (asked) return { text: answer };
          asked = true;
          return call(tools);
        };
      };
      const search = (tools) => codeMode
        ? { name: named(tools, "execute"), arguments: { code: 'const pages = await Promise.all([tools.botkins_wiki_search({query:"greenhouse"}), tools.botkins_wiki_read({path:"notes/greenhouse.md"})]); return JSON.stringify(pages).includes("seed trays") ? "found trays" : "missing"' } }
        : { name: named(tools, "wiki_search"), arguments: { query: "greenhouse" } };
      const read = (page) => (tools) => ({ name: named(tools, "wiki_read"), arguments: { path: page } });
      ws.wiki.write("notes/greenhouse.md", "# Greenhouse\n\n" + "The seed trays are watered at dawn. ".repeat(60) + "\n");
      // Long pages: read one after another, they pass the point where stale tool output is cleared.
      const PAGES = 12;
      for (let i = 0; i < PAGES; i++) ws.wiki.write("notes/bed-" + i + ".md", "# Bed " + i + "\n\n" + ("Row " + i + " holds basil, chard and beans, watered at dawn and checked at dusk. ").repeat(420) + "\n");
      const first = { stream: null };
      const one = await turn("Check the greenhouse.", decide("Checked.", search), { tz: "Europe/London" });
      const content = one.requests[0].messages.find(message => message.role === "system")?.content;
      const system = typeof content === "string" ? content : content.map(block => block.text).join("\n");
      assert.ok(system.startsWith(legacy ? "You are running on the Botkins legacy harness (Pi-based)." : "You are running on the Botkins harness."));
      assert.match(system, /Model: parity-local\. Transport: OpenAI endpoint\./);
      assert.match(system, /The model transport is not the harness\./);
      assert.match(plain(one.requests[0].messages.at(-1)), /Time zone: Europe\/London/);
      if (codeMode) assert.match(plain(one.requests.at(-1).messages.at(-1)), /found trays/);
      measure("turn 1 (new chat)", one.requests, first);
      const two = await turn("Check it again.", decide("Checked again.", search), { tz: "Pacific/Honolulu" });
      assert.match(plain(two.requests[0].messages.at(-1)), /Time zone: Pacific\/Honolulu/);
      measure("turn 2 (changed time zone)", two.requests, first);
      // The bot saves something to its memory: an open chat is told with its next message, and its
      // instructions stay as they began (desktop/session-prompts.mjs).
      ws.memory.save(bot.id, "The person waters the seed trays at dawn.");
      measure("turn 3 (after memory was saved)", (await turn("And once more.", decide("Checked once more.", search))).requests, first);
      for (let i = 0; i < PAGES; i++) measure("turn " + (4 + i) + " (reads a long page)", (await turn("Read bed " + i + ".", decide("Read.", read("notes/bed-" + i + ".md")))).requests, first);
      // Botkins stops and starts again: every session object is let go and nothing is left in memory
      // of what was cleared or which meter lines were sent. The chat's next request must start as
      // its last one did (the engine keeps the conversation; Botkins keeps what it changed in it).
      const provider = ws.providers.require("botkins");
      if (provider.mainEngine) {
        await provider.mainEngine.releaseSessions();
        botkinsContexts.flush();
        botkinsContexts.byBridge.clear();
      } else await provider.releaseSessions();
      measure("turn " + (4 + PAGES) + " (after a restart)", (await turn("Check the greenhouse once more.", decide("Checked.", search))).requests, first);
      // A second chat of the same bot begins with the same tool definitions.
      const other = ws.chat(ws.createChat(bot.id));
      const second = { stream: first.stream.slice(0, 1) };
      measure("new chat, same bot (tool definitions only)", (await turn("Check the greenhouse.", decide("Checked.", search), {}, other)).requests, second);
      void chat;
    },
    legacy ? {} : { mainEngine: ({ dataDir, bridge, env }) => new BotkinsEngine({ dataDir, bridge, baseEnv: env, install: new EngineInstall({ ...(BIN && { dir: BIN }), ...(!BIN && { dir: dataDir + "/default/bin" }), ...(BINARY && { onPath: async () => BINARY }) }) }) },
  );

  const compared = report.filter((row) => row.of !== undefined);
  const sent = report.reduce((sum, row) => sum + row.chars, 0);
  const repeated = compared.reduce((sum, row) => sum + row.repeats, 0);
  const steady = compared.filter((row) => !row.sweep);
  const worst = Math.min(...steady.map((row) => row.kept));
  const start = report[0];
  const summary = {
    engine: legacy ? "legacy" : "botkins",
    codeMode,
    requests: report.length,
    charsSent: sent,
    charsACacheCanServe: repeated,
    share: Number((repeated / sent).toFixed(4)),
    worstKept: Number(worst.toFixed(4)),
    batchesCleared: compared.filter((row) => row.sweep).length,
    largestRequest: Math.max(...report.map((row) => row.chars)),
    firstRequest: { chars: start.chars, tools: start.tools, toolChars: start.toolChars, instructionChars: start.instructionChars },
  };
  if (asJson) console.log(JSON.stringify({ summary, report }, null, 2));
  else {
    console.log("  kept     chars  tools  tool chars  instr chars  cleared  step");
    for (const row of report) {
      const kept = row.of === undefined ? "     -" : (100 * row.kept).toFixed(1).padStart(5) + "%";
      console.log(kept + "  " + String(row.chars).padStart(8) + "  " + String(row.tools).padStart(5) + "  " + String(row.toolChars).padStart(10) + "  " + String(row.instructionChars).padStart(11) + "  " + String(row.cleared).padStart(7) + "  " + row.step + (row.sweep ? "  [stale tool output cleared in this request]" : ""));
      if (row.differsIn && !row.sweep) console.log("          differs in " + row.differsIn + "\n            was: " + JSON.stringify(row.was) + "\n            now: " + JSON.stringify(row.now));
    }
    console.log("\n" + JSON.stringify(summary, null, 2));
  }
  // Within a chat every request repeats the whole of the one before it, but the one that clears a batch.
  const broken = steady.filter((row) => row.repeats !== row.of);
  if (broken.length) {
    failed = true;
    console.error("FAILED: " + broken.length + " request(s) did not repeat the request before them: " + broken.map((row) => row.step + " (" + (100 * row.kept).toFixed(1) + "%)").join(", "));
  }
  if (summary.batchesCleared > 1) {
    failed = true;
    console.error("FAILED: stale tool output was cleared in " + summary.batchesCleared + " requests; one batch is expected here.");
  }
} catch (error) {
  failed = true;
  console.error("FAILED:", error?.stack ?? error);
}
process.exit(failed ? 1 : 0);
