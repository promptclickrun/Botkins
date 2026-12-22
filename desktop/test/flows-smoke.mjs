// Flows in the real window, with isolated app data: one list for a schedule, an event, a check and
// a panel refresh; pause and run on both engines; an old routine link and a workflow link; asking a
// bot; the schedule editor and the step editor. BOTKINS_QA_DIR=<dir> saves light and dark screenshots.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { skipWelcome } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-flows-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const qa = process.env.BOTKINS_QA_DIR;
const now = Date.now(), HOUR = 3600_000;
const bots = [["juniper", "Juniper", "mallow"], ["orbit", "Orbit", "orbit"], ["clover", "Clover", "clover"]]
  .map(([id, name, head], i) => ({ id, name, role: "Helper", primary: i === 0, instructions: "Help.", face: "idle", sources: [], look: { head, palette: "original" } }));
const routine = (id, botId, name, entry) => ({
  id, botId, title: "Routine · " + name, time: now - HOUR, established: false, messages: [],
  schedules: [{ id: 1, routine: true, enabled: true, name, prompt: "Summarize what changed.", timezone: "America/Chicago", recurring: true, createdAt: now - 48 * HOUR, nextAt: now + HOUR, ...entry }],
});
const chats = [
  routine("r-brief", "juniper", "Morning brief", { cadence: { kind: "weekdays", time: "08:00" }, cron: "0 8 * * 1-5", nextAt: now + 5 * HOUR, deliver: { to: "feed" } }),
  routine("r-ferry", "orbit", "Ferry times", { script: "./ferry-times.sh", followUp: true, prompt: "Say which crossing moved.", cadence: { kind: "custom", cron: "0 */2 * * *" }, cron: "0 */2 * * *" }),
  routine("r-old", "clover", "Garden notes", { enabled: false, cadence: { kind: "weekly", time: "17:00", days: [0] }, cron: "0 17 * * 0" }),
];
const step = (id, kind, label, x, config, extra) => ({ id, kind, label, position: { x, y: 120 }, config, ...extra });
const workflows = [
  { id: "w-review", name: "Review handoff", description: "Sums up finished work.", enabled: true, createdAt: now - 72 * HOUR, updatedAt: now - HOUR,
    nodes: [step("t", "trigger", "Task moves to Review", 40, { event: "status_changed", toStatus: "review" }, { triggerKind: "task" }), step("a", "agent", "Read the result", 380, { botId: "clover", prompt: "Sum up {{title}}.", outputKey: "summary" }), step("o", "output", "Tell me", 720, { destination: "feed", title: "{{title}}", template: "{{summary}}" })],
    edges: [{ id: "e1", from: "t", to: "a", branch: "default" }, { id: "e2", from: "a", to: "o", branch: "default" }] },
  { id: "w-late", name: "Late parcel", enabled: true, createdAt: now - 72 * HOUR, updatedAt: now - HOUR,
    nodes: [step("t", "trigger", "Carrier update", 40, { routeId: "sample", hasSecret: true }, { triggerKind: "webhook" }), step("c", "condition", "Is it late?", 380, { match: "all", rules: [{ field: "status", op: "equals", value: "late" }] }), step("p", "approval", "Ask first", 720, { message: "The parcel is late. Write to the shop?" })],
    edges: [{ id: "e1", from: "t", to: "c", branch: "default" }, { id: "e2", from: "c", to: "p", branch: "yes" }] },
];
const runs = [
  { id: "run-1", chatId: "r-brief", scheduleId: 1, title: "Morning brief", trigger: "scheduled", time: now - 19 * HOUR, finished: now - 19 * HOUR + 38000, status: "Completed", detail: "" },
  { id: "run-2", chatId: "r-ferry", scheduleId: 1, title: "Ferry times", trigger: "scheduled", time: now - HOUR, finished: now - HOUR + 3000, status: "Completed", silent: true, detail: "" },
];
const done = (nodeId, kind, label, status = "completed") => ({ nodeId, kind, label, status, startedAt: now - HOUR, finishedAt: now - HOUR + 9000 });
const workflowRuns = [
  { id: "wr-1", workflowId: "w-late", workflowName: "Late parcel", triggerNodeId: "t", triggerKind: "webhook", status: "waiting_approval", startedAt: now - HOUR, finishedAt: null, error: null, context: { status: "late" },
    pendingApproval: { nodeId: "p", label: "Ask first", message: "The parcel is late. Write to the shop?", requestedAt: now - HOUR },
    steps: { t: done("t", "trigger", "Carrier update"), c: { ...done("c", "condition", "Is it late?"), branch: "yes" }, p: { ...done("p", "approval", "Ask first", "waiting_approval"), finishedAt: null } } },
  { id: "wr-2", workflowId: "w-review", workflowName: "Review handoff", triggerNodeId: "t", triggerKind: "task", status: "completed", startedAt: now - 3 * HOUR, finishedAt: now - 3 * HOUR + 9000, error: null, context: { title: "Issue 08" },
    steps: { t: done("t", "trigger", "Task moves to Review"), a: done("a", "agent", "Read the result"), o: done("o", "output", "Tell me") } },
];
mkdirSync(join(dir, "data"), { recursive: true });
writeFileSync(join(dir, "data", "workspace.json"), JSON.stringify({ bots, chats, runs, panels: [], workflows, workflowRuns }));

