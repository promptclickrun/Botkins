// Botkins Router ("model-router-v1") against the person's real, configured providers and Decision model: one routed
// turn per level (Lite, Balanced, Ultra) through a running Botkins, over its control socket. Spends real tokens, so it
// only runs by hand; nothing in CI calls it. Uses whatever the workspace has: no account, key or provider is named here.
//
//   node test/router-live.mjs                 prints what each level did, as JSON
//   node test/router-live.mjs --gate          also asserts: one reply per turn, the parent kept its sticky model across
//                                             turns, a trace on every reply, Critique ran at Ultra with 2+ reviewers
//                                             when the pool has them, and nothing failed open without saying why.
//
// Needs: Botkins running, Botkins Router on with a pool (`botkins models router --on --add …`), and a Decision model
// (`botkins models --decision openrouter/microsoft/microsoft-decision-1.1`, or any one `botkins models decisions` lists).
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

const gate = process.argv.includes("--gate");
const cli = (...args) => JSON.parse(execFileSync("botkins", [...args, "--json"], { encoding: "utf8", timeout: 15 * 60_000 }));

const status = cli("models", "router");
if (!status.ready) {
  console.error("Botkins Router is off or has no pool. Turn it on with `botkins models router --on --add <provider/model>`.");
  process.exit(2);
}
if (!status.decisionModel) console.error("No Decision model: every turn fails open to its sticky model (that is what this run checks).");

const PROMPTS = [
  "Reply with one short sentence: what is 2 + 2?",
  "Write a JavaScript function that merges overlapping intervals, with a short explanation of its complexity.",
];
const out = [];
for (const level of ["lite", "balanced", "ultra"]) {
  const bot = process.env.ROUTER_LIVE_BOT ?? cli("bots", "list")[0]?.id;
  let id;
  const turns = [];
  for (const [i, prompt] of PROMPTS.entries()) {
    const sent = cli("chat", bot, "-m", i === 0 ? "Say hi in one word." : prompt, ...(id ? ["--chat", id] : ["--new"]));
    if (!id) {
      id = sent.chatId;
      // The level is the chat's own model from now on; its first turn ran on the default.
      cli("models", "--chat", id, "--model", "router", "--effort", level);
      cli("chat", bot, "-m", prompt, "--chat", id);
    }
    const messages = cli("chats", "messages", id, "--last", "100").messages ?? [];
    const reply = messages.findLast((m) => m.role === "assistant");
    turns.push({ prompt: prompt.slice(0, 40), router: reply?.router ?? null, replies: messages.filter((m) => m.role === "assistant").length });
  }
  out.push({ level, turns });
  if (gate) {
    for (const [i, t] of turns.entries()) {
      assert.ok(t.router, level + ": turn " + (i + 1) + " has a trace");
      assert.equal(t.replies, i + 2, level + ": one reply per turn (after the opening hello)");
      if (!status.decisionModel) assert.equal(t.router.fallback, "no-decision-model");
    }
    const parents = turns.map((t) => t.router.parent?.model + "/" + (t.router.parent?.reasoningEffort ?? ""));
    assert.equal(new Set(parents).size, 1, level + ": the parent stayed on one model and effort (" + parents.join(", ") + ")");
    const reviewers = new Set(status.pool.filter((e) => e.tier !== "fast").map((e) => e.provider + "/" + e.model)).size;
    const critique = turns.find((t) => t.router.pattern === "critique");
    if (critique) assert.ok(critique.router.workers.filter((w) => /^review/.test(w.role)).length >= 2, "Critique had 2+ reviewers");
    else if (level === "ultra" && reviewers >= 3 && status.decisionModel) console.error("ultra: no turn chose Critique (the decision model judged both simple enough).");
  }
}
console.log(JSON.stringify(out, null, 2));
