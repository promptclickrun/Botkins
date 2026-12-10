// What a provider's prompt cache really serves across the turns of one chat, live: real turns on
// this computer's sign-ins, through the gateway (desktop/harness). It needs the provider signed in
// here, costs a few requests of it (about 60,000 input tokens a case), and is not part of
// `npm test`. Every folder is the script's own; the Botkins app's own data is not touched.
//   node test/cache-turns-live.mjs pi:copilot:gemini-4-neon [botkins:copilot:claude-haiku-5.5 ...]
//   node test/cache-turns-live.mjs next:copilot:gemini-4-neon     the Botkins harness on its Next engine
//   CACHE_GAP_MS=20000 …    the pause between the two turns (the default is 5 seconds)
//   BOTKINS_NEXT_BIN=<dir>  keeps the installed Next engine between runs
// For each request it prints what the provider said it read from its cache, beside how much of the
// request before it was repeated byte for byte at its start (what a cache could have read). The
// first is the provider's doing; the second is Botkins'.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness } from "../desktop/harness/index.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { ClaudeProvider } from "../desktop/providers/claude/index.mjs";
import { CodexProvider } from "../desktop/providers/codex/index.mjs";
import { PiProvider } from "../desktop/providers/pi/index.mjs";
import { OmpProvider } from "../desktop/providers/omp/index.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { NextEngine } from "../desktop/providers/botkins/next/index.mjs";
import { EngineInstall } from "../desktop/providers/botkins/next/install.mjs";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";

const CASES = process.argv.slice(2).filter((arg) => !arg.startsWith("-")).map((each) => {
  const [harnessId, provider, ...model] = each.split(":");
  return { harnessId, provider, model: model.join(":") };
});
if (!CASES.length) {
  console.error("Name a case: <pi|omp|botkins|next>:<provider>:<model>, such as pi:copilot:gemini-4-neon");
  process.exit(2);
}
const GAP_MS = Number(process.env.CACHE_GAP_MS) || 5000;
const dir = mkdtempSync(join(tmpdir(), "botkins-cache-live-"));
const bridge = new ToolBridge();
let engine = "standard";
const copilot = new CopilotProvider({ baseDirectory: join(dir, "copilot"), workingDirectory: dir });
const pi = new PiProvider({ dataDir: join(dir, "pi"), bridge });
const omp = new OmpProvider({ dataDir: join(dir, "omp"), bridge, packages: pi.packages });
const next = new NextEngine({ dataDir: join(dir, "botkins-harness"), bridge, ...(process.env.BOTKINS_NEXT_BIN && { install: new EngineInstall({ dir: process.env.BOTKINS_NEXT_BIN }) }) });
const botkins = new BotkinsHarnessProvider({ dataDir: join(dir, "botkins-harness"), engine: () => engine, next });
const owners = [copilot];
// A Claude or ChatGPT plan is this computer's own sign-in, used where it is (never copied).
if (CASES.some((each) => each.provider === "claude")) owners.push(new ClaudeProvider({}));
if (CASES.some((each) => each.provider === "codex")) owners.push(new CodexProvider({}));
const providers = new Providers([...owners, pi, omp, botkins]);
providers.configure({ enabled: () => true });
let choice = "pi";
const harness = new Harness({ providers, choice: () => choice, dir, bridge });

/** A request without its cache marks, in the order a cache reads it: tools, system text, conversation. */
const plain = (value) => JSON.stringify(value, (key, each) => (key === "cache_control" || key === "copilot_cache_control" ? undefined : each));
function cacheStream(body) {
  const items = body.messages ?? body.input ?? [];
  const system = [...(body.system !== undefined ? [body.system] : []), ...(body.instructions !== undefined ? [body.instructions] : []), ...items.filter((item) => item?.role === "system" || item?.role === "developer")];
  return [plain(body.tools ?? []), plain(system), ...items.filter((item) => item?.role !== "system" && item?.role !== "developer").map(plain)];
}
function keptOf(before, after) {
  const total = before.reduce((sum, part) => sum + part.length, 0);
  let shared = 0;
  for (let i = 0; i < Math.min(before.length, after.length); i++) {
    if (before[i] === after[i]) {
      shared += before[i].length;
      continue;
    }
    let n = 0;
    while (n < before[i].length && n < after[i].length && before[i][n] === after[i][n]) n++;
    return { kept: (shared + n) / total, where: i === 0 ? "the tool definitions" : i === 1 ? "the instructions" : "message " + (i - 1), was: before[i].slice(Math.max(0, n - 60), n + 100), now: after[i].slice(Math.max(0, n - 60), n + 100) };
  }
  return { kept: total ? shared / total : 1, where: null };
}

