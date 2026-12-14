// Run with node --test test/working-tab-smoke.mjs. Two headless browsers: the React
// renderer, and the native work page. Only the renderer IPC boundary is substituted.
import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";
import { NativeBrowserEngine } from "../desktop/browser/native-engine.mjs";
import { guardWorkingTools, WorkingTab } from "../desktop/browser/working-tab.mjs";
import { Screen } from "../desktop/link/screen.mjs";

test("Show browser controls the exact native page and never a display", async t => {
  const executable = findChromiumExecutable();
  if (!executable) return t.skip("No Chromium installed");
  const engine = new NativeBrowserEngine({ executable, displayMode: "headless", persist: false });
  t.after(() => engine.close());
  await engine.ensureStarted();
  const tab = engine.tabsById.get(engine.activeTabId);
  const evaluate = async expression => (await engine.cdp.send("Runtime.evaluate", { expression, returnByValue: true }, { sessionId: tab.sessionId })).result.value;
  await evaluate(`document.body.innerHTML = '<input style="position:fixed;inset:0;width:100%;height:100%">'`);
  const workingTab = new WorkingTab(engine);
  guardWorkingTools({ computerUse: {} }, workingTab, {});
  await engine.call("browser_snapshot", { tabId: tab.id });
  assert.equal(workingTab.source.tabId, tab.id);
  let mode = "control";
  const screen = new Screen({ workingTab, mode: () => mode, dirs: [] });
  t.after(() => screen.dispose());
  const browser = await chromium.launch({ executablePath: executable, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("https://viewer.test/**", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto("https://viewer.test/");
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.exposeFunction("remoteScreen", (host, _id, method, action, options) => {
    assert.equal(host, "local");
    assert.equal(method, "tab");
    return screen.tab.call(screen.tab.local, action, options);
  });
  await page.evaluate(() => { window.botkins = { remoteScreen: window.remoteScreen }; });
  const result = await build({ stdin: { contents: `import {BrowserButton} from './src/ComputerScreen';
    import './src/sidepane.css'; import {createRoot} from 'react-dom/client'; createRoot(document.body).render(<BrowserButton/>);`,
    resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, outdir: "out", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
  for (const file of result.outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const click = name => page.getByRole("button", { name, exact: true }).click().catch(async error => {
    throw new Error([error.message, ...errors, await page.locator("body").innerText()].join("\n"));
  });
  assert.equal(workingTab.viewer, undefined);
  await click("Show browser");
  await click("Take control");
  await page.locator(".computer-stage.controlling").click();
  await assert.rejects(engine.call("browser_snapshot", { tabId: tab.id }), /paused/i);
  await page.keyboard.type("ok");
  await expect.poll(() => evaluate(`document.querySelector('input').value`)).toBe("ok");
  await click("Hand back");
  assert.ok(workingTab.paused);
  await click("Confirm hand back");
  await expect.poll(() => workingTab.paused).toBe(false);
  await click("Stop");
  await expect.poll(() => !!workingTab.viewer).toBe(false);
  await click("Show browser");
  await click("Take control");
  await expect.poll(() => !!workingTab.viewer?.lease).toBe(true);
  await click("Stop");
  await expect.poll(() => !!workingTab.viewer).toBe(false);
  mode = "off";
  screen.modeChanged();
  await click("Show browser");
  await click("Resume tools");
  assert.equal(await page.locator(".computer-stage").count(), 0);
  await click("Cancel");
  assert.ok(workingTab.paused);
  await click("Resume tools");
  await click("Confirm resume");
  await expect.poll(() => workingTab.paused).toBe(false);
  assert.equal(screen.mode(), "off");
  assert.deepEqual(errors, []);
});
