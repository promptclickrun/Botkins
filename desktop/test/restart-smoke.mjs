// Exercise the real Electron boot path and abrupt process loss with an isolated Codex CLI.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { readPersistedWorkspace, seedApp } from "./starter.mjs";
import { atHome, openChat, skipWelcome } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-restart-"));
const cli = join(dir, "codex");
const file = join(dir, "data", "workspace.json");
seedApp(dir);
const state = JSON.parse(readFileSync(file));
// Auto-summarize stays off, as test/starter.mjs has it: its session would take the stand-in's one thread.
state.settings = { ...state.settings, onboarded: true, aiSharing: "allow", harness: "provider", model: { provider: "codex", model: "test" } };
writeFileSync(file, JSON.stringify(state));
writeFileSync(cli, `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const send = (m) => console.log(JSON.stringify(m));
// (Botkins looks the command over first, without this test's variables.)
const note = (what) => process.env.BOTKINS_TEST_SENT && appendFileSync(process.env.BOTKINS_TEST_SENT + ".calls", Date.now() + " " + what + "\\n");
note("started " + process.argv.slice(2).join(" "));
if (process.argv.includes("--version")) { console.log("codex-cli 1.0.0"); process.exit(0); }
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  note(method);
  let result = {};
  if (method === "initialize") result = { userAgent: "codex-cli/1.0" };
  if (method === "account/read") result = { account: { type: "chatgpt", planType: "plus" } };
  if (method === "model/list") result = { data: [{ id: "test", model: "test", displayName: "Test", isDefault: true, supportedReasoningEfforts: [] }] };
  if (method === "thread/start" || method === "thread/resume") result = { thread: { id: "chat-thread" } };
  if (method === "thread/read") result = { thread: { turns: [{ id: "original-turn", status: "interrupted", items: [] }] } };
  if (method === "turn/interrupt") throw Error("Steering must not interrupt");
  if (method === "turn/steer") {
    if (params.expectedTurnId !== "original-turn") throw Error("Wrong turn");
    appendFileSync(process.env.BOTKINS_TEST_SENT, JSON.stringify(params.input[0].text) + "\\n");
  }
  if (method === "turn/start") {
    const prompt = params.input[0].text;
    appendFileSync(process.env.BOTKINS_TEST_SENT, JSON.stringify(prompt) + "\\n");
    const resumed = prompt.includes("Continue the unfinished reply");
    const turnId = resumed ? "continued-turn" : "original-turn";
    send({ id, result: { turn: { id: turnId } } });
    if (resumed) {
      send({ method: "item/completed", params: { threadId: params.threadId, item: { type: "agentMessage", id: "reply", text: "Finished after restart" } } });
      send({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } } });
    }
    return;
  }
  send({ id, result });
});
`, { mode: 0o700 });
const sent = join(dir, "sent");
const env = { ...process.env, BOTKINS_DATA_DIR: dir, BOTKINS_PROVIDERS: "codex", BOTKINS_CODEX_BINARY: cli, BOTKINS_TEST_SENT: sent };
delete env.ELECTRON_RUN_AS_NODE;
const binary = process.env.BOTKINS_BINARY;
// What happened when, for a failure here: a turn that waits says on what (the app starting, the app's
// main thread held up, which it says itself, the stand-in's start, or its answer).
const began = Date.now();
const notes = [];
const note = (what) => notes.push([Date.now(), what]);
const launch = async () => {
  note("app launching");
  const started = await _electron.launch({ executablePath: binary, args: binary ? [] : ["."], env });
  note("app launched");
  started.process().stderr.on("data", (data) => note("app: " + String(data).trim().slice(0, 600)));
  return started;
};
const story = () => {
  const calls = existsSync(sent + ".calls") ? readFileSync(sent + ".calls", "utf8").trim().split("\n").map((line) => [Number(line.slice(0, 13)), "codex: " + line.slice(14)]) : [];
  const run = readPersistedWorkspace(join(dir, "data"))?.runs?.[0];
  return [...notes, ...calls].sort((a, b) => a[0] - b[0]).map(([at, what]) => "  " + String(at - began).padStart(6) + " ms  " + what).join("\n") +
    "\n  the saved turn: " + JSON.stringify(run && { status: run.status, detail: run.detail, eventId: run.eventId, recovering: Object.keys(run.recovery ?? {}), steps: run.steps?.length ?? 0 }) +
    "\n  this computer's load: " + loadavg().map((n) => n.toFixed(1)).join(" ") + " on " + availableParallelism() + " cores";
};
let app;
try {
  app = await launch();
  let page = await app.firstWindow();
  await skipWelcome(page);
  await atHome(page);
  const chatId = await page.evaluate(() => window.botkins.createChat("pip"));
  await page.evaluate((id) => window.botkins.send(id, "Finish the restart check"), chatId);
  note("message sent");
  const disk = () => readPersistedWorkspace(join(dir, "data")).runs[0];
  await expect.poll(() => disk()?.eventId).toBe("original-turn");
  note("turn started");
  const runId = disk().id;
  await openChat(app, chatId);
  const entry = page.getByRole("combobox", { name: "Message", exact: true });
  await entry.fill("Use the small example");
  await entry.press("Enter");
  await expect(page.locator("article.user").last()).toContainText("Use the small example");
  await entry.fill("Use green");
  await page.getByRole("button", { name: "Other ways to send" }).click();
  await page.getByRole("menuitem", { name: "Queue", exact: true }).click();
  await page.getByRole("button", { name: "Steer now" }).click();
  await expect(page.locator("article.user").last()).toContainText("Use green");
  assert.equal(disk().status, "Working");
  assert.equal(disk().id, runId);
  const died = once(app.process(), "exit");
  app.process().kill("SIGKILL");
  await died;
  note("app killed");
  app = await launch();
  page = await app.firstWindow();
  await page.waitForFunction(() => !!window.botkins);
  await expect.poll(() => disk()?.status).toBe("Completed");
  const snapshot = await page.evaluate(() => window.botkins.snapshot());
  assert.deepEqual(snapshot.runs.map((r) => r.id), [runId]);
  assert.deepEqual(snapshot.chats.find((c) => c.id === chatId).messages.map((m) => m.text),
    ["Finish the restart check", "Use the small example", "Use green", "Finished after restart"]);
  const requests = readFileSync(sent, "utf8").trim().split("\n").map(line => JSON.parse(line));
  // Botkins puts who is talking and the time above each message; the last line is what the person wrote.
  assert.deepEqual(requests.slice(0, 3).map((text) => text.split("\n").at(-1)), ["Finish the restart check", "Use the small example", "Use green"]);
  assert.equal(requests.length, 4);
  assert.match(requests[3], /Use the small example[\s\S]*Use green/);
  await atHome(page);
  await openChat(app, chatId);
  await expect(page.locator("article.assistant")).toHaveText(/Finished after restart/);
  console.log("Killed Electron during a turn. The relaunched app completed the same run and chat.");
} catch (error) {
  console.error("What happened when:\n" + story());
  throw error;
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
