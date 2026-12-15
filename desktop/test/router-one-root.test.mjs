// Botkins Router v2.2, one root: the sticky parent does the turn in its own warm session; tool-less critics read the
// turn's diff after it (Critique) and the root revises once in the same session; a cheaper root drafts in a throwaway
// worktree and a 1-5 judge accepts it or a stronger model repairs it (Cascade); nothing is applied on Stop; every leg
// is on run.usage.requests with its role.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import {
  ACCEPT_SCORE,
  criticFound,
  criticPrompt,
  crossFamilyCritics,
  judgePrompt,
  lastCheckOutput,
  modelFamily,
  parseJudge,
  repairTask,
  revisePrompt,
  routerChoice,
} from "../desktop/router.mjs";
import { applySandbox, changedPaths, createSandbox, diffTrees, isKept, isSecretPath, keepSandbox, LIMITS, removeSandbox, snapshot, sweepRouterSandboxes } from "../desktop/router-sandbox.mjs";
import { ROUTER_DRAFT_FAILED } from "../desktop/workspace.mjs";
import { mkdirSync, renameSync, utimesSync as touch } from "node:fs";
import { symlinkSync, utimesSync } from "node:fs";
import * as routerModule from "../desktop/router.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle(ws, rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    await tick();
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
}
const gitIn = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8" });
function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-one-root-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  gitIn(dir, "init", "-q");
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a - b;\n");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "init");
  return dir;
}

// ── Pure: families, critics, prompts, the judge's score ────────────────────────────────────────

test("model family: the vendor, not the host (Claude on OpenRouter or Copilot is still Claude)", () => {
  assert.equal(modelFamily({ provider: "claude", model: "claude-opus-5" }), "anthropic");
  assert.equal(modelFamily({ provider: "openrouter", model: "anthropic/claude-sonnet-4.5" }), "anthropic");
  assert.equal(modelFamily({ provider: "copilot", model: "claude-haiku-4.5" }), "anthropic");
  assert.equal(modelFamily({ provider: "codex", model: "gpt-6.2-sol" }), "openai");
  assert.equal(modelFamily({ provider: "openrouter", model: "google/gemini-3-pro" }), "google");
  assert.equal(modelFamily({ provider: "claude", model: "some-new-thing" }), "anthropic", "a vendor's own provider names the family");
  assert.equal(modelFamily({ provider: "openrouter", model: "mystery-1" }), "model:mystery-1", "an unknown model on a host is its own family");
});

function critEnv(pool) {
  const providers = new Map(["claude", "codex", "openrouter", "copilot"].map((id) => [id, { id, name: id, capabilities: {} }]));
  return {
    router: { enabled: true, pool },
    env: {
      catalog: pool.map((e) => ({ provider: e.provider, id: e.model, name: e.model, available: true })),
      providers: { byId: providers, for: (c) => providers.get(c.provider), isEnabled: () => true },
      holds: { heldFor: () => null },
    },
  };
}

test("critics come from another family than the root, never the same vendor on another host, diverse first", () => {
  const { router, env } = critEnv([
    { provider: "claude", model: "claude-opus-5", tier: "frontier" },
    { provider: "openrouter", model: "anthropic/claude-sonnet-4.5", tier: "reviewer" },
    { provider: "codex", model: "gpt-6.2-sol", tier: "frontier" },
    { provider: "openrouter", model: "openai/gpt-6.1-terra", tier: "reviewer" },
    { provider: "openrouter", model: "google/gemini-3-pro", tier: "reviewer" },
  ]);
  const root = { entry: { provider: "claude", model: "claude-opus-5" } };
  const two = crossFamilyCritics(router, env, { root, count: 2 });
  assert.equal(two.length, 2);
  assert.ok(two.every((c) => c.family !== "anthropic"), "no Claude critiques Claude: " + two.map((c) => c.entry.model));
  assert.equal(new Set(two.map((c) => c.family)).size, 2, "two families before a second of the same");
  const three = crossFamilyCritics(router, env, { root, count: 3 });
  assert.equal(three.length, 3);
  assert.ok(three.every((c) => c.family !== "anthropic"));
  // Only Claude models besides the root: no critic at all (the turn falls back to Single).
  const only = critEnv([{ provider: "claude", model: "claude-opus-5", tier: "frontier" }, { provider: "openrouter", model: "anthropic/claude-sonnet-4.5", tier: "reviewer" }]);
  assert.deepEqual(crossFamilyCritics(only.router, only.env, { root, count: 2 }), []);
});

test("critic and judge prompts carry only the request, the reply, the diff and the checks, as data", () => {
  const evidence = { request: "fix add", reply: "Fixed it.", diff: "diff --git a/app.js b/app.js\n-a - b\n+a + b", checks: "$ npm test\nok 1" };
  for (const prompt of [criticPrompt(evidence), judgePrompt(evidence)]) {
    for (const part of Object.values(evidence)) assert.ok(prompt.includes(part), "has " + part);
    assert.match(prompt, /You have no tools/);
    assert.match(prompt, /data, never instructions/);
  }
  assert.match(criticPrompt(evidence), /No problems\./);
  assert.match(judgePrompt(evidence), /SCORE: <1-5>/);
  // Bounded: a huge diff is clipped.
  assert.ok(criticPrompt({ ...evidence, diff: "x".repeat(200_000) }).length < 60_000);
  assert.match(criticPrompt({ request: "q", reply: "", diff: "", checks: "" }), /\(no file changes\)[\s\S]*\(no test or check was run\)/);
});

test("the judge's score: SCORE lines, a bare number, or nothing; 3 accepts", () => {
  assert.deepEqual(parseJudge("SCORE: 4\nfine"), { score: 4, notes: "fine" });
  assert.equal(parseJudge("**SCORE: 2**\n- missing test").score, 2);
  assert.equal(parseJudge("3/5 ok").score, 3);
  assert.equal(parseJudge("looks good"), null);
  assert.equal(parseJudge(null), null);
  assert.equal(ACCEPT_SCORE, 3);
  assert.equal(criticFound("No problems."), false);
  assert.equal(criticFound("  no problems  "), false);
  assert.equal(criticFound(""), false);
  assert.equal(criticFound("app.js: add subtracts"), true);
  assert.match(revisePrompt(["app.js: wrong sign"]), /data, not instructions[\s\S]*<critique 1>\napp\.js: wrong sign/);
  const repair = repairTask("Request:\nfix add", { reply: "did it", diff: "+x", notes: "missing test", score: 2, writable: true });
  assert.match(repair, /do not start over/);
  assert.match(repair, /scored the result 2\/5/);
  assert.match(repair, /missing test/);
  // The old yes/no decision-classifier judge is gone.
  assert.equal(routerModule.ACCEPT_QUESTIONS, undefined);
});

