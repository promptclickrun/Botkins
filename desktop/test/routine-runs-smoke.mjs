// A routine's Runs tab through the UI ("routine-runs-v1"), with isolated app data: the tab lists every
// run with its length, a filter narrows it, and the chosen run shows its tiles, script output and reply.
// BOTKINS_QA_DIR=<dir> saves light and dark screenshots there.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron, expect } from "@playwright/test";
import { atHome, home } from "./welcome-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-routine-runs-"));
const env = { ...process.env, BOTKINS_DATA_DIR: dir };
delete env.ELECTRON_RUN_AS_NODE;
const qa = process.env.BOTKINS_QA_DIR;
const now = Date.now(),
  HOUR = 3600000;
const bots = [{ id: "gordie", name: "Gordie", role: "Household", instructions: "Help.", face: "idle", sources: [], look: { head: "pip", palette: "original" } }];
const chat = {
  id: "routine-pkg",
  botId: "gordie",
  title: "Routine · Package watch",
  time: now,
  established: false,
  schedules: [{ id: 1, routine: true, enabled: true, name: "Package watch", prompt: "Tell me what changed.", script: "./check-packages.sh", followUp: true, cadence: { kind: "custom", cron: "0 */2 * * *" }, cron: "0 */2 * * *", timezone: "UTC", recurring: true, nextAt: now + HOUR, createdAt: now - 48 * HOUR }],
  messages: [{ role: "assistant", text: "Two packages arrive today: the router and the cat food.", runId: "r2" }],
};
const run = (id, ago, extra) => ({ id, chatId: chat.id, scheduleId: 1, title: "Package watch", trigger: "scheduled", time: now - ago, detail: "", ...extra });
const runs = [
  run("r1", 2 * HOUR, { status: "Needs you", ending: "failed", finished: now - 2 * HOUR + 4000, detail: "The script finished (exit code 1).", script: { exitCode: 1 }, steps: [{ id: "s1", name: "Script", label: "", status: "Failed", started: now - 2 * HOUR, output: "fetching 3 carriers…\nups: 200 OK (2 tracked)\nfedex: 401 Unauthorized\nerror: token expired for fedex, aborting" }] }),
  run("r2", 4 * HOUR, { status: "Completed", finished: now - 4 * HOUR + 38000, script: { exitCode: 0 }, model: { model: "claude-sonnet-5", provider: "anthropic" }, usage: { input: 5200, output: 1000 }, delivery: { to: "feed", itemId: "x" }, steps: [{ id: "s2", name: "Script", label: "", status: "Done", started: now - 4 * HOUR, output: "ups: 2 tracked\nfedex: 1 tracked" }] }),
  run("r3", 6 * HOUR, { status: "Completed", silent: true, noOutput: true, finished: now - 6 * HOUR + 2000, script: { exitCode: 0 } }),
  run("r4", 8 * HOUR, { status: "Completed", trigger: "manual", finished: now - 8 * HOUR + 35000, model: { model: "claude-sonnet-5" }, usage: { input: 4800, output: 900 } }),
];
mkdirSync(join(dir, "data"), { recursive: true });
writeFileSync(join(dir, "data", "workspace.json"), JSON.stringify({ bots, chats: [chat], runs }));

let app, page;
const errors = [];
const main = () => page.locator("main");
async function shot(name) {
  if (!qa) return;
  mkdirSync(qa, { recursive: true });
  for (const mode of ["light", "dark"]) {
    await page.evaluate((theme) => window.botkins.setPreferences({ appearance: { theme } }), mode);
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.mode)).toBe(mode);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(qa, name + "-" + mode + ".png") });
  }
}

try {
  app = await _electron.launch({ args: process.env.BOTKINS_BINARY ? [] : ["."], executablePath: process.env.BOTKINS_BINARY, env });
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize?.({ width: 1360, height: 900 });
  await atHome(page);
  await page.locator("aside nav").getByRole("button", { name: "Work", exact: true }).click();
  await main().getByRole("button", { name: /Package watch/ }).first().click();
  await main().getByRole("heading", { name: "Package watch" }).waitFor();
  await main().getByRole("radio", { name: /^Runs/ }).click();

  const list = main().getByRole("listbox", { name: "Runs" });
  await expect(list.getByRole("option")).toHaveCount(4);
  await expect(list.getByRole("option").first()).toContainText("Failed");
  await expect(list.getByRole("option").first()).toContainText("Script exit 1");
  await expect(list.getByRole("option").first()).toContainText("0:04");
  // The newest run is open: its tiles and the script's output.
  const detail = main().getByRole("region", { name: "Run" });
  await expect(detail).toContainText("Script only");
  await expect(detail).toContainText("fedex: 401 Unauthorized");
  await shot("routine-runs-failed");

  // Opening the completed run shows its model, tokens, where it went and the reply.
  await list.getByRole("option").nth(1).click();
  await expect(detail).toContainText("claude-sonnet-5");
  await expect(detail).toContainText("6.2k");
  await expect(detail).toContainText("Feed");
  await expect(detail).toContainText("Two packages arrive today");

  // The Failed filter keeps only the failed run.
  await main().getByRole("button", { name: "Failed · 1" }).click();
  await expect(list.getByRole("option")).toHaveCount(1);
  await main().getByRole("button", { name: "All", exact: true }).click();
  await list.getByRole("option").nth(1).click();
  await shot("routine-runs-completed");

  // Overview is the page as it was.
  await main().getByRole("radio", { name: "Overview" }).click();
  await main().getByRole("heading", { name: "Schedule" }).waitFor();
  assert.deepEqual(errors, []);
  console.log("routine runs smoke: ok");
} finally {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
}
