// Real-time computer use and the Default computer-use model in desktop Settings ("computer-use-model-v1"):
// the picker scope, the live switch under Computer use, its prerequisites and caveat, and older or member hosts.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { pickerChange, pickerScopes, pickerTarget, routerAllowed } from "../src/shared/modelPicker.ts";
import { computerUseMode, liveBlocker, LIVE_CAVEAT } from "../src/shared/computerUseMode.ts";

const CAP = "computer-use-model-v1";
const owner = { manage: true, chat: true, routine: true, member: false };
const choice = { model: "vision-1", provider: "copilot", reasoningEffort: "low" };
const decision = { provider: "openrouter", model: "example/decision" };

test("the computer-use default is optional, inherits the current chat, clears with null and never offers Router", () => {
  const empty = pickerTarget("computerUse", { settings: {} });
  assert.deepEqual([empty.saved, empty.inherited, empty.id, empty.source], [null, undefined, null, "Current chat's model"]);
  assert.equal(pickerChange(empty, null), undefined, "nothing to clear");
  const saved = pickerTarget("computerUse", { settings: { computerUseModel: choice } });
  assert.deepEqual(pickerChange(saved, null), { scope: "computerUse", id: null, value: null });
  assert.equal(routerAllowed("computerUse", { ...owner, capabilities: ["model-router-v1", CAP] }), false);
});

test("only the owner of a computer that says it supports it gets the computer-use picker", () => {
  assert.deepEqual(pickerScopes("computerUse", owner, {}), ["computerUse"], "this computer");
  assert.deepEqual(pickerScopes("computerUse", { ...owner, capabilities: [CAP] }, {}), ["computerUse"]);
  assert.deepEqual(pickerScopes("computerUse", { ...owner, capabilities: [] }, {}), [], "an older computer");
  assert.deepEqual(pickerScopes("computerUse", { ...owner, member: true, memberId: "m", capabilities: [CAP] }, {}), [], "a member with manage rights");
});