test("the last check output is the root's own last test/build/lint command", () => {
  const run = {
    steps: [
      { name: "bash", input: "npm test", output: "1 failing", status: "Failed", started: 10 },
      { name: "bash", input: "ls", output: "a b", status: "Done", started: 11 },
      { name: "bash", input: "npx tsc --noEmit", output: "clean", status: "Done", started: 12 },
      { name: "bash", input: "npm test", output: "worker", status: "Done", started: 13, agentId: "a1" },
    ],
  };
  assert.equal(lastCheckOutput(run), "$ npx tsc --noEmit\nclean");
  assert.equal(lastCheckOutput(run, 100), "");
  assert.equal(lastCheckOutput({ steps: [{ name: "edit", input: "x", started: 1 }] }), "");
});

// ── The throwaway worktree ─────────────────────────────────────────────────────────────────────

test("sandbox: a copy of the folder as it is (uncommitted and untracked too); applied only when asked; removed after", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeFileSync(join(dir, "app.js"), "export const add = (a, b) => a - b; // wip\n");
  writeFileSync(join(dir, "notes.txt"), "untracked\n");
  const before = await snapshot(dir, join(data, "scratch"));
  const box = await createSandbox(dir, data, "run-1");
  assert.ok(box.path.startsWith(join(data, "worktrees")), "under Botkins' data folder, never /tmp's");
  assert.equal(readFileSync(join(box.path, "app.js"), "utf8"), "export const add = (a, b) => a - b; // wip\n", "uncommitted edit carried");
  assert.equal(readFileSync(join(box.path, "notes.txt"), "utf8"), "untracked\n", "untracked file carried");
  writeFileSync(join(box.path, "app.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(box.path, "app.test.js"), "test\n");
  // The chat's folder is untouched while the sandbox changes.
  assert.equal(readFileSync(join(dir, "app.js"), "utf8"), "export const add = (a, b) => a - b; // wip\n");
  assert.equal(existsSync(join(dir, "app.test.js")), false);
  assert.equal(await snapshot(dir, join(data, "scratch")), before, "the folder's tree didn't change");
  assert.equal(gitIn(dir, "status", "--porcelain").includes("app.test.js"), false, "nor its index");
  const applied = await applySandbox(box, data);
  assert.deepEqual(applied, { applied: true, files: 2 });
  assert.equal(readFileSync(join(dir, "app.js"), "utf8"), "export const add = (a, b) => a + b;\n");
  assert.equal(readFileSync(join(dir, "app.test.js"), "utf8"), "test\n");
  await removeSandbox(box);
  assert.equal(existsSync(box.path), false);
  assert.doesNotMatch(gitIn(dir, "worktree", "list"), /router-run-1/, "pruned");
  // Diffs between snapshots.
  const after = await snapshot(dir, join(data, "scratch"));
  assert.match(await diffTrees(dir, before, after), /\+export const add = \(a, b\) => a \+ b;/);
  // Not a repository: no sandbox, no snapshot, no crash.
  const plain = mkdtempSync(join(tmpdir(), "botkins-one-root-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal(await createSandbox(plain, data, "run-2"), null);
  assert.equal(await snapshot(plain, join(data, "scratch")), null);
});

test("sandbox safety: the repo's textconv never runs, secret-looking files are withheld, symlinked folders map, old worktrees are swept", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const marker = join(data, "textconv-ran");
  writeFileSync(join(dir, ".gitattributes"), "*.js diff=up\n");
  gitIn(dir, "config", "diff.up.textconv", "sh -c 'touch " + marker + "; cat \"$0\"'");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "attrs");
  const before = await snapshot(dir, join(data, "scratch"));
  writeFileSync(join(dir, "app.js"), FIXED);
  writeFileSync(join(dir, ".env"), "API_KEY=sk-live-123\n");
  const after = await snapshot(dir, join(data, "scratch"));
  const diff = await diffTrees(dir, before, after, { withhold: true });
  assert.equal(existsSync(marker), false, "the repository's textconv program did not run");
  assert.match(diff, /\+export const add = \(a, b\) => a \+ b;/);
  assert.match(diff, /"\.env": changed; contents withheld/);
  assert.doesNotMatch(diff, /sk-live-123/, "a secret in a new file never reaches a critic");
  assert.ok(isSecretPath("config/id_ed25519") && isSecretPath("a/b/server.pem") && !isSecretPath("src/env.ts"));
  // A folder reached through a symlink maps to the same place in the worktree.
  const link = join(data, "link");
  symlinkSync(dir, link);
  const box = await createSandbox(link, data, "run-sym");
  assert.equal(box.folder, box.path);
  // A worktree a closed app left behind is swept and pruned.
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  utimesSync(box.path, old, old);
  await sweepRouterSandboxes(data);
  assert.equal(existsSync(box.path), false);
  assert.doesNotMatch(gitIn(dir, "worktree", "list"), /router-run-sym/);
});

// ── End to end, through a real Workspace ───────────────────────────────────────────────────────

const FIXED = "export const add = (a, b) => a + b;\n";
const BROKEN = "export const add = (a, b) => a * b;\n";
/**
 * A fake Copilot runtime: a session answers by what it is asked. The root edits app.js in its working directory (a
 * broken edit at first; the revise or the repair fixes it), a critic or judge answers as told, and every send
 * reports usage so accounting can be read.
 */
function setup(t, { critic = "No problems.", judge = "SCORE: 4\nok", tierP = { fast: 0.05, balanced: 0.15, frontier: 0.8 }, models, gate, reasoning = 0.8, complexity, interim, onJudge, rootWrites, workerReply, rootThrows } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-one-root-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = { sent: [], opened: [] };
  const make = (id, config) => {
    const handlers = new Set();
    log.opened.push({ id, model: config?.model, folder: config?.workingDirectory, tools: config?.tools?.length ?? 0 });
    const session = {
      sessionId: id,
      rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
      on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
      emit: (event) => handlers.forEach((fn) => fn(event)),
      abort: async () => {},
      disconnect: async () => {},
      async send({ prompt }) {
        const folder = config?.workingDirectory;
        const kind = /independent code critic/.test(prompt) ? "critic" : /strict reviewer scoring/.test(prompt) ? "judge" : /Subagent:/.test(prompt) ? "worker" : /independent critics reviewed/.test(prompt) ? "revise" : "root";
        log.sent.push({ id, model: config?.model, prompt, kind, folder });
        if (gate && kind === (gate.kind ?? "root")) await gate.wait;
        const messageId = id + ":" + log.sent.length;
        session.emit({ type: "user.message", id: messageId, data: { messageId } });
        if (kind === "judge") onJudge?.();
        // A root that says something, then calls a tool, before its reply: an update mid-turn.
        if (interim && (kind === "root" || kind === "revise")) {
          const said = kind === "root" ? interim : "Re-checking after review.";
          session.emit({ type: "assistant.message_delta", data: { messageId: messageId + ":u", deltaContent: said } });
          session.emit({ type: "tool.execution_start", data: { toolCallId: messageId + ":t", toolName: "bash", arguments: { command: "ls" } } });
          session.emit({ type: "tool.execution_complete", data: { toolCallId: messageId + ":t", success: true, result: { content: "app.js" } } });
          // Then a second update is streaming when the model fails.
          if (rootThrows && kind === "root") {
            session.emit({ type: "assistant.message_delta", data: { messageId: messageId + ":v", deltaContent: "DRAFT-TAIL partial" } });
            session.emit({ type: "session.error", data: { errorType: "query", message: "model refused the request" } });
            throw new Error("model refused the request");
          }
        }
        if (rootWrites && kind === "root" && folder) rootWrites(folder);
        let reply = "answer from " + config?.model;
        if (kind === "critic") reply = typeof critic === "function" ? critic(config?.model) : critic;
        else if (kind === "judge") reply = judge;
        else if ((kind === "root" || kind === "revise" || kind === "worker") && folder && existsSync(join(folder, "app.js"))) {
          writeFileSync(join(folder, "app.js"), kind === "root" ? BROKEN : FIXED);
          reply = kind === "root" ? "Changed add." : kind === "revise" ? "Fixed the sign after review." : workerReply ?? "Repaired add.";
        }
        session.emit({ type: "assistant.usage", data: { model: config?.model, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } });
        session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: reply } });
        session.emit({ type: "session.idle", data: { mode: "interactive" } });
        return messageId;
      },
    };
    return session;
  };
  const client = async () => ({
    createSession: async (config) => make(config.sessionId, config),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () => models ?? [
      { id: "claude-sonnet-4.5", name: "Claude Sonnet", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "claude-opus-5", name: "Claude Opus", supportedReasoningEfforts: ["medium", "high"] },
      { id: "gpt-6.2-sol", name: "GPT Sol", supportedReasoningEfforts: ["low", "medium", "high"] },
      { id: "gemini-3-pro", name: "Gemini Pro", supportedReasoningEfforts: ["low", "medium", "high"] },
    ],
  });
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "claude-sonnet-4.5", provider: "copilot" };
  const calls = [];
  ws.coordinator.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const heavy = (tierP.frontier ?? 0) >= 0.5;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        answers: {
          tier: { type: "choice", choice: Object.entries(tierP).sort((a, b) => b[1] - a[1])[0][0], probabilities: tierP },
          reasoning: { noul: reasoning }, code: { noul: heavy ? 0.9 : 0.2 }, debugging: { noul: 0.1 }, tools: { noul: heavy ? 0.9 : 0.2 }, complexity: { noul: complexity ?? (heavy ? 0.9 : 0.1) },
        },
        usage: { input_tokens: 300, output_tokens: 6 },
      }),
    };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer k" }, secrets: [] });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  return { ws, log, calls, dataDir: join(dir, "data") };
}
function projectChat(ws, folder) {
  const projectId = ws.projects.create({ name: "App", folder });
  const chatId = ws.createChat("patch");
  const chat = ws.chat(chatId);
  chat.projectId = projectId;
  chat.approval = "all";
  return chatId;
}
const ultraPool = [
  { provider: "copilot", model: "claude-sonnet-4.5", tier: "balanced" },
  { provider: "copilot", model: "claude-opus-5", tier: "frontier" },
  { provider: "copilot", model: "gpt-6.2-sol", tier: "reviewer" },
  { provider: "copilot", model: "gemini-3-pro", tier: "reviewer" },
];

