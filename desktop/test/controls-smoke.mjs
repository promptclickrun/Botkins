import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron, expect } from "@playwright/test";
import { atHome, home, openPlace, search } from "./welcome-helper.mjs";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { seedApp } from "./starter.mjs";
import { closeWork, openWork } from "./work-pane-helper.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-controls-ui-"));
// GitHub Copilot and Claude only, so the picker shows two providers whatever else this computer has.
const env = { ...process.env, BOTKINS_DATA_DIR: dir, BOTKINS_PROVIDERS: "copilot,claude" };
// A new workspace has no bots; this smoke starts with the three test bots (test/starter.mjs).
seedApp(dir);
delete env.ELECTRON_RUN_AS_NODE;
const launch = () =>
  _electron.launch({
    args: process.env.BOTKINS_BINARY ? [] : ["."],
    executablePath: process.env.BOTKINS_BINARY,
    env,
  });
// A second runtime with its own state, to read Copilot's command list for comparison.
const probe = new CopilotClient({
  mode: "coding-agent",
  runtime: RuntimeConnection.forInProcess({ baseDirectory: join(dir, "probe") }),
});
const live = process.env.BOTKINS_LIVE === "1";
let app, page, session;
const errors = [];
async function start() {
  app = await launch();
  page = await home(app);
  page.on("pageerror", (e) => errors.push(e.message));
  await atHome(page);
}
const button = (name) => page.getByRole("button", { name, exact: true });
const entry = () =>
  page.getByRole("combobox", { name: "Message", exact: true });
const snap = () => page.evaluate(() => window.botkins.snapshot());
const dialog = () => page.getByRole("dialog");
const wait = (fn) =>
  expect.poll(fn, { timeout: 120000, intervals: [100, 250, 500] });
// The model picker (src/ModelPicker.tsx): a listbox grouped by provider and the model's real reasoning levels.
const listbox = () => dialog().getByRole("listbox", { name: "Model", exact: true });
const choice = (m) =>
  listbox().getByRole("group", { name: m.providerName, exact: true }).getByRole("option", { name: m.name, exact: true });
