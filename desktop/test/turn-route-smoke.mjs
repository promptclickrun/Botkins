// Non-live smoke for a turn's route (src/TurnRoute.tsx). No model runs: a finished
// routed turn is seeded with its handoffs, and the window must show a divider for each (a failover
// keeps its own line instead), a tag under the reply that names its model, mode and route, and a
// keyboard-reachable tag that opens the side pane's Route tab on that turn.
// Set TURN_ROUTE_SHOTS to a folder to save screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";
import { seedApp } from "./starter.mjs";

const shots = process.env.TURN_ROUTE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), "botkins-turn-route-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
seedApp(dir);
const workspaceFile = join(dir, "data", "workspace.json");
const workspace = JSON.parse(readFileSync(workspaceFile, "utf8"));
const bot = workspace.bots[0];
const chatId = randomUUID();
const runId = randomUUID();
const now = Date.now() - 60_000;
workspace.settings = { ...workspace.settings, onboarded: true, aiSharing: "allow", steps: "folded", thinking: "hidden" };
workspace.chats.unshift({ id: chatId, botId: bot.id, title: "Routed turn", time: now, established: true, mode: "plan", messages: [
  { role: "user", text: "The checkout test is flaky on CI only. Find out why.", runId, time: now },
  { role: "assistant", text: "The test waits on a fixed timer. I swapped it for a wait on the status role.", runId, time: now + 40_000 },
] });
workspace.runs.unshift({
  id: runId,
  chatId,
  title: "The checkout test is flaky",
  time: now,
  finished: now + 41_000,
  status: "Completed",
  detail: "",
  mode: "plan",
  model: { model: "claude-sonnet-4-5", provider: "claude", reasoningEffort: "medium" },
  router: { level: "balanced", pattern: "cascade", reason: "needs-frontier", judge: { accepted: false, p: 0.41 } },
  route: [
    { id: "decision-1", kind: "decision", model: "decision-1", started: now + 500, finished: now + 1100, status: "done", pattern: "cascade", reason: "needs-frontier" },
    { id: "draft-2", kind: "draft", model: "claude-haiku-4-5", reasoningEffort: "low", started: now + 1200, finished: now + 10_000, status: "done", input: 4100, output: 600 },
    { id: "judge-3", kind: "judge", model: "decision-1", started: now + 10_000, finished: now + 10_400, status: "rejected", p: 0.41 },
    { id: "escalate-4", kind: "escalate", model: "claude-opus-4-5", reasoningEffort: "high", started: now + 10_500, finished: now + 34_000, status: "done" },
    { id: "failover-5", kind: "failover", from: "Claude Sonnet 4.5", to: "Claude Sonnet 4.5", reason: "quota", started: now + 34_100, finished: now + 34_100, status: "done" },
  ],
  steps: [],
});
writeFileSync(workspaceFile, JSON.stringify(workspace));

let app;
try {
  app = await _electron.launch({ args: ["."], env });
  const page = await home(app);
  await atHome(page);
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send("open-chat", id), chatId);
  await expect(page.locator("article.assistant")).toContainText("status role");
  // One divider per handoff, in order, before the reply. The failover is not a divider.
  const dividers = page.locator(".handoff-divider");
  await expect(dividers).toHaveCount(4);
  const lines = await dividers.allTextContents();
  assert.deepEqual(lines, [
    "Router chose Cascade · needs a frontier model",
    "Claude Haiku 4.5 drafted",
    "Draft judged not enough (0.41)",
    "Claude Opus 4.5 took over",
  ]);
  const order = await page.locator(".chat-column > *").evaluateAll((nodes) => nodes.map((n) => n.textContent ?? ""));
  assert.ok(order.findIndex((t) => t.includes("took over")) < order.findIndex((t) => t.includes("status role")), "the dividers come before the reply");
  // The tag under the reply: model, mode, router and the failover.
  const tag = page.getByRole("button", { name: /How this turn ran/ });
  await expect(tag).toContainText("Claude Sonnet 4.5");
  await expect(tag).toContainText("Plan");
  await expect(tag).toContainText("Router Balanced");
  await expect(tag).toContainText("Cascade");
  await expect(tag).toContainText("5 handoffs");
  if (shots) await page.screenshot({ path: join(shots, "desktop-chat.png") });
  // From the keyboard: focus the tag and press Enter.
  await tag.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("region", { name: "Route of this turn" });
  await expect(panel).toBeVisible();
  const rows = panel.locator(".route-rows > li");
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(0)).toContainText("Decision");
  await expect(rows.nth(1)).toContainText("4,700 tokens");
  await expect(rows.nth(4)).toContainText("Failover");
  await expect(rows.nth(5)).toContainText("Reply");
  await expect(panel.locator(".route-why")).toContainText("needs a frontier model");
  if (shots) await page.screenshot({ path: join(shots, "desktop-route.png") });
  console.log("turn-route smoke: passed");
} finally {
  await app?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