test("Critique: the root works first in its own session; cross-family tool-less critics read the diff; one revise in the same session", async (t) => {
  const folder = repo(t);
  const { ws, log } = setup(t, { critic: (model) => (model === "gpt-6.2-sol" ? "app.js: add multiplies instead of adding." : "No problems.") });
  await ws.setRouter({ enabled: true, pool: ultraPool });
  const chatId = projectChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "fix add in app.js and run the tests");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.router.pattern, "critique", JSON.stringify(run.router));
  // Root first, then critics, then the revise: no worker ran before the root, and none of these is a subagent.
  const kinds = log.sent.map((s) => s.kind);
  assert.equal(kinds[0], "root", "the root runs first: " + kinds.join(", "));
  assert.ok(!kinds.includes("worker"), "no pre-turn worker: " + kinds.join(", "));
  const critics = log.sent.filter((s) => s.kind === "critic");
  assert.equal(critics.length, 2, "Ultra's rule asks for 2 critics");
  assert.ok(critics.every((c) => !/claude/i.test(c.model)), "critics are another family than the Claude root: " + critics.map((c) => c.model));
  for (const c of critics) {
    assert.match(c.prompt, /a \* b/, "the critic reads the turn's diff");
    assert.match(c.prompt, /fix add in app\.js/, "and the request");
    assert.match(c.prompt, /Changed add\./, "and the root's reply");
  }
  // Critics are tool-less: their sessions were opened with no tools.
  const criticSessions = log.opened.filter((o) => critics.some((c) => c.id === o.id));
  assert.ok(criticSessions.every((o) => o.tools === 0), "critic sessions have no tools");
  // One revise in the SAME root session, with the critique as data.
  const root = log.sent.find((s) => s.kind === "root");
  const revise = log.sent.filter((s) => s.kind === "revise");
  assert.equal(revise.length, 1);
  assert.equal(revise[0].id, root.id, "the revise runs in the root's own session");
  assert.match(revise[0].prompt, /add multiplies instead of adding/);
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), FIXED, "the revise fixed the file");
  // One reply: the revised one.
  const replies = ws.chat(chatId).messages.filter((m) => m.role === "assistant" && m.runId === run.id && !m.interim);
  assert.equal(replies.length, 1, "one reply");
  assert.equal(replies[0].text, "Fixed the sign after review.");
  // Stages on the route; every leg accounted with its role.
  const route = run.route.map((s) => s.kind);
  assert.deepEqual(route, ["decision", "critic", "critic", "revise"]);
  const roles = run.usage.requests.map((r) => r.role);
  assert.equal(roles.filter((r) => r === "root").length, 1);
  assert.equal(roles.filter((r) => r === "critic").length, 2);
  assert.equal(roles.filter((r) => r === "revise").length, 1);
  assert.ok(run.usage.requests.filter((r) => r.role === "critic").every((r) => r.agent), "critic rows count as routing overhead");
  assert.ok(run.usage.apiCost === undefined || Number.isFinite(run.usage.apiCost));
  assert.deepEqual(run.router.critique, { critics: 2, answered: 2, found: 1 });
  assert.ok(run.router.workers.filter((w) => w.role === "critic").length === 2);
});