// Every request as the gateway sends it on: read where it leaves for the provider.
const sent = [];
const forward = harness.gateway.fetch;
harness.gateway.fetch = (url, init) => {
  try {
    if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
  } catch {}
  return forward(url, init);
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Long enough for every provider's cache to keep it (about 12,000 tokens), and the same on every run of one case.
const guide = (word) => "You are a test bot named " + word + ". Follow the person's instructions exactly.\n\n# House rules\n" + Array.from({ length: 420 }, (_, i) => "Rule " + (i + 1) + ": when asked about item " + (i + 1) + ", answer plainly, in one sentence, and never invent a value for it.").join("\n");
let failed = false;
try {
  if (CASES.some((each) => each.provider === "copilot")) await copilot.models();
  const catalog = await providers.models();
  for (const { harnessId, provider, model } of CASES) {
    const label = harnessId + " × " + provider + " " + model;
    engine = harnessId === "next" ? "next" : "standard";
    choice = harnessId === "next" ? "botkins" : harnessId;
    try {
      const entry = catalog.find((m) => m.provider === provider && m.id === model);
      if (!entry) throw new Error(model + " isn't in " + provider + "'s catalog here.");
      const selection = { provider, model, ...((entry.efforts ?? []).includes("low") && { reasoningEffort: "low" }) };
      const via = harness.via(selection);
      const runner = harness.runner(selection, via);
      const hosted = await harness.session(selection, via);
      // A word of this run's own, so no earlier run's cache answers for this one.
      const word = "quince-" + Math.random().toString(36).slice(2, 8);
      const usage = [];
      const spec = (established) => ({
        sessionId: "cache-" + word,
        established,
        hasReplies: established,
        folder: dir,
        model: hosted.model,
        inference: hosted.inference,
        instructions: guide(word),
        context: "",
        cacheRetention: "long",
        tools: [{ name: "secret_word", description: "Returns today's secret word.", parameters: { type: "object", properties: {} }, handler: async () => JSON.stringify({ word }) }],
        skills: { directories: [], disabled: [] },
        mcpServers: {},
        history: () => [],
        approval: "all",
        handlers: { permission: async () => ({ allow: true }), question: async () => ({ answer: "" }) },
      });
      const from = sent.length;
      const rows = [];
      let stream = null;
      const turn = async (name, session, prompt) => {
        const usageFrom = usage.length;
        const sentFrom = sent.length;
        await session.send({ prompt });
        const requests = sent.slice(sentFrom);
        usage.slice(usageFrom).forEach((used, index) => {
          const body = requests[index];
          const next = body ? cacheStream(body) : null;
          const compared = stream && next ? keptOf(stream, next) : null;
          if (next) stream = next;
          const total = (used.inputTokens ?? 0) + (used.cacheReadTokens ?? 0) + (used.cacheWriteTokens ?? 0);
          rows.push({ turn: name, request: index + 1, input: used.inputTokens ?? 0, cacheRead: used.cacheReadTokens ?? 0, cacheWrite: used.cacheWriteTokens ?? 0, served: total ? (used.cacheReadTokens ?? 0) / total : 0, ...(compared && { couldServe: compared.kept, ...(compared.where && compared.kept < 0.999 && { differsIn: compared.where, was: compared.was, now: compared.now }) }) });
        });
      };
      let session = await runner.openSession(spec(false));
      session.on((event) => event.type === "assistant.usage" && usage.push(event.data));
      await turn("1", session, "Call the secret_word tool once, then reply with exactly the word it returns and nothing else.");
      await session.close();
      await pause(GAP_MS);
      session = await runner.openSession(spec(true));
      session.on((event) => event.type === "assistant.usage" && usage.push(event.data));
      await turn("2", session, "Call the secret_word tool once more, then reply with exactly the word it returns and nothing else.");
      await session.close();
      console.log("\n" + label + " (" + (sent.length - from) + " requests, " + GAP_MS / 1000 + " s between the turns)");
      console.log("  turn  request     input  cache read  cache write   served  could serve");
      for (const row of rows) {
        console.log("  " + row.turn.padStart(4) + "  " + String(row.request).padStart(7) + "  " + String(row.input).padStart(8) + "  " + String(row.cacheRead).padStart(10) + "  " + String(row.cacheWrite).padStart(11) + "  " + ((100 * row.served).toFixed(1) + "%").padStart(7) + "  " + (row.couldServe === undefined ? "-" : (100 * row.couldServe).toFixed(1) + "%").padStart(11));
        if (row.differsIn) console.log("        differs in " + row.differsIn + "\n          was: " + JSON.stringify(row.was) + "\n          now: " + JSON.stringify(row.now));
      }
    } catch (error) {
      failed = true;
      console.log("\n" + label + ": " + String(error?.message ?? error).slice(0, 400));
    }
  }
} finally {
  await Promise.allSettled([harness.stop(), pi.stop(), omp.stop(), botkins.stop(), next.stop(), copilot.stop(), bridge.stop()]);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