let app, page;
const errors = [];
const flow = (key) => page.locator(`[data-flow="${key}"]`);
const title = (name) => page.locator(".face-page h1", { hasText: name }).waitFor();
const back = () => page.locator(".face-page-bar").getByRole("button", { name: /^Back/ }).click();
async function shot(name) {
  if (!qa) return;
  mkdirSync(qa, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), mode);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(qa, "desktop-" + name + "-" + mode + ".png") });
  }
}
const kept = () => page.evaluate(async () => {
  const s = await window.botkins.snapshot();
  return { routines: s.chats.flatMap((c) => (c.schedules ?? []).map((e) => [c.id, e.id, e.enabled !== false])), workflows: s.workflows.map((w) => [w.id, w.enabled]) };
});

try {
  app = await _electron.launch({ args: ["."], env });
  page = await app.firstWindow();
  page.on("pageerror", (e) => errors.push(e.message));
  await skipWelcome(page);
  await page.evaluate(() => { localStorage.setItem("botkins.startScreen.v1", "face"); window.dispatchEvent(new Event("botkins-start-screen")); });
  await page.setViewportSize({ width: 1240, height: 860 });
  await page.locator(".face-home").waitFor();
  await page.waitForTimeout(700); // Home finishes coming in
  const before = await kept();
  await page.getByRole("button", { name: "Menu", exact: true }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: /^Flows/ }).click();
  await title("Flows");

  // One list, by state and next time, whatever keeps each flow. No tabs.
  await expect(page.locator("[data-flow]")).toHaveCount(5);
  assert.deepEqual(await page.locator("[data-flow]").evaluateAll((rows) => rows.map((r) => r.dataset.flow)),
    ["workflow:w-late", "routine:r-ferry", "routine:r-brief", "workflow:w-review", "routine:r-old"]);
  assert.equal(await page.getByRole("tab").count(), 0);
  await expect(flow("routine:r-brief")).toContainText("Weekdays at 8:00 AM");
  await expect(flow("routine:r-ferry")).toContainText("Every 2 hours, asks Orbit only if its script finds something");
  await expect(flow("workflow:w-review")).toContainText("When a task moves to Review");
  await expect(flow("workflow:w-late")).toContainText("Waiting for approval");
  await shot("list");
  await page.setViewportSize({ width: 760, height: 700 });
  assert.equal(await page.evaluate(() => { const s = document.querySelector(".face-page-scroll"); return s.scrollWidth - s.clientWidth; }), 0, "the narrow list scrolls sideways");
  await shot("list-narrow");
  await page.setViewportSize({ width: 1240, height: 860 });

  // The switch pauses each engine's own record and turns it back on. Nothing is made again.
  for (const key of ["routine:r-brief", "workflow:w-review"]) {
    await flow(key).getByRole("switch").click();
    await expect(flow(key).locator(".flow-next")).toHaveText("Paused");
    await flow(key).getByRole("switch").click();
    await expect(flow(key).locator(".flow-next")).not.toHaveText("Paused");
  }
  assert.deepEqual(await kept(), before);

  // A schedule: its facts, then the editor, which saves onto the same ID.
  await flow("routine:r-brief").locator(".flow-open").click();
  await title("Morning brief");
  const facts = page.locator(".flow-facts");
  for (const words of ["America/Chicago", "Feed", "Alerts everyone", "Completed"]) await expect(facts).toContainText(words);
  await expect(page.getByRole("listbox", { name: "Runs" }).getByRole("option")).toHaveCount(1);
  await shot("schedule");
  await page.locator(".face-page-bar").getByRole("button", { name: "Edit", exact: true }).click();
  await title("Edit Morning brief");
  await shot("schedule-edit");
  await page.locator('.cadence-fields input[type="time"]').fill("09:30");
  await page.getByRole("button", { name: "Save flow" }).click();
  await title("Morning brief");
  await expect(page.locator(".flow-who")).toContainText("Weekdays at 9:30 AM");
  // A change made elsewhere (a bot's tool, the phone) reads back here.
  await page.evaluate(() => window.botkins.updateRoutine("r-brief", { cadence: { kind: "daily", time: "07:15" }, timezone: "America/Chicago" }));
  await expect(page.locator(".flow-who")).toContainText("Daily at 7:15 AM");
  await back();

  // An event with steps: what it does, its runs, then the canvas and the steps list.
  await flow("workflow:w-review").locator(".flow-open").click();
  await title("Review handoff");
  await expect(page.locator(".flow-step-list")).toContainText("Ask Clover");
  await shot("event");
  await page.getByRole("button", { name: "Edit steps" }).click();
  await expect(page.locator(".wf-node")).toHaveCount(3);
  await shot("steps-canvas");
  await page.getByRole("radio", { name: "Steps" }).click();
  await expect(page.locator(".wf-step-card")).toHaveCount(3);
  await shot("steps-list");
  // The last words typed are kept, even when leaving at once.
  await page.getByRole("textbox", { name: "Flow name" }).fill("Review handover");
  await back();
  await title("Review handover");
  await back();
  await flow("workflow:w-late").locator(".flow-open").click();
  const waiting = page.locator(".flow-section", { hasText: "Waiting for you" });
  await waiting.getByRole("button", { name: "Respond" }).click();
  await expect(page.getByText("The parcel is late. Write to the shop?").first()).toBeVisible();
  await shot("approval");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(page.locator(".flow-who")).not.toContainText("Needs you");
  await back();
  await title("Flows");

  // New flow asks a bot first; an idea only fills the box.
  await page.getByRole("button", { name: "New flow" }).click();
  await title("New flow");
  const box = page.getByRole("textbox", { name: /in your own words/ });
  await expect(box).toBeVisible();
  await shot("new");
  await page.locator(".flow-ideas button").first().click();
  await expect(box).toHaveValue(/Every weekday at 8/);
  await page.getByRole("button", { name: /On a schedule/ }).click();
  await title("New schedule");
  await back();
  await title("New flow");
  await back();
  await title("Flows");
  assert.deepEqual((await kept()).routines.map(([id]) => id), before.routines.map(([id]) => id));
  assert.deepEqual(errors, []);
  console.log("flows smoke: ok");
} catch (e) {
  if (qa && page) await page.screenshot({ path: join(qa, "failure.png") }).catch(() => {});
  throw e;
} finally {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
}