const inherit = (name) => dialog().getByRole("button", { name: new RegExp("^" + name) });
const levels = () => dialog().getByRole("radiogroup", { name: "Reasoning" });
const apply = () => dialog().getByRole("button", { name: /^Apply/ });
async function level(...keys) {
  await levels().locator("[tabindex=\"0\"]").focus();
  for (const key of keys) await page.keyboard.press(key);
}
const EFFORTS = { xhigh: "Extra high", max: "Max", none: "None", minimal: "Minimal" };
const effortLabel = (e) => EFFORTS[e] ?? e.charAt(0).toUpperCase() + e.slice(1);
async function send(prompt) {
  await expect(dialog()).toBeHidden();
  await entry().click();
  await entry().fill(prompt);
  await expect(entry()).toHaveValue(prompt);
  await button("Send message").click();
  await expect(entry()).toHaveValue("");
}
async function finished(label) {
  await wait(async () => {
    const r = (await snap()).runs[0];
    return r?.status !== "Working" && r?.title === label.slice(0, 100);
  }).toBe(true);
  const r = (await snap()).runs[0];
  assert.equal(r.status, "Completed", r.detail);
  return r;
}
async function record(name) {
  if (process.env.BOTKINS_QA_DIR) {
    mkdirSync(process.env.BOTKINS_QA_DIR, { recursive: true });
    await page.screenshot({
      path: join(process.env.BOTKINS_QA_DIR, name + ".png"),
    });
  }
}
try {
  await start();
  await probe.start();
  session = await probe.createSession({
    model: "auto",
    permissions: { onRequest: () => ({ kind: "reject" }) },
  });
  const commands = (await session.rpc.commands.list()).commands.filter(
    (c) => c.kind === "builtin",
  );
  const menu = await page.evaluate(() => window.botkins.catalog("pip"));
  for (const c of commands) {
    const item = menu.choices.find((i) => i.command === c.name);
    assert.ok(item, c.name);
    for (const a of c.aliases ?? []) assert.ok(item.aliases.includes(a), a);
  }
  const models = await page.evaluate(() => window.botkins.models());
  // The Copilot model the turns below run on (the /usage checks need Copilot's runtime).
  const candidates = models.filter(
    (m) =>
      m.provider === "copilot" && m.available && m.efforts.includes("low") && m.efforts.includes("high"),
  );
  const model = candidates.find((m) => m.id.includes("sol")) ?? candidates[0];
  assert.ok(model);
  await openPlace(page, "Settings");
  await page.locator(".set-default").click();
  // Models are grouped under their provider, each heading with the provider's mark.
  await choice(model).waitFor();
  const groups = await listbox().getByRole("group").evaluateAll((gs) => gs.map((g) => g.getAttribute("aria-label")));
  assert.ok(groups.includes("GitHub Copilot"), groups.join(", "));
  await expect(listbox().locator(".mp-group-head .provider-icon[data-provider=copilot]")).toHaveCount(1);
  if (models.some((m) => m.provider === "claude")) {
    assert.ok(groups.includes("Claude"), groups.join(", "));
    assert.ok(groups.indexOf("GitHub Copilot") < groups.indexOf("Claude"), "providers keep the registry's order");
    await expect(listbox().locator(".mp-group-head .provider-icon[data-provider=claude]")).toHaveCount(1);
    const claude = models.find((m) => m.provider === "claude");
    await expect(choice(claude)).toHaveCount(1);
    console.log("The picker groups GitHub Copilot and Claude models under their own headings and marks.");
  } else console.log("Claude isn't connected on this computer; only the GitHub Copilot group was checked.");
  // Search filters by name and provider; nothing found says so.
  await dialog().getByLabel("Search models").fill(model.name);
  await expect(choice(model)).toBeVisible();
  await dialog().getByLabel("Search models").fill("no-such-model-zz");
  await dialog().getByText("No models match", { exact: false }).waitFor();
  await dialog().getByLabel("Search models").fill("");
  await choice(model).click();
  await expect(choice(model)).toHaveAttribute("aria-selected", "true");
  await level("End", "Home");
  await expect(levels().getByRole("radio", { checked: true })).toHaveText(effortLabel(model.efforts[0]));
  await apply().click();
  await wait(async () => (await snap()).settings.model.reasoningEffort).toBe(
    model.efforts[0],
  );
  await page.getByRole("tab", { name: "Appearance", exact: true }).click();
  await page.getByRole("button", { name: /^Thinking style/ }).click();
  const thinking = dialog().getByRole("radiogroup", { name: "Thinking style" });
  await thinking.getByRole("radio", { name: "Orbit" }).click();
  await wait(async () => (await snap()).settings.appearance.thinkingStyle).toBe("orbit");
  const preview = dialog().getByRole("slider", { name: "Thinking preview" });
  await preview.scrollIntoViewIfNeeded();
  await preview.press("End");
  await preview.press("ArrowLeft");
  await expect(preview).toHaveAttribute("aria-valuetext", "High");
  assert.equal((await snap()).settings.model.reasoningEffort, model.efforts[0], "preview leaves the model alone");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await preview.press("Home");
  const picture = () => preview.locator("canvas").evaluate((c) => c.toDataURL());
  const still = await picture();
  await page.waitForTimeout(200);
  assert.equal(still === await picture(), true, "no idle frames with reduced motion");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(async () => still !== await picture()).toBe(true);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const hidden = await picture();
  await page.waitForTimeout(200);
  assert.equal(hidden === await picture(), true, "a hidden window stops the scene");
  await page.evaluate(() => {
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(async () => hidden !== await picture()).toBe(true);
  await page.getByRole("tab", { name: "Appearance", exact: true }).click();
  await dialog().getByRole("radiogroup", { name: "Light or dark" }).getByRole("radio", { name: "Dark", exact: true }).click();
  await dialog().getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name: "Bluebell", exact: true }).click();
  await wait(async () => (await snap()).settings.appearance.colorTheme).toBe("bluebell");
  await expect
    .poll(() =>
      page.evaluate(
        () => getComputedStyle(document.documentElement).colorScheme === "dark",
      ),
    )
    .toBe(true);
  await dialog().getByRole("switch", { name: "Use theme color for your messages" }).click();
  await dialog().getByLabel("Bubble color", { exact: true }).fill("#8bc6b2");
  await wait(async () => (await snap()).settings.appearance.bubble).toBe(
    "#8bc6b2",
  );
  await record("appearance");
  await page.getByRole("tab", { name: "Permissions", exact: true }).click();
  await dialog().getByRole("button", { name: /^Approvals\b/ }).click();
  await dialog().getByLabel("Approval level").selectOption("read");
  await dialog()
    .getByLabel("Custom question instructions")
    .fill("When I request a team brief, ask which audience should read it.");
  await button("Save instructions").click();
  await button("Close dialog").click();
  await search(page, "New chat");
  await dialog().getByRole("button", { name: /Pip/ }).click();
  // The bot's default is its own sheet, opened from Settings > Models & thinking > the bot.
  const openBotDefault = async () => {
    await openPlace(page, "Settings");
    await page.getByRole("tab", { name: "Models & thinking", exact: true }).click();
    await page.locator(".set-row-link", { hasText: "Pip" }).first().click();
  };
  await openBotDefault();
  await choice(model).click();
  await level("End");
  await apply().click();
  await wait(async () => (await snap()).bots[0].model?.reasoningEffort).toBe(
    model.efforts.at(-1),
  );
  await button("Close dialog").click();
  await expect(dialog()).toBeHidden();
  assert.equal((await snap()).settings.model.reasoningEffort, model.efforts[0]);
  await entry().fill("/models");
  await expect(
    page.getByRole("option", { selected: true }).first(),
  ).toContainText("/model", { timeout: 45000 });
  await entry().press("Enter");
  await expect(inherit("Use bot default")).toHaveAttribute("aria-pressed", "true");
  // Arrow keys move the choice through the list, and clearing it goes back to the bot's default.
  const first = models.find((m) => m.available);
  await listbox().focus();
  await page.keyboard.press("Home");
  await expect(choice(first)).toHaveAttribute("aria-selected", "true");
  await inherit("Use bot default").click();
  await expect(inherit("Use bot default")).toHaveAttribute("aria-pressed", "true");
  await choice(model).click();
  await level("End", "Home");
  await record("chat-model");
  await apply().click();
  await wait(async () => (await snap()).chats[0].model?.reasoningEffort).toBe(
    model.efforts[0],
  );
  await expect(dialog()).toBeHidden();
  // The work pane's Details names the model with its provider's mark and thinking level (it moved there from the header).
  await openWork(page, "Details and model");
  const header = page.getByRole("button", { name: /^Model: .*Change model and thinking$/ });
  await expect(header).toContainText(model.name);
  await expect(header).toContainText(effortLabel(model.efforts[0]));
  await expect(header.locator(".provider-icon[data-provider=copilot]")).toHaveCount(1);
  await closeWork(page);
  await entry().click();
  await entry().fill("/btw");
  await expect(
    page.getByRole("option", { selected: true }).first(),
  ).toContainText("/btw", { timeout: 45000 });
  await entry().press("Escape");
  await send("/usage");
  await finished("/usage");
  const usage = (await snap()).chats[0].messages.at(-1);
  assert.match(usage.text, /usage/i);
  assert.equal(usage.plain, true);
  const output = page.locator("article.command pre.command-output").last();
  await output.waitFor({ timeout: 5000 });
  assert.equal(await output.textContent(), usage.text);
  console.log(
    "Matched " +
      commands.length +
      " native commands and their aliases. " +
      models.length +
      " models; global, bot and chat pickers, dark appearance and /usage verified.",
  );
  if (live) {
    const code = randomUUID().slice(0, 8);
    const basic =
      "Remember " + code + ". Reply with that code only. Do not use tools.";
    await send(basic);
    const main = await finished(basic);
    assert.equal(main.model.model, model.id);
    assert.equal(main.model.reasoningEffort, model.efforts[0]);
    const before = await snap();
    await send(
      "/btw Which code did I ask you to remember? Reply with the code.",
    );
    const side = page.getByRole("region", { name: "Side answer" });
    await expect(side).toContainText(code, { timeout: 120000 });
    const after = await snap();
    assert.equal(after.runs.length, before.runs.length);
    assert.equal(
      after.chats[0].messages.length,
      before.chats[0].messages.length,
    );
    await button("Dismiss side answer").click();
    const question =
      "Create a team brief. First use the ask_user tool right now to ask which audience, with the choices Partners and Editors. Wait for my answer, then reply with the audience only.";
    await send(question);
    const q = page.getByRole("region", { name: "Clarifying question" });
    await q.waitFor({ timeout: 120000 });
    const qcode = "Editors";
    const choice = q.getByRole("button", { name: qcode, exact: true });
    if (await choice.count()) await choice.click();
    else await q.getByLabel("Your answer").fill(qcode);
    await record("clarification");
    await q.getByRole("button", { name: "Send answer" }).click();
    await finished(question);
    assert.match((await snap()).chats[0].messages.at(-1).text, /Editors/i);
    const card =
      "Call the render_card tool exactly once with title Test report, a metric labeled Samples with value 3, and reply button Show details. Reply briefly after the card.";
    await send(card);
    await finished(card);
    await expect(
      page.getByRole("region", { name: "Test report" }),
    ).toContainText("Samples");
    await button("Show details").click();
    await expect(entry()).toHaveValue("Show details");
    const trail = page.getByRole("region", { name: "Tool activity" }).last();
    await expect(trail.locator("button").first()).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await trail.locator("button").first().click();
    await expect(trail).toContainText("render_card");
    await record("tool-card");
    console.log(
      "Actual SDK model/effort, native side question with context, ask_user choice and rich-card/tool trail passed.",
    );
  }
  // The header's model button names the model it shows the maker's mark of.
  await page.locator(".face-head").getByRole("button", { name: /^Model: / }).click();
  // The chat's own model shows beside the chat, not in a dialog.
  const beside = page.locator(".work-pane");
  await beside.getByRole("button", { name: /^Use bot default/ }).click();
  await beside.getByRole("button", { name: /^Apply/ }).click();
  await expect(beside).toHaveCount(0);
  const botCheck = "/usage ";
  await send(botCheck);
  await wait(async () => (await snap()).runs[0].model?.reasoningEffort).toBe(
    model.efforts.at(-1),
  );
  await openBotDefault();
  await inherit("Use the team default").click();
  await apply().click();
  await button("Close dialog").click();
  await expect(dialog()).toBeHidden();
  await openPlace(page, "Settings");
  await page.locator(".set-default").click();
  await dialog().getByRole("button", { name: "Use the model's default" }).click();
  await apply().click();
  await button("Close dialog").click();
  const count = (await snap()).runs.length;
  await send("/usage");
  await wait(async () => {
    const s = await snap();
    return s.runs.length === count + 1 && s.runs[0].status === "Completed";
  }).toBe(true);
  const inherited = (await snap()).runs[0].model;
  assert.equal(inherited.model, model.id);
  assert.equal(inherited.reasoningEffort, undefined);
  const scheduled = "/after 4h Say hello";
  await send(scheduled);
  await finished(scheduled);
  await send("/every stop 1");
  await finished("/every stop 1");
  assert.equal((await snap()).chats[0].schedules.length, 0);
  console.log(
    "A resumed SDK session adopted the bot override, then the global provider-default effort. Native schedule registration and removal passed.",
  );
  await app.close();
  app = undefined;
  await start();
  const persisted = await snap();
  assert.equal(persisted.settings.appearance.theme, "dark");
  assert.equal(persisted.settings.approval, "read");
  assert.equal(persisted.chats[0].model, undefined);
  assert.equal(persisted.settings.model.model, model.id);
  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("Relaunch preserved settings and chat. No renderer exceptions.");
} finally {
  if (app) await app.close();
  if (session) {
    await session.disconnect();
    await probe.deleteSession(session.sessionId).catch(() => {});
  }
  await probe.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
