// The desktop's MCP App card (src/McpAppCard.tsx) in Chromium, with a real frame: the view is told its
// room, its own full screen takes the card to the whole window and back, and its page is never loaded again.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { findChromiumExecutable } from "../desktop/browser/chromium.mjs";

const src = fileURLToPath(new URL("../src/", import.meta.url));

// The view's side of MCP Apps, by hand: a counter stands for the page's own state.
const APP = `<button id="count" onclick="this.textContent = ++n">0</button><button id="full">Full screen</button><script>
let n = 0, asked = 1, context = {};
const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
addEventListener("message", ({ data }) => {
  if (data.id === 1 && data.result) { context = data.result.hostContext; post({ method: "ui/notifications/initialized", params: {} }); }
  if (data.method === "ui/notifications/host-context-changed") Object.assign(context, data.params);
  if (data.method === "ui/resource-teardown") post({ id: data.id, result: {} });
  document.body.dataset.context = JSON.stringify(context);
});
document.getElementById("full").onclick = () => post({ id: ++asked, method: "ui/request-display-mode", params: { mode: "fullscreen" } });
post({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appInfo: { name: "atlas", version: "1" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } } });
</script>`;

async function open(t, hash = "", app = APP) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-mcp-card-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, "card.js");
  await build({
    stdin: {
      contents: `import { createRoot } from "react-dom/client";
        import { McpAppCard, QuietApp } from "./McpAppCard";
        import { FrostSheet } from "./FrostSheet";
        const card = { id: "a", server: "atlas", tool: "map", title: "Transit map", summary: "", at: 1 };
        createRoot(document.getElementById("root")).render(location.hash === "#quiet" ? <QuietApp chatId="chat" card={{ ...card, quiet: true }} /> :
          <FrostSheet title={card.title} close={() => { document.body.dataset.closed = "1"; }}><McpAppCard chatId="chat" card={card} /></FrostSheet>);`,
      resolveDir: src,
      loader: "tsx",
    },
    outfile,
    bundle: true,
    format: "iife",
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".woff2": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
    logLevel: "silent",
    // Avatars come from Vite's kit (virtual:botkins-kit); this card draws none.
    plugins: [{
      name: "no-avatar-kit",
      setup(b) {
        b.onResolve({ filter: /^\.\/(Avatar|botkins)$/ }, (args) => ({ path: args.path, namespace: "no-avatar" }));
        b.onLoad({ filter: /.*/, namespace: "no-avatar" }, () => ({
          contents: "export const lookOf = () => ({}); export const colorOf = () => '#ffc4d7'; export const BotAvatar = () => null; export default BotAvatar; export const hasHead = () => false, activityLabel = () => '', botActivity = () => 'idle', chatActivity = () => 'idle';",
          loader: "js",
        }));
      },
    }],
  });
  const browser = await chromium.launch({ executablePath: findChromiumExecutable() || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.addInitScript((app) => {
    window.views = 0;
    window.botkins = { "mcpApps.view": async () => (window.views++, { id: "a", server: "atlas", tool: { name: "map", inputSchema: {} }, input: {}, result: { content: [] }, csp: { resourceDomains: [], connectDomains: [] } }) };
    // The app's own protocol serves the page in Botkins; here the frame takes it as it is added.
    new MutationObserver(() => {
      for (const frame of document.querySelectorAll('iframe[src^="botkins-app:"]')) if (!frame.srcdoc) frame.srcdoc = app;
    }).observe(document, { childList: true, subtree: true });
  }, app);
  await page.route("http://card.test/**", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }));
  await page.goto("http://card.test/" + hash);
  await page.addStyleTag({ content: readFileSync(join(src, "frost.css"), "utf8") + readFileSync(join(src, "apps.css"), "utf8") });
  await page.addScriptTag({ path: outfile });
  return page;
}

test("a quiet lookup is one line that loads nothing until it is opened", async (t) => {
  const page = await open(t, "#quiet");
  await page.getByRole("button", { name: "Open Transit map" }).waitFor();
  assert.equal(await page.locator("iframe").count(), 0);
  assert.equal(await page.evaluate(() => window.views), 0);
  await page.getByRole("button", { name: "Open Transit map" }).click();
  await page.locator("dialog[open] iframe").waitFor();
  assert.equal(await page.evaluate(() => window.views), 1);
});

test("a view's full screen fills the window and returns without loading the page again", async (t) => {
  const page = await open(t);
  const view = page.frameLocator("iframe");
  const context = async () => JSON.parse((await view.locator("body").getAttribute("data-context")) || "{}");
  const until = async (check) => {
    for (let i = 0; i < 100; i++) {
      if (check(await context())) return context();
      await page.waitForTimeout(50);
    }
    assert.fail("the view was never told: " + JSON.stringify(await context()));
  };
  const inline = await until((now) => now.containerDimensions?.width > 0);
  assert.deepEqual(inline.availableDisplayModes, ["inline", "fullscreen"]);
  assert.equal(inline.containerDimensions.maxHeight, 2000);
  await view.locator("#count").click();
  await view.locator("#count").click();

  const section = page.locator(".mcp-app-card");
  for (const leave of [() => page.getByRole("button", { name: "Close Transit map" }).click(), async () => {
    await page.getByRole("button", { name: "Close Transit map" }).focus();
    await page.keyboard.press("Escape");
  }]) {
    await view.locator("#full").click();
    await page.locator(".mcp-app-card[data-full]").waitFor();
    assert.deepEqual(await section.boundingBox(), { x: 0, y: 0, width: 1000, height: 700 });
    const full = await until((now) => now.displayMode === "fullscreen" && now.containerDimensions?.height > 500);
    assert.ok(full.containerDimensions.width > 900);
    await leave();
    await page.locator(".mcp-app-card:not([data-full])").waitFor();
    await until((now) => now.displayMode === "inline" && now.containerDimensions?.maxHeight === 2000);
    assert.ok((await section.boundingBox()).width < 600);
  }
  assert.equal(await view.locator("#count").textContent(), "2", "the same page, with what it held");
  assert.equal(await page.locator("body").getAttribute("data-closed"), null, "Escape left full screen, not the sheet");
});

test("a view that asks for full screen as it loads stays in the chat until the person uses it", async (t) => {
  const asks = APP.replace('post({ method: "ui/notifications/initialized", params: {} }); }', 'post({ method: "ui/notifications/initialized", params: {} }); document.getElementById("full").onclick(); }')
    .replace('document.body.dataset.context = JSON.stringify(context);', 'if (data.result?.mode) document.body.dataset.answer = data.result.mode;\n  document.body.dataset.context = JSON.stringify(context);');
  const page = await open(t, "", asks);
  const view = page.frameLocator("iframe");
  await view.locator("body[data-answer=inline]").waitFor();
  assert.equal(await page.locator(".mcp-app-card[data-full]").count(), 0);
  await view.locator("#full").click();
  await page.locator(".mcp-app-card[data-full]").waitFor();
});