test("the mode names what runs and real-time states its prerequisites", () => {
  assert.equal(computerUseMode({ realtimeComputerUse: true }), "off", "real-time without Computer use runs nothing");
  assert.equal(computerUseMode({ computerUse: true }), "standard");
  assert.equal(computerUseMode({ computerUse: true, realtimeComputerUse: true, decisionModel: decision }), "live");
  assert.match(liveBlocker({}), /Computer use/);
  assert.match(liveBlocker({ computerUse: true }), /Decision model/);
  assert.equal(liveBlocker({ computerUse: true, decisionModel: decision }), "");
  assert.match(LIVE_CAVEAT, /reads images/);
  assert.match(LIVE_CAVEAT, /current chat's model/);
  assert.match(LIVE_CAVEAT, /never switches/);
});

test("Settings: the live switch under Computer use, its labels, prerequisites and the computer it changes", async (t) => {
  const executablePath = findChromiumExecutable();
  if (!executablePath) return t.skip("Chromium or Google Chrome is not installed");
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createRoot } from 'react-dom/client';
        import './style.css';
        import { ComputerUseSection } from './AccessSettings';
        import { ComputerUseModes } from './ComputerUseModes';
        const root = createRoot(document.getElementById('app'));
        window.show = (settings, host = null) => root.render(<ComputerUseSection enabled={settings.computerUse === true} remote={!!host}
          modes={<ComputerUseModes settings={settings} host={host} openDefaults={() => window.opened.push('defaults')} openDecision={() => window.opened.push('decision')} />} />);`,
      loader: "tsx", resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    },
    bundle: true, write: false, jsx: "automatic", outdir: "out", loader: { ".ttf": "empty", ".png": "empty", ".svg": "empty", ".webp": "empty" },
    // Avatars come from Vite's kit (virtual:botkins-kit); this section draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({ head: 'mallow', palette: 'original' }); export const colorOf = () => '#ffc4d7'; export const botkinArt = () => () => {}; export const useAvatarAnimations = () => false; export const BotAvatar = () => null, hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 520, height: 900 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => route.abort());
  await page.route("https://localhost/", (route) => route.fulfill({ contentType: "text/html", body: '<html><body><main id="app"></main></body></html>' }));
  await page.goto("https://localhost/");
  const calls = [];
  let refuse = "";
  await page.exposeFunction("hostCall", (name, args) => {
    calls.push([name, ...args]);
    if (refuse) throw new Error(refuse);
    if (name === "models") return [{ id: "vision-1", name: "Vision One", provider: "copilot", available: true, efforts: ["low"], vision: true }];
    if (name === "providers") return [{ id: "copilot", name: "GitHub Copilot", enabled: true, connected: true, default: true }];
    return null;
  });
  await page.evaluate(() => {
    window.opened = [];
    const call = (name) => (...args) => window.hostCall(name, args);
    window.botkins = new Proxy({}, { get: (_t, name) => call(String(name)) });
  });
  await page.addStyleTag({ content: outputFiles.find((file) => file.path.endsWith(".css"))?.text ?? "" });
  await page.addScriptTag({ content: outputFiles.find((file) => file.path.endsWith(".js")).text });
  const live = page.getByRole("switch", { name: "Real-time computer use" });

  // Computer use off: nothing about modes shows, so the switch can't be mistaken for a grant.
  await page.evaluate(() => window.show({ computerUse: false }));
  assert.equal(await live.count(), 0);

  // Computer use on, no Decision model: the switch is off, can't turn on, and says why.
  await page.evaluate(() => window.show({ computerUse: true }));
  assert.equal(await live.isChecked(), false);
  assert.equal(await live.isDisabled(), true);
  const group = page.getByRole("group", { name: "Computer use mode" });
  assert.match(await group.innerText(), /Mode\s*[\s\S]*Standard/);
  assert.match(await group.innerText(), /Choose a Decision model first\./);
  assert.match(await group.innerText(), /Current chat's model/, "no default: it says what it inherits");
  assert.ok((await group.innerText()).includes(LIVE_CAVEAT), "the caveat shows before the switch can be turned on");
  await page.getByRole("button", { name: "Choose a Decision model" }).click();
  await page.getByRole("button", { name: "Change" }).click();
  assert.deepEqual(await page.evaluate(() => window.opened), ["decision", "defaults"]);
  assert.equal(calls.some(([name]) => name === "setPreferences"), false);

  // With a Decision model it turns on through the existing settings update, and only that field.
  await page.evaluate((decision) => window.show({ computerUse: true, decisionModel: decision }), decision);
  await live.click();
  await page.waitForFunction(() => document.querySelector('[role="switch"][aria-label="Real-time computer use"]')?.getAttribute("aria-checked") === "true");
  assert.deepEqual(calls.filter(([name]) => name === "setPreferences"), [["setPreferences", { realtimeComputerUse: true }]]);

  // Live and a saved default: the mode and the model are named plainly.
  await page.evaluate(({ decision, choice }) => window.show({ computerUse: true, realtimeComputerUse: true, decisionModel: decision, computerUseModel: choice }), { decision, choice });
  await page.waitForFunction(() => /Real-time/.test(document.querySelector('[aria-label="Computer use mode"] .set-pill')?.textContent ?? ""));
  assert.match(await group.innerText(), /Standard control is paused/);
  await page.waitForFunction(() => /Vision One/.test(document.querySelector('[aria-label="Computer use mode"]')?.textContent ?? ""));

  // A refused write puts the switch back and shows the computer's words.
  refuse = "Choose a Decision model in Settings before turning on live computer use.";
  await live.click();
  await page.getByRole("alert").waitFor();
  assert.match(await page.getByRole("alert").innerText(), /Decision model/);
  assert.equal(await live.isChecked(), true);
  refuse = "";

  // A saved model the catalog no longer offers stays saved and says so.
  await page.evaluate(({ decision }) => window.show({ computerUse: true, decisionModel: decision, computerUseModel: { model: "retired", provider: "copilot" } }), { decision });
  await page.waitForFunction(() => /Computer use stops instead of switching models/.test(document.querySelector('[aria-label="Computer use mode"]')?.textContent ?? ""));

  // An older remote gets the Update line; a member sees nothing.
  await page.evaluate(() => window.show({ computerUse: true }, { name: "Mac Studio", capabilities: [], hostId: "mac" }));
  assert.equal(await live.count(), 0);
  assert.match(await page.locator(".update-host").innerText(), /Update Mac Studio to use real-time computer use\./);
  await page.evaluate(() => window.show({ computerUse: true }, { name: "Team box", capabilities: [], member: true, hostId: "team" }));
  assert.equal(await live.count(), 0);
  assert.equal(await page.locator(".update-host").count(), 0);
  assert.deepEqual(errors, []);
});