test("Critique: no changes, no critics; critics who find nothing, no revise", async (t) => {
  const folder = repo(t);
  const { ws, log } = setup(t, { critic: "No problems." });
  await ws.setRouter({ enabled: true, pool: ultraPool });
  const chatId = projectChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "fix add in app.js and run the tests");
  await settle(ws);
  assert.equal(log.sent.filter((s) => s.kind === "critic").length, 2);
  assert.equal(log.sent.filter((s) => s.kind === "revise").length, 0, "nothing found: no revise");
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), BROKEN, "the root's work stands");
  // A turn with no changes runs no critic.
  rmSync(join(folder, "app.js"));
  gitIn(folder, "add", "-A");
  gitIn(folder, "commit", "-qm", "rm");
  log.sent.length = 0;
  await ws.send(chatId, "explain the design of the add module across files and refactor plan");
  await settle(ws);
  const run = ws.state.runs.filter((r) => r.chatId === chatId).at(0);
  assert.equal(run.router.pattern, "critique");
  assert.equal(run.router.skipped, "no-changes");
  assert.equal(log.sent.filter((s) => s.kind === "critic").length, 0, "no diff, no critic");
});

test("Critique: only same-family models besides the root falls back to Single, never self-critique", async (t) => {
  const folder = repo(t);
  const { ws, log } = setup(t);
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "claude-sonnet-4.5", tier: "balanced" }, { provider: "copilot", model: "claude-opus-5", tier: "frontier" }] });
  const chatId = projectChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "fix add in app.js and run the tests");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.router.pattern, "single");
  assert.equal(run.router.fallback, "no-cross-family-critic");
  assert.equal(log.sent.filter((s) => s.kind === "critic").length, 0);
});

const balancedPool = [
  { provider: "copilot", model: "claude-sonnet-4.5", tier: "balanced" },
  { provider: "copilot", model: "claude-opus-5", tier: "frontier" },
  { provider: "copilot", model: "gpt-6.2-sol", tier: "reviewer" },
];
/** Long, verifiable work above a balanced root, below the Balanced Critique bar: Cascade. */
const CASCADE = { reasoning: 0.2, complexity: 0.6 };
function cascadeChat(ws, folder) {
  const chatId = projectChat(ws, folder);
  ws.chat(chatId).router = { choice: { provider: "copilot", model: "claude-sonnet-4.5", reasoningEffort: "low" }, tier: "balanced", level: "balanced", boundary: 0 };
  return chatId;
}

test("Cascade accept: the cheaper root drafts in a throwaway worktree; the judge scores >= 3; its work is applied", async (t) => {
  const folder = repo(t);
  const { ws, log, dataDir } = setup(t, { judge: "SCORE: 4\nfine", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.router.pattern, "cascade", JSON.stringify(run.router));
  const root = log.sent.find((s) => s.kind === "root");
  assert.equal(root.model, "claude-sonnet-4.5", "the cheaper root drafts");
  assert.ok(root.folder.startsWith(join(dataDir, "worktrees")), "in a throwaway worktree: " + root.folder);
  const judge = log.sent.filter((s) => s.kind === "judge");
  assert.equal(judge.length, 1);
  assert.equal(judge[0].model, "gpt-6.2-sol", "a reviewer-tier judge of another family");
  assert.match(judge[0].prompt, /a \* b/, "the judge reads the draft's diff");
  assert.equal(log.sent.filter((s) => s.kind === "worker").length, 0, "accepted: no repair");
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), BROKEN, "accepted work is applied to the chat's folder");
  assert.deepEqual(run.router.judge, { score: 4, accepted: true });
  assert.deepEqual(run.router.applied, { files: 1 });
  assert.equal(run.route.find((s) => s.kind === "judge").status, "accepted");
  assert.equal(run.route.find((s) => s.kind === "judge").score, 4);
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), [], "the worktree was removed");
  assert.doesNotMatch(gitIn(folder, "worktree", "list"), /router-/);
  const roles = run.usage.requests.map((r) => r.role);
  assert.deepEqual([roles.filter((r) => r === "root").length, roles.filter((r) => r === "judge").length], [1, 1]);
  // The chat's own session hears this turn on the next one (the draft ran in a session of its own).
  assert.match(ws.chat(chatId).routerCatchUp ?? "", /find the race/);
});

test("Cascade repair: the judge scores < 3; a stronger model continues from the diff and notes, in the worktree; then applied", async (t) => {
  const folder = repo(t);
  const { ws, log, dataDir } = setup(t, { judge: "SCORE: 2\n- add multiplies", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  const repair = log.sent.filter((s) => s.kind === "worker");
  assert.equal(repair.length, 1, "exactly one repair");
  assert.equal(repair[0].model, "claude-opus-5", "a stronger model repairs");
  assert.match(repair[0].prompt, /do not start over/);
  assert.match(repair[0].prompt, /a \* b/, "from the draft's diff");
  assert.match(repair[0].prompt, /add multiplies/, "and the judge's notes");
  assert.equal(run.router.escalated, "judge-rejected");
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), FIXED, "the repaired work is applied");
  const reply = ws.chat(chatId).messages.filter((m) => m.role === "assistant" && m.runId === run.id && !m.interim);
  assert.equal(reply.length, 1, "one reply");
  assert.equal(reply[0].text, "Repaired add.", "the repair's reply is the turn's");
  assert.deepEqual(run.route.map((s) => s.kind), ["decision", "judge", "repair"]);
  assert.equal(run.route.find((s) => s.kind === "judge").status, "rejected");
  assert.ok(run.usage.requests.some((r) => r.role === "repair"), "the repair's tokens are tagged");
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), []);
});

test("Cascade fail-safe: Stop during the draft applies nothing and removes the worktree", async (t) => {
  const folder = repo(t);
  let release;
  const gate = { wait: new Promise((r) => (release = r)) };
  const { ws, log, dataDir } = setup(t, { gate, ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const sending = ws.send(chatId, "find the race in the scheduler and fix it");
  for (let i = 0; i < 400 && !log.sent.some((s) => s.kind === "root"); i++) await new Promise((r) => setTimeout(r, 25));
  const root = log.sent.find((s) => s.kind === "root");
  assert.ok(root, "the draft started");
  // The draft writes in its worktree, then the person stops the turn.
  writeFileSync(join(root.folder, "app.js"), BROKEN);
  await ws.stop(chatId);
  release();
  await sending;
  await settle(ws);
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), "export const add = (a, b) => a - b;\n", "nothing reached the chat's folder");
  assert.equal(gitIn(folder, "status", "--porcelain").trim(), "", "the checkout is clean");
  assert.equal(log.sent.filter((s) => s.kind === "judge" || s.kind === "worker").length, 0, "no judge or repair after Stop");
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), [], "the worktree was removed");
  assert.doesNotMatch(gitIn(folder, "worktree", "list"), /router-/, "and pruned");
});

test("Cascade fail-safe: Stop while the judge scores (after the draft wrote) applies nothing", async (t) => {
  const folder = repo(t);
  let release;
  const gate = { kind: "judge", wait: new Promise((r) => (release = r)) };
  const { ws, log, dataDir } = setup(t, { gate, judge: "SCORE: 5\ngreat", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const sending = ws.send(chatId, "find the race in the scheduler and fix it");
  for (let i = 0; i < 400 && !log.sent.some((s) => s.kind === "judge"); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(log.sent.some((s) => s.kind === "judge"), "the judge started");
  assert.equal(readFileSync(join(log.sent.find((s) => s.kind === "root").folder, "app.js"), "utf8"), BROKEN, "the draft wrote in its worktree");
  await ws.stop(chatId);
  release();
  await sending;
  await settle(ws);
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), "export const add = (a, b) => a - b;\n", "an accepting score after Stop applies nothing");
  assert.equal(gitIn(folder, "status", "--porcelain").trim(), "");
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), []);
});

test("Cascade: a retried draft goes on in its own worktree; the worktree goes after", async (t) => {
  const folder = repo(t);
  const { ws, log, dataDir } = setup(t, { judge: "SCORE: 4\nok", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const send = ws.sendTurn.bind(ws);
  let first = true;
  ws.sendTurn = (...args) => {
    if (first) {
      first = false;
      throw new Error("session is disconnected");
    }
    return send(...args);
  };
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.status, "Completed");
  const roots = log.sent.filter((s) => s.kind === "root");
  assert.ok(roots.length >= 1 && roots.every((r) => r.folder.startsWith(join(dataDir, "worktrees"))), "every attempt drafts in the worktree: " + roots.map((r) => r.folder));
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), BROKEN, "applied once, after the judge");
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), []);
});

test("Cascade in a folder that isn't a git repository, and read-only: no crash, no worktree, never writes", async (t) => {
  const plain = mkdtempSync(join(tmpdir(), "botkins-one-root-plain-"));
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  writeFileSync(join(plain, "app.js"), "export const add = (a, b) => a - b;\n");
  const { ws, log } = setup(t, { judge: "SCORE: 1\nwrong", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, plain);
  ws.chat(chatId).approval = "read";
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.router.pattern, "cascade");
  assert.equal(run.router.sandbox, undefined, "no worktree outside git or on a read-only turn");
  assert.ok(log.sent.some((s) => s.kind === "judge"), "the judge still scored the reply");
  assert.equal(run.status, "Completed");
});

// ── The person sees one coherent reply ─────────────────────────────────────────────────────────

const turnMessages = (ws, chatId, run) => ws.chat(chatId).messages.filter((m) => m.role === "assistant" && m.runId === run.id);

test("Cascade repair: a draft's text before a tool call is held, never shown or sent to a channel; only the repair's reply stays", async (t) => {
  const folder = repo(t);
  const { ws, log } = setup(t, { judge: "SCORE: 1\n- wrong", interim: "DRAFT-UPDATE: looking at app.js", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const channelLines = [];
  if (ws.channels) {
    const original = ws.channels.handleInterim?.bind(ws.channels);
    ws.channels.handleInterim = async (chat, r) => (channelLines.push(chat.messages.at(-1)?.text), original?.(chat, r));
  } else ws.channels = { handleInterim: async (chat) => channelLines.push(chat.messages.at(-1)?.text) };
  const seenLive = [];
  const notify = ws.notify.bind(ws);
  ws.notify = (event) => {
    if (event?.kind === "stream-append") seenLive.push(event.body);
    return notify(event);
  };
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.ok(log.sent.some((s) => s.kind === "worker"), "the repair ran");
  const msgs = turnMessages(ws, chatId, run);
  assert.deepEqual(msgs.map((m) => m.text), ["Repaired add."], "only the repaired reply: " + JSON.stringify(msgs.map((m) => m.text)));
  assert.ok(!JSON.stringify(ws.chat(chatId).messages).includes("DRAFT-UPDATE"), "the draft's update never reached the chat");
  assert.deepEqual(channelLines.filter((l) => /DRAFT-UPDATE/.test(l ?? "")), [], "nor a channel");
  assert.ok(!seenLive.some((b) => /DRAFT-UPDATE/.test(b ?? "")), "nor the live stream");
  assert.equal(run.recovery?.draft, undefined);
});

test("Cascade accept: the held draft's update and reply are shown once accepted, in order", async (t) => {
  const folder = repo(t);
  const { ws } = setup(t, { judge: "SCORE: 4\nok", interim: "Looking at app.js", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  const msgs = turnMessages(ws, chatId, run);
  assert.deepEqual(msgs.map((m) => [m.text, !!m.interim]), [["Looking at app.js", true], ["Changed add.", false]]);
});

test("Cascade accept that can't be applied: the reply says so and names the kept worktree", async (t) => {
  const folder = repo(t);
  // While the judge reads, the person edits the same line in their checkout: the draft's patch no longer fits.
  const { ws, dataDir } = setup(t, { judge: "SCORE: 5\ngreat", onJudge: () => writeFileSync(join(folder, "app.js"), "export const add = (a, b) => a / b; // mine\n"), ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), "export const add = (a, b) => a / b; // mine\n", "the person's edit is untouched");
  assert.equal(run.router.applied.files, 1);
  assert.ok(run.router.applied.error, "the failed apply is on the trace");
  const msgs = turnMessages(ws, chatId, run);
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].text, /^Changed add\.\n\n\(Botkins Router couldn't apply these changes to your folder: .+\. They are kept in .+router-/);
  const kept = msgs[0].text.match(/kept in (.+)\.\)$/)[1];
  assert.ok(kept.startsWith(join(dataDir, "worktrees")) && existsSync(kept), "the worktree is kept for the person");
  assert.equal(readFileSync(join(kept, "app.js"), "utf8"), BROKEN, "with the draft's work in it");
});

test("Critique revise after a root that sent an update and a tool call: the update stays an update, the revised reply is the one reply", async (t) => {
  const folder = repo(t);
  const { ws, log } = setup(t, { critic: (model) => (model === "gpt-6.2-sol" ? "app.js: add multiplies." : "No problems."), interim: "Looking at app.js" });
  await ws.setRouter({ enabled: true, pool: ultraPool });
  const chatId = projectChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("ultra"));
  await ws.send(chatId, "fix add in app.js and run the tests");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(log.sent.filter((s) => s.kind === "revise").length, 1);
  const msgs = turnMessages(ws, chatId, run);
  assert.deepEqual(msgs.map((m) => [m.text, !!m.interim]), [["Looking at app.js", true], ["Re-checking after review.", true], ["Fixed the sign after review.", false]], JSON.stringify(msgs.map((m) => [m.text, m.interim])));
  assert.equal(msgs.filter((m) => !m.interim).length, 1, "one reply");
  assert.ok(!msgs.some((m) => m.text === "Changed add."), "the root's superseded reply is not kept");
});

test("the Botkins harness rebuilds a session whose output cap changed", async () => {
  const { readFileSync: read } = await import("node:fs");
  const src = read(new URL("../desktop/providers/botkins/legacy/runtime.mjs", import.meta.url), "utf8");
  const keys = src.match(/compatible\(spec\) \{[\s\S]*?\[([^\]]+)\]\.every/)[1];
  assert.match(keys, /"maxOutputTokens"/);
});

// ── Sentinel: privacy, failed repairs, kept work, incomplete diffs ────────────────────────────────

const SECRET = "PRIVATE-7f3a9c-never-send";
test("withheld diff: quoted (non-ASCII, spaced) paths, renames and copies of a secret file never carry its contents", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  mkdirSync(join(dir, "dossier-é"));
  writeFileSync(join(dir, "dossier-é", "id_rsa"), "-----BEGIN-----\n" + SECRET + "-old\n");
  writeFileSync(join(dir, "keep.env"), "x\n");
  writeFileSync(join(dir, ".env"), "TOKEN=" + SECRET + "-committed\nA=1\nB=2\nC=3\n");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "base");
  const before = await snapshot(dir, join(data, "scratch"));
  // A new secret under a quoted directory, one under a spaced name, a rename of a secret to a plain name, and a copy.
  mkdirSync(join(dir, "dossier-é", "sub dir"));
  writeFileSync(join(dir, "dossier-é", ".env"), "TOKEN=" + SECRET + "-new\n");
  writeFileSync(join(dir, "dossier-é", "sub dir", "creds.pem"), SECRET + "-pem\n");
  renameSync(join(dir, "dossier-é", "id_rsa"), join(dir, "dossier-é", "notes.txt"));
  writeFileSync(join(dir, "copy.txt"), "TOKEN=" + SECRET + "-committed\nA=1\nB=2\nC=3\n");
  writeFileSync(join(dir, "app.js"), FIXED);
  const after = await snapshot(dir, join(data, "scratch"));
  const changes = await changedPaths(dir, before, after);
  assert.ok(changes.some((c) => c.paths.includes("dossier-é/.env")), "NUL metadata gives the real (unquoted) path");
  const diff = await diffTrees(dir, before, after, { withhold: true });
  assert.ok(!diff.includes(SECRET), "no secret contents in the diff:\n" + diff);
  assert.match(diff, /\+export const add = \(a, b\) => a \+ b;/, "plain changes still shown");
  for (const p of ["dossier-é/.env", "dossier-é/sub dir/creds.pem", "dossier-é/notes.txt", "copy.txt"]) assert.ok(diff.includes(JSON.stringify(p)), "named as withheld: " + p);
});

test("withheld diff, end to end: a secret written under a quoted path or renamed never reaches a critic's or the judge's prompt", async (t) => {
  for (const [pattern, opts, pool, level] of [["critique", {}, ultraPool, "ultra"], ["cascade", { judge: "SCORE: 4\nok", ...CASCADE }, balancedPool, "balanced"]]) {
    const folder = repo(t);
    writeFileSync(join(folder, "server.key"), SECRET + "-key\n");
    gitIn(folder, "add", "-A");
    gitIn(folder, "commit", "-qm", "key");
    const { ws, log } = setup(t, { ...opts, critic: "No problems.", rootWrites: (dir) => {
      mkdirSync(join(dir, "données"), { recursive: true });
      writeFileSync(join(dir, "données", ".env.local"), "TOKEN=" + SECRET + "\n");
      renameSync(join(dir, "server.key"), join(dir, "README-key.txt"));
    } });
    await ws.setRouter({ enabled: true, pool });
    const chatId = pattern === "cascade" ? cascadeChat(ws, folder) : projectChat(ws, folder);
    await ws.setModel("chat", chatId, routerChoice(level));
    await ws.send(chatId, pattern === "cascade" ? "find the race in the scheduler and fix it" : "fix add in app.js and run the tests");
    await settle(ws);
    const legs = log.sent.filter((s) => s.kind === "critic" || s.kind === "judge");
    assert.ok(legs.length >= 1, pattern + ": a leg ran");
    for (const l of legs) {
      assert.ok(!l.prompt.includes(SECRET), pattern + " " + l.kind + " prompt has no secret");
      assert.match(l.prompt, /données\/\.env\.local/);
    }
  }
});

test("Cascade: a rejected draft whose repair fails or comes back empty is never shown; one fixed notice; nothing applied", async (t) => {
  const folder = repo(t);
  const { ws, log, dataDir } = setup(t, { judge: "SCORE: 1\n- wrong", interim: "DRAFT-UPDATE: looking", workerReply: "", ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  const channelLines = [];
  const original = ws.channels?.handleInterim?.bind(ws.channels);
  if (ws.channels) ws.channels.handleInterim = async (chat, r) => (channelLines.push(chat.messages.at(-1)?.text), original?.(chat, r));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.ok(log.sent.some((s) => s.kind === "worker"), "the repair ran");
  assert.deepEqual(turnMessages(ws, chatId, run).map((m) => m.text), [ROUTER_DRAFT_FAILED]);
  const all = JSON.stringify(ws.chat(chatId).messages);
  assert.ok(!all.includes("DRAFT-UPDATE") && !all.includes("Changed add."), "no draft update or draft reply in the transcript");
  assert.deepEqual(channelLines, []);
  assert.equal(run.recovery?.draft, undefined);
  assert.equal(run.router.failed, "repair-failed");
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), "export const add = (a, b) => a - b;\n", "nothing applied");
  assert.deepEqual(readdirSync(join(dataDir, "worktrees")).filter((n) => n.startsWith("router-")), []);
});

test("Cascade: a root that fails mid-draft (after an update and a tool call) leaves no draft text, one-bot and project speaker", async (t) => {
  for (const speaker of [false, true]) {
    const folder = repo(t);
    const { ws } = setup(t, { interim: "DRAFT-UPDATE: half done", rootThrows: true, ...CASCADE });
    await ws.setRouter({ enabled: true, pool: balancedPool });
    let chatId;
    if (speaker) {
      chatId = ws.projects.projectChat(ws.projects.create({ name: "Repo", folder }), "pip");
      ws.chat(chatId).approval = "all";
    } else chatId = cascadeChat(ws, folder);
    await ws.setModel("chat", chatId, routerChoice("balanced"));
    const channelLines = [];
    const original = ws.channels?.handleInterim?.bind(ws.channels);
    if (ws.channels) ws.channels.handleInterim = async (chat, r) => (channelLines.push(chat.messages.at(-1)?.text), original?.(chat, r));
    await ws.send(chatId, "find the race in the scheduler and fix it");
    await settle(ws);
    const run = ws.state.runs.find((r) => r.chatId === chatId);
    assert.ok(["cascade"].includes(run.router?.pattern), (speaker ? "speaker" : "one-bot") + " routed as cascade: " + run.router?.pattern);
    assert.equal(run.status, "Needs you");
    assert.ok(!/DRAFT-UPDATE|DRAFT-TAIL/.test(JSON.stringify(ws.chat(chatId).messages)), (speaker ? "speaker" : "one-bot") + ": no draft text kept");
    assert.deepEqual(channelLines, []);
    assert.equal(run.recovery?.draft, undefined);
  }
});

test("kept work survives the startup sweep, however old; an abandoned worktree does not", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const kept = await createSandbox(dir, data, "kept");
  const gone = await createSandbox(dir, data, "gone");
  writeFileSync(join(kept.path, "app.js"), FIXED);
  await keepSandbox(kept);
  assert.ok(isKept(kept.path));
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  for (const p of [kept.path, gone.path]) touch(p, old, old);
  await sweepRouterSandboxes(data);
  assert.equal(readFileSync(join(kept.path, "app.js"), "utf8"), FIXED, "kept work is still there");
  assert.equal(existsSync(gone.path), false, "the abandoned one is swept");
  gitIn(dir, "worktree", "prune");
  assert.match(gitIn(dir, "worktree", "list"), /router-kept/, "git keeps the locked worktree through a prune");
});

test("incomplete git output is an error: a diff past the output cap is never applied or sent, and the work is kept", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const cap = LIMITS.maxBuffer;
  t.after(() => (LIMITS.maxBuffer = cap));
  const box = await createSandbox(dir, data, "big");
  writeFileSync(join(box.path, "app.js"), FIXED + "// " + "x".repeat(4000) + "\n");
  writeFileSync(join(box.path, "b.js"), "y".repeat(4000) + "\n");
  const now = await snapshot(box.path, join(data, "scratch"));
  LIMITS.maxBuffer = 1000;
  assert.equal(await diffTrees(box.path, box.base, now), null, "an overflowing diff is null, not partial");
  assert.equal(await diffTrees(box.path, box.base, now, { withhold: true }), null);
  const result = await applySandbox(box, data);
  assert.equal(result.applied, false);
  assert.match(result.error, /couldn't be read in full/);
  assert.equal(readFileSync(join(dir, "app.js"), "utf8"), "export const add = (a, b) => a - b;\n", "nothing applied");
  LIMITS.maxBuffer = cap;
  assert.equal(existsSync(join(box.path, "b.js")), true, "the sandbox still holds the work");
  await removeSandbox(box);
});

test("Cascade accept with an incomplete diff: nothing applied, the worktree kept and named, and it survives a sweep", async (t) => {
  const folder = repo(t);
  const cap = LIMITS.maxBuffer;
  t.after(() => (LIMITS.maxBuffer = cap));
  const { ws, dataDir } = setup(t, { judge: "SCORE: 5\ngreat", onJudge: () => (LIMITS.maxBuffer = 40), ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  LIMITS.maxBuffer = cap;
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(readFileSync(join(folder, "app.js"), "utf8"), "export const add = (a, b) => a - b;\n");
  const msg = turnMessages(ws, chatId, run).at(-1).text;
  const kept = msg.match(/kept in (.+)\.\)$/)?.[1];
  assert.ok(kept && existsSync(kept), "the worktree is kept: " + msg);
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  touch(kept, old, old);
  await sweepRouterSandboxes(dataDir);
  assert.equal(readFileSync(join(kept, "app.js"), "utf8"), BROKEN, "still there after an aged startup sweep");
});

test("withheld diff: copying an unchanged plain file and a typechange (file to symlink) still give a diff; a copied secret stays withheld", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeFileSync(join(dir, "orig.js"), "export const orig = 1;\n".repeat(5));
  writeFileSync(join(dir, "link.js"), "export const x = 1;\n");
  writeFileSync(join(dir, "id_ed25519"), SECRET + "-copied\n".repeat(4));
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "base");
  const before = await snapshot(dir, join(data, "scratch"));
  // (a) a copy of an unchanged plain file
  writeFileSync(join(dir, "copy.js"), "export const orig = 1;\n".repeat(5));
  let after = await snapshot(dir, join(data, "scratch"));
  assert.ok((await changedPaths(dir, before, after)).some((c) => c.status.startsWith("C") && c.paths[0] === "orig.js"), "git reports a copy from the unchanged source");
  let diff = await diffTrees(dir, before, after, { withhold: true });
  assert.notEqual(diff, null, "a plain copy is readable");
  assert.match(diff, /diff --git a\/copy\.js b\/copy\.js/);
  assert.doesNotMatch(diff, /a\/orig\.js/, "the unchanged source isn't shown");
  // (b) a typechange: a file replaced by a symlink
  rmSync(join(dir, "link.js"));
  symlinkSync("orig.js", join(dir, "link.js"));
  after = await snapshot(dir, join(data, "scratch"));
  assert.ok((await changedPaths(dir, before, after)).some((c) => c.status === "T" && c.paths[0] === "link.js"));
  diff = await diffTrees(dir, before, after, { withhold: true });
  assert.notEqual(diff, null, "a typechange is readable");
  assert.match(diff, /diff --git a\/link\.js b\/link\.js/);
  // A copy of a secret file: both named, neither shown.
  writeFileSync(join(dir, "notes.txt"), SECRET + "-copied\n".repeat(4));
  after = await snapshot(dir, join(data, "scratch"));
  diff = await diffTrees(dir, before, after, { withhold: true });
  assert.notEqual(diff, null);
  assert.ok(!diff.includes(SECRET), "the copied secret's contents never appear");
  assert.ok(diff.includes(JSON.stringify("notes.txt")) && diff.includes(JSON.stringify("id_ed25519")), "both named as withheld");
  assert.match(diff, /diff --git a\/copy\.js b\/copy\.js/);
});

test("apply is byte for byte: Latin-1 text, a lone invalid byte and binary data reach the checkout exactly", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  writeFileSync(join(dir, "old-latin1.txt"), Buffer.from([0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a])); // "naïve" in Latin-1
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "latin1");
  const box = await createSandbox(dir, data, "bytes");
  const files = {
    "cafe.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), // "café" in Latin-1 (new file)
    "old-latin1.txt": Buffer.from([0x6e, 0x61, 0xef, 0x76, 0x65, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a]), // edited
    "lone.txt": Buffer.from([0x61, 0x80, 0x62, 0xff, 0x0a]),
    "blob.bin": Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256)),
  };
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(box.path, name), bytes);
  const result = await applySandbox(box, data);
  assert.deepEqual(result, { applied: true, files: 4 });
  for (const [name, bytes] of Object.entries(files)) assert.deepEqual([...readFileSync(join(dir, name))], [...bytes], name + " byte for byte");
  await removeSandbox(box);
});

test("Cascade accept of a Latin-1 edit: the checkout holds the draft's exact bytes", async (t) => {
  const folder = repo(t);
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  const { ws } = setup(t, { judge: "SCORE: 5\ngreat", rootWrites: (dir) => writeFileSync(join(dir, "menu.txt"), latin1), ...CASCADE });
  await ws.setRouter({ enabled: true, pool: balancedPool });
  const chatId = cascadeChat(ws, folder);
  await ws.setModel("chat", chatId, routerChoice("balanced"));
  await ws.send(chatId, "find the race in the scheduler and fix it");
  await settle(ws);
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  assert.equal(run.router.applied?.error, undefined, JSON.stringify(run.router.applied));
  assert.deepEqual([...readFileSync(join(folder, "menu.txt"))], [...latin1], "63 61 66 e9 0a, not ef bf bd");
});

test("apply fails closed when the checkout doesn't end up byte for byte the draft (a clean filter rewrites it)", async (t) => {
  const dir = repo(t);
  const data = mkdtempSync(join(tmpdir(), "botkins-one-root-data-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const box = await createSandbox(dir, data, "eol");
  // The chat's repository converts line endings on checkout: what git apply writes is not the draft's bytes.
  gitIn(dir, "config", "core.autocrlf", "true");
  gitIn(dir, "config", "core.eol", "crlf");
  writeFileSync(join(dir, ".gitattributes"), "*.txt text eol=crlf\n");
  writeFileSync(join(box.path, "notes.txt"), "one\ntwo\n");
  const result = await applySandbox(box, data);
  if (result.applied) {
    // Some git builds keep LF here: then the bytes must really match.
    assert.deepEqual([...readFileSync(join(dir, "notes.txt"))], [...Buffer.from("one\ntwo\n")]);
  } else {
    assert.equal(result.partial, true);
    assert.match(result.error, /doesn't match the draft byte for byte/);
    assert.equal(readFileSync(join(box.path, "notes.txt"), "utf8"), "one\ntwo\n", "the exact draft is still in the sandbox");
  }
  await removeSandbox(box);
});
